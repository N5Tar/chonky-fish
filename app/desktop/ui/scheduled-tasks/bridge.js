/**
 * Narrow native transport bridge for the trusted Scheduled Tasks page main frame.
 * Never falls back to HTTP writes or generic command passthrough.
 */
const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null

function utf8Bytes(text) {
  if (utf8Encoder) return utf8Encoder.encode(text).length
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

export function createScheduledTasksBridge(config = {}, {
  win = typeof window !== 'undefined' ? window : null,
} = {}) {
  const command = config.command || 'scheduledTasks.request'
  const replyType = config.reply || 'SCHEDULED_TASKS_RESULT'
  const maxBytes = Number.isSafeInteger(config.limits?.requestBytes) ? config.limits.requestBytes : 32 * 1024
  const maxIdChars = Number.isSafeInteger(config.limits?.requestIdChars) ? config.limits.requestIdChars : 128
  const allowedActions = new Set(Array.isArray(config.actions)
    ? config.actions
    : ['list', 'runs', 'create', 'update', 'enable', 'disable', 'delete', 'trial', 'projects', 'sessions'])
  const safeIdRe = /^[A-Za-z0-9_.:-]+$/
  const revision = typeof config.revision === 'string' && config.revision ? config.revision : ''

  const macHandler = win?.webkit?.messageHandlers?.desktopScheduledTasks
  const winWebview = config.webview2 ? win?.chrome?.webview : null
  const mode = typeof macHandler?.postMessage === 'function'
    ? 'macos'
    : (typeof winWebview?.postMessage === 'function' ? 'windows' : 'none')

  let counter = 0
  let disposed = false
  const pending = new Map()

  const cancelled = (requestId = null) => ({
    requestId,
    ok: false,
    error: { code: 'CANCELLED', message: '页面已切换或连接中断，请求已取消' },
  })

  function nextRequestId() {
    counter += 1
    const rand = Math.random().toString(36).slice(2, 10)
    const id = `st_${counter}_${Date.now().toString(36)}_${rand}`.replace(/[^A-Za-z0-9_.:-]/g, '')
    return id.slice(0, maxIdChars)
  }

  function onWindowsMessage(event) {
    const data = event?.data
    if (!data || typeof data !== 'object' || data.type !== replyType) return
    const id = typeof data.requestId === 'string' ? data.requestId : ''
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    entry.resolve(data)
  }

  if (mode === 'windows' && typeof winWebview?.addEventListener === 'function') {
    winWebview.addEventListener('message', onWindowsMessage)
  }

  async function sendFrame(frame, requestId) {
    let encoded
    try {
      encoded = JSON.stringify(frame)
    } catch {
      return { requestId, ok: false, error: { code: 'VALIDATION', message: '请求无法序列化' } }
    }
    if (utf8Bytes(encoded) > maxBytes) {
      return { requestId, ok: false, error: { code: 'VALIDATION', message: '请求体超过大小限制' } }
    }

    if (mode === 'macos') {
      let resolvePending
      const tracker = new Promise(resolve => { resolvePending = resolve })
      pending.set(requestId, { resolve: resolvePending })
      try {
        const reply = await Promise.race([
          Promise.resolve(macHandler.postMessage(frame)),
          tracker,
        ])
        if (disposed || !pending.has(requestId)) return cancelled(requestId)
        pending.delete(requestId)
        if (!reply || typeof reply !== 'object') {
          return { requestId, ok: false, error: { code: 'UNKNOWN', message: '未收到有效响应' } }
        }
        if (reply.requestId && reply.requestId !== requestId) {
          return { requestId, ok: false, error: { code: 'UNKNOWN', message: '响应编号不匹配' } }
        }
        return reply
      } catch (error) {
        pending.delete(requestId)
        if (disposed) return cancelled(requestId)
        const message = typeof error?.message === 'string' && error.message.trim()
          ? error.message
          : '原生桥接调用失败'
        return { requestId, ok: false, error: { code: 'DISABLED', message } }
      }
    }

    return new Promise(resolve => {
      pending.set(requestId, { resolve })
      try {
        winWebview.postMessage(frame)
      } catch {
        pending.delete(requestId)
        resolve({ requestId, ok: false, error: { code: 'DISABLED', message: '原生桥接调用失败' } })
      }
    })
  }

  async function request(input) {
    if (disposed) return cancelled(null)
    if (mode === 'none') {
      return { ok: false, error: { code: 'DISABLED', message: '未检测到原生管理桥接' } }
    }
    if (!revision) {
      return { ok: false, error: { code: 'DISABLED', message: '定时任务管理未授权' } }
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) || !allowedActions.has(input.action)) {
      return { ok: false, error: { code: 'VALIDATION', message: '不支持的操作' } }
    }
    const requestId = nextRequestId()
    return sendFrame({ type: command, requestId, revision, input }, requestId)
  }

  async function openWorkRun({ projectId, threadId, turnId } = {}) {
    if (disposed) return cancelled(null)
    if (mode === 'none') {
      return { ok: false, error: { code: 'WORK_UNAVAILABLE', message: '未检测到原生跳转桥接' } }
    }
    if (!revision) {
      return { ok: false, error: { code: 'DISABLED', message: '定时任务管理未授权' } }
    }
    const valid = value => typeof value === 'string' && value.length > 0 && value.length <= maxIdChars && safeIdRe.test(value)
    if (!valid(projectId) || !valid(threadId) || !valid(turnId)) {
      return { ok: false, error: { code: 'VALIDATION', message: '工作会话标识无效' } }
    }
    const requestId = nextRequestId()
    return sendFrame({ type: 'scheduledTasks.openWorkRun', requestId, revision, projectId, threadId, turnId }, requestId)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (mode === 'windows' && typeof winWebview?.removeEventListener === 'function') {
      winWebview.removeEventListener('message', onWindowsMessage)
    }
    for (const [id, entry] of pending) {
      entry.resolve(cancelled(id))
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
