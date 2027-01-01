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
const BROADCAST_EVENTS: ReadonlySet<string> = new Set([
  'speech-start', 'partial', 'utterance', 'speech-end', 'level', 'error', 'stopped', 'speaker-profile-changed',
])
const ALLOWED_SILENCE_MS: ReadonlySet<number> = new Set([800, 1200, 1800])

export interface NativeVoiceEvent {
  readonly type?: string
  readonly event?: string
  readonly requestId?: string
  readonly callId?: string
  readonly utteranceSeq?: number
  readonly speakerVerified?: boolean
  readonly speakerProtected?: boolean
  readonly ok?: boolean
  readonly available?: boolean
  readonly reason?: string | null
  readonly code?: string
  readonly message?: string
  readonly outcome?: string
  readonly language?: string | null
  readonly backend?: string
  readonly recognizers?: readonly unknown[]
  readonly permission?: unknown
  readonly text?: string
  readonly level?: number
}

export interface NativeVoiceInspectResult {
  readonly available: boolean
  readonly reason: string | null
  readonly language?: string | null
  readonly backend: string
  readonly message?: string
  readonly recognizers?: readonly unknown[]
  readonly permission?: unknown
}

export interface NativeVoiceStartResult {
  readonly ok: true
  readonly language: string | null
  readonly backend: string
  readonly speakerProtected?: boolean
}

export interface NativeVoiceBridge {
  readonly available: boolean
  readonly kind: string
  inspect(): Promise<NativeVoiceInspectResult>
  start(options?: { readonly callId?: string; readonly endSilenceMs?: number; readonly requireSpeaker?: boolean; readonly resumeFrom?: string }): Promise<NativeVoiceStartResult>
  stop(options?: { readonly callId?: string; readonly pauseSpeaker?: boolean }): Promise<{ readonly ok: true }>
  subscribe(listener: (event: NativeVoiceEvent) => void): () => void
  dispose(): void
}

export interface NativeVoiceWindowLike {
  chrome?: {
    webview?: {
      postMessage(payload: Record<string, unknown>): void
      addEventListener?(type: string, listener: (event: { readonly data?: unknown }) => void): void
      removeEventListener?(type: string, listener: (event: { readonly data?: unknown }) => void): void
    }
  }
  webkit?: {
    messageHandlers?: {
      companionVoice?: {
        postMessage(payload: Record<string, unknown>): void
      }
    }
  }
  __chonkyfishNativeVoiceEvent?: (data: unknown) => void
}

export type TimerHandle = ReturnType<typeof globalThis.setTimeout>

export interface CreateNativeVoiceBridgeOptions {
  readonly bridge?: NativeVoiceBridge | null
  readonly windowRef?: NativeVoiceWindowLike | null
  readonly schedule?: (fn: () => void, ms: number) => TimerHandle
  readonly cancel?: (handle: TimerHandle) => void
}

interface NativeTransport {
  readonly kind: 'webview2' | 'webkit'
  post(payload: Record<string, unknown>): void
  listen(handler: (data: NativeVoiceEvent) => void): () => void
}

interface PendingRequest {
  readonly action: string
  readonly resolve: (value: NativeVoiceEvent) => void
  readonly reject: (reason: Error) => void
  readonly timer: TimerHandle
  readonly fallbackCode: string
}

interface NativeErrorInput {
  readonly code?: unknown
  readonly message?: unknown
  readonly outcome?: unknown
}

function nextRequestId(prefix = 'nv'): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
}

function normalizeError(raw: NativeErrorInput | null | undefined, fallbackCode = 'VOICE_RECOGNITION_UNAVAILABLE'): Error {
  const code = typeof raw?.code === 'string' && raw.code ? raw.code : fallbackCode
  const message = typeof raw?.message === 'string' && raw.message ? raw.message : code
  return Object.assign(new Error(message), { code, outcome: raw?.outcome || 'not_applied' })
}

function isVoiceEnvelope(data: unknown): data is NativeVoiceEvent {
  return data !== null && typeof data === 'object' && 'type' in data && data.type === 'companion.voice'
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object'

function detectTransport(win: unknown): NativeTransport | null {
  if (!isRecord(win)) return null
  const chrome = isRecord(win.chrome) ? win.chrome : null
  const webview = chrome && isRecord(chrome.webview) ? chrome.webview : null
  if (webview && typeof webview.postMessage === 'function') {
    const postMessage = webview.postMessage.bind(webview)
    const addListener = typeof webview.addEventListener === 'function' ? webview.addEventListener.bind(webview) : null
    const removeListener = typeof webview.removeEventListener === 'function' ? webview.removeEventListener.bind(webview) : null
    return {
      kind: 'webview2',
      post(payload) {
        postMessage(payload)
      },
      listen(handler) {
        const listener = (event: unknown) => {
          const data = isRecord(event) ? event.data : undefined
          if (isVoiceEnvelope(data)) handler(data)
        }
        addListener?.('message', listener)
        return () => removeListener?.('message', listener)
      },
    }
  }
  const webkit = isRecord(win.webkit) ? win.webkit : null
  const handlers = webkit && isRecord(webkit.messageHandlers) ? webkit.messageHandlers : null
  const webkitHandler = handlers && isRecord(handlers.companionVoice) ? handlers.companionVoice : null
  if (webkitHandler && typeof webkitHandler.postMessage === 'function') {
    const postMessage = webkitHandler.postMessage.bind(webkitHandler)
    return {
      kind: 'webkit',
      post(payload) {
        postMessage(payload)
      },
      listen(handler) {
        const prev = win.__chonkyfishNativeVoiceEvent
        const wrapped = (data: unknown) => {
          if (isVoiceEnvelope(data)) handler(data)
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

function isCompleteBridge(value: unknown): value is NativeVoiceBridge {
  return value !== null && typeof value === 'object'
    && 'inspect' in value && typeof value.inspect === 'function'
    && 'start' in value && typeof value.start === 'function'
    && 'stop' in value && typeof value.stop === 'function'
    && 'subscribe' in value && typeof value.subscribe === 'function'
}

export function createNativeVoiceBridge({
  bridge,
  windowRef,
  schedule = (fn, ms) => globalThis.setTimeout(fn, ms),
  cancel = handle => globalThis.clearTimeout(handle),
}: CreateNativeVoiceBridgeOptions = {}): NativeVoiceBridge {
  // 允许测试注入完整实现
  if (isCompleteBridge(bridge)) {
    return {
      get available() { return bridge.available !== false },
      get kind() { return bridge.kind || 'injected' },
      inspect: () => bridge.inspect(),
      start: options => bridge.start(options),
      stop: options => bridge.stop(options),
      subscribe: fn => bridge.subscribe(fn),
      dispose: () => bridge.dispose?.(),
    }
  }

  const transport = detectTransport(windowRef === undefined ? globalThis : windowRef)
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
  const activeTransport = transport

  const listeners = new Set<(event: NativeVoiceEvent) => void>()
  const pending = new Map<string, PendingRequest>()
  let disposed = false

  function handleMessage(msg: NativeVoiceEvent): void {
    if (disposed || !msg || typeof msg !== 'object') return
    if (typeof msg.requestId === 'string') {
      const entry = pending.get(msg.requestId)
      if (entry) {
        pending.delete(msg.requestId)
        cancel(entry.timer)
        if (msg.event === 'error' || msg.ok === false) entry.reject(normalizeError(msg, entry.fallbackCode))
        else entry.resolve(msg)
        // request-scoped status/started/stopped acks don't need duplicate broadcast unless error/stopped during call
        if (msg.event === 'status' || msg.event === 'started' || (entry.action === 'stop' && msg.event === 'stopped' && msg.ok !== false)) return
      }
    }
    if (typeof msg.event === 'string' && BROADCAST_EVENTS.has(msg.event)) {
      for (const listener of [...listeners]) {
        try { listener(msg) } catch {}
      }
    }
  }

  const stopListening = activeTransport.listen(handleMessage)

  function request(
    payload: Record<string, unknown> & { readonly action: string },
    { timeoutMs, fallbackCode }: { readonly timeoutMs: number; readonly fallbackCode: string },
  ): Promise<NativeVoiceEvent> {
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
      pending.set(requestId, { action: payload.action, resolve, reject, timer, fallbackCode })
      try {
        activeTransport.post({ type: 'companion.voice', ...payload, requestId })
      } catch (error: unknown) {
        pending.delete(requestId)
        cancel(timer)
        const message = error instanceof Error ? error.message : String(error)
        reject(normalizeError({ code: fallbackCode, message }))
      }
    })
  }

  return {
    available: true,
    kind: activeTransport.kind,
    async inspect() {
      try {
        const res = await request({ action: 'inspect' }, { timeoutMs: INSPECT_TIMEOUT_MS, fallbackCode: 'VOICE_RECOGNITION_UNAVAILABLE' })
        return {
          available: res.available === true,
          reason: res.reason || (res.available ? null : 'VOICE_RECOGNITION_UNAVAILABLE'),
          language: res.language || null,
          backend: res.backend || activeTransport.kind,
          recognizers: Array.isArray(res.recognizers) ? res.recognizers : [],
          permission: res.permission || null,
        }
      } catch (error: unknown) {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'VOICE_RECOGNITION_UNAVAILABLE'
        const message = error instanceof Error ? error.message : String(error)
        return {
          available: false,
          reason: code,
          message,
          backend: activeTransport.kind,
        }
      }
    },
    async start({ callId, endSilenceMs = 1200, requireSpeaker, resumeFrom } = {}) {
      if (typeof callId !== 'string' || !callId) throw normalizeError({ code: 'INVALID_ARGUMENT', message: '缺少 callId' })
      const clampedSilence = ALLOWED_SILENCE_MS.has(endSilenceMs) ? endSilenceMs : 1200
      const res = await request(
        { action: 'start', callId, endSilenceMs: clampedSilence, ...(requireSpeaker === true ? { requireSpeaker: true } : {}),
          ...(activeTransport.kind === 'webkit' && typeof resumeFrom === 'string' && resumeFrom ? { resumeFrom } : {}) },
        { timeoutMs: START_TIMEOUT_MS, fallbackCode: 'VOICE_CAPTURE_START_FAILED' },
      )
      return {
        ok: true,
        language: res.language || null,
        backend: res.backend || activeTransport.kind,
        ...(typeof res.speakerProtected === 'boolean' ? { speakerProtected: res.speakerProtected } : {}),
      }
    },
    async stop({ callId, pauseSpeaker } = {}) {
      try {
        await request(
          { action: 'stop', ...(callId ? { callId } : {}), ...(activeTransport.kind === 'webkit' && pauseSpeaker === true ? { pauseSpeaker: true } : {}) },
          { timeoutMs: STOP_TIMEOUT_MS, fallbackCode: 'VOICE_CAPTURE_STOP_FAILED' },
        )
      } catch (error) {
        if (activeTransport.kind === 'webkit' && pauseSpeaker === true) throw error
      }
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
