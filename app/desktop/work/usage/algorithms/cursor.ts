// Adapted from T3 Code provider-cursor/accountUsage.ts. A billed event has
// no unique id. Drop identical page boundaries only when the total proves
// an overlap; repeated identical charges within a page are legitimate.
import type { UsageRecord, UsageTokenTotals } from './pricing.ts'

export interface CursorTokenUsage {
  inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokens?: number; totalCents?: number | null
}
export interface CursorUsageEvent {
  timestamp?: string | number | null; tokenUsage?: CursorTokenUsage | null; model?: unknown; conversationId?: string | null
}

const isNonNegSafeInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

export function cursorEvents(
  pages: readonly (readonly CursorUsageEvent[])[], count: number | null | undefined,
  scope: string, since: number, until: number,
): UsageRecord[] {
  const length = pages.reduce((n, page) => n + page.length, 0)
  let excess = length - (count ?? length), previous: readonly CursorUsageEvent[] = []
  if (excess < 0) throw new Error()
  const rows: UsageRecord[] = []
  for (const page of pages) {
    const prevLen = previous.length, maxSkip = Math.min(excess, prevLen, page.length)
    let skip = maxSkip
    if (skip > 0) {
      const prevJson: (string | undefined | null)[] = new Array(maxSkip).fill(null)
      const pageJson: (string | undefined | null)[] = new Array(maxSkip).fill(null)
      while (skip > 0) {
        const offset = maxSkip - skip
        let matched = true
        for (let i = 0; i < skip; i++) {
          let left = pageJson[i]
          if (left === null) pageJson[i] = left = JSON.stringify(page[i])
          let right = prevJson[offset + i]
          if (right === null) prevJson[offset + i] = right = JSON.stringify(previous[prevLen - skip + i])
          if (left !== right) { matched = false; break }
        }
        if (matched) break
        skip--
      }
    }
    excess -= skip; previous = page
    for (let i = skip; i < page.length; i++) {
      const event = page[i], timestampMs = Number(event.timestamp), usage = event.tokenUsage, model = event.model
      if (!usage || timestampMs < since || timestampMs > until) continue
      if (!Number.isFinite(timestampMs) || typeof model !== 'string' || !model) throw new Error()
      const totals: UsageTokenTotals = {
        uncachedInputTokens: usage.inputTokens ?? 0, cachedInputTokens: usage.cacheReadTokens ?? 0,
        cacheCreationTokens: usage.cacheWriteTokens ?? 0, outputTokens: usage.outputTokens ?? 0, reasoningTokens: 0,
      }
      if (!isNonNegSafeInt(totals.uncachedInputTokens) || !isNonNegSafeInt(totals.cachedInputTokens) ||
          !isNonNegSafeInt(totals.cacheCreationTokens) || !isNonNegSafeInt(totals.outputTokens)) throw new Error()
      const name = model.replace(/^cursor-/, '').replace(/(?:-thinking)?(?:-(?:none|minimal|low|medium|high|xhigh|max))?(?:-fast)?$/, '')
      rows.push({
        model, rateModel: name.startsWith('grok-') ? 'xai/' + name : name, timestampMs, totals,
        sessionId: event.conversationId || '', speed: 'standard',
        reportedCostUsd: typeof usage.totalCents === 'number' && Number.isFinite(usage.totalCents) ? usage.totalCents / 100 : null,
        dedupeKey: scope + ':' + timestampMs + ':' + rows.length,
      })
    }
  }
  if (excess) throw new Error()
  return rows
}
