/**
 * Exact correlation and display projection for companion text-Composer optimistic turns.
 * Matches host visible user rows strictly by `clientMessageId` or HTTP 202 `messageId`.
 * Leaves `chat.getMessages()` untouched for voice and other subscribers.
 */

export type PendingTurnPhase = 'sending' | 'accepted' | 'running'
export type HostUserSendState = 'queued' | 'running'
export type HostSnapshotPhase = 'connecting' | 'ready' | 'error'

export interface HostSnapshotError {
  readonly message?: string
  readonly code?: string
  readonly messageId?: string
  readonly executor?: string
}

export interface HostSnapshotStatus {
  readonly phase?: HostSnapshotPhase
  readonly error?: HostSnapshotError | null
}

export interface HostMessageSourceRef {
  readonly sessionId: string
  readonly seq: number
}

interface HostMessageBase {
  readonly id?: string
  readonly text?: string
  readonly time?: string
  readonly at?: string
}

export interface HostUserMessage extends HostMessageBase {
  readonly role: 'user'
  readonly clientMessageId?: string
  readonly sendState?: HostUserSendState
}

export interface HostFishMessage extends HostMessageBase {
  readonly role: 'fish'
  readonly streaming?: boolean
  readonly turnMessageId?: string
  readonly sourceRef?: HostMessageSourceRef
}

export type HostVisibleMessage = HostUserMessage | HostFishMessage
type HostMessages = readonly (HostVisibleMessage | null | undefined)[]

interface PendingTurnIdentity {
  localId: string
  waitId: string
  clientMessageId: string
  sessionId: string
}

export interface CreatePendingTurnInput extends Readonly<PendingTurnIdentity> {
  readonly epoch: string | number
  readonly text?: string | null
  readonly at?: string
}

export interface PendingTurn extends PendingTurnIdentity {
  epoch: string
  text: string
  at: string
  phase: PendingTurnPhase
  messageId: string
  hostAccepted: boolean
  hostUserIndex: number
}

export interface PendingTurnReceipt {
  readonly messageId?: string | null
}

export interface PendingTurnSnapshot {
  readonly sessionId?: string | null
  readonly epoch?: string | number | null
  readonly running?: boolean
  readonly status?: HostSnapshotStatus | null
  readonly messages?: HostMessages
}

export interface PromotedTurnPair {
  readonly localId: string
  readonly messageId: string
}

export interface ReconcilePendingTurnsResult {
  turns: PendingTurn[]
  promotedPairs: PromotedTurnPair[]
}

export interface CompanionHostDisplayMessage {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly completedAt?: string
  readonly streaming?: boolean
  readonly hideMeta?: boolean
}

export interface CompanionPendingUserDisplayMessage {
  id: string
  role: 'user'
  text: string
  completedAt: string
  pending: boolean
  hideMeta: true
}

export interface CompanionWaitingDisplayMessage {
  id: string
  role: 'waiting'
  text: string
  status: PendingTurnPhase
}

export type CompanionDisplayMessage<THostMessage extends CompanionHostDisplayMessage> =
  | THostMessage
  | CompanionPendingUserDisplayMessage
  | CompanionWaitingDisplayMessage

export function createPendingTurn(input: CreatePendingTurnInput): PendingTurn {
  return {
    localId: input.localId,
    waitId: input.waitId,
    clientMessageId: input.clientMessageId,
    sessionId: input.sessionId,
    epoch: String(input.epoch),
    text: String(input.text || '').trim(),
    at: input.at || new Date().toISOString(),
    phase: 'sending',
    messageId: '',
    hostAccepted: false,
    hostUserIndex: -1,
  }
}

export function acceptPendingTurn(turn: PendingTurn, { messageId = '' }: PendingTurnReceipt = {}): PendingTurn {
  turn.hostAccepted = true
  if (typeof messageId === 'string' && messageId) turn.messageId = messageId
  if (turn.phase === 'sending') turn.phase = 'accepted'
  return turn
}

function findOwnUserIndex(messages: HostMessages, cid: string, mid: string): number {
  if (!cid && !mid) return -1
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg?.role === 'user' && ((cid && msg.clientMessageId === cid) || (mid && msg.id === mid))) return i
  }
  return -1
}

function hasFishExit(messages: HostMessages, userId: string, checkStream: boolean): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'fish') continue
    if (!msg.streaming && userId && msg.turnMessageId === userId) return true
    if (checkStream && msg.streaming && typeof msg.text === 'string' && msg.text.trim().length > 0) return true
  }
  return false
}

function collectAllReplies(messages: HostMessages): Set<string> {
  const replies = new Set<string>()
  for (const msg of messages) if (msg?.role === 'fish' && !msg.streaming && msg.turnMessageId) replies.add(msg.turnMessageId)
  return replies
}

function indexTurns(turns: readonly PendingTurn[], messages: HostMessages) {
  const clientIndex = new Map<string, number>()
  const userIndex = new Map<string, number>()
  let replies: Set<string> | null = null
  for (const turn of turns) {
    if (turn.clientMessageId) clientIndex.set(turn.clientMessageId, -1)
    if (turn.messageId) userIndex.set(turn.messageId, -1)
  }
  if (!clientIndex.size && !userIndex.size) return null
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg?.role === 'user') {
      if (clientIndex.size && msg.clientMessageId && clientIndex.get(msg.clientMessageId) === -1) clientIndex.set(msg.clientMessageId, i)
      if (userIndex.size && msg.id && userIndex.get(msg.id) === -1) userIndex.set(msg.id, i)
    } else if (userIndex.size && msg?.role === 'fish' && !msg.streaming && msg.turnMessageId && userIndex.has(msg.turnMessageId)) {
      ;(replies ??= new Set()).add(msg.turnMessageId)
    }
  }
  return { clientIndex, userIndex, replies }
}

/**
 * Reconcile pending typed turns against the latest raw host snapshot.
 * Exits as soon as the matched user row finishes/stops, has a visible reply,
 * or emits non-empty streaming text while its own turn is `running`.
 */
export function reconcilePendingTurns(
  turns: readonly PendingTurn[],
  snapshot?: PendingTurnSnapshot | null,
): ReconcilePendingTurnsResult {
  if (!Array.isArray(turns) || !turns.length) return { turns: [], promotedPairs: [] }
  const sessionId = snapshot?.sessionId || ''
  const epoch = snapshot?.epoch !== undefined && snapshot?.epoch !== null ? String(snapshot.epoch) : ''
  if (turns.length === 1 && (turns[0].sessionId !== sessionId || turns[0].epoch !== epoch)) return { turns: [], promotedPairs: [] }
  const matching = turns.length === 1 ? turns : turns.filter(turn => turn.sessionId === sessionId && turn.epoch === epoch)
  if (!matching.length) return { turns: [], promotedPairs: [] }
  const surviving: PendingTurn[] = []
  const promotedPairs: PromotedTurnPair[] = []
  const running = Boolean(snapshot?.running)
  const messages: HostMessages = Array.isArray(snapshot?.messages) ? snapshot.messages : []
  const errorMsgId = typeof snapshot?.status?.error?.messageId === 'string' ? snapshot.status.error.messageId : ''
  const multi = matching.length > 1 ? indexTurns(matching, messages) : null
  let streamState: boolean | null = null
  let allReplies: Set<string> | null = null
  for (const turn of matching) {
    const idx = multi && (!turn.messageId || multi.userIndex.has(turn.messageId)) ? multi : null
    const cidIdx = idx ? (idx.clientIndex.get(turn.clientMessageId) ?? -1) : -1
    const idIdx = idx ? (idx.userIndex.get(turn.messageId) ?? -1) : -1
    const userIndex = idx
      ? (cidIdx < 0 ? idIdx : idIdx < 0 ? cidIdx : Math.min(cidIdx, idIdx))
      : findOwnUserIndex(messages, turn.clientMessageId, turn.messageId)
    const raw = userIndex >= 0 ? messages[userIndex] : undefined
    const userMsg = raw?.role === 'user' ? raw : null
    if (userMsg?.id && !turn.messageId) turn.messageId = userMsg.id
    if (userMsg?.id) promotedPairs.push({ localId: turn.localId, messageId: userMsg.id })
    const id = turn.messageId
    if (id && errorMsgId && errorMsgId === id) continue
    const sendState = userMsg?.sendState
    if (userMsg && sendState !== 'running' && sendState !== 'queued') continue
    const streamExit = sendState === 'running' && running
    if (idx) {
      if (streamExit && (streamState ??= hasFishExit(messages, '', true))) continue
      if (id && (idx.userIndex.has(id) ? idx.replies?.has(id) : (allReplies ??= collectAllReplies(messages)).has(id))) continue
    } else if ((streamExit || id) && hasFishExit(messages, id, streamExit)) continue
    turn.phase = sendState === 'running' ? 'running' : sendState === 'queued' || turn.hostAccepted ? 'accepted' : 'sending'
    turn.hostUserIndex = userIndex
    surviving.push(turn)
  }
  return { turns: surviving, promotedPairs }
}

export function buildCompanionDisplayMessages<THostMessage extends CompanionHostDisplayMessage>(
  mappedHostMessages: readonly THostMessage[],
  pendingTurns: readonly PendingTurn[],
  getPhaseLabel: (phase: PendingTurnPhase) => string,
): readonly CompanionDisplayMessage<THostMessage>[] {
  if (!Array.isArray(pendingTurns) || !pendingTurns.length) return mappedHostMessages
  const lastIdx = mappedHostMessages.length - 1
  let afterIndex: Map<number, CompanionWaitingDisplayMessage[]> | null = null
  let endExtras: CompanionWaitingDisplayMessage[] | null = null
  let tail: (CompanionPendingUserDisplayMessage | CompanionWaitingDisplayMessage)[] | null = null
  let minIdx = lastIdx
  for (const turn of pendingTurns) {
    const waiting: CompanionWaitingDisplayMessage = { id: turn.waitId, role: 'waiting', text: getPhaseLabel(turn.phase), status: turn.phase }
    const idx = turn.hostUserIndex
    if (idx === lastIdx && idx >= 0) (endExtras ??= []).push(waiting)
    else if (idx >= 0 && idx < lastIdx && Number.isInteger(idx)) {
      const bucket = (afterIndex ??= new Map()).get(idx)
      bucket ? bucket.push(waiting) : afterIndex.set(idx, [waiting])
      if (idx < minIdx) minIdx = idx
    } else if (!(idx >= 0)) (tail ??= []).push({ id: turn.localId, role: 'user', text: turn.text, completedAt: turn.at, pending: !turn.hostAccepted, hideMeta: true }, waiting)
  }
  const out: CompanionDisplayMessage<THostMessage>[] = afterIndex ? mappedHostMessages.slice(0, minIdx) : mappedHostMessages.slice()
  if (afterIndex) {
    for (let i = minIdx; i < lastIdx; i++) {
      out.push(mappedHostMessages[i])
      const extras = afterIndex.get(i)
      if (extras) for (const row of extras) out.push(row)
    }
    out.push(mappedHostMessages[lastIdx])
  }
  if (endExtras) for (const row of endExtras) out.push(row)
  if (tail) for (const row of tail) out.push(row)
  return out
}
