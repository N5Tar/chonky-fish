import type {
  CallMonitorSkill,
  CallMonitorTool,
  MonitorDashboard,
  MonitorDays,
  MonitorStatus,
  MonitorTask,
  MonitorTokens,
} from '../../../work/call-monitor-types.ts'
import type { MonitorSortDirection } from './monitor.ts'

export type DashboardToolSortKey = 'count' | 'total' | 'average' | 'failed'
export type DashboardSkillSortKey = 'count' | 'share'
export type TaskSortKey = 'time' | 'duration' | 'tools' | 'tokens'
export type MonitorMissingReason =
  | NonNullable<MonitorTask['tokenMissingReason']>
  | 'unsupported'
  | 'pending'
  | 'unknown'
export type MonitorValueMissingReason = MonitorMissingReason | 'invalid-denominator'

export interface DashboardProjectOption {
  readonly id: string
  readonly name: string
}

export interface TokenSegment {
  readonly key: 'cacheRead' | 'otherKnown' | 'unknownInput' | 'unsplitInput' | 'output'
  readonly value: number
  readonly fraction: number
  readonly dashArray: string
  readonly dashOffset: number
}

export interface TokenBreakdown {
  readonly total: number | null
  readonly totalPartial: boolean
  readonly cacheRead: number | null
  readonly otherKnown: number | null
  readonly unknownInput: number | null
  readonly unsplitInput: number | null
  readonly output: number | null
  readonly input: number | null
  readonly write: number | null
  readonly validInput: number
  readonly validRequests: number
  readonly requests: number
  readonly writeRequests: number
  readonly missingRequests: number
  readonly hitRate: string | null
  readonly coverage: string | null
  readonly segments: readonly TokenSegment[]
  readonly barSplit: { readonly readPercent: number; readonly otherPercent: number } | null
}

export interface ToolDashboardMetrics {
  readonly calls: number
  readonly timedCount: number
  readonly totalMs: number | null
  readonly averageMs: number | null
  readonly failedTotal: number | null
  readonly maxCount: number
}

export interface DashboardToolRow extends CallMonitorTool {
  readonly failedValue: number | null
  readonly width: string
}

export interface DashboardSkillRow extends CallMonitorSkill {
  readonly share: number | null
  readonly width: string
}

export interface SkillDashboardView {
  readonly kinds: number
  readonly totalUses: number
  readonly rows: readonly DashboardSkillRow[]
}

export interface CurveSegment {
  readonly line: string
  readonly area: string
}

export interface SparklineGeometry {
  readonly paths: readonly CurveSegment[]
  readonly singlePoint: { readonly cx: number; readonly cy: number } | null
}

export interface TrendAxisTick {
  readonly value: number
  readonly y: number
  readonly dashed: boolean
}

export interface TrendPointGeometry {
  readonly index: number
  readonly date: string
  readonly shortDate: string
  readonly total: number
  readonly failed: number
  readonly completed: number
  readonly medianMs: number | null
  readonly hitRate: number | null
  readonly x: number
  readonly xFraction: number
  readonly yTotal: number
  readonly yFailed: number
  readonly hitX: number
  readonly hitWidth: number
  readonly showLabel: boolean
}

export interface TrendChartGeometry {
  readonly maxY: number
  readonly baselineY: number
  readonly plotLeft: number
  readonly plotRight: number
  readonly ticks: readonly TrendAxisTick[]
  readonly totalPaths: readonly CurveSegment[]
  readonly failedPaths: readonly CurveSegment[]
  readonly points: readonly TrendPointGeometry[]
  readonly showDots: boolean
}

export const MONITOR_DAYS_OPTIONS: readonly MonitorDays[] = [7, 14, 30, 0]
export const MONITOR_STATUS_OPTIONS: readonly MonitorStatus[] = [
  'completed',
  'running',
  'failed',
  'cancelled',
  'unknown',
]
export const MONITOR_TASK_PAGE_SIZE = 8
export const MONITOR_RECENT_LIMIT = 4

const INTL_CACHE_LIMIT = 16
const integerFormatCache = new Map<string, Intl.NumberFormat>()

const COMPACT_UNITS: readonly (readonly [number, string, number])[] = [
  [1e18, 'E', 2],
  [1e15, 'P', 2],
  [1e12, 'T', 2],
  [1e9, 'B', 2],
  [1e6, 'M', 2],
  [1e3, 'K', 1],
]

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function getIntegerFormatter(locale?: string): Intl.NumberFormat {
  const key = locale || 'en-US'
  let cached = integerFormatCache.get(key)
  if (cached) return cached
  if (integerFormatCache.size >= INTL_CACHE_LIMIT) {
    const oldest = integerFormatCache.keys().next().value
    if (oldest !== undefined) integerFormatCache.delete(oldest)
  }
  try {
    cached = new Intl.NumberFormat(key, { maximumFractionDigits: 0 })
  } catch {
    cached = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
  }
  integerFormatCache.set(key, cached)
  return cached
}

export function formatInteger(value: number | bigint, locale?: string): string {
  if (typeof value === 'bigint') {
    return getIntegerFormatter(locale).format(value)
  }
  if (!Number.isFinite(value)) return '—'
  const rounded = Math.round(value)
  return getIntegerFormatter(locale).format(rounded === 0 ? 0 : rounded)
}

export function formatExactTokenTotal(
  input: number | null | undefined,
  output: number | null | undefined,
  locale?: string,
): string | null {
  const hasInput = isFiniteNumber(input)
  const hasOutput = isFiniteNumber(output)
  if (!hasInput && !hasOutput) return null
  if (hasInput && hasOutput) {
    if (Number.isSafeInteger(input) && Number.isSafeInteger(output)) {
      return formatInteger(BigInt(input) + BigInt(output), locale)
    }
    const sum = input + output
    return Number.isFinite(sum) ? formatInteger(sum, locale) : null
  }
  const single = hasInput ? input : output
  return isFiniteNumber(single) ? formatInteger(single, locale) : null
}

export function ringValueSizeTier(text: string): 'lg' | 'md' | 'sm' {
  let weight = 0
  for (const ch of text) {
    if (/[^\x00-\xff]/.test(ch)) weight += 1.8
    else if (ch === 'M' || ch === 'W' || ch === 'm' || ch === 'w') weight += 1.25
    else weight += 0.85
  }
  if (weight > 5.75) return 'sm'
  if (weight > 4.0) return 'md'
  return 'lg'
}

function pad2(value: number): string {
  return String(Math.floor(Math.abs(value))).padStart(2, '0')
}

export function shortMonitorId(raw: string): string {
  const value = raw.trim()
  if (!value) return '—'
  return value.length <= 12 ? value : value.slice(0, 8) + '…'
}

const LEGACY_SHORT_ID_TITLE = /^#[0-9a-f]{8}$/i

export interface TaskDisplayInfo {
  readonly title: string
  readonly tooltip: string | undefined
  readonly hasReadableTitle: boolean
  readonly shortId: string
}

export function resolveReadableTaskTitle(
  rawTitle: string | null | undefined,
  taskId?: string | null,
): string | null {
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
  if (!title || LEGACY_SHORT_ID_TITLE.test(title)) return null
  const id = typeof taskId === 'string' ? taskId.trim() : ''
  if (id) {
    const lowerTitle = title.toLowerCase()
    const lowerId = id.toLowerCase()
    if (
      lowerTitle === '#' + lowerId.slice(0, 8) ||
      lowerTitle === '#' + lowerId ||
      lowerTitle === lowerId ||
      lowerTitle === shortMonitorId(id).toLowerCase()
    ) {
      return null
    }
  }
  return title
}

export function resolveTaskDisplayInfo(input: {
  readonly taskId?: string | null
  readonly title?: string | null
  readonly timestamp?: string | null
  readonly fallbackLabel: string
  readonly unattributedLabel?: string
  readonly includeShortIdInTooltip?: boolean
}): TaskDisplayInfo {
  const trimmedTaskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
  const shortId = trimmedTaskId ? shortMonitorId(trimmedTaskId) : ''
  const readable = resolveReadableTaskTitle(input.title, trimmedTaskId)
  if (readable) {
    return {
      title: readable,
      tooltip: input.includeShortIdInTooltip
        ? (shortId ? `${readable} (#${shortId})` : readable)
        : undefined,
      hasReadableTitle: true,
      shortId,
    }
  }
  const time = typeof input.timestamp === 'string' ? input.timestamp.trim() : ''
  const fallback = !trimmedTaskId && input.unattributedLabel
    ? input.unattributedLabel
    : time && time !== '—'
      ? `${input.fallbackLabel} · ${time}`
      : input.fallbackLabel
  return {
    title: fallback,
    tooltip: input.includeShortIdInTooltip && shortId ? `#${shortId}` : undefined,
    hasReadableTitle: false,
    shortId,
  }
}

export function normalizeProjectOptions(raw: unknown): readonly DashboardProjectOption[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: DashboardProjectOption[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const id = 'id' in entry && typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = 'name' in entry && typeof entry.name === 'string' ? entry.name : ''
    out.push({ id, name })
  }
  return out
}

export function buildProjectNameMap(projects: readonly DashboardProjectOption[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const project of projects) {
    map.set(project.id, project.name)
  }
  return map
}

export function resolveMonitorProjectLabel(names: ReadonlyMap<string, string>, projectId: string): string {
  const id = projectId.trim()
  if (!id) return '—'
  const mapped = names.get(id)?.trim()
  return mapped || shortMonitorId(id)
}

export function formatCompactNumber(value: number | null | undefined, locale?: string): string | null {
  if (!isFiniteNumber(value)) return null
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (Math.round(abs) < 1_000) {
    return sign + formatInteger(Math.round(abs), locale)
  }
  let idx = COMPACT_UNITS.length - 1
  for (let i = 0; i < COMPACT_UNITS.length; i++) {
    if (abs >= COMPACT_UNITS[i][0]) {
      idx = i
      break
    }
  }
  while (idx >= 0) {
    const [threshold, suffix, baseDecimals] = COMPACT_UNITS[idx]
    const scaled = abs / threshold
    const decimals = suffix === 'K' ? baseDecimals : scaled >= 100 ? 1 : baseDecimals
    const factor = decimals === 1 ? 10 : 100
    if (Math.round(scaled * factor) >= 1_000 * factor) {
      if (idx > 0) {
        idx--
        continue
      }
      return sign + abs.toExponential(1).replace('+', '')
    }
    return sign + scaled.toFixed(decimals) + suffix
  }
  return sign + abs.toExponential(1).replace('+', '')
}

export function formatPercent(numerator: number | null | undefined, denominator: number | null | undefined): string | null {
  if (!isFiniteNumber(numerator) || !isFiniteNumber(denominator) || denominator <= 0) return null
  return ((100 * numerator) / denominator).toFixed(1) + '%'
}

export function formatHitRate(read: number | null | undefined, validInput: number | null | undefined): string | null {
  if (!isFiniteNumber(read) || !isFiniteNumber(validInput) || validInput <= 0) return null
  return ((100 * read) / validInput).toFixed(1) + '%'
}

export function parseTaskTokenMissingReason(task: MonitorTask): MonitorTask['tokenMissingReason'] {
  const value = task.tokenMissingReason
  if (value === 'no-data' || value === 'unlinked' || value === 'unreported') return value
  return undefined
}

export function resolveTaskTokenMissingReason(
  task: MonitorTask,
  options: { readonly usagePending?: boolean; readonly scopeHasUsage?: boolean } = {},
): MonitorMissingReason {
  if (options.usagePending) return 'pending'
  const explicit = parseTaskTokenMissingReason(task)
  if (explicit) return explicit
  if (options.scopeHasUsage === false) return 'no-data'
  return 'unknown'
}

export function resolveUsageMissingReason(
  tokens: MonitorTokens | null | undefined,
  usagePending = false,
): MonitorMissingReason {
  if (usagePending) return 'pending'
  if (!tokens || !isFiniteNumber(tokens.requests) || tokens.requests <= 0) return 'no-data'
  return 'unreported'
}

export function resolveTokenCacheReadState(
  tokens: MonitorTokens | null | undefined,
  usagePending = false,
): { readonly explicitZero: number } | { readonly reason: MonitorMissingReason } {
  if (usagePending) return { reason: 'pending' }
  if (!tokens || !isFiniteNumber(tokens.requests) || tokens.requests <= 0) return { reason: 'no-data' }
  if (
    tokens.validRequests === 0 &&
    tokens.input === 0 &&
    isFiniteNumber(tokens.read) &&
    tokens.unknownInput === 0
  ) {
    return { explicitZero: tokens.read }
  }
  return { reason: 'unreported' }
}

export function resolveTokenHitRateReason(
  tokens: MonitorTokens | null | undefined,
  usagePending = false,
): MonitorValueMissingReason {
  if (usagePending) return 'pending'
  if (!tokens || !isFiniteNumber(tokens.requests) || tokens.requests <= 0) return 'no-data'
  if (tokens.validRequests > 0 && (!isFiniteNumber(tokens.validInput) || tokens.validInput <= 0)) {
    return 'invalid-denominator'
  }
  if (
    tokens.validInput <= 0 &&
    isFiniteNumber(tokens.input) &&
    isFiniteNumber(tokens.read) &&
    tokens.unknownInput === 0
  ) {
    return 'invalid-denominator'
  }
  return 'unreported'
}

export function resolveCoverageMissingReason(
  tokens: MonitorTokens | null | undefined,
  usagePending = false,
): MonitorValueMissingReason {
  if (usagePending) return 'pending'
  if (!tokens || !isFiniteNumber(tokens.requests) || tokens.requests <= 0) return 'no-data'
  return 'invalid-denominator'
}

export function resolveSummaryRateReason(
  completed: number,
  failed: number,
  total: number,
): MonitorValueMissingReason {
  if (!isFiniteNumber(total) || total <= 0) return 'no-data'
  if (!isFiniteNumber(completed) || !isFiniteNumber(failed) || completed + failed <= 0) {
    return 'invalid-denominator'
  }
  return 'unknown'
}

export function resolveSummaryDurationReason(
  completed: number,
  failed: number,
  total: number,
): MonitorValueMissingReason {
  if (!isFiniteNumber(total) || total <= 0) return 'no-data'
  if (!isFiniteNumber(completed) || !isFiniteNumber(failed) || completed + failed <= 0) {
    return 'invalid-denominator'
  }
  return 'unreported'
}

export function formatTaskDuration(
  ms: number | null | undefined,
  minLabel: string,
  secLabel: string,
  compact = false,
): string | null {
  if (!isFiniteNumber(ms) || ms < 0) return null
  if (ms === 0) return '0 ms'
  if (ms < 1000) return Math.round(ms) + ' ms'
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) {
    return compact ? `${totalSeconds}s` : `${totalSeconds}${secLabel}`
  }
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return compact ? `${minutes}m${pad2(seconds)}s` : `${minutes}${minLabel}${pad2(seconds)}${secLabel}`
}

export function computeSuccessRate(completed: number, failed: number): {
  readonly rate: number | null
  readonly label: string | null
  readonly denominator: number
} {
  const denominator = completed + failed
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return { rate: null, label: null, denominator: 0 }
  }
  const rate = (100 * completed) / denominator
  return { rate, label: rate.toFixed(1) + '%', denominator }
}

export function computeTokenBreakdown(tokens: MonitorTokens | null | undefined): TokenBreakdown | null {
  if (!tokens) return null
  const input = isFiniteNumber(tokens.input) ? tokens.input : null
  const output = isFiniteNumber(tokens.output) ? tokens.output : null
  const read = tokens.validRead ?? (isFiniteNumber(tokens.read) ? tokens.read : null)
  const write = isFiniteNumber(tokens.write) ? tokens.write : null
  const validInput = isFiniteNumber(tokens.validInput) && tokens.validInput > 0 ? tokens.validInput : 0
  const validRequests = isFiniteNumber(tokens.validRequests) && tokens.validRequests > 0 ? tokens.validRequests : 0
  const requests = isFiniteNumber(tokens.requests) && tokens.requests > 0 ? tokens.requests : 0
  const writeRequests = isFiniteNumber(tokens.writeRequests) && tokens.writeRequests > 0 ? tokens.writeRequests : 0
  const unknownInput = isFiniteNumber(tokens.unknownInput) ? tokens.unknownInput : null
  const missingRequests = Math.max(0, requests - validRequests)

  const total = input !== null && output !== null
    ? input + output
    : input !== null
      ? input
      : output !== null
        ? output
        : null
  const totalPartial = (input === null) !== (output === null)

  const hasValidCache = validRequests > 0 && read !== null
  const cacheRead = hasValidCache ? Math.max(0, read) : null
  const otherKnown = hasValidCache ? Math.max(0, validInput - Math.min(read, validInput)) : null
  const unsplitInput = !hasValidCache && unknownInput === null && input !== null && input > 0 ? input : null

  const rawSlices: { readonly key: TokenSegment['key']; readonly value: number }[] = []
  if (cacheRead !== null && cacheRead > 0) rawSlices.push({ key: 'cacheRead', value: cacheRead })
  if (otherKnown !== null && otherKnown > 0) rawSlices.push({ key: 'otherKnown', value: otherKnown })
  if (unknownInput !== null && unknownInput > 0) rawSlices.push({ key: 'unknownInput', value: unknownInput })
  if (unsplitInput !== null && unsplitInput > 0) rawSlices.push({ key: 'unsplitInput', value: unsplitInput })
  if (output !== null && output > 0) rawSlices.push({ key: 'output', value: output })

  let arcSum = 0
  let maxSlice = 0
  for (const slice of rawSlices) {
    if (slice.value > maxSlice) maxSlice = slice.value
    arcSum += slice.value
  }
  const normalizedScale = Number.isFinite(arcSum) ? 1 : maxSlice > 0 ? 1 / maxSlice : 0
  const scaledSum = normalizedScale === 1
    ? arcSum
    : rawSlices.reduce((sum, slice) => sum + slice.value * normalizedScale, 0)
  const segments: TokenSegment[] = []
  if (scaledSum > 0 && Number.isFinite(scaledSum)) {
    const gap = rawSlices.length > 1 ? 0.65 : 0
    let pos = 0
    for (const slice of rawSlices) {
      const fraction = ((slice.value * normalizedScale) / scaledSum) * 100
      const visible = Math.max(0, fraction - gap)
      segments.push({
        key: slice.key,
        value: slice.value,
        fraction,
        dashArray: `${visible} 100`,
        dashOffset: -pos,
      })
      pos += fraction
    }
  }

  const barSplit = validInput > 0 && read !== null
    ? (() => {
        const clampedRead = Math.max(0, Math.min(read, validInput))
        const readPercent = (100 * clampedRead) / validInput
        return { readPercent, otherPercent: Math.max(0, 100 - readPercent) }
      })()
    : null

  return {
    total,
    totalPartial,
    cacheRead,
    otherKnown,
    unknownInput,
    unsplitInput,
    output,
    input,
    write,
    validInput,
    validRequests,
    requests,
    writeRequests,
    missingRequests,
    hitRate: formatHitRate(read, validInput),
    coverage: formatPercent(validRequests, requests),
    segments,
    barSplit,
  }
}

export function computeToolDashboardMetrics(tools: readonly CallMonitorTool[]): ToolDashboardMetrics {
  let calls = 0
  let timedCount = 0
  let timedTotal = 0
  let hasMissingTimedTotal = false
  let maxCount = 1
  let failedSum = 0
  let allHaveFailed = true

  for (const tool of tools) {
    calls += tool.count
    if (tool.count > maxCount) maxCount = tool.count
    if (tool.timed > 0) {
      timedCount += tool.timed
      if (isFiniteNumber(tool.total)) timedTotal += tool.total
      else hasMissingTimedTotal = true
    }
    if (isFiniteNumber(tool.failed)) failedSum += tool.failed
    else allHaveFailed = false
  }

  const totalMs = timedCount > 0 && !hasMissingTimedTotal ? timedTotal : null
  const averageMs = totalMs !== null && timedCount > 0 ? totalMs / timedCount : null
  const failedTotal = tools.length === 0 ? 0 : allHaveFailed ? failedSum : null

  return { calls, timedCount, totalMs, averageMs, failedTotal, maxCount }
}

function compareNullable(
  a: number | null | undefined,
  b: number | null | undefined,
  nameA: string,
  nameB: string,
  direction: MonitorSortDirection,
): number {
  const aMissing = !isFiniteNumber(a)
  const bMissing = !isFiniteNumber(b)
  if (aMissing || bMissing) return Number(aMissing) - Number(bMissing)
  return direction * (a - b) || nameA.localeCompare(nameB)
}

export function sortDashboardTools(
  tools: readonly CallMonitorTool[],
  search: string,
  key: DashboardToolSortKey,
  direction: MonitorSortDirection,
): readonly DashboardToolRow[] {
  const query = search.trim().toLowerCase()
  let maxCount = 1
  const matched: CallMonitorTool[] = []
  for (const row of tools) {
    if (row.count > maxCount) maxCount = row.count
    if (!query || row.name.toLowerCase().includes(query)) matched.push(row)
  }
  const rows: DashboardToolRow[] = matched.map(row => ({
    ...row,
    failedValue: isFiniteNumber(row.failed) ? row.failed : null,
    width: (100 * row.count) / maxCount + '%',
  }))
  rows.sort((a, b) =>
    key === 'failed'
      ? compareNullable(a.failedValue, b.failedValue, a.name, b.name, direction)
      : compareNullable(a[key], b[key], a.name, b.name, direction),
  )
  return rows
}

export function computeSkillDashboardView(
  skills: readonly CallMonitorSkill[],
  totalTurns: number,
  search: string,
  key: DashboardSkillSortKey,
  direction: MonitorSortDirection,
): SkillDashboardView {
  const query = search.trim().toLowerCase()
  let totalUses = 0
  let maxCount = 1
  const matched: CallMonitorSkill[] = []
  for (const row of skills) {
    totalUses += row.count
    if (row.count > maxCount) maxCount = row.count
    if (!query || row.name.toLowerCase().includes(query)) matched.push(row)
  }
  const validTurns = isFiniteNumber(totalTurns) && totalTurns > 0 ? totalTurns : 0
  const rows: DashboardSkillRow[] = matched.map(row => ({
    ...row,
    share: validTurns > 0 ? (100 * row.count) / validTurns : null,
    width: (100 * row.count) / maxCount + '%',
  }))
  rows.sort((a, b) =>
    key === 'share'
      ? compareNullable(a.share, b.share, a.name, b.name, direction)
      : compareNullable(a.count, b.count, a.name, b.name, direction),
  )
  return { kinds: skills.length, totalUses, rows }
}

export function curvePath(points: readonly (readonly [number, number])[]): string {
  if (points.length === 0) return ''
  let path = `M${points[0][0].toFixed(2)} ${points[0][1].toFixed(2)}`
  for (let i = 1; i < points.length; i++) {
    const [px, py] = points[i - 1]
    const [x, y] = points[i]
    const mid = (x + px) / 2
    path += ` C${mid.toFixed(2)} ${py.toFixed(2)} ${mid.toFixed(2)} ${y.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)}`
  }
  return path
}

function splitContiguousRuns<T>(
  items: readonly T[],
  coordOf: (item: T, index: number) => readonly [number, number] | null,
): (readonly [number, number])[][] {
  const runs: (readonly [number, number])[][] = []
  let current: (readonly [number, number])[] = []
  for (let i = 0; i < items.length; i++) {
    const point = coordOf(items[i], i)
    if (point) {
      current.push(point)
    } else if (current.length > 0) {
      runs.push(current)
      current = []
    }
  }
  if (current.length > 0) runs.push(current)
  return runs
}

export function buildSparklineGeometry(
  values: readonly (number | null)[],
  width = 80,
  height = 26,
): SparklineGeometry {
  const valid = values.filter(isFiniteNumber)
  if (valid.length === 0) return { paths: [], singlePoint: null }
  const min = Math.min(...valid)
  const max = Math.max(...valid)
  const span = max - min
  const padX = 2
  const innerW = width - padX * 2
  const xAt = (index: number) => values.length <= 1 ? width / 2 : padX + (index * innerW) / (values.length - 1)
  const yAt = (value: number) => span === 0 ? height / 2 : (height - 5) - ((height - 9) * (value - min)) / span

  if (valid.length === 1) {
    const onlyIndex = values.findIndex(isFiniteNumber)
    const onlyValue = onlyIndex >= 0 ? values[onlyIndex] : null
    return {
      paths: [],
      singlePoint: onlyIndex >= 0 && isFiniteNumber(onlyValue)
        ? { cx: xAt(onlyIndex), cy: yAt(onlyValue) }
        : null,
    }
  }

  const runs = splitContiguousRuns(values, (val, index) => isFiniteNumber(val) ? [xAt(index), yAt(val)] : null)
  const paths: CurveSegment[] = []
  for (const run of runs) {
    if (run.length < 2) continue
    const line = curvePath(run)
    const firstX = run[0][0].toFixed(2)
    const lastX = run[run.length - 1][0].toFixed(2)
    paths.push({ line, area: `${line} L${lastX} ${height} H${firstX} Z` })
  }
  const isolatedIndex = paths.length === 0 ? values.findIndex(isFiniteNumber) : -1
  const isolatedValue = isolatedIndex >= 0 ? values[isolatedIndex] : null
  return {
    paths,
    singlePoint: isolatedIndex >= 0 && isFiniteNumber(isolatedValue)
      ? { cx: xAt(isolatedIndex), cy: yAt(isolatedValue) }
      : null,
  }
}

export function niceAxisMax(maxValue: number): number {
  const safe = isFiniteNumber(maxValue) && maxValue > 0 ? maxValue : 0
  if (safe <= 4) return 4
  if (safe <= 8) return 8
  if (safe <= 12) return 12
  if (safe <= 20) return 20
  const roughStep = safe / 4
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)))
  const normalized = roughStep / magnitude
  const niceNorm = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10
  const candidate = Math.ceil(niceNorm * magnitude * 4)
  return Number.isFinite(candidate) && candidate >= 4 ? candidate : safe
}

export function formatShortDate(raw: string): string {
  const trimmed = raw.trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (match) return `${match[2]}/${match[3]}`
  return trimmed || '—'
}

export function computeTrendRangeLabel(trend: MonitorDashboard['trend']): {
  readonly start: string
  readonly end: string
} | null {
  if (trend.length === 0) return null
  return {
    start: formatShortDate(trend[0].date),
    end: formatShortDate(trend[trend.length - 1].date),
  }
}

export function buildTrendChartGeometry(
  trend: MonitorDashboard['trend'],
  width = 420,
  height = 200,
): TrendChartGeometry {
  const plotLeft = 48
  const plotRight = width - 22
  const plotWidth = Math.max(1, plotRight - plotLeft)
  const plotTop = 14
  const baselineY = height - 28
  const plotHeight = Math.max(1, baselineY - plotTop)

  const maxObserved = trend.reduce((max, point) => Math.max(max, point.total, point.failed), 0)
  const maxY = niceAxisMax(maxObserved)
  const yAt = (value: number) => baselineY - (plotHeight * value) / maxY

  const ticks: TrendAxisTick[] = Array.from({ length: 5 }, (_, i) => {
    const value = (i * maxY) / 4
    return { value, y: yAt(value), dashed: i > 0 }
  })

  if (trend.length === 0) {
    return {
      maxY,
      baselineY,
      plotLeft,
      plotRight,
      ticks,
      totalPaths: [],
      failedPaths: [],
      points: [],
      showDots: false,
    }
  }

  const len = trend.length
  const stepX = len <= 1 ? plotWidth : plotWidth / (len - 1)
  const xAt = (index: number) => len <= 1 ? plotLeft + plotWidth / 2 : plotLeft + index * stepX
  const hitWidth = len <= 1 ? plotWidth : stepX

  const labelIndices = new Set<number>()
  if (len <= 7) {
    for (let i = 0; i < len; i++) labelIndices.add(i)
  } else {
    for (let i = 0; i < 7; i++) {
      labelIndices.add(Math.round((i * (len - 1)) / 6))
    }
  }

  const points: TrendPointGeometry[] = trend.map((point, index) => {
    const x = xAt(index)
    return {
      index,
      date: point.date,
      shortDate: formatShortDate(point.date),
      total: point.total,
      failed: point.failed,
      completed: point.completed,
      medianMs: point.medianMs,
      hitRate: point.hitRate,
      x,
      xFraction: x / width,
      yTotal: yAt(point.total),
      yFailed: yAt(point.failed),
      hitX: len <= 1 ? plotLeft : x - hitWidth / 2,
      hitWidth,
      showLabel: labelIndices.has(index),
    }
  })

  const buildArea = (key: 'yTotal' | 'yFailed'): readonly CurveSegment[] => {
    if (points.length < 2) return []
    const coords = points.map(point => [point.x, point[key]] as const)
    const line = curvePath(coords)
    return [{
      line,
      area: `${line} L${points[points.length - 1].x.toFixed(2)} ${baselineY} H${points[0].x.toFixed(2)} Z`,
    }]
  }

  return {
    maxY,
    baselineY,
    plotLeft,
    plotRight,
    ticks,
    totalPaths: buildArea('yTotal'),
    failedPaths: buildArea('yFailed'),
    points,
    showDots: len <= 14,
  }
}

export function totalTaskPages(matched: number, pageSize: number): number {
  const safeSize = isFiniteNumber(pageSize) && pageSize > 0 ? pageSize : MONITOR_TASK_PAGE_SIZE
  const safeMatched = isFiniteNumber(matched) && matched > 0 ? matched : 0
  return Math.max(1, Math.ceil(safeMatched / safeSize))
}

export function formatTimelineOffsetMs(eventAt: string, startedAt: string): number | null {
  const eventMs = eventAt ? Date.parse(eventAt) : Number.NaN
  const startMs = startedAt ? Date.parse(startedAt) : Number.NaN
  if (!Number.isFinite(eventMs) || !Number.isFinite(startMs)) return null
  const delta = eventMs - startMs
  return delta >= 0 ? delta : null
}

export function formatRelativeOffset(deltaMs: number, minLabel: string, secLabel: string): string {
  if (deltaMs === 0) return `+0${secLabel}`
  if (deltaMs < 1000) return `+${Math.round(deltaMs)} ms`
  const sec = Math.round(deltaMs / 1000)
  if (sec < 60) return `+${sec}${secLabel}`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return `+${min}${minLabel}${pad2(rem)}${secLabel}`
}

export function recentTasksSlice(recent: readonly MonitorTask[]): readonly MonitorTask[] {
  return recent.slice(0, MONITOR_RECENT_LIMIT)
}

export function queueUsagePercent(queued: number, capacity: number): number {
  if (!isFiniteNumber(queued) || !isFiniteNumber(capacity) || capacity <= 0) return 0
  return Math.max(0, Math.min(100, (100 * queued) / capacity))
}
