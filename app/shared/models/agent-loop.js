/**
 * OpenAI 兼容接口的工具调用循环（流式）。
 *
 * 一轮：带 tools 发请求 → 流式拼正文和 tool_calls → 有工具就执行并把结果追加回去，
 * 再请求下一步；没有工具调用时结束。返回本轮新增的 assistant / tool 消息，
 * 由调用方决定怎么落盘。宿主无关：不碰会话和页面。
 */
import { fetchWithRetry, formatFetchError, formatHttpError, isRetryableNetworkError, readSseRecords } from './openai-stream.js'
import { checkToolStep, createToolLoopGuardState, evaluateToolStep } from './algorithms/tool-loop-guard.js'

const TOOL_LOOP_GUARD_LIMITS = Object.freeze({
  maxIdenticalNoProgress: 3,
  maxConsecutiveFailures: 3,
  maxBlockedRetries: 2,
})

const TOOLS_DISABLED_NOTICES = Object.freeze({
  unsupported: '仅本次模型接口未接受工具调用参数，因此本次请求改用纯文本回复。这只影响本次请求，不能据此判断插件、工具或用户权限已被关闭，也不要从历史回复推断当前权限。请直接用文字如实说明本次接口未接受工具，不要尝试调用工具或假装调用过工具。',
  repeated_blocked: '因同一重复操作连续被阻止且没有其他进展，本次已停止继续重试该重复操作并改为文字回复；这不代表所有工具或用户权限被禁用。请仅根据已有上下文和已获得的结果如实说明卡住的操作和需要的信息（若尚未完成请明确说明未完成）。',
  revoked: '本轮工具已不可用或已撤回，请勿继续尝试调用工具，仅根据已有上下文和已获得的工具结果直接回复。',
  step_limit: '本轮工具步数已达调用方上限，不再允许调用工具。请仅根据已有上下文和已获得的工具结果直接回复。',
})

const TOOL_LINE_REPLACEMENTS = Object.freeze({
  unsupported: '（仅本次请求因模型接口未接受工具参数暂未附带工具，不能据此判断插件或权限已被关闭。）',
  repeated_blocked: '（本次已因重复操作停止继续重试并进入文字收尾，并非所有工具或用户权限被禁用。）',
  step_limit: '（本次已达调用方步数上限并进入文字收尾。）',
})

const AVAILABLE_TOOLS_LINE_RE = /^(?:可用工具：.*。需要时直接调用，不要假装调用过。|本轮额外挂载工具：.*。需要时直接调用，不要假装调用过。)$/gm
const WORK_TOOL_INSTRUCTIONS_RE = /(?:^|\n)## 工作台会话工具指引（仅本轮可用）[\s\S]*?(?=\n## |$)/g

export function createToolLoopGuard(limits = TOOL_LOOP_GUARD_LIMITS) {
  let state = createToolLoopGuardState()
  return {
    check(step) {
      const result = checkToolStep(state, step, limits)
      state = result.state
      return result
    },
    record(step) {
      const result = evaluateToolStep(state, step, limits)
      state = result.state
      return result
    },
    isExhausted() {
      return state.blockedStreak >= limits.maxBlockedRetries
    },
  }
}

export function toolsDisabledNotice(reason) {
  return typeof reason === 'string' && Object.hasOwn(TOOLS_DISABLED_NOTICES, reason)
    ? TOOLS_DISABLED_NOTICES[reason]
    : ''
}

export function applyToolsDisabledPrompt(systemText, reason = '', { includeNotice = true } = {}) {
  const replacement = Object.hasOwn(TOOL_LINE_REPLACEMENTS, reason)
    ? TOOL_LINE_REPLACEMENTS[reason]
    : '当前没有可用工具。'
  const cleaned = String(systemText || '')
    .replace(WORK_TOOL_INSTRUCTIONS_RE, '')
    .replace(AVAILABLE_TOOLS_LINE_RE, replacement)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const notice = includeNotice ? toolsDisabledNotice(reason) : ''
  if (!notice) return cleaned
  return cleaned ? `${cleaned}\n\n${notice}` : notice
}

function messagesForRequest(messages, toolsActive, reason) {
  if (toolsActive) return messages
  const notice = toolsDisabledNotice(reason)
  if (messages[0]?.role === 'system') {
    const content = applyToolsDisabledPrompt(messages[0].content, reason)
    return [{ ...messages[0], content }, ...messages.slice(1)]
  }
  return notice ? [{ role: 'system', content: notice }, ...messages] : messages
}

function cleanToolCalls(map) {
  return [...map.values()]
    .filter(call => call.function.name)
    .map((call, index) => ({
      id: call.id || `call_${Date.now().toString(36)}_${index}`,
      type: 'function',
      function: { name: call.function.name, arguments: call.function.arguments || '{}' },
    }))
}

/**
 * 发一次流式请求，返回 { content, toolCalls, finishReason }。
 * 若在收到任何内容/工具调用前发生瞬断（如 UND_ERR_SOCKET: other side closed），自动换新连接重试。
 */
export async function streamCompletion({ baseUrl, apiKey, model, messages, tools, fetchImpl = fetch, signal, onDelta, onToolCallStart, retries = 2, retryDelayMs = 300 }) {
  const root = String(baseUrl || '').replace(/\/$/, '')
  const body = { model, messages, stream: true }
  if (Array.isArray(tools) && tools.length) body.tools = tools
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
  }
  const init = { method: 'POST', headers, body: JSON.stringify(body) }
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchWithRetry(root + '/chat/completions', attempt > 0 ? { ...init, headers: { ...headers, connection: 'close' } } : init, {
      fetchImpl,
      signal,
      retries: Math.max(0, retries - attempt),
      retryDelayMs,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      const error = new Error(formatHttpError(response.status, detail))
      error.status = response.status
      error.detail = detail
      throw error
    }
    let content = ''
    let finishReason = ''
    let promptTokens
    let notifiedToolStart = false
    const calls = new Map()
    try {
      for await (const record of readSseRecords(response.body)) {
        if (Number.isSafeInteger(record?.usage?.prompt_tokens) && record.usage.prompt_tokens > 0) {
          promptTokens = record.usage.prompt_tokens
        }
        const choice = record?.choices?.[0]
        if (!choice) continue
        const delta = choice.delta || {}
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
          if (!notifiedToolStart) {
            notifiedToolStart = true
            try { onToolCallStart?.() } catch { /* listener must not break the stream */ }
          }
          for (const part of delta.tool_calls) {
            const key = Number.isInteger(part.index) ? part.index : calls.size
            const current = calls.get(key) || { id: '', type: 'function', function: { name: '', arguments: '' } }
            if (part.id) current.id = part.id
            if (part.function?.name) current.function.name += part.function.name
            if (typeof part.function?.arguments === 'string') current.function.arguments += part.function.arguments
            calls.set(key, current)
          }
        }
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content
          if (!notifiedToolStart) {
            try { onDelta?.(delta.content, content) } catch { /* listener must not break the stream */ }
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason
      }
      return { content, toolCalls: cleanToolCalls(calls), finishReason, ...(promptTokens && { promptTokens }) }
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      if (!content && calls.size === 0 && attempt < retries && isRetryableNetworkError(error)) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs))
        continue
      }
      const wrapped = new Error(formatFetchError(error))
      wrapped.cause = error?.cause || error
      throw wrapped
    }
  }
}

export function contextOverflow(error) {
  return [400, 413, 422].includes(error?.status) &&
    /context_length_exceeded|maximum context length|context window (?:is )?(?:full|exceeded)|exceeds? (?:the )?(?:model.s )?(?:maximum )?context (?:length|window)/i.test(error.detail || '')
}

const NON_CAPABILITY_ERROR_CODES = new Set([
  'invalid_function_parameters',
  'invalid_json_schema',
  'invalid_tool_call',
  'invalid_tool_calls',
  'invalid_tool_arguments',
  'tool_call_error',
  'context_length_exceeded',
])
const UNSUPPORTED_PARAM_CODES = new Set([
  'unsupported_parameter',
  'unknown_parameter',
  'unrecognized_request_argument',
])
const TOOL_PARAM_NAMES = new Set(['tools', 'functions'])
const NON_CAPABILITY_TEXT_RE = /\b(?:invalid schema for (?:function|tool)|invalid_function_parameters|invalid function (?:parameters|schema|name|arguments)|invalid value for ['"`]?tool_call|tool_call_id|must be followed by tool|must follow.*tool_calls|did not have response messages|unexpected role ['"`]?tool|arguments must be valid json|parameters must be (?:a valid json )?schema|tools\[\d+\]|functions\[\d+\])\b/i
const TOOLS_FEATURE_UNSUPPORTED_PATTERNS = [
  /\b(?:tools|functions|(?:tool|function)\s+(?:use|calling|calls?|feature|parameters?))(?:\s+(?:use|calling|calls?|parameter|feature))?\s+(?:is\s+|are\s+)?(?:not supported|unsupported)\b/i,
  /\b(?:does not|doesn't|do not|don't|cannot|can't)\s+support\s+(?:the\s+)?(?:tools|functions|(?:tool|function)\s+(?:use|calling|calls?|feature|parameters?))\b/i,
  /\b(?:unsupported|unknown|unrecognized)\s+(?:request\s+)?(?:parameter|argument|field)(?:\s+supplied)?\s*[:：]?\s*['"`]?(?:tools|functions)['"`]?(?=$|[\s.,;!?）)])/i,
  /\bno endpoints found that support\s+(?:tools|tool use|tool calling|function calling|functions)\b/i,
]

export function isToolsUnsupportedError(error) {
  if (!error || (error.status !== 400 && error.status !== 422)) return false
  const raw = String(error.detail || error.message || '').trim()
  if (!raw) return false
  let code = ''
  let param = ''
  let msg = raw
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      const body = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed
      if (body && typeof body === 'object') {
        code = String(body.code || '').trim().toLowerCase()
        param = String(body.param || '').trim().toLowerCase()
        msg = String(body.message || '').trim() || raw
      }
    } catch { /* fall back to raw message text */ }
  }
  if (NON_CAPABILITY_ERROR_CODES.has(code)) return false
  if (param && !TOOL_PARAM_NAMES.has(param)) return false
  if (NON_CAPABILITY_TEXT_RE.test(msg)) return false
  if (UNSUPPORTED_PARAM_CODES.has(code) && TOOL_PARAM_NAMES.has(param)) return true
  return TOOLS_FEATURE_UNSUPPORTED_PATTERNS.some(re => re.test(msg))
}

/**
 * @param {{
 *   baseUrl: string, apiKey?: string, model: string,
 *   messages: Array<object>,
 *   tools?: Array<object>,                       // OpenAI 格式 [{ type:'function', function:{...} }]
 *   executeTool?: (call: { id: string, name: string, arguments: string }) => Promise<string>,
 *   maxSteps?: number,
 *   onDelta?: (chunk: string, full: string) => void,
 *   onToolCall?: (call: object) => void,
 *   onToolResult?: (call: object, text: string) => void,
 *   refreshTools?: () => object[],            // 工具管理操作可能改变下一步可用的工具
 *   contextPolicy?: object, // 仅替换本轮起始上下文，保留已执行的工具结果
 *   onMessage?: (message: object) => void,       // 每追加一条 assistant / tool 消息就回调
 *   fetchImpl?: typeof fetch, signal?: AbortSignal,
 * }} options
 * @returns {Promise<{ text: string, appended: Array<object>, steps: number }>}
 */
export async function runToolLoop({
  baseUrl, apiKey, model, messages, tools = [], refreshTools, executeTool, maxSteps, contextPolicy,
  onDelta, onToolCallStart, onToolCall, onToolResult, onMessage, fetchImpl = fetch, signal,
}) {
  const maxAllowedSteps = Number.isSafeInteger(maxSteps) && maxSteps > 0 ? maxSteps : null
  const guard = createToolLoopGuard()
  const hadTools = Array.isArray(tools) && tools.length > 0
  let history = [...messages]
  const appended = []
  let compacted = false
  const abortError = () => signal?.reason || Object.assign(new Error('Request aborted'), { name: 'AbortError' })
  async function complete({ tools: reqToolsRaw = [], disabledReason: reqReason = '', ...rest }) {
    const reqTools = Array.isArray(reqToolsRaw) ? reqToolsRaw : []
    async function compact(reason) {
      const replacement = await contextPolicy.compact(reason)
      if (!replacement) return false
      compacted = true
      history = [...replacement, ...appended]
      return true
    }
    if (!compacted && contextPolicy?.due(history, reqTools)) await compact('threshold')
    const call = () => streamCompletion({
      baseUrl, apiKey, model,
      messages: messagesForRequest(history, reqTools.length > 0, reqReason),
      tools: reqTools, fetchImpl, signal, onDelta, ...rest,
    })
    let result
    try { result = await call() }
    catch (error) {
      if (!contextPolicy || compacted || !contextOverflow(error) || signal?.aborted || !await compact('overflow')) throw error
      result = await call()
    }
    if (result.promptTokens) contextPolicy?.observe(history, reqTools, result.promptTokens)
    return result
  }
  let activeTools = Array.isArray(tools) ? tools : []
  let useTools = true
  let disabledReason = ''
  let text = ''
  let steps = 0
  const push = message => {
    history.push(message)
    appended.push(message)
    try { onMessage?.(message) } catch { /* listener must not break the loop */ }
  }
  while (maxAllowedSteps === null || steps < maxAllowedSteps) {
    if (signal?.aborted) throw abortError()
    steps += 1
    const toolsActive = useTools && activeTools.length > 0
    const stepReason = toolsActive ? '' : (disabledReason || (hadTools ? 'revoked' : ''))
    let result
    try {
      result = await complete({ tools: toolsActive ? activeTools : [], disabledReason: stepReason, onToolCallStart })
    } catch (error) {
      if (toolsActive && !contextOverflow(error) && isToolsUnsupportedError(error)) {
        useTools = false
        disabledReason = 'unsupported'
        activeTools = []
        steps -= 1
        continue
      }
      throw error
    }
    const calls = toolsActive && executeTool ? result.toolCalls : []
    const assistant = { role: 'assistant', content: result.content || (calls.length ? null : '') }
    if (calls.length) assistant.tool_calls = calls
    push(assistant)
    if (!calls.length) {
      text = result.content || ''
      return { text, appended, steps }
    }
    if (result.content) text = result.content
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i]
      if (signal?.aborted) break
      const plain = { id: call.id, name: call.function.name, arguments: call.function.arguments }
      const preCheck = guard.check({ name: plain.name, rawArgs: plain.arguments })
      if (preCheck.blocked) {
        push({ role: 'tool', tool_call_id: call.id, content: preCheck.message })
        continue
      }
      try { onToolCall?.(plain) } catch { /* ignore */ }
      let output
      let threw = false
      try {
        output = await executeTool(plain)
      } catch (error) {
        threw = true
        output = `工具执行失败：${String(error?.message || error)}`
      }
      const content = typeof output === 'string' ? output : JSON.stringify(output ?? '')
      try { onToolResult?.(plain, content) } catch { /* ignore */ }
      if (signal?.aborted) {
        push({ role: 'tool', tool_call_id: call.id, content })
        break
      }
      const guardResult = guard.record({ name: plain.name, rawArgs: plain.arguments, resultText: content, isError: threw })
      push({
        role: 'tool',
        tool_call_id: call.id,
        content: guardResult.newlyBlocked ? `${content}\n\n${guardResult.message}` : content,
      })
    }
    if (signal?.aborted) throw abortError()
    if (guard.isExhausted()) {
      disabledReason = 'repeated_blocked'
      useTools = false
      activeTools = []
      break
    }
    if (refreshTools) {
      activeTools = refreshTools()
      if (activeTools.length === 0 && hadTools && !disabledReason) disabledReason = 'revoked'
    }
  }
  if (signal?.aborted) throw abortError()
  if (!disabledReason && maxAllowedSteps !== null && steps >= maxAllowedSteps) disabledReason = 'step_limit'
  // 因防空转停用或达到调用方显式上限：再要一次不带工具的总结，避免以工具调用结尾。
  const final = await complete({ tools: [], disabledReason })
  push({ role: 'assistant', content: final.content || '' })
  return { text: final.content || text, appended, steps: steps + 1 }
}
