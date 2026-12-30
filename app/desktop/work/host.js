/** 仅供原生工作窗口启动。独立 stdio 控制管道，不注册 HTTP 接口或陪伴工具。 */
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP, HOME_DIR } from '../../../core/contracts/spec.js'
import { defaultDesktopHomeRoot, dshCliHomeRoots } from '../../shared/platform/desktop-home.js'
import { desktopDataDirectory, desktopHomeRoot } from '../host-lock.js'
import { createResources } from '../../shared/resources/index.js'
import { setGitProgramResolver } from './git-worktrees.js'
import { modelPlugin } from '../providers/manifest.js'
import { packCatalogs } from '../providers/algorithms/catalog-wire.js'
import { workRunner } from './runner.js'
import { createPluginGrantReader } from '../plugin-host.js'
import { workAutomation, workCua, workDetails, workHandoff, workHandoffReport, workIssues, workMemories, workMcp, workPlugins, workWindow } from './manifest.js'
import { createQuickDecisions, withQuickDecisions } from './jev/index.js'
import { createStorageService } from '../storage/service.js'
import { scheduleGrant, managerGrant } from '../scheduled-work.js'
import { openWorkspace } from './store.js'

const invalid = { requestId: '', ok: false, error: '工作请求格式无效或过长。' }
const decoder = new TextDecoder('utf-8', { fatal: true })

export async function serveWorkspace(input, output, workspace, browser) {
  let pieces = [], length = 0, queued, queuedReports = []
  function hasApiCatalog(value) {
    return (value?.state?.providers && Object.values(value.state.providers).some(info => info?.driver === 'api')) ||
      Array.isArray(value?.data?.generators)
  }
  function write(value) {
    let data = JSON.stringify(value)
    let byteLen = Buffer.byteLength(data)
    if (byteLen > DESKTOP.work.maxRequestBytes && hasApiCatalog(value)) {
      data = JSON.stringify(packCatalogs(value))
      byteLen = Buffer.byteLength(data)
    }
    if (byteLen > DESKTOP.work.maxResponseBytes || value.type === 'disconnected') {
      input.destroy(new Error('WORK_PIPE_OVERFLOW'))
      return false
    }
    return output.write(data + '\n')
  }
  workspace.subscribe(value => {
    if (output.destroyed || input.destroyed) return
    if (!output.writableNeedDrain) write(value)
    else if (value.type === 'update') queued = value
    else if (value.type === 'companionReportEvent') {
      if (queuedReports.length >= DESKTOP.work.companion.maxReportQueue) queuedReports.shift()
      queuedReports.push(value)
    }
  })
  output.on('drain', () => {
    while (queuedReports.length && !output.destroyed && !output.writableNeedDrain) {
      if (!write(queuedReports.shift())) break
    }
    if (queued && !output.destroyed && !output.writableNeedDrain) {
      const latest = queued
      queued = null
      write(latest)
    }
  })
  const limit = DESKTOP.work.maxRequestBytes
  for await (const chunk of input) {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset)
      const bytes = chunk.subarray(offset, end === -1 ? chunk.length : end)
      length += bytes.length
      if (length <= limit) pieces.push(bytes)
      if (end === -1) break
      offset = end + 1
      let request = null
      if (length <= limit) {
        try { request = JSON.parse(decoder.decode(Buffer.concat(pieces))) } catch { /* refuse malformed input */ }
      }
      pieces = []
      length = 0
      if (browser && request?.type === 'browserResult') {
        browser.receive(request)
        continue
      }
      if (request?.type === 'scheduledWork') {
        const result = workspace.handleScheduledWork?.(request) ?? {
          type: 'scheduledWorkResult', requestId: request.requestId, ok: false, code: 'DISABLED',
        }
        if (!write(result) && !input.destroyed) await once(output, 'drain')
        continue
      }
      if (request?.type === 'companionHandoff') {
        const result = workspace.handleCompanion
          ? workspace.handleCompanion(request)
          : {
              type: 'companionHandoffResult',
              requestId: typeof request.requestId === 'string' ? request.requestId : '',
              ok: false,
              error: { code: 'HANDOFF_DISABLED', message: '桌宠访问工作台未启用。' },
            }
        if (result instanceof Promise) {
          result.then(reply => { if (!input.destroyed && !output.destroyed) write(reply) })
          continue
        }
        if (!write(result) && !input.destroyed) await once(output, 'drain')
        continue
      }
      if (request?.type === 'companionReportRead') {
        const result = workspace.handleReportRead
          ? workspace.handleReportRead(request)
          : {
              type: 'companionReportReadResult',
              requestId: typeof request.requestId === 'string' ? request.requestId : '',
              ok: false,
              error: { code: 'REPORT_DISABLED', message: '工作结果主动汇报未启用。' },
            }
        if (result instanceof Promise) {
          result.then(reply => { if (!input.destroyed && !output.destroyed) write(reply) })
          continue
        }
        if (!write(result) && !input.destroyed) await once(output, 'drain')
        continue
      }
      const result = request ? workspace.handle(request) : invalid
      // A history lookup can take longer than a cancel or a draft save.
      if (result instanceof Promise) {
        result.then(reply => { if (!input.destroyed && !output.destroyed) write(reply) })
        continue
      }
      if (!write(result) && !input.destroyed) await once(output, 'drain')
    }
  }
}

export async function startWorkHost(platform = {}) {
  if (process.stdin.isTTY || process.argv.length !== 2) throw new Error()
  process.umask(0o077)
  if (platform.gitProgramResolver) setGitProgramResolver(platform.gitProgramResolver)
  const homeRoot = desktopHomeRoot({ homeRoot: platform.resolveHomeRoot?.() })
  const directory = desktopDataDirectory({ homeRoot })
  const defaultRoot = defaultDesktopHomeRoot()
  const activated = new Set((process.env.CHONKYFISH_WORK_PLUGINS || '').split(','))
  const enabled = createPluginGrantReader(directory, [...(platform.plugins ?? workPlugins), modelPlugin, scheduleGrant, managerGrant], activated)
  if (!enabled(workWindow)) throw new Error()
  const browser = enabled(workAutomation)
    ? (await import('./browser.js')).browserBroker(request => process.stdout.write(JSON.stringify(request) + '\n'),
      id => process.stdout.write(JSON.stringify({ type: 'browserCancel', id }) + '\n'))
    : null
  const sharedResources = (enabled(workMcp) || enabled(workCua) || enabled(modelPlugin))
    ? createResources({ env: {}, homeRoot }).paths
    : null
  const mcpFile = enabled(workMcp) ? sharedResources.mcp : null
  const cuaFile = enabled(workCua) ? sharedResources.cua : null
  platform.prepareEnvironment?.()
  const runner = workRunner(directory, enabled, browser, mcpFile, cuaFile)
  const quickHome = platform.quickHome ? platform.quickHome({ homeRoot, directory }) : directory
  const quick = enabled(workAutomation) ? createQuickDecisions(quickHome, enabled) : null
  const storageRoots = platform.storageRoots?.({ homeRoot, directory }) || {}
  const storage = createStorageService({
    desktopDir: directory,
    homeRoot,
    quickHome,
    ...storageRoots,
    onClearUsageCache: () => runner.resetUsageCache?.(),
  })
  let workspace
  try {
    platform.wrapRunner?.(runner, enabled, browser)
    if (browser && quick) {
      const { browserPool } = await import('./browser-scheduler.js')
      browser.pool = browserPool(() => quick.parallelism)
      browser.reclaim = true
      quick.onCapacityChange = browser.pool.drain
      withQuickDecisions(runner, browser, quick)
    }
    const details = enabled(workDetails) ? (await import('./details/index.js')).createDetails : null
    workspace = openWorkspace({
      details, detailsEnabled: () => enabled(workWindow) && enabled(workDetails),
      issuesEnabled: () => enabled(workIssues),
      memoriesEnabled: () => enabled(workMemories),
      scheduleEnabled: () => enabled(workWindow) && enabled(managerGrant),
      handoffEnabled: () => enabled(workWindow) && enabled(workHandoff),
      reportEnabled: () => enabled(workWindow) && enabled(workHandoff) && enabled(workHandoffReport),
      directory, runner, quick, storage,
      modelsFile: sharedResources?.models, modelsEnabled: () => enabled(workWindow) && enabled(modelPlugin),
      protectedRoots: [
        join(homeRoot, HOME_DIR),
        join(defaultRoot, HOME_DIR), join(defaultRoot, DESKTOP.dataDir),
        ...dshCliHomeRoots(),
        join(quickHome, DESKTOP.work.jevModel.directory),
        ...(platform.protectedRoots?.({ homeRoot }) ?? []),
      ],
    })
    const stop = () => process.stdin.destroy()
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    process.stdout.on('error', stop)
    const activeWorkspace = platform.wrapWorkspace ? platform.wrapWorkspace(workspace, enabled) : workspace
    await serveWorkspace(process.stdin, process.stdout, activeWorkspace, browser)
  } finally {
    await Promise.allSettled([workspace?.close(), quick?.close(), storage.close()])
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startWorkHost().catch(() => {
    process.stderr.write('WORK_HOST_UNAVAILABLE\n')
    process.exitCode = 1
  })
}
