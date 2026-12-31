/**
 * 大肥鱼 · 日记模块（Host 侧）· 日期工具（纯函数）。
 *
 * 只接受严格的 `YYYY-MM-DD` 且必须是真实日历日期：
 *   - `2026-02-30`、`2026-13-01`、`../../abc` 一律非法；
 *   - Core 与 Local Provider 都复用同一份判断，避免两处规则漂移。
 */

/** 严格日期文本模式。 */
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

function digit(value: string, index: number): number {
  const code = value.charCodeAt(index) - 48
  return code >= 0 && code <= 9 ? code : -1
}

function parseDigits(value: string, start: number, length: number): number {
  let total = 0
  for (let i = 0; i < length; i += 1) {
    const d = digit(value, start + i)
    if (d < 0) return -1
    total = total * 10 + d
  }
  return total
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

/**
 * 纯整数公历校验：避免为每次检查分配 Date 对象。
 * `allowLegacyYears=false` 保持与 `Date.UTC(year, ...)` 一致（0000–0099 会被映射到 1900–1999，返回 false）；
 * `allowLegacyYears=true` 保持与 ISO 8601 字符串解析一致（0000–0099 合法）。
 */
export function isValidCalendarDateText(value: unknown, allowLegacyYears = false): value is string {
  if (typeof value !== 'string' || value.length !== 10) return false
  if (value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return false
  const year = parseDigits(value, 0, 4)
  const month = parseDigits(value, 5, 2)
  const day = parseDigits(value, 8, 2)
  if (year < 0 || month < 1 || month > 12 || day < 1) return false
  if (!allowLegacyYears && year < 100) return false
  const baseMaxDay = DAYS_IN_MONTH[month - 1]
  if (baseMaxDay === undefined) return false
  const maxDay = month === 2 && isLeapYear(year) ? 29 : baseMaxDay
  return day <= maxDay
}

/**
 * 严格合法日期文本 → true。
 */
export function isValidDateText(value: unknown): value is string {
  return isValidCalendarDateText(value, false)
}
