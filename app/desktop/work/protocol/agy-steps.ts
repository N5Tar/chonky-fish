// ACP only guarantees a title and a call id. Project the optional native
// fields into display text without copying arbitrary arguments or metadata.
import { isAbsolute, relative } from 'node:path'
import { stepContent, viewedImagePath, type StepContentResult } from '../algorithms/step.ts'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { cuaRegistry } from '../../../../core/modules/cua/registry.ts'
import { isRecord, isRpcId } from './rpc.ts'
import type {
  AgyPlanStep,
  AgyStep,
  AgyStepKind,
  AgyStepMessage,
  AgyTerminalToolStatus,
  AgyToolEvent,
  AgyToolInputSummary,
  AgyToolState,
  AgyToolStatus,
} from './agy-types.ts'

const { maxStepChars, maxStepSummaryChars } = DESKTOP.work
const labels: Record<Exclude<AgyStepKind, 'computer'>, string> = {
  command: '执行命令', read: '读取文件', search: '搜索', list: '列出目录',
  edit: '修改文件', web: '访问网络', mcp: 'MCP 工具', tool: '调用工具',
}
const types: Record<string, Exclude<AgyStepKind, 'computer'>> = {
  execute: 'command', read: 'read', search: 'search', edit: 'edit', delete: 'edit', move: 'edit', fetch: 'web',
}

export const isTerminalToolStatus = (status: unknown): status is AgyTerminalToolStatus =>
  status === 'completed' || status === 'failed'

export function boundStepDetail(detail: string, maxChars = maxStepChars): string {
  return detail.length > 2 * maxChars ? detail.slice(0, maxChars) + detail.slice(-maxChars) : detail
}

export function mergeAgyToolFields(tool: AgyToolState, event: AgyToolEvent, maxEntries: number): void {
  if (event.name != null) tool.name = event.name
  if (event.kind != null) tool.kind = event.kind
  if (event.title != null) tool.title = event.title
  if (event.status != null) tool.status = typeof event.status === 'string' ? event.status : String(event.status)
  if (Array.isArray(event.locations)) {
    tool.locations = event.locations.slice(0, maxEntries).map(loc =>
      isRecord(loc) ? { path: loc.path, line: loc.line } : {})
  }
}

export function projectAgyStepMessage(step: AgyStep, limits: typeof DESKTOP.work, id?: string): AgyStepMessage {
  const content: StepContentResult = stepContent(step, limits)
  return {
    ...(id !== undefined && { id }),
    role: 'step', kind: step.kind, title: content.title, summary: content.summary,
    text: content.detail, status: step.status,
    ...(content.exitCode != null && { exitCode: content.exitCode }),
    ...(content.durationMs != null && { durationMs: content.durationMs }),
    ...(content.viewedImagePath && { viewedImagePath: content.viewedImagePath }),
    ...(content.appId && { appId: content.appId }),
  }
}

function category({ kind, name, mcp }: AgyToolState): Exclude<AgyStepKind, 'computer'> {
  if (mcp) return 'mcp'
  const toolName = string(name)
  if (/^(run_command|execute_command)$/i.test(toolName)) return 'command'
  if (/^(grep_search|find_by_name)$/i.test(toolName)) return 'search'
  if (/^(view_file|read_file|view_image)$/i.test(toolName)) return 'read'
  if (/^(list_dir|list_directory|list_files)$/i.test(toolName)) return 'list'
  if (/^(search_web|read_url_content)$/i.test(toolName)) return 'web'
  if (/^mcp[_./:]/i.test(toolName)) return 'mcp'
  return typeof kind === 'string' && Object.hasOwn(types, kind) ? types[kind] : 'tool'
}

const string = (value: unknown): string => typeof value === 'string' ? value : ''
const line = (value: unknown): string => string(value).replace(/[\r\n]+/g, ' ').trim().slice(0, maxStepSummaryChars + 1).toWellFormed()
const file = (cwd: string, path: string): string => isAbsolute(path) ? relative(cwd, path) || '.' : path
const distinct = (values: string[]): string => [...new Set(values.filter(Boolean))].join('\n')

// Keep only a bounded snapshot. Some providers resend the entire output on
// every update while others send new text blocks or status-only updates.
function output(previous: string | undefined, next: string): string | undefined {
  if (!next || previous?.endsWith(next)) return previous
  const detail = !previous || next.startsWith(previous) ? next : previous + '\n' + next
  // Leave the final truncation, omission label and masking to stepContent.
  return boundStepDetail(detail, maxStepChars)
}

function inputFields(raw: unknown): AgyToolInputSummary {
  const obj = isRecord(raw) ? raw : undefined
  const command = obj?.CommandLine ?? obj?.commandLine ?? obj?.command ?? obj?.cmd ?? raw
  const path = obj?.AbsolutePath ?? obj?.TargetFile ?? obj?.DirectoryPath ?? obj?.SearchPath ?? obj?.path ?? obj?.file_path ?? obj?.filePath
  const image: unknown = viewedImagePath(path, DESKTOP.work)
  return {
    command: line(Array.isArray(command) ? command.map(string).join(' ') : command),
    query: line(obj?.Query ?? obj?.query ?? obj?.Pattern ?? obj?.pattern),
    path: line(path),
    image: typeof image === 'string' ? image : undefined,
    url: line(obj?.Url ?? obj?.URL ?? obj?.url),
    cwd: line(obj?.Cwd ?? obj?.cwd),
  }
}

function outputText(raw: unknown): string {
  if (typeof raw === 'string') return raw
  const obj = isRecord(raw) ? raw : undefined
  const blocks = Array.isArray(raw) ? raw : obj?.content
  const content = Array.isArray(blocks)
    ? blocks.filter(b => isRecord(b) && b.type === 'text').map(b => isRecord(b) ? string(b.text) : '').join('\n')
    : ''
  const streams = distinct([string(obj?.stdout), string(obj?.stderr)])
  const result = streams || content || string(obj?.output) || string(obj?.result) || string(obj?.text) || string(obj?.message)
  const errMsg = isRecord(obj?.error) ? string(obj.error.message) : string(obj?.error)
  return distinct([result, errMsg])
}

export function agyStep(cwd: string, tool: AgyToolState, event: AgyToolEvent, status: AgyToolStatus): AgyStep | undefined {
  // A thought is never a visible tool transcript.
  if (tool.kind === 'think') return
  const kind = category(tool)
  const title = tool.kind === 'delete' ? '删除文件' : tool.kind === 'move' ? '移动文件' : labels[kind]
  if (event.rawInput != null) {
    tool.rawInput = event.rawInput
    tool.input = inputFields(event.rawInput)
  }
  const mcpMeta = isRecord(tool.mcp) ? tool.mcp : undefined
  const rawCua = cuaRegistry.projectCall({
    server: mcpMeta?.server || tool.server,
    tool: mcpMeta?.tool || tool.name,
    arguments: tool.rawInput,
  }, tool.cuaPrevious, DESKTOP.work)
  const cua = rawCua && rawCua.kind === 'computer' && typeof rawCua.title === 'string' && typeof rawCua.summary === 'string'
    ? {
        kind: 'computer' as const,
        title: rawCua.title,
        summary: rawCua.summary,
        ...(typeof rawCua.appId === 'string' && rawCua.appId && { appId: rawCua.appId }),
      }
    : undefined
  if (cua) tool.cuaPrevious = cua
  const input = tool.input ?? {}
  const locPath = tool.locations?.[0]?.path
  const locImage: unknown = !input.path ? viewedImagePath(locPath, DESKTOP.work) : undefined
  const image = kind === 'read' ? (input.image || (typeof locImage === 'string' ? locImage : '')) : ''
  const places = (tool.locations ?? [])
    .filter(loc => string(loc?.path))
    .map(loc => file(cwd, string(loc.path)) + (typeof loc.line === 'number' && Number.isSafeInteger(loc.line) ? ':' + loc.line : ''))
  const parts = Array.isArray(event.content) ? event.content : []
  const text: string[] = []
  for (const part of parts) {
    if (!isRecord(part)) continue
    if (part.type === 'content' && isRecord(part.content) && part.content.type === 'text') {
      text.push(string(part.content.text))
    }
    if (part.type === 'diff' && string(part.path)) tool.changed = line(file(cwd, string(part.path)))
  }
  const path = input.path ? file(cwd, input.path) : tool.changed
  const native = tool.title !== title && line(tool.title)
  const subject = kind === 'command' ? input.command || native : kind === 'web' ? input.url || input.query
    : kind === 'search' ? input.query : kind === 'mcp' ? line(tool.name) : path || input.query
  const summary = line(subject || places[0] || native || tool.name)
  const rawObj = isRecord(event.rawOutput) ? event.rawOutput : undefined
  const exitCode = rawObj?.exitCode ?? rawObj?.exit_code ?? rawObj?.ExitCode
  const durationMs = rawObj?.durationMs ?? rawObj?.duration_ms ?? rawObj?.DurationMs
  if (typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) tool.exitCode = exitCode
  if (typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0) tool.durationMs = durationMs
  const visible = text.join('\n')
  const result = outputText(event.rawOutput)
  tool.output = output(tool.output, visible.includes(result) ? visible : (output(visible, result) || ''))
  const directory = input.cwd && input.cwd !== cwd ? input.cwd : ''
  const context = distinct([path || '', ...places, input.query || '', input.url || '', directory].filter(v => v !== summary))
  const id = isRpcId(event.toolCallId) ? event.toolCallId : undefined
  if (cua) {
    return {
      type: 'step', id, kind: 'computer',
      title: cua.title, summary: line(cua.summary), status,
      detail: output(context, tool.output || '') || '',
      ...(cua.appId && { appId: cua.appId }),
      ...(tool.exitCode != null && { exitCode: tool.exitCode }),
      ...(tool.durationMs != null && { durationMs: tool.durationMs }),
    }
  }
  return {
    type: 'step', id, kind, title, summary, status,
    detail: output(context, tool.output || '') || '',
    ...(image && { viewedImagePath: image }),
    ...(tool.exitCode != null && { exitCode: tool.exitCode }),
    ...(tool.durationMs != null && { durationMs: tool.durationMs }),
  }
}

export function agyPlan(entries: unknown): AgyPlanStep | undefined {
  if (!Array.isArray(entries)) return
  const rows = entries.filter(entry => isRecord(entry) && string(entry.content).trim())
    .map(entry => ({
      content: isRecord(entry) ? string(entry.content) : '',
      status: isRecord(entry) ? entry.status : undefined,
    }))
  if (!rows.length) return
  const current = rows.find(entry => entry.status === 'in_progress') ?? rows.find(entry => entry.status !== 'completed')
  const detail = rows.map(({ content, status }) =>
    '- [' + (status === 'completed' ? 'x' : status === 'in_progress' ? '>' : ' ') + '] ' + line(content)).join('\n')
  const label = current ?? rows[rows.length - 1]
  return {
    type: 'step', id: 'turn/plan', kind: 'plan', title: '执行计划', status: current ? 'running' : 'completed',
    summary: line(label.content), detail,
  }
}
