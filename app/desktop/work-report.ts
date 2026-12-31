import { DESKTOP } from '../../core/contracts/spec.ts'
import {
  coalesceReportItems,
  formatFallbackReport,
  formatReportSystemPrompt,
  formatReportUserPrompt,
  readTurnDedupeKeys,
  reportDedupeKeys,
  validateReportEvent,
  type ReportItem,
  type ValidReportEvent,
} from './algorithms/work-report.ts'
import { createPendingBridge, type WorkHandoffResult } from './chat-work.ts'

export interface WorkReportFrame {
  readonly requestId: string
  readonly reportRef: string
}

export interface WorkReportBridgeOptions {
  readonly send?: (frame: WorkReportFrame) => boolean | void
  readonly isEnabled?: () => boolean
  readonly timeoutMs?: number
}

export interface WorkReportBridge {
  read(reportRef: string, options?: { readonly signal?: AbortSignal }): Promise<WorkHandoffResult>
  receive(message: unknown): boolean
  abortAll(): void
  close(): void
}

export interface ReportDeliveryInput {
  readonly systemPrompt: string
  readonly promptText: string
  readonly fallbackText: string
  readonly reportKeys: readonly string[]
  readonly quiet: boolean
  readonly signal: AbortSignal
  readonly canCommit: () => boolean
}

export interface ReportDeliveryResult {
  readonly ok: boolean
  readonly messageId?: string
  readonly error?: string
}

export interface WorkReportRuntimeLike {
  readonly sessionId: string
  isRunning?(): boolean
  deliverReport(sessionId: string, input: ReportDeliveryInput): Promise<ReportDeliveryResult>
  on?(event: string, listener: () => void): (() => void) | void
}

export interface WorkReportLogger {
  warn?(...args: unknown[]): void
}

export interface WorkReportCoordinatorOptions {
  readonly runtime?: WorkReportRuntimeLike | null
  readonly bridge?: WorkReportBridge | null
  readonly isEnabled?: () => boolean
  readonly getActiveSessionId?: () => string | null | undefined
  readonly isQuiet?: (sessionId: string) => boolean
  readonly buildBasePrompt?: () => string
  readonly coalesceMs?: number
  readonly retryDelayMs?: number
  readonly logger?: WorkReportLogger
}

export interface WorkReportCoordinator {
  enqueue(rawFrame: unknown): boolean
  markReadReported(readTurns: unknown): void
  revoke(): void
  flush(): Promise<void>
  pendingCount(): number
  close(): void
}

interface QueuedReport {
  readonly event: ValidReportEvent
  readonly keys: string[]
}

const limits = DESKTOP.work.companion
const PERMANENT_READ_ERRORS = new Set(['REPORT_DISABLED', 'STALE_REPORT', 'INVALID_REF', 'INVALID_EVENT'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/**
 * Host-only bridge for restricted report reads. Never exposed to model tools.
 * @param {{
 *   send?: (frame: unknown) => unknown
 *   isEnabled?: () => boolean
 *   timeoutMs?: number
 * }} [options]
 */
export function createWorkReportBridge({
  send,
  isEnabled = () => false,
  timeoutMs = limits.timeoutMs,
}: WorkReportBridgeOptions = {}): WorkReportBridge {
  const bridge = createPendingBridge<WorkReportFrame>({
    prefix: 'wr-',
    resultType: 'work.report.read.result',
    send,
    isEnabled,
    disabledCode: 'REPORT_DISABLED',
    disabledMessage: '工作结果主动汇报未启用。',
    closedMessage: '汇报桥接已关闭。',
    unavailableBridgeMessage: '当前环境未接通工作台桥接。',
    sendFalseMessage: '汇报桥接不可用。',
    sendThrowMessage: '汇报桥接发送失败。',
    timeoutMessage: '读取工作台汇报超时。',
    cancelMessage: '汇报读取已取消。',
    defaultErrorMessage: '无法读取汇报内容。',
    timeoutMs,
    maxFrameBytes: limits.maxReportEventBytes,
    frameTooLargeMessage: '汇报读取请求过大。',
  })
  return {
    read(reportRef, { signal } = {}) {
      return bridge.dispatch('report_read', { reportRef }, { signal })
    },
    receive: bridge.receive,
    abortAll() {
      bridge.abortAll('汇报权限已撤回或已取消。')
    },
    close: bridge.close,
  }
}

/**
 * Bounded in-memory coordinator that consumes committed work report signals,
 * fetches minimal redacted facts just-in-time, coalesces rapid completions,
 * deduplicates across proactive and active queries, and delivers a tool-free
 * persona summary into the active companion chat without polling or backfill.
 * @param {{
 *   runtime?: unknown
 *   bridge?: unknown
 *   isEnabled?: () => boolean
 *   getActiveSessionId?: () => string | null
 *   isQuiet?: (sessionId: string, now?: number) => boolean
 *   buildBasePrompt?: () => string
 *   coalesceMs?: number
 *   retryDelayMs?: number
 *   logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
 * }} [options]
 */
export function createWorkReportCoordinator({
  runtime,
  bridge,
  isEnabled = () => false,
  getActiveSessionId = () => null,
  isQuiet = () => false,
  buildBasePrompt = () => '',
  coalesceMs = limits.reportCoalesceMs,
  retryDelayMs = limits.reportRetryDelayMs,
  logger,
}: WorkReportCoordinatorOptions = {}): WorkReportCoordinator {
  const queue: QueuedReport[] = []
  const queuedRefs = new Set<string>()
  const queuedKeys = new Set<string>()
  const deliveredSeen = new Set<string>()
  const inFlightKeys = new Set<string>()
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let flushing = false
  let closed = false
  let activeAbort: AbortController | null = null

  function warn(...args: unknown[]): void {
    try { logger?.warn?.(...args) } catch { /* best effort */ }
  }

  function addToQueueIndex(item: QueuedReport): void {
    queuedRefs.add(item.event.reportRef)
    for (let i = 0; i < item.keys.length; i += 1) queuedKeys.add(item.keys[i]!)
  }

  function deleteFromQueueIndex(item: QueuedReport): void {
    queuedRefs.delete(item.event.reportRef)
    for (let i = 0; i < item.keys.length; i += 1) queuedKeys.delete(item.keys[i]!)
  }

  function rebuildQueueIndex(): void {
    queuedRefs.clear()
    queuedKeys.clear()
    for (let i = 0; i < queue.length; i += 1) addToQueueIndex(queue[i]!)
  }

  function rememberSeen(keys: readonly string[]): void {
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!
      deliveredSeen.delete(key)
      deliveredSeen.add(key)
    }
    while (deliveredSeen.size > limits.maxReportSeen) {
      const oldest = deliveredSeen.values().next().value
      if (oldest === undefined) break
      deliveredSeen.delete(oldest)
    }
  }

  function isDuplicate(keys: readonly string[]): boolean {
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!
      if (deliveredSeen.has(key) || inFlightKeys.has(key)) return true
    }
    return false
  }

  function clearTimers(): void {
    if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  }

  function clearQueue(): void {
    clearTimers()
    queue.length = 0
    queuedRefs.clear()
    queuedKeys.clear()
    inFlightKeys.clear()
  }

  function canRun(): boolean {
    return Boolean(!closed && runtime && bridge && isEnabled())
  }

  function targetSessionId(): string | null {
    if (!canRun()) return null
    const active = getActiveSessionId()
    if (typeof active !== 'string' || !active.trim() || active !== runtime!.sessionId) return null
    return active
  }

  function scheduleFlush(delay = coalesceMs): void {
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

  function scheduleBusyRetry(): void {
    if (!canRun() || !queue.length || retryTimer) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      void flush()
    }, retryDelayMs)
    retryTimer.unref?.()
  }

  function revoke(): void {
    activeAbort?.abort()
    activeAbort = null
    clearQueue()
    bridge?.abortAll()
  }

  function enqueue(rawFrame: unknown): boolean {
    if (!canRun()) return false
    const event = validateReportEvent(rawFrame, limits)
    if (!event) return false
    const keys = reportDedupeKeys(event)
    if (isDuplicate(keys) || queuedRefs.has(event.reportRef)) return false
    for (let i = 0; i < keys.length; i += 1) {
      if (queuedKeys.has(keys[i]!)) return false
    }
    // Fail safe when no active session exists yet — never guess or create one.
    if (!targetSessionId()) return false
    while (queue.length >= limits.maxReportQueue) {
      const dropped = queue.shift()
      if (dropped) deleteFromQueueIndex(dropped)
    }
    const entry: QueuedReport = { event, keys }
    queue.push(entry)
    addToQueueIndex(entry)
    scheduleFlush(coalesceMs)
    return true
  }

  function markReadReported(readTurns: unknown): void {
    if (!Array.isArray(readTurns) || !readTurns.length) return
    const marked = new Set<string>()
    for (let i = 0; i < readTurns.length; i += 1) {
      const keys = readTurnDedupeKeys(readTurns[i])
      if (!keys.length) continue
      for (let j = 0; j < keys.length; j += 1) marked.add(keys[j]!)
      rememberSeen(keys)
    }
    if (!marked.size) return
    let removed = false
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]!.keys.some(key => marked.has(key))) {
        queue.splice(i, 1)
        removed = true
      }
    }
    if (removed) rebuildQueueIndex()
  }

  async function flush(): Promise<void> {
    if (flushing || !canRun() || !queue.length) return
    const sessionId = targetSessionId()
    if (!sessionId) {
      // Never guess or create a session; drop queued items when active target is gone.
      clearQueue()
      return
    }
    if (runtime!.isRunning?.()) return

    const { batch, rest } = coalesceReportItems(queue, limits.maxReportBatch)
    queue.length = 0
    queue.push(...rest)
    rebuildQueueIndex()

    const batchKeys = batch.flatMap(item => item.keys)
    for (let i = 0; i < batchKeys.length; i += 1) inFlightKeys.add(batchKeys[i]!)
    const abort = new AbortController()
    activeAbort = abort
    flushing = true
    const keepForRetry: QueuedReport[] = []
    try {
      const materials: ReportItem[] = []
      const readyItems: QueuedReport[] = []
      for (let i = 0; i < batch.length; i += 1) {
        const item = batch[i]!
        if (!canRun() || abort.signal.aborted) break
        if (item.keys.some(key => deliveredSeen.has(key))) continue
        const response = await bridge!.read(item.event.reportRef, { signal: abort.signal })
        if (!canRun() || abort.signal.aborted) break
        if (!response.ok) {
          if (PERMANENT_READ_ERRORS.has(response.error.code)) continue
          // Transient disconnect/timeout: drop on close/revoke, avoid infinite loops.
          warn('[desktop/work-report] 读取失败', response.error.code)
          continue
        }
        const data = response.data
        if (!isPlainObject(data) || data.deliver !== true) continue
        if (item.keys.some(key => deliveredSeen.has(key))) continue
        materials.push(data as ReportItem)
        readyItems.push(item)
      }
      if (!readyItems.length || !canRun() || abort.signal.aborted) return

      const currentSession = targetSessionId()
      if (!currentSession) return
      const readyKeys = readyItems.flatMap(item => item.keys)
      const quiet = Boolean(isQuiet(currentSession))
      const delivered = await runtime!.deliverReport(currentSession, {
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
      if (!abort.signal.aborted) {
        warn('[desktop/work-report] 汇报异常', error instanceof Error ? error.message : error)
      }
    } finally {
      for (let i = 0; i < batchKeys.length; i += 1) inFlightKeys.delete(batchKeys[i]!)
      if (activeAbort === abort) activeAbort = null
      flushing = false
      if (keepForRetry.length && canRun()) {
        const merged = [...keepForRetry, ...queue].slice(0, limits.maxReportQueue)
        queue.length = 0
        queue.push(...merged)
        rebuildQueueIndex()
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
