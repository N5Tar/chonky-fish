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
import { dirname, join } from 'node:path'
import { DESKTOP } from '../../core/contracts/spec.js'
import { memoryUpdateBlock, turnMemory } from './chat-memory.js'
import { turnWorkHandoff } from './chat-work.js'
import { formatHostContext } from './companion/prompt.js'
import { summarizeHistory } from './chat-compaction.js'
import { contextBudget, estimateTokens, prefixLength, reachesBudget } from './algorithms/chat-context.js'
import { runPiCompletion, runPiDirectTurn } from './pi-direct.js'
import { isSafeReportText } from './algorithms/work-report.js'

const VERSION = 1
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function timeLabel(iso) {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function hasToolCalls(entry) {
  return Array.isArray(entry?.tool_calls) && entry.tool_calls.length > 0
}

/**
 * 清理模型异常泄漏的内部工具调用标记（如 DeepSeek 偶发把嵌套的
 * `<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke ...><｜｜DSML｜｜ parameter ...>...</｜｜DSML｜｜ calls>`
 * 吐进 content 正文的情况）。流式阶段同时隐藏末尾尚未闭合的 DSML 前缀。
 */
export function sanitizeAssistantText(text, { streaming = false } = {}) {
  let out = String(text || '')
  if (!out) return ''
  const before = out
  // 1. 先按容器标签名剥离嵌套 DSML 块（兼容半角 `|` 与全角 `｜`）
  out = out.replace(/<[|｜]{1,3}\s*DSML\s*[|｜]{1,3}\s*(function_calls|calls|invoke)\b[\s\S]*?(?:<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}\s*\1\s*>|$)/gi, '')
  // 2. 再剥离其余独立/未闭合 DSML 块与孤立闭合标签
  out = out.replace(/<[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>[\s\S]*?(?:<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>|$)/gi, '')
  out = out.replace(/<\/[|｜]{1,3}\s*DSML\s*[|｜]{1,3}[^>]*>/gi, '')
  if (streaming) {
    // 防止流式刚开始吐 `<｜` / `<｜｜DSML` 时在气泡里闪出半截标签
    out = out.replace(/<[|｜]{1,3}(?:\s*D(?:S(?:M(?:L(?:\s*[|｜]*)?)?)?)?)?$/i, '')
    // 流式阶段保留正常正文末尾空白避免抖动；仅在剥离了 DSML 时清理残留尾空白
    return out !== before ? out.trim() : out.trimStart()
  }
  return out.trim()
}

export function visibleAssistantText(entry) {
  if (!entry || entry.role !== 'assistant' || !entry.visible || entry.error || hasToolCalls(entry)) return ''
  return sanitizeAssistantText(textOf(entry.content))
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('')
  }
  return ''
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(value) + '\n')
  renameSync(temporary, file)
}

function freshSession() {
  return { version: VERSION, sessionId: DESKTOP.sessionId, epoch: randomUUID(), createdAt: new Date().toISOString(), entries: [] }
}

function readSession(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw && raw.version === VERSION && Array.isArray(raw.entries)) {
      return { ...freshSession(), ...raw, entries: raw.entries.filter(entry => entry && typeof entry.role === 'string') }
    }
  } catch { /* missing or broken: start fresh */ }
  return freshSession()
}

function renderToolValue(def, args, value, limit) {
  let text = ''
  try {
    const parts = def?.output?.render?.(args, value)
    if (Array.isArray(parts)) text = parts.map(part => (part && typeof part.text === 'string' ? part.text : '')).join('\n')
    else if (typeof parts === 'string') text = parts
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
export function repairToolPairs(messages) {
  const out = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'tool') continue
    out.push(message)
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length) continue
    const results = new Map()
    let cursor = index + 1
    while (cursor < messages.length && messages[cursor].role === 'tool') {
      results.set(messages[cursor].tool_call_id, messages[cursor])
      cursor += 1
    }
    for (const call of message.tool_calls) {
      out.push(results.get(call.id) || { role: 'tool', tool_call_id: call.id, content: '（这次工具调用被打断了，没有结果）' })
    }
    index = cursor - 1
  }
  return out
}

function toModelMessage(entry) {
  const message = { role: entry.role, content: entry.content ?? '' }
  if (entry.role === 'assistant' && Array.isArray(entry.tool_calls) && entry.tool_calls.length) {
    message.tool_calls = entry.tool_calls
    if (!message.content) message.content = null
  }
  if (entry.role === 'tool') message.tool_call_id = entry.tool_call_id
  if (entry.role === 'user' && entry.source) {
    // 旁白不是主人说的话：明确标出来，人格里也写了不能伪造主人口吻。
    message.content = `【系统旁白·${entry.source.kind || 'internal'}｜不是主人说的话】\n${textOf(entry.content)}`
  }
  return message
}

/**
 * 桌面宿主只听 127.0.0.1。导入导出等接口还会检查请求来源。
 * Host 必须是回环地址；带 Origin 时也必须是回环来源，挡住别的网页跨站调用。
 */
export function loopbackRejection(request) {
  const loopback = value => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(value || ''))
  const host = request?.headers?.host
  if (host && !loopback(host)) return 403
  const origin = request?.headers?.origin
  if (origin && origin !== 'null') {
    try {
      if (!loopback(new URL(origin).host)) return 403
    } catch {
      return 403
    }
  }
  return undefined
}

async function drainDisposers(disposers, logger) {
  while (disposers.length) {
    const dispose = disposers.pop()
    try { await dispose() } catch (error) {
      try { logger?.warn?.('[desktop/runtime] 资源释放失败', error) } catch { /* release other owners */ }
    }
  }
}

/** 通用登记不创建会话、读写文件或启动模型。宿主持有的登记可跨聊天插件重启继续服务。 */
export function createDesktopRegistry({ logger, notice = '' } = {}) {
  const eventListeners = new Map()
  const toolDefs = new Map()
  const routeTable = []
  const services = new Map()
  const disposers = []
  let currentSession = null
  let closing = null

  function assertOpen() {
    if (closing) throw new Error('DESKTOP_REGISTRY_CLOSED')
  }

  function warn(...args) {
    try { logger?.warn?.(...args) } catch { /* best effort */ }
  }

  function emit(event, ...args) {
    for (const listener of eventListeners.get(event) || []) {
      try { listener(...args) } catch (error) { warn('[desktop/runtime] listener failed', event, error) }
    }
  }

  /* ------------------------------------------------------------ tools */

  const tools = {
    register(def, options = {}) {
      assertOpen()
      if (!def || typeof def.name !== 'string' || !def.name.trim() || typeof def.execute !== 'function') {
        throw new TypeError('tool needs name and execute')
      }
      if (toolDefs.has(def.name)) throw new Error('DUPLICATE_TOOL: ' + def.name)
      const record = { def, when: typeof options.when === 'function' ? options.when : null }
      toolDefs.set(def.name, record)
      return () => {
        if (toolDefs.get(def.name) === record) toolDefs.delete(def.name)
      }
    },
    available() {
      return [...toolDefs.values()].filter(record => {
        try { return !record.when || record.when() } catch { return false }
      }).map(record => record.def)
    },
    definitions() {
      return tools.available().map(def => ({
        type: 'function',
        function: {
          name: def.name,
          description: String(def.description || '').slice(0, 4000),
          parameters: def.parameters && typeof def.parameters === 'object' ? def.parameters : { type: 'object', properties: {} },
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
      let args = {}
      if (typeof rawArguments === 'string' && rawArguments.trim()) {
        try { args = JSON.parse(rawArguments) } catch { return `工具参数不是合法 JSON：${rawArguments.slice(0, 200)}` }
      } else if (rawArguments && typeof rawArguments === 'object') args = rawArguments
      const value = await record.def.execute(args, { ...currentSession?.(), ...exec })
      return renderToolValue(record.def, args, value, DESKTOP.chat.maxToolResultChars)
    },
  }

  /* ----------------------------------------------------------- routes */

  const routes = {
    register({ kind = 'exact', path, handler }) {
      assertOpen()
      if (!['exact', 'prefix'].includes(kind) || typeof path !== 'string' || !path.startsWith('/') || typeof handler !== 'function') {
        throw new TypeError('route needs kind, path and handler')
      }
      if (routeTable.some(entry => entry.path === path
        || (entry.kind === 'prefix' && path.startsWith(entry.path))
        || (kind === 'prefix' && entry.path.startsWith(path)))) {
        throw new Error('OVERLAPPING_ROUTE: ' + path)
      }
      const record = { kind, path, handler }
      routeTable.push(record)
      return () => {
        const index = routeTable.indexOf(record)
        if (index >= 0) routeTable.splice(index, 1)
      }
    },
    match(pathname) {
      for (const record of routeTable) {
        if (record.kind === 'prefix' ? pathname.startsWith(record.path) : pathname === record.path) return record.handler
      }
      return null
    },
    list() {
      return routeTable.map(record => ({ kind: record.kind, path: record.path }))
    },
  }

  const registry = {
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
      if (!eventListeners.has(event)) eventListeners.set(event, new Set())
      eventListeners.get(event).add(listener)
      return () => eventListeners.get(event)?.delete(listener)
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
        off: (event, listener) => eventListeners.get(event)?.delete(listener),
        effect: (fn) => {
          assertOpen()
          try {
            const dispose = fn()
            if (typeof dispose === 'function') track(dispose)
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

/**
 * @param {{
 *   sessionFile: string,
 *   registry?: ReturnType<typeof createDesktopRegistry>,
 *   getProvider: () => ({ baseUrl: string, apiKey?: string, model: string } | null),
 *   getCodex?: () => ({ available: () => Promise<boolean>, run: (turn: object) => Promise<{ text?: string, steps?: number }>, close?: () => Promise<void> | void } | null),
 *   systemPrompt?: () => string,
 *   fallbackSend?: (text: string, options: {signal: AbortSignal}) => Promise<{ text: string }>, // 没配模型时（旧全权限 Pi 兼容，仅测试/兼容注入）
 *   sendTurn?: (text: string, options: {signal: AbortSignal}) => Promise<{ text: string }>,     // 测试注入：整轮替换
 *   executeTurn?: (turn: object) => Promise<{ text?: string, steps?: number }>,                 // 单轮执行器接点（默认经 Pi SDK；后续 CLI 复用）
 *   loadPiSdk?: () => Promise<{ runAgentLoop: Function, streamSimple: Function }>,              // 可选 Pi SDK 加载注入
 *   logger?: { warn?: Function },
 *   fetchImpl?: typeof fetch,
 *   notice?: string,
 * }} options
 */
export function createFishRuntime({
  sessionFile,
  getProvider,
  getCodex, lockSelection,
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
} = {}) {
  const registry = suppliedRegistry || createDesktopRegistry({ logger, notice })
  const { tools, routes, emit } = registry
  const limits = DESKTOP.chat
  let session = readSession(sessionFile)
  let running = false
  let streaming = ''
  let status = { phase: 'ready', error: null }
  let controller = null
  const queue = []
  const sendMeta = new WeakMap()
  const changeListeners = new Set()
  const disposers = []
  const detach = registry.bindSession(() => ({ sessionId: session.sessionId, epoch: session.epoch }))
  let closing = null
  let activeTurn = null
  let codexProbeState = { adapter: null, available: false, probed: false, promise: null }
  let codexProbeTimer = null

  function activeCodexAdapter(target) {
    if (closing) return null
    try {
      const adapter = getCodex?.(target)
      return adapter && typeof adapter.run === 'function' && typeof adapter.available === 'function' ? adapter : null
    } catch {
      return null
    }
  }

  function probeCodex() {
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
    const state = { adapter, available: false, probed: false, promise: null }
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

  function availableExecutors() {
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

  function validateTarget(options = {}) {
    if (options?.sessionId !== undefined && options.sessionId !== session.sessionId) {
      return { ok: false, status: 409, code: 'STALE_SESSION', error: 'STALE_SESSION', message: '会话已变更，请刷新后重试。' }
    }
    if (options?.epoch !== undefined && String(options.epoch) !== String(session.epoch)) {
      return { ok: false, status: 409, code: 'STALE_EPOCH', error: 'STALE_EPOCH', message: '对话已重置，请刷新后重试。' }
    }
    return null
  }

  function warn(...args) {
    try { logger?.warn?.(...args) } catch { /* best effort */ }
  }

  function changed() {
    for (const listener of changeListeners) {
      try { listener() } catch { /* page listener must not stop the runtime */ }
    }
  }

  function persist() {
    try { writeJsonAtomic(sessionFile, session) }
    catch (error) { warn('[desktop/runtime] 会话写盘失败', error) }
  }

  function append(entry, meta) {
    const full = { id: randomUUID(), at: new Date().toISOString(), ...entry }
    if (meta) sendMeta.set(full, meta)
    // Queued sends are already visible. Keep each assistant/tool sequence contiguous on disk.
    const pending = entry.role !== 'user' && queue.length ? session.entries.indexOf(queue[0].entry) : -1
    if (pending < 0) session.entries.push(full)
    else session.entries.splice(pending, 0, full)
    persist()
    emit('message', full, session)
    changed()
    return full
  }

  /* ------------------------------------------------------------- turns */

  let baseline
  function modelMessages(entry, memory, handoff) {
    let end = session.entries.indexOf(entry)
    const checkpoint = session.compaction
    const cycle = session.epoch + ':' + (checkpoint?.throughId ?? '')
    const resident = memory.residentSummary
    if (resident) {
      if (baseline?.cycle !== cycle || baseline.owner !== entry.memoryOwner) {
        baseline = { cycle, owner: entry.memoryOwner, start: end, text: resident.text,
          fingerprint: resident.fingerprint, at: new Date() }
      } else if (baseline.fingerprint !== resident.fingerprint) {
        session.entries.splice(end++, 0, {
          id: randomUUID(), at: new Date().toISOString(), role: 'assistant',
          content: memoryUpdateBlock(resident.text), visible: false, implicitMemory: true,
        })
        baseline.fingerprint = resident.fingerprint
        persist()
      }
    }
    const residentText = resident ? baseline.text : ''
    const hostContext = desktopNotes(memory, resident ? baseline.at : undefined, handoff)
    const workInstructions = handoff?.definitions?.length ? handoff.instructions : ''
    const system = assemblePrompt
      ? assemblePrompt({ tools: memory.definitions, residentText, hostContext, workInstructions })
      : [systemPrompt(memory.definitions), residentText, hostContext, workInstructions].filter(Boolean).join('\n\n')
    const through = checkpoint?.summary ? session.entries.findIndex(item => item.id === checkpoint.throughId) : -1
    const compacted = through >= 0 && through < end
    const start = compacted ? through + 1 : 0
    // A fresh baseline supersedes every implicit update from earlier checkpoints.
    const prefix = session.entries.slice(start, end).filter((item, i) =>
      !item.error && (!item.implicitMemory || (resident && start + i >= baseline.start)))
    const history = repairToolPairs(prefix.map(toModelMessage))
    if (compacted) history.unshift({ role: 'user', content: '【历史摘要，仅供参考】\n' + checkpoint.summary })
    return { prefix, previous: compacted ? history[0] : null, messages: [
      ...(system ? [{ role: 'system', content: system }] : []), ...history, toModelMessage(entry),
    ] }
  }

  function previousInput(job) {
    if (job.epoch !== session.epoch) return
    const end = session.entries.indexOf(job.entry)
    const item = session.entries.findLast((it, i) => i < end && it.role === 'user' && it.visible && !it.source)
    if (!item?.completed || item.error || item.memoryHandled || item.memoryOwner !== job.entry.memoryOwner) return
    return { text: textOf(item.content), markHandled() { item.memoryHandled = true; persist() } }
  }

  function notifyCompaction(job, driver, reason) {
    if (closing || session.epoch !== job.epoch || job.finishCompaction) return
    const entries = session.entries.filter(item => item.role === 'user' && item.visible &&
      !item.source && item.completed && !item.error && !item.memoryHandled &&
      (!getEpisodes || (item.memoryOwner && item.memoryOwner === job.entry.memoryOwner)))
    const messages = entries.map(item =>
      Object.freeze({ id: item.id, at: item.at, text: textOf(item.content) }))
    // Notify at compaction start. Only extraction waits for this turn's save/skip tools.
    const afterTurn = Promise.withResolvers()
    job.finishCompaction = completed => {
      const pending = completed ? messages.filter((_, i) => !entries[i].memoryHandled) : []
      afterTurn.resolve(Object.freeze(pending))
    }
    emit('context/compaction', Object.freeze({ sessionId: session.sessionId, epoch: job.epoch,
      driver, reason, messages: Object.freeze(messages) }), afterTurn.promise)
  }

  function desktopNotes(memory, startedAt, handoff) {
    const handoffTools = handoff?.definitions?.length ? handoff.definitions : []
    const names = [
      ...tools.available().map(def => def.name).filter(name => !memory.owns(name) && !handoff?.owns?.(name)),
      ...memory.definitions.map(t => t.function.name),
      ...handoffTools.map(t => t.function.name),
    ]
    return formatHostContext({ desktopName, startedAt, toolNames: names })
  }

  function visibleCodexMessages(entry, memory, handoff) {
    const end = session.entries.indexOf(entry)
    const resident = memory.residentSummary
    const hostContext = desktopNotes(memory, undefined, handoff)
    const workInstructions = handoff?.definitions?.length ? handoff.instructions : ''
    const system = assemblePrompt
      ? assemblePrompt({ tools: memory.definitions, residentText: resident?.text || '', hostContext, workInstructions })
      : [systemPrompt(memory.definitions), resident?.text || '', hostContext, workInstructions].filter(Boolean).join('\n\n')
    const history = session.entries
      .slice(0, end)
      .filter(item =>
        (item.role === 'user' || item.role === 'assistant') &&
        item.visible === true &&
        !item.source &&
        !item.error &&
        !item.implicitMemory &&
        !hasToolCalls(item))
      .map(item => ({ role: item.role, content: item.role === 'assistant' ? sanitizeAssistantText(textOf(item.content)) : textOf(item.content) }))
      .filter(item => item.content)
    return [
      ...(system ? [{ role: 'system', content: system }] : []),
      ...history,
      { role: 'user', content: textOf(entry.content) },
    ]
  }

  async function runTurn(signal, job) {
    const { source, entry } = job
    job.validateTarget?.()
    const executor = job.executor || 'pi'
    const episodes = !source && getEpisodes?.()
    const active = episodes?.enabled?.() ? episodes : null
    if (active?.ownerId) entry.memoryOwner = active.ownerId
    const memorySignal = active?.signal ? AbortSignal.any([signal, active.signal]) : signal
    const execute = active?.beginTurn({ sessionId: session.sessionId, epoch: job.epoch,
      previous: () => previousInput(job) }, entry, memorySignal)
    const workSearch = !source && workMemory?.({ messageId: entry.id, epoch: job.epoch, text: entry.content })
    const memory = turnMemory({ execute, workSearch, signal: memorySignal, residentSummary: active?.residentSummary?.() })
    const isOwnerTurn = !source && entry.role === 'user' && entry.visible === true && !entry.source
    const handoff = isOwnerTurn && workHandoff
      ? workHandoff({ sessionId: session.sessionId, epoch: job.epoch, messageId: entry.id, ownerText: textOf(entry.content), signal })
      : turnWorkHandoff({})
    job.handoff = handoff
    job.ownerVisible = false
    const definitions = () => [
      ...tools.definitions().filter(tool => !memory.owns(tool.function.name) && !handoff.owns(tool.function.name)),
      ...memory.definitions,
      ...handoff.definitions,
    ]
    const executeAuthorizedTool = call => {
      signal.throwIfAborted()
      if (handoff.owns(call.name)) {
        try { return handoff.execute(call.name, JSON.parse(call.arguments || '{}')) }
        catch { return { ok: false, error: { code: 'INVALID_ARGUMENTS', message: '工具参数不是合法 JSON。' } } }
      }
      if (!memory.owns(call.name)) return tools.execute(call.name, call.arguments, { callId: call.id, signal, source })
      try { return memory.execute(call.name, JSON.parse(call.arguments)) } catch { return [] }
    }
    const baseCallbacks = {
      onCompaction: (reason, driver = executor) => {
        if (!signal.aborted) notifyCompaction(job, driver, reason)
      },
      onDelta: (_chunk, full) => {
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
      onToolCall: call => !memory.owns(call.name) && !handoff.owns(call.name) && emit('tool/call', call, session),
      onToolResult: (call, text) => !memory.owns(call.name) && !handoff.owns(call.name) && emit('tool/result', call, text, session),
      onMessage: message => {
        if (signal.aborted) return
        if (message.role === 'assistant' && !hasToolCalls(message)) entry.completed = true
        streaming = ''
        stepHasToolCalls = false
        message = memory.persistent(message)
        if (!message) return
        message = handoff.persistent(message)
        if (!message) return
        const cleanText = message.role === 'assistant' ? sanitizeAssistantText(textOf(message.content)) : ''
        const visible = message.role === 'assistant' && !hasToolCalls(message) && Boolean(cleanText)
        if (visible) job.ownerVisible = true
        append({ ...message, visible })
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
        model: job.target?.model, effort: job.target?.effort, validateTarget: job.validateTarget,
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
        signal, sessionId: job.epoch, memory, workHandoff: handoff, desktopName,
        onCompaction: reason => {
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
    const checkedFetch = job.validateTarget ? (...args) => {
      job.validateTarget()
      return (fetchImpl || fetch)(...args)
    } : fetchImpl
    const turnInput = {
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

  async function pump() {
    if (running) return
    const job = queue.shift()
    if (!job) return
    running = true
    controller = new AbortController()
    status = { phase: 'ready', error: null }
    const meta = sendMeta.get(job.entry)
    if (meta) meta.sendState = 'running'
    const event = { source: job.source || null, messageId: job.entry.id, epoch: job.epoch, sessionId: session.sessionId }
    emit('turn/start', event, session)
    changed()
    let error = null
    try {
      await runTurn(controller.signal, job)
      controller.signal.throwIfAborted()
    } catch (caught) {
      error = caught
      if (!controller.signal.aborted && caught?.name !== 'AbortError') {
        const reason = String(caught?.message || caught)
        const cause = caught?.cause
        const detail = cause && !reason.includes(String(cause.code || cause.message || ''))
          ? `${reason} (${[cause.code, cause.message].filter(Boolean).join(': ')})`
          : reason
        status = {
          phase: 'ready',
          error: {
            message: detail,
            ...(caught?.code ? { code: String(caught.code) } : {}),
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
      controller.abort()
      if (meta) delete meta.sendState
      running = false
      streaming = ''
      controller = null
      if (session.epoch === job.epoch) emit('turn/end', { ...event, error }, session)
      changed()
      const result = { ok: !error, error: error ? String(error.message || error) : undefined }
      if (error && job.source?.kind === 'chonkyfish-schedule') {
        // 持久化记录只接收固定原因，不带模型错误正文、请求或凭据。
        result.failure = error.name === 'AbortError' ? 'turn_cancelled'
          : error.code === 'MODEL_NOT_CONFIGURED' ? 'model_not_configured' : 'turn_failed'
      }
      job.resolve(result)
      if (queue.length) await pump()
    }
  }

  function rejectQueued(error) {
    for (const job of queue.splice(0)) {
      const meta = sendMeta.get(job.entry)
      if (meta) delete meta.sendState
      job.resolve({ ok: false, error })
    }
  }

  function enqueue(source, entry, lock = {}) {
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
    async ensureExecutor(name) {
      if (name === 'codex') return probeCodex()
      return name === 'pi'
    },

    // Native quick chat and voice can omit the picker payload. Capture the
    // persisted target before an asynchronous CLI probe, then recheck on accept.
    prepareSend(options) {
      if (!sendTurn && lockSelection && options.selection === undefined) {
        try {
          const selected = lockSelection(options.executor)
          if (selected) options = { ...options, executor: selected.executor, selection: selected.selection }
        } catch { return { ...options, selection: null } }
      }
      if (options.executor === 'codex') return runtime.ensureExecutor('codex').then(() => options)
      return options
    },

    getExecutors() {
      return availableExecutors()
    },

    /** 同步校验并受理主人发言，锁定执行器与模型快照，返回用户消息 ID。 */
    acceptSend(text, options = {}) {
      if (closing) return { ok: false, status: 503, code: 'CLOSED', error: 'closed', message: '会话已关闭。' }
      const mismatch = validateTarget(options)
      if (mismatch) return mismatch
      const value = String(text || '').trim()
      if (!value) return { ok: false, status: 400, code: 'EMPTY_TEXT', error: 'empty-text', message: '消息不能为空。' }

      let executor = options.executor === undefined ? 'pi' : options.executor
      if (executor !== 'pi' && executor !== 'codex') {
        return { ok: false, status: 400, code: 'UNKNOWN_EXECUTOR', error: 'UNKNOWN_EXECUTOR', message: `不支持的执行器：${String(executor)}` }
      }

      const lock = { executor }
      if (!sendTurn) {
        if (lockSelection) {
          try {
            const selected = lockSelection(options.executor, options.selection)
            if (!selected) throw new Error()
            Object.assign(lock, selected)
            executor = lock.executor
          } catch {
            return { ok: false, status: 409, code: 'MODEL_NOT_CONFIGURED', error: 'MODEL_NOT_CONFIGURED',
              message: '请在设置 → 模型中检查连接并重新选择模型。' }
          }
        }
        if (executor === 'codex') {
          const codex = activeCodexAdapter(lock.target)
          if (!codex) {
            return { ok: false, status: 409, code: 'CODEX_DISABLED', error: 'CODEX_DISABLED', message: 'Codex CLI 未启用或未授权，请先在插件管理中启用「桌宠 Codex CLI」。' }
          }
          if (codexProbeState.adapter !== codex || !codexProbeState.available) {
            return { ok: false, status: 409, code: 'CODEX_UNAVAILABLE', error: 'CODEX_UNAVAILABLE', message: 'Codex CLI 当前不可用，请检查本机安装与隔离能力。' }
          }
          lock.codex = codex
        } else {
          const provider = lock.provider ?? getProvider?.()
          if (!provider && !fallbackSend && !executeTurn) {
            return { ok: false, status: 409, code: 'MODEL_NOT_CONFIGURED', error: 'MODEL_NOT_CONFIGURED', message: '尚未配置模型：请先在「设置 → 模型」配置 API Key 与模型。' }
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
    async send(text, options = {}) {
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
    async deliver(sessionId, text, options = {}) {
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
    async deliverReport(sessionId, {
      systemPrompt: reportSystem = '',
      promptText = '',
      fallbackText = '',
      reportKeys = [],
      quiet = false,
      signal: externalSignal,
      canCommit = () => true,
    } = {}) {
      if (closing) return { ok: false, error: 'closed' }
      if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, error: 'missing-session-id' }
      if (sessionId !== session.sessionId) return { ok: false, error: 'no-agent' }
      if (typeof promptText !== 'string' || !promptText.trim()) return { ok: false, error: 'empty-text' }
      if (running || queue.length) return { ok: false, error: 'agent-busy' }
      if (!canCommit()) return { ok: false, error: 'revoked' }
      if (reportKeys.length && session.entries.some(item =>
        item?.role === 'assistant' &&
        item.visible === true &&
        item.source?.kind === DESKTOP.work.companion.reportSourceKind &&
        Array.isArray(item.source.reportKeys) &&
        item.source.reportKeys.some(key => reportKeys.includes(key))
      )) {
        return { ok: false, error: 'already-visible' }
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
      let turnError = null
      try {
        const timeout = AbortSignal.timeout(DESKTOP.work.companion.reportTimeoutMs)
        const modelSignal = AbortSignal.any([combinedSignal, timeout])
        const provider = !sendTurn && getProvider?.()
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
          const cleaned = sanitizeAssistantText(result?.content || '')
          if (result?.finishReason === 'stop' && (!result.toolCalls || !result.toolCalls.length) && isSafeReportText(cleaned)) {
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

    stop(options = {}) {
      const mismatch = validateTarget(options)
      if (mismatch) return mismatch
      try { controller?.abort() } catch { /* already done */ }
      return { ok: true }
    },

    reset(options = {}) {
      if (closing) return { ok: false, error: 'closed' }
      const mismatch = validateTarget(options)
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

    isRunning() {
      return running
    },

    getStatus() {
      return { phase: status.phase, error: status.error }
    },

    /** 页面看到的消息：主人发言与鱼鱼的最终可见回复（排除中间 tool_calls 步骤与泄漏标记）；跑的时候带一条流式草稿。 */
    getMessages() {
      const list = []
      let currentTurnId = null
      for (let seq = 0; seq < session.entries.length; seq += 1) {
        const entry = session.entries[seq]
        if (entry.role === 'user') {
          currentTurnId = entry.id
        }
        if (!entry.visible) continue
        if (entry.role === 'user') {
          const meta = sendMeta.get(entry)
          const message = { id: entry.id, role: 'user', text: textOf(entry.content), time: timeLabel(entry.at), at: entry.at }
          if (meta?.clientMessageId) message.clientMessageId = meta.clientMessageId
          if (meta?.sendState) message.sendState = meta.sendState
          list.push(message)
        } else if (entry.role === 'assistant') {
          const voiceClean = visibleAssistantText(entry)
          const clean = entry.error ? textOf(entry.content).trim() : voiceClean
          if (!clean) continue
          const message = { id: entry.id, role: 'fish', text: clean, time: timeLabel(entry.at), at: entry.at }
          // sourceRef.seq is the real session.entries index matching voice.js sessionQuery.
          if (voiceClean) message.sourceRef = { sessionId: session.sessionId, seq }
          const isWorkReport = entry.source?.kind === DESKTOP.work.companion.reportSourceKind
          if (!isWorkReport && currentTurnId) message.turnMessageId = currentTurnId
          list.push(message)
        }
      }
      if (running && streaming) list.push({ id: 'streaming', role: 'fish', text: streaming, time: timeLabel(new Date().toISOString()), streaming: true })
      return list
    },

    /** 完整日志（含旁白、工具），供记忆等模块使用。 */
    getEntries() {
      return session.entries.slice()
    },

    snapshot() {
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

    subscribe(listener) {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      changeListeners.add(listener)
      return () => changeListeners.delete(listener)
    },

    on(event, listener) {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      return runtime.track(registry.on(event, listener))
    },
    provide(name, value) {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      return runtime.track(registry.provide(name, value))
    },
    shim() {
      return registry.shim({ on: runtime.on, track: runtime.track })
    },
    track(dispose) {
      if (closing) throw new Error('DESKTOP_CHAT_CLOSED')
      if (!suppliedRegistry) return registry.track(dispose)
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },

    close() {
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
