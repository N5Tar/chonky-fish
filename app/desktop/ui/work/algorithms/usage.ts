const NUMERIC_FIELDS = [
  'input', 'cached', 'writes', 'output', 'reasoning', 'total', 'cost', 'savings',
  'requests', 'unpriced', 'inputCost', 'readCost', 'writeCost', 'outputCost', 'premium', 'reported',
] as const

export type UsageTotals = Record<(typeof NUMERIC_FIELDS)[number], number>
export type UsageMetric = 'cost' | 'total'

export interface UsageCounters extends Partial<UsageTotals> {
  readonly sessions: Iterable<string | number>
}

export interface UsageRow extends UsageCounters {
  readonly id: string
  readonly model: string
  readonly time: number
}

export interface QuotaWindow {
  readonly label?: string
  readonly remaining?: number
  readonly resetsAt?: number
  readonly minutes?: number
}

export interface QuotaBalance {
  readonly currency?: string
  readonly remaining?: string | number | null
  readonly gift?: string | number
  readonly paid?: string | number
}

export interface QuotaStripProvider {
  readonly notice?: string | null
  readonly windows?: readonly (QuotaWindow | null | undefined)[] | null
  readonly balances?: readonly (QuotaBalance | null | undefined)[] | null
  readonly available?: boolean
  readonly pending?: boolean
}

export function sum(rows: readonly UsageCounters[]) {
  const sessions = new Set<string | number>()
  const result: UsageTotals = {
    input: 0, cached: 0, writes: 0, output: 0, reasoning: 0, total: 0, cost: 0, savings: 0,
    requests: 0, unpriced: 0, inputCost: 0, readCost: 0, writeCost: 0, outputCost: 0, premium: 0, reported: 0,
  }
  for (const row of rows) {
    for (const key of NUMERIC_FIELDS) result[key] += row[key] || 0
    for (const id of row.sessions) sessions.add(id)
  }
  return { ...result, sessions: sessions.size }
}

export const percent = (part: number, total: number) =>
  total > 0 ? Math.min(100, part / total * 100) : 0

export type UsageGroupedRow<K extends string | number = string | number> = ReturnType<typeof sum> & {
  key: K
  id: string
  model: string
}

function groupRows<K extends string | number>(rows: readonly UsageRow[], keyOf: (row: UsageRow) => K) {
  const map = new Map<K, UsageRow[]>()
  for (const r of rows) {
    const key = keyOf(r)
    const bucket = map.get(key)
    if (bucket) bucket.push(r)
    else map.set(key, [r])
  }
  const data: UsageGroupedRow<K>[] = []
  for (const [key, values] of map) {
    const first = values[0]
    if (first) data.push({ key, id: first.id, model: first.model, ...sum(values) })
  }
  return data
}

export function grouped(rows: readonly UsageRow[], by: 'model', metric: UsageMetric): UsageGroupedRow<string>[]
export function grouped(rows: readonly UsageRow[], by: 'time', metric: UsageMetric): UsageGroupedRow<number>[]
export function grouped(rows: readonly UsageRow[], by: 'model' | 'time', metric: UsageMetric): UsageGroupedRow[]
export function grouped(rows: readonly UsageRow[], by: 'model' | 'time', metric: UsageMetric): UsageGroupedRow[] {
  if (by === 'model') {
    return groupRows(rows, r => JSON.stringify([r.id, r.model]))
      .sort((a, b) => b[metric] - a[metric] || b.total - a.total)
  }
  return groupRows(rows, r => r.time).sort((a, b) => b.key - a.key)
}

// Piecewise monotone cubic interpolation keeps gaps on the zero line.
function line(values: readonly number[], max: number) {
  const y = values.map(n => 100 - n / max * 100)
  const dx = 100 / (values.length - 1)
  const tangent = y.map((v, i) => {
    if (!i) return y[1] - v
    if (i === y.length - 1) return v - y[i - 1]
    const a = v - y[i - 1], b = y[i + 1] - v
    return a * b <= 0 ? 0 : 2 * a * b / (a + b)
  })
  return y.slice(1).reduce((d, v, i) => d + ' C' + [
    (i + 1 / 3) * dx, y[i] + tangent[i] / 3,
    (i + 2 / 3) * dx, v - tangent[i + 1] / 3,
    (i + 1) * dx, v,
  ].join(' '), 'M0 ' + y[0])
}

export function chartData<P extends { readonly id: string }, M extends UsageMetric>(
  rows: readonly (Pick<UsageRow, 'id' | 'time'> & Pick<UsageTotals, M>)[],
  providers: readonly P[],
  start: number,
  days: number,
  metric: M,
) {
  const times: number[] = [], date = new Date(start)
  for (let i = 0; i < (days === 1 ? 24 : days); i++) {
    times.push(+date)
    if (days === 1) date.setTime(+date + 3600000)
    else date.setDate(date.getDate() + 1)
  }
  const series = providers.map(p => {
    const values = new Map<number, number>()
    for (const r of rows) {
      if (r.id === p.id) values.set(r.time, (values.get(r.time) || 0) + r[metric])
    }
    return { ...p, values: times.map(t => values.get(t) || 0) }
  })
  const peak = Math.max(0, ...series.flatMap(p => p.values)) || 1
  const base = Math.pow(10, Math.floor(Math.log10(peak / 3)))
  const step = ([1, 2, 2.5, 5, 10].find(n => 3 * n * base >= peak) ?? 10) * base
  return {
    times,
    labels: [3 * step, 2 * step, step, 0],
    series: series.map(p => ({ ...p, path: line(p.values, step * 3) })),
  }
}

// T3 usageLimits.ts measures consumption against elapsed time, with a
// five percentage point band for spending at the expected pace.
export function quotaBar(slot: QuotaWindow & { readonly remaining: number }, now: number) {
  const remaining = Math.round(Math.min(100, Math.max(0, slot.remaining)))
  const timeLeft = slot.resetsAt && slot.minutes && slot.minutes > 0 && slot.resetsAt > now
    ? Math.min(100, (slot.resetsAt - now) / (slot.minutes * 600))
    : null
  if (timeLeft === null) return { remaining, tick: null, pace: null }
  const gap = timeLeft - slot.remaining
  const pace = gap > 5 ? 'ahead' as const : gap < -5 ? 'under' as const : 'on' as const
  return { remaining, tick: Math.round(timeLeft), pace }
}

export function resetText(ms: number | null | undefined, now: number) {
  if (!ms) return ''
  const min = Math.ceil((ms - now) / 60000)
  return min <= 0 ? '等待额度更新' : (min >= 1440 ? Math.floor(min / 1440) + ' 天 ' : '') +
    (min >= 60 ? Math.floor(min / 60) % 24 + ' 小时' : min + ' 分钟')
}

export function visibleQuotaProviders<P extends { readonly id: string; readonly access?: boolean; readonly plugin?: boolean }>(
  providers: readonly (P | null | undefined)[] | null | undefined,
  hidden: readonly string[] = [],
) {
  const hiddenSet = new Set(hidden)
  return (providers || []).filter((p): p is P => Boolean(p && p.access && p.plugin && !hiddenSet.has(p.id)))
}

const isValidWindow = (w: QuotaWindow | null | undefined): w is QuotaWindow & { readonly remaining: number } =>
  Boolean(w && typeof w.remaining === 'number' && Number.isFinite(w.remaining))
const hasBalance = (b: QuotaBalance | null | undefined): b is QuotaBalance & { readonly remaining: string | number } =>
  Boolean(b && b.remaining != null)

export function quotaStripItem(provider: QuotaStripProvider | null | undefined) {
  const notice = typeof provider?.notice === 'string' ? provider.notice : ''
  const windows = (provider?.windows || []).filter(isValidWindow).map(w => {
    const remaining = Math.round(Math.min(100, Math.max(0, w.remaining)))
    return { label: w.label || '', used: 100 - remaining, remaining, resetsAt: w.resetsAt }
  })
  if (windows.length) {
    const used = Math.max(...windows.map(w => w.used))
    return { kind: 'percent' as const, used, tone: used >= 95 ? 'danger' as const : 'normal' as const, windows, notice }
  }
  const balances = (provider?.balances || []).filter(hasBalance)
  const primary = balances.find(b => b.currency === 'CNY') || balances[0]
  if (primary) {
    return {
      kind: 'balance' as const,
      text: (primary.currency === 'CNY' ? '¥' : '$') + primary.remaining,
      unavailable: provider?.available === false,
      balances,
      notice,
    }
  }
  if (provider?.pending) return { kind: 'pending' as const, notice: '' as const }
  return { kind: 'warning' as const, notice }
}
