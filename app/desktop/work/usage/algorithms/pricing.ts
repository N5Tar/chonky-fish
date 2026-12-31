// Adapted from T3 Code bc0f04d (MIT), see app/desktop/ui/work/T3-LICENSE.txt.
export type UsageSpeed = 'standard' | 'fast' | 'ultrafast'
export type UsageTokenTotals = {
  uncachedInputTokens: number; cachedInputTokens: number; cacheCreationTokens: number
  outputTokens: number; reasoningTokens: number
}
export interface UsageMonitorEvidence {
  readonly requestDigest: string
  readonly turnDigest?: string
  readonly inputReported: boolean
  readonly readReported: boolean
  readonly writeReported: boolean
  readonly outputReported: boolean
}
export interface UsageRecord {
  provider?: string; sessionId: string; timestampMs: number; model: string; rateModel?: string
  totals: UsageTokenTotals; reportedCostUsd: number | null; speed: UsageSpeed; dedupeKey: string | null
  cacheCreation1hTokens?: number; unresolvedServiceTierTurnId?: string; monitor?: UsageMonitorEvidence
}
export interface PriceOverride {
  inputCostPerMillionTokens: number; outputCostPerMillionTokens: number
  cacheReadCostPerMillionTokens?: number; cacheWriteCostPerMillionTokens?: number
}
export interface TokenRates {
  inputCostPerToken: number; outputCostPerToken: number; cacheReadCostPerToken: number
  cacheCreationCostPerToken: number; cacheCreation1hCostPerToken: number
}
export interface SpeedRates extends TokenRates { fast: TokenRates | null; ultrafast: TokenRates | null }
export interface ContextTier { thresholdTokens: number; rate: SpeedRates }
export interface ModelRate extends SpeedRates { contextTiers: ContextTier[] }
export type RateTable = Map<string, ModelRate>
export interface CostByCategory { input: number; cacheRead: number; cacheWrite: number; output: number }
export type CostSource = 'unpriced' | 'providerReported' | 'modelPriced'
export interface PricedUsage {
  costUsd: number; costSource: CostSource; categoryCostUsd: CostByCategory | null; speedPremiumUsd: number
}
export interface PriceAccumulator {
  unpriced: number; reported: number; cost: number; savings: number
  inputCost: number; readCost: number; writeCost: number; outputCost: number; premium: number
}

type RawRecord = Record<string, unknown>
type RateCacheField = 'cacheReadCostPerToken' | 'cacheCreationCostPerToken' | 'cacheCreation1hCostPerToken'
const isRecord = (value: unknown): value is RawRecord => typeof value === 'object' && value !== null
const finiteNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null

export function createOverrideRateTable(overrides: Record<string, PriceOverride>): RateTable {
  return new Map(Object.entries(overrides).map(([model, prices]) => {
    const cacheCreationCostPerToken = (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1e6
    return [model.trim(), {
      inputCostPerToken: prices.inputCostPerMillionTokens / 1e6,
      outputCostPerToken: prices.outputCostPerMillionTokens / 1e6,
      cacheReadCostPerToken: (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1e6,
      cacheCreationCostPerToken, cacheCreation1hCostPerToken: cacheCreationCostPerToken,
      fast: null, ultrafast: null, contextTiers: [],
    }]
  }))
}

function readTokenRates(entry: RawRecord, suffix: string, standard?: TokenRates, outputFallback?: number): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`])
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null
  if (input === null || output === null) return null
  const cacheRate = (name: string, field: RateCacheField, fallback = input): number =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0 ? (standard[field] / standard.inputCostPerToken) * input : fallback)
  const cacheCreationCostPerToken = cacheRate('cache_creation_input_token_cost', 'cacheCreationCostPerToken')
  return {
    inputCostPerToken: input, outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate('cache_read_input_token_cost', 'cacheReadCostPerToken'),
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: cacheRate('cache_creation_input_token_cost_above_1hr', 'cacheCreation1hCostPerToken', cacheCreationCostPerToken),
  }
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
  }
}

function fastMultiplier(entry: RawRecord): number | null {
  const specific = entry['provider_specific_entry']
  if (!isRecord(specific)) return null
  const fast = finiteNumber(specific['fast'])
  return fast !== null && fast > 0 ? fast : null
}

function readSpeedRates(entry: RawRecord, standard: TokenRates, suffix = ''): SpeedRates {
  const multiple = fastMultiplier(entry)
  return {
    ...standard,
    fast: multiple === null ? readTokenRates(entry, `${suffix}_priority`, standard) : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  }
}

const CONTEXT_TIER_PREFIX = 'input_cost_per_token_above_'
const CONTEXT_TIER_INPUT_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/
function readContextTiers(entry: RawRecord, base: TokenRates): ContextTier[] {
  let thresholds: Set<string> | null = null
  for (const key in entry) {
    if (!key.startsWith(CONTEXT_TIER_PREFIX) || !Object.hasOwn(entry, key)) continue
    const match = CONTEXT_TIER_INPUT_KEY.exec(key)
    if (match !== null) (thresholds ??= new Set()).add(match[1])
  }
  if (thresholds === null) return []
  return [...thresholds].map(threshold => {
    const suffix = `_above_${threshold}k_tokens`
    const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base
    return { thresholdTokens: Number(threshold) * 1e3, rate: readSpeedRates(entry, standard, suffix) }
  }).toSorted((a, b) => b.thresholdTokens - a.thresholdTokens)
}

const FIRST_PARTY_PROVIDERS = new Set(['anthropic', 'deepseek', 'gemini', 'meta', 'mistral', 'openai', 'xai'])
export function parseRateTable(document: unknown): RateTable {
  const table: RateTable = new Map()
  if (!isRecord(document)) return table
  for (const [name, raw] of Object.entries(document)) {
    if (!isRecord(raw)) continue
    const standard = readTokenRates(raw, '')
    if (standard === null) continue
    const key = normalizeRateKey(name)
    if (key.length === 0) continue
    table.set(key, { ...readSpeedRates(raw, standard), contextTiers: readContextTiers(raw, standard) })
  }
  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>()
  for (const [key, rate] of table) {
    const slash = key.indexOf('/')
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key)
    if (alias.length === 0 || alias === key || table.has(alias)) continue
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash))
    const held = aliasCandidates.get(alias)
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty })
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty })
    }
  }
  for (const [alias, { rate }] of aliasCandidates) if (rate !== null) table.set(alias, rate)
  return table
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b
  return a.inputCostPerToken === b.inputCostPerToken && a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken && a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
}

function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast, ultrafast = a.ultrafast ?? b.ultrafast
  if (!sameTokenRates(a, b) || !sameTokenRates(fast, b.fast ?? fast) || !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)) return null
  return { ...a, fast, ultrafast }
}

function mergeContextTiers(a: ContextTier[], b: ContextTier[]): ContextTier[] | null {
  if (a.length === 0) return b
  if (b.length === 0) return a
  if (a.length !== b.length) return null
  const merged: ContextTier[] = []
  for (const [index, tier] of a.entries()) {
    const other = b[index], rate = mergeSpeedRates(tier.rate, other.rate)
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null
    merged.push({ thresholdTokens: tier.thresholdTokens, rate })
  }
  return merged
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b), contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers)
  return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers }
}

const promptTokens = (t: UsageTokenTotals): number => t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens
const tierAt = (rate: ModelRate, totals: UsageTokenTotals): SpeedRates | undefined => {
  if (rate.contextTiers.length === 0) return undefined
  const prompt = promptTokens(totals)
  return rate.contextTiers.find(tier => prompt > tier.thresholdTokens)?.rate
}
const ratesFromTier = (rate: ModelRate, tier: SpeedRates | undefined, speed: UsageSpeed): TokenRates =>
  speed === 'standard' ? tier ?? rate : tier?.[speed] ?? rate[speed] ?? tier ?? rate

const normalizeRateKey = (model: string): string => model.trim().toLowerCase()
const bareModelName = (key: string): string => { const s = key.lastIndexOf('/'); return s === -1 ? key : key.slice(s + 1) }
const bedrockBaseModelName = (key: string): string => key.startsWith('anthropic.') ? key.slice('anthropic.'.length) : key
const stripVariantSuffix = (key: string): string => { const b = key.indexOf('['); return b === -1 ? key : key.slice(0, b) }
const UNPRICEABLE_MODELS = new Set(['<synthetic>', 'synthetic', 'opus', 'sonnet', 'haiku', 'fable'])

const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>()
function rateCache(table: RateTable): Map<string, ModelRate | null> {
  let resolved = resolvedRates.get(table)
  if (resolved === undefined) { resolved = new Map(); resolvedRates.set(table, resolved) }
  return resolved
}
function lookupCached(table: RateTable, resolved: Map<string, ModelRate | null>, model: string): ModelRate | null {
  let rate = resolved.get(model)
  if (rate === undefined) { rate = resolveRate(table, model); resolved.set(model, rate) }
  return rate
}
export function lookupRate(table: RateTable, model: string): ModelRate | null {
  return lookupCached(table, rateCache(table), model)
}
export function isUnlistedModel(table: RateTable, model: string): boolean {
  const bareName = bareModelName(stripVariantSuffix(normalizeRateKey(model)))
  return bareName.length > 0 && !UNPRICEABLE_MODELS.has(bareName) && lookupRate(table, model) === null
}
function resolveRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model))
  const bareName = bareModelName(key)
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null
  return table.get(key) ?? null
}
function recordRate(table: RateTable, resolved: Map<string, ModelRate | null>, record: UsageRecord): ModelRate | null {
  const rate = record.rateModel === undefined ? null : lookupCached(table, resolved, record.rateModel)
  return rate ?? lookupCached(table, resolved, record.model)
}

function categoryCost(record: UsageRecord, rates: TokenRates): [number, number, number, number] {
  const t = record.totals
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, t.cacheCreationTokens)
  return [
    t.uncachedInputTokens * rates.inputCostPerToken,
    t.cachedInputTokens * rates.cacheReadCostPerToken,
    (t.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken + oneHour * rates.cacheCreation1hCostPerToken,
    t.outputTokens * rates.outputCostPerToken,
  ]
}
const unsplit = (costUsd: number, costSource: CostSource): PricedUsage => ({
  costUsd, costSource, categoryCostUsd: null, speedPremiumUsd: 0,
})

export function priceUsage(table: RateTable, record: UsageRecord, overrides?: RateTable): PricedUsage {
  const override = overrides && overrides.size > 0 ? overrides.get(record.model.trim()) : undefined
  const reported = override === undefined && record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd)
    ? record.reportedCostUsd : null
  const rate = override ?? recordRate(table, rateCache(table), record)
  if (rate === null) return reported === null ? unsplit(0, 'unpriced') : unsplit(reported, 'providerReported')
  const tier = tierAt(rate, record.totals)
  const [input, cacheRead, cacheWrite, output] = categoryCost(record, ratesFromTier(rate, tier, record.speed))
  const listCostUsd = input + cacheRead + cacheWrite + output
  if (reported !== null && listCostUsd <= 0) return unsplit(reported, 'providerReported')
  let premiumUsd = 0
  if (record.speed !== 'standard') {
    const [si, sr, sw, so] = categoryCost(record, ratesFromTier(rate, tier, 'standard'))
    premiumUsd = listCostUsd - (si + sr + sw + so)
  }
  const scale = reported === null ? 1 : reported / listCostUsd
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? 'modelPriced' : 'providerReported',
    categoryCostUsd: { input: input * scale, cacheRead: cacheRead * scale, cacheWrite: cacheWrite * scale, output: output * scale },
    speedPremiumUsd: premiumUsd * scale,
  }
}

export function cacheSavingsUsd(table: RateTable, record: UsageRecord, overrides?: RateTable): number {
  const override = overrides && overrides.size > 0 ? overrides.get(record.model.trim()) : undefined
  const rate = override ?? recordRate(table, rateCache(table), record)
  if (rate === null) return 0
  const rates = ratesFromTier(rate, tierAt(rate, record.totals), record.speed)
  return record.totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken)
}

export function createUsagePricer(table: RateTable, overrides: RateTable): (record: UsageRecord, target: PriceAccumulator) => void {
  const resolved = rateCache(table), hasOverrides = overrides.size > 0
  return (record, target) => {
    const override = hasOverrides ? overrides.get(record.model.trim()) : undefined
    const reported = override === undefined && record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd)
      ? record.reportedCostUsd : null
    const rate = override ?? recordRate(table, resolved, record)
    if (rate === null) {
      if (reported === null) target.unpriced++
      else { target.reported++; target.cost += reported }
      return
    }
    const tier = tierAt(rate, record.totals)
    const rates = ratesFromTier(rate, tier, record.speed)
    const t = record.totals
    const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, t.cacheCreationTokens)
    const input = t.uncachedInputTokens * rates.inputCostPerToken
    const cacheRead = t.cachedInputTokens * rates.cacheReadCostPerToken
    const cacheWrite = (t.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken + oneHour * rates.cacheCreation1hCostPerToken
    const output = t.outputTokens * rates.outputCostPerToken
    const listCostUsd = input + cacheRead + cacheWrite + output
    target.savings += t.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken)
    if (reported !== null && listCostUsd <= 0) { target.reported++; target.cost += reported; return }
    let premiumUsd = 0
    if (record.speed !== 'standard') {
      const sr = ratesFromTier(rate, tier, 'standard')
      const stdCost = t.uncachedInputTokens * sr.inputCostPerToken + t.cachedInputTokens * sr.cacheReadCostPerToken +
        (t.cacheCreationTokens - oneHour) * sr.cacheCreationCostPerToken + oneHour * sr.cacheCreation1hCostPerToken +
        t.outputTokens * sr.outputCostPerToken
      premiumUsd = listCostUsd - stdCost
    }
    const scale = reported === null ? 1 : reported / listCostUsd
    if (reported !== null) { target.reported++; target.cost += reported }
    else target.cost += listCostUsd
    target.premium += premiumUsd * scale
    target.inputCost += input * scale
    target.readCost += cacheRead * scale
    target.writeCost += cacheWrite * scale
    target.outputCost += output * scale
  }
}
