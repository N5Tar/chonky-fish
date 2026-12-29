/**
 * Companion chat bridge over desktop host HTTP/SSE endpoints.
 * Keeps the raw host visible snapshot intact (role: 'user' | 'fish', streaming?, sourceRef).
 */
export function createCompanionChat({
  routes,
  initialSessionId = 'desktop',
  readOnly = false,
  reportSession = false,
  sessionEndpoint = null,
  fetcher = (...args) => globalThis.fetch(...args),
  EventSourceCtor = globalThis.EventSource,
} = {}) {
  let sessionId = initialSessionId
  let epoch = ''
  let hasSnapshot = false
  let messages = []
  let running = false
  let executors = []
  let status = { phase: 'connecting', error: null }
  let voiceController = null
  let source = null
  let ready = null
  let disposed = false
  const listeners = new Set()
  const voiceListeners = new Set()

  function emit() {
    for (const fn of listeners) {
      try { fn() } catch { /* listener errors must not break updates */ }
    }
  }

  function apply(snapshot) {
    if (disposed || !snapshot || !snapshot.ok) return
    if (typeof snapshot.sessionId === 'string' && snapshot.sessionId) sessionId = snapshot.sessionId
    if (snapshot.epoch !== undefined && snapshot.epoch !== null) epoch = String(snapshot.epoch)
    hasSnapshot = Boolean(sessionId) && epoch !== ''
    messages = Array.isArray(snapshot.messages) ? snapshot.messages.slice() : []
    running = Boolean(snapshot.running)
    executors = Array.isArray(snapshot.executors) ? snapshot.executors.filter(item => typeof item === 'string') : []
    status = snapshot.status && snapshot.status.phase
      ? { phase: snapshot.status.phase, error: snapshot.status.error || null }
      : { phase: 'ready', error: null }
    emit()
  }

  function connect() {
    if (disposed || source || typeof EventSourceCtor !== 'function' || !routes?.chatStream) return
    source = new EventSourceCtor(routes.chatStream)
    source.onmessage = event => {
      try { apply(JSON.parse(event.data)) } catch { /* ignore malformed frame */ }
    }
    source.onerror = () => {
      if (disposed) return
      if (status.phase !== 'ready') return
      status = { phase: 'connecting', error: null }
      emit()
    }
  }

  async function post(path, body) {
    const response = await fetcher(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok || payload?.ok === false) {
      const rawError = payload?.error
      const code = payload?.code || (typeof rawError === 'string' ? rawError : rawError?.code)
      const message = payload?.message
        || (typeof rawError === 'string' ? rawError : rawError?.message)
        || `请求失败 (${response.status})`
      const error = new Error(message)
      error.status = response.status
      error.code = code
      throw error
    }
    return payload
  }

  function ensure() {
    if (disposed) return Promise.resolve()
    if (!ready) {
      ready = fetcher(routes.chat, { cache: 'no-store' })
        .then(async response => {
          const snapshot = await response.json().catch(() => null)
          if (!response.ok || !snapshot?.ok) {
            throw new Error(snapshot?.message || snapshot?.error || `宿主响应异常 (${response.status})`)
          }
          apply(snapshot)
          connect()
        })
        .catch(error => {
          if (disposed) return
          status = { phase: 'error', error: { message: error?.message || '桌面宿主没有响应' } }
          ready = null
          emit()
        })
    }
    return ready
  }

  async function send(text, { executor = 'pi', selection } = {}) {
    if (readOnly) throw Object.assign(new Error('只读模式下不能发送消息'), { code: 'READ_ONLY', outcome: 'not_applied' })
    if (!hasSnapshot || !sessionId || epoch === '') {
      throw Object.assign(new Error('会话尚未连接就绪，请稍后再试'), { code: 'CHAT_NOT_READY', outcome: 'not_applied' })
    }
    const clean = String(text || '').trim()
    if (!clean) throw Object.assign(new Error('消息不能为空'), { code: 'EMPTY_TEXT', outcome: 'not_applied' })
    if (executor !== 'pi' && executor !== 'codex') {
      throw Object.assign(new Error('不支持的执行器'), { code: 'INVALID_EXECUTOR', outcome: 'not_applied' })
    }
    const payload = {
      text: clean,
      sessionId,
      epoch: String(epoch),
      executor, ...(selection && { selection }),
    }
    const result = await post(routes.chatSend, payload)
    if (!result || !result.ok) {
      const rawError = result?.error
      const code = result?.code || (typeof rawError === 'string' ? rawError : rawError?.code)
      const message = result?.message || (typeof rawError === 'string' ? rawError : rawError?.message) || '发送失败'
      throw Object.assign(new Error(message), { code, outcome: 'not_applied' })
    }
    return result
  }

  function stop() {
    if (readOnly || !routes?.chatStop) return Promise.resolve({ ok: false })
    return post(routes.chatStop, { sessionId, epoch })
  }

  function reset() {
    if (readOnly) return Promise.reject(Object.assign(new Error('只读模式下不能新建对话'), { code: 'READ_ONLY' }))
    return post(routes.chatReset, { sessionId, epoch }).then(snapshot => {
      apply(snapshot)
      return snapshot
    })
  }

  function setVoiceController(next) {
    voiceController = next || null
    for (const fn of voiceListeners) {
      try { fn(voiceController) } catch { /* ignore listener errors */ }
    }
  }

  function onVoiceController(fn) {
    if (typeof fn !== 'function') return () => {}
    voiceListeners.add(fn)
    try { fn(voiceController) } catch { /* ignore */ }
    return () => voiceListeners.delete(fn)
  }

  function reportActiveSession(targetSessionId, panelFocused) {
    if (!reportSession || !sessionEndpoint || typeof fetcher !== 'function') return Promise.resolve()
    const payload = { sessionId: targetSessionId || sessionId }
    if (panelFocused === true || panelFocused === false) payload.panelFocused = panelFocused
    return fetcher(sessionEndpoint, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {})
  }

  function dispose() {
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
    onChange(fn) {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    setVoiceController,
    onVoiceController,
    reportActiveSession,
    dispose,
  }
}
