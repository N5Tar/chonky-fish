// Daily rest follows fixed UTC+8 wall time, never accelerated time.
const MINUTE = 60_000
const DAY = 86_400_000
const OFFSET = 8 * 3_600_000

export interface RestHoursConfig {
  enabled: boolean
  start: string
  end: string
}

export interface RestWindow extends RestHoursConfig {
  timeZone: 'Asia/Shanghai'
  resting: boolean
  resumeAt: string | null
}

export const REST_DEFAULTS: Readonly<RestHoursConfig> = Object.freeze({ enabled: true, start: '23:00', end: '08:00' })
const DEFAULT_START_MINUTES = 23 * 60
const DEFAULT_END_MINUTES = 8 * 60

function parseRestMinutes(value: unknown): number {
  if (typeof value !== 'string' || value.length !== 5 || value.charCodeAt(2) !== 58) return -1
  const h0 = value.charCodeAt(0) - 48
  const h1 = value.charCodeAt(1) - 48
  const m0 = value.charCodeAt(3) - 48
  const m1 = value.charCodeAt(4) - 48
  if (h0 < 0 || h0 > 2 || h1 < 0 || h1 > 9 || (h0 === 2 && h1 > 3) || m0 < 0 || m0 > 5 || m1 < 0 || m1 > 9) return -1
  return (h0 * 10 + h1) * 60 + m0 * 10 + m1
}

export const validRestTime = (value: unknown): value is string => parseRestMinutes(value) >= 0

function resolveRest(raw: unknown): { enabled: boolean; start: string; end: string; startMin: number; endMin: number } {
  const source = typeof raw === 'object' && raw !== null ? raw : null
  const rawEnabled = source && 'enabled' in source ? source.enabled : undefined
  const rawStart = source && 'start' in source ? source.start : undefined
  const rawEnd = source && 'end' in source ? source.end : undefined
  const enabled = typeof rawEnabled === 'boolean' ? rawEnabled : true
  let startMin = parseRestMinutes(rawStart)
  let endMin = parseRestMinutes(rawEnd)
  let start = typeof rawStart === 'string' && startMin >= 0 ? rawStart : REST_DEFAULTS.start
  let end = typeof rawEnd === 'string' && endMin >= 0 ? rawEnd : REST_DEFAULTS.end
  if (startMin < 0) startMin = DEFAULT_START_MINUTES
  if (endMin < 0) endMin = DEFAULT_END_MINUTES
  if (start === end) {
    start = REST_DEFAULTS.start
    end = REST_DEFAULTS.end
    startMin = DEFAULT_START_MINUTES
    endMin = DEFAULT_END_MINUTES
  }
  return { enabled, start, end, startMin, endMin }
}

export function sanitizeRestHours(raw?: unknown): RestHoursConfig {
  const { enabled, start, end } = resolveRest(raw)
  return { enabled, start, end }
}

function computeRest(realMs: number, raw?: unknown): { enabled: boolean; start: string; end: string; resting: boolean; resumeAtMs: number | null } {
  if (typeof realMs !== 'number' || !Number.isFinite(realMs)) throw new TypeError('Invalid real time')
  const { enabled, start, end, startMin, endMin } = resolveRest(raw)
  const localDay = Math.floor((realMs + OFFSET) / DAY) * DAY - OFFSET
  const position = (realMs - localDay) / MINUTE
  const resting = enabled && (startMin < endMin ? position >= startMin && position < endMin : position >= startMin || position < endMin)
  const resumeAtMs = resting ? localDay + endMin * MINUTE + (startMin > endMin && position >= startMin ? DAY : 0) : null
  return { enabled, start, end, resting, resumeAtMs }
}

export function restWindow(realMs: number, raw?: unknown): RestWindow {
  const { enabled, start, end, resting, resumeAtMs } = computeRest(realMs, raw)
  return { enabled, start, end, timeZone: 'Asia/Shanghai', resting, resumeAt: resumeAtMs === null ? null : new Date(resumeAtMs).toISOString() }
}

export function nextAwakeTime(realMs: number, cfg?: unknown): number {
  const { resting, resumeAtMs } = computeRest(realMs, cfg)
  return resting && resumeAtMs !== null ? resumeAtMs : realMs
}
