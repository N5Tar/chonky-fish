// Project app-server's public v2 items into workbench rows. Never serialize
// whole items: they may contain reasoning.content, private metadata or images.
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { stepContent, viewedImagePath } from '../algorithms/step.ts'
import { projectComputer } from '../algorithms/codex-computer.ts'
import { changePreview } from '../algorithms/change.ts'
import { isRecord, isToken } from './rpc.ts'
import type { ConnectionOptions, DiffEvent, RpcMessage, StepEvent } from './rpc-types.ts'
import type {
  CodexAgentsHandle,
  CodexChildMessage,
  CodexStepProjection,
  CodexStepsHandler,
} from './codex-types.ts'

type JsonRecord = Record<string, unknown>

interface ActiveStepRow {
  type?: string
  kind?: string
  title?: string
  summary?: string
  prefix?: string
  output: string
  appId?: string
  viewedImagePath?: string
  backgroundKind?: 'command' | 'background_task'
  processId?: string
  pendingScript?: boolean
  started?: number
  index?: unknown
  last?: number
  dirty?: boolean
}

const limits = DESKTOP.work
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const text = (value: unknown): string => typeof value === 'string' ? value : ''
const join = (parts: readonly unknown[], separator = '\n'): string =>
  parts.filter(value => text(value).trim()).join(separator)
const label = (table: Readonly<Record<string, string>>, key: unknown, fallback?: string): string | undefined =>
  typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : fallback
const SHELL_LC_RE = /^(?:\S+\/)?(?:ba|da|z|k)?sh\s+-l?c\s/
const PATCH_HEADER_RE = /^(diff --git |--- )/
const BOLD_WRAP_RE = /^\*\*(.+)\*\*$/
const SECRET_KEY_RE = /^(?:authorization|api[_-]?key|password|cookie|secret|(?:access[_-]?|refresh[_-]?)?token)$/i
const isFailedItem = (item: JsonRecord | null | undefined): boolean =>
  item?.success === false || item?.status === 'failed' || item?.status === 'declined' || item?.status === 'cancelled'

function headline(value: string): string {
  const trimmed = value.trimStart()
  const nl = trimmed.indexOf('\n')
  const first = nl === -1 ? trimmed.trimEnd() : trimmed.slice(0, nl)
  return first.replace(BOLD_WRAP_RE, '$1')
}

const local = (path: unknown, cwd: string | undefined): string => {
  const raw = text(path)
  return cwd != null && raw.startsWith(cwd + '/') ? raw.slice(cwd.length + 1) : raw
}

const ACTION_KINDS: Readonly<Record<string, string>> = { read: 'read', search: 'search', listFiles: 'list' }
const ACTION_TITLES: Readonly<Record<string, string>> = { read: '读取文件', list: '列出目录', search: '搜索' }
const EDIT_TITLES: Readonly<Record<string, string>> = { add: '新建文件', delete: '删除文件' }
const SEARCH_TITLES: Readonly<Record<string, string>> = { open_page: '打开网页', find_in_page: '页内查找' }
const PLAN_MARKS: Readonly<Record<string, string>> = { completed: 'x', inProgress: '>' }

function command(item: JsonRecord, cwd: string | undefined): CodexStepProjection {
  const actions = list(item.commandActions)
  const first = isRecord(actions[0]) ? actions[0] : undefined
  const action = first?.type
  const shell = text(item.command)
  const parsed = actions.length === 1 && text(first?.command)
  const raw = parsed && (!shell || SHELL_LC_RE.test(shell)) ? parsed : shell
  // Mixed pipelines are still commands. Don't mislabel a write as a read.
  if (actions.length && actions.every(entry => (isRecord(entry) ? entry.type : undefined) === action)) {
    const kind = label(ACTION_KINDS, action)
    if (kind) {
      const objects = actions.map(rawEntry => {
        const entry = isRecord(rawEntry) ? rawEntry : undefined
        if (kind === 'read') return local(entry?.path, cwd) || text(entry?.name)
        if (kind === 'list') return local(entry?.path, cwd) || '.'
        return join([entry?.query, local(entry?.path, cwd)], ' · ')
      })
      const summary = join([...new Set(objects)], '、')
      if (summary) return {
        kind, title: ACTION_TITLES[kind], summary, prefix: raw,
        viewedImagePath: kind === 'read' && actions.length === 1 && typeof first?.path === 'string' ? first.path : undefined,
      }
    }
  }
  return { kind: 'command', title: '执行命令', summary: raw }
}

function changesOf(changes: unknown, cwd: string | undefined): CodexStepProjection {
  const paths: string[] = []
  const patches: string[] = []
  const entries = list(changes).filter(isRecord)
  for (const change of entries) {
    const kind = isRecord(change.kind) ? change.kind : undefined
    const diff = text(change.diff)
    const path = local(change.path, cwd)
    if (!path) continue
    const next = local(kind?.move_path, cwd) || path
    paths.push(path === next ? path : path + ' → ' + next)
    if (!diff) continue
    // Codex sends the whole file for adds/deletes, and hunks for updates.
    if (kind?.type === 'add') patches.push(String(changePreview(path, '', diff, true)))
    else if (kind?.type === 'delete') {
      patches.push(String(changePreview(path, diff, '', false)).replace(/^\+\+\+ b\/.*$/m, '+++ /dev/null'))
    } else patches.push(PATCH_HEADER_RE.test(diff) ? diff : '--- a/' + path + '\n+++ b/' + next + '\n' + diff)
  }
  const singleKind = Array.isArray(changes) && changes.length === 1 && isRecord(changes[0]) && isRecord(changes[0].kind)
    ? changes[0].kind.type : undefined
  return {
    kind: 'edit', title: label(EDIT_TITLES, singleKind, '文件修改') ?? '文件修改',
    summary: paths.join('、'), output: patches.join('\n'),
  }
}

function json(value: unknown): string {
  if (value == null) return ''
  return JSON.stringify(value, (key, nested: unknown) => {
    if (key === '_meta') return undefined
    if (SECRET_KEY_RE.test(key)) return '•••'
    return nested
  }, 2)
}

function tool(
  item: JsonRecord,
  previous: { readonly kind?: string; readonly title?: string; readonly summary?: string; readonly appId?: string } | undefined,
  done: boolean,
): CodexStepProjection {
  // The REPL can contain scripts, screenshots, page text and private app
  // state. Project display fields before the generic tool serializer runs.
  const surface = projectComputer(item, previous, limits)
  if (surface) return surface
  const mcp = item.type === 'mcpToolCall'
  const info: CodexStepProjection = {
    kind: mcp ? 'mcp' : 'tool', title: mcp ? 'MCP 工具' : '调用工具',
    summary: join([item.server || item.namespace, item.tool], ' · '),
  }
  const args = isRecord(item.arguments) ? item.arguments : undefined
  // Some REPLs only report their surface at completion. Keep the script
  // and its progress out of live history until it is classified.
  if (!done && typeof args?.code === 'string') return { ...info, pendingScript: true }
  const result = isRecord(item.result) ? item.result : undefined
  const error = isRecord(item.error) ? item.error : undefined
  const content = list(mcp ? result?.content : item.contentItems)
  const output = join(content.map(part => isRecord(part) ? part.text : undefined)) || json(result?.structuredContent)
  return { ...info, prefix: json(item.arguments), output: join([error?.message, output], '\n\n') }
}

function search(item: JsonRecord): CodexStepProjection {
  const action = isRecord(item.action) ? item.action : undefined
  const query = join(list(action?.queries), '、') || text(action?.query) || text(item.query)
  const results = list(item.results).map(raw => {
    const entry = isRecord(raw) ? raw : undefined
    return join([entry?.title, entry?.url, entry?.snippet])
  })
  return {
    kind: 'web', title: label(SEARCH_TITLES, action?.type, '搜索网页') ?? '搜索网页',
    summary: join([action?.pattern, action?.url], ' · ') || query, output: join(results, '\n\n'),
  }
}

function describe(
  item: JsonRecord,
  cwd: string | undefined,
  previous?: { readonly kind?: string; readonly title?: string; readonly summary?: string; readonly appId?: string },
  done = true,
): CodexStepProjection | undefined {
  switch (item.type) {
    case 'commandExecution': return { ...command(item, cwd), output: text(item.aggregatedOutput) }
    case 'fileChange': return changesOf(item.changes, cwd)
    case 'reasoning': return { kind: 'reasoning', title: '分析', output: join(list(item.summary), '\n\n') }
    case 'plan': return { kind: 'plan', title: '制定计划', output: text(item.text) }
    case 'mcpToolCall': case 'dynamicToolCall': return tool(item, previous, done)
    case 'webSearch': return search(item)
    case 'imageView': return { kind: 'read', title: '查看图片', summary: local(item.path, cwd), viewedImagePath: text(item.path) || undefined }
    case 'imageGeneration': return { kind: 'tool', title: '生成图片', viewedImagePath: text(item.savedPath) || undefined, summary: text(item.savedPath) || text(item.revisedPrompt) }
    case 'enteredReviewMode': case 'exitedReviewMode': return { kind: 'tool', title: '审阅', output: text(item.review) }
    case 'contextCompaction': return { kind: 'compaction', title: '压缩上下文' }
    case 'sleep': return { kind: 'tool', title: '等待' }
  }
}

// The same public item projection is used by the live sidebar and read-only
// history. Never read rawResponseItem, hookPrompt, or reasoning.content.
export function publicChildItem(
  item: unknown,
  cwd: string | undefined,
  previous?: CodexChildMessage,
  done?: boolean,
): CodexChildMessage | undefined {
  if (!isRecord(item) || !isToken(item.id)) return
  const moderation = isRecord(item.moderation) ? item.moderation : undefined
  if (moderation?.moderated) return
  const display = isRecord(moderation?.display) ? moderation.display : undefined
  const mode = display?.mode
  if (mode != null && mode !== 'show') return
  const id = item.id
  if (item.type === 'userMessage' || item.type === 'agentMessage') {
    const user = item.type === 'userMessage'
    if (!user && item.phase != null && item.phase !== 'commentary' && item.phase !== 'final_answer') return
    const detail = user
      ? join(list(item.content).map(c => isRecord(c) && c.type === 'text' ? c.text : undefined))
      : text(item.text)
    if (!detail.trim()) return
    const normalized = stepContent({ detail }, limits)
    return { id, role: user ? 'user' : 'assistant', text: normalized.detail }
  }
  const fields = describe(item, cwd, previous, done)
  if (!fields || ((fields.kind === 'reasoning' || fields.kind === 'plan') && !fields.output?.trim())) return
  const { kind, prefix, output } = fields
  const normalized = stepContent({
    ...fields,
    summary: fields.summary ?? headline(output || ''),
    detail: join([prefix, output], '\n\n'),
    exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
    durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
  }, limits)
  const failed = isFailedItem(item)
  return {
    id, role: 'step', kind, title: normalized.title, summary: normalized.summary, text: normalized.detail,
    exitCode: normalized.exitCode, durationMs: normalized.durationMs,
    ...(normalized.viewedImagePath && { viewedImagePath: normalized.viewedImagePath }),
    ...(normalized.appId && { appId: normalized.appId }),
    status: failed ? 'failed' : item.status === 'inProgress' ? 'running' : 'completed',
  }
}

interface PlanEvent {
  readonly type: 'step'
  readonly id: 'turn/plan'
  readonly kind: 'plan'
  readonly title: '执行计划'
  readonly summary: string
  readonly detail: string
  readonly status: 'running' | 'completed' | 'failed'
}

function planOf(params: JsonRecord): PlanEvent | undefined {
  const { explanation, plan } = params
  const rows = list(plan).filter(isRecord).filter(row => text(row.step).trim())
  if (!rows.length) return
  const tasks = rows.map(row => '- [' + (label(PLAN_MARKS, row.status, ' ') ?? ' ') + '] ' + text(row.step))
  return {
    type: 'step', id: 'turn/plan', kind: 'plan', title: '执行计划',
    summary: text(rows.find(row => row.status === 'inProgress')?.step) || headline(text(explanation)) || text(rows.at(-1)?.step),
    detail: join([explanation, ...tasks]),
    status: rows.every(row => row.status === 'completed') ? 'completed' : 'running',
  }
}

const deltas: Readonly<Record<string, string>> = {
  'item/commandExecution/outputDelta': 'commandExecution',
  'item/plan/delta': 'plan',
  'item/reasoning/summaryTextDelta': 'reasoning',
  'item/mcpToolCall/progress': 'mcpToolCall',
}

// The command stream may be much larger than the eventual aggregatedOutput.
// Keep a bounded head and tail while the process runs, and emit complete
// snapshots at most once per UI refresh between lifecycle notifications.
function bounded(value: string): string {
  if (value.length <= 2 * limits.maxStepChars) return value
  return value.slice(0, limits.maxStepChars) + value.slice(-limits.maxStepChars)
}

export function codexSteps(
  rpc: { readonly options: Pick<ConnectionOptions, 'cwd' | 'background'>; emit(event: StepEvent | DiffEvent): void },
  agents: CodexAgentsHandle,
): CodexStepsHandler {
  const active = new Map<string, ActiveStepRow>()
  const closed = new Set<string>()
  let reportedDiff: string | undefined
  let fallback = ''
  let plan: PlanEvent | undefined

  function emitStep(
    id: string,
    row: ActiveStepRow,
    opts: { done?: boolean; item?: JsonRecord | null; p?: JsonRecord | null } = {},
  ): void {
    const { done = false, item = null, p = null } = opts
    row.dirty = false
    if ((row.kind === 'reasoning' || row.kind === 'plan') && !row.output.trim()) return
    const failed = isFailedItem(item)
    const end = item?.completedAtMs ?? p?.completedAtMs
    const durationMs = item?.durationMs ?? (typeof row.started === 'number' && Number.isFinite(row.started) && typeof end === 'number' && Number.isFinite(end) ? end - row.started : null)
    const detail = join([row.prefix, row.output], '\n\n')
    rpc.emit({
      type: 'step', id, kind: row.kind ?? '', title: row.title ?? '',
      status: !done ? 'running' : failed ? 'failed' : 'completed',
      summary: row.summary ?? headline(row.output), detail,
      ...(row.backgroundKind && { backgroundKind: row.backgroundKind, processId: row.processId }),
      ...(row.appId && { appId: row.appId }),
      ...(row.viewedImagePath && { viewedImagePath: row.viewedImagePath }),
      ...(typeof item?.exitCode === 'number' && Number.isInteger(item.exitCode) && { exitCode: item.exitCode }),
      ...(typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 && { durationMs }),
    })
    if (done && !failed && reportedDiff === undefined && row.kind === 'edit' && row.output) {
      fallback = join([fallback, row.output])
      if (fallback.length > limits.maxMessageChars) {
        fallback = fallback.slice(0, limits.maxMessageChars).toWellFormed() + '\n… 部分差异已省略 …'
      }
    }
  }

  const handler: CodexStepsHandler = ({ method, params: rawParams }: RpcMessage): void => {
    const p = rawParams ?? {}
    if (method === 'turn/diff/updated' && typeof p.diff === 'string') {
      if (p.diff === reportedDiff) return
      reportedDiff = p.diff
      fallback = ''
      rpc.emit({ type: 'diff', id: 'turn', text: p.diff })
      return
    }
    if (method === 'turn/plan/updated') {
      plan = planOf(p)
      if (plan) rpc.emit({ ...plan })
      return
    }
    if (method === 'turn/completed') {
      if (reportedDiff === undefined && fallback) rpc.emit({ type: 'diff', id: 'turn', text: fallback })
      const turn = isRecord(p.turn) ? p.turn : undefined
      if (plan?.status === 'running') rpc.emit({ ...plan, status: turn?.status === 'completed' ? 'completed' : 'failed' })
      return
    }
    const done = method === 'item/completed'
    const item = done || method === 'item/started'
      ? (isRecord(p.item) ? p.item : null)
      : method === 'item/fileChange/patchUpdated'
        ? { id: p.itemId, type: 'fileChange', changes: p.changes }
        : null
    const id = item?.id ?? p.itemId
    if (!isToken(id) || closed.has(id)) return
    const row = active.get(id) ?? { output: '' }
    if (item) {
      if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
        if (done) closed.add(id)
        agents.emit(item)
        return
      }
      const fields = describe(item, rpc.options.cwd, row, done)
      if (!fields) return
      if (row.type && row.type !== item.type) return
      row.type = text(item.type)
      if (rpc.options.background && item.type === 'commandExecution') {
        row.backgroundKind = 'command'
        if (isToken(item.processId)) row.processId = item.processId
      }
      const args = isRecord(item.arguments) ? item.arguments : undefined
      if (rpc.options.background && item.type === 'dynamicToolCall' && fields.kind === 'tool' && args?.persistent !== true) {
        row.backgroundKind = 'background_task'
      }
      const started = item.startedAtMs ?? p.startedAtMs
      if (row.started == null && typeof started === 'number') row.started = started
      // The final surface can correct a provisional tool or browser row.
      row.pendingScript = fields.pendingScript
      const surface = fields.kind === 'computer' || fields.kind === 'web'
      if (surface) {
        row.prefix = row.output = ''
        delete row.backgroundKind
      }
      if (fields.summary || !row.summary || surface) {
        row.appId = fields.appId
        row.kind = fields.kind
        row.title = fields.title
        row.summary = fields.summary
        row.viewedImagePath = viewedImagePath(fields.viewedImagePath, limits)
      }
      if (fields.prefix) row.prefix = bounded(fields.prefix)
      if (fields.output) row.output = row.kind === 'edit' ? fields.output : bounded(fields.output)
      if (done) {
        row.dirty = false
        active.delete(id)
        closed.add(id)
      } else active.set(id, row)
    } else {
      const type = label(deltas, method)
      if (type === 'mcpToolCall' && (row.kind !== 'mcp' || row.pendingScript)) return
      const chunk = type === 'mcpToolCall' ? text(p.message) : text(p.delta)
      if (!type || !chunk || (row.type && row.type !== type)) return
      if (!row.type) {
        const base = describe({ type }, rpc.options.cwd)
        if (base) {
          row.kind = base.kind
          row.title = base.title
          if (base.summary !== undefined) row.summary = base.summary
          if (base.prefix !== undefined) row.prefix = base.prefix
          if (base.output !== undefined) row.output = base.output
        }
        row.type = type
        active.set(id, row)
      }
      const separate = type === 'mcpToolCall' || (type === 'reasoning' && p.summaryIndex !== row.index)
      row.index = p.summaryIndex
      row.output = bounded(row.output + (row.output && separate ? '\n\n' : '') + chunk)
      const now = Date.now()
      if (row.last != null && now - row.last < limits.pushDelayMs) {
        row.dirty = true
        return
      }
      row.last = now
    }
    emitStep(id, row, { done, item, p })
  }

  handler.flush = (ids: Iterable<string>): void => {
    for (const id of ids) {
      if (closed.has(id)) continue
      const row = active.get(id)
      if (!row?.dirty || !row.backgroundKind) continue
      row.last = Date.now()
      emitStep(id, row)
    }
  }
  return handler
}
