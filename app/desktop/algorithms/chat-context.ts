export interface ContextBudgetDefaults {
  readonly defaultWindow: number
  readonly reserveTokens: number
  readonly keepRecentTokens: number
}

export interface ContextProviderLike {
  readonly contextWindow?: number | null
}

export interface ContextBudget {
  readonly threshold: number
  readonly recent: number
}

export interface ContextUsageSample {
  readonly tokens: number
  readonly estimate: number
}

export interface RoleEntry {
  readonly role: string
}

const NON_ASCII_RE = /[^\x00-\x7f]/

// Fallback estimate for providers that do not include usage in streaming responses.
// Count non-ASCII text separately so Chinese and JSON tooling are both represented.
export function estimateTokens(value: unknown): number {
  const payload = JSON.stringify(value)
  if (!NON_ASCII_RE.test(payload)) return Math.ceil(payload.length / 4)
  let ascii = 0
  let nonAsciiBytes = 0
  for (let i = 0, len = payload.length; i < len; i += 1) {
    const code = payload.charCodeAt(i)
    if (code <= 0x7f) {
      ascii += 1
    } else if (code <= 0x7ff) {
      nonAsciiBytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = payload.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        nonAsciiBytes += 4
        i += 1
      } else {
        nonAsciiBytes += 3
      }
    } else {
      nonAsciiBytes += 3
    }
  }
  return Math.ceil(ascii / 4 + nonAsciiBytes / 3)
}

export function contextBudget(provider: ContextProviderLike, defaults: ContextBudgetDefaults): ContextBudget {
  const rawWindow = provider.contextWindow
  const window = typeof rawWindow === 'number' && Number.isSafeInteger(rawWindow) && rawWindow > 0
    ? rawWindow
    : defaults.defaultWindow
  const reserve = Math.min(defaults.reserveTokens, Math.ceil(window / 4))
  return { threshold: window - reserve, recent: Math.min(defaults.keepRecentTokens, Math.floor(window / 4)) }
}

export function reachesBudget(
  messages: unknown,
  tools: unknown,
  budget: ContextBudget,
  sample: ContextUsageSample | null | undefined,
): boolean {
  const estimate = estimateTokens({ messages, tools })
  const used = sample ? sample.tokens + estimate - sample.estimate : estimate
  return used >= budget.threshold
}

// Return a whole-turn boundary. Never keep an orphaned tool response.
export function prefixLength(entries: readonly RoleEntry[], recent: number): number {
  let cost = 0
  let cut = entries.length
  for (let i = entries.length - 1; i > 0; i -= 1) {
    cost += estimateTokens(entries[i])
    if (cost > recent) break
    if (entries[i]!.role === 'user') cut = i
  }
  return cut
}
