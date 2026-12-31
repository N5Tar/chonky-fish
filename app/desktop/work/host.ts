/** 仅供原生工作窗口启动。独立 stdio 控制管道，不注册 HTTP 接口或陪伴工具。 */
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP, HOME_DIR } from '../../../core/contracts/spec.ts'
import { defaultDesktopHomeRoot, dshCliHomeRoots } from '../../shared/platform/desktop-home.ts'
import { desktopDataDirectory, desktopHomeRoot } from '../host-lock.ts'
import { createResources } from '../../shared/resources/index.ts'
import { setGitProgramResolver, type GitProgramResolver } from './git-worktrees.ts'
import { modelPlugin } from '../providers/manifest.ts'
import { packCatalogs } from '../providers/algorithms/catalog-wire.ts'
import { workRunner } from './runner.ts'
import { createPluginGrantReader } from '../plugin-host.ts'
import {
  workAutomation, workCua, workDetails, workHandoff, workHandoffReport,
  workIssues, workMemories, workMcp, workPlugins, workWindow, type WorkPluginManifest,
} from './manifest.ts'
import { createQuickDecisions, withQuickDecisions } from './jev/index.ts'
import type { BrowserBroker, BrowserBrokerFrame } from './browser.ts'
import { createStorageService, type StorageService } from '../storage/service.ts'
import { scheduleGrant, managerGrant } from '../scheduled-work.ts'
import { openWorkspace, type Workspace } from './store.ts'
import type { PluginEnabled } from './executor-types.ts'

const invalid = { requestId: '', ok: false, error: '工作请求格式无效或过长。' } as const
const decoder = new TextDecoder('utf-8', { fatal: true })
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export interface PipeInput extends AsyncIterable<Buffer> {
  readonly destroyed: boolean
  destroy(error?: Error): unknown
}
export interface PipeOutput extends NodeJS.EventEmitter {
  readonly destroyed: boolean
  readonly writableNeedDrain: boolean
  write(chunk: string): boolean
}
export interface StorageRootsOverride {
  readonly appearanceDir?: string
  readonly attachmentsDir?: string
  readonly cacheDirs?: readonly string[]
}
export interface WorkHostPlatform {
  readonly plugins?: readonly WorkPluginManifest[]
  readonly resolveHomeRoot?: () => string | undefined
  readonly gitProgramResolver?: GitProgramResolver
  readonly quickHome?: (roots: { readonly homeRoot: string; readonly directory: string }) => string
  readonly storageRoots?: (roots: { readonly homeRoot: string; readonly directory: string }) => StorageRootsOverride | undefined
  readonly prepareEnvironment?: () => void
  readonly wrapRunner?: (runner: ReturnType<typeof workRunner>, enabled: PluginEnabled, browser: BrowserBroker | null) => void
  readonly wrapWorkspace?: (workspace: Workspace, enabled: PluginEnabled) => Workspace
  readonly protectedRoots?: (roots: { readonly homeRoot: string }) => readonly string[]
}

function hasApiCatalog(value: unknown): boolean {
  if (!isRecord(value)) return false
  const state = value.state
  if (isRecord(state) && isRecord(state.providers)) {
    for (const id in state.providers) {
      if (!Object.hasOwn(state.providers, id)) continue
      const info = state.providers[id]
      if (isRecord(info) && info.driver === 'api') return true
    }
  }
  return isRecord(value.data) && Array.isArray(value.data.generators)
}

export async function serveWorkspace(
  input: PipeInput,
  output: PipeOutput,
  workspace: Workspace,
  browser?: { receive?(frame: BrowserBrokerFrame): void } | null,
): Promise<void> {
  let pieces: Buffer[] = [], length = 0, queued: unknown = null
  const queuedReports: unknown[] = []
  function write(value: unknown): boolean {
    if (isRecord(value) && value.type === 'disconnected') {
      input.destroy(new Error('WORK_PIPE_OVERFLOW'))
      return false
    }
    let data = JSON.stringify(value)
    let byteLen = Buffer.byteLength(data)
    if (byteLen > DESKTOP.work.maxRequestBytes && hasApiCatalog(value)) {
      data = JSON.stringify(packCatalogs(value))
      byteLen = Buffer.byteLength(data)
    }
    if (byteLen > DESKTOP.work.maxResponseBytes) {
      input.destroy(new Error('WORK_PIPE_OVERFLOW'))
      return false
    }
    return output.write(data + '\n')
  }
  function sendResult(result: unknown): Promise<unknown> | null {
    // A history lookup can take longer than a cancel or a draft save.
    if (result instanceof Promise) {
      result.then(reply => { if (!input.destroyed && !output.destroyed) write(reply) })
      return null
    }
    return !write(result) && !input.destroyed ? once(output, 'drain') : null
  }
  workspace.subscribe(value => {
    if (output.destroyed || input.destroyed) return
    if (!output.writableNeedDrain) write(value)
    else if (isRecord(value) && value.type === 'update') queued = value
    else if (isRecord(value) && value.type === 'companionReportEvent') {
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
      const bytes = end === -1 && offset === 0 ? chunk : chunk.subarray(offset, end === -1 ? chunk.length : end)
      length += bytes.length
      if (end === -1) {
        if (length <= limit) pieces.push(bytes)
        else if (pieces.length) pieces.length = 0
        break
      }
      offset = end + 1
      let request: unknown = null
      if (length <= limit) {
        const line = pieces.length === 0 ? bytes : pieces.length === 1 ? Buffer.concat([pieces[0], bytes]) : Buffer.concat([...pieces, bytes])
        try { request = JSON.parse(decoder.decode(line)) } catch { /* refuse malformed input */ }
      }
      if (pieces.length) pieces = []
      length = 0
      const frame = isRecord(request) ? request : null
      if (browser && frame?.type === 'browserResult') {
        if (typeof frame.id === 'string') {
          browser.receive?.({
            id: frame.id,
            ...(Object.hasOwn(frame, 'data') && { data: frame.data }),
            // The macOS bridge boxes the C comparison as 0/1. Windows sends a boolean.
            more: frame.more === true || frame.more === 1,
          })
        }
        continue
      }
      if (frame?.type === 'scheduledWork') {
        const result = workspace.handleScheduledWork?.(frame) ?? {
          type: 'scheduledWorkResult', requestId: frame.requestId, ok: false, code: 'DISABLED',
        }
        if (!write(result) && !input.destroyed) await once(output, 'drain')
        continue
      }
      if (frame?.type === 'companionHandoff') {
        const wait = sendResult(workspace.handleCompanion
          ? workspace.handleCompanion(frame)
          : {
              type: 'companionHandoffResult',
              requestId: typeof frame.requestId === 'string' ? frame.requestId : '',
              ok: false,
              error: { code: 'HANDOFF_DISABLED', message: '桌宠访问工作台未启用。' },
            })
        if (wait) await wait
        continue
      }
      if (frame?.type === 'companionReportRead') {
        const wait = sendResult(workspace.handleReportRead
          ? workspace.handleReportRead(frame)
          : {
              type: 'companionReportReadResult',
              requestId: typeof frame.requestId === 'string' ? frame.requestId : '',
              ok: false,
              error: { code: 'REPORT_DISABLED', message: '工作结果主动汇报未启用。' },
            })
        if (wait) await wait
        continue
      }
      const wait = sendResult(request ? workspace.handle(request) : invalid)
      if (wait) await wait
    }
  }
}

export async function startWorkHost(platform: WorkHostPlatform = {}): Promise<void> {
  if (process.stdin.isTTY || process.argv.length !== 2) throw new Error()
  process.umask(0o077)
  if (platform.gitProgramResolver) setGitProgramResolver(platform.gitProgramResolver)
  const homeRoot = desktopHomeRoot({ homeRoot: platform.resolveHomeRoot?.() })
  const directory = desktopDataDirectory({ homeRoot })
  const defaultRoot = defaultDesktopHomeRoot()
  const activated = new Set((process.env.CHONKYFISH_WORK_PLUGINS || '').split(','))
  const enabled: PluginEnabled = createPluginGrantReader(
    directory,
    [...(platform.plugins ?? workPlugins), modelPlugin, scheduleGrant, managerGrant],
    activated,
  )
  if (!enabled(workWindow)) throw new Error()
  const browser: BrowserBroker | null = enabled(workAutomation)
    ? (await import('./browser.ts')).browserBroker(
        (request: unknown) => process.stdout.write(JSON.stringify(request) + '\n'),
        (id: unknown) => process.stdout.write(JSON.stringify({ type: 'browserCancel', id }) + '\n'),
      )
    : null
  const sharedResources = (enabled(workMcp) || enabled(workCua) || enabled(modelPlugin))
    ? createResources({ env: {}, homeRoot }).paths
    : null
  const mcpFile = enabled(workMcp) ? sharedResources?.mcp : undefined
  const cuaFile = enabled(workCua) ? sharedResources?.cua : undefined
  platform.prepareEnvironment?.()
  const runner = workRunner(directory, enabled, browser, mcpFile, cuaFile)
  const quickHome = platform.quickHome ? platform.quickHome({ homeRoot, directory }) : directory
  const quick = enabled(workAutomation) ? createQuickDecisions(quickHome, enabled) : null
  const storageRoots = platform.storageRoots?.({ homeRoot, directory }) || {}
  const storage: StorageService = createStorageService({
    desktopDir: directory, homeRoot, quickHome, ...storageRoots,
    onClearUsageCache: () => runner.resetUsageCache?.(),
  })
  let workspace: Workspace | undefined
  try {
    platform.wrapRunner?.(runner, enabled, browser)
    if (browser && quick) {
      const { browserPool } = await import('./browser-scheduler.ts')
      const pool = browserPool(() => quick.parallelism)
      browser.pool = pool
      browser.reclaim = true
      quick.onCapacityChange = pool.drain
      withQuickDecisions(runner, browser, quick)
    }
    const details = enabled(workDetails) ? (await import('./details/index.ts')).createDetails : null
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
