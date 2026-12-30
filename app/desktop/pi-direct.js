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
import { DESKTOP } from '../../core/contracts/spec.js'
import { credentialFilter } from './providers/algorithms/credential-filter.js'
import { fetchWithRetry, formatFetchError, formatHttpError } from '../shared/models/openai-stream.js'
import { applyToolsDisabledPrompt, createToolLoopGuard, isToolsUnsupportedError, toolsDisabledNotice } from '../shared/models/agent-loop.js'

const BUNDLED_SDK_URL = new URL('./companion/pi-sdk.mjs', import.meta.url)
const OPENAI_ORIGIN = new URL(DESKTOP.work.textGeneration.endpoints.openai).origin

let cachedSdkPromise = null

export async function loadPiSdk({ bundleUrl } = {}) {
  const pickSdk = mod => {
    if (
      typeof mod.runAgentLoop !== 'function' ||
      typeof mod.streamSimple !== 'function' ||
      typeof mod.streamResponsesSimple !== 'function'
    ) {
      throw new Error('Pi SDK 打包产物不完整：缺少 runAgentLoop、streamSimple 或 streamResponsesSimple。')
    }
    return {
      runAgentLoop: mod.runAgentLoop,
      streamSimple: mod.streamSimple,
      streamResponsesSimple: mod.streamResponsesSimple,
    }
  }
  if (bundleUrl) {
    const mod = await import(bundleUrl instanceof URL ? bundleUrl.href : pathToFileURL(bundleUrl).href)
    return pickSdk(mod)
  }
  if (!cachedSdkPromise) {
    cachedSdkPromise = (async () => {
      try {
        if (existsSync(fileURLToPath(BUNDLED_SDK_URL))) {
          const mod = await import(BUNDLED_SDK_URL.href)
          return pickSdk(mod)
        }
        const [agentCore, openaiApi, responsesApi] = await Promise.all([
          import('@earendil-works/pi-agent-core'),
          import('@earendil-works/pi-ai/api/openai-completions'),
          import('@earendil-works/pi-ai/api/openai-responses'),
        ])
        if (
          typeof agentCore.runAgentLoop !== 'function' ||
          typeof openaiApi.streamSimple !== 'function' ||
          typeof responsesApi.streamSimple !== 'function'
        ) {
          throw new Error('Pi SDK 导出不完整。')
        }
        return {
          runAgentLoop: agentCore.runAgentLoop,
          streamSimple: openaiApi.streamSimple,
          streamResponsesSimple: responsesApi.streamSimple,
        }
      } catch (error) {
        cachedSdkPromise = null
        throw new Error(`Pi SDK 不可用：请先安装依赖或重新构建桌面端（${String(error?.message || error)}）`, { cause: error })
      }
    })()
  }
  return cachedSdkPromise
}

export function isContextOverflowError(error) {
  return [400, 413, 422].includes(error?.status) &&
    /context_length_exceeded|maximum context length|context window (?:is )?(?:full|exceeded)|exceeds? (?:the )?(?:model.s )?(?:maximum )?context (?:length|window)/i.test(String(error?.detail || error?.message || ''))
}

function createZeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

const GPT6_MODEL_RE = /^gpt-6(?:$|[.-])/i

function isOfficialOpenAiUrl(baseUrl) {
  const endpoint = URL.parse(String(baseUrl || '').trim())
  return endpoint?.protocol === 'https:' && endpoint.origin === OPENAI_ORIGIN
}

function shouldUseResponsesApi(provider, hasTools) {
  if (!hasTools) return false
  const modelId = String(provider?.model || '').trim()
  return isOfficialOpenAiUrl(provider?.baseUrl) && GPT6_MODEL_RE.test(modelId)
}

function includeReasoningEncryptedContent(params) {
  const current = Array.isArray(params?.include) ? params.include : []
  if (current.includes('reasoning.encrypted_content')) return params
  return { ...params, include: [...current, 'reasoning.encrypted_content'] }
}

function buildPiModel(provider, { hasCustomFetch = false, useResponses = false } = {}) {
  const rawBaseUrl = String(provider?.baseUrl || '').trim().replace(/\/$/, '')
  const baseUrl = rawBaseUrl || (hasCustomFetch ? 'https://local.invalid' : '')
  if (!baseUrl) throw new Error('尚未配置接口地址：请先在「设置 → 模型」填写 API 根地址。')
  const isOfficialOpenAi = isOfficialOpenAiUrl(baseUrl)
  const modelId = String(provider?.model || '').trim()
  if (!modelId) throw new Error('尚未选择模型：请先在「设置 → 模型」配置模型名称。')
  const contextWindow = Number.isSafeInteger(provider?.contextWindow) && provider.contextWindow > 0
    ? provider.contextWindow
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

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('')
  }
  return ''
}

function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function toPiMessages(messages, model) {
  const now = Date.now()
  const toolNames = new Map()
  const out = []
  for (const msg of messages || []) {
    if (!msg || typeof msg.role !== 'string') continue
    if (msg.role === 'system') {
      out.push({ role: 'system', content: textFromContent(msg.content), timestamp: now })
    } else if (msg.role === 'user') {
      out.push({ role: 'user', content: textFromContent(msg.content), timestamp: now })
    } else if (msg.role === 'assistant') {
      const blocks = []
      const text = textFromContent(msg.content)
      if (text) blocks.push({ type: 'text', text })
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      for (const call of toolCalls) {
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

function toOpenAiMessage(piMessage) {
  if (!piMessage) return null
  if (piMessage.role === 'assistant') {
    const content = Array.isArray(piMessage.content) ? piMessage.content : []
    const text = content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
    const toolCalls = content
      .filter(b => b && b.type === 'toolCall' && b.name)
      .map(b => ({
        id: b.id,
        type: 'function',
        function: { name: b.name, arguments: JSON.stringify(b.arguments ?? {}) },
      }))
    const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') }
    if (toolCalls.length) message.tool_calls = toolCalls
    return message
  }
  if (piMessage.role === 'toolResult') {
    const text = Array.isArray(piMessage.content)
      ? piMessage.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
      : ''
    return { role: 'tool', tool_call_id: piMessage.toolCallId, content: text }
  }
  if (piMessage.role === 'user') {
    return { role: 'user', content: textFromContent(piMessage.content) }
  }
  if (piMessage.role === 'system') {
    return { role: 'system', content: textFromContent(piMessage.content) }
  }
  return null
}

function toPiTools(definitions, executeTool, signal) {
  if (!Array.isArray(definitions) || !definitions.length || !executeTool) return []
  return definitions
    .filter(def => def?.function?.name)
    .map(def => {
      const fn = def.function
      const schema = fn.parameters && typeof fn.parameters === 'object'
        ? fn.parameters
        : { type: 'object', properties: {} }
      return {
        name: fn.name,
        label: fn.name,
        description: String(fn.description || ''),
        // Keep the full schema in `schema` for LLM declarations (`toolsAdded`),
        // while letting each authorized host tool run its own validation/error messages
        // (e.g. fish_mcp_configure checking env/headers/workEnabled, work_* validating refs).
        schema,
        parameters: { type: 'object' },
        async execute(toolCallId, params, toolSignal) {
          const activeSignal = toolSignal || signal
          activeSignal?.throwIfAborted()
          const plain = { id: toolCallId, name: fn.name, arguments: JSON.stringify(params ?? {}) }
          try {
            const output = await executeTool(plain)
            const text = typeof output === 'string' ? output : JSON.stringify(output ?? '')
            return { content: [{ type: 'text', text }], details: {} }
          } catch (error) {
            if (activeSignal?.aborted || error?.name === 'AbortError') throw error
            return {
              content: [{ type: 'text', text: `工具执行失败：${String(error?.message || error)}` }],
              details: {},
              isError: true,
            }
          }
        },
      }
    })
}

function promptTokensOf(usage) {
  if (!usage) return 0
  return (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0)
}

function jsonCompletionToSseResponse(payload, status, statusText) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
  const message = choice?.message || {}
  const delta = {}
  if (typeof message.content === 'string' && message.content) {
    delta.content = message.content
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    delta.tool_calls = message.tool_calls.map((call, index) => ({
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
  const chunk = {
    id: payload?.id || 'chatcmpl-nonstream',
    object: 'chat.completion.chunk',
    model: payload?.model || '',
    choices: [{ index: 0, delta, finish_reason: choice?.finish_reason || (delta.tool_calls ? 'tool_calls' : 'stop') }],
    ...(payload?.usage ? { usage: payload.usage } : {}),
  }
  const sse = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
  return new Response(sse, {
    status,
    statusText,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

function stripAuthHeader(headers) {
  if (!headers) return headers
  if (headers instanceof Headers) {
    const next = new Headers(headers)
    next.delete('authorization')
    return next
  }
  if (Array.isArray(headers)) {
    return headers.filter(([key]) => String(key).toLowerCase() !== 'authorization')
  }
  const next = {}
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') next[key] = value
  }
  return next
}

/**
 * 包装 fetch 交给 Pi SDK 的 options.fetch：
 * - 无 API Key 时剥离 OpenAI SDK 的占位 Authorization 头，兼容本地/测试端点；
 * - 瞬断重试（如 UND_ERR_SOCKET）沿用共享 fetchWithRetry 并附带 connection: close；
 * - 将非流式 application/json 响应转换为 SSE 响应，仍由 Pi SDK 完成解析；
 * - 记录最近一次 HTTP 错误状态与正文，供 contextOverflow / toolsUnsupported / 中文报错使用。
 */
function createPiFetch(fetchImpl, { hasApiKey, signal, diagnostics, retries = 2, retryDelayMs = 300 }) {
  const baseFetch = fetchImpl || globalThis.fetch
  return async (url, init = {}) => {
    const requestInit = hasApiKey ? init : { ...init, headers: stripAuthHeader(init.headers) }
    const activeSignal = init.signal || signal
    let response
    try {
      response = await fetchWithRetry(url, { ...requestInit, redirect: 'error' }, {
        fetchImpl: baseFetch,
        signal: activeSignal,
        retries,
        retryDelayMs,
      })
    } catch (error) {
      diagnostics.check(error?.message)
      diagnostics.check(error?.cause?.message)
      diagnostics.lastError = error
      throw error
    }
    if (!response.ok) {
      const detail = await response.clone().text().catch(() => '')
      diagnostics.lastHttp = { status: response.status, detail: diagnostics.redact(detail) }
      return response
    }
    diagnostics.lastHttp = null
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase()
    if (contentType.includes('application/json')) {
      const payload = await response.json().catch(() => null)
      if (payload && typeof payload === 'object' && Array.isArray(payload.choices)) {
        return jsonCompletionToSseResponse(payload, response.status, response.statusText)
      }
    }
    return response
  }
}

function enrichPiError(rawMessage, diagnostics) {
  const http = diagnostics.lastHttp
  if (http) {
    const error = new Error(formatHttpError(http.status, http.detail))
    error.status = http.status
    error.detail = http.detail
    return error
  }
  const causeErr = diagnostics.lastError
  if (causeErr) {
    const wrapped = new Error(formatFetchError(causeErr))
    wrapped.cause = causeErr.cause || causeErr
    return wrapped
  }
  return new Error(diagnostics.redact(rawMessage) || 'Pi 模型请求失败')
}

function piMessageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('')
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
}) {
  const { streamSimple, streamResponsesSimple } = await loadSdk()
  const toolDeclarations = tools
    .filter(t => t?.function?.name)
    .map(t => ({
      name: t.function.name,
      description: String(t.function.description || ''),
      parameters: t.function.parameters && typeof t.function.parameters === 'object'
        ? t.function.parameters
        : { type: 'object', properties: {} },
    }))
  const useResponses = shouldUseResponsesApi(provider, toolDeclarations.length > 0)
  const activeStreamSimple = useResponses ? streamResponsesSimple : streamSimple
  if (useResponses && typeof activeStreamSimple !== 'function') {
    throw new Error('Pi SDK 不可用：缺少 OpenAI Responses 适配器（streamResponsesSimple）。')
  }
  const model = buildPiModel(provider, { hasCustomFetch: Boolean(fetchImpl), useResponses })
  const hasApiKey = Boolean(provider?.apiKey)
  const apiKey = hasApiKey ? provider.apiKey : 'unused'
  const diagnostics = credentialFilter(provider?.apiKey)
  const wrappedFetch = createPiFetch(fetchImpl, { hasApiKey, signal, diagnostics })
  const piMessages = toPiMessages(messages, model)
  const contextMessages = toolDeclarations.length
    ? (piMessages[0]?.role === 'system'
      ? [{ ...piMessages[0], toolsAdded: toolDeclarations }, ...piMessages.slice(1)]
      : [{ role: 'system', content: '', toolsAdded: toolDeclarations, timestamp: Date.now() }, ...piMessages])
    : piMessages

  const stream = activeStreamSimple(model, { messages: contextMessages }, {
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
    throw signal?.reason || Object.assign(new Error('Request aborted'), { name: 'AbortError' })
  }
  if (finalMessage.stopReason === 'error') {
    throw enrichPiError(finalMessage.errorMessage, diagnostics)
  }
  const openAi = toOpenAiMessage(finalMessage)
  output.finish(openAi)
  const tokens = promptTokensOf(finalMessage.usage)
  const finishReason = finalMessage.rawStopReason || (finalMessage.stopReason === 'toolUse' ? 'tool_calls' : finalMessage.stopReason === 'length' ? 'length' : 'stop')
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
}) {
  const { runAgentLoop, streamSimple, streamResponsesSimple } = await loadSdk()
  const hasApiKey = Boolean(provider?.apiKey)
  const apiKey = hasApiKey ? provider.apiKey : 'unused'
  const diagnostics = credentialFilter(provider?.apiKey)
  const wrappedFetch = createPiFetch(fetchImpl, { hasApiKey, signal, diagnostics })

  const allOpenAi = Array.isArray(messages) ? messages : []
  const lastIndex = allOpenAi.length - 1
  const currentUser = lastIndex >= 0 && allOpenAi[lastIndex]?.role === 'user' ? allOpenAi[lastIndex] : null
  const priorOpenAi = currentUser ? allOpenAi.slice(0, lastIndex) : allOpenAi

  let activeDefs = Array.isArray(tools) ? tools : []
  let activeTools = toPiTools(activeDefs, executeTool, signal)
  const hadTools = activeTools.length > 0
  const useResponses = shouldUseResponsesApi(provider, hadTools)
  const activeStreamSimple = useResponses ? streamResponsesSimple : streamSimple
  if (useResponses && typeof activeStreamSimple !== 'function') {
    throw new Error('Pi SDK 不可用：缺少 OpenAI Responses 适配器（streamResponsesSimple）。')
  }
  const baseModel = buildPiModel(provider, { hasCustomFetch: Boolean(fetchImpl), useResponses })
  const guard = createToolLoopGuard()
  const blockedToolCallIds = new Set()
  const recordedToolCallIds = new Set()
  let useTools = true
  let disabledReason = ''
  let compacted = false
  let compactedPrefix = null
  const turnAppended = []
  let steps = 0
  let finalSummary = false
  let lastError = null
  let finalText = ''
  let lastRequestOpenAi = allOpenAi
  const toolArgsById = new Map()

  const priorPi = toPiMessages(priorOpenAi, baseModel)
  const promptPi = currentUser ? toPiMessages([currentUser], baseModel) : []
  const maxAllowedSteps = Number.isSafeInteger(maxSteps) && maxSteps > 0 ? maxSteps : null

  function disableToolsInSystem(piMessages, reason) {
    const cleaned = piMessages.map(m => {
      if (m.role !== 'system') return m
      const { toolsAdded: _a, toolsRemoved: _r, ...rest } = m
      return rest
    })
    if (cleaned[0]?.role === 'system') {
      cleaned[0] = { ...cleaned[0], content: applyToolsDisabledPrompt(cleaned[0].content, reason) }
      return cleaned
    }
    const notice = toolsDisabledNotice(reason)
    return notice ? [{ role: 'system', content: notice, timestamp: Date.now() }, ...cleaned] : cleaned
  }

  function seedToolsOnSystem(piMessages) {
    if (piMessages[0]?.role !== 'system') return piMessages
    const declarations = activeTools.map(t => ({ name: t.name, description: t.description, parameters: t.schema || t.parameters }))
    const lead = { ...piMessages[0] }
    if (useTools && declarations.length) lead.toolsAdded = declarations
    else delete lead.toolsAdded
    delete lead.toolsRemoved
    return [lead, ...piMessages.slice(1).map(m => {
      if (m.role !== 'system') return m
      const { toolsAdded: _a, toolsRemoved: _r, ...rest } = m
      return rest
    })]
  }

  function currentOpenAiMessages(piMessages) {
    return piMessages.map(toOpenAiMessage).filter(Boolean)
  }

  function applyCompaction(replacementOpenAi) {
    compacted = true
    compactedPrefix = replacementOpenAi
    const basePi = seedToolsOnSystem(toPiMessages(replacementOpenAi, baseModel))
    return [...basePi, ...turnAppended]
  }

  const piStreamFn = async (reqModel, transcriptContext, options) => {
    const requestMessages = currentOpenAiMessages(transcriptContext.messages)
    const effectiveToolsActive = useTools && activeTools.length > 0
    const requestDefs = effectiveToolsActive ? activeDefs : []
    lastRequestOpenAi = requestMessages
    if (!compacted && contextPolicy?.due?.(requestMessages, requestDefs)) {
      const replacement = await contextPolicy.compact('threshold')
      if (replacement) {
        const nextPi = applyCompaction(replacement)
        lastRequestOpenAi = currentOpenAiMessages(nextPi)
        transcriptContext = { messages: nextPi }
      }
    }

    diagnostics.lastHttp = null
    diagnostics.lastError = null
    // Always sync active authorized tools onto the leading system message so
    // mid-turn refreshTools() changes take effect even when supportsMidConvoSystemMessages is false.
    const syncedMessages = seedToolsOnSystem(transcriptContext.messages)
    const reason = effectiveToolsActive ? '' : (disabledReason || (hadTools ? 'revoked' : ''))
    const effectiveMessages = effectiveToolsActive
      ? syncedMessages
      : disableToolsInSystem(syncedMessages, reason)
    if (!effectiveToolsActive) lastRequestOpenAi = currentOpenAiMessages(effectiveMessages)
    const effectiveCtx = { messages: effectiveMessages }
    return activeStreamSimple(reqModel, effectiveCtx, {
      apiKey,
      fetch: wrappedFetch,
      signal: options?.signal || signal,
      maxRetries: 0,
      ...(useResponses ? { onPayload: includeReasoningEncryptedContent } : {}),
    })
  }

  // Wrap runAgentLoop so overflow / tools-unsupported retries happen cleanly through Pi
  // before any assistant message is committed.
  const executeLoop = async () => {
    let overflowRetried = false
    let toolsRetried = false
    while (true) {
      lastError = null
      const currentPrior = compactedPrefix
        ? toPiMessages(compactedPrefix.slice(0, compactedPrefix.at(-1)?.role === 'user' ? -1 : undefined), baseModel)
        : priorPi
      const currentPrompt = compactedPrefix && compactedPrefix.at(-1)?.role === 'user'
        ? toPiMessages([compactedPrefix.at(-1)], baseModel)
        : promptPi
      const loopContext = {
        messages: seedToolsOnSystem(currentPrior),
        tools: activeTools,
      }
      if (turnAppended.length > 0) {
        // Already executed tools during this turn; do not replay them.
        loopContext.messages = [...loopContext.messages, ...currentPrompt, ...turnAppended]
      }

      let output = credentialFilter(provider?.apiKey, onDelta)
      let stepToolStarted = false
      let stepError = null

      const emit = async event => {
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
          const argsText = JSON.stringify(event.args ?? {})
          toolArgsById.set(event.toolCallId, argsText)
          try { onToolCall?.({ id: event.toolCallId, name: event.toolName, arguments: argsText }) } catch { /* ignore */ }
          return
        }
        if (event.type === 'tool_execution_end') {
          const text = Array.isArray(event.result?.content)
            ? event.result.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
            : ''
          const argsText = toolArgsById.get(event.toolCallId) || '{}'
          toolArgsById.delete(event.toolCallId)
          const wasBlocked = blockedToolCallIds.delete(event.toolCallId)
          const wasRecorded = recordedToolCallIds.delete(event.toolCallId)
          const call = { id: event.toolCallId, name: event.toolName, arguments: argsText }
          if (!signal?.aborted && !wasBlocked && !wasRecorded) {
            guard.record({
              name: event.toolName,
              rawArgs: argsText,
              resultText: text,
              isError: event.isError === true,
            })
          }
          try { onToolResult?.(call, text) } catch { /* ignore */ }
          return
        }
        if (event.type === 'message_end') {
          const msg = event.message
          if (msg?.role === 'assistant') {
            if (msg.stopReason === 'aborted' || signal?.aborted) {
              stepError = signal?.reason || Object.assign(new Error('Request aborted'), { name: 'AbortError' })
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
              const text = piMessageText(msg)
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

      const config = {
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
          const text = Array.isArray(result?.content)
            ? result.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
            : ''
          const check = guard.record({
            name: toolCall.name,
            rawArgs: args,
            resultText: text,
            isError: isError === true,
          })
          recordedToolCallIds.add(toolCall.id)
          if (!check.newlyBlocked) return undefined
          const content = Array.isArray(result?.content) ? [...result.content] : []
          content.push({ type: 'text', text: check.message })
          return { content }
        },
        finishTurn: async turn => {
          if (turn.message?.stopReason === 'error' || turn.message?.stopReason === 'aborted') {
            return { action: 'end' }
          }
          if (finalSummary) return { action: 'end' }
          if (turn.toolResults?.length > 0 && (guard.isExhausted() || (maxAllowedSteps !== null && steps >= maxAllowedSteps))) {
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
      if (signal?.aborted || stepError?.name === 'AbortError') throw stepError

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
      lastError = stepError
      throw lastError
    }
  }

  return executeLoop()
}
