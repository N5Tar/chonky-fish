// Adapted from T3 Code bc0f04d (MIT), see app/desktop/ui/work/T3-LICENSE.txt.
import type { UsageRecord, UsageSpeed } from './pricing.ts'
import { monitorEvidenceDigest } from './monitor-evidence.ts'

export interface CodexTokenUsage {
  input_tokens: number; cached_input_tokens: number; cache_write_input_tokens: number
  output_tokens: number; reasoning_output_tokens: number; total_tokens: number
  inputReported?: boolean; readReported?: boolean; writeReported?: boolean; outputReported?: boolean
}
interface CodexAttribution { timestampMs: number; model: string; turnId: string; speed: UsageSpeed; sawThreadSettings: boolean }
interface PendingCodexRequest extends CodexAttribution { usage: CodexTokenUsage }
export interface CodexScanState {
  model: string; speed: UsageSpeed; sessionId: string; lastUsageSignature: string | null
  lastCumulativeUsage: CodexTokenUsage | null; latestCumulativeAtMs?: number; sequenceStartSignature?: string
  requestLedgerActive?: boolean; unreportedRequests?: PendingCodexRequest[]
  malformedRecords: number; malformedRecordTimestamps?: number[]; sawSessionMeta: boolean
  modelProvider: string; turnId: string; sawThreadSettings: boolean; suppressingForkCopies: boolean; forkCopyAnchorMs: number
}

const nativeTurnDigests = new WeakMap<CodexScanState, { sessionId: string; turnId: string; digest: string }>()

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const parseTimestampMs = (v: unknown): number | null => { if (typeof v !== 'string') return null; const n = Date.parse(v); return Number.isFinite(n) ? n : null }
const isNonNegSafeInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const isCodexTokenUsage = (u: CodexTokenUsage): boolean =>
  isNonNegSafeInt(u.input_tokens) && isNonNegSafeInt(u.cached_input_tokens) && isNonNegSafeInt(u.cache_write_input_tokens) &&
  isNonNegSafeInt(u.output_tokens) && isNonNegSafeInt(u.reasoning_output_tokens) && isNonNegSafeInt(u.total_tokens) &&
  u.cached_input_tokens + u.cache_write_input_tokens <= u.input_tokens &&
  u.reasoning_output_tokens <= u.output_tokens && u.total_tokens >= u.input_tokens + u.output_tokens
const sameUsage = (a: CodexTokenUsage, b: CodexTokenUsage): boolean =>
  a.input_tokens === b.input_tokens && a.cached_input_tokens === b.cached_input_tokens &&
  a.cache_write_input_tokens === b.cache_write_input_tokens && a.output_tokens === b.output_tokens &&
  a.reasoning_output_tokens === b.reasoning_output_tokens && a.total_tokens === b.total_tokens
const usageSignature = (u: CodexTokenUsage): string =>
  `${u.input_tokens}:${u.cached_input_tokens}:${u.cache_write_input_tokens}:${u.output_tokens}:${u.reasoning_output_tokens}:${u.total_tokens}`
const subtractUsage = (a: CodexTokenUsage, b: CodexTokenUsage): CodexTokenUsage => ({
  input_tokens: a.input_tokens - b.input_tokens, cached_input_tokens: a.cached_input_tokens - b.cached_input_tokens,
  cache_write_input_tokens: a.cache_write_input_tokens - b.cache_write_input_tokens,
  output_tokens: a.output_tokens - b.output_tokens, reasoning_output_tokens: a.reasoning_output_tokens - b.reasoning_output_tokens,
  total_tokens: a.total_tokens - b.total_tokens,
  inputReported: a.inputReported === true && b.inputReported === true,
  readReported: a.readReported === true && b.readReported === true,
  writeReported: a.writeReported === true && b.writeReported === true,
  outputReported: a.outputReported === true && b.outputReported === true,
})

function readCodexTokenUsage(value: unknown): CodexTokenUsage | null {
  if (!isRecord(value) || Array.isArray(value)) return null
  const input = value['input_tokens'], output = value['output_tokens']
  if (typeof input !== 'number' || typeof output !== 'number') return null
  const cached = value['cached_input_tokens'] === undefined ? 0 : value['cached_input_tokens']
  const write = value['cache_write_input_tokens'] === undefined ? 0 : value['cache_write_input_tokens']
  const reasoning = value['reasoning_output_tokens'] === undefined ? 0 : value['reasoning_output_tokens']
  const total = value['total_tokens'] === undefined ? input + output : value['total_tokens']
  if (!isNonNegSafeInt(input) || !isNonNegSafeInt(cached) || !isNonNegSafeInt(write) ||
      !isNonNegSafeInt(output) || !isNonNegSafeInt(reasoning) || !isNonNegSafeInt(total)) return null
  const usage: CodexTokenUsage = { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write,
    output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: total,
    inputReported: true, readReported: value['cached_input_tokens'] !== undefined,
    writeReported: value['cache_write_input_tokens'] !== undefined, outputReported: true }
  return isCodexTokenUsage(usage) ? usage : null
}

const dateCodexBaseline = (state: CodexScanState, timestampMs: number): void => {
  state.latestCumulativeAtMs = Math.max(state.latestCumulativeAtMs ?? timestampMs, timestampMs)
}
function rebaseCodexUsage(state: CodexScanState, cumulative: CodexTokenUsage, timestampMs: number): void {
  state.lastCumulativeUsage = cumulative
  dateCodexBaseline(state, timestampMs)
  delete state.unreportedRequests
  if (cumulative.input_tokens + cumulative.output_tokens === 0) delete state.sequenceStartSignature
}
function advanceCodexUsage(previous: CodexTokenUsage | null, last: CodexTokenUsage): CodexTokenUsage | null {
  const usage: CodexTokenUsage = {
    input_tokens: (previous?.input_tokens ?? 0) + last.input_tokens,
    cached_input_tokens: (previous?.cached_input_tokens ?? 0) + last.cached_input_tokens,
    cache_write_input_tokens: (previous?.cache_write_input_tokens ?? 0) + last.cache_write_input_tokens,
    output_tokens: (previous?.output_tokens ?? 0) + last.output_tokens,
    reasoning_output_tokens: (previous?.reasoning_output_tokens ?? 0) + last.reasoning_output_tokens,
    total_tokens: (previous?.total_tokens ?? 0) + last.total_tokens,
  }
  return isCodexTokenUsage(usage) ? usage : null
}

function unreportedRequests(
  previous: CodexTokenUsage | null, cumulative: CodexTokenUsage, last: CodexTokenUsage, pending: PendingCodexRequest[] | undefined,
): PendingCodexRequest[] | null {
  if (previous === null || pending === undefined) return null
  let si = 0, sc = 0, sw = 0, so = 0, sr = 0, st = 0
  for (const { usage: u } of pending) {
    si += u.input_tokens; sc += u.cached_input_tokens; sw += u.cache_write_input_tokens
    so += u.output_tokens; sr += u.reasoning_output_tokens; st += u.total_tokens
  }
  if (cumulative.input_tokens - previous.input_tokens !== si || cumulative.cached_input_tokens - previous.cached_input_tokens !== sc ||
      cumulative.cache_write_input_tokens - previous.cache_write_input_tokens !== sw || cumulative.output_tokens - previous.output_tokens !== so ||
      cumulative.reasoning_output_tokens - previous.reasoning_output_tokens !== sr || cumulative.total_tokens - previous.total_tokens !== st) return null
  const final = pending.at(-1)
  if (final === undefined) return null
  const remainder = subtractUsage(final.usage, last)
  if (!isCodexTokenUsage(remainder)) return null
  return [...pending.slice(0, -1), { ...final, usage: remainder }].filter(r => r.usage.input_tokens + r.usage.output_tokens > 0)
}

function discardedRequests(pending: PendingCodexRequest[] | undefined, last: CodexTokenUsage): number {
  const final = pending?.at(-1)
  return pending === undefined || final === undefined ? 0 : pending.length - (sameUsage(final.usage, last) ? 1 : 0)
}

export const initialCodexScanState = (): CodexScanState => ({
  model: '', speed: 'standard', sessionId: '', lastUsageSignature: null, lastCumulativeUsage: null,
  malformedRecords: 0, sawSessionMeta: false, modelProvider: '', turnId: '',
  sawThreadSettings: false, suppressingForkCopies: false, forkCopyAnchorMs: 0,
})

const FORK_COPY_MAX_GAP_MS = 1e3
function isForkedSessionMeta(payload: Record<string, unknown>): boolean {
  if (typeof payload['forked_from_id'] === 'string') return true
  const source = payload['source'], subagent = isRecord(source) ? source['subagent'] : null
  const spawn = isRecord(subagent) ? subagent['thread_spawn'] : null
  return isRecord(spawn) && typeof spawn['parent_thread_id'] === 'string'
}

function isForkCopy(state: CodexScanState, timestampMs: number): boolean {
  if (!state.suppressingForkCopies) return false
  if (timestampMs - state.forkCopyAnchorMs < FORK_COPY_MAX_GAP_MS) { state.forkCopyAnchorMs = timestampMs; return true }
  state.suppressingForkCopies = false
  state.lastUsageSignature = null
  return false
}

export function parseCodexLine(line: string, state: CodexScanState): UsageRecord[] {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return [] }
  return parseCodexRecord(parsed, state)
}

function parseCodexRecord(parsed: unknown, state: CodexScanState): UsageRecord[] {
  if (!isRecord(parsed)) return []
  const payload = parsed['payload']
  if (!isRecord(payload)) return []
  const payloadType = payload['type']
  if (parsed['type'] === 'session_meta') {
    if (state.sawSessionMeta) return []
    state.sawSessionMeta = true
    const id = payload['id'] ?? payload['session_id']
    if (typeof id === 'string') state.sessionId = id
    if (typeof payload['model_provider'] === 'string') state.modelProvider = payload['model_provider']
    const metaTs = parseTimestampMs(parsed['timestamp'])
    if (metaTs !== null && isForkedSessionMeta(payload)) { state.suppressingForkCopies = true; state.forkCopyAnchorMs = metaTs }
    return []
  }
  if (parsed['type'] === 'turn_context') {
    state.requestLedgerActive = false
    if (typeof payload['model'] === 'string') state.model = payload['model']
    state.turnId = typeof payload['turn_id'] === 'string' && typeof payload['model'] === 'string' && payload['model'].length > 0 ? payload['turn_id'] : ''
    return []
  }
  if (parsed['type'] === 'token_usage_record') {
    const timestampMs = parseTimestampMs(parsed['timestamp']), usage = readCodexTokenUsage(payload['usage'])
    if (timestampMs === null || usage === null || state.model.length === 0 || isForkCopy(state, timestampMs)) return []
    const responseId = payload['response_id']
    if (typeof responseId === 'string' && responseId.length > 0) {
      const pending = state.unreportedRequests ?? []
      state.requestLedgerActive = true
      for (const request of pending) state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, request.usage)
      state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, usage)
      dateCodexBaseline(state, timestampMs)
      delete state.unreportedRequests
      const records: UsageRecord[] = []
      for (const request of pending) records.push(codexRequestRecord(state, request.usage, request))
      records.push(codexRequestRecord(state, usage, codexAttribution(state, timestampMs), responseId,
        JSON.stringify(['codex', state.sessionId, responseId])))
      return records
    }
    state.requestLedgerActive = false
    ;(state.unreportedRequests ??= []).push({ ...codexAttribution(state, timestampMs), usage })
    return []
  }
  if (payloadType === 'thread_settings_applied') {
    state.sawThreadSettings = true
    const settings = payload['thread_settings']
    if (isRecord(settings)) state.speed = codexSpeed(settings['service_tier'])
    return []
  }
  if (payloadType !== 'token_count') return []
  const info = payload['info']
  if (!isRecord(info)) return []
  const timestampMs = parseTimestampMs(parsed['timestamp'])
  if (timestampMs === null || state.model.length === 0) return []
  const last = readCodexTokenUsage(info['last_token_usage']), rawCumulative = info['total_token_usage']
  const hasCumulative = rawCumulative !== undefined && rawCumulative !== null
  const cumulative = hasCumulative ? readCodexTokenUsage(rawCumulative) : null
  if (isForkCopy(state, timestampMs)) {
    const signature = last === null ? null : usageSignature(last)
    if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs)
    else if (!hasCumulative && last !== null && signature !== state.lastUsageSignature) {
      state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, last)
      dateCodexBaseline(state, timestampMs)
    }
    state.lastUsageSignature = signature
    return []
  }
  if (state.requestLedgerActive) { if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs); return [] }
  const previous = state.lastCumulativeUsage, latestCumulativeAtMs = state.latestCumulativeAtMs, pending = state.unreportedRequests
  if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs)
  if (last === null || (hasCumulative && cumulative === null)) { noteMalformedRecord(state, timestampMs); return [] }
  if (last.input_tokens + last.output_tokens === 0) { state.lastUsageSignature = null; return [] }
  if (cumulative !== null && previous !== null && sameUsage(cumulative, previous)) return []
  if (last.total_tokens !== last.input_tokens + last.output_tokens) { noteMalformedRecord(state, timestampMs); return [] }
  const signature = usageSignature(last)
  let unreported: PendingCodexRequest[] = []
  if (cumulative !== null) {
    const restarted = sameUsage(cumulative, last), sequenceStart = `${timestampMs}:${signature}`
    if (restarted && sequenceStart === state.sequenceStartSignature) {
      state.lastCumulativeUsage = previous
      if (latestCumulativeAtMs === undefined) delete state.latestCumulativeAtMs
      return []
    }
    const lowered = previous !== null && (
      cumulative.input_tokens < previous.input_tokens || cumulative.cached_input_tokens < previous.cached_input_tokens ||
      cumulative.cache_write_input_tokens < previous.cache_write_input_tokens || cumulative.output_tokens < previous.output_tokens ||
      cumulative.reasoning_output_tokens < previous.reasoning_output_tokens || cumulative.total_tokens < previous.total_tokens)
    const rewound = lowered && latestCumulativeAtMs !== undefined && timestampMs > latestCumulativeAtMs
    const reconciled = previous === null || rewound ? isCodexTokenUsage(subtractUsage(cumulative, last))
      : cumulative.input_tokens - previous.input_tokens === last.input_tokens &&
        cumulative.cached_input_tokens - previous.cached_input_tokens === last.cached_input_tokens &&
        cumulative.cache_write_input_tokens - previous.cache_write_input_tokens === last.cache_write_input_tokens &&
        cumulative.output_tokens - previous.output_tokens === last.output_tokens &&
        cumulative.reasoning_output_tokens - previous.reasoning_output_tokens === last.reasoning_output_tokens &&
        cumulative.total_tokens - previous.total_tokens === last.total_tokens
    if (!restarted && !reconciled) {
      const bridged = unreportedRequests(previous, cumulative, last, pending)
      if (bridged === null) {
        const replayed = latestCumulativeAtMs !== undefined && (timestampMs < latestCumulativeAtMs ||
          (timestampMs === latestCumulativeAtMs && lowered && cumulative.input_tokens + cumulative.output_tokens > 0))
        if (replayed) { state.lastCumulativeUsage = previous; if (pending !== undefined) state.unreportedRequests = pending }
        noteMalformedRecord(state, timestampMs)
        return []
      }
      unreported = bridged
    } else if (!restarted && rewound) noteMalformedRecord(state, timestampMs, discardedRequests(pending, last))
    if (restarted) state.sequenceStartSignature = sequenceStart
  } else {
    if (signature === state.lastUsageSignature) return []
    const advanced = advanceCodexUsage(previous, last)
    if (advanced === null) { noteMalformedRecord(state, timestampMs); return [] }
    state.lastCumulativeUsage = advanced
    dateCodexBaseline(state, timestampMs)
  }
  state.lastUsageSignature = signature
  const records: UsageRecord[] = []
  for (const request of unreported) records.push(codexRequestRecord(state, request.usage, request))
  records.push(codexRequestRecord(state, last, codexAttribution(state, timestampMs)))
  return records
}

function noteMalformedRecord(state: CodexScanState, timestampMs: number, count = 1): void {
  state.malformedRecords += count
  const timestamps = state.malformedRecordTimestamps ??= []
  for (let i = 0; i < count; i++) timestamps.push(timestampMs)
}
const codexAttribution = (state: CodexScanState, timestampMs: number): CodexAttribution => ({
  timestampMs, model: state.model, turnId: state.turnId, speed: state.speed, sawThreadSettings: state.sawThreadSettings,
})
function codexRequestRecord(state: CodexScanState, usage: CodexTokenUsage,
  { timestampMs, model, turnId, speed, sawThreadSettings }: CodexAttribution,
  responseId?: string, dedupeKey?: string): UsageRecord {
  const inputTokens = usage.input_tokens, cachedInputTokens = usage.cached_input_tokens, cacheCreationTokens = usage.cache_write_input_tokens
  const requestIdentity = responseId || JSON.stringify([timestampMs, inputTokens, cachedInputTokens, cacheCreationTokens,
    usage.output_tokens, usage.readReported === true, usage.writeReported === true])
  return {
    provider: 'codex', timestampMs, model, sessionId: state.sessionId,
    // Codex reports `input_tokens` inclusive of the cached portion; reasoning sits inside output_tokens.
    totals: {
      uncachedInputTokens: inputTokens - cachedInputTokens - cacheCreationTokens,
      cachedInputTokens, cacheCreationTokens, outputTokens: usage.output_tokens, reasoningTokens: usage.reasoning_output_tokens,
    },
    reportedCostUsd: null, speed,
    ...(!sawThreadSettings && state.modelProvider === 'openai' && state.sessionId.length > 0 && turnId.length > 0 ? { unresolvedServiceTierTurnId: turnId } : {}),
    dedupeKey: dedupeKey ?? null,
    monitor: {
      requestDigest: monitorEvidenceDigest('codex-request', state.sessionId, turnId, requestIdentity),
      ...(turnId && state.sessionId ? { turnDigest: codexTurnDigest(state, turnId) } : {}),
      inputReported: usage.inputReported === true,
      readReported: usage.readReported === true,
      writeReported: usage.writeReported === true,
      outputReported: usage.outputReported === true,
    },
  }
}
function codexTurnDigest(state: CodexScanState, turnId: string): string {
  const sessionId = state.sessionId, cached = nativeTurnDigests.get(state)
  if (cached?.sessionId === sessionId && cached.turnId === turnId) return cached.digest
  const digest = monitorEvidenceDigest('native-turn', sessionId, turnId)
  nativeTurnDigests.set(state, { sessionId, turnId, digest })
  return digest
}
const codexSpeed = (serviceTier: unknown): UsageSpeed =>
  serviceTier === 'priority' || serviceTier === 'fast' ? 'fast' : serviceTier === 'ultrafast' ? 'ultrafast' : 'standard'
