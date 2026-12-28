// Pure matching, transcript parsing, completion classification and recovery planning
// for native AGY subagents. No filesystem, DB, RPC or host access lives here.
import { createHash } from 'node:crypto'
import { stepContent } from './step.js'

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

const trim = value => typeof value === 'string' ? value.trim() : ''
const normalizeId = value => {
  const id = trim(value)
  return UUID_RE.test(id) ? id.toLowerCase() : ''
}
const normalizeToken = value => {
  const token = trim(value)
  return token && token.length <= 128 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(token) ? token : ''
}
const sha256 = value => createHash('sha256').update(value).digest('hex')

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim())
}

export function normalizeRoleName(name, limits) {
  return stepContent({ title: trim(name) || '子智能体' }, limits).title
}

export function normalizePromptBody(prompt, limits) {
  return stepContent({ detail: typeof prompt === 'string' ? prompt : '' }, limits).detail
}

export function promptDigest(prompt, limits) {
  const body = normalizePromptBody(prompt, limits)
  return body ? sha256(body) : ''
}

export function summarizePromptForMatch(prompt, limits, prefixBytes = limits?.agySubagents?.truncatedPrefixBytes ?? limits?.truncatedPrefixBytes ?? 2048) {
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

function unwrapArgString(value) {
  if (typeof value !== 'string') return ''
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed === 'string') return parsed
    } catch { /* treat as literal string */ }
  }
  return value
}

function buildCallPromptIdentity(rawPrompt, { hasTruncatedToolCalls = false, limits } = {}) {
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

export function normalizeSubagentIdentity({ toolName = '', name = '', prompt = '' }, limits) {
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

export function identityFromStoredCard({ name, prompts }, limits) {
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

function identityMatchesCall(cardIdentity, call) {
  if (!call) return false
  if (cardIdentity.toolName && call.toolName && cardIdentity.toolName !== call.toolName) return false
  if (cardIdentity.name !== call.name) return false
  // Refuse matching by name alone when either side lacks a prompt digest.
  if (!cardIdentity.hasPrompt || !call.hasPrompt) return false
  if (call.truncatedPrompt) {
    const { prefixDigest, prefixBytes, totalBytes } = call.truncatedPrompt
    if (typeof cardIdentity.promptText === 'string' && cardIdentity.promptText) {
      const serialized = Buffer.from(JSON.stringify(cardIdentity.promptText), 'utf8')
      if (serialized.length !== totalBytes || serialized.length < prefixBytes) return false
      return sha256(serialized.subarray(0, prefixBytes)) === prefixDigest
    }
    const summary = cardIdentity.promptSummary
    if (summary && summary.totalBytes === totalBytes && summary.prefixBytes === prefixBytes) {
      return summary.prefixDigest === prefixDigest
    }
    return false
  }
  return cardIdentity.promptDigest === call.promptDigest
}

function parseJsonValueAtStart(text) {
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

function parseJsonObjectAtStart(text) {
  const parsed = parseJsonValueAtStart(text)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}

function stripGenericHeader(content) {
  return content.replace(GENERIC_TIMESTAMPS_RE, '')
}

function parseEntryTimestamp(entry) {
  const raw = entry?.timestamp ?? entry?.createdAt ?? entry?.created_at
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      const parsed = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch { return null }
  }
  return null
}

export function classifyCompletionContent(text) {
  if (typeof text !== 'string') return 'non_terminal'
  const trimmed = text.trim()
  if (!trimmed) return 'non_terminal'
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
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

function normalizeListState(raw) {
  const value = trim(raw).toLowerCase()
  return LIST_STATES.has(value) ? value : ''
}

function extractListItems(entry, limits) {
  const collect = value => {
    if (Array.isArray(value)) return value
    if (value && typeof value === 'object') {
      for (const key of ['subagents', 'agents', 'items', 'list']) {
        if (Array.isArray(value[key])) return value[key]
      }
    }
    return null
  }
  let raw = collect(entry?.subagents ?? entry?.agents ?? entry?.result)
  if (!raw && typeof entry?.content === 'string') {
    const body = stripGenericHeader(entry.content).trimStart()
    const listPrefix = LIST_PREFIX_RE.exec(body)
    const jsonText = listPrefix ? body.slice(listPrefix[0].length) : body
    if (jsonText.startsWith('[') || jsonText.startsWith('{')) {
      const parsed = parseJsonValueAtStart(jsonText)
      raw = collect(parsed) ?? (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? [parsed] : null)
    }
  }
  if (!raw) return []
  const items = []
  for (const row of raw.slice(0, limits.maxEntries)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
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

export function parseAgyTranscriptLine(entry, lineIndex, limits, context = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const timestampMs = parseEntryTimestamp(entry)
  const type = trim(entry.type).toUpperCase()
  const source = trim(entry.source).toUpperCase()

  if (type === 'USER_INPUT' || type === 'USER_MESSAGE' || source === 'USER') {
    return { kind: 'boundary', lineIndex, timestampMs }
  }

  if (type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
    const hasTruncatedToolCalls = Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('tool_calls')
    const calls = []
    let listCalls = 0
    for (const rawCall of entry.tool_calls.slice(0, limits.maxEntries)) {
      if (!rawCall || typeof rawCall !== 'object') continue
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
        const count = Math.max(tasks.length, Number.isSafeInteger(args.n) ? args.n : 0, 1)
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
    if (explicitList || context.pendingListCalls > 0) {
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

function uniqueCallMatches(cards, calls) {
  // Returns Map<callIndex, card> and Map<cardKey, callIndex> only for unambiguous 1-to-1 identity pairs.
  const callToCards = new Map()
  const cardToCalls = new Map()
  for (const call of calls) {
    const matches = cards.filter(card => identityMatchesCall(card, call))
    callToCards.set(call.index, matches)
  }
  for (const card of cards) {
    const matches = calls.filter(call => identityMatchesCall(card, call))
    cardToCalls.set(card.cardKey, matches)
  }
  const byCall = new Map()
  const byCard = new Map()
  for (const call of calls) {
    const matches = callToCards.get(call.index)
    if (matches.length !== 1) continue
    const card = matches[0]
    if (cardToCalls.get(card.cardKey).length !== 1) continue
    byCall.set(call.index, card)
    byCard.set(card.cardKey, call.index)
  }
  return { byCall, byCard }
}

function batchSignatureUnique(calls) {
  const seen = new Set()
  for (const call of calls) {
    if (seen.has(call.key)) return false
    seen.add(call.key)
  }
  return true
}

function applyListVerification(unmatchedCalls, availableCreatedIds, listStates) {
  if (!listStates?.size || !unmatchedCalls.length || !availableCreatedIds.length) return []
  const createdSet = new Set(availableCreatedIds)
  const listByRole = new Map()
  const idToRole = new Map()
  for (const id of createdSet) {
    const info = listStates.get(id)
    if (!info?.role) continue
    idToRole.set(id, info.role)
    const bucket = listByRole.get(info.role) ?? []
    bucket.push(id)
    listByRole.set(info.role, bucket)
  }
  const callByRole = new Map()
  for (const call of unmatchedCalls) {
    const bucket = callByRole.get(call.name) ?? []
    bucket.push(call)
    callByRole.set(call.name, bucket)
  }
  const pairs = []
  for (const call of unmatchedCalls) {
    const roleIds = listByRole.get(call.name)
    const roleCalls = callByRole.get(call.name)
    if (roleIds?.length === 1 && roleCalls?.length === 1) {
      pairs.push({ call, sessionId: roleIds[0], source: 'list' })
    }
  }
  return pairs
}

function hasListContradiction(call, sessionId, listStates) {
  const info = listStates?.get(sessionId)
  return !!(info?.role && info.role !== call.name)
}

function buildBoundSessionIndex(cards, parentSessionId, conflictedSessions) {
  const sessionToCard = new Map()
  const duplicates = new Set()
  for (const card of cards) {
    const id = normalizeId(card.sessionId)
    if (!id || id === parentSessionId || conflictedSessions?.has(id)) continue
    if (sessionToCard.has(id)) duplicates.add(id)
    else sessionToCard.set(id, card)
  }
  for (const id of duplicates) sessionToCard.delete(id)
  return { sessionToCard, duplicates }
}

function isUniqueCreated(createdList, sessionId) {
  return createdList.filter(item => item.sessionId === sessionId).length === 1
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
}) {
  const parent = normalizeId(parentSessionId)
  const bindings = []
  const consumedCreatedIds = new Set()
  const matchedCardKeys = new Set()
  const { sessionToCard } = buildBoundSessionIndex(cards, parent, conflictedSessions)
  const isAvailableId = id => !!id && id !== parent && !conflictedSessions.has(id) &&
    !consumedCreatedIds.has(id) && !sessionToCard.has(id)

  const recordBinding = (card, sessionId, source, batch, hasCompletedAnchor = false) => {
    if (!card || card.failed || card.sessionId || matchedCardKeys.has(card.cardKey)) return false
    if (!isAvailableId(sessionId)) return false
    if (batch && !batch.created.some(c => c.sessionId === sessionId)) return false
    matchedCardKeys.add(card.cardKey)
    consumedCreatedIds.add(sessionId)
    sessionToCard.set(sessionId, card)
    bindings.push({ cardKey: card.cardKey, sessionId, source, batchId: batch?.id ?? null, hasCompletedAnchor })
    return true
  }

  // 1. Explicit toolCallId / role+prompt carried directly by a GENERIC creation entry.
  const allCreated = [
    ...batches.flatMap(batch => batch.created.map(entry => ({ entry, batch }))),
    ...standaloneCreated.map(entry => ({ entry, batch: null })),
  ]
  for (const { entry, batch } of allCreated) {
    const id = normalizeId(entry.sessionId)
    if (!isAvailableId(id)) continue
    if (entry.toolCallId) {
      const target = cards.find(c => !c.failed && !c.sessionId && c.toolCallId === entry.toolCallId)
      if (target) recordBinding(target, id, 'explicit_tool_call', batch)
      continue
    }
    if (entry.promptDigest && entry.role) {
      const matches = cards.filter(c => !c.failed && !c.sessionId && !matchedCardKeys.has(c.cardKey) &&
        c.name === entry.role && c.hasPrompt && c.promptDigest === entry.promptDigest)
      if (matches.length === 1) recordBinding(matches[0], id, 'explicit_identity', batch)
    }
  }

  // 2. Track which batches already own cards via anchor IDs or unique identity matches.
  //    Also record how many batches can claim each unbound card so ambiguous cross-batch matches stay conservative.
  const cardBatchClaims = new Map()
  const batchContexts = batches.map(batch => {
    const createdIds = batch.created.map(item => normalizeId(item.sessionId)).filter(id => id && id !== parent)
    const uniqueCreatedIds = [...new Set(createdIds)]
    const hasDuplicateCreated = uniqueCreatedIds.length !== createdIds.length
    const hasConflictedCreated = uniqueCreatedIds.some(id => conflictedSessions.has(id))
    const eligibleCards = cards.filter(card => !card.failed && (
      !card.sessionId || uniqueCreatedIds.includes(normalizeId(card.sessionId))
    ))
    const { byCall, byCard } = uniqueCallMatches(eligibleCards, batch.calls)
    for (const [cardKey] of byCard) {
      const card = eligibleCards.find(c => c.cardKey === cardKey)
      if (card && !card.sessionId) {
        const claims = cardBatchClaims.get(cardKey) ?? new Set()
        claims.add(batch.id)
        cardBatchClaims.set(cardKey, claims)
      }
    }
    const anchoredCalls = new Map()
    const anchoredIds = new Set()
    let hasCompletedAnchor = false
    let anchorMismatch = false
    for (const [callIndex, card] of byCall) {
      const boundId = normalizeId(card.sessionId)
      if (!boundId) continue
      if (!uniqueCreatedIds.includes(boundId) || anchoredIds.has(boundId)) {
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
      batch, uniqueCreatedIds, hasDuplicateCreated, hasConflictedCreated,
      byCall, anchoredCalls, anchoredIds, hasCompletedAnchor, anchorMismatch,
    }
  })

  for (const ctx of batchContexts) {
    const { batch, uniqueCreatedIds, hasDuplicateCreated, hasConflictedCreated, byCall, anchoredCalls, anchoredIds, hasCompletedAnchor, anchorMismatch } = ctx
    if (anchorMismatch || hasDuplicateCreated || hasConflictedCreated) continue
    if (!batch.calls.length || !uniqueCreatedIds.length) continue
    if (uniqueCreatedIds.some(id => !isUniqueCreated(batch.created, id))) continue

    // Keep any unmatched call whose card is ambiguous across multiple batches out of auto-binding
    // unless this batch is already anchored by a sibling session ID.
    const batchAnchored = anchoredCalls.size > 0
    const unmatchedCalls = []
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
      if (recordBinding(card, pair.sessionId, 'list', batch, hasCompletedAnchor)) {
        anchoredCalls.set(pair.call.index, pair.sessionId)
        anchoredIds.add(pair.sessionId)
      }
    }

    const remainingCalls = batch.calls.filter(call => !anchoredCalls.has(call.index) && !matchedCardKeys.has(byCall.get(call.index)?.cardKey))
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
        recordBinding(card, sessionId, batchAnchored ? 'anchor' : 'single_batch', batch, hasCompletedAnchor)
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
      const createdInOrder = batch.created
        .map(item => normalizeId(item.sessionId))
        .filter(id => remainingIds.includes(id))
      if (everyCallObservedAndMatched && batchSignatureUnique(remainingCalls) &&
          createdInOrder.length === remainingCalls.length) {
        const contradictions = remainingCalls.some((call, idx) => hasListContradiction(call, createdInOrder[idx], listStates))
        if (!contradictions) {
          remainingCalls.forEach((call, idx) => {
            const card = byCall.get(call.index)
            recordBinding(card, createdInOrder[idx], 'batch_order', batch, hasCompletedAnchor)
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
        recordBinding(card, id, 'standalone_single', null)
      }
    }
  }

  return bindings
}

export function completionForSession(sessionId, createdLineIndex, completions, listStates, consumedKeys) {
  if (!sessionId) return null
  const relevant = completions.filter(item =>
    item.sessionId === sessionId &&
    item.lineIndex > createdLineIndex &&
    (!consumedKeys || !consumedKeys.has(item.entryKey))
  )
  const listInfo = listStates?.get(sessionId)
  if (!relevant.length) return null
  const latest = relevant.at(-1)
  const listState = listInfo && listInfo.lineIndex >= latest.lineIndex ? listInfo.state : ''
  if (NON_TERMINAL_STATES.has(listState)) return null
  if (FAILED_STATES.has(listState)) return { outcome: 'failed', entryKey: latest.entryKey, lineIndex: latest.lineIndex, timestampMs: latest.timestampMs, envelopeTimestampMs: latest.envelopeTimestampMs }
  if (CANCELLED_STATES.has(listState)) return { outcome: 'cancelled', entryKey: latest.entryKey, lineIndex: latest.lineIndex, timestampMs: latest.timestampMs, envelopeTimestampMs: latest.envelopeTimestampMs }
  if (latest.outcome === 'non_terminal') return null
  return { outcome: latest.outcome, entryKey: latest.entryKey, lineIndex: latest.lineIndex, timestampMs: latest.timestampMs, envelopeTimestampMs: latest.envelopeTimestampMs }
}

function parseIsoStrict(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function hasStrongPreCancelEvidence({ card, turn, binding, created, completion, listStates }) {
  if (!binding.hasCompletedAnchor) return false
  if (binding.source !== 'anchor' && binding.source !== 'list') return false
  const turnStartMs = parseIsoStrict(turn.startedAt)
  const turnEndMs = parseIsoStrict(turn.updatedAt)
  if (turnStartMs == null || turnEndMs == null || turnStartMs > turnEndMs) return false
  const inStrictWindow = ms => Number.isFinite(ms) && ms >= turnStartMs && ms < turnEndMs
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

export function canRecoverHistoricalCard(card, turn, limits) {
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

export function canRecoverParentTurn(turn, statuses, hasUnresolvedNonAgentStep, limits) {
  if (!turn || turn.live) return false
  const recoveredBg = turn.status === 'cancelled' && turn.error === limits.recoveredBackgroundError
  const staleBackground = turn.status === 'background'
  if (!recoveredBg && !staleBackground) return false
  if (hasUnresolvedNonAgentStep) return false
  return statuses.length > 0 && statuses.every(status => status === 'completed')
}

export function planHistoricalSubagentRecovery({
  parentSessionId,
  turn,
  turnCards,
  otherTurnSessionIds = new Set(),
  entries = [],
  limits,
}) {
  const parent = normalizeId(parentSessionId)
  if (!parent || turn?.provider !== 'agy' || !Array.isArray(turnCards) || !turnCards.length) {
    return { updates: [], recoverParentTurn: false }
  }
  const eligible = turnCards.filter(card => canRecoverHistoricalCard(card, turn, limits))
  if (!eligible.length) return { updates: [], recoverParentTurn: false }

  const batches = []
  const standaloneCreated = []
  const completions = []
  const listStates = new Map()
  const createdById = new Map()
  const createdCountById = new Map()
  let activeBatch = null
  let pendingListCalls = 0
  let batchSeq = 0

  for (const raw of entries) {
    const parsed = raw?.kind ? raw : parseAgyTranscriptLine(raw, -1, limits, { pendingListCalls })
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
  const conflictedSessions = new Set()
  for (const id of otherTurnSessionIds) {
    const normalized = normalizeId(id)
    if (normalized) conflictedSessions.add(normalized)
  }
  for (const [id, count] of createdCountById) {
    if (count > 1) conflictedSessions.add(id)
  }

  const normalizedCards = turnCards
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

  const eligibleIds = new Set(eligible.map(card => card.messageId))
  const updates = []
  const nextStatusById = new Map(turnCards.map(card => [card.messageId, card.status]))

  for (const binding of bindings) {
    if (!eligibleIds.has(binding.cardKey)) continue
    const card = eligible.find(item => item.messageId === binding.cardKey)
    if (!card) continue
    const created = createdById.get(binding.sessionId)
    if (!created) continue
    const completion = completionForSession(binding.sessionId, created.lineIndex, completions, listStates)
    // Never persist a partial UUID-only update during historical recovery: leaving
    // unconfirmed cards untouched ensures subsequent reads can recover both ID and status
    // once completion evidence arrives, and avoids claiming success without proof.
    if (completion?.outcome !== 'completed') continue
    if (card.status === 'cancelled') {
      const normalizedCard = normalizedCards.find(item => item.messageId === card.messageId)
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
