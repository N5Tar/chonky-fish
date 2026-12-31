/**
 * 日程下次触发时刻（纯函数）。时区用 Intl.DateTimeFormat，禁止 getTimezoneOffset。
 */

import { recurringInstant, selectDueSlot } from './algorithms/recurrence.ts'
import { isValidClock, isValidIsoInstant, SCHEDULE_LIMITS } from './schema.ts'
import type { CalendarPort, DueSlotResult, RecurrenceItem, ZonedParts } from './types.ts'

const WEEKDAY: Readonly<Record<string, number>> = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
})

const MAX_CACHED_FORMATTERS = 256
const partCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return null
  const cached = partCache.get(timeZone)
  if (cached) return cached
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    if (partCache.size < MAX_CACHED_FORMATTERS) partCache.set(timeZone, fmt)
    return fmt
  } catch {
    return null
  }
}

function zonedPartsWithFormatter(ms: number, fmt: Intl.DateTimeFormat): ZonedParts | null {
  if (!Number.isFinite(ms)) return null
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return null
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  let second = 0
  let weekday: number | undefined
  for (const part of fmt.formatToParts(date)) {
    switch (part.type) {
      case 'year':
        year = Number(part.value)
        break
      case 'month':
        month = Number(part.value)
        break
      case 'day':
        day = Number(part.value)
        break
      case 'hour':
        hour = part.value === '24' ? 0 : Number(part.value)
        break
      case 'minute':
        minute = Number(part.value)
        break
      case 'second':
        second = Number(part.value)
        break
      case 'weekday':
        weekday = WEEKDAY[part.value]
        break
      default:
        break
    }
  }
  if (weekday === undefined || !Number.isInteger(weekday)) return null
  return { year, month, day, hour, minute, second, weekday }
}

export function zonedParts(ms: number, timeZone: string): ZonedParts | null {
  const fmt = getFormatter(timeZone)
  return fmt ? zonedPartsWithFormatter(ms, fmt) : null
}

/**
 * 将 timeZone 下的墙钟组件转为 UTC 毫秒。
 * 用「当作 UTC 的数字 − 该瞬间的时区偏移」迭代收敛。
 */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
  second: number = 0,
): number {
  const fmt = getFormatter(timeZone)
  if (!fmt) return NaN
  const want = Date.UTC(year, month - 1, day, hour, minute, second)
  let utc = want
  for (let i = 0; i < 4; i++) {
    const parts = zonedPartsWithFormatter(utc, fmt)
    if (!parts) return NaN
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
    const delta = want - asUtc
    if (delta === 0) return utc
    utc += delta
  }
  const verify = zonedPartsWithFormatter(utc, fmt)
  if (
    !verify ||
    verify.year !== year ||
    verify.month !== month ||
    verify.day !== day ||
    verify.hour !== hour ||
    verify.minute !== minute
  ) {
    return NaN
  }
  return utc
}

const calendar: CalendarPort = { zonedParts, zonedTimeToUtc, graceMs: SCHEDULE_LIMITS.misfireGraceMs }

export function dueSlot(item: RecurrenceItem & { nextFireAt: string }, nowMs: number): DueSlotResult {
  return selectDueSlot(item, nowMs, calendar)
}

export function computeNextFireAt(item: RecurrenceItem, fromInstant: number | string | Date): string | null {
  const fromMs = typeof fromInstant === 'number' ? fromInstant : Date.parse(String(fromInstant))
  if (!Number.isFinite(fromMs)) return null
  if (!getFormatter(item.timezone)) return null

  if (item.recurrence === 'once') {
    if (!isValidIsoInstant(item.at)) return null
    const atMs = Date.parse(item.at)
    return atMs > fromMs ? new Date(atMs).toISOString() : null
  }

  if (!isValidClock(item.at)) return null
  if (item.recurrence !== 'daily' && item.recurrence !== 'weekly') return null
  if (item.recurrence === 'weekly' && !Array.isArray(item.daysOfWeek)) return null
  const candidate = recurringInstant(item, fromMs, 1, calendar)
  return candidate == null ? null : new Date(candidate).toISOString()
}

/** 解析工具入参 once：本地墙钟 YYYY-MM-DDTHH:mm + timezone → UTC ISO；或已是 ISO。 */
export function parseOnceAt(at: unknown, timeZone: string): string | null {
  if (typeof at !== 'string' || !at.trim()) return null
  const trimmed = at.trim()
  // Date.parse 会把 2 月 30 日或 24:00 滚到下一天，不接受这种隐式改期。
  const date = trimmed.slice(0, 10)
  const midnight = Date.parse(date + 'T00:00:00Z')
  if (
    !Number.isFinite(midnight) ||
    !new Date(midnight).toISOString().startsWith(date) ||
    !isValidClock(trimmed.slice(11, 16))
  ) return null
  if (isValidIsoInstant(trimmed)) return new Date(Date.parse(trimmed)).toISOString()
  const local = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(trimmed)
  if (!local) return null
  const y = Number(local[1])
  const m = Number(local[2])
  const d = Number(local[3])
  const h = Number(local[4])
  const min = Number(local[5])
  if (m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || min > 59) return null
  const ms = zonedTimeToUtc(y, m, d, h, min, timeZone)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}
