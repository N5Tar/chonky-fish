const PRICE_FIELDS = ['inputCostPerMillionTokens', 'outputCostPerMillionTokens', 'cacheReadCostPerMillionTokens', 'cacheWriteCostPerMillionTokens'] as const

export type ValidPriceOverride = Record<(typeof PRICE_FIELDS)[number], number>
export type PriceOverrides = Record<string, ValidPriceOverride>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function validPrices(prices: unknown, maxNameChars: number): prices is PriceOverrides {
  if (!isRecord(prices)) return false
  return Object.entries(prices).every(([key, value]) => key.length <= maxNameChars && isRecord(value) &&
    PRICE_FIELDS.every(field => {
      const n = value[field]
      return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1e9
    }))
}
