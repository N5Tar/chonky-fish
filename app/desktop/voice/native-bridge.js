/**
 * 原生语音识别桥适配（浏览器侧）：
 * 统一封装 Windows WebView2（chrome.webview）与 macOS WKWebView（webkit.messageHandlers.companionVoice），
 * 不依赖 WebView2 不支持的 window.SpeechRecognition。
 * 权限策略：inspect 只读查询，不触发系统权限弹窗；仅在用户主动 start 时由原生层请求授权。
 */

const INSPECT_TIMEOUT_MS = 3000
const START_TIMEOUT_MS = 15000
const STOP_TIMEOUT_MS = 3000
const MAX_PENDING_EVENTS = 64

function nextRequestId(prefix = 'nv') {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
}

function normalizeError(raw, fallbackCode = 'VOICE_RECOGNITION_UNAVAILABLE') {
  const code = typeof raw?.code === 'string' && raw.code ? raw.code : fallbackCode
  const message = typeof raw?.message === 'string' && raw.message ? raw.message : code
  return Object.assign(new Error(message), { code, outcome: raw?.outcome || 'not_applied' })
}

function detectTransport(win = globalThis) {
  const webview = win?.chrome?.webview
  if (webview && typeof webview.postMessage === 'function') {
    return {
      kind: 'webview2',
      post(payload) {
        webview.postMessage(payload)
      },
      listen(handler) {
        const listener = event => {
          const data = event?.data
          if (data && typeof data === 'object' && data.type === 'companion.voice') handler(data)
        }
        webview.addEventListener?.('message', listener)
        return () => webview.removeEventListener?.('message', listener)
      },
    }
  }
  const webkitHandler = win?.webkit?.messageHandlers?.companionVoice
  if (webkitHandler && typeof webkitHandler.postMessage === 'function') {
    return {
      kind: 'webkit',
      post(payload) {
        webkitHandler.postMessage(payload)
      },
      listen(handler) {
        const prev = win.__chonkyfishNativeVoiceEvent
        const wrapped = data => {
          if (data && typeof data === 'object' && data.type === 'companion.voice') handler(data)
          else if (typeof prev === 'function') {
            try { prev(data) } catch {}
          }
        }
        win.__chonkyfishNativeVoiceEvent = wrapped
        return () => {
          if (win.__chonkyfishNativeVoiceEvent === wrapped) {
            if (prev === undefined) delete win.__chonkyfishNativeVoiceEvent
            else win.__chonkyfishNativeVoiceEvent = prev
          }
        }
      },
    }
  }
  return null
}

export function createNativeVoiceBridge({
  bridge,
  windowRef = globalThis,
  schedule = (fn, ms) => globalThis.setTimeout(fn, ms),
  cancel = handle => globalThis.clearTimeout(handle),
} = {}) {
  // 允许测试注入完整实现
  if (bridge && typeof bridge === 'object' && typeof bridge.inspect === 'function' && typeof bridge.start === 'function' && typeof bridge.stop === 'function' && typeof bridge.subscribe === 'function') {
    return {
      get available() { return bridge.available !== false },
      get kind() { return bridge.kind || 'injected' },
      inspect: (...args) => bridge.inspect(...args),
      start: (...args) => bridge.start(...args),
      stop: (...args) => bridge.stop(...args),
      subscribe: fn => bridge.subscribe(fn),
      dispose: () => bridge.dispose?.(),
    }
  }

  const transport = detectTransport(windowRef)
  if (!transport) {
    return {
      available: false,
      kind: 'none',
      async inspect() {
        return {
          available: false,
          reason: 'VOICE_RECOGNITION_UNAVAILABLE',
          backend: 'none',
          message: '当前环境未提供原生语音识别能力，请使用桌面版大肥鱼打开悄悄话。',
        }
      },
      async start() {
        throw normalizeError({
          code: 'VOICE_RECOGNITION_UNAVAILABLE',
          message: '当前环境未提供原生语音识别能力，请使用桌面版大肥鱼打开悄悄话。',
        })
      },
      async stop() { return { ok: true } },
      subscribe() { return () => {} },
      dispose() {},
    }
  }

  const listeners = new Set()
  const pending = new Map()
  let disposed = false

  function handleMessage(msg) {
    if (disposed || !msg || typeof msg !== 'object') return
    if (typeof msg.requestId === 'string' && pending.has(msg.requestId)) {
      const entry = pending.get(msg.requestId)
      pending.delete(msg.requestId)
      cancel(entry.timer)
      if (msg.event === 'error' || msg.ok === false) entry.reject(normalizeError(msg, entry.fallbackCode))
      else entry.resolve(msg)
      // request-scoped status/started/stopped acks don't need duplicate broadcast unless error/stopped during call
      if (msg.event === 'status' || msg.event === 'started') return
    }
    if (['speech-start', 'partial', 'utterance', 'speech-end', 'level', 'error', 'stopped'].includes(msg.event)) {
      for (const listener of [...listeners]) {
        try { listener(msg) } catch {}
      }
    }
  }

  const stopListening = transport.listen(handleMessage)

  function request(payload, { timeoutMs, fallbackCode }) {
    if (disposed) return Promise.reject(normalizeError({ code: 'VOICE_CONTROLLER_DISPOSED', message: '语音桥已关闭' }))
    const requestId = nextRequestId(payload.action || 'req')
    return new Promise((resolve, reject) => {
      if (pending.size >= MAX_PENDING_EVENTS) {
        reject(normalizeError({ code: 'VOICE_BUSY', message: '语音请求过多，请稍后重试' }))
        return
      }
      const timer = schedule(() => {
        if (!pending.delete(requestId)) return
        reject(normalizeError({ code: 'VOICE_BRIDGE_TIMEOUT', message: '原生语音识别响应超时' }))
      }, timeoutMs)
      pending.set(requestId, { resolve, reject, timer, fallbackCode })
      try {
        transport.post({ type: 'companion.voice', ...payload, requestId })
      } catch (error) {
        pending.delete(requestId)
        cancel(timer)
        reject(normalizeError({ code: fallbackCode, message: error?.message || String(error) }))
      }
    })
  }

  return {
    available: true,
    kind: transport.kind,
    async inspect() {
      try {
        const res = await request({ action: 'inspect' }, { timeoutMs: INSPECT_TIMEOUT_MS, fallbackCode: 'VOICE_RECOGNITION_UNAVAILABLE' })
        return {
          available: res.available === true,
          reason: res.reason || (res.available ? null : 'VOICE_RECOGNITION_UNAVAILABLE'),
          language: res.language || null,
          backend: res.backend || transport.kind,
          recognizers: Array.isArray(res.recognizers) ? res.recognizers : [],
          permission: res.permission || null,
        }
      } catch (error) {
        return {
          available: false,
          reason: error?.code || 'VOICE_RECOGNITION_UNAVAILABLE',
          message: error?.message,
          backend: transport.kind,
        }
      }
    },
    async start({ callId, endSilenceMs = 1200 } = {}) {
      if (typeof callId !== 'string' || !callId) throw normalizeError({ code: 'INVALID_ARGUMENT', message: '缺少 callId' })
      const clampedSilence = [800, 1200, 1800].includes(endSilenceMs) ? endSilenceMs : 1200
      const res = await request({ action: 'start', callId, endSilenceMs: clampedSilence }, { timeoutMs: START_TIMEOUT_MS, fallbackCode: 'VOICE_CAPTURE_START_FAILED' })
      return { ok: true, language: res.language || null, backend: res.backend || transport.kind }
    },
    async stop({ callId } = {}) {
      try {
        await request({ action: 'stop', ...(callId ? { callId } : {}) }, { timeoutMs: STOP_TIMEOUT_MS, fallbackCode: 'VOICE_CAPTURE_STOP_FAILED' })
      } catch {}
      return { ok: true }
    },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const entry of pending.values()) {
        cancel(entry.timer)
        entry.reject(normalizeError({ code: 'VOICE_CONTROLLER_DISPOSED', message: '语音桥已关闭' }))
      }
      pending.clear()
      listeners.clear()
      try { stopListening?.() } catch {}
    },
  }
}
