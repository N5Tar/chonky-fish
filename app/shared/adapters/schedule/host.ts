/**
 * 日程装甲：setTimeout → 扫描 → ensure/deliver/mark。
 */

import { readFileSync } from 'node:fs'

import { SCHEDULE_LIMITS } from '../../../../core/modules/schedule/schema.ts'
import { sameTarget } from '../../../../core/modules/schedule/runs.ts'
import type {
  DispatchTarget,
  ReconcileInput,
  RunDelivery,
  RunTargetGetter,
  RunTrigger,
  ScheduleDoc,
  ScheduleItem,
  ScheduleNoticeSource,
  ScheduleService,
  WorkTarget,
} from '../../../../core/modules/schedule/types.ts'

export interface ScheduleLogger {
  warn?: (...args: unknown[]) => void
  info?: (...args: unknown[]) => void
}

export interface DispatchAttempt {
  item: ScheduleItem
  fireId: string
  scheduledAt: string | null
  trigger: RunTrigger
  target?: DispatchTarget
}

export interface NoticeDeliverResult {
  ok?: boolean
  error?: string
  messageId?: string
  delivery?: RunDelivery
  sessionId?: string | null
  epoch?: string | null
  done?: Promise<unknown>
}

export interface WorkDispatchResult {
  status?: 'accepted' | 'queued' | 'skipped' | 'failed'
  inputId?: string
  projectId?: string
  threadId?: string
  turnId?: string
  startedAt?: string
  reason?: string
}

export type DispatchResult = (NoticeDeliverResult & WorkDispatchResult) | null | undefined

export type ScheduleDispatchFn = (attempt: DispatchAttempt) => DispatchResult | Promise<DispatchResult>
export type ScheduleDeliverFn = (
  sessionId: string,
  text: string,
  options?: { source?: ScheduleNoticeSource },
) => NoticeDeliverResult | Promise<NoticeDeliverResult>

export type ScheduleInspectWorkFn = (doc: ScheduleDoc) => Promise<ReconcileInput | null | undefined>

export interface ScheduleHostOptions<TimerHandle = ReturnType<typeof setTimeout>> {
  service: ScheduleService
  dispatch?: ScheduleDispatchFn | null
  inspectWork?: ScheduleInspectWorkFn | null
  deliver?: ScheduleDeliverFn | null
  getActiveSessionId?: (() => string | null) | null
  getTarget?: RunTargetGetter
  logger?: ScheduleLogger
  setTimeoutFn?: (callback: () => void, ms?: number) => TimerHandle
  clearTimeoutFn?: (handle: TimerHandle) => void
  now?: () => number
}

export interface ScheduleHost {
  start(): Promise<void>
  scan(): Promise<void>
  rearm(): Promise<void>
  refreshWork(): Promise<void> | undefined
  notifyMutation(): void
  close(): Promise<PromiseSettledResult<void | undefined>[]>
  /** @internal tests */
  _generation(): number
}

function isTurnCompletion(value: unknown): value is { ok?: boolean; failure?: string } {
  return value !== null && typeof value === 'object'
}

function errorCodeOf(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export function createScheduleHost<TimerHandle = ReturnType<typeof setTimeout>>({
  service,
  dispatch,
  inspectWork,
  deliver,
  getActiveSessionId,
  getTarget,
  logger,
  setTimeoutFn,
  clearTimeoutFn,
  now = Date.now,
}: ScheduleHostOptions<TimerHandle>): ScheduleHost {
  let scanGeneration = 0
  let cancelTimer: (() => void) | null = null
  let closed = false
  let arming = false
  let pendingScan = false
  let activeScan: Promise<void> | null = null
  let refreshing: Promise<void> | undefined
  const finishing = new Set<Promise<void>>()

  function warn(...args: unknown[]): void {
    try {
      logger?.warn?.('[chonkyfish/schedule]', ...args)
    } catch {
      /* ignore */
    }
  }

  function bumpGeneration(): number {
    scanGeneration += 1
    return scanGeneration
  }

  function clearTimer(): void {
    if (cancelTimer) {
      const cancel = cancelTimer
      cancelTimer = null
      cancel()
    }
  }

  function scheduleTimer(callback: () => void, ms: number): () => void {
    if (setTimeoutFn) {
      const handle = setTimeoutFn(callback, ms)
      return () => clearTimeoutFn?.(handle)
    }
    const handle = setTimeout(callback, ms)
    return () => clearTimeout(handle)
  }

  function arm(targetMs: number): void {
    clearTimer()
    if (closed) return
    const currentMs = now()
    let delay = typeof targetMs === 'number' ? targetMs - currentMs : 0
    if (!Number.isFinite(delay)) delay = SCHEDULE_LIMITS.scanContinueMs
    if (delay < 0) delay = 0
    if (delay > SCHEDULE_LIMITS.maxTimerMs) delay = SCHEDULE_LIMITS.maxTimerMs
    // macOS 等系统休眠期间单调定时器停走；按 30s 切片唤醒核对真实墙钟，确保醒后及时触发。
    const slice = Math.min(delay, SCHEDULE_LIMITS.timerSliceMs)
    cancelTimer = scheduleTimer(() => {
      cancelTimer = null
      if (closed) return
      if (typeof targetMs === 'number' && Number.isFinite(targetMs) && now() < targetMs) {
        arm(targetMs)
        return
      }
      return scan()
    }, slice)
  }

  async function rearmFromDoc(): Promise<void> {
    if (closed) return
    bumpGeneration()
    try {
      const doc = await service.load()
      const wake = service.nextWakeAt(doc, now())
      if (wake == null) {
        clearTimer()
        return
      }
      arm(wake)
    } catch (error) {
      warn('rearm failed', error)
    }
  }

  function refreshWork(): Promise<void> | undefined {
    const runs = service.runs
    if (closed || !inspectWork || !runs) return
    if (refreshing) return refreshing
    refreshing = service.load().then(inspectWork).then(async changes => {
      if (closed || !changes) return
      await runs.reconcile(changes)
      if (changes.finished?.length && !closed) void scan()
    }).catch(() => warn('work check unavailable')).finally(() => { refreshing = undefined })
    return refreshing
  }

  async function runScanBody(): Promise<void> {
    const gen = bumpGeneration()
    try {
      const { due } = await service.prepareScan()
      if (closed) return
      let delivered = 0
      let hitCap = false

      for (const itemRef of due) {
        if (closed || gen !== scanGeneration) break
        if (delivered >= SCHEDULE_LIMITS.maxScanDeliveries) {
          hitCap = true
          break
        }

        if (service.runs) {
          if (await service.ensureFireId(itemRef.id, itemRef.version, getTarget)) delivered++
          continue
        }
        const attempt = await runOneAttempt(itemRef, gen)
        if (attempt === 'delivered') delivered += 1
        if (attempt === 'aborted') break
      }

      if (service.runs && !closed) {
        void refreshWork()
        const { runs = [] } = await service.load()
        for (const run of runs) {
          if (closed || gen !== scanGeneration) break
          if (run.status === 'queued') await dispatchQueued(run.id)
        }
      }
      if (closed) return
      if (gen !== scanGeneration) return // CRUD/rearm 已接管装甲（或其 pendingScan 会补扫）
      if (hitCap) arm(now() + SCHEDULE_LIMITS.scanContinueMs)
      else {
        const latest = await service.load()
        if (closed) return
        const wake = service.nextWakeAt(latest, now())
        if (wake == null) clearTimer()
        else arm(wake)
      }
    } catch (error) {
      if (!closed) {
        warn('scan failed', error)
        if (gen === scanGeneration) arm(now() + SCHEDULE_LIMITS.scanContinueMs)
      }
    } finally {
      arming = false
      if (pendingScan && !closed) {
        pendingScan = false
        void scan()
      }
    }
  }

  function scan(): Promise<void> {
    if (closed) return Promise.resolve()
    if (arming) {
      // 扫描中又被定时器/rearm 叫醒：记一笔，本轮结束后补扫，避免停摆
      pendingScan = true
      return activeScan || Promise.resolve()
    }
    arming = true
    pendingScan = false
    const run = runScanBody().finally(() => {
      if (activeScan === run) activeScan = null
    })
    activeScan = run
    return run
  }

  function deliverNotice({ item }: DispatchAttempt): NoticeDeliverResult | Promise<NoticeDeliverResult> {
    const sessionId = getActiveSessionId?.()
    if (!sessionId || !deliver) return { ok: false, error: 'missing-session-id' }
    return deliver(sessionId, item.prompt, { source: service.scheduleSource(item) })
  }

  // done 对应这一条输入的实际轮次。只等投递回执，不让模型阻塞其它日程或宿主关闭。
  function observe(id: string, completion: Promise<unknown>): void {
    const runs = service.runs
    if (!runs) return
    const settle = (status: 'success' | 'failed' | 'unknown', reason: string | null): void => {
      if (closed) return
      const write = runs.complete(id, status, reason)
        .then(() => { if (!closed) void scan() })
        .catch(error => warn('completion write failed', error))
        .finally(() => { finishing.delete(write) })
      finishing.add(write)
    }
    completion.then(result => {
      if (isTurnCompletion(result) && result.ok === true) settle('success', null)
      else if (isTurnCompletion(result) && result.ok === false) {
        const reason = result.failure === 'turn_cancelled' || result.failure === 'model_not_configured'
          ? result.failure
          : 'turn_failed'
        settle('failed', reason)
      } else settle('unknown', 'missing_result')
    }, () => settle('unknown', 'lost_result'))
  }

  async function dispatchWork(
    job: { run: { id: string; trigger: RunTrigger; scheduledAt: string }; item: ScheduleItem },
    target: WorkTarget & { busy?: boolean },
  ): Promise<void> {
    const runs = service.runs
    if (!runs || !dispatch) return
    const { run, item } = job
    const id = run.id
    let result: DispatchResult
    try {
      result = await dispatch({ item, fireId: id, target, trigger: run.trigger, scheduledAt: run.scheduledAt })
    } catch (error) {
      if (errorCodeOf(error) === 'DISABLED') return runs.receipt(id, 'skipped', 'disabled')
      await runs.receipt(id, 'unknown', 'lost_receipt')
      if (!closed) void refreshWork()
      return
    }
    if (
      result?.status === 'accepted' &&
      result.inputId === id &&
      result.projectId === target.projectId &&
      result.threadId &&
      (!target.threadId || result.threadId === target.threadId) &&
      result.turnId
    ) {
      await runs.receipt(id, 'running', null, {
        delivery: 'accepted',
        threadId: result.threadId,
        turnId: result.turnId,
        startedAt: result.startedAt,
      })
    } else if (result?.status === 'queued' || result?.status === 'skipped' || result?.status === 'failed') {
      await runs.receipt(id, result.status, result.reason ?? null, { version: item.version })
    } else {
      await runs.receipt(id, 'unknown', 'invalid_receipt')
    }
    if (!closed && !arming) await rearmFromDoc()
  }

  async function dispatchQueued(id: string): Promise<void> {
    const runs = service.runs
    if (!runs || !getTarget) return
    const job = await runs.claim(id, getTarget)
    if (!job || !job.item) return
    const { run, item } = job
    if (closed) return runs.receipt(id, 'queued', 'waiting')
    const target = getTarget(item, run)
    if (!target || !sameTarget(run, target)) return runs.receipt(id, 'skipped', 'target_changed')
    if (target.busy) return runs.receipt(id, 'queued', 'session_busy')
    if (item.actor === 'work' && 'projectId' in target) {
      // 跨进程等待受理时不阻塞月月和其他任务。终态由同一扫描器批量核对。
      const write = dispatchWork({ run, item }, target)
        .catch(() => warn('work receipt write failed'))
        .finally(() => { finishing.delete(write) })
      finishing.add(write)
      return
    }
    if (!dispatch) return runs.receipt(id, 'unknown', 'invalid_receipt')
    let result: DispatchResult
    try {
      result = await dispatch({ item, fireId: id, scheduledAt: run.scheduledAt, trigger: run.trigger, target })
    } catch {
      return runs.receipt(id, 'unknown', 'lost_receipt')
    }
    const completion = Promise.resolve(result?.done)
    completion.catch(() => {}) // 在回执写盘期间也接住终态拒绝。
    if (result?.ok === false && !result.messageId && !result.delivery && !result.done) {
      if (result.error === 'agent-busy') return runs.receipt(id, 'queued', 'session_busy')
      if (result.error === 'no-agent') return runs.receipt(id, 'skipped', 'target_changed')
    }
    if (
      result?.ok !== true ||
      !sameTarget(run, result) ||
      typeof result.messageId !== 'string' ||
      !result.messageId.trim() ||
      (result.delivery !== undefined && result.delivery !== 'accepted' && result.delivery !== 'delivered')
    ) {
      return runs.receipt(id, 'unknown', 'invalid_receipt')
    }
    const delivery: RunDelivery = result.delivery === 'accepted' ? 'accepted' : 'delivered'
    await runs.receipt(id, 'running', null, { delivery, messageId: result.messageId })
    observe(id, completion)
  }

  async function runOneAttempt(previous: ScheduleItem, gen: number): Promise<'delivered' | 'skipped' | 'aborted' | 'noop'> {
    const { id: scheduleId, version } = previous
    const ensured = await service.ensureFireId(scheduleId, version)
    if (!ensured || !ensured.enabled || !ensured.activeFireId) return 'noop'
    const fireId = ensured.activeFireId

    if (gen !== scanGeneration) {
      await service.releaseUnsent(previous, fireId)
      return 'aborted'
    }

    let result: DispatchResult
    try {
      result = await (dispatch ?? deliverNotice)({
        item: ensured,
        fireId,
        scheduledAt: ensured.nextFireAt,
        trigger: ensured.catchUp ? 'catchup_latest' : 'scheduled',
      })
    } catch (error) {
      warn('dispatch threw', error)
    }

    // deliver 返回后必须条件 mark，不因 gen 变化跳过
    if (result?.ok === true) {
      await service.markDelivered(scheduleId, fireId)
      return 'delivered'
    }

    const error = String(result?.error || '')
    if (error === 'agent-busy') {
      await service.markTransientSkip(scheduleId, fireId, 'skipped_busy')
    } else if (
      error === 'missing-session-id' ||
      error === 'identity-mismatch' ||
      error.startsWith('resolve-') ||
      error === 'no-agent'
    ) {
      await service.markTransientSkip(scheduleId, fireId, 'skipped_no_session')
    } else {
      await service.markUnknown(scheduleId, fireId)
    }
    return 'skipped'
  }

  async function start(): Promise<void> {
    if (closed) return
    await scan()
  }

  function notifyMutation(): void {
    void rearmFromDoc()
  }

  function close(): Promise<PromiseSettledResult<void | undefined>[]> {
    closed = true
    bumpGeneration()
    clearTimer()
    pendingScan = false
    return Promise.allSettled([activeScan ?? undefined, refreshing, ...finishing])
  }

  return {
    start,
    scan,
    rearm: rearmFromDoc,
    refreshWork,
    notifyMutation,
    close,
    _generation: () => scanGeneration,
  }
}

export function readActiveSessionId(proactivePath: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(proactivePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !('activeSessionId' in parsed)) return null
    const id = parsed.activeSessionId
    return typeof id === 'string' && id.trim() ? id.trim() : null
  } catch {
    return null
  }
}
