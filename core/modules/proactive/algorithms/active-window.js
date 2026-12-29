const HHMM_PATTERN = /^(\d{1,2}):(\d{2})$/

/**
 * 解析本地 HH:MM。
 * @param {unknown} value
 * @returns {{ hour: number, minute: number, minutes: number } | null}
 */
function parseClock(value) {
  if (typeof value !== 'string') return null
  const match = HHMM_PATTERN.exec(value.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { hour, minute, minutes: hour * 60 + minute }
}

/**
 * 把落在免打扰时段的时刻推到该免打扰时段结束。
 *
 * quietStart/quietEnd 是本地 HH:MM，允许跨午夜（如 23:30–08:30）：
 *   02:00 → 当天 08:30；23:45 → 次日 08:30。
 * 不在免打扰内原样返回；quietStart === quietEnd 视为无免打扰；
 * 非法输入（非法时刻 / 非法配置）原样返回。
 *
 * @param {number} dueAt epoch ms
 * @param {{ quietStart: string, quietEnd: string }} options
 * @returns {number}
 */
export function shiftPastQuietHours(dueAt, { quietStart, quietEnd }) {
  if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) return dueAt

  const start = parseClock(quietStart)
  const end = parseClock(quietEnd)
  if (!start || !end || start.minutes === end.minutes) return dueAt

  const date = new Date(dueAt)
  const localMinutes = date.getHours() * 60 + date.getMinutes()
  const crossesMidnight = start.minutes > end.minutes

  const inQuiet = crossesMidnight
    ? localMinutes >= start.minutes || localMinutes < end.minutes
    : localMinutes >= start.minutes && localMinutes < end.minutes
  if (!inQuiet) return dueAt

  // 跨午夜且已过 quietStart：结束时刻落在次日；否则落在当天。
  const shifted = new Date(dueAt)
  if (crossesMidnight && localMinutes >= start.minutes) shifted.setDate(shifted.getDate() + 1)
  shifted.setHours(end.hour, end.minute, 0, 0)
  return shifted.getTime()
}
