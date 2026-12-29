/**
 * 日程装甲：setTimeout → 扫描 → ensure/deliver/mark。
 */

import { readFileSync } from 'node:fs'

import { SCHEDULE_LIMITS } from '../../../../core/modules/schedule/schema.js'
import { sameTarget } from '../../../../core/modules/schedule/runs.js'

/**
 * @param {{
 *   service: ReturnType<import('../../../../core/modules/schedule/service.js').createScheduleService>,
 *   dispatch?: (attempt: { item: object, fireId: string, scheduledAt: string, trigger: 'scheduled'|'catchup_latest' }) => Promise<{ ok: boolean, error?: string }>,
 *   deliver?: (sessionId: string, text: string, options?: { source?: object }) => Promise<{ ok: boolean, error?: string }>,
 *   getActiveSessionId?: () => string | null,
 *   getTarget?: Function,
 *   logger?: { warn?: Function, info?: Function },
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   now?: () => number,
 * }} options
 */
export function createScheduleHost({
  service,
  dispatch,
  inspectWork,
  deliver,
  getActiveSessionId,
  getTarget,
  logger,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  now = Date.now,
} = {}) {
  let scanGeneration = 0
  let timer = null
  let closed = false
  let arming = false
  let pendingScan = false
  let activeScan = null
  const finishing = new Set()

  function warn(...args) {
    try {
      logger?.warn?.('[chonkyfish/schedule]', ...args)
    } catch {
      /* ignore */
    }
  }

  function bumpGeneration() {
    scanGeneration += 1
    return scanGeneration
  }

  function clearTimer() {
    if (timer != null) {
      clearTimeoutFn(timer)
      timer = null
    }
  }

  function arm(targetMs) {
    clearTimer()
    if (closed) return
    const currentMs = now()
    let delay = typeof targetMs === 'number' ? targetMs - currentMs : 0
    if (!Number.isFinite(delay)) delay = SCHEDULE_LIMITS.scanContinueMs
    if (delay < 0) delay = 0
    if (delay > SCHEDULE_LIMITS.maxTimerMs) delay = SCHEDULE_LIMITS.maxTimerMs
    // macOS 等系统休眠期间单调定时器停走；按 30s 切片唤醒核对真实墙钟，确保醒后及时触发。
    const slice = Math.min(delay, SCHEDULE_LIMITS.timerSliceMs)
    timer = setTimeoutFn(() => {
      timer = null
      if (closed) return
      if (typeof targetMs === 'number' && Number.isFinite(targetMs) && now() < targetMs) {
        arm(targetMs)
        return
      }
      return scan()
    }, slice)
  }

  async function rearmFromDoc() {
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

  let refreshing
  function refreshWork() {
    if (closed || !inspectWork) return
    if (refreshing) return refreshing
    refreshing = service.load().then(inspectWork).then(async changes => {
      if (closed || !changes) return
      await service.runs.reconcile(changes)
      if (changes.finished?.length && !closed) void scan()
    }).catch(() => warn('work check unavailable')).finally(() => { refreshing = null })
    return refreshing
  }

  async function runScanBody() {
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

  function scan() {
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

  function deliverNotice({ item }) {
    const sessionId = getActiveSessionId?.()
    if (!sessionId) return { ok: false, error: 'missing-session-id' }
    return deliver(sessionId, item.prompt, { source: service.scheduleSource(item) })
  }

  // done 对应这一条输入的实际轮次。只等投递回执，不让模型阻塞其它日程或宿主关闭。
  function observe(id, completion) {
    const settle = (status, reason) => {
      if (closed) return
      const write = service.runs.complete(id, status, reason)
        .then(() => { if (!closed) void scan() })
        .catch(error => warn('completion write failed', error))
        .finally(() => finishing.delete(write))
      finishing.add(write)
    }
    completion.then(result => {
      if (result?.ok === true) settle('success', null)
      else if (result?.ok === false) {
        const reason = ['turn_cancelled', 'model_not_configured'].includes(result.failure) ? result.failure : 'turn_failed'
        settle('failed', reason)
      } else settle('unknown', 'missing_result')
    }, () => settle('unknown', 'lost_result'))
  }

  async function dispatchWork({ run, item }, target) {
    const id = run.id
    let result
    try {
      result = await dispatch({ item, fireId: id, target, trigger: run.trigger, scheduledAt: run.scheduledAt })
    } catch (error) {
      if (error?.code === 'DISABLED') return service.runs.receipt(id, 'skipped', 'disabled')
      await service.runs.receipt(id, 'unknown', 'lost_receipt')
      if (!closed) void refreshWork()
      return
    }
    if (result?.status === 'accepted' && result.inputId === id && result.projectId === target.projectId &&
        result.threadId && (!target.threadId || result.threadId === target.threadId) && result.turnId) {
      await service.runs.receipt(id, 'running', null, {
        delivery: 'accepted', threadId: result.threadId, turnId: result.turnId, startedAt: result.startedAt,
      })
    } else if (['queued', 'skipped', 'failed'].includes(result?.status)) {
      await service.runs.receipt(id, result.status, result.reason, { version: item.version })
    } else {
      await service.runs.receipt(id, 'unknown', 'invalid_receipt')
    }
    if (!closed && !arming) await rearmFromDoc()
  }

  async function dispatchQueued(id) {
    const job = await service.runs.claim(id, getTarget)
    if (!job) return
    const { run, item } = job
    if (closed) return service.runs.receipt(id, 'queued', 'waiting')
    const target = getTarget(item, run)
    if (!sameTarget(run, target)) return service.runs.receipt(id, 'skipped', 'target_changed')
    if (target.busy) return service.runs.receipt(id, 'queued', 'session_busy')
    if (item.actor === 'work') {
      // 跨进程等待受理时不阻塞月月和其他任务。终态由同一扫描器批量核对。
      const write = dispatchWork(job, target).catch(() => warn('work receipt write failed')).finally(() => finishing.delete(write))
      finishing.add(write)
      return
    }
    let result
    try {
      result = await dispatch({ item, fireId: id, scheduledAt: run.scheduledAt, trigger: run.trigger, target })
    } catch {
      return service.runs.receipt(id, 'unknown', 'lost_receipt')
    }
    const completion = Promise.resolve(result?.done)
    completion.catch(() => {}) // 在回执写盘期间也接住终态拒绝。
    if (result?.ok === false && !result.messageId && !result.delivery && !result.done) {
      if (result.error === 'agent-busy') return service.runs.receipt(id, 'queued', 'session_busy')
      if (result.error === 'no-agent') return service.runs.receipt(id, 'skipped', 'target_changed')
    }
    if (result?.ok !== true || !sameTarget(run, result) || typeof result.messageId !== 'string' || !result.messageId.trim() ||
        ![undefined, 'accepted', 'delivered'].includes(result.delivery)) {
      return service.runs.receipt(id, 'unknown', 'invalid_receipt')
    }
    const delivery = result.delivery === 'accepted' ? 'accepted' : 'delivered'
    await service.runs.receipt(id, 'running', null, { delivery, messageId: result.messageId })
    observe(id, completion)
  }

  /**
   * @returns {'delivered' | 'skipped' | 'aborted' | 'noop'}
   */
  async function runOneAttempt(previous, gen) {
    const { id: scheduleId, version } = previous
    const ensured = await service.ensureFireId(scheduleId, version)
    if (!ensured || !ensured.enabled || !ensured.activeFireId) return 'noop'
    const fireId = ensured.activeFireId

    if (gen !== scanGeneration) {
      await service.releaseUnsent(previous, fireId)
      return 'aborted'
    }

    let result
    try {
      result = await (dispatch ?? deliverNotice)({
        item: ensured, fireId, scheduledAt: ensured.nextFireAt,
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

    const error = String((result && result.error) || '')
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

  async function start() {
    if (closed) return
    await scan()
  }

  function notifyMutation() {
    void rearmFromDoc()
  }

  function close() {
    closed = true
    bumpGeneration()
    clearTimer()
    pendingScan = false
    return Promise.allSettled([activeScan, refreshing, ...finishing])
  }

  return {
    start,
    scan,
    rearm: rearmFromDoc,
    refreshWork,
    notifyMutation,
    close,
    /** @internal tests */
    _generation: () => scanGeneration,
  }
}

export function readActiveSessionId(proactivePath) {
  try {
    const parsed = JSON.parse(readFileSync(proactivePath, 'utf8'))
    return typeof parsed.activeSessionId === 'string' && parsed.activeSessionId.trim()
      ? parsed.activeSessionId.trim()
      : null
  } catch {
    return null
  }
}
