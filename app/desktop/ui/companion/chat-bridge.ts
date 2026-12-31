/**
 * Companion chat bridge over desktop host HTTP/SSE endpoints.
 * Keeps the raw host visible snapshot intact (role: 'user' | 'fish', streaming?, sourceRef).
 */
import type { HostSnapshotError, HostSnapshotStatus, HostVisibleMessage } from './algorithms/pending-turn.ts'

export interface FetchResponseLike {
  readonly ok: boolean
  readonly status: number
  readonly headers?: { get?(name: string): string | null }
  json(): Promise<unknown>
}

export type CompanionFetcher = (url: string, init?: RequestInit) => Promise<FetchResponseLike>

export interface EventSourceLike {
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null
  onerror: ((event: Event) => unknown) | null
  close(): void
}

export type EventSourceConstructor = new (url: string) => EventSourceLike

export interface CompanionChatRoutes {
  readonly chat?: string
  readonly chatStream?: string
  readonly chatSend?: string
  readonly chatStop?: string
  readonly chatReset?: string
  readonly session?: string
  readonly models?: string
}

export interface CompanionChatSnapshot {
  readonly ok?: boolean
  readonly sessionId?: string
  readonly epoch?: string | number | null
  readonly messages?: readonly HostVisibleMessage[]
  readonly running?: boolean
  readonly executors?: readonly unknown[]
  readonly status?: HostSnapshotStatus | null
}

export interface CompanionChatSendOptions {
  readonly executor?: string
  readonly selection?: unknown
  readonly clientMessageId?: string
}

export interface CompanionChatSendResult {
  readonly ok: boolean
  readonly accepted?: boolean
  readonly sessionId?: string
  readonly epoch?: string | number | null
  readonly messageId?: string
  readonly message?: string
  readonly code?: string
  readonly error?: unknown
}

export interface CompanionChatError extends Error {
  status?: number
  code?: string
  outcome?: 'not_applied'
}

export interface VoiceControllerLike {
  subscribe?(listener: (snapshot: { readonly startupPending?: boolean; readonly call?: { readonly status?: string } | null } | null | undefined) => void): () => void
  dispose?(): Promise<unknown>
}

export interface CreateCompanionChatOptions {
  readonly routes?: CompanionChatRoutes
  readonly initialSessionId?: string
  readonly reportSession?: boolean
  readonly sessionEndpoint?: string | null
  readonly fetcher?: CompanionFetcher
  readonly EventSourceCtor?: EventSourceConstructor
}

export interface CompanionChatBridge {
  ensure(): Promise<void>
  send(text: string, options?: CompanionChatSendOptions): Promise<CompanionChatSendResult>
  stop(): Promise<unknown>
  reset(): Promise<unknown>
  getSessionId(): string
  getEpoch(): string
  isReady(): boolean
  getMessages(): HostVisibleMessage[]
  isRunning(): boolean
  getExecutors(): string[]
  getStatus(): HostSnapshotStatus
  onChange(listener: () => void): () => void
  setVoiceController(next: VoiceControllerLike | null): void
  onVoiceController(listener: (controller: VoiceControllerLike | null) => void): () => void
  reportActiveSession(targetSessionId?: string, panelFocused?: boolean): Promise<unknown>
  dispose(): void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function createChatError(
  message: string,
  extra?: { readonly status?: number; readonly code?: string; readonly outcome?: 'not_applied' },
): CompanionChatError {
  const error: CompanionChatError = new Error(message)
  if (extra?.status !== undefined) error.status = extra.status
  if (extra?.code !== undefined) error.code = extra.code
  if (extra?.outcome !== undefined) error.outcome = extra.outcome
  return error
}

function extractErrorDetail(payload: Record<string, unknown> | null, fallback: string): { code?: string; message: string } {
  const rawError = payload?.error
  const errorObj = isRecord(rawError) ? rawError : null
  const code = typeof payload?.code === 'string' && payload.code
    ? payload.code
    : typeof rawError === 'string' && rawError
      ? rawError
      : typeof errorObj?.code === 'string' && errorObj.code
        ? errorObj.code
        : undefined
  const message = typeof payload?.message === 'string' && payload.message
    ? payload.message
    : typeof rawError === 'string' && rawError
      ? rawError
      : typeof errorObj?.message === 'string' && errorObj.message
        ? errorObj.message
        : fallback
  return { code, message }
}

function toSnapshotError(value: unknown): HostSnapshotError | null {
  if (!isRecord(value)) return null
  return {
    ...(typeof value.message === 'string' && { message: value.message }),
    ...(typeof value.code === 'string' && { code: value.code }),
    ...(typeof value.messageId === 'string' && { messageId: value.messageId }),
    ...(typeof value.executor === 'string' && { executor: value.executor }),
  }
}

function isHostVisibleMessage(value: unknown): value is HostVisibleMessage {
  return isRecord(value) && (value.role === 'user' || value.role === 'fish')
}

function isSendResult(value: unknown): value is CompanionChatSendResult {
  return isRecord(value) && typeof value.ok === 'boolean'
}

export function createCompanionChat({
  routes,
  initialSessionId = 'desktop',
  reportSession = false,
  sessionEndpoint = null,
  fetcher = (url, init) => globalThis.fetch(url, init),
  EventSourceCtor = globalThis.EventSource,
}: CreateCompanionChatOptions = {}): CompanionChatBridge {
  let sessionId = initialSessionId
  let epoch = ''
  let hasSnapshot = false
  let messages: HostVisibleMessage[] = []
  let running = false
  let executors: string[] = []
  let status: HostSnapshotStatus = { phase: 'connecting', error: null }
  let voiceController: VoiceControllerLike | null = null
  let source: EventSourceLike | null = null
  let ready: Promise<void> | null = null
  let disposed = false
  const listeners = new Set<() => void>()
  const voiceListeners = new Set<(controller: VoiceControllerLike | null) => void>()

  function emit(): void {
    for (const fn of listeners) {
      try { fn() } catch { /* listener errors must not break updates */ }
    }
  }

  function apply(snapshot: unknown): void {
    if (disposed || !isRecord(snapshot) || !snapshot.ok) return
    if (typeof snapshot.sessionId === 'string' && snapshot.sessionId) sessionId = snapshot.sessionId
    if (snapshot.epoch !== undefined && snapshot.epoch !== null) epoch = String(snapshot.epoch)
    hasSnapshot = Boolean(sessionId) && epoch !== ''
    messages = Array.isArray(snapshot.messages) ? snapshot.messages.filter(isHostVisibleMessage) : []
    running = Boolean(snapshot.running)
    executors = Array.isArray(snapshot.executors) ? snapshot.executors.filter((item): item is string => typeof item === 'string') : []
    const rawStatus = isRecord(snapshot.status) ? snapshot.status : null
    const rawPhase = rawStatus?.phase
    status = rawPhase === 'connecting' || rawPhase === 'ready' || rawPhase === 'error'
      ? {
        phase: rawPhase,
        error: toSnapshotError(rawStatus?.error),
      }
      : { phase: 'ready', error: null }
    emit()
  }

  function connect(): void {
    if (disposed || source || typeof EventSourceCtor !== 'function' || !routes?.chatStream) return
    source = new EventSourceCtor(routes.chatStream)
    source.onmessage = event => {
      if (typeof event.data !== 'string') return
      try { apply(JSON.parse(event.data)) } catch { /* ignore malformed frame */ }
    }
    source.onerror = () => {
      if (disposed || status.phase !== 'ready') return
      status = { phase: 'connecting', error: null }
      emit()
    }
  }

  async function post(path: string | undefined, body?: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (!path) throw createChatError('请求失败 (0)', { status: 0 })
    const response = await fetcher(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    const rawPayload = await response.json().catch(() => null)
    const payload = isRecord(rawPayload) ? rawPayload : null
    if (!response.ok || payload?.ok === false) {
      const { code, message } = extractErrorDetail(payload, `请求失败 (${response.status})`)
      throw createChatError(message, { status: response.status, code })
    }
    return payload
  }

  function ensure(): Promise<void> {
    if (disposed) return Promise.resolve()
    if (!ready) {
      const chatUrl = routes?.chat
      if (!chatUrl) {
        status = { phase: 'error', error: { message: '桌面宿主没有响应' } }
        emit()
        return Promise.resolve()
      }
      ready = fetcher(chatUrl, { cache: 'no-store' })
        .then(async response => {
          const rawSnapshot = await response.json().catch(() => null)
          const snapshot = isRecord(rawSnapshot) ? rawSnapshot : null
          if (!response.ok || !snapshot?.ok) {
            const { message } = extractErrorDetail(snapshot, `宿主响应异常 (${response.status})`)
            throw new Error(message)
          }
          apply(snapshot)
          connect()
        })
        .catch((error: unknown) => {
          if (disposed) return
          const message = error instanceof Error && error.message ? error.message : '桌面宿主没有响应'
          status = { phase: 'error', error: { message } }
          ready = null
          emit()
        })
    }
    return ready
  }

  async function send(text: string, { executor = 'pi', selection, clientMessageId }: CompanionChatSendOptions = {}): Promise<CompanionChatSendResult> {
    if (!hasSnapshot || !sessionId || epoch === '') {
      throw createChatError('会话尚未连接就绪，请稍后再试', { code: 'CHAT_NOT_READY', outcome: 'not_applied' })
    }
    const clean = String(text || '').trim()
    if (!clean) throw createChatError('消息不能为空', { code: 'EMPTY_TEXT', outcome: 'not_applied' })
    if (executor !== 'pi' && executor !== 'codex') {
      throw createChatError('不支持的执行器', { code: 'INVALID_EXECUTOR', outcome: 'not_applied' })
    }
    const payload: Record<string, unknown> = {
      text: clean,
      sessionId,
      epoch: String(epoch),
      executor,
      ...(selection !== undefined && { selection }),
      ...(typeof clientMessageId === 'string' && clientMessageId && { clientMessageId }),
    }
    const result = await post(routes?.chatSend, payload)
    if (!result || !result.ok || !isSendResult(result)) {
      const { code, message } = extractErrorDetail(result, '发送失败')
      throw createChatError(message, { code, outcome: 'not_applied' })
    }
    return result
  }

  function stop(): Promise<unknown> {
    if (!routes?.chatStop) return Promise.resolve({ ok: false })
    return post(routes.chatStop, { sessionId, epoch })
  }

  function reset(): Promise<unknown> {
    return post(routes?.chatReset, { sessionId, epoch }).then(snapshot => {
      apply(snapshot)
      return snapshot
    })
  }

  function setVoiceController(next: VoiceControllerLike | null): void {
    voiceController = next || null
    for (const fn of voiceListeners) {
      try { fn(voiceController) } catch { /* ignore listener errors */ }
    }
  }

  function onVoiceController(fn: (controller: VoiceControllerLike | null) => void): () => void {
    if (typeof fn !== 'function') return () => {}
    voiceListeners.add(fn)
    try { fn(voiceController) } catch { /* ignore */ }
    return () => {
      voiceListeners.delete(fn)
    }
  }

  function reportActiveSession(targetSessionId?: string, panelFocused?: boolean): Promise<unknown> {
    if (!reportSession || !sessionEndpoint || typeof fetcher !== 'function') return Promise.resolve()
    const payload: Record<string, unknown> = { sessionId: targetSessionId || sessionId }
    if (panelFocused === true || panelFocused === false) payload.panelFocused = panelFocused
    return fetcher(sessionEndpoint, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {})
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    if (source) {
      try { source.close() } catch { /* ignore */ }
      source = null
    }
    setVoiceController(null)
    listeners.clear()
    voiceListeners.clear()
  }

  return {
    ensure,
    send,
    stop,
    reset,
    getSessionId: () => sessionId,
    getEpoch: () => epoch,
    isReady: () => hasSnapshot && Boolean(sessionId) && epoch !== '',
    getMessages: () => messages.slice(),
    isRunning: () => running,
    getExecutors: () => executors.slice(),
    getStatus: () => status,
    onChange(fn: () => void): () => void {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    setVoiceController,
    onVoiceController,
    reportActiveSession,
    dispose,
  }
}
