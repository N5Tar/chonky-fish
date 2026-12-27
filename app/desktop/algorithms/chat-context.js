// Fallback estimate for providers that do not include usage in streaming responses.
// Count non-ASCII text separately so Chinese and JSON tooling are both represented.
export function estimateTokens(value) {
  const payload = JSON.stringify(value)
  const ascii = payload.replace(/[^\x00-\x7f]/g, '').length
  return Math.ceil(ascii / 4 + (Buffer.byteLength(payload) - ascii) / 3)
}

export function contextBudget(provider, defaults) {
  const window = Number.isSafeInteger(provider.contextWindow) && provider.contextWindow > 0
    ? provider.contextWindow : defaults.defaultWindow
  const reserve = Math.min(defaults.reserveTokens, Math.ceil(window / 4))
  return { threshold: window - reserve, recent: Math.min(defaults.keepRecentTokens, Math.floor(window / 4)) }
}

export function reachesBudget(messages, tools, budget, sample) {
  const estimate = estimateTokens({ messages, tools })
  const used = sample ? sample.tokens + estimate - sample.estimate : estimate
  return used >= budget.threshold
}

// Return a whole-turn boundary. Never keep an orphaned tool response.
export function prefixLength(entries, recent) {
  let cost = 0, cut = entries.length
  for (let i = entries.length - 1; i > 0; i--) {
    cost += estimateTokens(entries[i])
    if (cost > recent) break
    if (entries[i].role === 'user') cut = i
  }
  return cut
}
