// Pure matching, transcript parsing, completion classification and recovery planning
// for native AGY subagents. No filesystem, DB, RPC or host access lives here.
import { createHash } from 'node:crypto'
import { stepContent, type StepContentLimits } from './step.ts'

type UnknownRecord = Record<string, unknown>

export interface AgySubagentLimitOverrides {
  readonly truncatedPrefixBytes?: number
  readonly minTruncatedPrefixBytes?: number
}

export interface AgySubagentLimits extends StepContentLimits {
  readonly maxEntries: number
  readonly truncatedPrefixBytes?: number
  readonly minTruncatedPrefixBytes?: number
  readonly agySubagents?: AgySubagentLimitOverrides
  readonly recoveredBackgroundError?: string
  readonly recoveredActiveError?: string
}

export interface PromptSummary {
  readonly totalBytes: number
  readonly prefixBytes: number
  readonly prefixDigest: string
}

export interface TruncatedPrompt {
  readonly prefixDigest: string
  readonly prefixBytes: number
  readonly totalBytes: number
}

export interface SubagentIdentity {
  readonly toolName: string
  readonly name: string
  readonly promptDigest: string
  readonly truncatedPrompt: TruncatedPrompt | null
  readonly hasPrompt: boolean
  readonly key: string
}

export interface StoredCardIdentity {
  readonly name: string
  readonly promptDigest: string
  readonly promptText: string
  readonly hasPrompt: boolean
}

export interface TranscriptCall {
  readonly index: number
  readonly toolCallId: string
  readonly toolName: string
  readonly name: string
  readonly promptDigest: string
  readonly truncatedPrompt: TruncatedPrompt | null
  readonly hasPrompt: boolean
  readonly key: string
}

export interface TranscriptListItem {
  readonly sessionId: string
  readonly role: string
  readonly state: string
  readonly lastStepTimeMs: number | null
}

export interface ListStateEntry extends TranscriptListItem {
  readonly lineIndex: number
  readonly timestampMs?: number | null
}

export type CompletionOutcome = 'completed' | 'failed' | 'cancelled'
export type CompletionClassification = CompletionOutcome | 'non_terminal'

export interface TranscriptBoundaryEntry {
  readonly kind: 'boundary'
  readonly lineIndex: number
  readonly timestampMs: number | null
}

export interface TranscriptPlannerEntry {
  readonly kind: 'planner'
  readonly lineIndex: number
  readonly timestampMs: number | null
  readonly calls: TranscriptCall[]
  readonly listCalls: number
}

export interface TranscriptCreatedEntry {
  readonly kind: 'created'
  readonly lineIndex: number
  readonly timestampMs: number | null
  readonly sessionId: string
  readonly toolCallId: string
  readonly role: string
  readonly promptDigest: string
}

export interface TranscriptListEntry {
  readonly kind: 'list'
  readonly lineIndex: number
  readonly timestampMs: number | null
  readonly items: TranscriptListItem[]
  readonly consumedListCall: boolean
}

export interface TranscriptCompletionEntry {
  readonly kind: 'completion'
  readonly lineIndex: number
  readonly timestampMs: number | null
  readonly envelopeTimestampMs?: number | null
  readonly sessionId: string
  readonly outcome: CompletionClassification
  readonly entryKey: string
}

export type TranscriptEntry =
  | TranscriptBoundaryEntry
  | TranscriptPlannerEntry
  | TranscriptCreatedEntry
  | TranscriptListEntry
  | TranscriptCompletionEntry

export interface TranscriptBatch {
  readonly id: number
  readonly lineIndex: number
  readonly calls: TranscriptCall[]
  readonly created: TranscriptCreatedEntry[]
  sealed?: boolean
}

export interface SubagentBindingCard {
  readonly cardKey: string
  readonly sessionId: string
  readonly failed: boolean
  readonly toolCallId: string
  readonly toolName: string
  readonly name: string
  readonly promptDigest: string
  readonly promptText?: string
  readonly promptSummary?: PromptSummary | null
  readonly hasPrompt: boolean
  readonly status?: string
}

export type SubagentBindingSource =
  | 'explicit_tool_call'
  | 'explicit_identity'
  | 'list'
  | 'anchor'
  | 'single_batch'
  | 'batch_order'
  | 'standalone_single'

export interface SubagentBinding {
  readonly cardKey: string
  readonly sessionId: string
  readonly source: SubagentBindingSource
  readonly batchId: number | null
  readonly hasCompletedAnchor: boolean
}

export interface ResolveSubagentBindingsInput {
  readonly cards: readonly SubagentBindingCard[]
  readonly batches: readonly TranscriptBatch[]
  readonly standaloneCreated?: readonly TranscriptCreatedEntry[]
  readonly listStates?: ReadonlyMap<string, ListStateEntry>
  readonly parentSessionId?: string
  readonly conflictedSessions?: ReadonlySet<string>
  readonly allowOrderPairing?: boolean
  readonly allowStandaloneSingle?: boolean
}

export interface CompletionMatch {
  readonly outcome: CompletionOutcome
  readonly entryKey: string
  readonly lineIndex: number
  readonly timestampMs: number | null
  readonly envelopeTimestampMs?: number | null
}

export interface RecoveryTurn {
  readonly provider?: string
  readonly status?: string
  readonly error?: string
  readonly live?: boolean
  readonly startedAt?: string | null
  readonly updatedAt?: string | null
  readonly hasUnresolvedNonAgentStep?: boolean
}

export interface RecoveryCard {
  readonly messageId: string
  readonly title: string
  readonly status: string
  readonly childId?: string
  readonly nativeSessionId?: string | null
  readonly agentInstanceId?: string
  readonly prompts?: readonly string[] | string
  readonly hasPrompt?: boolean
  readonly onlyUserItems?: boolean
}

export interface HistoricalRecoveryUpdate {
  readonly messageId: string
  readonly nativeSessionId: string
  readonly status: 'completed'
  readonly reason: string
}

export interface HistoricalRecoveryPlan {
  readonly updates: HistoricalRecoveryUpdate[]
  readonly recoverParentTurn: boolean
}

interface ParseContext {
  readonly pendingListCalls?: number
}

interface SerializedPromptCacheEntry {
  readonly buf: Buffer
  readonly digests: Map<number, string>
}

interface NormalizedRecoveryCard extends SubagentBindingCard {
  readonly messageId: string
  readonly status: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const GENERIC_TIMESTAMPS_RE = /^\s*Created At:\s*[^\r\n]+\r?\n(?:Completed At:\s*[^\r\n]+\r?\n)?/
const CREATED_PREFIX_RE = /^\s*Created the following subagent:\s*/
const LIST_PREFIX_RE = /^\s*(?:You have \d+ active subagent\(s\):|(?:Active )?[Ss]ubagents?:)\s*/
const SYSTEM_WRAPPER_RE = /^\s*(?:The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\r\n]*\r?\n\s*)?<SYSTEM_MESSAGE>\s*\r?\n([\s\S]*)\r?\n?<\/SYSTEM_MESSAGE>\s*$/
const TRUNCATED_PROMPT_RE = /^([\s\S]*)\n<truncated (\d+) bytes>$/
const MESSAGE_ENVELOPE_RE = /^\s*\[Message\]([^\r\n]*?)\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b([^\r\n]*?)(?:\bcontent=([\s\S]*))?$/i
const MESSAGE_HEAD_NO_CONTENT_RE = /^\s*\[Message\]([^\r\n]*?)\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b([^\r\n]*)$/i
const MESSAGE_TIMESTAMP_RE = /\btimestamp=([^\s\r\n]+)/i
const NON_TERMINAL_TAG_RE = /^\s*(?:\[(?:progress|working|running|blocked|waiting|in[_ -]?progress|status\s*:\s*(?:running|in[_ -]?progress|working|blocked|waiting))\]|(?:status|state)\s*[:=]\s*(?:running|in[_ -]?progress|working|blocked|waiting)\b)/i
const FAILED_TAG_RE = /^\s*(?:\[(?:failed|error|status\s*:\s*(?:failed|error))\]|(?:status|state)\s*[:=]\s*(?:failed|error)\b)/i
const CANCELLED_TAG_RE = /^\s*(?:\[(?:cancel(?:l)?ed|aborted|status\s*:\s*(?:cancel(?:l)?ed|aborted))\]|(?:status|state)\s*[:=]\s*(?:cancel(?:l)?ed|aborted)\b)/i
const NON_TERMINAL_STATES = new Set(['running', 'working', 'in_progress', 'busy', 'blocked', 'waiting', 'pending', 'starting', 'queued'])
const FAILED_STATES = new Set(['failed', 'error', 'errored'])
const CANCELLED_STATES = new Set(['cancelled', 'canceled', 'aborted', 'killed', 'stopped'])
const IDLE_COMPLETE_STATES = new Set(['idle', 'completed', 'done', 'finished', 'succeeded'])
const LIST_STATES = new Set([...NON_TERMINAL_STATES, ...FAILED_STATES, ...CANCELLED_STATES, ...IDLE_COMPLETE_STATES])
const CREATION_TOOLS = new Set(['invoke_subagent', 'start_subagent', 'swarm'])

const isObj = (value: unknown): value is UnknownRecord => value !== null && typeof value === 'object' && !Array.isArray(value)
const trim = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const normalizeId = (value: unknown): string => {
  const id = trim(value)
  return UUID_RE.test(id) ? id.toLowerCase() : ''
}
const normalizeToken = (value: unknown): string => {
  const token = trim(value)
  return token && token.length <= 128 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(token) ? token : ''
}
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

function pushBucket<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const bucket = map.get(key)
  if (bucket) bucket.push(item)
  else map.set(key, [item])
}

function pushNestedBucket(map: Map<string, Map<string, SubagentBindingCard[]>>, outer: string, inner: string, card: SubagentBindingCard): void {
  let innerMap = map.get(outer)
  if (!innerMap) {
    innerMap = new Map()
    map.set(outer, innerMap)
  }
  pushBucket(innerMap, inner, card)
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim())
}

export function normalizeRoleName(name: unknown, limits: AgySubagentLimits): string {
  return stepContent({ title: trim(name) || '子智能体' }, limits).title
}

export function normalizePromptBody(prompt: unknown, limits: AgySubagentLimits): string {
  return stepContent({ detail: typeof prompt === 'string' ? prompt : '' }, limits).detail
}

export function promptDigest(prompt: unknown, limits: AgySubagentLimits): string {
  const body = normalizePromptBody(prompt, limits)
  return body ? sha256(body) : ''
}

export function summarizePromptForMatch(
  prompt: unknown,
  limits: AgySubagentLimits,
  prefixBytes = limits?.agySubagents?.truncatedPrefixBytes ?? limits?.truncatedPrefixBytes ?? 2048,
): PromptSummary | null {
  const body = normalizePromptBody(prompt, limits)
  if (!body || !Number.isSafeInteger(prefixBytes) || prefixBytes <= 0) return null
  const serialized = Buffer.from(JSON.stringify(body), 'utf8')
  if (serialized.length < prefixBytes) return null
  return {
    totalBytes: serialized.length,
    prefixBytes,
    prefixDigest: sha256(serialized.subarray(0, prefixBytes)),
  }
}

function unwrapArgString(value: unknown): string {
  if (typeof value !== 'string') return ''
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === 'string') return parsed
    } catch { /* treat as literal string */ }
  }
  return value
}

function buildCallPromptIdentity(
  rawPrompt: unknown,
  { hasTruncatedToolCalls = false, limits }: { hasTruncatedToolCalls?: boolean; limits: AgySubagentLimits },
): { promptDigest: string; truncatedPrompt: TruncatedPrompt | null; hasPrompt: boolean } {
  if (typeof rawPrompt !== 'string') return { promptDigest: '', truncatedPrompt: null, hasPrompt: false }
  const match = TRUNCATED_PROMPT_RE.exec(rawPrompt)
  if (match && (hasTruncatedToolCalls || (match[1].startsWith('"') && !match[1].trimEnd().endsWith('"')))) {
    const prefix = match[1]
    const truncatedBytes = Number(match[2])
    const prefixBuf = Buffer.from(prefix, 'utf8')
    const minBytes = limits?.agySubagents?.minTruncatedPrefixBytes ?? limits?.minTruncatedPrefixBytes ?? 256
    if (prefix.startsWith('"') && prefixBuf.length >= minBytes &&
        Number.isSafeInteger(truncatedBytes) && truncatedBytes > 0) {
      const prefixDigest = sha256(prefixBuf)
      const totalBytes = prefixBuf.length + truncatedBytes
      return {
        promptDigest: `trunc:${totalBytes}:${prefixBuf.length}:${prefixDigest}`,
        truncatedPrompt: { prefixDigest, prefixBytes: prefixBuf.length, totalBytes },
        hasPrompt: true,
      }
    }
    return { promptDigest: '', truncatedPrompt: null, hasPrompt: false }
  }
  const unwrapped = unwrapArgString(rawPrompt)
  const digest = promptDigest(unwrapped, limits)
  return { promptDigest: digest, truncatedPrompt: null, hasPrompt: !!digest }
}

export function normalizeSubagentIdentity(
  { toolName = '', name = '', prompt = '' }: { toolName?: string; name?: string; prompt?: string },
  limits: AgySubagentLimits,
): SubagentIdentity {
  const canonicalTool = trim(toolName).toLowerCase()
  const normalizedName = normalizeRoleName(name, limits)
  const digest = promptDigest(prompt, limits)
  const key = JSON.stringify([canonicalTool, normalizedName, digest])
  return {
    toolName: canonicalTool,
    name: normalizedName,
    promptDigest: digest,
    truncatedPrompt: null,
    hasPrompt: !!digest,
    key,
  }
}

export function identityFromStoredCard(
  { name, prompts }: { name: unknown; prompts?: readonly string[] | string },
  limits: AgySubagentLimits,
): StoredCardIdentity {
  const normalizedName = normalizeRoleName(name, limits)
  const text = Array.isArray(prompts) ? prompts.filter(Boolean).join('\n\n') : (typeof prompts === 'string' ? prompts : '')
  const body = normalizePromptBody(text, limits)
  return {
    name: normalizedName,
    promptDigest: body ? sha256(body) : '',
    promptText: body,
    hasPrompt: !!body,
  }
}

function identityMatchesCall(
  cardIdentity: SubagentBindingCard,
  call: TranscriptCall,
  serializedCache: Map<string, SerializedPromptCacheEntry>,
): boolean {
  if (!call) return false
  if (cardIdentity.toolName && call.toolName && cardIdentity.toolName !== call.toolName) return false
  if (cardIdentity.name !== call.name) return false
  // Refuse matching by name alone when either side lacks a prompt digest.
  if (!cardIdentity.hasPrompt || !call.hasPrompt) return false
  if (call.truncatedPrompt) {
    const { prefixDigest, prefixBytes, totalBytes } = call.truncatedPrompt
    if (typeof cardIdentity.promptText === 'string' && cardIdentity.promptText) {
      let cached = serializedCache.get(cardIdentity.promptText)
      if (!cached) {
        cached = { buf: Buffer.from(JSON.stringify(cardIdentity.promptText), 'utf8'), digests: new Map() }
        serializedCache.set(cardIdentity.promptText, cached)
      }
      if (cached.buf.length !== totalBytes || cached.buf.length < prefixBytes) return false
      let digest = cached.digests.get(prefixBytes)
      if (digest === undefined) {
        digest = sha256(cached.buf.subarray(0, prefixBytes))
        cached.digests.set(prefixBytes, digest)
      }
      return digest === prefixDigest
    }
    const summary = cardIdentity.promptSummary
    if (summary && summary.totalBytes === totalBytes && summary.prefixBytes === prefixBytes) {
      return summary.prefixDigest === prefixDigest
    }
    return false
  }
  return cardIdentity.promptDigest === call.promptDigest
}

function parseJsonValueAtStart(text: string): unknown {
  const open = text[0]
  if (open !== '{' && open !== '[') return null
  const close = open === '{' ? '}' : ']'
  let depth = 0, inString = false, escape = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(0, i + 1))
        } catch { return null }
      }
    }
  }
  return null
}

function parseJsonObjectAtStart(text: string): UnknownRecord | null {
  const parsed = parseJsonValueAtStart(text)
  return isObj(parsed) ? parsed : null
}

function stripGenericHeader(content: string): string {
  return content.replace(GENERIC_TIMESTAMPS_RE, '')
}

function parseEntryTimestamp(entry: UnknownRecord): number | null {
  const raw = entry?.timestamp ?? entry?.createdAt ?? entry?.created_at
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function parseToolArgs(raw: unknown): UnknownRecord | null {
  if (isObj(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return isObj(parsed) ? parsed : null
    } catch { return null }
  }
  return null
}

export function classifyCompletionContent(text: unknown): CompletionClassification {
  if (typeof text !== 'string') return 'non_terminal'
  const trimmed = text.trim()
  if (!trimmed) return 'non_terminal'
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isObj(parsed)) {
        const state = trim(parsed.status ?? parsed.state).toLowerCase()
        if (state) {
          if (FAILED_STATES.has(state)) return 'failed'
          if (CANCELLED_STATES.has(state)) return 'cancelled'
          if (NON_TERMINAL_STATES.has(state)) return 'non_terminal'
          if (IDLE_COMPLETE_STATES.has(state)) return 'completed'
        }
      }
    } catch { /* ordinary prose starting/ending with braces */ }
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0]
  if (FAILED_TAG_RE.test(firstLine)) return 'failed'
  if (CANCELLED_TAG_RE.test(firstLine)) return 'cancelled'
  if (NON_TERMINAL_TAG_RE.test(firstLine)) return 'non_terminal'
  return 'completed'
}

function normalizeListState(raw: unknown): string {
  const value = trim(raw).toLowerCase()
  return LIST_STATES.has(value) ? value : ''
}

function collectListArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value
  if (isObj(value)) {
    for (const key of ['subagents', 'agents', 'items', 'list']) {
      const candidate = value[key]
      if (Array.isArray(candidate)) return candidate
    }
  }
  return null
}

function extractListItems(entry: UnknownRecord, limits: AgySubagentLimits): TranscriptListItem[] {
  let raw = collectListArray(entry.subagents ?? entry.agents ?? entry.result)
  if (!raw && typeof entry.content === 'string') {
    const body = stripGenericHeader(entry.content).trimStart()
    const listPrefix = LIST_PREFIX_RE.exec(body)
    const jsonText = listPrefix ? body.slice(listPrefix[0].length) : body
    if (jsonText.startsWith('[') || jsonText.startsWith('{')) {
      const parsed = parseJsonValueAtStart(jsonText)
      raw = collectListArray(parsed) ?? (isObj(parsed) ? [parsed] : null)
    }
  }
  if (!raw) return []
  const items: TranscriptListItem[] = []
  for (const row of raw.slice(0, limits.maxEntries)) {
    if (!isObj(row)) continue
    const sessionId = normalizeId(row.conversationId ?? row.conversation_id)
    const state = normalizeListState(row.state ?? row.status)
    if (!sessionId || !state) continue
    const roleRaw = trim(row.role ?? row.Role ?? row.name ?? row.Name)
    const role = roleRaw ? normalizeRoleName(roleRaw, limits) : ''
    const hasLastStepTime = row.lastStepTime != null || row.last_step_time != null
    const rawLastStep = row.lastStepTime ?? row.last_step_time
    const lastStepTimeMs = hasLastStepTime ? (parseEntryTimestamp({ timestamp: rawLastStep }) ?? NaN) : null
    items.push({ sessionId, role, state, lastStepTimeMs })
  }
  return items
}

export function parseAgyTranscriptLine(
  entry: unknown,
  lineIndex: number,
  limits: AgySubagentLimits,
  context: ParseContext = {},
): TranscriptEntry | null {
  if (!isObj(entry)) return null
  const timestampMs = parseEntryTimestamp(entry)
  const type = trim(entry.type).toUpperCase()
  const source = trim(entry.source).toUpperCase()

  if (type === 'USER_INPUT' || type === 'USER_MESSAGE' || source === 'USER') {
    return { kind: 'boundary', lineIndex, timestampMs }
  }

  if (type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
    const hasTruncatedToolCalls = Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('tool_calls')
    const calls: TranscriptCall[] = []
    let listCalls = 0
    for (const rawCall of entry.tool_calls.slice(0, limits.maxEntries)) {
      if (!isObj(rawCall)) continue
      const toolName = trim(rawCall.name).toLowerCase()
      const args = parseToolArgs(rawCall.args)
      if (toolName === 'manage_subagents' && trim(unwrapArgString(args?.Action ?? args?.action)).toLowerCase() === 'list') {
        listCalls++
        continue
      }
      if (!CREATION_TOOLS.has(toolName) || !args) continue
      const toolCallId = normalizeToken(rawCall.id ?? rawCall.toolCallId ?? rawCall.tool_call_id)
      if (toolName === 'swarm') {
        if (trim(unwrapArgString(args.action)).toLowerCase() !== 'add') continue
        const tasks = Array.isArray(args.tasks) ? args.tasks : []
        const n = typeof args.n === 'number' && Number.isSafeInteger(args.n) ? args.n : 0
        const count = Math.max(tasks.length, n, 1)
        if (count !== 1) continue
        const rawBrief = trim(unwrapArgString(args.brief))
        const rawTask = trim(unwrapArgString(tasks[0]))
        const prompt = [rawBrief, rawTask].filter(Boolean).join('\n\n')
        const identity = normalizeSubagentIdentity({
          toolName: 'swarm',
          name: trim(unwrapArgString(args.name)) || trim(unwrapArgString(args.role)),
          prompt,
        }, limits)
        calls.push({ index: calls.length, toolCallId, ...identity })
        continue
      }
      if (Array.isArray(args.Subagents) && args.Subagents.length > 0) continue
      const roleName = normalizeRoleName(unwrapArgString(args.Role ?? args.role ?? ''), limits)
      const promptId = buildCallPromptIdentity(args.Prompt ?? args.prompt, { hasTruncatedToolCalls, limits })
      calls.push({
        index: calls.length,
        toolCallId,
        toolName,
        name: roleName,
        promptDigest: promptId.promptDigest,
        truncatedPrompt: promptId.truncatedPrompt,
        hasPrompt: promptId.hasPrompt,
        key: JSON.stringify([toolName, roleName, promptId.promptDigest]),
      })
    }
    if (calls.length || listCalls) {
      return { kind: 'planner', lineIndex, timestampMs, calls, listCalls }
    }
    return { kind: 'boundary', lineIndex, timestampMs }
  }

  const content = typeof entry.content === 'string' ? entry.content : ''
  if (type === 'GENERIC' || (!type && source !== 'SYSTEM' && content)) {
    const genericBody = stripGenericHeader(content)
    const prefix = CREATED_PREFIX_RE.exec(genericBody)
    if (prefix) {
      const payload = parseJsonObjectAtStart(genericBody.slice(prefix[0].length))
      const sessionId = normalizeId(payload?.conversationId ?? payload?.conversation_id)
      if (!sessionId) return null
      const toolCallId = normalizeToken(
        entry.toolCallId ?? entry.tool_call_id ?? entry.callId ?? payload?.toolCallId ?? payload?.tool_call_id
      )
      const roleRaw = trim(payload?.role ?? payload?.Role ?? payload?.name ?? payload?.Name)
      const role = roleRaw ? normalizeRoleName(roleRaw, limits) : ''
      const prompt = typeof payload?.prompt === 'string' ? payload.prompt : typeof payload?.Prompt === 'string' ? payload.Prompt : ''
      return {
        kind: 'created', lineIndex, timestampMs, sessionId, toolCallId, role,
        promptDigest: prompt ? promptDigest(prompt, limits) : '',
      }
    }
    const explicitList = trim(entry.name ?? entry.tool).toLowerCase() === 'manage_subagents'
    if (explicitList || (context.pendingListCalls ?? 0) > 0) {
      const items = extractListItems(entry, limits)
      if (items.length) {
        return { kind: 'list', lineIndex, timestampMs, items, consumedListCall: !explicitList }
      }
    }
    return null
  }

  if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') {
    const directSender = normalizeId(entry.sender)
    if (directSender) {
      return {
        kind: 'completion', lineIndex, timestampMs, sessionId: directSender,
        outcome: classifyCompletionContent(content),
        entryKey: `${lineIndex}:${directSender}`,
      }
    }
    if (!content) return null
    const wrapped = SYSTEM_WRAPPER_RE.exec(content)
    const envelopeText = wrapped ? wrapped[1] : (content.includes('<SYSTEM_MESSAGE>') ? '' : content)
    if (!envelopeText) return null
    const match = MESSAGE_ENVELOPE_RE.exec(envelopeText) ?? MESSAGE_HEAD_NO_CONTENT_RE.exec(envelopeText)
    if (!match) return null
    const head = `${match[1] || ''} ${match[3] || ''}`
    if (/\bcontent=/i.test(head)) return null
    const sessionId = normalizeId(match[2])
    if (!sessionId) return null
    const envelopeTsMatch = MESSAGE_TIMESTAMP_RE.exec(head)
    const envelopeTimestampMs = envelopeTsMatch ? (parseEntryTimestamp({ timestamp: envelopeTsMatch[1] }) ?? NaN) : null
    const messageBody = match[4] ?? ''
    return {
      kind: 'completion', lineIndex, timestampMs, envelopeTimestampMs, sessionId,
      outcome: classifyCompletionContent(messageBody),
      entryKey: `${lineIndex}:${sessionId}`,
    }
  }

  return null
}

function uniqueCallMatches(
  unboundByName: ReadonlyMap<string, SubagentBindingCard[]>,
  unboundByNameDigest: ReadonlyMap<string, Map<string, SubagentBindingCard[]>>,
  boundInBatch: readonly SubagentBindingCard[],
  calls: readonly TranscriptCall[],
  serializedCache: Map<string, SerializedPromptCacheEntry>,
): { byCall: Map<number, SubagentBindingCard>; byCard: Map<string, number> } {
  // Returns Map<callIndex, card> and Map<cardKey, callIndex> only for unambiguous 1-to-1 identity pairs.
  const cardMatchCount = new Map<string, number>()
  const singleCardByCall = new Map<number, SubagentBindingCard>()
  for (const call of calls) {
    if (!call.hasPrompt) continue
    const unbound = call.truncatedPrompt
      ? unboundByName.get(call.name)
      : unboundByNameDigest.get(call.name)?.get(call.promptDigest)
    let matchCount = 0
    let onlyCard: SubagentBindingCard | null = null
    const visit = (card: SubagentBindingCard): void => {
      if (!identityMatchesCall(card, call, serializedCache)) return
      matchCount++
      if (matchCount === 1) onlyCard = card
      cardMatchCount.set(card.cardKey, (cardMatchCount.get(card.cardKey) ?? 0) + 1)
    }
    if (unbound) {
      for (const card of unbound) visit(card)
    }
    for (const card of boundInBatch) {
      if (card.hasPrompt && card.name === call.name && (call.truncatedPrompt || card.promptDigest === call.promptDigest)) {
        visit(card)
      }
    }
    if (matchCount === 1 && onlyCard) singleCardByCall.set(call.index, onlyCard)
  }
  const byCall = new Map<number, SubagentBindingCard>()
  const byCard = new Map<string, number>()
  for (const [callIndex, card] of singleCardByCall) {
    if (cardMatchCount.get(card.cardKey) !== 1) continue
    byCall.set(callIndex, card)
    byCard.set(card.cardKey, callIndex)
  }
  return { byCall, byCard }
}

function batchSignatureUnique(calls: readonly TranscriptCall[]): boolean {
  const seen = new Set<string>()
  for (const call of calls) {
    if (seen.has(call.key)) return false
    seen.add(call.key)
  }
  return true
}

function applyListVerification(
  unmatchedCalls: readonly TranscriptCall[],
  availableCreatedIds: readonly string[],
  listStates: ReadonlyMap<string, ListStateEntry>,
): Array<{ call: TranscriptCall; sessionId: string; source: 'list' }> {
  if (!listStates?.size || !unmatchedCalls.length || !availableCreatedIds.length) return []
  const createdSet = new Set(availableCreatedIds)
  const listByRole = new Map<string, string[]>()
  for (const id of createdSet) {
    const info = listStates.get(id)
    if (!info?.role) continue
    pushBucket(listByRole, info.role, id)
  }
  const callByRole = new Map<string, TranscriptCall[]>()
  for (const call of unmatchedCalls) {
    pushBucket(callByRole, call.name, call)
  }
  const pairs: Array<{ call: TranscriptCall; sessionId: string; source: 'list' }> = []
  for (const call of unmatchedCalls) {
    const roleIds = listByRole.get(call.name)
    const roleCalls = callByRole.get(call.name)
    if (roleIds?.length === 1 && roleCalls?.length === 1) {
      pairs.push({ call, sessionId: roleIds[0], source: 'list' })
    }
  }
  return pairs
}

function hasListContradiction(call: TranscriptCall, sessionId: string, listStates: ReadonlyMap<string, ListStateEntry>): boolean {
  const info = listStates?.get(sessionId)
  return !!(info?.role && info.role !== call.name)
}

function buildBoundSessionIndex(
  cards: readonly SubagentBindingCard[],
  parentSessionId: string,
  conflictedSessions: ReadonlySet<string>,
): { sessionToCard: Map<string, SubagentBindingCard>; duplicates: Set<string> } {
  const sessionToCard = new Map<string, SubagentBindingCard>()
  const duplicates = new Set<string>()
  for (const card of cards) {
    const id = normalizeId(card.sessionId)
    if (!id || id === parentSessionId || conflictedSessions?.has(id)) continue
    if (sessionToCard.has(id)) duplicates.add(id)
    else sessionToCard.set(id, card)
  }
  for (const id of duplicates) sessionToCard.delete(id)
  return { sessionToCard, duplicates }
}

export function resolveSubagentBindings({
  cards,
  batches,
  standaloneCreated = [],
  listStates = new Map(),
  parentSessionId = '',
  conflictedSessions = new Set(),
  allowOrderPairing = false,
  allowStandaloneSingle = false,
}: ResolveSubagentBindingsInput): SubagentBinding[] {
  const parent = normalizeId(parentSessionId)
  const bindings: SubagentBinding[] = []
  const consumedCreatedIds = new Set<string>()
  const matchedCardKeys = new Set<string>()
  const { sessionToCard } = buildBoundSessionIndex(cards, parent, conflictedSessions)
  const isAvailableId = (id: string): boolean => !!id && id !== parent && !conflictedSessions.has(id) &&
    !consumedCreatedIds.has(id) && !sessionToCard.has(id)

  const recordBinding = (
    card: SubagentBindingCard | undefined,
    sessionId: string,
    source: SubagentBindingSource,
    batch: TranscriptBatch | null,
    rawCreatedIds: ReadonlySet<string> | null,
    hasCompletedAnchor = false,
  ): boolean => {
    if (!card || card.failed || card.sessionId || matchedCardKeys.has(card.cardKey)) return false
    if (!isAvailableId(sessionId)) return false
    if (batch && !rawCreatedIds?.has(sessionId)) return false
    matchedCardKeys.add(card.cardKey)
    consumedCreatedIds.add(sessionId)
    sessionToCard.set(sessionId, card)
    bindings.push({ cardKey: card.cardKey, sessionId, source, batchId: batch?.id ?? null, hasCompletedAnchor })
    return true
  }

  // Index live cards once for O(1) explicit creation matching and per-batch uniqueCallMatches.
  const unboundByToolCall = new Map<string, SubagentBindingCard[]>()
  const unboundByName = new Map<string, SubagentBindingCard[]>()
  const unboundByNameDigest = new Map<string, Map<string, SubagentBindingCard[]>>()
  const boundBySession = new Map<string, SubagentBindingCard[]>()
  const unboundCardKeys = new Set<string>()
  for (const card of cards) {
    if (card.failed) continue
    if (card.sessionId) {
      const normalized = normalizeId(card.sessionId)
      if (normalized) pushBucket(boundBySession, normalized, card)
      continue
    }
    unboundCardKeys.add(card.cardKey)
    if (card.toolCallId) pushBucket(unboundByToolCall, card.toolCallId, card)
    if (card.hasPrompt) {
      pushBucket(unboundByName, card.name, card)
      pushNestedBucket(unboundByNameDigest, card.name, card.promptDigest, card)
    }
  }

  // 1. Explicit toolCallId / role+prompt carried directly by a GENERIC creation entry.
  const batchRawCreated = new Map<TranscriptBatch, Set<string>>()
  const getRawCreated = (batch: TranscriptBatch): Set<string> => {
    let set = batchRawCreated.get(batch)
    if (!set) {
      set = new Set(batch.created.map(item => item.sessionId))
      batchRawCreated.set(batch, set)
    }
    return set
  }
  const matchExplicit = (entry: TranscriptCreatedEntry, batch: TranscriptBatch | null): void => {
    const id = normalizeId(entry.sessionId)
    if (!isAvailableId(id)) return
    const rawSet = batch ? getRawCreated(batch) : null
    if (entry.toolCallId) {
      const target = unboundByToolCall.get(entry.toolCallId)?.[0]
      if (target) recordBinding(target, id, 'explicit_tool_call', batch, rawSet)
      return
    }
    if (entry.promptDigest && entry.role) {
      const bucket = unboundByNameDigest.get(entry.role)?.get(entry.promptDigest)
      if (!bucket) return
      let matchCount = 0
      let only: SubagentBindingCard | undefined
      for (const card of bucket) {
        if (matchedCardKeys.has(card.cardKey)) continue
        matchCount++
        if (matchCount === 1) only = card
        else return
      }
      if (only) recordBinding(only, id, 'explicit_identity', batch, rawSet)
    }
  }
  for (const batch of batches) {
    for (const entry of batch.created) matchExplicit(entry, batch)
  }
  for (const entry of standaloneCreated) matchExplicit(entry, null)

  // 2. Track which batches already own cards via anchor IDs or unique identity matches.
  //    Also record how many batches can claim each unbound card so ambiguous cross-batch matches stay conservative.
  const serializedCache = new Map<string, SerializedPromptCacheEntry>()
  const cardBatchClaims = new Map<string, Set<number>>()
  const batchContexts = batches.map(batch => {
    const rawCreatedIds = getRawCreated(batch)
    const uniqueCreatedIdSet = new Set<string>()
    const uniqueCreatedIds: string[] = []
    let createdCount = 0
    let hasConflictedCreated = false
    for (const item of batch.created) {
      const id = normalizeId(item.sessionId)
      if (!id || id === parent) continue
      createdCount++
      if (!uniqueCreatedIdSet.has(id)) {
        uniqueCreatedIdSet.add(id)
        uniqueCreatedIds.push(id)
        if (conflictedSessions.has(id)) hasConflictedCreated = true
      }
    }
    const hasDuplicateCreated = uniqueCreatedIds.length !== createdCount
    const boundInBatch: SubagentBindingCard[] = []
    for (const id of uniqueCreatedIds) {
      const boundCards = boundBySession.get(id)
      if (boundCards) for (const card of boundCards) boundInBatch.push(card)
    }
    const { byCall, byCard } = uniqueCallMatches(unboundByName, unboundByNameDigest, boundInBatch, batch.calls, serializedCache)
    for (const [cardKey] of byCard) {
      if (unboundCardKeys.has(cardKey)) {
        let claims = cardBatchClaims.get(cardKey)
        if (!claims) {
          claims = new Set()
          cardBatchClaims.set(cardKey, claims)
        }
        claims.add(batch.id)
      }
    }
    const anchoredCalls = new Map<number, string>()
    const anchoredIds = new Set<string>()
    let hasCompletedAnchor = false
    let anchorMismatch = false
    for (const [callIndex, card] of byCall) {
      const boundId = normalizeId(card.sessionId)
      if (!boundId) continue
      if (!uniqueCreatedIdSet.has(boundId) || anchoredIds.has(boundId)) {
        anchorMismatch = true
        continue
      }
      const call = batch.calls[callIndex]
      if (hasListContradiction(call, boundId, listStates)) {
        anchorMismatch = true
        continue
      }
      anchoredCalls.set(callIndex, boundId)
      anchoredIds.add(boundId)
      if (card.status === 'completed') hasCompletedAnchor = true
    }
    return {
      batch, rawCreatedIds, uniqueCreatedIds, hasDuplicateCreated, hasConflictedCreated,
      byCall, anchoredCalls, anchoredIds, hasCompletedAnchor, anchorMismatch,
    }
  })

  for (const ctx of batchContexts) {
    const { batch, rawCreatedIds, uniqueCreatedIds, hasDuplicateCreated, hasConflictedCreated, byCall, anchoredCalls, anchoredIds, hasCompletedAnchor, anchorMismatch } = ctx
    if (anchorMismatch || hasDuplicateCreated || hasConflictedCreated) continue
    if (!batch.calls.length || !uniqueCreatedIds.length) continue
    if (uniqueCreatedIds.some(id => !rawCreatedIds.has(id))) continue

    // Keep any unmatched call whose card is ambiguous across multiple batches out of auto-binding
    // unless this batch is already anchored by a sibling session ID.
    const batchAnchored = anchoredCalls.size > 0
    const unmatchedCalls: TranscriptCall[] = []
    const unmatchedIds = uniqueCreatedIds.filter(id => !anchoredIds.has(id) && isAvailableId(id))
    for (const call of batch.calls) {
      if (anchoredCalls.has(call.index)) continue
      const card = byCall.get(call.index)
      if (!card || card.failed || card.sessionId || matchedCardKeys.has(card.cardKey)) continue
      const claimCount = cardBatchClaims.get(card.cardKey)?.size ?? 0
      if (!batchAnchored && claimCount > 1) continue
      unmatchedCalls.push(call)
    }

    // 2a. Disambiguate via verified manage_subagents list role mapping.
    const listPairs = applyListVerification(unmatchedCalls, unmatchedIds, listStates)
    for (const pair of listPairs) {
      const card = byCall.get(pair.call.index)
      if (!card) continue
      if (recordBinding(card, pair.sessionId, 'list', batch, rawCreatedIds, hasCompletedAnchor)) {
        anchoredCalls.set(pair.call.index, pair.sessionId)
        anchoredIds.add(pair.sessionId)
      }
    }

    const remainingCalls = batch.calls.filter(call => {
      if (anchoredCalls.has(call.index)) return false
      const card = byCall.get(call.index)
      return !card || !matchedCardKeys.has(card.cardKey)
    })
    const remainingIds = uniqueCreatedIds.filter(id => !anchoredIds.has(id) && isAvailableId(id))
    const fullCardinality = batch.calls.length === uniqueCreatedIds.length

    // 2b. Anchor elimination / single-call bijection:
    //     Requires full cardinality and exactly one remaining unmatched call and one remaining created ID.
    if (fullCardinality && remainingCalls.length === 1 && remainingIds.length === 1) {
      const [call] = remainingCalls
      const [sessionId] = remainingIds
      const card = byCall.get(call.index)
      const claimCount = card ? (cardBatchClaims.get(card.cardKey)?.size ?? 0) : 0
      const allowed = batchAnchored || (batch.calls.length === 1 && claimCount === 1)
      if (allowed && card && !hasListContradiction(call, sessionId, listStates)) {
        recordBinding(card, sessionId, batchAnchored ? 'anchor' : 'single_batch', batch, rawCreatedIds, hasCompletedAnchor)
        continue
      }
    }

    // 2c. Live-only order pairing inside one matched PLANNER_RESPONSE batch:
    //     All K calls must be observed non-failed cards uniquely matched by (toolName, name, promptDigest),
    //     K === M, zero duplicate call signatures, no cross-batch ambiguity, no list contradictions.
    if (allowOrderPairing && fullCardinality && remainingCalls.length === remainingIds.length && remainingCalls.length > 0) {
      const everyCallObservedAndMatched = batch.calls.every(call => {
        if (anchoredCalls.has(call.index)) return true
        const card = byCall.get(call.index)
        return card && !card.failed && (batchAnchored || (cardBatchClaims.get(card.cardKey)?.size ?? 0) === 1)
      })
      const remainingIdSet = new Set(remainingIds)
      const createdInOrder = batch.created
        .map(item => normalizeId(item.sessionId))
        .filter(id => remainingIdSet.has(id))
      if (everyCallObservedAndMatched && batchSignatureUnique(remainingCalls) &&
          createdInOrder.length === remainingCalls.length) {
        const contradictions = remainingCalls.some((call, idx) => hasListContradiction(call, createdInOrder[idx], listStates))
        if (!contradictions) {
          remainingCalls.forEach((call, idx) => {
            const card = byCall.get(call.index)
            recordBinding(card, createdInOrder[idx], 'batch_order', batch, rawCreatedIds, hasCompletedAnchor)
          })
        }
      }
    }
  }

  // 3. Compatibility fallback for minimal live transcripts with no PLANNER_RESPONSE entry:
  //    Strictly require exactly 1 unbound non-failed card and exactly 1 unmatched standalone creation ID.
  if (allowStandaloneSingle) {
    const remainingStandalone = standaloneCreated
      .map(item => normalizeId(item.sessionId))
      .filter(id => isAvailableId(id))
    const uniqueStandalone = [...new Set(remainingStandalone)]
    const unboundLive = cards.filter(c => !c.failed && !c.sessionId && !matchedCardKeys.has(c.cardKey))
    if (uniqueStandalone.length === 1 && remainingStandalone.length === 1 && unboundLive.length === 1) {
      const id = uniqueStandalone[0]
      const card = unboundLive[0]
      const listInfo = listStates.get(id)
      if (!listInfo?.role || listInfo.role === card.name) {
        recordBinding(card, id, 'standalone_single', null, null)
      }
    }
  }

  return bindings
}

export function completionForSession(
  sessionId: string,
  createdLineIndex: number,
  completions: readonly TranscriptCompletionEntry[],
  listStates?: ReadonlyMap<string, ListStateEntry>,
  consumedKeys?: ReadonlySet<string>,
): CompletionMatch | null {
  if (!sessionId) return null
  let latest: TranscriptCompletionEntry | undefined
  for (let i = completions.length - 1; i >= 0; i--) {
    const item = completions[i]
    if (item.sessionId === sessionId && item.lineIndex > createdLineIndex &&
        (!consumedKeys || !consumedKeys.has(item.entryKey))) {
      latest = item
      break
    }
  }
  if (!latest) return null
  const listInfo = listStates?.get(sessionId)
  const listState = listInfo && listInfo.lineIndex >= latest.lineIndex ? listInfo.state : ''
  if (NON_TERMINAL_STATES.has(listState)) return null
  const base = { entryKey: latest.entryKey, lineIndex: latest.lineIndex, timestampMs: latest.timestampMs, envelopeTimestampMs: latest.envelopeTimestampMs }
  if (FAILED_STATES.has(listState)) return { outcome: 'failed', ...base }
  if (CANCELLED_STATES.has(listState)) return { outcome: 'cancelled', ...base }
  if (latest.outcome === 'non_terminal') return null
  return { outcome: latest.outcome, ...base }
}

function parseIsoStrict(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function hasStrongPreCancelEvidence({
  card, turn, binding, created, completion, listStates,
}: {
  card: NormalizedRecoveryCard
  turn: RecoveryTurn
  binding: SubagentBinding
  created: TranscriptCreatedEntry
  completion: CompletionMatch
  listStates: ReadonlyMap<string, ListStateEntry>
}): boolean {
  if (!binding.hasCompletedAnchor) return false
  if (binding.source !== 'anchor' && binding.source !== 'list') return false
  const turnStartMs = parseIsoStrict(turn.startedAt)
  const turnEndMs = parseIsoStrict(turn.updatedAt)
  if (turnStartMs == null || turnEndMs == null || turnStartMs > turnEndMs) return false
  const inStrictWindow = (ms: number | null | undefined): ms is number =>
    typeof ms === 'number' && Number.isFinite(ms) && ms >= turnStartMs && ms < turnEndMs
  if (!created || !inStrictWindow(created.timestampMs)) return false
  if (!completion || completion.outcome !== 'completed') return false
  if (!inStrictWindow(completion.timestampMs) || completion.timestampMs < created.timestampMs) return false
  if (completion.envelopeTimestampMs != null && !inStrictWindow(completion.envelopeTimestampMs)) return false
  const listInfo = listStates.get(binding.sessionId)
  if (!listInfo) return false
  if (listInfo.state !== 'idle') return false
  if (!listInfo.role || listInfo.role !== card.name) return false
  if (listInfo.lineIndex <= completion.lineIndex) return false
  if (!inStrictWindow(listInfo.timestampMs) || listInfo.timestampMs < completion.timestampMs) return false
  if (listInfo.lastStepTimeMs != null && !inStrictWindow(listInfo.lastStepTimeMs)) return false
  return true
}

export function canRecoverHistoricalCard(card: RecoveryCard | null | undefined, turn: RecoveryTurn | null | undefined, limits: AgySubagentLimits): boolean {
  if (!card || !turn) return false
  if (turn.provider !== 'agy') return false
  if (card.agentInstanceId) return false
  if (typeof card.childId === 'string' && card.childId.startsWith('agt_')) return false
  if (card.nativeSessionId) return false
  if (!card.onlyUserItems) return false
  if (!card.hasPrompt) return false
  if (card.status === 'running') return !turn.live
  if (card.status === 'unknown') return turn.status === 'completed'
  if (card.status === 'failed') {
    const recoveredBg = turn.status === 'cancelled' && turn.error === limits.recoveredBackgroundError
    const recoveredActive = turn.status === 'unknown' && turn.error === limits.recoveredActiveError
    return recoveredBg || recoveredActive
  }
  if (card.status === 'cancelled') {
    if (turn.live || turn.status !== 'cancelled' || turn.error !== '') return false
    const startMs = parseIsoStrict(turn.startedAt)
    const endMs = parseIsoStrict(turn.updatedAt)
    return startMs != null && endMs != null && startMs <= endMs
  }
  return false
}

export function canRecoverParentTurn(
  turn: RecoveryTurn | null | undefined,
  statuses: readonly (string | undefined)[],
  hasUnresolvedNonAgentStep: boolean,
  limits: AgySubagentLimits,
): boolean {
  if (!turn || turn.live) return false
  const recoveredBg = turn.status === 'cancelled' && turn.error === limits.recoveredBackgroundError
  const staleBackground = turn.status === 'background'
  if (!recoveredBg && !staleBackground) return false
  if (hasUnresolvedNonAgentStep) return false
  return statuses.length > 0 && statuses.every(status => status === 'completed')
}

function isParsedTranscriptEntry(value: unknown): value is TranscriptEntry {
  return isObj(value) && typeof value.kind === 'string'
}

export function planHistoricalSubagentRecovery({
  parentSessionId,
  turn,
  turnCards,
  otherTurnSessionIds = new Set(),
  entries = [],
  limits,
}: {
  parentSessionId: string
  turn: RecoveryTurn | null | undefined
  turnCards: readonly RecoveryCard[]
  otherTurnSessionIds?: ReadonlySet<string>
  entries?: readonly unknown[]
  limits: AgySubagentLimits
}): HistoricalRecoveryPlan {
  const parent = normalizeId(parentSessionId)
  if (!parent || turn?.provider !== 'agy' || !Array.isArray(turnCards) || !turnCards.length) {
    return { updates: [], recoverParentTurn: false }
  }
  const eligible = turnCards.filter(card => canRecoverHistoricalCard(card, turn, limits))
  if (!eligible.length) return { updates: [], recoverParentTurn: false }

  const batches: TranscriptBatch[] = []
  const standaloneCreated: TranscriptCreatedEntry[] = []
  const completions: TranscriptCompletionEntry[] = []
  const listStates = new Map<string, ListStateEntry>()
  const createdById = new Map<string, TranscriptCreatedEntry>()
  const createdCountById = new Map<string, number>()
  let activeBatch: TranscriptBatch | null = null
  let pendingListCalls = 0
  let batchSeq = 0

  for (const raw of entries) {
    const parsed = isParsedTranscriptEntry(raw) ? raw : parseAgyTranscriptLine(raw, -1, limits, { pendingListCalls })
    if (!parsed) continue
    if (parsed.kind === 'boundary') {
      activeBatch = null
      pendingListCalls = 0
    } else if (parsed.kind === 'planner') {
      if (parsed.calls.length) {
        activeBatch = { id: ++batchSeq, lineIndex: parsed.lineIndex, calls: parsed.calls, created: [] }
        batches.push(activeBatch)
      } else {
        activeBatch = null
      }
      pendingListCalls = parsed.listCalls || 0
    } else if (parsed.kind === 'created') {
      createdCountById.set(parsed.sessionId, (createdCountById.get(parsed.sessionId) ?? 0) + 1)
      if (!createdById.has(parsed.sessionId)) createdById.set(parsed.sessionId, parsed)
      if (activeBatch) activeBatch.created.push(parsed)
      else standaloneCreated.push(parsed)
    } else if (parsed.kind === 'list') {
      if (parsed.consumedListCall && pendingListCalls > 0) pendingListCalls--
      for (const item of parsed.items) listStates.set(item.sessionId, { ...item, lineIndex: parsed.lineIndex, timestampMs: parsed.timestampMs })
    } else if (parsed.kind === 'completion') {
      completions.push(parsed)
    }
  }

  // Reject any child session ID created multiple times across the transcript or already owned by another turn.
  const conflictedSessions = new Set<string>()
  for (const id of otherTurnSessionIds) {
    const normalized = normalizeId(id)
    if (normalized) conflictedSessions.add(normalized)
  }
  for (const [id, count] of createdCountById) {
    if (count > 1) conflictedSessions.add(id)
  }

  const normalizedCards: NormalizedRecoveryCard[] = turnCards
    .filter(card => !card.agentInstanceId && !(typeof card.childId === 'string' && card.childId.startsWith('agt_')))
    .map(card => ({
      cardKey: card.messageId,
      messageId: card.messageId,
      status: card.status,
      sessionId: normalizeId(card.nativeSessionId),
      failed: false,
      toolCallId: '',
      toolName: '',
      ...identityFromStoredCard({ name: card.title, prompts: card.prompts }, limits),
    }))

  // Never use order pairing or standalone single-record FIFO in historical recovery.
  const bindings = resolveSubagentBindings({
    cards: normalizedCards,
    batches,
    standaloneCreated,
    listStates,
    parentSessionId: parent,
    conflictedSessions,
    allowOrderPairing: false,
    allowStandaloneSingle: false,
  })

  const eligibleById = new Map(eligible.map(card => [card.messageId, card]))
  const normalizedById = new Map(normalizedCards.map(card => [card.messageId, card]))
  const updates: HistoricalRecoveryUpdate[] = []
  const nextStatusById = new Map(turnCards.map(card => [card.messageId, card.status]))

  for (const binding of bindings) {
    const card = eligibleById.get(binding.cardKey)
    if (!card) continue
    const created = createdById.get(binding.sessionId)
    if (!created) continue
    const completion = completionForSession(binding.sessionId, created.lineIndex, completions, listStates)
    // Never persist a partial UUID-only update during historical recovery: leaving
    // unconfirmed cards untouched ensures subsequent reads can recover both ID and status
    // once completion evidence arrives, and avoids claiming success without proof.
    if (completion?.outcome !== 'completed') continue
    if (card.status === 'cancelled') {
      const normalizedCard = normalizedById.get(card.messageId)
      if (!normalizedCard || !hasStrongPreCancelEvidence({
        card: normalizedCard, turn, binding, created, completion, listStates,
      })) continue
    }
    updates.push({
      messageId: card.messageId,
      nativeSessionId: binding.sessionId,
      status: 'completed',
      reason: card.status === 'cancelled' ? 'pre_cancel_' + binding.source : binding.source,
    })
    nextStatusById.set(card.messageId, 'completed')
  }

  const allStatuses = turnCards.map(card => nextStatusById.get(card.messageId))
  const recoverParentTurn = updates.some(u => u.status === 'completed') &&
    canRecoverParentTurn(turn, allStatuses, !!turn.hasUnresolvedNonAgentStep, limits)

  return { updates, recoverParentTurn }
}
