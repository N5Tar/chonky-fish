// Adapted from T3 Code bc0f04d (MIT), see app/desktop/ui/work/T3-LICENSE.txt.
import type { UsageRecord, UsageTokenTotals } from './pricing.ts'

interface RawGrokTotals {
  inputTokens: number; outputTokens: number; cachedReadTokens: number
  cacheCreationTokens: number; reasoningTokens: number; costUsdTicks: number | null
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const tokenCount = (n: unknown): number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0
const totalTokens = (t: UsageTokenTotals): number =>
  t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens

export const GROK_COST_USD_TICKS_PER_DOLLAR = 1e10
const grokCostTicksToUsd = (ticks: number | null): number | null =>
  ticks === null || !Number.isFinite(ticks) || ticks < 0 ? null : ticks / GROK_COST_USD_TICKS_PER_DOLLAR

function readGrokUsageTotals(value: unknown): RawGrokTotals | null {
  if (!isRecord(value)) return null
  const cost = value['costUsdTicks']
  return {
    inputTokens: tokenCount(value['inputTokens']), outputTokens: tokenCount(value['outputTokens']),
    cachedReadTokens: tokenCount(value['cachedReadTokens']), cacheCreationTokens: tokenCount(value['cacheCreationTokens']),
    reasoningTokens: tokenCount(value['reasoningTokens']),
    costUsdTicks: typeof cost === 'number' && Number.isFinite(cost) ? cost : null,
  }
}

function grokTotalsToUsage(totals: RawGrokTotals): UsageTokenTotals {
  const cachedInputTokens = totals.cachedReadTokens, cacheCreationTokens = totals.cacheCreationTokens
  const outputTokens = totals.outputTokens
  return {
    uncachedInputTokens: Math.max(0, totals.inputTokens - cachedInputTokens - cacheCreationTokens),
    cachedInputTokens, cacheCreationTokens, outputTokens, reasoningTokens: Math.min(outputTokens, totals.reasoningTokens),
  }
}

export function parseGrokLine(line: string): UsageRecord[] {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return [] }
  return parseGrokRecord(parsed)
}

function parseGrokRecord(parsed: unknown): UsageRecord[] {
  if (!isRecord(parsed)) return []
  const params = parsed['params']
  if (!isRecord(params)) return []
  const update = params['update']
  if (!isRecord(update) || update['sessionUpdate'] !== 'turn_completed') return []
  const usage = update['usage']
  if (!isRecord(usage)) return []
  const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : ''
  const promptId = typeof update['prompt_id'] === 'string' ? update['prompt_id'] : null
  const meta = params['_meta']
  let timestampMs: number | null = null
  if (isRecord(meta)) {
    const agentTs = meta['agentTimestampMs']
    if (typeof agentTs === 'number' && Number.isFinite(agentTs)) timestampMs = agentTs
  }
  if (timestampMs === null) {
    const ts = parsed['timestamp']
    if (typeof ts === 'number' && Number.isFinite(ts)) timestampMs = ts > 1e12 ? ts : ts * 1e3
  }
  if (timestampMs === null) return []
  const topLevel = readGrokUsageTotals(usage)
  if (topLevel === null) return []
  const modelUsage = usage['modelUsage']
  if (isRecord(modelUsage)) {
    const entries: { model: string; costUsd: number | null; totals: UsageTokenTotals; tokens: number }[] = []
    let usedTickedCostUsd = 0, untickedTokenDenominator = 0
    for (const model in modelUsage) {
      if (!model.length || !Object.hasOwn(modelUsage, model)) continue
      const rawTotals = readGrokUsageTotals(modelUsage[model])
      if (rawTotals === null) continue
      const totals = grokTotalsToUsage(rawTotals), tokens = totalTokens(totals)
      const costUsd = grokCostTicksToUsd(rawTotals.costUsdTicks)
      entries.push({ model, costUsd, totals, tokens })
      if (tokens === 0) continue
      if (rawTotals.costUsdTicks !== null) usedTickedCostUsd += costUsd ?? 0
      else untickedTokenDenominator += tokens
    }
    if (entries.length > 0) {
      const topCostUsd = grokCostTicksToUsd(topLevel.costUsdTicks)
      const remainingCostUsd = topCostUsd === null ? null : Math.max(0, topCostUsd - usedTickedCostUsd)
      const results: UsageRecord[] = []
      for (const entry of entries) {
        if (entry.tokens === 0) continue
        let reportedCostUsd = entry.costUsd
        if (reportedCostUsd === null && remainingCostUsd !== null && untickedTokenDenominator > 0) {
          reportedCostUsd = remainingCostUsd * (entry.tokens / untickedTokenDenominator)
        }
        results.push({
          provider: 'grok', timestampMs, model: entry.model, sessionId, totals: entry.totals, reportedCostUsd,
          speed: 'standard', dedupeKey: promptId === null ? null : `${sessionId}:${promptId}:${timestampMs}:${entry.model}`,
        })
      }
      return results
    }
  }
  const totals = grokTotalsToUsage(topLevel)
  if (totalTokens(totals) === 0) return []
  return [{
    provider: 'grok', timestampMs, model: 'grok', sessionId, totals,
    reportedCostUsd: grokCostTicksToUsd(topLevel.costUsdTicks), speed: 'standard',
    // No prompt id means we cannot tell two same-second updates apart.
    dedupeKey: promptId === null ? null : `${sessionId}:${promptId}:${timestampMs}:grok`,
  }]
}
