import { randomUUID } from 'node:crypto'
import { DESKTOP } from '../../core/contracts/spec.js'
import {
  coalesceReportItems,
  formatFallbackReport,
  formatReportSystemPrompt,
  formatReportUserPrompt,
  readTurnDedupeKeys,
  reportDedupeKeys,
  validateReportEvent,
} from './algorithms/work-report.js'

const limits = DESKTOP.work.companion

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function errorResult(code, message) {
  return { ok: false, error: { code, message } }
}

/**
 * Host-only bridge for restricted report reads. Never exposed to model tools.
 */
export function createWorkReportBridge({
  send,
  isEnabled = () => false,
  isReadOnly = () => true,
  timeoutMs = limits.timeoutMs,
} = {}) {
  const pending = new Map()
  let closed = false

  function settle(requestId, result) {
    const entry = pending.get(requestId)
    if (!entry) return
    pending.delete(requestId)
    clearTimeout(entry.timer)
    entry.cleanupAbort?.()
    entry.resolve(result)
  }

  function failAll(reason) {
    for (const [requestId] of [...pending]) {
      settle(requestId, errorResult('WORK_UNAVAILABLE', reason))
    }
  }

  return {
    read(reportRef, { signal } = {}) {
      if (closed) return Promise.resolve(errorResult('WORK_UNAVAILABLE', '汇报桥接已关闭。'))
      if (isReadOnly() || !isEnabled()) return Promise.resolve(errorResult('REPORT_DISABLED', '工作结果主动汇报未启用。'))
      if (typeof send !== 'function') return Promise.resolve(errorResult('WORK_BRIDGE_UNAVAILABLE', '当前环境未接通工作台桥接。'))
      if (signal?.aborted) return Promise.resolve(errorResult('CANCELLED', '汇报读取已取消。'))
      const requestId = 'wr-' + randomUUID()
      const frame = { requestId, reportRef }
      if (Buffer.byteLength(JSON.stringify(frame)) > limits.maxReportEventBytes) {
        return Promise.resolve(errorResult('FRAME_TOO_LARGE', '汇报读取请求过大。'))
      }
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          settle(requestId, errorResult('WORK_TIMEOUT', '读取工作台汇报超时。'))
        }, timeoutMs)
        timer.unref?.()
        let cleanupAbort
        if (signal) {
          const onAbort = () => settle(requestId, errorResult('CANCELLED', '汇报读取已取消。'))
          signal.addEventListener('abort', onAbort, { once: true })
          cleanupAbort = () => signal.removeEventListener('abort', onAbort)
        }
        pending.set(requestId, { resolve, timer, cleanupAbort })
        try {
          if (send(frame) === false) settle(requestId, errorResult('WORK_UNAVAILABLE', '汇报桥接不可用。'))
        } catch {
          settle(requestId, errorResult('WORK_UNAVAILABLE', '汇报桥接发送失败。'))
        }
      })
    },
    receive(message) {
      if (!isPlainObject(message) || message.type !== 'work.report.read.result' || typeof message.requestId !== 'string') return false
      if (!pending.has(message.requestId)) return false
      if (message.ok === true) {
        settle(message.requestId, { ok: true, data: message.data })
      } else {
        const code = typeof message.error?.code === 'string' ? message.error.code : 'WORK_ERROR'
        const text = typeof message.error?.message === 'string' ? message.error.message : '无法读取汇报内容。'
        settle(message.requestId, errorResult(code, text))
      }
      return true
    },
    abortAll() {
      failAll('汇报权限已撤回或已取消。')
    },
    close() {
      if (closed) return
      closed = true
      failAll('汇报桥接已关闭。')
    },
  }
}

/**
 * Bounded in-memory coordinator that consumes committed work report signals,
 * fetches minimal redacted facts just-in-time, coalesces rapid completions,
 * deduplicates across proactive and active queries, and delivers a tool-free
 * persona summary into the active companion chat without polling or backfill.
 */
export function createWorkReportCoordinator({
  runtime,
  bridge,
  isEnabled = () => false,
  isReadOnly = () => true,
  getActiveSessionId = () => null,
  isQuiet = () => false,
  buildBasePrompt = () => '',
  coalesceMs = limits.reportCoalesceMs,
  retryDelayMs = limits.reportRetryDelayMs,
  logger,
} = {}) {
  const queue = []
  const deliveredSeen = new Set()
  const inFlightKeys = new Set()
  let coalesceTimer = null
  let retryTimer = null
  let flushing = false
  let closed = false
  let activeAbort = null

  function warn(...args) {
    try { logger?.warn?.(...args) } catch { /* best effort */ }
  }

  function rememberSeen(keys) {
    for (const key of keys) {
      deliveredSeen.delete(key)
      deliveredSeen.add(key)
    }
    while (deliveredSeen.size > limits.maxReportSeen) {
      deliveredSeen.delete(deliveredSeen.values().next().value)
    }
  }

  function isDuplicate(keys) {
    return keys.some(key => deliveredSeen.has(key) || inFlightKeys.has(key))
  }

  function clearTimers() {
    if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  }

  function clearQueue() {
    clearTimers()
    queue.length = 0
    inFlightKeys.clear()
  }

  function canRun() {
    return Boolean(!closed && runtime && bridge && !isReadOnly() && isEnabled())
  }

  function targetSessionId() {
    if (!canRun()) return null
    const active = getActiveSessionId()
    if (typeof active !== 'string' || !active.trim() || active !== runtime.sessionId) return null
    return active
  }

  function scheduleFlush(delay = coalesceMs) {
    if (!canRun() || !queue.length || flushing) return
    if (delay <= 0) {
      if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null }
      void flush()
      return
    }
    if (coalesceTimer) return
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null
      void flush()
    }, delay)
    coalesceTimer.unref?.()
  }

  function scheduleBusyRetry() {
    if (!canRun() || !queue.length || retryTimer) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      void flush()
    }, retryDelayMs)
    retryTimer.unref?.()
  }

  function revoke() {
    activeAbort?.abort()
    activeAbort = null
    clearQueue()
    bridge?.abortAll?.()
  }

  function enqueue(rawFrame) {
    if (!canRun()) return false
    const event = validateReportEvent(rawFrame, limits)
    if (!event) return false
    const keys = reportDedupeKeys(event)
    if (isDuplicate(keys)) return false
    if (queue.some(item => item.event.reportRef === event.reportRef || item.keys.some(k => keys.includes(k)))) {
      return false
    }
    // Fail safe when no active session exists yet — never guess or create one.
    if (!targetSessionId()) return false
    while (queue.length >= limits.maxReportQueue) queue.shift()
    queue.push({ event, keys })
    scheduleFlush(coalesceMs)
    return true
  }

  function markReadReported(readTurns) {
    if (!Array.isArray(readTurns) || !readTurns.length) return
    const marked = []
    for (const turn of readTurns) {
      const keys = readTurnDedupeKeys(turn)
      if (!keys.length) continue
      marked.push(...keys)
      rememberSeen(keys)
    }
    if (!marked.length) return
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].keys.some(key => marked.includes(key))) queue.splice(i, 1)
    }
  }

  async function flush() {
    if (flushing || !canRun() || !queue.length) return
    const sessionId = targetSessionId()
    if (!sessionId) {
      // Never guess or create a session; drop queued items when active target is gone.
      clearQueue()
      return
    }
    if (runtime.isRunning?.()) return

    const { batch, rest } = coalesceReportItems(queue, limits.maxReportBatch)
    queue.length = 0
    queue.push(...rest)

    const batchKeys = batch.flatMap(item => item.keys)
    for (const key of batchKeys) inFlightKeys.add(key)
    const abort = new AbortController()
    activeAbort = abort
    flushing = true
    const keepForRetry = []
    try {
      const materials = []
      const readyItems = []
      for (const item of batch) {
        if (!canRun() || abort.signal.aborted) break
        if (item.keys.some(key => deliveredSeen.has(key))) continue
        const response = await bridge.read(item.event.reportRef, { signal: abort.signal })
        if (!canRun() || abort.signal.aborted) break
        if (!response?.ok) {
          if (['REPORT_DISABLED', 'STALE_REPORT', 'INVALID_REF', 'INVALID_EVENT'].includes(response?.error?.code)) {
            continue
          }
          // Transient disconnect/timeout: drop on close/revoke, avoid infinite loops.
          warn('[desktop/work-report] 读取失败', response?.error?.code)
          continue
        }
        const data = response.data
        if (!isPlainObject(data) || data.deliver !== true) continue
        if (item.keys.some(key => deliveredSeen.has(key))) continue
        materials.push(data)
        readyItems.push(item)
      }
      if (!readyItems.length || !canRun() || abort.signal.aborted) return

      const currentSession = targetSessionId()
      if (!currentSession) return
      const readyKeys = readyItems.flatMap(item => item.keys)
      const quiet = Boolean(isQuiet?.(currentSession))
      const delivered = await runtime.deliverReport(currentSession, {
        systemPrompt: formatReportSystemPrompt(buildBasePrompt()),
        promptText: formatReportUserPrompt(materials),
        fallbackText: formatFallbackReport(materials),
        reportKeys: readyKeys,
        quiet,
        signal: abort.signal,
        canCommit: () => canRun() && !abort.signal.aborted && targetSessionId() === currentSession,
      })

      if (delivered?.ok) {
        // Mark delivered ONLY after the assistant reply is actually visible.
        if (delivered.messageId) rememberSeen(readyKeys)
      } else if (delivered?.error === 'agent-busy') {
        keepForRetry.push(...readyItems)
      } else if (delivered?.error === 'already-visible') {
        rememberSeen(readyKeys)
      }
    } catch (error) {
      if (!abort.signal.aborted) warn('[desktop/work-report] 汇报异常', error?.message || error)
    } finally {
      for (const key of batchKeys) inFlightKeys.delete(key)
      if (activeAbort === abort) activeAbort = null
      flushing = false
      if (keepForRetry.length && canRun()) {
        const merged = [...keepForRetry, ...queue].slice(0, limits.maxReportQueue)
        queue.length = 0
        queue.push(...merged)
        scheduleBusyRetry()
      } else if (queue.length && canRun()) {
        scheduleFlush(0)
      }
    }
  }

  const offTurnEnd = runtime?.on?.('turn/end', () => {
    if (!canRun() || !queue.length) return
    scheduleFlush(0)
  })
  const offReset = runtime?.on?.('reset', () => {
    revoke()
    deliveredSeen.clear()
  })

  return {
    enqueue,
    markReadReported,
    revoke,
    flush,
    pendingCount: () => queue.length,
    close() {
      if (closed) return
      closed = true
      revoke()
      try { offTurnEnd?.() } catch { /* already gone */ }
      try { offReset?.() } catch { /* already gone */ }
    },
  }
}
