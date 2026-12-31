import type { CalendarPort, DueSlotResult, RecurrenceItem, ScheduleItem } from '../types.ts'

// 按目标时区的日历找相邻时刻。向前找严格晚于锚点的下一次，向后找不晚于锚点的最近一次。
// 最多检查两周，覆盖某个星期的墙钟时间因夏令时跳过的情形，不随离线天数增长。
export function recurringInstant(
  item: RecurrenceItem,
  anchorMs: number,
  direction: 1 | -1,
  { zonedParts, zonedTimeToUtc }: Pick<CalendarPort, 'zonedParts' | 'zonedTimeToUtc'>,
): number | null {
  const local = zonedParts(anchorMs, item.timezone)
  if (!local) return null
  const colon = item.at.indexOf(':')
  const hour = Number(item.at.slice(0, colon))
  const minute = Number(item.at.slice(colon + 1))
  for (let offset = 0; offset <= 14; offset++) {
    const day = new Date(Date.UTC(local.year, local.month - 1, local.day + offset * direction))
    if (item.recurrence === 'weekly' && !item.daysOfWeek?.includes(day.getUTCDay())) continue
    const ms = zonedTimeToUtc(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      hour,
      minute,
      item.timezone,
    )
    if (Number.isFinite(ms) && (direction > 0 ? ms > anchorMs : ms <= anchorMs)) return ms
  }
  return null
}

// 仅用于到期且尚未尝试的计划。已经在退避的触发沿用原时刻和身份。
export function selectDueSlot(
  item: RecurrenceItem & { nextFireAt: string },
  nowMs: number,
  { graceMs, ...calendar }: CalendarPort,
): DueSlotResult {
  const due = Date.parse(item.nextFireAt)
  if (nowMs - due <= graceMs) return { scheduledAt: item.nextFireAt, missed: false }
  const latest = item.recurrence === 'once' ? due : recurringInstant(item, nowMs, -1, calendar)
  // 旧 nextFireAt 是下界，不能退回到更早的计划时间。
  const selected = latest != null && latest > due ? latest : due
  return { scheduledAt: new Date(selected).toISOString(), missed: nowMs - selected > graceMs }
}

// 恢复时只检查本次重试是否过期，不能用下一次退避的截止时间提前丢掉本次。
export function retryExpired(
  item: Pick<ScheduleItem, 'backoffOriginAt' | 'nextFireAt'>,
  nowMs: number,
  slotEndMs: number,
  maxBackoffMs: number,
): boolean {
  const originRef = item.backoffOriginAt || item.nextFireAt
  const origin = originRef ? Date.parse(originRef) : NaN
  return nowMs >= slotEndMs || nowMs - origin >= maxBackoffMs
}

// 同一唤醒点兼顾待执行队列和原排期。退避中不能按过期 nextFireAt 反复立即唤醒。
export function nextScanTime(
  items: readonly Pick<ScheduleItem, 'enabled' | 'backoffUntil' | 'nextFireAt'>[],
  nowMs: number,
  waiting: boolean,
  retryMs: number,
): number | null {
  let best: number | null = waiting ? nowMs + retryMs : null
  for (const item of items) {
    if (!item.enabled) continue
    const backoffMs = item.backoffUntil ? Date.parse(item.backoffUntil) : NaN
    const wake = backoffMs > nowMs
      ? backoffMs
      : item.nextFireAt
        ? Math.max(nowMs, Date.parse(item.nextFireAt))
        : NaN
    if (Number.isFinite(wake) && (best == null || wake < best)) best = wake
  }
  return best
}
