import { DESKTOP } from '../../../core/contracts/spec.ts'
import { managerGrant } from '../../desktop/scheduled-work.ts'
import { attachmentSuggestions, type AttachmentSearchQuery } from '../../desktop/work/attachment-search.ts'
import { decodeDraft, drivePath, encodeDraft } from '../../desktop/work/algorithms/composer.ts'
import type { BrowserBroker } from '../../desktop/work/browser.ts'
import { commands as workCommands } from '../../desktop/work/commands.ts'
import type { PluginEnabled } from '../../desktop/work/executor-types.ts'
import type { BrowserTool as CodexBrowserTool } from '../../desktop/work/protocol/rpc-types.ts'
import type { QuickDecisionManager } from '../../desktop/work/jev/manager.ts'
import { createQuickDecisions, withQuickDecisions, type QuickRunnerInputOptions } from '../../desktop/work/jev/index.ts'
import {
  windowsCodexPlugin, windowsWorkPlugins, workAttachments, workAutomation, workBackground,
  workBrowser, workDetails, workFiles, workHandoff, workHandoffReport, workIssues, workNotice, workWindow,
} from '../../desktop/work/manifest.ts'
import { bindProject, validateProject } from '../../desktop/work/project.ts'
import type { Workspace } from '../../desktop/work/store.ts'
import type { BrowserToolStepEvent } from './browser-tool.ts'
import { preview } from './preview.ts'

export { createQuickDecisions, windowsWorkPlugins }

export interface WindowsRunnerOptions extends Omit<QuickRunnerInputOptions, 'onEvent'> {
  readonly threadId?: string
  readonly signal: AbortSignal
  readonly provider?: string
  readonly browserTool?: CodexBrowserTool
  readonly onEvent?: (event: BrowserToolStepEvent) => void
}

const ID_RE = /^[A-Za-z0-9_.:-]+$/
const commands: ReadonlySet<string> = new Set(workCommands.keys())
const INSPECT_TYPES: ReadonlySet<string> = new Set(['listFiles', 'readFile', 'gitPreview', 'suggestFiles'])
const DETAIL_TYPES: ReadonlySet<string> = new Set([
  'loadRefs', 'listWorktrees', 'cleanWorktrees', 'setWorkspace', 'switchBranch', 'threadDetails',
])
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function safeDraft(draft: unknown, enabled: PluginEnabled): boolean {
  if (typeof draft !== 'string') return false
  if (!draft.includes('\x1e')) return true
  // The shared store also verifies the referenced messages and selection bounds.
  try {
    const { text, files, replyTo, citations, issue } = decodeDraft(draft)
    if (files.length && (!enabled(workAttachments) || files.length > DESKTOP.work.composer.maxFiles ||
        files.some(file => !drivePath(file.path) || file.path.length > DESKTOP.work.maxPathChars))) return false
    if (issue && (!enabled(workIssues) || Array.from(issue.title).length > DESKTOP.work.maxTitleChars)) return false
    return encodeDraft(text, files, replyTo, citations, issue) === draft ||
      (!replyTo && encodeDraft(text, files, null, citations, issue) === draft)
  } catch { return false }
}

function readSnapshotState(workspace: Workspace, requestId: string): { threads: unknown[]; projects: unknown[] } {
  const reply = workspace.handle({ type: 'snapshot', requestId })
  if (!isRecord(reply) || !isRecord(reply.state) ||
      !Array.isArray(reply.state.threads) || !Array.isArray(reply.state.projects)) {
    throw new Error()
  }
  return { threads: reply.state.threads, projects: reply.state.projects }
}

function parseSuggestQuery(request: Record<string, unknown>): AttachmentSearchQuery {
  if (typeof request.query !== 'string' || (request.trigger !== '@' && request.trigger !== '$')) {
    throw new Error()
  }
  return { query: request.query, trigger: request.trigger }
}

// Settings, driver identity, approvals and workspace mutations are validated
// by the same desktop services on both systems.
export function windowsWorkspace(workspace: Workspace, enabled: PluginEnabled): Workspace {
  let reads = 0
  let closed = false
  let search: AbortController | undefined

  async function inspectProject(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { type, projectId, requestId, path } = request
    const git = type === 'gitPreview'
    const suggest = type === 'suggestFiles'
    const denied = {
      requestId,
      ok: false,
      error: git
        ? '无法查看此项目的 Git 差异。'
        : '无法预览此项。请检查文件类型、大小、目录位置和插件权限。',
    }
    if (reads >= DESKTOP.work.maxParallelReads ||
        Object.keys(request).length !== (git ? 3 : suggest ? 5 : 4) ||
        typeof projectId !== 'string' || projectId.length > DESKTOP.work.maxRequestIdChars || !ID_RE.test(projectId) ||
        typeof requestId !== 'string' || requestId.length > DESKTOP.work.maxRequestIdChars || !ID_RE.test(requestId) ||
        (!git && !suggest && typeof path !== 'string')) {
      return denied
    }
    const reqId = requestId
    function current(): string {
      if (closed || !enabled(workWindow) || !enabled(git ? workDetails : suggest ? workAttachments : workFiles)) {
        throw new Error()
      }
      // A live snapshot revalidates the stored device/inode and all protected
      // roots. Never take an absolute directory or a binding from the renderer.
      const state = readSnapshotState(workspace, reqId)
      const thread = !git
        ? state.threads.find(row => isRecord(row) && row.id === projectId && typeof row.worktreePath === 'string' && row.worktreePath.length > 0)
        : undefined
      if (isRecord(thread) && typeof thread.worktreePath === 'string') {
        const owner = state.projects.find(row => isRecord(row) && row.id === thread.projectId)
        if (thread.worktreeUnavailable || thread.worktreeCleaned || (isRecord(owner) && owner.unavailable)) {
          throw new Error()
        }
        return thread.worktreePath
      }
      const item = state.projects.find(row => isRecord(row) && row.id === projectId)
      if (!isRecord(item) || item.scratch || item.unavailable || typeof item.path !== 'string') throw new Error()
      return item.path
    }
    reads++
    try {
      const policy = { protectedRoots: [] }
      const binding = bindProject(current(), policy)
      if (binding.path !== current()) throw new Error()
      let data: Record<string, unknown>
      if (suggest) {
        search?.abort()
        const controller = new AbortController()
        search = controller
        const result = await attachmentSuggestions(binding.path, parseSuggestQuery(request), controller.signal,
          { builtinSkills: enabled(workBackground) })
        data = { data: result }
      } else if (git) {
        data = { text: await (await import('./git.ts')).gitPreview(binding.path) }
      } else {
        data = await preview(binding, path, type === 'readFile')
      }
      if (current() !== binding.path || !validateProject(binding, policy)) throw new Error()
      const reply = { requestId, ok: true, ...data }
      return Buffer.byteLength(JSON.stringify(reply)) <= DESKTOP.work.maxResponseBytes ? reply : denied
    } catch {
      return denied
    } finally {
      reads--
    }
  }

  function project(reply: unknown): unknown {
    if (isRecord(reply) && isRecord(reply.state)) {
      const details = enabled(workDetails)
      reply.state.supportsWorktrees = details
      if (!details) delete reply.state.details
    }
    return reply
  }

  return {
    handle(request) {
      if (!isRecord(request) || typeof request.type !== 'string') {
        return { requestId: isRecord(request) ? request.requestId : undefined, ok: false, error: '此功能在当前工作台不可用或未获授权。' }
      }
      if (INSPECT_TYPES.has(request.type)) return inspectProject(request)
      if (!enabled(workWindow) || !commands.has(request.type) ||
          ((DETAIL_TYPES.has(request.type) || 'deleteWorktree' in request) && !enabled(workDetails)) ||
          ('draft' in request && !safeDraft(request.draft, enabled)) ||
          (request.type === 'quickDecision' && !enabled(workAutomation)) ||
          (request.type === 'stopBackground' && !enabled(workBackground)) ||
          (request.type === 'setNotice' && !enabled(workNotice))) {
        return { requestId: request.requestId, ok: false, error: '此功能在当前工作台不可用或未获授权。' }
      }
      const reply = workspace.handle(request)
      return reply instanceof Promise ? reply.then(project) : project(reply)
    },
    handleScheduledWork(request) {
      if (closed || !enabled(workWindow) || !enabled(managerGrant) || !workspace.handleScheduledWork) {
        return {
          type: 'scheduledWorkResult',
          requestId: isRecord(request) ? request.requestId : undefined,
          ok: false,
          code: 'DISABLED',
        }
      }
      return workspace.handleScheduledWork(request)
    },
    handleCompanion(request) {
      if (closed || !enabled(workWindow) || !enabled(workHandoff) || !workspace.handleCompanion) {
        return {
          type: 'companionHandoffResult',
          requestId: isRecord(request) && typeof request.requestId === 'string' ? request.requestId : '',
          ok: false,
          error: { code: 'HANDOFF_DISABLED', message: '桌宠访问工作台未启用或未获授权。' },
        }
      }
      return workspace.handleCompanion(request)
    },
    handleReportRead(request) {
      if (closed || !enabled(workWindow) || !enabled(workHandoff) || !enabled(workHandoffReport) || !workspace.handleReportRead) {
        return {
          type: 'companionReportReadResult',
          requestId: isRecord(request) && typeof request.requestId === 'string' ? request.requestId : '',
          ok: false,
          error: { code: 'REPORT_DISABLED', message: '工作结果主动汇报未启用或未获授权。' },
        }
      }
      return workspace.handleReportRead(request)
    },
    subscribe(send) {
      workspace.subscribe(value => {
        if (!enabled(workWindow)) {
          send({ type: 'disconnected' })
          return
        }
        if (isRecord(value) && value.type === 'companionReportEvent' &&
            (!enabled(workHandoff) || !enabled(workHandoffReport))) {
          return
        }
        send(project(value))
      })
    },
    close() {
      closed = true
      search?.abort()
      return workspace.close()
    },
  }
}

// Codex can call the WebView2 tool directly. Other drivers use the shared CLI.
// Codex discovery, launch, session management and MCP stay in workRunner.
export function withWindowsTools<
  TBase extends object,
  TOptions extends WindowsRunnerOptions,
  TResult,
>(
  runner: TBase & { run: (options: TOptions) => Promise<TResult> },
  enabled: PluginEnabled,
  broker: BrowserBroker | null | undefined,
  quick?: QuickDecisionManager | null,
): TBase & { run: (options: TOptions) => Promise<TResult> } {
  const run = runner.run
  runner.run = async (options: TOptions): Promise<TResult> => {
    const allowed = (): boolean => enabled(workAutomation) && enabled(workBrowser) &&
      enabled(windowsCodexPlugin) && Boolean(options.canApprove?.())
    const browserTool = broker && options.provider === 'codex' && allowed()
      ? (await import('./browser-tool.ts')).browserTool(broker, options, allowed)
      : undefined
    try {
      return await run({ ...options, browserTool })
    } finally {
      browserTool?.close()
    }
  }
  return broker && quick ? withQuickDecisions<TBase, TOptions, TResult>(runner, broker, quick) : runner
}
