import { createOverrideRateTable, createUsagePricer, lookupRate } from './pricing.ts'
import type { PriceAccumulator, PriceOverride, RateTable, UsageRecord, UsageTokenTotals } from './pricing.ts'
import { monitorEvidenceDigest } from './monitor-evidence.ts'

export interface SummarySource { id: string; driver: string; records: readonly UsageRecord[] }
export interface SummaryOptions { days: number; now: number; prices: Record<string, PriceOverride> }
export interface SummaryRow extends PriceAccumulator {
  id: string; model: string; time: number; sessions: number[]; requests: number
  input: number; cached: number; writes: number; output: number; reasoning: number; total: number
}
export interface UsageSummary { rows: SummaryRow[]; prices: Record<string, number[] | null>; since: number; now: number }

const MODEL_NAME_PATTERN = /^[\w. /:@+-]{1,160}$/
const isNonNegSafeInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

function isValidTotals(t: UsageTokenTotals): boolean {
  if (!isNonNegSafeInt(t.uncachedInputTokens) || !isNonNegSafeInt(t.cachedInputTokens) ||
      !isNonNegSafeInt(t.cacheCreationTokens) || !isNonNegSafeInt(t.outputTokens) ||
      !isNonNegSafeInt(t.reasoningTokens)) return false
  let count = 0
  for (const key in t) if (Object.hasOwn(t, key) && ++count > 5) return Object.values(t).every(isNonNegSafeInt)
  return true
}

// One DSH assistant/message carries one request. The four buckets are disjoint.
export function deepseekRecord(line: string, sessionId: string): UsageRecord[] {
  const parsed: unknown = JSON.parse(line)
  if (!isRecord(parsed)) return []
  const { type, data, time, seq } = parsed
  if (!isRecord(data)) return []
  const u = data['usage'], message = data['message']
  if (!isRecord(u) || !isRecord(message)) return []
  const source = message['source']
  if (type !== 'assistant/message' || typeof time !== 'number' || !Number.isFinite(time) ||
      !isRecord(source) || typeof source['model'] !== 'string' || !source['model']) return []
  const uncachedInputTokens = u['inputTokens'], cachedInputTokens = u['cacheReadTokens'] ?? 0
  const cacheCreationTokens = u['cacheWriteTokens'] ?? 0, outputTokens = u['outputTokens']
  const readReported = isNonNegSafeInt(u['cacheReadTokens'])
  const writeReported = isNonNegSafeInt(u['cacheWriteTokens'])
  if (!isNonNegSafeInt(uncachedInputTokens) || !isNonNegSafeInt(cachedInputTokens) ||
      !isNonNegSafeInt(cacheCreationTokens) || !isNonNegSafeInt(outputTokens)) return []
  const messageId = message['id'], requestIdentity = typeof messageId === 'string' && messageId ? messageId
    : Number.isInteger(seq) ? String(seq) : String(time)
  return [{
    sessionId, timestampMs: time, model: source['model'], speed: 'standard', reportedCostUsd: null,
    totals: { uncachedInputTokens, cachedInputTokens, cacheCreationTokens, outputTokens, reasoningTokens: 0 },
    dedupeKey: typeof messageId === 'string' && messageId ? messageId : Number.isInteger(seq) ? sessionId + ':' + seq : null,
    monitor: { requestDigest: monitorEvidenceDigest('dsh-request', sessionId, requestIdentity),
      inputReported: readReported && writeReported, readReported, writeReported, outputReported: true },
  }]
}

export function usageStart(now: number, days: number): number {
  if (days === 0) return 0
  const d = new Date(now)
  d.setMinutes(0, 0, 0)
  if (days === 1) return +d - 23 * 3600000
  d.setHours(0)
  d.setDate(d.getDate() - days + 1)
  return +d
}

// Keep raw paths, session ids, request ids and message content behind the work host.
export function summarize(sources: readonly SummarySource[], { days, now, prices }: SummaryOptions, rates: RateTable): UsageSummary {
  const since = usageStart(now, days), overrides = createOverrideRateTable(prices), addPrice = createUsagePricer(rates, overrides)
  const rows: SummaryRow[] = [], byId = new Map<string, Map<string, Map<number, { row: SummaryRow; sessionSet: Set<number> }>>>()
  const sessions = new Map<string, number>(), seen = new Set<string>(), models = new Map<string, number[] | null>()
  const validModels = new Map<string, string>(), bucketCache = new Map<number, number>(), hourly = days === 1
  let lastQuarter = -1, lastBucket = 0
  const bucketOf = (timestampMs: number): number => {
    if (timestampMs >= 0) {
      const quarter = Math.floor(timestampMs / 900000)
      if (quarter === lastQuarter) return lastBucket
      let bucket = bucketCache.get(quarter)
      if (bucket === undefined) {
        const d = new Date(timestampMs)
        d.setMinutes(0, 0, 0)
        if (!hourly) d.setHours(0)
        bucket = +d
        bucketCache.set(quarter, bucket)
      }
      lastQuarter = quarter; lastBucket = bucket
      return bucket
    }
    const d = new Date(timestampMs)
    d.setMinutes(0, 0, 0)
    if (!hourly) d.setHours(0)
    return +d
  }
  for (const { id, driver, records } of sources) {
    let byModel = byId.get(id)
    for (const record of records) {
      const { timestampMs, totals: t, sessionId, dedupeKey } = record
      if (!Number.isFinite(timestampMs) || timestampMs < since || timestampMs > now || !isValidTotals(t)) continue
      if (dedupeKey) {
        const key = driver + ':' + dedupeKey
        if (seen.has(key)) continue
        seen.add(key)
      }
      let model = '未知模型'
      if (typeof record.model === 'string') {
        const checked = validModels.get(record.model)
        if (checked !== undefined) model = checked
        else validModels.set(record.model, model = MODEL_NAME_PATTERN.test(record.model) ? record.model : '未知模型')
      }
      const time = bucketOf(timestampMs)
      if (byModel === undefined) { byModel = new Map(); byId.set(id, byModel) }
      let byTime = byModel.get(model)
      if (byTime === undefined) { byTime = new Map(); byModel.set(model, byTime) }
      let entry = byTime.get(time)
      if (entry === undefined) {
        const row: SummaryRow = { id, model, time, sessions: [], requests: 0, unpriced: 0, reported: 0,
          input: 0, cached: 0, writes: 0, output: 0, reasoning: 0, total: 0, cost: 0, savings: 0,
          inputCost: 0, readCost: 0, writeCost: 0, outputCost: 0, premium: 0 }
        entry = { row, sessionSet: new Set() }
        byTime.set(time, entry)
        rows.push(row)
      }
      const { row, sessionSet } = entry
      const sessionKey = driver + ':' + sessionId
      let sessionIndex = sessions.get(sessionKey)
      if (sessionIndex === undefined) { sessionIndex = sessions.size; sessions.set(sessionKey, sessionIndex) }
      if (!sessionSet.has(sessionIndex)) { sessionSet.add(sessionIndex); row.sessions.push(sessionIndex) }
      if (!models.has(model)) {
        const r = lookupRate(rates, record.rateModel || model)
        models.set(model, r ? [r.inputCostPerToken, r.cacheReadCostPerToken, r.cacheCreationCostPerToken, r.outputCostPerToken].map(n => +(n * 1e6).toFixed(7)) : null)
      }
      row.requests++
      row.input += t.uncachedInputTokens
      row.cached += t.cachedInputTokens
      row.writes += t.cacheCreationTokens
      row.output += t.outputTokens
      row.reasoning += t.reasoningTokens
      row.total += t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens
      addPrice(record, row)
    }
  }
  return { rows, prices: Object.fromEntries(models), since, now }
}
