export interface PerceptionConfig {
  sampleIntervalMs: number
  analysisIntervalMs: number
  rawTtlMs: number
  summaryTtlMs: number
  cleanupIntervalMs: number
  sampleStaleMs: number
  analysisStaleMs: number
  maxGapMs: number
  clockToleranceMs: number
}

export type PerceptionConfigOverrides = Partial<PerceptionConfig>

const CONFIG_KEYS: readonly (keyof PerceptionConfig)[] = [
  'sampleIntervalMs',
  'analysisIntervalMs',
  'rawTtlMs',
  'summaryTtlMs',
  'cleanupIntervalMs',
  'sampleStaleMs',
  'analysisStaleMs',
  'maxGapMs',
  'clockToleranceMs',
]

export const DEFAULT_CONFIG: Readonly<PerceptionConfig> = Object.freeze({
  sampleIntervalMs: 5000,
  analysisIntervalMs: 30000,
  rawTtlMs: 3600000,
  summaryTtlMs: 7 * 86400000,
  cleanupIntervalMs: 300000,
  sampleStaleMs: 20000,
  analysisStaleMs: 90000,
  maxGapMs: 10000,
  clockToleranceMs: 1000,
})

export function resolveConfig(overrides?: PerceptionConfigOverrides): Readonly<PerceptionConfig> {
  if (overrides === undefined) return DEFAULT_CONFIG
  const config: PerceptionConfig = { ...DEFAULT_CONFIG, ...overrides }
  for (let i = 0; i < CONFIG_KEYS.length; i++) {
    const key = CONFIG_KEYS[i]
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0) {
      throw new TypeError(`Invalid perception configuration: ${key}`)
    }
  }
  if (config.rawTtlMs < 15 * 60000 + config.analysisIntervalMs) {
    throw new RangeError('rawTtlMs must retain the 15 minute window plus one analysis period')
  }
  return Object.freeze(config)
}
