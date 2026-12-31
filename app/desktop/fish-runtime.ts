/**
 * 桌面版鱼鱼的运行时：一条持久会话 + 工具登记 + 路由登记 + 投递。
 *
 *   runtime.tools.register(def, { when })   与 ctx.tools.register 同形
 *   runtime.routes.register({ kind, path, handler })  与 ctx.webServer.register 同形
 *   runtime.shim()                          给 installXxx(ctx, …) 用的 ctx
 *   runtime.send(text)                      主人发言，跑一轮（带工具）
 *   runtime.deliver(sessionId, text, opts)  旁白投递（日程 / 主动搭话 / ABS），对主人不可见
 *   runtime.subscribe(fn)                   会话变化（页面 SSE 用）
 *   runtime.on(event, fn)                   'turn/start' 'turn/end' 'tool/call' 'tool/result'
 *                                           'message' 'owner/message' 'context/compaction' 'reset'
 *
 * 会话落盘在桌面自己的目录（见 spec DESKTOP），刷新页面、重启桌宠都不会变成新对话。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { DESKTOP } from '../../core/contracts/spec.ts'
import { contextBudget, estimateTokens, prefixLength, reachesBudget } from './algorithms/chat-context.ts'
import { isSafeReportText } from './algorithms/work-report.ts'
import { summarizeHistory } from './chat-compaction.ts'
import { memoryUpdateBlock, turnMemory, type OpenAiToolCall, type ResidentSummaryLike, type TurnMemory } from './chat-memory.ts'
import { turnWorkHandoff, type TurnWorkHandoff } from './chat-work.ts'
import { formatHostContext } from './companion/prompt.ts'
import {
  runPiCompletion,
  runPiDirectTurn,
  type OpenAiMessageLike,
  type OpenAiNormalizedMessage,
  type OpenAiToolDefinition,
  type PiDirectTurnOptions,
  type PiProvider,
  type PiSdkLoader,
  type PlainToolCall,
} from './pi-direct.ts'
import type { ReportDeliveryInput, ReportDeliveryResult } from './work-report.ts'

export interface RuntimeLogger {
  warn?(...args: unknown[]): void
}

export interface ChatTargetOptions {
  readonly sessionId?: unknown
  readonly epoch?: unknown
}

export interface ChatTargetError {
  readonly ok: false
  readonly status: 409
  readonly code: 'STALE_SESSION' | 'STALE_EPOCH'
  readonly error: 'STALE_SESSION' | 'STALE_EPOCH'
  readonly message: string
}

export interface ChatSendOptions extends ChatTargetOptions {
  readonly selection?: unknown
  readonly executor?: unknown
  readonly clientMessageId?: string
}

export interface ChatTurnResult {
  readonly ok: boolean
  readonly error?: string
  readonly failure?: 'turn_cancelled' | 'model_not_configured' | 'turn_failed'
}

export type ChatAcceptResult =
  | {
    readonly ok: true
    readonly messageId: string
    readonly sessionId: string
    readonly epoch: string
    readonly executor: string
    readonly done: Promise<ChatTurnResult>
  }
  | {
    readonly ok: false
    readonly status: number
    readonly code: string
    readonly error: string
    readonly message: string
  }

export interface ChatErrorStatus {
  readonly message: string
  readonly code?: string
  readonly messageId: string
  readonly executor: string
}

export interface ChatStatus {
  readonly phase: 'ready'
  readonly error: ChatErrorStatus | null
}

export interface ChatVisibleMessage {
  readonly id: string
  readonly role: 'user' | 'fish'
  readonly text: string
  readonly time: string
  readonly at?: string
  readonly clientMessageId?: string
  readonly sendState?: 'queued' | 'running'
  readonly sourceRef?: { readonly sessionId: string; readonly seq: number }
  readonly turnMessageId?: string
  readonly streaming?: true
}

export interface ChatSnapshot {
  readonly ok: true
  readonly sessionId: string
  readonly epoch: string
  readonly running: boolean
  readonly status: ChatStatus
  readonly messages: ChatVisibleMessage[]
  readonly tools: string[]
  readonly executors: string[]
}

export interface SessionEntry {
  readonly id: string
  readonly at: string
  readonly role: string
  readonly content?: unknown
  readonly visible?: boolean
  readonly error?: boolean
  readonly source?: { readonly kind?: string; readonly reportKeys?: readonly string[]; readonly [key: string]: unknown }
  readonly tool_calls?: readonly OpenAiToolCall[]
  readonly tool_call_id?: string
  readonly implicitMemory?: boolean
  completed?: boolean
  memoryHandled?: boolean
  memoryOwner?: string
  readonly [key: string]: unknown
}

interface SessionCompaction {
  readonly throughId: string
  readonly summary: string
}

interface SessionUsage {
  readonly identity: string
  readonly tokens: number
  readonly estimate: number
}

interface SessionState {
  readonly version: number
  readonly sessionId: string
  readonly epoch: string
  readonly createdAt: string
  readonly entries: SessionEntry[]
  compaction?: SessionCompaction
  usage?: SessionUsage
}

interface SendMeta {
  readonly clientMessageId?: string
  sendState?: 'queued' | 'running'
}

export interface DesktopToolDef {
  readonly name: string
  readonly description?: string
  readonly parameters?: Record<string, unknown>
  readonly output?: {
    render?(args: unknown, value: unknown): unknown
  }
  execute(args: unknown, context: Record<string, unknown>): Promise<unknown> | unknown
}

export interface DesktopRouteSpec {
  readonly kind?: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (request: IncomingMessage, response: ServerResponse) => unknown
}

export interface ChatRouteTable {
  register(spec: DesktopRouteSpec): () => void
  match?(pathname: string): DesktopRouteSpec['handler'] | null
  list?(): { kind: 'exact' | 'prefix'; path: string }[]
}

interface RouteRecord {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: DesktopRouteSpec['handler']
}

interface ToolRecord {
  readonly def: DesktopToolDef
  readonly when: (() => boolean) | null
}

type Disposer = () => Promise<unknown> | unknown
type EventListener = (...args: unknown[]) => void

export interface DesktopRegistry {
  readonly tools: {
    register(def: DesktopToolDef, options?: { readonly when?: () => boolean }): () => void
    available(): DesktopToolDef[]
    definitions(): OpenAiToolDefinition[]
    has(name: string): boolean
    execute(name: string, rawArguments: unknown, exec?: Record<string, unknown>): Promise<string>
  }
  readonly routes: {
    register(spec: DesktopRouteSpec): () => void
    match(pathname: string): DesktopRouteSpec['handler'] | null
    list(): { kind: 'exact' | 'prefix'; path: string }[]
  }
  emit(event: string, ...args: unknown[]): void
  readonly notice: string
  bindSession(read: () => { sessionId: string; epoch: string }): () => void
  on(event: string, listener: EventListener): () => void
  provide(name: string, value: unknown): () => void
  shim(overrides?: {
    readonly on?: (event: string, listener: EventListener) => () => void
    readonly track?: (dispose: Disposer) => Disposer
  }): {
    readonly logger: {
      warn(...args: unknown[]): void
      info(): void
      debug(): void
      error(...args: unknown[]): void
    }
    readonly tools: DesktopRegistry['tools']
    readonly webServer: DesktopRegistry['routes']
    readonly on: (event: string, listener: EventListener) => () => void
    off(event: string, listener: EventListener): boolean
    effect(fn: () => unknown): void
    get(name: string): unknown
    readonly connection: { readonly requestRejection: typeof loopbackRejection }
  }
  track<T extends Disposer>(dispose: T): T
  close(): Promise<void>
}

export interface CodexTargetInfo {
  readonly model?: string
  readonly effort?: string
  readonly [key: string]: unknown
}

export interface CodexAdapterLike {
  available(options?: { readonly refresh?: boolean }): Promise<boolean> | boolean
  run(turn: Record<string, unknown>): Promise<{ text?: string; steps?: number }>
  close?: () => Promise<void> | void
}

export interface SelectionLockResult {
  readonly executor: 'pi' | 'codex'
  readonly selection?: unknown
  readonly provider?: PiProvider | null
  readonly target?: CodexTargetInfo
  readonly validateTarget?: () => void
}

export interface EpisodeCapabilityLike {
  readonly ownerId?: string
  readonly signal?: AbortSignal
  enabled?(): boolean
  residentSummary?(): ResidentSummaryLike | null | undefined
  beginTurn(
    meta: { sessionId: string; epoch: string; previous: () => { text: string; markHandled(): void } | undefined },
    entry: TurnEntry,
    signal: AbortSignal,
  ): ((name: string, args: Record<string, unknown>) => Promise<unknown> | unknown) | null | undefined
}

export interface FishRuntimeOptions {
  readonly sessionFile: string
  readonly registry?: DesktopRegistry
  readonly getProvider?: () => PiProvider | null | undefined
  readonly getCodex?: (target?: CodexTargetInfo) => CodexAdapterLike | null | undefined
  readonly lockSelection?: (executor: unknown, selection?: unknown) => SelectionLockResult | null | undefined
  readonly systemPrompt?: (tools?: readonly OpenAiToolDefinition[]) => string
  readonly assemblePrompt?: (input: {
    tools: readonly OpenAiToolDefinition[]
    residentText: string
    hostContext: string
    workInstructions: string
  }) => string
  readonly desktopName?: string
  readonly fallbackSend?: (text: string, options: Record<string, unknown>) => Promise<{ text?: string } | null | undefined>
  readonly workMemory?: (input: { messageId: string; epoch: string; text: unknown }) => ((query: string) => Promise<unknown> | unknown) | null | false | undefined
  readonly workHandoff?: (input: { sessionId: string; epoch: string; messageId: string; ownerText: string; signal: AbortSignal }) => TurnWorkHandoff
  readonly getEpisodes?: () => EpisodeCapabilityLike | null | undefined
  readonly sendTurn?: (text: string, options: Record<string, unknown>) => Promise<{ text?: string } | null | undefined>
  readonly executeTurn?: (turn: PiDirectTurnOptions & Record<string, unknown>) => Promise<{ text?: string; steps?: number }>
  readonly loadPiSdk?: PiSdkLoader
  readonly logger?: RuntimeLogger
  readonly fetchImpl?: typeof fetch
  readonly notice?: string
}

type TurnEntry = SessionEntry & { readonly content: string }

interface TurnJob {
  readonly source: Record<string, unknown> | null
  readonly resolve: (result: ChatTurnResult) => void
  readonly entry: TurnEntry
  readonly epoch: string
  readonly executor?: 'pi' | 'codex'
  readonly provider?: PiProvider | null
  readonly codex?: CodexAdapterLike
  readonly target?: CodexTargetInfo
  readonly validateTarget?: () => void
  handoff?: TurnWorkHandoff
  ownerVisible?: boolean
  finishCompaction?: (completed: boolean) => void
}

interface MemoryBaseline {
  readonly cycle: string
  readonly owner: string | undefined
  readonly start: number
  readonly text: string
  fingerprint: string
  readonly at: Date
}

interface CodexProbeState {
  readonly adapter: CodexAdapterLike | null
  available: boolean
  probed: boolean
  promise: Promise<boolean> | null
}

const VERSION = 1
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOOPBACK_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
const DSML_CONTAINER_RE = /<[|｜]{1,3}\s*DSML\s*[|｜]{1,3}\s*(function_calls|calls|invoke)\b[\s\S]*?(?:<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}\s*\1\s*>|$)/gi
const DSML_BLOCK_RE = /<[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>[\s\S]*?(?:<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>|$)/gi
const DSML_CLOSE_RE = /<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>/gi
const DSML_STREAM_TAIL_RE = /<[|｜]{1,3}(?:\s*D(?:S(?:M(?:L(?:\s*[|｜]*)?)?)?)?)?$/i
const TIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hour12: false }

let timeFormatTz: string | null = null
const timeLabelCache = new Map<string, string>()
let streamingMinuteBucket = -1
let streamingMinuteLabel = ''

function activeTimeFormatter(): Intl.DateTimeFormat {
  const fmt = new Intl.DateTimeFormat('zh-CN', TIME_FORMAT_OPTIONS)
  const tz = fmt.resolvedOptions().timeZone
  if (tz !== timeFormatTz) {
    timeFormatTz = tz
    timeLabelCache.clear()
    streamingMinuteBucket = -1
  }
  return fmt
}

function toLegacyDate(value: unknown): Date | null {
  if (typeof value === 'string' || typeof value === 'number' || value instanceof Date) return new Date(value)
  if (value === null || typeof value === 'boolean') return new Date(Number(value))
  if (value === undefined) return new Date(NaN)
  if (typeof value === 'symbol' || typeof value === 'bigint') return null
  const prim: unknown = value.valueOf()
  if (typeof prim === 'symbol' || typeof prim === 'bigint') return null
  if (typeof prim === 'string' || typeof prim === 'number' || prim instanceof Date) return new Date(prim)
  if (prim === null || typeof prim === 'boolean') return new Date(Number(prim))
  if (prim === undefined) return new Date(NaN)
  return new Date(String(value))
}

function timeLabel(fmt: Intl.DateTimeFormat, iso: unknown): string {
  if (typeof iso === 'string') {
    const cached = timeLabelCache.get(iso)
    if (cached !== undefined) return cached
    const date = new Date(iso)
    const label = Number.isNaN(date.getTime()) ? 'Invalid Date' : fmt.format(date)
    if (timeLabelCache.size >= 4096) timeLabelCache.clear()
    timeLabelCache.set(iso, label)
    return label
  }
  try {
    const date = toLegacyDate(iso)
    if (!date) return ''
    return Number.isNaN(date.getTime()) ? 'Invalid Date' : fmt.format(date)
  } catch {
    return ''
  }
}

function streamingTimeLabel(fmt: Intl.DateTimeFormat): string {
  const now = Date.now()
  const bucket = Math.floor(now / 60_000)
  if (bucket !== streamingMinuteBucket) {
    streamingMinuteBucket = bucket
    streamingMinuteLabel = fmt.format(now)
  }
  return streamingMinuteLabel
}

export function validateSessionTarget(
  sessionId: string,
  epoch: string,
  options: ChatTargetOptions | undefined,
): ChatTargetError | null {
  if (options?.sessionId !== undefined && options.sessionId !== sessionId) {
    return {
      ok: false,
      status: 409,
      code: 'STALE_SESSION',
      error: 'STALE_SESSION',
      message: '会话已变更，请刷新后重试。',
    }
  }
  if (options?.epoch !== undefined && String(options.epoch) !== String(epoch)) {
    return {
      ok: false,
      status: 409,
      code: 'STALE_EPOCH',
      error: 'STALE_EPOCH',
      message: '对话已重置，请刷新后重试。',
    }
  }
  return null
}

function hasToolCalls(entry: { readonly tool_calls?: readonly unknown[] } | null | undefined): boolean {
  return Array.isArray(entry?.tool_calls) && entry.tool_calls.length > 0
}

/**
 * 清理模型异常泄漏的内部工具调用标记（如 DeepSeek 偶发把嵌套的
 * `<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke ...><｜｜DSML｜｜ parameter ...>...</｜｜DSML｜｜ calls>`
 * 吐进 content 正文的情况）。流式阶段同时隐藏末尾尚未闭合的 DSML 前缀。
 */
export function sanitizeAssistantText(
  text: unknown,
  { streaming = false }: { readonly streaming?: boolean } = {},
): string {
  let out = String(text || '')
  if (!out) return ''
  // All DSML markers and partial streaming prefixes contain '<' and '|'/'｜'.
  if (!out.includes('<') || (!out.includes('|') && !out.includes('｜'))) {
    return streaming ? out.trimStart() : out.trim()
  }
  const before = out
  // 1. 先按容器标签名剥离嵌套 DSML 块（兼容半角 `|` 与全角 `｜`）
  out = out.replace(DSML_CONTAINER_RE, '')
  // 2. 再剥离其余独立/未闭合 DSML 块与孤立闭合标签
  out = out.replace(DSML_BLOCK_RE, '')
  out = out.replace(DSML_CLOSE_RE, '')
  if (streaming) {
    // 防止流式刚开始吐 `<｜` / `<｜｜DSML` 时在气泡里闪出半截标签
    out = out.replace(DSML_STREAM_TAIL_RE, '')
    // 流式阶段保留正常正文末尾空白避免抖动；仅在剥离了 DSML 时清理残留尾空白
    return out !== before ? out.trim() : out.trimStart()
  }
  return out.trim()
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (let i = 0; i < content.length; i += 1) {
    const part = content[i] as { type?: unknown; text?: unknown } | null | undefined
    if (part && part.type === 'text' && typeof part.text === 'string') out += part.text
  }
  return out
}

export function visibleAssistantText(entry: SessionEntry | null | undefined): string {
  if (!entry || entry.role !== 'assistant' || !entry.visible || entry.error || hasToolCalls(entry)) return ''
  return sanitizeAssistantText(textOf(entry.content))
}

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(value) + '\n')
  renameSync(temporary, file)
}

function freshSession(): SessionState {
  return {
    version: VERSION,
    sessionId: DESKTOP.sessionId,
    epoch: randomUUID(),
    createdAt: new Date().toISOString(),
    entries: [],
  }
}

function readSession(file: string): SessionState {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as Partial<SessionState>
      if (record.version === VERSION && Array.isArray(record.entries)) {
        return {
          ...freshSession(),
          ...record,
          entries: record.entries.filter(
            (entry): entry is SessionEntry => Boolean(entry && typeof entry === 'object' && typeof entry.role === 'string'),
          ),
        }
      }
    }
  } catch { /* missing or broken: start fresh */ }
  return freshSession()
}

function renderToolValue(def: DesktopToolDef | undefined, args: unknown, value: unknown, limit: number): string {
  let text = ''
  try {
    const parts = def?.output?.render?.(args, value)
    if (Array.isArray(parts)) {
      text = parts.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : '')).join('\n')
    } else if (typeof parts === 'string') {
      text = parts
    }
  } catch { text = '' }
  if (!text) {
    if (typeof value === 'string') text = value
    else {
      try { text = JSON.stringify(value) } catch { text = String(value) }
    }
  }
  if (text.length > limit) text = text.slice(0, limit) + `\n…（已截断，共 ${text.length} 字）`
  return text
}

/** 打断或崩溃可能留下没有结果的 tool_calls：补上占位结果，丢掉对不上的 tool 消息。 */
export function repairToolPairs<T extends OpenAiMessageLike>(
  messages: readonly T[],
): (T | { role: 'tool'; tool_call_id: string; content: string })[] {
  const out: (T | { role: 'tool'; tool_call_id: string; content: string })[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role === 'tool') continue
    out.push(message)
    const calls = message.tool_calls
    if (message.role !== 'assistant' || !Array.isArray(calls) || !calls.length) continue
    const results = new Map<unknown, T>()
    let cursor = index + 1
    while (cursor < messages.length && messages[cursor]!.role === 'tool') {
      const toolMsg = messages[cursor]!
      results.set(toolMsg.tool_call_id, toolMsg)
      cursor += 1
    }
    for (let i = 0; i < calls.length; i += 1) {
      const callId = calls[i]?.id
      out.push(results.get(callId) || { role: 'tool', tool_call_id: String(callId ?? ''), content: '（这次工具调用被打断了，没有结果）' })
    }
    index = cursor - 1
  }
  return out
}

function toModelMessage(entry: SessionEntry): OpenAiMessageLike {
  const message: {
    role: string
    content: unknown
    tool_calls?: readonly OpenAiToolCall[]
    tool_call_id?: string
  } = { role: entry.role, content: entry.content ?? '' }
  if (entry.role === 'assistant' && Array.isArray(entry.tool_calls) && entry.tool_calls.length) {
    message.tool_calls = entry.tool_calls
    if (!message.content) message.content = null
  }
  if (entry.role === 'tool') message.tool_call_id = entry.tool_call_id
  if (entry.role === 'user' && entry.source) {
    // 旁白不是主人说的话：明确标出来，人格里也写了不能伪造主人口吻。
    message.content = `【系统旁白·${entry.source.kind || 'internal'}｜不是主人说的话】\n${textOf(entry.content)}`
  }
  return message as OpenAiMessageLike
}

/**
 * 桌面宿主只听 127.0.0.1。导入导出等接口还会检查请求来源。
 * Host 必须是回环地址；带 Origin 时也必须是回环来源，挡住别的网页跨站调用。
 */
export function loopbackRejection(
  request: { readonly headers?: { readonly host?: string | string[]; readonly origin?: string | string[] } } | null | undefined,
): 403 | undefined {
  const host = request?.headers?.host
  if (host && !LOOPBACK_RE.test(String(host))) return 403
  const origin = request?.headers?.origin
  if (origin && origin !== 'null') {
    try {
      if (!LOOPBACK_RE.test(new URL(String(origin)).host)) return 403
    } catch {
      return 403
    }
  }
  return undefined
}

async function drainDisposers(disposers: Disposer[], logger: RuntimeLogger | undefined): Promise<void> {
  while (disposers.length) {
    const dispose = disposers.pop()!
    try { await dispose() } catch (error) {
      try { logger?.warn?.('[desktop/runtime] 资源释放失败', error) } catch { /* release other owners */ }
    }
  }
}

/** 通用登记不创建会话、读写文件或启动模型。宿主持有的登记可跨聊天插件重启继续服务。 */
export function createDesktopRegistry({
  logger,
  notice = '',
}: { readonly logger?: RuntimeLogger; readonly notice?: string } = {}): DesktopRegistry {
  const eventListeners = new Map<string, Set<EventListener>>()
  const toolDefs = new Map<string, ToolRecord>()
  const routeTable: RouteRecord[] = []
  const exactRoutes = new Map<string, RouteRecord>()
  const prefixRoutes: RouteRecord[] = []
  const services = new Map<string, { readonly value: unknown }>()
  const disposers: Disposer[] = []
  let currentSession: (() => { sessionId: string; epoch: string }) | null = null
  let closing: Promise<void> | null = null

  function assertOpen(): void {
    if (closing) throw new Error('DESKTOP_REGISTRY_CLOSED')
  }

  function warn(...args: unknown[]): void {
    try { logger?.warn?.(...args) } catch { /* best effort */ }
  }

  function emit(event: string, ...args: unknown[]): void {
    const listeners = eventListeners.get(event)
    if (!listeners) return
    for (const listener of listeners) {
      try { listener(...args) } catch (error) { warn('[desktop/runtime] listener failed', event, error) }
    }
  }

  /* ------------------------------------------------------------ tools */

  const tools: DesktopRegistry['tools'] = {
    register(def, options = {}) {
      assertOpen()
      if (!def || typeof def.name !== 'string' || !def.name.trim() || typeof def.execute !== 'function') {
        throw new TypeError('tool needs name and execute')
      }
      if (toolDefs.has(def.name)) throw new Error('DUPLICATE_TOOL: ' + def.name)
      const record: ToolRecord = { def, when: typeof options.when === 'function' ? options.when : null }
      toolDefs.set(def.name, record)
      return () => {
        if (toolDefs.get(def.name) === record) toolDefs.delete(def.name)
      }
    },
    available() {
      const out: DesktopToolDef[] = []
      for (const record of toolDefs.values()) {
        try {
          if (!record.when || record.when()) out.push(record.def)
        } catch { /* skip unavailable tool */ }
      }
      return out
    },
    definitions() {
      return tools.available().map(def => ({
        type: 'function',
        function: {
          name: def.name,
          description: String(def.description || '').slice(0, 4000),
          parameters: def.parameters && typeof def.parameters === 'object'
            ? def.parameters
            : { type: 'object', properties: {} },
        },
      }))
    },
    has(name) {
      return toolDefs.has(name)
    },
    async execute(name, rawArguments, exec = {}) {
      assertOpen()
      const record = toolDefs.get(name)
      if (!record) return `没有这个工具：${name}`
      try {
        if (record.when && !record.when()) return `工具 ${name} 当前不可用`
      } catch { return `工具 ${name} 当前不可用` }
      let args: unknown = {}
      if (typeof rawArguments === 'string' && rawArguments.trim()) {
        try { args = JSON.parse(rawArguments) } catch { return `工具参数不是合法 JSON：${rawArguments.slice(0, 200)}` }
      } else if (rawArguments && typeof rawArguments === 'object') {
        args = rawArguments
      }
      const value = await record.def.execute(args, { ...currentSession?.(), ...exec })
      return renderToolValue(record.def, args, value, DESKTOP.chat.maxToolResultChars)
    },
  }

  /* ----------------------------------------------------------- routes */

  const routes: DesktopRegistry['routes'] = {
    register({ kind = 'exact', path, handler }) {
      assertOpen()
      if ((kind !== 'exact' && kind !== 'prefix') || typeof path !== 'string' || !path.startsWith('/') || typeof handler !== 'function') {
        throw new TypeError('route needs kind, path and handler')
      }
      if (kind === 'exact') {
        if (exactRoutes.has(path) || prefixRoutes.some(entry => path.startsWith(entry.path))) {
          throw new Error('OVERLAPPING_ROUTE: ' + path)
        }
      } else if (routeTable.some(entry => entry.path === path
        || (entry.kind === 'prefix' && path.startsWith(entry.path))
        || entry.path.startsWith(path))) {
        throw new Error('OVERLAPPING_ROUTE: ' + path)
      }
      const record: RouteRecord = { kind, path, handler }
      routeTable.push(record)
      if (kind === 'exact') exactRoutes.set(path, record)
      else prefixRoutes.push(record)
      return () => {
        const index = routeTable.indexOf(record)
        if (index >= 0) routeTable.splice(index, 1)
        if (kind === 'exact') {
          if (exactRoutes.get(path) === record) exactRoutes.delete(path)
        } else {
          const pIndex = prefixRoutes.indexOf(record)
          if (pIndex >= 0) prefixRoutes.splice(pIndex, 1)
        }
      }
    },
    match(pathname) {
      const exact = exactRoutes.get(pathname)
      if (exact) return exact.handler
      for (let i = 0; i < prefixRoutes.length; i += 1) {
        const record = prefixRoutes[i]!
        if (pathname.startsWith(record.path)) return record.handler
      }
      return null
    },
    list() {
      return routeTable.map(record => ({ kind: record.kind, path: record.path }))
    },
  }

  const registry: DesktopRegistry = {
    tools,
    routes,
    emit,
    notice,
    bindSession(read) {
      assertOpen()
      if (currentSession) throw new Error('DUPLICATE_DESKTOP_SESSION')
      currentSession = read
      return () => { if (currentSession === read) currentSession = null }
    },

    on(event, listener) {
      assertOpen()
      let set = eventListeners.get(event)
      if (!set) {
        set = new Set()
        eventListeners.set(event, set)
      }
      set.add(listener)
      return () => { set.delete(listener) }
    },

    provide(name, value) {
      assertOpen()
      if (services.has(name)) throw new Error('DUPLICATE_SERVICE: ' + name)
      const record = { value }
      services.set(name, record)
      return () => { if (services.get(name) === record) services.delete(name) }
    },

    /** 供桌面模块注册路由和工具的最小 ctx。 */
    shim({ on = registry.on, track = registry.track } = {}) {
      return {
        logger: { warn, info: () => {}, debug: () => {}, error: warn },
        tools,
        webServer: routes,
        on,
        off: (event, listener) => eventListeners.get(event)?.delete(listener) ?? false,
        effect: fn => {
          assertOpen()
          try {
            const dispose = fn()
            if (typeof dispose === 'function') track(dispose as Disposer)
          } catch (error) { warn('[desktop/runtime] effect failed', error) }
        },
        get: name => services.get(name)?.value,
        connection: { requestRejection: loopbackRejection },
      }
    },

    track(dispose) {
      assertOpen()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },

    close() {
      if (!closing) {
        closing = Promise.resolve().then(async () => {
          await drainDisposers(disposers, logger)
          routeTable.length = 0
          exactRoutes.clear()
          prefixRoutes.length = 0
          toolDefs.clear()
          services.clear()
          eventListeners.clear()
          currentSession = null
        })
      }
      return closing
    },
  }
  return registry
}

export function createFishRuntime({
  sessionFile,
  getProvider,
  getCodex,
  lockSelection,
  systemPrompt = () => '',
  assemblePrompt,
  desktopName = 'macOS',
  fallbackSend,
  workMemory,
  workHandoff,
  getEpisodes,
  sendTurn,
  executeTurn,
  loadPiSdk,
  logger,
  fetchImpl,
  registry: suppliedRegistry,
  notice = suppliedRegistry?.notice ?? '',
}: FishRuntimeOptions) {
  const registry = suppliedRegistry || createDesktopRegistry({ logger, notice })
  const { tools, routes, emit } = registry
  const limits = DESKTOP.chat
  let session = readSession(sessionFile)
  let running = false
  let streaming = ''
  let status: ChatStatus = { phase: 'ready', error: null }
  let controller: AbortController | null = null
  const queue: TurnJob[] = []
  const sendMeta = new WeakMap<SessionEntry, SendMeta>()
  const changeListeners = new Set<() => void>()
  const disposers: Disposer[] = []
  const detach = registry.bindSession(() => ({ sessionId: session.sessionId, epoch: session.epoch }))
  let closing: Promise<void> | null = null
  let activeTurn: Promise<void> | null = null
  let codexProbeState: CodexProbeState = { adapter: null, available: false, probed: false, promise: null }
  let codexProbeTimer: ReturnType<typeof setImmediate> | null = null

  function activeCodexAdapter(target?: CodexTargetInfo): CodexAdapterLike | null {
    if (closing) return null
    try {
      const adapter = getCodex?.(target)
      return adapter && typeof adapter.run === 'function' && typeof adapter.available === 'function' ? adapter : null
    } catch {
      return null
    }
  }

  function probeCodex(): Promise<boolean> {
    const adapter = activeCodexAdapter()
    if (!adapter) {
      if (codexProbeState.adapter || codexProbeState.available) {
        codexProbeState = { adapter: null, available: false, probed: false, promise: null }
      }
      return Promise.resolve(false)
    }
    if (codexProbeState.adapter === adapter) {
      if (codexProbeState.promise) return codexProbeState.promise
      if (codexProbeState.probed) return Promise.resolve(codexProbeState.available)
    }
    const previousAvailable = codexProbeState.adapter === adapter ? codexProbeState.available : false
    const state: CodexProbeState = { adapter, available: false, probed: false, promise: null }
    codexProbeState = state
    state.promise = Promise.resolve()
      .then(() => adapter.available())
      .then(result => result === true, () => false)
      .then(ok => {
        if (codexProbeState !== state) return false
        state.promise = null
        state.probed = true
        state.available = ok && !closing && activeCodexAdapter() === adapter
        if (!closing && state.available !== previousAvailable) changed()
        return state.available
      })
    return state.promise
  }

  function availableExecutors(): string[] {
    const adapter = activeCodexAdapter()
    if (!adapter) return ['pi']
    if (codexProbeState.adapter === adapter && codexProbeState.available) {
      return ['pi', 'codex']
    }
    if (codexProbeState.adapter !== adapter || (!codexProbeState.probed && !codexProbeState.promise)) {
      if (!codexProbeTimer && !closing) {
        codexProbeTimer = setImmediate(() => {
          codexProbeTimer = null
          if (!closing) void probeCodex()
        })
      }
    }
    return ['pi']
  }

  function warn(...args: unknown[]): void {
    try { logger?.warn?.(...args) } catch { /* best effort */ }
  }

  function changed(): void {
    for (const listener of changeListeners) {
      try { listener() } catch { /* page listener must not stop the runtime */ }
    }
  }

  function persist(): void {
    try { writeJsonAtomic(sessionFile, session) }
    catch (error) { warn('[desktop/runtime] 会话写盘失败', error) }
  }

  function append<T extends { readonly role: string }>(entry: T, meta?: SendMeta): SessionEntry & T {
    const full = { ...entry, id: randomUUID(), at: new Date().toISOString() }
    if (meta) sendMeta.set(full, meta)
    // Queued sends are already visible. Keep each assistant/tool sequence contiguous on disk.
    const pending = entry.role !== 'user' && queue.length ? session.entries.lastIndexOf(queue[0]!.entry) : -1
    if (pending < 0) session.entries.push(full)
    else session.entries.splice(pending, 0, full)
    persist()
    emit('message', full, session)
    changed()
    return full
  }

  /* ------------------------------------------------------------- turns */

  let baseline: MemoryBaseline | undefined
  function modelMessages(entry: SessionEntry, memory: TurnMemory, handoff: TurnWorkHandoff): {
    prefix: SessionEntry[]
    previous: OpenAiMessageLike | null
    messages: OpenAiMessageLike[]
  } {
    let end = session.entries.lastIndexOf(entry)
    const checkpoint = session.compaction
    const cycle = session.epoch + ':' + (checkpoint?.throughId ?? '')
    const resident = memory.residentSummary
    if (resident) {
      if (baseline?.cycle !== cycle || baseline.owner !== entry.memoryOwner) {
        baseline = {
          cycle,
          owner: entry.memoryOwner,
          start: end,
          text: resident.text,
          fingerprint: resident.fingerprint,
          at: new Date(),
        }
      } else if (baseline.fingerprint !== resident.fingerprint) {
        session.entries.splice(end++, 0, {
          id: randomUUID(),
          at: new Date().toISOString(),
          role: 'assistant',
          content: memoryUpdateBlock(resident.text),
          visible: false,
          implicitMemory: true,
        })
        baseline.fingerprint = resident.fingerprint
        persist()
      }
    }
    const residentText = resident ? baseline!.text : ''
    const hostContext = desktopNotes(memory, resident ? baseline!.at : undefined, handoff)
    const workInstructions = handoff.definitions.length ? handoff.instructions : ''
    const system = assemblePrompt
      ? assemblePrompt({ tools: memory.definitions, residentText, hostContext, workInstructions })
      : [systemPrompt(memory.definitions), residentText, hostContext, workInstructions].filter(Boolean).join('\n\n')
    const through = checkpoint?.summary ? session.entries.findIndex(item => item.id === checkpoint.throughId) : -1
    const compacted = through >= 0 && through < end
    const start = compacted ? through + 1 : 0
    // A fresh baseline supersedes every implicit update from earlier checkpoints.
    const prefix: SessionEntry[] = []
    for (let i = start; i < end; i += 1) {
      const item = session.entries[i]!
      if (!item.error && (!item.implicitMemory || (resident && i >= baseline!.start))) prefix.push(item)
    }
    const history = repairToolPairs(prefix.map(toModelMessage))
    if (compacted && checkpoint) history.unshift({ role: 'user', content: '【历史摘要，仅供参考】\n' + checkpoint.summary })
    return {
      prefix,
      previous: compacted ? history[0]! : null,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...history,
        toModelMessage(entry),
      ],
    }
  }

  function previousInput(job: TurnJob): { text: string; markHandled(): void } | undefined {
    if (job.epoch !== session.epoch) return
    const end = session.entries.lastIndexOf(job.entry)
    let item: SessionEntry | undefined
    for (let i = end - 1; i >= 0; i -= 1) {
      const candidate = session.entries[i]!
      if (candidate.role === 'user' && candidate.visible && !candidate.source) {
        item = candidate
        break
      }
    }
    if (!item?.completed || item.error || item.memoryHandled || item.memoryOwner !== job.entry.memoryOwner) return
    return { text: textOf(item.content), markHandled() { item.memoryHandled = true; persist() } }
  }

  function notifyCompaction(job: TurnJob, driver: string, reason: unknown): void {
    if (closing || session.epoch !== job.epoch || job.finishCompaction) return
    const entries = session.entries.filter(item => item.role === 'user' && item.visible &&
      !item.source && item.completed && !item.error && !item.memoryHandled &&
      (!getEpisodes || (item.memoryOwner && item.memoryOwner === job.entry.memoryOwner)))
    const messages = entries.map(item => Object.freeze({ id: item.id, at: item.at, text: textOf(item.content) }))
    // Notify at compaction start. Only extraction waits for this turn's save/skip tools.
    const afterTurn = Promise.withResolvers<readonly { id: string; at: string; text: string }[]>()
    job.finishCompaction = completed => {
      const pending = completed ? messages.filter((_, i) => !entries[i]!.memoryHandled) : []
      afterTurn.resolve(Object.freeze(pending))
    }
    emit(
      'context/compaction',
      Object.freeze({ sessionId: session.sessionId, epoch: job.epoch, driver, reason, messages: Object.freeze(messages) }),
      afterTurn.promise,
    )
  }

  function desktopNotes(memory: TurnMemory, startedAt: Date | undefined, handoff: TurnWorkHandoff): string {
    const handoffTools = handoff.definitions.length ? handoff.definitions : []
    const names = [
      ...tools.available().map(def => def.name).filter(name => !memory.owns(name) && !handoff.owns(name)),
      ...memory.definitions.map(t => t.function.name),
      ...handoffTools.map(t => t.function.name),
    ]
    return formatHostContext({ desktopName, startedAt, toolNames: names })
  }

  function visibleCodexMessages(entry: SessionEntry, memory: TurnMemory, handoff: TurnWorkHandoff): OpenAiMessageLike[] {
    const end = session.entries.lastIndexOf(entry)
    const resident = memory.residentSummary
    const hostContext = desktopNotes(memory, undefined, handoff)
    const workInstructions = handoff.definitions.length ? handoff.instructions : ''
    const system = assemblePrompt
      ? assemblePrompt({ tools: memory.definitions, residentText: resident?.text || '', hostContext, workInstructions })
      : [systemPrompt(memory.definitions), resident?.text || '', hostContext, workInstructions].filter(Boolean).join('\n\n')
    const history: OpenAiMessageLike[] = []
    for (let i = 0; i < end; i += 1) {
      const item = session.entries[i]!
      if (
        (item.role !== 'user' && item.role !== 'assistant') ||
        item.visible !== true ||
        item.source ||
        item.error ||
        item.implicitMemory ||
        hasToolCalls(item)
      ) {
        continue
      }
      const content = item.role === 'assistant' ? sanitizeAssistantText(textOf(item.content)) : textOf(item.content)
      if (content) history.push({ role: item.role, content })
    }
    return [
      ...(system ? [{ role: 'system', content: system }] : []),
      ...history,
      { role: 'user', content: textOf(entry.content) },
    ]
  }

  async function runTurn(signal: AbortSignal, job: TurnJob): Promise<void> {
    const { source, entry } = job
    job.validateTarget?.()
    const executor = job.executor || 'pi'
    const episodes = !source ? getEpisodes?.() : null
    const active = episodes?.enabled?.() ? episodes : null
    if (active?.ownerId) entry.memoryOwner = active.ownerId
    const memorySignal = active?.signal ? AbortSignal.any([signal, active.signal]) : signal
    const execute = active?.beginTurn(
      { sessionId: session.sessionId, epoch: job.epoch, previous: () => previousInput(job) },
      entry,
      memorySignal,
    )
    const workSearch = !source ? workMemory?.({ messageId: entry.id, epoch: job.epoch, text: entry.content }) : null
    const memory = turnMemory({ execute, workSearch, signal: memorySignal, residentSummary: active?.residentSummary?.() })
    const isOwnerTurn = !source && entry.role === 'user' && entry.visible === true && !entry.source
    const handoff = isOwnerTurn && workHandoff
      ? workHandoff({ sessionId: session.sessionId, epoch: job.epoch, messageId: entry.id, ownerText: textOf(entry.content), signal })
      : turnWorkHandoff({})
    job.handoff = handoff
    job.ownerVisible = false
    const definitions = (): OpenAiToolDefinition[] => [
      ...tools.definitions().filter(tool => {
        const name = tool.function?.name || ''
        return !memory.owns(name) && !handoff.owns(name)
      }),
      ...memory.definitions,
      ...handoff.definitions,
    ]
    const executeAuthorizedTool = (call: PlainToolCall): Promise<unknown> | unknown => {
      signal.throwIfAborted()
      if (handoff.owns(call.name)) {
        try { return handoff.execute(call.name, JSON.parse(call.arguments || '{}')) }
        catch { return { ok: false, error: { code: 'INVALID_ARGUMENTS', message: '工具参数不是合法 JSON。' } } }
      }
      if (!memory.owns(call.name)) return tools.execute(call.name, call.arguments, { callId: call.id, signal, source })
      try { return memory.execute(call.name, JSON.parse(call.arguments)) } catch { return [] }
    }
    const baseCallbacks = {
      onCompaction: (reason: unknown, driver: string = executor) => {
        if (!signal.aborted) notifyCompaction(job, driver, reason)
      },
      onDelta: (_chunk: string, full: string) => {
        if (signal.aborted || stepHasToolCalls) return
        const next = sanitizeAssistantText(full, { streaming: true })
        if (next === streaming) return
        streaming = next
        changed()
      },
      onToolCallStart: () => {
        stepHasToolCalls = true
        if (streaming) {
          streaming = ''
          changed()
        }
      },
      onToolCall: (call: PlainToolCall) => !memory.owns(call.name) && !handoff.owns(call.name) && emit('tool/call', call, session),
      onToolResult: (call: PlainToolCall, text: string) => !memory.owns(call.name) && !handoff.owns(call.name) && emit('tool/result', call, text, session),
      onMessage: (message: OpenAiNormalizedMessage) => {
        if (signal.aborted) return
        if (message.role === 'assistant' && !hasToolCalls(message)) entry.completed = true
        streaming = ''
        stepHasToolCalls = false
        let filtered: OpenAiNormalizedMessage | null = memory.persistent(message)
        if (!filtered) return
        filtered = handoff.persistent(filtered)
        if (!filtered) return
        const cleanText = filtered.role === 'assistant' ? sanitizeAssistantText(textOf(filtered.content)) : ''
        const visible = filtered.role === 'assistant' && !hasToolCalls(filtered) && Boolean(cleanText)
        if (visible) job.ownerVisible = true
        append({ ...filtered, visible })
      },
    }
    streaming = ''
    let stepHasToolCalls = false

    // Codex CLI path: locked executor, never falls back to Pi, never reads hidden tool/internal entries.
    if (!sendTurn && executor === 'codex') {
      const codex = job.codex || activeCodexAdapter()
      if (!codex || activeCodexAdapter(job.target) !== codex) {
        throw Object.assign(new Error('Codex CLI 已停用或撤权，未发送本次消息。'), { code: 'CODEX_DISABLED' })
      }
      const codexMessages = visibleCodexMessages(entry, memory, handoff)
      await codex.run({
        sessionId: session.sessionId,
        epoch: job.epoch,
        entry,
        source: source || null,
        executor: 'codex',
        model: job.target?.model,
        effort: job.target?.effort,
        validateTarget: job.validateTarget,
        messages: codexMessages,
        tools: definitions(),
        refreshTools: definitions,
        executeTool: executeAuthorizedTool,
        signal,
        ...baseCallbacks,
      })
      return
    }

    const provider = !sendTurn && (job.provider !== undefined ? job.provider : getProvider?.())
    if (!provider) {
      const send = sendTurn || fallbackSend
      if (!send) {
        throw Object.assign(new Error('尚未配置模型：请先在「设置 → 模型」配置 API Key 与模型。'), { code: 'MODEL_NOT_CONFIGURED' })
      }
      const result = await send(textOf(entry.content), {
        signal,
        sessionId: job.epoch,
        memory,
        workHandoff: handoff,
        desktopName,
        onCompaction: (reason: unknown) => {
          if (!signal.aborted) notifyCompaction(job, 'pi', reason)
        },
      })
      signal.throwIfAborted()
      entry.completed = true
      const text = String(result?.text || '')
      job.ownerVisible = Boolean(sanitizeAssistantText(text))
      append({ role: 'assistant', content: text, visible: true })
      return
    }
    const context = modelMessages(entry, memory, handoff)
    const budget = contextBudget(provider, limits.context)
    const identity = JSON.stringify([provider.id, provider.model])
    const checkedFetch: typeof fetch | undefined = job.validateTarget
      ? (input, init) => {
          job.validateTarget!()
          return (fetchImpl || fetch)(input, init)
        }
      : fetchImpl
    const turnInput: PiDirectTurnOptions & Record<string, unknown> = {
      sessionId: session.sessionId,
      epoch: job.epoch,
      entry,
      source: source || null,
      executor: 'pi',
      provider,
      messages: context.messages,
      contextPolicy: {
        due(messages, defs) {
          const sample = session.usage?.identity === identity ? session.usage : null
          return reachesBudget(messages, defs, budget, sample)
        },
        observe(messages, defs, tokens) {
          if (!signal.aborted) session.usage = { identity, tokens, estimate: estimateTokens({ messages, tools: defs }) }
        },
        async compact(reason) {
          const count = prefixLength(context.prefix, reason === 'threshold' ? budget.recent : 0)
          const throughId = context.prefix[count - 1]?.id
          if (!throughId) return null
          signal.throwIfAborted()
          notifyCompaction(job, 'direct', reason)
          const history = repairToolPairs(context.prefix.slice(0, count).filter(item => !item.implicitMemory).map(toModelMessage))
          if (context.previous) history.unshift(context.previous)
          const summary = await summarizeHistory(history, {
            provider, fetchImpl: checkedFetch, signal, loadSdk: loadPiSdk,
          })
          signal.throwIfAborted()
          session.compaction = { throughId, summary }
          delete session.usage
          persist()
          return modelMessages(entry, memory, handoff).messages
        },
      },
      tools: definitions(),
      refreshTools: definitions,
      executeTool: executeAuthorizedTool,
      fetchImpl: checkedFetch,
      signal,
      loadSdk: loadPiSdk,
      ...baseCallbacks,
    }
    const runner = executeTurn || runPiDirectTurn
    await runner(turnInput)
  }

  async function pump(): Promise<void> {
    if (running) return
    const job = queue.shift()
    if (!job) return
    running = true
    const turnController = new AbortController()
    controller = turnController
    status = { phase: 'ready', error: null }
    const meta = sendMeta.get(job.entry)
    if (meta) meta.sendState = 'running'
    const event = { source: job.source || null, messageId: job.entry.id, epoch: job.epoch, sessionId: session.sessionId }
    emit('turn/start', event, session)
    changed()
    let error: unknown = null
    try {
      await runTurn(turnController.signal, job)
      turnController.signal.throwIfAborted()
    } catch (caught) {
      error = caught
      const errObj = caught && typeof caught === 'object'
        ? caught as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown; message?: unknown } }
        : null
      if (!turnController.signal.aborted && errObj?.name !== 'AbortError') {
        const reason = String(errObj?.message || caught)
        const cause = errObj?.cause
        const detail = cause && !reason.includes(String(cause.code || cause.message || ''))
          ? `${reason} (${[cause.code, cause.message].filter(Boolean).join(': ')})`
          : reason
        status = {
          phase: 'ready',
          error: {
            message: detail,
            ...(errObj?.code ? { code: String(errObj.code) } : {}),
            messageId: job.entry.id,
            executor: job.executor || 'pi',
          },
        }
        append({ role: 'assistant', content: `（没连上大脑：${detail}）`, visible: true, error: true })
      }
    } finally {
      if (!error && !closing && session.epoch === job.epoch && job.ownerVisible) {
        job.handoff?.commitReadTurns?.()
      }
      job.finishCompaction?.(!error && !closing && session.epoch === job.epoch)
      // A retained Pi callback cannot outlive its owner turn.
      turnController.abort()
      if (meta) delete meta.sendState
      running = false
      streaming = ''
      controller = null
      if (session.epoch === job.epoch) emit('turn/end', { ...event, error }, session)
      changed()
      const errObj = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; message?: unknown } : null
      const result: ChatTurnResult = {
        ok: !error,
        ...(error ? { error: String(errObj?.message || error) } : {}),
        ...(error && job.source?.kind === 'chonkyfish-schedule'
          ? {
              // 持久化记录只接收固定原因，不带模型错误正文、请求或凭据。
              failure: errObj?.name === 'AbortError'
                ? 'turn_cancelled'
                : errObj?.code === 'MODEL_NOT_CONFIGURED' ? 'model_not_configured' : 'turn_failed',
            }
          : {}),
      }
      job.resolve(result)
      if (queue.length) await pump()
    }
  }

  function rejectQueued(error: string): void {
    for (const job of queue.splice(0)) {
      const meta = sendMeta.get(job.entry)
      if (meta) delete meta.sendState
      job.resolve({ ok: false, error })
    }
  }

  function enqueue(
    source: Record<string, unknown> | null,
    entry: TurnEntry,
    lock: Partial<TurnJob> = {},
  ): Promise<ChatTurnResult> {
    return new Promise(resolve => {
      queue.push({ source, resolve, entry, epoch: session.epoch, ...lock })
      if (!running) activeTurn = pump()
    })
  }

  /* -------------------------------------------------------------- api */

  const runtime = {
    get sessionId() { return session.sessionId },
    get epoch() { return session.epoch },
    notice,
    tools,
    routes,

    /** 按需离线探测指定执行器可用性（仅在已授权启用时运行）。 */
    async ensureExecutor(name: string): Promise<boolean> {
      if (name === 'codex') return probeCodex()
      return name === 'pi'
    },

    // Native quick chat and voice can omit the picker payload. Capture the
    // persisted target before an asynchronous CLI probe, then recheck on accept.
    prepareSend(options: ChatSendOptions): Promise<ChatSendOptions> | ChatSendOptions {
      let next = options
      if (!sendTurn && lockSelection && next.selection === undefined) {
        try {
          const selected = lockSelection(next.executor)
          if (selected) next = { ...next, executor: selected.executor, selection: selected.selection }
        } catch { return { ...next, selection: null } }
      }
      if (next.executor === 'codex') return runtime.ensureExecutor('codex').then(() => next)
      return next
    },

    getExecutors(): string[] {
      return availableExecutors()
    },

    /** 同步校验并受理主人发言，锁定执行器与模型快照，返回用户消息 ID。 */
    acceptSend(text: string, options: ChatSendOptions = {}): ChatAcceptResult {
      if (closing) return { ok: false, status: 503, code: 'CLOSED', error: 'closed', message: '会话已关闭。' }
      const mismatch = validateSessionTarget(session.sessionId, session.epoch, options)
      if (mismatch) return mismatch
      const value = String(text || '').trim()
      if (!value) return { ok: false, status: 400, code: 'EMPTY_TEXT', error: 'empty-text', message: '消息不能为空。' }

      let executor: 'pi' | 'codex' = 'pi'
      if (options.executor !== undefined) {
        if (options.executor !== 'pi' && options.executor !== 'codex') {
          return { ok: false, status: 400, code: 'UNKNOWN_EXECUTOR', error: 'UNKNOWN_EXECUTOR', message: `不支持的执行器：${String(options.executor)}` }
        }
        executor = options.executor
      }

      const lock: {
        executor: 'pi' | 'codex'
        provider?: PiProvider | null
        codex?: CodexAdapterLike
        target?: CodexTargetInfo
        validateTarget?: () => void
      } = { executor }
      if (!sendTurn) {
        if (lockSelection) {
          try {
            const selected = lockSelection(options.executor, options.selection)
            if (!selected) throw new Error()
            Object.assign(lock, selected)
            executor = lock.executor
          } catch {
            return {
              ok: false,
              status: 409,
              code: 'MODEL_NOT_CONFIGURED',
              error: 'MODEL_NOT_CONFIGURED',
              message: '请在设置 → 模型中检查连接并重新选择模型。',
            }
          }
        }
        if (executor === 'codex') {
          const codex = activeCodexAdapter(lock.target)
          if (!codex) {
            return {
              ok: false,
              status: 409,
              code: 'CODEX_DISABLED',
              error: 'CODEX_DISABLED',
              message: 'Codex CLI 未启用或未授权，请先在插件管理中启用「桌宠 Codex CLI」。',
            }
          }
          if (codexProbeState.adapter !== codex || !codexProbeState.available) {
            return {
              ok: false,
              status: 409,
              code: 'CODEX_UNAVAILABLE',
              error: 'CODEX_UNAVAILABLE',
              message: 'Codex CLI 当前不可用，请检查本机安装与隔离能力。',
            }
          }
          lock.codex = codex
        } else {
          const provider = lock.provider ?? getProvider?.()
          if (!provider && !fallbackSend && !executeTurn) {
            return {
              ok: false,
              status: 409,
              code: 'MODEL_NOT_CONFIGURED',
              error: 'MODEL_NOT_CONFIGURED',
              message: '尚未配置模型：请先在「设置 → 模型」配置 API Key 与模型。',
            }
          }
          lock.provider = provider ? { ...provider } : null
        }
      }

      const clientMessageId = typeof options.clientMessageId === 'string' && UUID_RE.test(options.clientMessageId)
        ? options.clientMessageId.toLowerCase()
        : undefined
      const entry = append(
        { role: 'user', content: value, visible: true },
        { ...(clientMessageId ? { clientMessageId } : {}), sendState: 'queued' },
      )
      emit('owner/message', { text: value, messageId: entry.id, epoch: session.epoch, sessionId: session.sessionId }, session)
      const done = enqueue(null, entry, lock)
      return { ok: true, messageId: entry.id, sessionId: session.sessionId, epoch: session.epoch, executor, done }
    },

    /** 主人发言。返回整轮完成后的结果。 */
    async send(text: string, options: ChatSendOptions = {}): Promise<ChatTurnResult | ChatAcceptResult> {
      if (closing) return { ok: false, error: 'closed' }
      const value = String(text || '').trim()
      if (!value) return { ok: false, error: 'empty-text' }
      const prepared = runtime.prepareSend(options)
      const accepted = runtime.acceptSend(value, prepared instanceof Promise ? await prepared : prepared)
      if (!accepted.ok) return accepted
      return accepted.done
    },

    /**
     * 正在跑一轮时返回 agent-busy，由调用方（日程 / ABS / 主动消息）按自己的规则重试。
     */
    async deliver(
      sessionId: string,
      text: string,
      options: { readonly epoch?: string; readonly source?: object; readonly wait?: boolean } = {},
    ): Promise<
      | { ok: true; messageId: string; sessionId: string; epoch: string; done: Promise<ChatTurnResult> }
      | { ok: false; error: string }
    > {
      if (closing) return { ok: false, error: 'closed' }
      if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, error: 'missing-session-id' }
      if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'empty-text' }
      if (sessionId !== session.sessionId) return { ok: false, error: 'no-agent' }
      const epoch = session.epoch
      if (options.epoch !== undefined && options.epoch !== epoch) return { ok: false, error: 'no-agent' }
      if (running || queue.length) return { ok: false, error: 'agent-busy' }
      const source = options && typeof options.source === 'object' && options.source ? { ...options.source } : { kind: 'internal' }
      const entry = append({ role: 'user', content: text, visible: false, source })
      const done = enqueue(source, entry)
      if (options.wait) await done
      return { ok: true, messageId: entry.id, sessionId, epoch, done }
    },

    /**
     * 工作台主动汇报：仅本次向无工具模型（或隔离模式 Pi）传入脱敏素材，
     * 绝不把原始工作内容写入会话日志、记忆或伪造主人消息。
     */
    async deliverReport(sessionId: string, {
      systemPrompt: reportSystem = '',
      promptText = '',
      fallbackText = '',
      reportKeys = [],
      quiet = false,
      signal: externalSignal,
      canCommit = () => true,
    }: Partial<ReportDeliveryInput> = {}): Promise<ReportDeliveryResult & { sessionId?: string; fallbackUsed?: boolean; quiet?: boolean }> {
      if (closing) return { ok: false, error: 'closed' }
      if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, error: 'missing-session-id' }
      if (sessionId !== session.sessionId) return { ok: false, error: 'no-agent' }
      if (typeof promptText !== 'string' || !promptText.trim()) return { ok: false, error: 'empty-text' }
      if (running || queue.length) return { ok: false, error: 'agent-busy' }
      if (!canCommit()) return { ok: false, error: 'revoked' }
      if (reportKeys.length) {
        const keySet = new Set(reportKeys)
        const alreadyVisible = session.entries.some(item =>
          item.role === 'assistant' &&
          item.visible === true &&
          item.source?.kind === DESKTOP.work.companion.reportSourceKind &&
          Array.isArray(item.source.reportKeys) &&
          item.source.reportKeys.some(key => keySet.has(key)),
        )
        if (alreadyVisible) return { ok: false, error: 'already-visible' }
      }

      const startEpoch = session.epoch
      const startSessionId = session.sessionId
      const localController = new AbortController()
      const combinedSignal = externalSignal
        ? AbortSignal.any([localController.signal, externalSignal])
        : localController.signal
      const source = {
        kind: DESKTOP.work.companion.reportSourceKind,
        ephemeral: true,
        quiet: Boolean(quiet),
        ...(reportKeys.length ? { reportKeys: [...reportKeys] } : {}),
      }
      const reportMessageId = randomUUID()
      const event = { source, ephemeral: true, messageId: reportMessageId, epoch: startEpoch, sessionId: startSessionId }
      running = true
      controller = localController
      status = { phase: 'ready', error: null }
      emit('turn/start', event, session)
      changed()

      let finalText = ''
      let fallbackUsed = false
      let turnError: unknown = null
      try {
        const timeout = AbortSignal.timeout(DESKTOP.work.companion.reportTimeoutMs)
        const modelSignal = AbortSignal.any([combinedSignal, timeout])
        const provider = !sendTurn ? getProvider?.() : null
        if (provider) {
          const result = await runPiCompletion({
            provider,
            messages: [
              ...(reportSystem ? [{ role: 'system', content: reportSystem }] : []),
              { role: 'user', content: promptText },
            ],
            tools: [],
            fetchImpl,
            signal: modelSignal,
            loadSdk: loadPiSdk,
          })
          const cleaned = sanitizeAssistantText(result.content || '')
          if (result.finishReason === 'stop' && !result.toolCalls.length && isSafeReportText(cleaned)) {
            finalText = cleaned
          }
        } else {
          const send = sendTurn || fallbackSend
          if (send) {
            const result = await send(promptText, { signal: modelSignal, reportPrompt: reportSystem, tools: [] })
            const cleaned = sanitizeAssistantText(result?.text || '')
            if (isSafeReportText(cleaned)) finalText = cleaned
          }
        }
      } catch (caught) {
        turnError = caught
      }

      try {
        if (closing || session.epoch !== startEpoch || session.sessionId !== startSessionId || localController.signal.aborted || externalSignal?.aborted || !canCommit()) {
          return { ok: false, error: 'revoked' }
        }
        if (!finalText) {
          const safeFallback = sanitizeAssistantText(fallbackText)
          if (!isSafeReportText(safeFallback)) return { ok: false, error: 'report-empty' }
          finalText = safeFallback
          fallbackUsed = true
        }
        const entry = append({
          role: 'assistant',
          content: finalText,
          visible: true,
          source: {
            kind: DESKTOP.work.companion.reportSourceKind,
            quiet: Boolean(quiet),
            ...(fallbackUsed ? { fallback: true } : {}),
            ...(reportKeys.length ? { reportKeys: [...reportKeys] } : {}),
          },
        })
        return { ok: true, messageId: entry.id, sessionId: startSessionId, fallbackUsed, quiet: Boolean(quiet) }
      } finally {
        localController.abort()
        running = false
        streaming = ''
        controller = null
        if (session.epoch === startEpoch) emit('turn/end', { ...event, error: turnError }, session)
        changed()
        if (queue.length) void pump()
      }
    },

    stop(options: ChatTargetOptions = {}): { ok: true } | ChatTargetError {
      const mismatch = validateSessionTarget(session.sessionId, session.epoch, options)
      if (mismatch) return mismatch
      try { controller?.abort() } catch { /* already done */ }
      return { ok: true }
    },

    reset(options: ChatTargetOptions = {}): { ok: true; sessionId: string; epoch: string } | { ok: false; error: string } | ChatTargetError {
      if (closing) return { ok: false, error: 'closed' }
      const mismatch = validateSessionTarget(session.sessionId, session.epoch, options)
      if (mismatch) return mismatch
      runtime.stop()
      rejectQueued('reset')
      if (session.entries.length) {
        const archive = join(dirname(sessionFile), DESKTOP.files.archive, `${session.createdAt.replace(/[:.]/g, '-')}-${session.epoch.slice(0, 8)}.json`)
        try { writeJsonAtomic(archive, session) } catch (error) { warn('[desktop/runtime] 归档失败', error) }
      }
      session = freshSession()
      status = { phase: 'ready', error: null }
      persist()
      emit('reset', session)
      changed()
      return { ok: true, sessionId: session.sessionId, epoch: session.epoch }
    },

    isRunning(): boolean {
      return running
    },

    getStatus(): ChatStatus {
      return { phase: status.phase, error: status.error }
    },

    /** 页面看到的消息：主人发言与鱼鱼的最终可见回复（排除中间 tool_calls 步骤与泄漏标记）；跑的时候带一条流式草稿。 */
    getMessages(): ChatVisibleMessage[] {
      const fmt = activeTimeFormatter()
      const list: ChatVisibleMessage[] = []
      let currentTurnId: string | null = null
      const entries = session.entries
      const sid = session.sessionId
      const reportKind = DESKTOP.work.companion.reportSourceKind
      for (let seq = 0; seq < entries.length; seq += 1) {
        const entry = entries[seq]!
        if (entry.role === 'user') currentTurnId = entry.id
        if (!entry.visible) continue
        if (entry.role === 'user') {
          const meta = sendMeta.get(entry)
          const msg: {
            id: string
            role: 'user'
            text: string
            time: string
            at: string
            clientMessageId?: string
            sendState?: 'queued' | 'running'
          } = { id: entry.id, role: 'user', text: textOf(entry.content), time: timeLabel(fmt, entry.at), at: entry.at }
          if (meta?.clientMessageId) msg.clientMessageId = meta.clientMessageId
          if (meta?.sendState) msg.sendState = meta.sendState
          list.push(msg)
        } else if (entry.role === 'assistant') {
          const voiceClean = visibleAssistantText(entry)
          const clean = entry.error ? textOf(entry.content).trim() : voiceClean
          if (!clean) continue
          const msg: {
            id: string
            role: 'fish'
            text: string
            time: string
            at: string
            sourceRef?: { readonly sessionId: string; readonly seq: number }
            turnMessageId?: string
          } = { id: entry.id, role: 'fish', text: clean, time: timeLabel(fmt, entry.at), at: entry.at }
          // sourceRef.seq is the real session.entries index matching voice.js sessionQuery.
          if (voiceClean) msg.sourceRef = { sessionId: sid, seq }
          if (entry.source?.kind !== reportKind && currentTurnId) msg.turnMessageId = currentTurnId
          list.push(msg)
        }
      }
      if (running && streaming) {
        list.push({ id: 'streaming', role: 'fish', text: streaming, time: streamingTimeLabel(fmt), streaming: true })
      }
      return list
    },

    /** 完整日志（含旁白、工具），供记忆等模块使用。 */
    getEntries(): SessionEntry[] {
      return session.entries.slice()
    },

    snapshot(): ChatSnapshot {
      return {
        ok: true,
        sessionId: session.sessionId,
        epoch: session.epoch,
        running,
        status: runtime.getStatus(),
        messages: runtime.getMessages(),
        tools: tools.available().map(def => def.name),
        executors: availableExecutors(),
      }
    },

    subscribe(listener: () => void): () => void {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      changeListeners.add(listener)
      return () => { changeListeners.delete(listener) }
    },

    on(event: string, listener: EventListener): () => void {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      return runtime.track(registry.on(event, listener))
    },
    provide(name: string, value: unknown): () => void {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      return runtime.track(registry.provide(name, value))
    },
    shim() {
      return registry.shim({ on: runtime.on, track: runtime.track })
    },
    track<T extends Disposer>(dispose: T): T {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      if (!suppliedRegistry) return registry.track(dispose)
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },

    close(): Promise<void> {
      if (!closing) {
        closing = Promise.resolve().then(async () => {
          if (codexProbeTimer) { clearImmediate(codexProbeTimer); codexProbeTimer = null }
          runtime.stop()
          rejectQueued('closed')
          await activeTurn
          await drainDisposers(disposers, logger)
          changeListeners.clear()
          detach()
          if (!suppliedRegistry) await registry.close()
        })
      }
      return closing
    },
  }

  if (!existsSync(sessionFile)) persist()
  if (activeCodexAdapter()) {
    codexProbeTimer = setImmediate(() => {
      codexProbeTimer = null
      if (!closing) void probeCodex()
    })
  }
  return runtime
}
