const CST_OFFSET_MS = 8 * 3_600_000
// Asia/Shanghai has observed constant UTC+08:00 since 1991-09-15; stay on Intl outside [1992, 9999].
const FAST_CST_MIN_MS = 694_224_000_000 // 1992-01-01T00:00:00.000Z
const FAST_CST_MAX_MS = 253_402_271_999_999 // 9999-12-31T15:59:59.999Z
const EXPLORATION_HOOK_MAX_AGE_MS = 6 * 60 * 60 * 1000

const CST_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

const pad2 = (n: number): string => n < 10 ? `0${n}` : `${n}`

function toEpochMs(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? Math.trunc(value) : NaN
  if (typeof value === 'string') return new Date(value).getTime()
  if (value instanceof Date) return value.getTime()
  return new Date(String(value)).getTime()
}

function formatCstMs(ms: number): string {
  if (ms >= FAST_CST_MIN_MS && ms <= FAST_CST_MAX_MS) {
    const d = new Date(ms + CST_OFFSET_MS)
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
  }
  const p = cstFallbackParts(ms)
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`
}

function cstFallbackParts(ms: number): { year: string; month: string; day: string; hour: string; minute: string; second: string } {
  const parts = CST_FORMAT.formatToParts(new Date(ms))
  const out = { year: '', month: '', day: '', hour: '', minute: '', second: '' }
  for (let i = 0; i < parts.length; i++) {
    const { type, value } = parts[i]
    if (type === 'year' || type === 'month' || type === 'day' || type === 'hour' || type === 'minute' || type === 'second') out[type] = value
  }
  return out
}

export function formatCstTime(value: unknown): string {
  if (value === null || value === undefined || value === '') return '时间未记录'
  const ms = toEpochMs(value)
  if (!Number.isFinite(ms)) return '时间未记录'
  return formatCstMs(ms)
}

const clamp = (value: number, min = 0, max = 1): number => Math.min(max, Math.max(min, value))

export interface DriveDemandInput {
  satisfaction?: number | null
  setpoint?: number | null
}

export function driveDemand(drive: DriveDemandInput | null | undefined): number | null {
  if (!drive || typeof drive.satisfaction !== 'number' || typeof drive.setpoint !== 'number'
      || !Number.isFinite(drive.satisfaction) || !Number.isFinite(drive.setpoint) || drive.setpoint <= 0) return null
  return clamp((drive.setpoint - drive.satisfaction) / drive.setpoint)
}

export function comparisonText(current: number | null | undefined, previous: number | null | undefined): string {
  if (typeof current !== 'number' || typeof previous !== 'number' || !Number.isFinite(current) || !Number.isFinite(previous)) return ''
  const delta = current - previous
  if (Math.abs(delta) < 0.02) return '和上次留意自己时相比，这份念头差不多。'
  return delta > 0 ? '比上次留意自己时，这份念头更强了一些。' : '比上次留意自己时，这份念头淡了一些。'
}

function dayPeriod(hour: number): string {
  if (hour < 5) return '深夜'
  if (hour < 9) return '早上'
  if (hour < 12) return '上午'
  if (hour < 14) return '中午'
  if (hour < 18) return '下午'
  if (hour < 23) return '晚上'
  return '深夜'
}

export interface ExplorationSummary {
  realAt?: string | null
  resultKind?: string | null
  sources?: number | null
  activity?: string | null
}

export interface BuildChatHookInput {
  ownerTime: number
  now?: number | string | Date | null
  lastExploration?: ExplorationSummary | null
}

/**
 * Build one concrete, verifiable opening hook for chat_owner. Only app-held
 * facts are used: a recent verified exploration result, otherwise the current
 * CST period plus the gap since the verified owner message. Returns '' when
 * `now` is not supplied so callers without a clock keep the plain prompt.
 */
export function buildChatHook({ ownerTime, now = null, lastExploration = null }: BuildChatHookInput): string {
  const nowMs = now === null || now === undefined ? NaN : toEpochMs(now)
  if (!Number.isFinite(nowMs) || !Number.isFinite(ownerTime)) return ''
  const explored = typeof lastExploration?.realAt === 'string' ? Date.parse(lastExploration.realAt) : NaN
  const recent = Number.isFinite(explored) && nowMs >= explored && nowMs - explored <= EXPLORATION_HOOK_MAX_AGE_MS
  if (recent && lastExploration?.resultKind === 'explore_content_found' && Number.isSafeInteger(lastExploration.sources)
      && (lastExploration.sources ?? 0) > 0) {
    return `我最近一次出去逛是 ${formatCstMs(explored)}，带回了 ${lastExploration.sources} 条能用的内容，可以拣一件说给他听。`
  }
  // Browsing counts as verified only when the page content was read (cdp eval with non-empty output).
  if (recent && lastExploration?.resultKind === 'local_content_found' && lastExploration.activity === 'browse') {
    return `我最近一次出去逛是 ${formatCstMs(explored)}，在网页上看到了点东西，可以拣一件说给他听。`
  }
  const hours = Math.floor(Math.max(0, nowMs - ownerTime) / 3_600_000)
  let hour: number
  let minute: string
  if (nowMs >= FAST_CST_MIN_MS && nowMs <= FAST_CST_MAX_MS) {
    const d = new Date(nowMs + CST_OFFSET_MS)
    hour = d.getUTCHours()
    minute = pad2(d.getUTCMinutes())
  } else {
    const p = cstFallbackParts(nowMs)
    hour = Number(p.hour)
    minute = p.minute
  }
  const clock = `${pad2(hour)}:${minute}`
  const gap = hours >= 1 ? `离上次交流已经过去约 ${hours} 小时` : '离上次交流还不到一小时'
  return `眼下是${dayPeriod(hour)}（${clock}），${gap}。`
}
