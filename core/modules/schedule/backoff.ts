/**
 * 短退避与跨槽丢弃（纯函数）。
 */

import { SCHEDULE_LIMITS, clearFireFields } from './schema.ts'
import { computeNextFireAt } from './next-fire.ts'
import type { FireOutcome, ScheduleItem } from './types.ts'

export interface TransientSkipResult<T extends ScheduleItem = ScheduleItem> {
  item: T
  dropped: boolean
  fireExtra?: { outcome: 'dropped_crossed_slot' }
  skipOutcome: FireOutcome
}

export function applyTransientSkip<T extends ScheduleItem>(
  item: T,
  nowMs: number,
  outcome: FireOutcome,
): TransientSkipResult<T> {
  const steps = SCHEDULE_LIMITS.backoffStepsMs
  const nowIso = new Date(nowMs).toISOString()
  const backoffOriginAt = item.backoffOriginAt || nowIso
  let next: T = { ...item, backoffOriginAt }
  const originMs = Date.parse(backoffOriginAt)
  const accum = nowMs - originMs
  const stepIndex = Math.min(Math.max(0, next.backoffStep | 0), steps.length - 1)
  const nextBackoffMs = nowMs + steps[stepIndex]
  const slotEndMs = logicalSlotEndMs(next, nowMs)

  const overAccum = accum >= SCHEDULE_LIMITS.maxBackoffAccumMs
  const crossSlot = Number.isFinite(slotEndMs) && nextBackoffMs >= slotEndMs

  if (overAccum || crossSlot) {
    return {
      item: dropCurrentSlot(next, nowMs),
      dropped: true,
      fireExtra: { outcome: 'dropped_crossed_slot' },
      skipOutcome: outcome,
    }
  }

  next = {
    ...next,
    backoffUntil: new Date(nextBackoffMs).toISOString(),
    backoffStep: (next.backoffStep | 0) + 1,
  }
  return { item: next, dropped: false, skipOutcome: outcome }
}

/** 当前槽应到点 T 的下一逻辑槽终点（毫秒）；once 为 origin+30m。 */
export function logicalSlotEndMs(item: ScheduleItem, nowMs: number): number {
  if (item.recurrence === 'once') {
    const origin = item.backoffOriginAt ? Date.parse(item.backoffOriginAt) : nowMs
    return origin + SCHEDULE_LIMITS.maxBackoffAccumMs
  }
  const t = item.nextFireAt ? Date.parse(item.nextFireAt) : nowMs
  if (!Number.isFinite(t)) return NaN
  const next = computeNextFireAt(item, t)
  return next ? Date.parse(next) : NaN
}

export function dropCurrentSlot<T extends ScheduleItem>(item: T, nowMs: number): T {
  const next = clearFireFields(item)
  if (item.recurrence === 'once') {
    return { ...next, enabled: false, nextFireAt: null }
  }
  const anchor = item.nextFireAt ? Date.parse(item.nextFireAt) : nowMs
  const nextFire = computeNextFireAt(item, Number.isFinite(anchor) ? anchor : nowMs)
  return { ...next, nextFireAt: nextFire }
}
