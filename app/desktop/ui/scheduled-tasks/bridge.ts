/**
 * Narrow native transport bridge for the trusted Scheduled Tasks page main frame.
 * Never falls back to HTTP writes or generic command passthrough.
 */
import type { ErrorCode } from '../../../../core/modules/schedule/types.ts'

export type BridgeMode = 'macos' | 'windows' | 'none'
export type BridgeErrorCode = ErrorCode | 'CANCELLED' | 'UNKNOWN'

export interface BridgeError {
  readonly code: BridgeErrorCode | string
  readonly message: string
}

export interface BridgeResponse {
  readonly requestId?: string | null
  readonly ok: boolean
  readonly error?: BridgeError
  readonly reason?: string
  readonly items?: unknown
  readonly runs?: unknown
  readonly item?: unknown
  readonly target?: unknown
  readonly timezoneDefault?: string
  readonly projects?: unknown
  readonly sessions?: unknown
  readonly nextOffset?: unknown
  readonly [key: string]: unknown
}

export interface ScheduledTasksBridgeLimits {
  readonly requestBytes?: number
  readonly requestIdChars?: number
}

export interface ScheduledTasksBridgeConfig {
  readonly command?: string
  readonly reply?: string
  readonly limits?: ScheduledTasksBridgeLimits
  readonly actions?: readonly string[]
  readonly revision?: string
  readonly webview2?: boolean
}

export interface ScheduledTasksBridge {
  readonly mode: BridgeMode
  readonly available: boolean
  request(input: unknown): Promise<BridgeResponse>
  openWorkRun(target?: { readonly projectId?: unknown; readonly threadId?: unknown; readonly turnId?: unknown }): Promise<BridgeResponse>
  dispose(): void
}

interface MacMessageHandler {
  postMessage(frame: Record<string, unknown>): unknown
}

interface WindowsWebview {
  postMessage(frame: Record<string, unknown>): void
  addEventListener?(type: 'message', listener: (event: unknown) => void): void
  removeEventListener?(type: 'message', listener: (event: unknown) => void): void
}

const DEFAULT_ACTIONS: readonly string[] = [
  'list', 'runs', 'create', 'update', 'enable', 'disable', 'delete', 'trial', 'projects', 'sessions',
]
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]+$/
const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null

function utf8Bytes(text: string): number {
  if (utf8Encoder) return utf8Encoder.encode(text).length
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else bytes += 3
  }
  return bytes
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function readMacHandler(win: unknown): MacMessageHandler | null {
  if (!isObject(win)) return null
  const webkit: unknown = Reflect.get(win, 'webkit')
  if (!isObject(webkit)) return null
  const handlers: unknown = Reflect.get(webkit, 'messageHandlers')
  if (!isObject(handlers)) return null
  const handler: unknown = Reflect.get(handlers, 'desktopScheduledTasks')
  if (!isObject(handler)) return null
  const post: unknown = Reflect.get(handler, 'postMessage')
  if (typeof post !== 'function') return null
  return { postMessage: frame => post.call(handler, frame) }
}

function readWindowsWebview(win: unknown, enabled: boolean | undefined): WindowsWebview | null {
  if (!enabled || !isObject(win)) return null
  const chrome: unknown = Reflect.get(win, 'chrome')
  if (!isObject(chrome)) return null
  const webview: unknown = Reflect.get(chrome, 'webview')
  if (!isObject(webview)) return null
  const post: unknown = Reflect.get(webview, 'postMessage')
  if (typeof post !== 'function') return null
  const add: unknown = Reflect.get(webview, 'addEventListener')
  const remove: unknown = Reflect.get(webview, 'removeEventListener')
  return {
    postMessage: frame => { post.call(webview, frame) },
    ...(typeof add === 'function' ? { addEventListener: (type, listener) => { add.call(webview, type, listener) } } : {}),
    ...(typeof remove === 'function' ? { removeEventListener: (type, listener) => { remove.call(webview, type, listener) } } : {}),
  }
}

function toBridgeResponse(value: unknown): BridgeResponse {
  if (!isObject(value)) {
    return { ok: false, error: { code: 'UNKNOWN', message: '未收到有效响应' } }
  }
  return {
    ...value,
    ok: value.ok === true,
  }
}

export function createScheduledTasksBridge(
  config: ScheduledTasksBridgeConfig = {},
  { win = typeof window !== 'undefined' ? window : null }: { readonly win?: unknown } = {},
): ScheduledTasksBridge {
  const command = config.command || 'scheduledTasks.request'
  const replyType = config.reply || 'SCHEDULED_TASKS_RESULT'
  const maxBytes = typeof config.limits?.requestBytes === 'number' && Number.isSafeInteger(config.limits.requestBytes)
    ? config.limits.requestBytes
    : 32 * 1024
  const maxIdChars = typeof config.limits?.requestIdChars === 'number' && Number.isSafeInteger(config.limits.requestIdChars)
    ? config.limits.requestIdChars
    : 128
  const allowedActions = new Set(Array.isArray(config.actions) ? config.actions : DEFAULT_ACTIONS)
  const revision = typeof config.revision === 'string' && config.revision ? config.revision : ''

  const macHandler = readMacHandler(win)
  const winWebview = readWindowsWebview(win, config.webview2)
  const mode: BridgeMode = macHandler ? 'macos' : (winWebview ? 'windows' : 'none')

  let counter = 0
  let disposed = false
  const pending = new Map<string, (response: BridgeResponse) => void>()

  const cancelled = (requestId: string | null = null): BridgeResponse => ({
    requestId,
    ok: false,
    error: { code: 'CANCELLED', message: '页面已切换或连接中断，请求已取消' },
  })

  function nextRequestId(): string {
    counter += 1
    const rand = Math.random().toString(36).slice(2, 10)
    const id = `st_${counter}_${Date.now().toString(36)}_${rand}`.replace(/[^A-Za-z0-9_.:-]/g, '')
    return id.slice(0, maxIdChars)
  }

  function onWindowsMessage(event: unknown): void {
    if (!isObject(event)) return
    const data: unknown = Reflect.get(event, 'data')
    if (!isObject(data) || data.type !== replyType) return
    const id = typeof data.requestId === 'string' ? data.requestId : ''
    const resolve = pending.get(id)
    if (!resolve) return
    pending.delete(id)
    resolve(toBridgeResponse(data))
  }

  if (mode === 'windows' && winWebview?.addEventListener) {
    winWebview.addEventListener('message', onWindowsMessage)
  }

  async function sendFrame(frame: Record<string, unknown>, requestId: string): Promise<BridgeResponse> {
    let encoded: string
    try {
      encoded = JSON.stringify(frame)
    } catch {
      return { requestId, ok: false, error: { code: 'VALIDATION', message: '请求无法序列化' } }
    }
    if (utf8Bytes(encoded) > maxBytes) {
      return { requestId, ok: false, error: { code: 'VALIDATION', message: '请求体超过大小限制' } }
    }

    if (mode === 'macos' && macHandler) {
      let resolvePending: ((response: BridgeResponse) => void) | undefined
      const tracker = new Promise<BridgeResponse>(resolve => { resolvePending = resolve })
      if (resolvePending) pending.set(requestId, resolvePending)
      try {
        const reply: unknown = await Promise.race([
          Promise.resolve(macHandler.postMessage(frame)),
          tracker,
        ])
        if (disposed || !pending.has(requestId)) return cancelled(requestId)
        pending.delete(requestId)
        if (!isObject(reply)) {
          return { requestId, ok: false, error: { code: 'UNKNOWN', message: '未收到有效响应' } }
        }
        if (reply.requestId && reply.requestId !== requestId) {
          return { requestId, ok: false, error: { code: 'UNKNOWN', message: '响应编号不匹配' } }
        }
        return toBridgeResponse(reply)
      } catch (error) {
        pending.delete(requestId)
        if (disposed) return cancelled(requestId)
        const errMessage = isObject(error) ? error.message : undefined
        const message = typeof errMessage === 'string' && errMessage.trim()
          ? errMessage
          : '原生桥接调用失败'
        return { requestId, ok: false, error: { code: 'DISABLED', message } }
      }
    }

    if (!winWebview) {
      return { requestId, ok: false, error: { code: 'DISABLED', message: '未检测到原生管理桥接' } }
    }

    return new Promise<BridgeResponse>(resolve => {
      pending.set(requestId, resolve)
      try {
        winWebview.postMessage(frame)
      } catch {
        pending.delete(requestId)
        resolve({ requestId, ok: false, error: { code: 'DISABLED', message: '原生桥接调用失败' } })
      }
    })
  }

  async function request(input: unknown): Promise<BridgeResponse> {
    if (disposed) return cancelled(null)
    if (mode === 'none') {
      return { ok: false, error: { code: 'DISABLED', message: '未检测到原生管理桥接' } }
    }
    if (!revision) {
      return { ok: false, error: { code: 'DISABLED', message: '定时任务管理未授权' } }
    }
    if (!isObject(input) || Array.isArray(input) || typeof input.action !== 'string' || !allowedActions.has(input.action)) {
      return { ok: false, error: { code: 'VALIDATION', message: '不支持的操作' } }
    }
    const requestId = nextRequestId()
    return sendFrame({ type: command, requestId, revision, input }, requestId)
  }

  async function openWorkRun(
    { projectId, threadId, turnId }: { readonly projectId?: unknown; readonly threadId?: unknown; readonly turnId?: unknown } = {},
  ): Promise<BridgeResponse> {
    if (disposed) return cancelled(null)
    if (mode === 'none') {
      return { ok: false, error: { code: 'WORK_UNAVAILABLE', message: '未检测到原生跳转桥接' } }
    }
    if (!revision) {
      return { ok: false, error: { code: 'DISABLED', message: '定时任务管理未授权' } }
    }
    const valid = (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0 && value.length <= maxIdChars && SAFE_ID_RE.test(value)
    if (!valid(projectId) || !valid(threadId) || !valid(turnId)) {
      return { ok: false, error: { code: 'VALIDATION', message: '工作会话标识无效' } }
    }
    const requestId = nextRequestId()
    return sendFrame({ type: 'scheduledTasks.openWorkRun', requestId, revision, projectId, threadId, turnId }, requestId)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    if (mode === 'windows' && winWebview?.removeEventListener) {
      winWebview.removeEventListener('message', onWindowsMessage)
    }
    for (const [id, resolve] of pending) {
      resolve(cancelled(id))
    }
    pending.clear()
  }

  return {
    mode,
    available: mode !== 'none' && Boolean(revision),
    request,
    openWorkRun,
    dispose,
  }
}
