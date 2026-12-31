/**
 * 桌面直连 Pi SDK 适配器：所有配置了厂商模型的桌宠主对话与单次辅助请求，
 * 均经由官方 @earendil-works/pi-agent-core + @earendil-works/pi-ai/api/openai-completions 执行。
 *
 * 约束：
 * - 不提供任何内置文件 / shell / 浏览器工具，仅暴露调用方显式授权的工具。
 * - 不读取本机 ~/.pi 或其他外部全权限插件配置。
 * - 优先加载打包产物 ./companion/pi-sdk.mjs；开发态回退到 node_modules 包。
 * - 绝不回退到自写 API 循环。
 */
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DESKTOP } from '../../core/contracts/spec.ts'
import { credentialFilter } from './providers/algorithms/credential-filter.ts'
import { fetchWithRetry, formatFetchError, formatHttpError } from '../shared/models/openai-stream.ts'
import { applyToolsDisabledPrompt, contextOverflow, createToolLoopGuard, isToolsUnsupportedError, toolsDisabledNotice } from '../shared/models/agent-loop.ts'

export interface PiProvider {
  readonly id?: string
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly model?: string
  readonly contextWindow?: number
}

export interface OpenAiContentPart {
  readonly type?: string
  readonly text?: string
}

export interface OpenAiToolCallLike {
  readonly id?: string
  readonly type?: string
  readonly name?: string
  readonly arguments?: unknown
  readonly function?: {
    readonly name?: string
    readonly arguments?: unknown
  }
}

export interface OpenAiMessageLike {
  readonly role?: string
  readonly content?: string | readonly OpenAiContentPart[] | null
  readonly tool_calls?: readonly OpenAiToolCallLike[]
  readonly tool_call_id?: string
  readonly name?: string
}

export interface OpenAiNormalizedToolCall {
  readonly id: string
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly arguments: string
  }
}

export interface OpenAiNormalizedMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: OpenAiNormalizedToolCall[]
  tool_call_id?: string
}

export interface OpenAiToolDefinition {
  readonly type?: string
  readonly function?: {
    readonly name?: string
    readonly description?: string
    readonly parameters?: Record<string, unknown>
  }
}

export interface PlainToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: string
}

export interface PiUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly totalTokens: number
  readonly cost: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly total: number
  }
}

export interface PiToolDeclaration {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface PiContentBlock {
  readonly type?: string
  readonly text?: string
  readonly id?: string
  readonly name?: string
  readonly arguments?: Record<string, unknown>
}

export interface PiMessage {
  readonly role: string
  readonly content?: string | readonly PiContentBlock[]
  readonly api?: string
  readonly provider?: string
  readonly model?: string
  readonly usage?: PiUsage
  readonly stopReason?: string
  readonly rawStopReason?: string
  readonly errorMessage?: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly isError?: boolean
  readonly timestamp?: number
  toolsAdded?: PiToolDeclaration[]
  toolsRemoved?: readonly string[]
}

export interface PiToolExecutionResult {
  readonly content: { type: 'text'; text: string }[]
  readonly details: Record<string, never>
  readonly isError?: boolean
}

export interface PiTool {
  readonly name: string
  readonly label: string
  readonly description: string
  readonly schema: Record<string, unknown>
  readonly parameters: { type: 'object' }
  execute(toolCallId: string, params: unknown, toolSignal?: AbortSignal): Promise<PiToolExecutionResult>
}

export interface PiModel {
  readonly id: string
  readonly name: string
  readonly api: 'openai-completions' | 'openai-responses'
  readonly provider: string
  readonly baseUrl: string
  readonly reasoning: boolean
  readonly thinkingLevelMap?: { readonly off: null }
  readonly input: readonly ['text']
  readonly cost: { readonly input: 0; readonly output: 0; readonly cacheRead: 0; readonly cacheWrite: 0 }
  readonly contextWindow: number
  readonly maxTokens: number
  readonly compat: Record<string, boolean | string>
}

export interface PiStreamEvent {
  readonly type: string
  readonly delta?: string
}

export interface PiStream extends AsyncIterable<PiStreamEvent> {
  result(): Promise<PiMessage>
}

export interface PiStreamOptions {
  readonly apiKey: string
  readonly fetch: typeof fetch
  readonly signal?: AbortSignal
  readonly maxRetries: number
  readonly onPayload?: (params: Record<string, unknown>) => Record<string, unknown>
}

export type PiStreamSimpleFn = (
  model: PiModel,
  context: { messages: PiMessage[] },
  options: PiStreamOptions,
) => PiStream | Promise<PiStream>

export interface PiAgentLoopContext {
  messages: PiMessage[]
  tools: PiTool[]
}

export interface PiAgentEvent {
  readonly type: string
  readonly assistantMessageEvent?: { readonly type?: string; readonly delta?: string }
  readonly toolCallId?: string
  readonly toolName?: string
  readonly args?: unknown
  readonly result?: { readonly content?: readonly PiContentBlock[] }
  readonly isError?: boolean
  readonly message?: PiMessage
}

export interface PiAgentConfig {
  readonly model: PiModel
  readonly apiKey: string
  readonly toolExecution: 'sequential'
  readonly convertToLlm: (msgs: PiMessage[]) => PiMessage[]
  readonly transformContext: (msgs: PiMessage[]) => Promise<PiMessage[]>
  readonly prepareRequest: (arg: { context: PiAgentLoopContext }) => Promise<{ context: PiAgentLoopContext }>
  readonly beforeToolCall: (arg: {
    toolCall: { readonly id: string; readonly name: string; readonly arguments: unknown }
  }) => Promise<{ block: true; reason: string; terminate?: true } | undefined>
  readonly afterToolCall: (arg: {
    toolCall: { readonly id: string; readonly name: string }
    readonly args: unknown
    readonly result: { readonly content?: readonly PiContentBlock[] }
    readonly isError?: boolean
  }) => Promise<{ content: PiContentBlock[] } | undefined>
  readonly finishTurn: (turn: {
    readonly message?: PiMessage
    readonly toolResults?: readonly unknown[]
  }) => Promise<{ action: 'end' | 'continue' } | undefined>
  readonly prepareNextTurn: (turn: {
    readonly context: PiAgentLoopContext
  }) => Promise<{ context: PiAgentLoopContext } | undefined>
}

export type PiRunAgentLoopFn = (
  prompts: PiMessage[],
  context: PiAgentLoopContext,
  config: PiAgentConfig,
  emit: (event: PiAgentEvent) => Promise<void> | void,
  signal: AbortSignal | undefined,
  streamFn: PiStreamSimpleFn,
) => Promise<unknown>

export interface PiSdk {
  readonly runAgentLoop: PiRunAgentLoopFn
  readonly streamSimple: PiStreamSimpleFn
  readonly streamResponsesSimple: PiStreamSimpleFn
}

export type PiSdkLoader = (options?: { readonly bundleUrl?: URL | string }) => Promise<PiSdk>

export interface PiContextPolicy {
  due?(messages: OpenAiNormalizedMessage[], tools: readonly OpenAiToolDefinition[]): boolean
  observe?(messages: OpenAiNormalizedMessage[], tools: readonly OpenAiToolDefinition[], tokens: number): void
  compact(reason: 'threshold' | 'overflow'): Promise<readonly OpenAiMessageLike[] | null>
}

export interface PiCompletionResult {
  readonly content: string
  readonly toolCalls: OpenAiNormalizedToolCall[]
  readonly finishReason: string
  readonly promptTokens?: number
}

export interface PiCompletionOptions {
  readonly provider: PiProvider
  readonly messages: readonly OpenAiMessageLike[]
  readonly tools?: readonly OpenAiToolDefinition[]
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly loadSdk?: PiSdkLoader
  readonly onDelta?: (delta: string, full: string) => void
}

export interface PiDirectTurnOptions {
  readonly provider: PiProvider
  readonly messages: readonly OpenAiMessageLike[]
  readonly tools?: readonly OpenAiToolDefinition[]
  readonly refreshTools?: () => readonly OpenAiToolDefinition[]
  readonly executeTool?: (call: PlainToolCall) => Promise<unknown> | unknown
  readonly maxSteps?: number
  readonly contextPolicy?: PiContextPolicy
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly onDelta?: (delta: string, full: string) => void
  readonly onToolCallStart?: () => void
  readonly onToolCall?: (call: PlainToolCall) => void
  readonly onToolResult?: (call: PlainToolCall, text: string) => void
  readonly onMessage?: (message: OpenAiNormalizedMessage) => void
  readonly loadSdk?: PiSdkLoader
}

interface PiHttpError extends Error {
  status?: number
  detail?: string
}

interface PiDiagnostics {
  check(text: unknown): void
  redact<T>(value: T): T | string
  lastHttp: { readonly status: number; readonly detail: string } | null
  lastError: Error | null
}

const BUNDLED_SDK_URL = new URL('./companion/pi-sdk.mjs', import.meta.url)
const OPENAI_ORIGIN = new URL(DESKTOP.work.textGeneration.endpoints.openai).origin
const GPT6_MODEL_RE = /^gpt-6(?:$|[.-])/i

let cachedSdkPromise: Promise<PiSdk> | null = null

function pickSdk(mod: Partial<Record<keyof PiSdk, unknown>>): PiSdk {
  if (
    typeof mod.runAgentLoop !== 'function' ||
    typeof mod.streamSimple !== 'function' ||
    typeof mod.streamResponsesSimple !== 'function'
  ) {
    throw new Error('Pi SDK 打包产物不完整：缺少 runAgentLoop、streamSimple 或 streamResponsesSimple。')
  }
  return {
    runAgentLoop: mod.runAgentLoop as PiRunAgentLoopFn,
    streamSimple: mod.streamSimple as PiStreamSimpleFn,
    streamResponsesSimple: mod.streamResponsesSimple as PiStreamSimpleFn,
  }
}

export async function loadPiSdk({ bundleUrl }: { readonly bundleUrl?: URL | string } = {}): Promise<PiSdk> {
  if (bundleUrl) {
    const href = bundleUrl instanceof URL ? bundleUrl.href : pathToFileURL(bundleUrl).href
    const mod = await import(href) as Partial<Record<keyof PiSdk, unknown>>
    return pickSdk(mod)
  }
  if (!cachedSdkPromise) {
    cachedSdkPromise = (async () => {
      try {
        if (existsSync(fileURLToPath(BUNDLED_SDK_URL))) {
          const mod = await import(BUNDLED_SDK_URL.href) as Partial<Record<keyof PiSdk, unknown>>
          return pickSdk(mod)
        }
        const [agentCore, openaiApi, responsesApi] = await Promise.all([
          import('@earendil-works/pi-agent-core') as Promise<{ runAgentLoop?: unknown }>,
          import('@earendil-works/pi-ai/api/openai-completions') as Promise<{ streamSimple?: unknown }>,
          import('@earendil-works/pi-ai/api/openai-responses') as Promise<{ streamSimple?: unknown }>,
        ])
        if (
          typeof agentCore.runAgentLoop !== 'function' ||
          typeof openaiApi.streamSimple !== 'function' ||
          typeof responsesApi.streamSimple !== 'function'
        ) {
          throw new Error('Pi SDK 导出不完整。')
        }
        return {
          runAgentLoop: agentCore.runAgentLoop as PiRunAgentLoopFn,
          streamSimple: openaiApi.streamSimple as PiStreamSimpleFn,
          streamResponsesSimple: responsesApi.streamSimple as PiStreamSimpleFn,
        }
      } catch (error) {
        cachedSdkPromise = null
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`Pi SDK 不可用：请先安装依赖或重新构建桌面端（${message}）`, { cause: error })
      }
    })()
  }
  return cachedSdkPromise
}

export function isContextOverflowError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if (!('status' in error) || typeof error.status !== 'number') return false
  const detail = 'detail' in error && error.detail
  return contextOverflow({ status: error.status, detail: detail || ('message' in error && error.message) })
}

function createZeroUsage(): PiUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function isOfficialOpenAiUrl(baseUrl: string | undefined): boolean {
  const endpoint = URL.parse(String(baseUrl || '').trim())
  return endpoint?.protocol === 'https:' && endpoint.origin === OPENAI_ORIGIN
}

function shouldUseResponsesApi(provider: PiProvider | undefined, hasTools: boolean): boolean {
  if (!hasTools) return false
  const modelId = String(provider?.model || '').trim()
  return isOfficialOpenAiUrl(provider?.baseUrl) && GPT6_MODEL_RE.test(modelId)
}

function resolveActiveStreamSimple(
  useResponses: boolean,
  streamSimple: PiStreamSimpleFn,
  streamResponsesSimple: PiStreamSimpleFn,
): PiStreamSimpleFn {
  const active = useResponses ? streamResponsesSimple : streamSimple
  if (useResponses && typeof active !== 'function') {
    throw new Error('Pi SDK 不可用：缺少 OpenAI Responses 适配器（streamResponsesSimple）。')
  }
  return active
}

function includeReasoningEncryptedContent(params: Record<string, unknown>): Record<string, unknown> {
  const current = Array.isArray(params.include) ? params.include : []
  if (current.includes('reasoning.encrypted_content')) return params
  return { ...params, include: [...current, 'reasoning.encrypted_content'] }
}

function buildPiModel(
  provider: PiProvider | undefined,
  { hasCustomFetch = false, useResponses = false }: { hasCustomFetch?: boolean; useResponses?: boolean } = {},
): PiModel {
  const rawBaseUrl = String(provider?.baseUrl || '').trim().replace(/\/$/, '')
  const baseUrl = rawBaseUrl || (hasCustomFetch ? 'https://local.invalid' : '')
  if (!baseUrl) throw new Error('尚未配置接口地址：请先在「设置 → 模型」填写 API 根地址。')
  const isOfficialOpenAi = isOfficialOpenAiUrl(baseUrl)
  const modelId = String(provider?.model || '').trim()
  if (!modelId) throw new Error('尚未选择模型：请先在「设置 → 模型」配置模型名称。')
  const rawWindow = provider?.contextWindow
  const contextWindow = typeof rawWindow === 'number' && Number.isSafeInteger(rawWindow) && rawWindow > 0
    ? rawWindow
    : DESKTOP.chat.context.defaultWindow
  if (useResponses) {
    return {
      id: modelId,
      name: modelId,
      api: 'openai-responses',
      // Keep provider='openai' so pi-ai's OPENAI_TOOL_CALL_PROVIDERS preserves
      // call_id|fc_itemId pairing across stateless multi-turn Responses continuations.
      provider: 'openai',
      baseUrl,
      reasoning: true,
      thinkingLevelMap: { off: null },
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens: 4096,
      compat: {
        supportsDeveloperRole: true,
        supportsMidConvoSystemMessages: false,
        supportsStrictMode: true,
        supportsOpenAIGrammarTools: false,
        supportsAdditionalTools: false,
        supportsToolSearch: false,
        supportsMaxOutputTokens: true,
      },
    }
  }
  return {
    id: modelId,
    name: modelId,
    api: 'openai-completions',
    provider: String(provider?.id || 'custom').trim() || 'custom',
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 4096,
    compat: {
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsUsageInStreaming: true,
      supportsFinishReason: false,
      supportsReasoningEffort: false,
      supportsMidConvoSystemMessages: false,
      maxTokensField: isOfficialOpenAi ? 'max_completion_tokens' : 'max_tokens',
      requiresNonNullAssistantContent: false,
    },
  }
}

function blockText(blocks: readonly PiContentBlock[] | undefined, separator: string): string {
  if (!Array.isArray(blocks)) return ''
  let out = ''
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]
    if (block && block.type === 'text' && typeof block.text === 'string') {
      if (separator && out) out += separator
      out += block.text
    }
  }
  return out
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return blockText(content as readonly PiContentBlock[], '')
  return ''
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function toToolDeclarations(definitions: readonly OpenAiToolDefinition[]): PiToolDeclaration[] {
  const out: PiToolDeclaration[] = []
  for (let i = 0; i < definitions.length; i += 1) {
    const fn = definitions[i]?.function
    if (!fn?.name) continue
    out.push({
      name: fn.name,
      description: String(fn.description || ''),
      parameters: fn.parameters && typeof fn.parameters === 'object'
        ? fn.parameters
        : { type: 'object', properties: {} },
    })
  }
  return out
}

function toPiMessages(messages: readonly OpenAiMessageLike[], model: PiModel): PiMessage[] {
  const now = Date.now()
  const toolNames = new Map<string, string>()
  const out: PiMessage[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (!msg || typeof msg.role !== 'string') continue
    if (msg.role === 'system') {
      out.push({ role: 'system', content: textFromContent(msg.content), timestamp: now })
    } else if (msg.role === 'user') {
      out.push({ role: 'user', content: textFromContent(msg.content), timestamp: now })
    } else if (msg.role === 'assistant') {
      const blocks: PiContentBlock[] = []
      const text = textFromContent(msg.content)
      if (text) blocks.push({ type: 'text', text })
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      for (let j = 0; j < toolCalls.length; j += 1) {
        const call = toolCalls[j]
        const name = call?.function?.name || call?.name || ''
        if (!name) continue
        const id = call?.id || `call_${out.length}_${blocks.length}`
        toolNames.set(id, name)
        blocks.push({
          type: 'toolCall',
          id,
          name,
          arguments: parseJsonObject(call?.function?.arguments ?? call?.arguments),
        })
      }
      out.push({
        role: 'assistant',
        content: blocks,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: createZeroUsage(),
        stopReason: toolCalls.length ? 'toolUse' : 'stop',
        timestamp: now,
      })
    } else if (msg.role === 'tool') {
      const toolCallId = msg.tool_call_id || ''
      out.push({
        role: 'toolResult',
        toolCallId,
        toolName: toolNames.get(toolCallId) || msg.name || 'tool',
        content: [{ type: 'text', text: textFromContent(msg.content) }],
        isError: false,
        timestamp: now,
      })
    }
  }
  return out
}

function toOpenAiMessage(piMessage: PiMessage | null | undefined): OpenAiNormalizedMessage | null {
  if (!piMessage) return null
  if (piMessage.role === 'assistant') {
    const content = Array.isArray(piMessage.content) ? piMessage.content : []
    const text = blockText(content, '')
    const toolCalls: OpenAiNormalizedToolCall[] = []
    for (let i = 0; i < content.length; i += 1) {
      const b = content[i]
      if (b && b.type === 'toolCall' && b.name) {
        toolCalls.push({
          id: b.id || '',
          type: 'function',
          function: { name: b.name, arguments: JSON.stringify(b.arguments ?? {}) },
        })
      }
    }
    const message: OpenAiNormalizedMessage = { role: 'assistant', content: text || (toolCalls.length ? null : '') }
    if (toolCalls.length) message.tool_calls = toolCalls
    return message
  }
  if (piMessage.role === 'toolResult') {
    return {
      role: 'tool',
      tool_call_id: piMessage.toolCallId,
      content: Array.isArray(piMessage.content) ? blockText(piMessage.content, '\n') : '',
    }
  }
  if (piMessage.role === 'user') return { role: 'user', content: textFromContent(piMessage.content) }
  if (piMessage.role === 'system') return { role: 'system', content: textFromContent(piMessage.content) }
  return null
}

function toPiTools(
  definitions: readonly OpenAiToolDefinition[],
  executeTool: PiDirectTurnOptions['executeTool'],
  signal: AbortSignal | undefined,
): PiTool[] {
  if (!Array.isArray(definitions) || !definitions.length || !executeTool) return []
  return toToolDeclarations(definitions).map(decl => ({
    name: decl.name,
    label: decl.name,
    description: decl.description,
    // Keep the full schema in `schema` for LLM declarations (`toolsAdded`),
    // while letting each authorized host tool run its own validation/error messages.
    schema: decl.parameters,
    parameters: { type: 'object' },
    async execute(toolCallId, params, toolSignal) {
      const activeSignal = toolSignal || signal
      activeSignal?.throwIfAborted()
      const plain: PlainToolCall = { id: toolCallId, name: decl.name, arguments: JSON.stringify(params ?? {}) }
      try {
        const output = await executeTool(plain)
        const text = typeof output === 'string' ? output : JSON.stringify(output ?? '')
        return { content: [{ type: 'text', text }], details: {} }
      } catch (error) {
        if (activeSignal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
        const detail = error instanceof Error ? error.message : String(error)
        return {
          content: [{ type: 'text', text: `工具执行失败：${detail}` }],
          details: {},
          isError: true,
        }
      }
    },
  }))
}

function promptTokensOf(usage: PiUsage | undefined): number {
  if (!usage) return 0
  return (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0)
}

function makeAbortError(signal: AbortSignal | undefined): unknown {
  return signal?.reason || Object.assign(new Error('Request aborted'), { name: 'AbortError' })
}

function jsonCompletionToSseResponse(payload: Record<string, unknown>, status: number, statusText: string): Response {
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const choice = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : null
  const message = choice?.message && typeof choice.message === 'object' ? choice.message as Record<string, unknown> : {}
  const delta: Record<string, unknown> = {}
  if (typeof message.content === 'string' && message.content) {
    delta.content = message.content
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    delta.tool_calls = (message.tool_calls as readonly OpenAiToolCallLike[]).map((call, index) => ({
      index,
      id: call?.id || `call_${Date.now().toString(36)}_${index}`,
      type: 'function',
      function: {
        name: call?.function?.name || '',
        arguments: typeof call?.function?.arguments === 'string'
          ? call.function.arguments
          : JSON.stringify(call?.function?.arguments ?? {}),
      },
    }))
  }
  const chunk: Record<string, unknown> = {
    id: payload.id || 'chatcmpl-nonstream',
    object: 'chat.completion.chunk',
    model: payload.model || '',
    choices: [{
      index: 0,
      delta,
      finish_reason: choice?.finish_reason || (delta.tool_calls ? 'tool_calls' : 'stop'),
    }],
    ...(payload.usage ? { usage: payload.usage } : {}),
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    status,
    statusText,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

function stripAuthHeader(headers: HeadersInit | undefined): HeadersInit | undefined {
  if (!headers) return headers
  if (headers instanceof Headers) {
    const next = new Headers(headers)
    next.delete('authorization')
    return next
  }
  if (Array.isArray(headers)) {
    return headers.filter(([key]) => String(key).toLowerCase() !== 'authorization')
  }
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') next[key] = value
  }
  return next
}

function createDiagnostics(secret: string | undefined): PiDiagnostics {
  const filter = credentialFilter(secret)
  return {
    check: text => filter.check(text),
    redact: value => filter.redact(value),
    lastHttp: null,
    lastError: null,
  }
}

/**
 * 包装 fetch 交给 Pi SDK 的 options.fetch：
 * - 无 API Key 时剥离 OpenAI SDK 的占位 Authorization 头，兼容本地/测试端点；
 * - 瞬断重试（如 UND_ERR_SOCKET）沿用共享 fetchWithRetry 并附带 connection: close；
 * - 将非流式 application/json 响应转换为 SSE 响应，仍由 Pi SDK 完成解析；
 * - 记录最近一次 HTTP 错误状态与正文，供 contextOverflow / toolsUnsupported / 中文报错使用。
 */
function createPiFetch(
  fetchImpl: typeof fetch | undefined,
  { hasApiKey, signal, diagnostics, retries = 2, retryDelayMs = 300 }: {
    hasApiKey: boolean
    signal: AbortSignal | undefined
    diagnostics: PiDiagnostics
    retries?: number
    retryDelayMs?: number
  },
): typeof fetch {
  const baseFetch = fetchImpl || globalThis.fetch
  return async (url, init = {}) => {
    const requestInit = hasApiKey ? init : { ...init, headers: stripAuthHeader(init.headers) }
    const activeSignal = init.signal || signal
    let response: Response
    try {
      response = await fetchWithRetry(url, { ...requestInit, redirect: 'error' }, {
        fetchImpl: baseFetch,
        signal: activeSignal,
        retries,
        retryDelayMs,
      })
    } catch (error) {
      const errObj = error instanceof Error ? error : null
      const cause = errObj && errObj.cause && typeof errObj.cause === 'object'
        ? errObj.cause as { message?: unknown }
        : null
      diagnostics.check(errObj?.message)
      diagnostics.check(cause?.message)
      diagnostics.lastError = errObj || new Error(String(error))
      throw error
    }
    if (!response.ok) {
      const detail = await response.clone().text().catch(() => '')
      diagnostics.lastHttp = { status: response.status, detail: String(diagnostics.redact(detail)) }
      return response
    }
    diagnostics.lastHttp = null
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase()
    if (contentType.includes('application/json')) {
      const payload: unknown = await response.json().catch(() => null)
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && Array.isArray((payload as { choices?: unknown }).choices)) {
        return jsonCompletionToSseResponse(payload as Record<string, unknown>, response.status, response.statusText)
      }
    }
    return response
  }
}

function enrichPiError(rawMessage: string | undefined, diagnostics: PiDiagnostics): PiHttpError {
  const http = diagnostics.lastHttp
  if (http) {
    const error: PiHttpError = new Error(formatHttpError(http.status, http.detail))
    error.status = http.status
    error.detail = http.detail
    return error
  }
  const causeErr = diagnostics.lastError
  if (causeErr) {
    const wrapped: PiHttpError = new Error(formatFetchError(causeErr))
    wrapped.cause = causeErr.cause || causeErr
    return wrapped
  }
  return new Error(String(diagnostics.redact(rawMessage) || 'Pi 模型请求失败'))
}

/**
 * 经 Pi SDK 发起一次单步补全（用于报告生成、历史压缩摘要等无工具/单次请求）。
 * 返回与旧 streamCompletion 同形的结果：{ content, toolCalls, finishReason, promptTokens? }。
 */
export async function runPiCompletion({
  provider,
  messages,
  tools = [],
  fetchImpl,
  signal,
  loadSdk = loadPiSdk,
  onDelta,
}: PiCompletionOptions): Promise<PiCompletionResult> {
  const { streamSimple, streamResponsesSimple } = await loadSdk()
  const toolDeclarations = toToolDeclarations(tools)
  const useResponses = shouldUseResponsesApi(provider, toolDeclarations.length > 0)
  const activeStreamSimple = resolveActiveStreamSimple(useResponses, streamSimple, streamResponsesSimple)
  const model = buildPiModel(provider, { hasCustomFetch: Boolean(fetchImpl), useResponses })
  const hasApiKey = Boolean(provider?.apiKey)
  const apiKey = hasApiKey ? provider.apiKey! : 'unused'
  const diagnostics = createDiagnostics(provider?.apiKey)
  const wrappedFetch = createPiFetch(fetchImpl, { hasApiKey, signal, diagnostics })
  const piMessages = toPiMessages(messages, model)
  const contextMessages: PiMessage[] = toolDeclarations.length
    ? (piMessages[0]?.role === 'system'
      ? [{ ...piMessages[0], toolsAdded: toolDeclarations }, ...piMessages.slice(1)]
      : [{ role: 'system', content: '', toolsAdded: toolDeclarations, timestamp: Date.now() }, ...piMessages])
    : piMessages

  const stream = await activeStreamSimple(model, { messages: contextMessages }, {
    apiKey,
    fetch: wrappedFetch,
    signal,
    maxRetries: 0,
    ...(useResponses ? { onPayload: includeReasoningEncryptedContent } : {}),
  })

  const output = credentialFilter(provider?.apiKey, onDelta)
  for await (const event of stream) {
    if (event.type === 'text_delta' && event.delta) output.write(event.delta)
  }
  const finalMessage = await stream.result()
  if (finalMessage.stopReason === 'aborted' || signal?.aborted) {
    throw makeAbortError(signal)
  }
  if (finalMessage.stopReason === 'error') {
    throw enrichPiError(finalMessage.errorMessage, diagnostics)
  }
  const openAi = toOpenAiMessage(finalMessage)
  output.finish(openAi)
  const tokens = promptTokensOf(finalMessage.usage)
  const finishReason = finalMessage.rawStopReason || (
    finalMessage.stopReason === 'toolUse' ? 'tool_calls'
      : finalMessage.stopReason === 'length' ? 'length'
        : 'stop'
  )
  return {
    content: openAi?.content || '',
    toolCalls: openAi?.tool_calls || [],
    finishReason,
    ...(tokens > 0 ? { promptTokens: tokens } : {}),
  }
}

/**
 * 经 Pi SDK 跑一轮带工具循环的对话。
 * - messages 为完整上下文（含可选 leading system、历史与末尾当前 user 输入）。
 * - 当前输入仅以 prompts 传入 runAgentLoop 一次，不会重复提交。
 * - 仅暴露 tools / refreshTools 返回的已授权工具。
 */
export async function runPiDirectTurn({
  provider,
  messages,
  tools = [],
  refreshTools,
  executeTool,
  maxSteps,
  contextPolicy,
  fetchImpl,
  signal,
  onDelta,
  onToolCallStart,
  onToolCall,
  onToolResult,
  onMessage,
  loadSdk = loadPiSdk,
}: PiDirectTurnOptions): Promise<{ text: string; steps: number }> {
  const { runAgentLoop, streamSimple, streamResponsesSimple } = await loadSdk()
  const hasApiKey = Boolean(provider?.apiKey)
  const apiKey = hasApiKey ? provider.apiKey! : 'unused'
  const diagnostics = createDiagnostics(provider?.apiKey)
  const wrappedFetch = createPiFetch(fetchImpl, { hasApiKey, signal, diagnostics })

  const allOpenAi = Array.isArray(messages) ? messages : []
  const lastIndex = allOpenAi.length - 1
  const currentUser = lastIndex >= 0 && allOpenAi[lastIndex]?.role === 'user' ? allOpenAi[lastIndex]! : null
  const priorOpenAi = currentUser ? allOpenAi.slice(0, lastIndex) : allOpenAi

  let activeDefs: readonly OpenAiToolDefinition[] = Array.isArray(tools) ? tools : []
  let activeTools = toPiTools(activeDefs, executeTool, signal)
  const hadTools = activeTools.length > 0
  const useResponses = shouldUseResponsesApi(provider, hadTools)
  const activeStreamSimple = resolveActiveStreamSimple(useResponses, streamSimple, streamResponsesSimple)
  const baseModel = buildPiModel(provider, { hasCustomFetch: Boolean(fetchImpl), useResponses })
  const guard = createToolLoopGuard()
  const blockedToolCallIds = new Set<string>()
  const recordedToolCallIds = new Set<string>()
  let useTools = true
  let disabledReason = ''
  let compacted = false
  let compactedPrefix: readonly OpenAiMessageLike[] | null = null
  const turnAppended: PiMessage[] = []
  let steps = 0
  let finalSummary = false
  let finalText = ''
  let lastRequestOpenAi: OpenAiNormalizedMessage[] = []
  const toolArgsById = new Map<string, string>()

  const priorPi = toPiMessages(priorOpenAi, baseModel)
  const promptPi = currentUser ? toPiMessages([currentUser], baseModel) : []
  const maxAllowedSteps = typeof maxSteps === 'number' && Number.isSafeInteger(maxSteps) && maxSteps > 0 ? maxSteps : null

  function stripToolFields(piMessages: readonly PiMessage[]): PiMessage[] {
    return piMessages.map(m => {
      if (m.role !== 'system') return m
      const { toolsAdded: _a, toolsRemoved: _r, ...rest } = m
      return rest
    })
  }

  function disableToolsInSystem(piMessages: readonly PiMessage[], reason: string): PiMessage[] {
    const cleaned = stripToolFields(piMessages)
    if (cleaned[0]?.role === 'system') {
      cleaned[0] = { ...cleaned[0], content: applyToolsDisabledPrompt(cleaned[0].content, reason) }
      return cleaned
    }
    const notice = toolsDisabledNotice(reason)
    return notice ? [{ role: 'system', content: notice, timestamp: Date.now() }, ...cleaned] : cleaned
  }

  function seedToolsOnSystem(piMessages: readonly PiMessage[]): PiMessage[] {
    if (piMessages[0]?.role !== 'system') return [...piMessages]
    const declarations = activeTools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.schema || t.parameters,
    }))
    const lead: PiMessage = { ...piMessages[0] }
    if (useTools && declarations.length) lead.toolsAdded = declarations
    else delete lead.toolsAdded
    delete lead.toolsRemoved
    return [lead, ...stripToolFields(piMessages.slice(1))]
  }

  function currentOpenAiMessages(piMessages: readonly PiMessage[]): OpenAiNormalizedMessage[] {
    const out: OpenAiNormalizedMessage[] = []
    for (let i = 0; i < piMessages.length; i += 1) {
      const msg = toOpenAiMessage(piMessages[i])
      if (msg) out.push(msg)
    }
    return out
  }

  function applyCompaction(replacementOpenAi: readonly OpenAiMessageLike[]): PiMessage[] {
    compacted = true
    compactedPrefix = replacementOpenAi
    const basePi = seedToolsOnSystem(toPiMessages(replacementOpenAi, baseModel))
    return [...basePi, ...turnAppended]
  }

  const piStreamFn: PiStreamSimpleFn = async (reqModel, transcriptContext, options) => {
    const requestMessages = currentOpenAiMessages(transcriptContext.messages)
    const effectiveToolsActive = useTools && activeTools.length > 0
    const requestDefs = effectiveToolsActive ? activeDefs : []
    lastRequestOpenAi = requestMessages
    let activeMessages = transcriptContext.messages
    if (!compacted && contextPolicy?.due?.(requestMessages, requestDefs)) {
      const replacement = await contextPolicy.compact('threshold')
      if (replacement) {
        const nextPi = applyCompaction(replacement)
        lastRequestOpenAi = currentOpenAiMessages(nextPi)
        activeMessages = nextPi
      }
    }

    diagnostics.lastHttp = null
    diagnostics.lastError = null
    // Always sync active authorized tools onto the leading system message so
    // mid-turn refreshTools() changes take effect even when supportsMidConvoSystemMessages is false.
    const syncedMessages = seedToolsOnSystem(activeMessages)
    const reason = effectiveToolsActive ? '' : (disabledReason || (hadTools ? 'revoked' : ''))
    const effectiveMessages = effectiveToolsActive
      ? syncedMessages
      : disableToolsInSystem(syncedMessages, reason)
    if (!effectiveToolsActive) lastRequestOpenAi = currentOpenAiMessages(effectiveMessages)
    return activeStreamSimple(reqModel, { messages: effectiveMessages }, {
      apiKey,
      fetch: wrappedFetch,
      signal: options?.signal || signal,
      maxRetries: 0,
      ...(useResponses ? { onPayload: includeReasoningEncryptedContent } : {}),
    })
  }

  // Wrap runAgentLoop so overflow / tools-unsupported retries happen cleanly through Pi
  // before any assistant message is committed.
  let overflowRetried = false
  let toolsRetried = false
  while (true) {
    const currentPrior = compactedPrefix
      ? toPiMessages(compactedPrefix.slice(0, compactedPrefix.at(-1)?.role === 'user' ? -1 : undefined), baseModel)
      : priorPi
    const currentPrompt = compactedPrefix && compactedPrefix.at(-1)?.role === 'user'
      ? toPiMessages([compactedPrefix.at(-1)!], baseModel)
      : promptPi
    const loopContext: PiAgentLoopContext = {
      messages: seedToolsOnSystem(currentPrior),
      tools: activeTools,
    }
    if (turnAppended.length > 0) {
      // Already executed tools during this turn; do not replay them.
      loopContext.messages = [...loopContext.messages, ...currentPrompt, ...turnAppended]
    }

    let output = credentialFilter(provider?.apiKey, onDelta)
    let stepToolStarted = false
    let stepError: unknown = null

    const emit = async (event: PiAgentEvent): Promise<void> => {
      if (event.type === 'message_start') {
        output = credentialFilter(provider?.apiKey, onDelta)
        stepToolStarted = false
        return
      }
      if (event.type === 'message_update') {
        if (signal?.aborted) return
        const ae = event.assistantMessageEvent
        if (ae?.type === 'toolcall_start' && !stepToolStarted) {
          stepToolStarted = true
          try { onToolCallStart?.() } catch { /* ignore */ }
        } else if (ae?.type === 'text_delta' && ae.delta && !stepToolStarted) {
          output.write(ae.delta)
        }
        return
      }
      if (event.type === 'tool_execution_start') {
        const id = event.toolCallId || ''
        const name = event.toolName || ''
        const argsText = JSON.stringify(event.args ?? {})
        toolArgsById.set(id, argsText)
        try { onToolCall?.({ id, name, arguments: argsText }) } catch { /* ignore */ }
        return
      }
      if (event.type === 'tool_execution_end') {
        const id = event.toolCallId || ''
        const name = event.toolName || ''
        const text = blockText(event.result?.content, '\n')
        const argsText = toolArgsById.get(id) || '{}'
        toolArgsById.delete(id)
        const wasBlocked = blockedToolCallIds.delete(id)
        const wasRecorded = recordedToolCallIds.delete(id)
        const call: PlainToolCall = { id, name, arguments: argsText }
        if (!signal?.aborted && !wasBlocked && !wasRecorded) {
          guard.record({ name, rawArgs: argsText, resultText: text, isError: event.isError === true })
        }
        try { onToolResult?.(call, text) } catch { /* ignore */ }
        return
      }
      if (event.type === 'message_end') {
        const msg = event.message
        if (msg?.role === 'assistant') {
          if (msg.stopReason === 'aborted' || signal?.aborted) {
            stepError = makeAbortError(signal)
            return
          }
          if (msg.stopReason === 'error') {
            stepError = enrichPiError(msg.errorMessage, diagnostics)
            return
          }
          const tokens = promptTokensOf(msg.usage)
          if (tokens > 0) {
            contextPolicy?.observe?.(lastRequestOpenAi, useTools ? activeDefs : [], tokens)
          }
          turnAppended.push(msg)
          const openAi = toOpenAiMessage(msg)
          output.finish(openAi)
          if (openAi) {
            const text = Array.isArray(msg.content) ? blockText(msg.content, '') : ''
            if (text) finalText = text
            try { onMessage?.(openAi) } catch { /* listener must not break loop */ }
          }
        } else if (msg?.role === 'toolResult') {
          turnAppended.push(msg)
          const openAi = toOpenAiMessage(msg)
          if (openAi) {
            try { onMessage?.(openAi) } catch { /* listener must not break loop */ }
          }
        }
      }
    }

    const config: PiAgentConfig = {
      model: baseModel,
      apiKey,
      toolExecution: 'sequential',
      convertToLlm: msgs => msgs,
      transformContext: async msgs => {
        if (!compactedPrefix) return msgs
        return [...seedToolsOnSystem(toPiMessages(compactedPrefix, baseModel)), ...turnAppended]
      },
      prepareRequest: async ({ context }) => {
        steps += 1
        return { context }
      },
      beforeToolCall: async ({ toolCall }) => {
        const preCheck = guard.check({ name: toolCall.name, rawArgs: toolCall.arguments })
        if (preCheck.blocked) {
          blockedToolCallIds.add(toolCall.id)
          return { block: true, reason: preCheck.message }
        }
        if (!useTools) {
          return { block: true, reason: toolsDisabledNotice(disabledReason || 'revoked'), terminate: true }
        }
        if (typeof refreshTools === 'function') {
          activeDefs = refreshTools()
          activeTools = toPiTools(activeDefs, executeTool, signal)
          if (!activeDefs.some(def => def?.function?.name === toolCall.name)) {
            return { block: true, reason: '该工具未授权或当前不可用，已拒绝执行。' }
          }
        }
        return undefined
      },
      afterToolCall: async ({ toolCall, args, result, isError }) => {
        if (signal?.aborted) return undefined
        const text = blockText(result?.content, '\n')
        const check = guard.record({
          name: toolCall.name,
          rawArgs: args,
          resultText: text,
          isError: isError === true,
        })
        recordedToolCallIds.add(toolCall.id)
        if (!check.newlyBlocked) return undefined
        const content: PiContentBlock[] = Array.isArray(result?.content) ? [...result.content] : []
        content.push({ type: 'text', text: check.message })
        return { content }
      },
      finishTurn: async turn => {
        if (turn.message?.stopReason === 'error' || turn.message?.stopReason === 'aborted') {
          return { action: 'end' }
        }
        if (finalSummary) return { action: 'end' }
        if ((turn.toolResults?.length ?? 0) > 0 && (guard.isExhausted() || (maxAllowedSteps !== null && steps >= maxAllowedSteps))) {
          finalSummary = true
          disabledReason = guard.isExhausted() ? 'repeated_blocked' : 'step_limit'
          return { action: 'continue' }
        }
        return undefined
      },
      prepareNextTurn: async turn => {
        if (finalSummary) {
          useTools = false
          activeDefs = []
          activeTools = []
          return { context: { ...turn.context, tools: [] } }
        }
        if (useTools && refreshTools) {
          activeDefs = refreshTools()
          activeTools = toPiTools(activeDefs, executeTool, signal)
          if (activeTools.length === 0 && hadTools && !disabledReason) disabledReason = 'revoked'
          return { context: { ...turn.context, tools: activeTools } }
        }
        return undefined
      },
    }

    if (turnAppended.length === 0 && currentPrompt.length > 0) {
      await runAgentLoop(currentPrompt, loopContext, config, emit, signal, piStreamFn)
    } else {
      // After an overflow/tools retry mid-turn (or empty prompt), avoid re-adding prompts.
      await runAgentLoop([], loopContext, config, emit, signal, piStreamFn)
    }

    if (!stepError) return { text: finalText, steps }
    if (signal?.aborted || (stepError instanceof Error && stepError.name === 'AbortError')) throw stepError

    if (!overflowRetried && !compacted && contextPolicy && isContextOverflowError(stepError)) {
      const replacement = await contextPolicy.compact('overflow')
      if (replacement) {
        overflowRetried = true
        compacted = true
        compactedPrefix = replacement
        continue
      }
    }
    if (!toolsRetried && activeTools.length && !isContextOverflowError(stepError) && isToolsUnsupportedError(stepError)) {
      toolsRetried = true
      useTools = false
      disabledReason = 'unsupported'
      activeDefs = []
      activeTools = []
      steps = Math.max(0, steps - 1)
      continue
    }
    throw stepError
  }
}
