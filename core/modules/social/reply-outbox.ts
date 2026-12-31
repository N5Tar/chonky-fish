import { conversation, digest, fail, getErrorCode, isArray, isNonNegativeSafeInt, plain, publicError, serial, text, type Conversation, type JsonStorage } from './core.ts'
import { extractAssistantText, isConversationalUserMessage, type SocialScope } from './policy.ts'

const MAX_ROUTES = 1024
const STATES = new Set(['waiting', 'sending', 'sent', 'unknown', 'failed', 'canceled'])
const INBOUND_ID_RE = /^social-[a-f0-9]{64}$/
const RETRYABLE_ADMISSION = new Set(['SOCIAL_RATE_LIMITED', 'SOCIAL_NOT_CONNECTED'])

type ReplyStatus = 'waiting' | 'sending' | 'sent' | 'unknown' | 'failed' | 'canceled'

export interface ReplyRouteInput {
  sessionId: string
  inboundMessageId: string
  connectionId: string
  conversation: Conversation
  identityRevision: string
  sessionKey: string
  contentHash: string
  eventOffset: number
}

interface ReplyRouteRow extends ReplyRouteInput {
  format: 'plain-user-v1'
  operationId: string
  status: ReplyStatus
  turn?: number
  assistantMessageId?: string
  errorCode?: string
}

interface ReplyOutboxState {
  version: 1
  routes: ReplyRouteRow[]
}

export type ReplyEvidenceResult =
  | { status: 'waiting'; turn?: number; errorCode?: string }
  | { status: 'failed' | 'canceled'; turn?: number; errorCode: string }
  | { status: 'ready'; turn: number; assistantMessageId: string; text: string }

export interface ReplyInspectRow {
  sessionId: string
  inboundMessageId: string
  assistantMessageId?: string
  status: ReplyStatus
  errorCode?: string
}

export interface ReplyOutboxService {
  issueScope(input: { sessionId: string; connectionId: string; conversation: Conversation }): SocialScope
  scopedIdentity(scope: SocialScope): unknown
  revokeScope(scope: SocialScope): void
  send(scope: SocialScope, input: {
    operationId: string
    connectionId: string
    conversation: Conversation
    text: string
  }): Promise<{ readonly status?: string; readonly errorCode?: string } | null | undefined>
}

export interface ReplyOutbox {
  register(input: unknown): Promise<void>
  inspect(): ReplyInspectRow[]
  process(sessionId?: string): Promise<{ pending: boolean }>
  close(): Promise<void>
}

const isInboundId = (value: unknown): value is string => typeof value === 'string' && INBOUND_ID_RE.test(value)
const isReplyStatus = (value: unknown): value is ReplyStatus => typeof value === 'string' && STATES.has(value)
const contentHash = (message: Record<string, unknown>): string => digest(JSON.stringify(message.content ?? null))
const isConversationalEvent = (event: unknown): boolean => plain(event) && event.type === 'user/message' && isConversationalUserMessage(event.data)

function sameConversation(a: Conversation, b: Conversation): boolean {
  if (a.type !== b.type || a.id !== b.id) return false
  if (a.type === 'channel' && b.type === 'channel') return a.guildId === b.guildId
  return true
}

/** Interpret actual SessionEvent envelopes, never assistant stream/tool-result text.
 * Success requires one registered user message in one completed, unmixed turn.
 * The LAST assistant message must itself be a final candidate; never fall back to
 * earlier commentary just because the last message has tool calls or no text. */
export function replyEvidence(
  events: unknown,
  route: { readonly inboundMessageId: string; readonly contentHash: string; readonly turn?: number },
): ReplyEvidenceResult {
  if (!isArray(events)) return { status: 'waiting', errorCode: 'SOCIAL_REPLY_EVIDENCE_MISSING' }
  let index = -1
  let incoming: Record<string, unknown> | undefined
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!plain(event) || event.type !== 'user/message' || !plain(event.data) || event.data.id !== route.inboundMessageId) continue
    if (incoming !== undefined) return { status: 'failed', errorCode: 'SOCIAL_REPLY_AMBIGUOUS' }
    incoming = event
    index = i
  }
  if (!incoming) return { status: 'waiting', errorCode: 'SOCIAL_REPLY_EVIDENCE_MISSING' }
  const data = incoming.data
  if (
    (incoming.surfaceOp !== undefined && incoming.surfaceOp !== 'append')
    || !plain(data)
    || !plain(data.source)
    || data.source.kind !== 'user'
    || data.role !== 'user'
    || contentHash(data) !== route.contentHash
  ) {
    return { status: 'failed', errorCode: 'SOCIAL_REPLY_EVIDENCE_MISMATCH' }
  }
  let start = -1
  for (let i = index - 1; i >= 0; i--) {
    const event = events[i]
    if (!plain(event)) continue
    if (event.type === 'turn/end') break
    if (event.type === 'turn/start') { start = i; break }
  }
  const startEvent = start >= 0 ? events[start] : undefined
  const turn = plain(startEvent) && plain(startEvent.data) ? startEvent.data.turn : undefined
  if (start < 0 || !isNonNegativeSafeInt(turn)) return { status: 'failed', errorCode: 'SOCIAL_REPLY_TURN_INVALID' }
  if (route.turn !== undefined && route.turn !== turn) return { status: 'failed', errorCode: 'SOCIAL_REPLY_TURN_MISMATCH' }
  let end = -1
  for (let i = index + 1; i < events.length; i++) {
    const event = events[i]
    if (!plain(event)) continue
    if (event.type === 'turn/start') return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_TURN_INTERRUPTED' }
    if (event.type === 'turn/end') { end = i; break }
  }
  const stop = end < 0 ? events.length : end
  let conversationalCount = 0
  let last: Record<string, unknown> | undefined
  for (let i = start + 1; i < stop; i++) {
    const event = events[i]
    if (isConversationalEvent(event)) {
      conversationalCount++
      if (conversationalCount > 1) return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_MIXED_TURN' }
    } else if (plain(event) && event.type === 'assistant/message') {
      last = event
    }
  }
  if (conversationalCount !== 1) return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_MIXED_TURN' }
  if (end < 0) return { status: 'waiting', turn }
  const endEvent = events[end]
  if (
    !plain(endEvent)
    || !plain(endEvent.data)
    || endEvent.data.turn !== turn
    || !plain(endEvent.data.reason)
    || endEvent.data.reason.kind !== 'completed'
  ) {
    return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_TURN_INTERRUPTED' }
  }
  const lastData = last && plain(last.data) ? last.data : undefined
  const message = lastData && plain(lastData.message) ? lastData.message : undefined
  if (
    !last
    || (last.surfaceOp !== undefined && last.surfaceOp !== 'append')
    || !lastData
    || lastData.turn !== turn
    || lastData.interrupted
    || !message
    || message.role !== 'assistant'
    || !text(message.id)
    || !isArray(message.content)
  ) {
    return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_FINAL_MISSING' }
  }
  // Audited runtime AssistantMessage has role/content/source, no phase/channel.
  // Completed-turn position and absence of tool calls are the final-output boundary.
  const finalText = extractAssistantText(message.content)
  if (finalText === null) return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_FINAL_MISSING' }
  if (finalText.length > 8000) return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_TOO_LARGE' }
  if (!finalText.trim().length) return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_EMPTY' }
  return { status: 'ready', turn, assistantMessageId: message.id, text: finalText }
}

/** Host-only durable routes. No body/target/credential escapes inspect(). */
export async function createReplyOutbox({
  file,
  service,
  readEvidence,
  storage,
}: {
  file: string
  service: ReplyOutboxService
  readEvidence: (row: ReplyRouteRow) => Promise<unknown>
  storage: JsonStorage
}): Promise<ReplyOutbox> {
  if (!text(file, 4096)) fail('SOCIAL_REPLIES_INVALID')
  const rawState = await storage.readJson(file, { version: 1, routes: [] })
  if (!plain(rawState) || rawState.version !== 1 || !isArray(rawState.routes) || rawState.routes.length > MAX_ROUTES) {
    fail('SOCIAL_REPLIES_INVALID')
  }
  const byInbound = new Map<string, ReplyRouteRow>()
  const routes: ReplyRouteRow[] = []
  for (const row of rawState.routes) {
    if (
      !plain(row)
      || row.format !== 'plain-user-v1'
      || !isInboundId(row.inboundMessageId)
      || byInbound.has(row.inboundMessageId)
      || !text(row.sessionId)
      || !text(row.connectionId)
      || !text(row.identityRevision)
      || !text(row.sessionKey, 2048)
      || !text(row.contentHash)
      || !text(row.operationId, 128)
      || !isNonNegativeSafeInt(row.eventOffset)
      || !isReplyStatus(row.status)
      || (row.turn !== undefined && !isNonNegativeSafeInt(row.turn))
    ) {
      fail('SOCIAL_REPLIES_INVALID')
    }
    const conv = conversation(row.conversation)
    const entry: ReplyRouteRow = {
      format: 'plain-user-v1',
      sessionId: row.sessionId,
      inboundMessageId: row.inboundMessageId,
      connectionId: row.connectionId,
      conversation: conv,
      identityRevision: row.identityRevision,
      sessionKey: row.sessionKey,
      contentHash: row.contentHash,
      eventOffset: row.eventOffset,
      operationId: row.operationId,
      status: row.status,
      ...(typeof row.turn === 'number' ? { turn: row.turn } : {}),
      ...(typeof row.assistantMessageId === 'string' ? { assistantMessageId: row.assistantMessageId } : {}),
      ...(typeof row.errorCode === 'string' ? { errorCode: row.errorCode } : {}),
    }
    // The durable pre-send marker is ambiguous after a crash, never an invitation to retry.
    if (entry.status === 'sending') { entry.status = 'unknown'; entry.errorCode = 'SOCIAL_SEND_UNKNOWN' }
    byInbound.set(entry.inboundMessageId, entry)
    routes.push(entry)
  }
  const state: ReplyOutboxState = { version: 1, routes }
  const queue = serial(32)
  let closed = false
  let poisoned = false
  let closePromise: Promise<void> | undefined

  function active(): void {
    if (closed) fail('SOCIAL_BRIDGE_CLOSED')
    if (poisoned) fail('SOCIAL_REPLY_STORAGE_UNCERTAIN')
  }
  async function persist(): Promise<void> {
    try { await storage.writeJson(file, state) } catch { poisoned = true; fail('SOCIAL_REPLY_STORAGE_UNCERTAIN') }
  }
  return {
    register(input: unknown) {
      const captured = structuredClone(input)
      return queue(async () => {
        active()
        if (!plain(captured)) fail('SOCIAL_REPLIES_INVALID')
        const existing = typeof captured.inboundMessageId === 'string' ? byInbound.get(captured.inboundMessageId) : undefined
        if (existing) {
          let sameTarget = false
          try { sameTarget = sameConversation(existing.conversation, conversation(captured.conversation)) } catch { sameTarget = false }
          if (
            existing.sessionId !== captured.sessionId
            || existing.connectionId !== captured.connectionId
            || existing.identityRevision !== captured.identityRevision
            || existing.sessionKey !== captured.sessionKey
            || existing.contentHash !== captured.contentHash
            || existing.eventOffset !== captured.eventOffset
            || !sameTarget
          ) {
            fail('SOCIAL_REPLY_ROUTE_MISMATCH')
          }
          return
        }
        if (state.routes.length >= MAX_ROUTES) fail('SOCIAL_REPLY_CAPACITY') // Never evict unresolved or idempotency records.
        if (
          !isInboundId(captured.inboundMessageId)
          || !text(captured.sessionId)
          || !text(captured.connectionId)
          || !text(captured.identityRevision)
          || !text(captured.sessionKey, 2048)
          || !text(captured.contentHash)
          || !isNonNegativeSafeInt(captured.eventOffset)
        ) {
          fail('SOCIAL_REPLIES_INVALID')
        }
        const row: ReplyRouteRow = {
          format: 'plain-user-v1',
          sessionId: captured.sessionId,
          inboundMessageId: captured.inboundMessageId,
          connectionId: captured.connectionId,
          conversation: conversation(captured.conversation),
          identityRevision: captured.identityRevision,
          sessionKey: captured.sessionKey,
          contentHash: captured.contentHash,
          eventOffset: captured.eventOffset,
          operationId: digest(JSON.stringify(['social-auto-reply-v1', captured.sessionId, captured.inboundMessageId, captured.identityRevision])),
          status: 'waiting',
        }
        state.routes.push(row)
        byInbound.set(row.inboundMessageId, row)
        await persist()
      })
    },
    inspect() {
      return state.routes.map(row => ({
        sessionId: row.sessionId,
        inboundMessageId: row.inboundMessageId,
        ...(row.assistantMessageId ? { assistantMessageId: row.assistantMessageId } : {}),
        status: row.status,
        ...(row.errorCode ? { errorCode: row.errorCode } : {}),
      }))
    },
    process(sessionId?: string) {
      return queue(async () => {
        active()
        for (const row of state.routes) {
          if (closed) break
          if (row.status !== 'waiting' || (sessionId !== undefined && row.sessionId !== sessionId)) continue
          let proof: ReplyEvidenceResult
          try { proof = replyEvidence(await readEvidence(row), row) }
          catch (error) { row.errorCode = publicError(error); continue }
          if (closed) break
          if (proof.turn !== undefined && row.turn === undefined) { row.turn = proof.turn; await persist() }
          if (proof.status === 'waiting') { if (proof.errorCode) row.errorCode = proof.errorCode; continue }
          if (proof.status !== 'ready') { row.status = proof.status; row.errorCode = proof.errorCode; await persist(); continue }
          let scope: SocialScope | undefined
          try {
            scope = service.issueScope({ sessionId: row.sessionId, connectionId: row.connectionId, conversation: row.conversation })
            if (scope.identityRevision !== row.identityRevision || scope.sessionKey !== row.sessionKey) fail('SOCIAL_SCOPE_STALE')
            service.scopedIdentity(scope)
          } catch (error) {
            if (scope) service.revokeScope(scope)
            row.errorCode = publicError(error)
            if (getErrorCode(error) !== 'SOCIAL_NOT_CONNECTED') { row.status = 'failed'; await persist() }
            continue
          }
          try {
            if (closed) break
            row.assistantMessageId = proof.assistantMessageId
            row.status = 'sending'
            delete row.errorCode
            await persist() // Stable operation + pre-send intent before the only external write.
            if (closed) break
            let result: { readonly status?: string; readonly errorCode?: string } | null | undefined
            try {
              result = await service.send(scope, {
                operationId: row.operationId,
                connectionId: row.connectionId,
                conversation: row.conversation,
                text: proof.text,
              })
            } catch (error) {
              // These service-level admission errors precede transport dispatch.
              // Keep the SAME operation id for a later pump; a driver-returned
              // failed result below is terminal and is never retried this way.
              const code = getErrorCode(error)
              if (code !== undefined && RETRYABLE_ADMISSION.has(code)) {
                row.status = 'waiting'
                row.errorCode = code
                await persist()
                continue
              }
              result = { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
            }
            row.status = result?.status === 'accepted' ? 'sent' : result?.status === 'failed' ? 'failed' : 'unknown'
            if (row.status !== 'sent') {
              row.errorCode = row.status === 'unknown' ? 'SOCIAL_SEND_UNKNOWN' : publicError({ code: result?.errorCode })
            }
            await persist()
          } finally { service.revokeScope(scope) }
        }
        return { pending: !closed && state.routes.some(row => row.status === 'waiting') }
      })
    },
    close() {
      if (!closePromise) { closed = true; closePromise = queue(async () => {}, true) }
      return closePromise
    },
  }
}
