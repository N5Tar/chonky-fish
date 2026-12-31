export interface QuotaWindow { label: string; remaining: number; resetsAt: number | undefined; minutes: number | undefined }
export interface PrepaidBalance { currency: 'CNY' | 'USD'; remaining: string; gift: string; paid: string }
export interface PrepaidResult { available: boolean; balances: PrepaidBalance[] }
export interface QuotaNotice { notice: string }
export type QuotaResult = { windows: QuotaWindow[] } | PrepaidResult | QuotaNotice

const clean = (s: unknown): string => typeof s === 'string' && s.length < 130 ? s.trim() : ''
const timestamp = (v: unknown): number | undefined =>
  typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? Date.parse(v) || undefined : undefined
const PERIOD: Readonly<Record<string, string | undefined>> = { weekly: '每周', monthly: '每月', daily: '每天', hourly: '每小时', five_hour: '5 小时' }
const AGY_MINUTES: Readonly<Record<string, number | undefined>> = { weekly: 10080, daily: 1440, five_hour: 300 }
const CURSOR_LABELS = [['totalPercentUsed', '总体'], ['autoPercentUsed', 'Cursor 模型'], ['apiPercentUsed', '其他模型']] as const
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object'
const readRecord = (v: unknown): Record<string, unknown> => { if (!isRecord(v)) throw new TypeError('Invalid limits payload'); return v }

function window(label: string, used: unknown, reset: unknown, minutes: number | undefined): QuotaWindow[] {
  if (typeof used !== 'number' || !Number.isFinite(used)) return []
  return [{
    label, remaining: Math.max(0, Math.min(100, 100 - used)), resetsAt: timestamp(reset),
    minutes: typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes : undefined,
  }]
}

export function agyLimits(result: unknown): QuotaWindow[] {
  const root = readRecord(result)
  const command = isRecord(root['command']) ? root['command'] : undefined
  const data = isRecord(command?.['data']) ? command['data'] : undefined
  const groups = Array.isArray(data?.['groups']) ? data['groups'] : []
  return groups.flatMap(rawGroup => {
    const group = isRecord(rawGroup) ? rawGroup : undefined
    return (Array.isArray(group?.['buckets']) ? group['buckets'] : []).flatMap(rawBucket => {
      const b = isRecord(rawBucket) ? rawBucket : undefined, remaining = b?.['remaining_fraction']
      if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return []
      const key = typeof b?.['window'] === 'string' ? b['window'] : ''
      const name = PERIOD[key] || clean(b?.['name']) || clean(b?.['window'])
      return window([clean(group?.['name']), name].filter(Boolean).join(' · '), (1 - remaining) * 100, b?.['reset_time'], AGY_MINUTES[key])
    })
  })
}

export function codexLimits(result: unknown): QuotaWindow[] {
  const root = readRecord(result)
  const byId = isRecord(root['rateLimitsByLimitId']) ? Object.values(root['rateLimitsByLimitId']) : []
  return (byId.length ? byId : [root['rateLimits']]).flatMap(rawLimit => {
    const limit = isRecord(rawLimit) ? rawLimit : undefined
    return [limit?.['primary'], limit?.['secondary']].flatMap((part, i) => {
      if (!isRecord(part)) return []
      const n = typeof part['windowDurationMins'] === 'number' ? part['windowDurationMins'] : undefined
      const name = n === 10080 ? '每周' : n === 1440 ? '每天' : n && n % 60 === 0 ? n / 60 + ' 小时' : n ? n + ' 分钟' : i ? '次要限制' : '主要限制'
      return window([clean(limit?.['limitName']), name].filter(Boolean).join(' · '), part['usedPercent'], part['resetsAt'], n)
    })
  })
}

export function cursorLimits(input: unknown): QuotaWindow[] {
  const { billingCycleStart, billingCycleEnd, planUsage: rawPlan } = readRecord(input)
  const planUsage = isRecord(rawPlan) ? rawPlan : undefined
  const end = Number(billingCycleEnd), start = Number(billingCycleStart)
  const minutes = start > 0 && end > start ? Math.round((end - start) / 60000) : undefined
  const entries = CURSOR_LABELS.filter(([id]) => { const v = planUsage?.[id]; return typeof v === 'number' && Number.isFinite(v) })
  if (entries.length === 2 && entries[1][0] === 'autoPercentUsed' && planUsage?.['totalPercentUsed'] === planUsage?.['autoPercentUsed']) entries.pop()
  return entries.flatMap(([id, label]) =>
    window(entries.length === 1 && id === 'totalPercentUsed' ? '' : label, planUsage?.[id], end > 0 ? end : undefined, minutes))
}

export function grokLimits(result: unknown): QuotaWindow[] {
  const root = isRecord(result) ? result : undefined
  const config = isRecord(root?.['config']) ? root['config'] : root
  const p = isRecord(config?.['currentPeriod']) ? config['currentPeriod'] : undefined
  const type = clean(p?.['type']).replace(/^USAGE_PERIOD_TYPE_/, '').toLowerCase()
  const end = timestamp(p?.['end']), start = timestamp(p?.['start'])
  const minutes = end !== undefined && start !== undefined ? (end - start) / 60000 : NaN
  const missingZero = (type === 'weekly' || type === 'monthly') && minutes > 0
  return window(PERIOD[type] || 'Grok 额度', config?.['creditUsagePercent'] ?? (missingZero ? 0 : undefined), p?.['end'], minutes)
}

const isAmount = (x: unknown): x is string => typeof x === 'string' && /^-?\d+(\.\d+)?$/.test(x) && Number.isFinite(+x)
const isCurrency = (x: unknown): x is 'CNY' | 'USD' => x === 'CNY' || x === 'USD'
export function prepaid(result: unknown): PrepaidResult {
  const root = readRecord(result)
  if (!Array.isArray(root['balance_infos'])) throw new TypeError('Invalid prepaid balance_infos')
  const balances: PrepaidBalance[] = []
  for (const v of root['balance_infos']) {
    if (isRecord(v) && isCurrency(v['currency']) && isAmount(v['total_balance']) &&
        isAmount(v['granted_balance']) && isAmount(v['topped_up_balance'])) {
      balances.push({ currency: v['currency'], remaining: v['total_balance'], gift: v['granted_balance'], paid: v['topped_up_balance'] })
    }
  }
  if (!balances.length) throw new Error()
  return { available: root['is_available'] === true, balances }
}

export const usedPercent = (windows: readonly QuotaWindow[] | undefined): number[] | undefined =>
  windows?.map(item => 100 - item.remaining)
