import { randomUUID } from 'node:crypto'
import { digest, getErrorCode, isArray, isNonNegativeSafeInt, isPositiveSafeInt, jsonBytes, plain, type Conversation } from './core.ts'
import { DEFAULT_INBOX_LIMITS, type InboxLimits } from './limits.ts'

export { DEFAULT_INBOX_LIMITS } from './limits.ts'
export type { InboxLimits } from './limits.ts'

type InboxConversation = Conversation & { guildId?: string }

export interface InboxMessageInput {
  platform: string
  connectionId: string
  provider?: string
  messageId: string
  conversation: InboxConversation
  sender: { id: string; name?: string; staffId?: string; corpId?: string; isBot?: boolean }
  text: string
  sentAt: number
  mentionsSelf?: boolean
  replyToSelf?: boolean
  [key: string]: unknown
}

export interface InboxMessage extends InboxMessageInput {
  seq: number
  receivedAt: number
}

export interface InboxDedupEntry {
  messageId: string
  seq: number
  at: number
}

export interface InboxBatchInternal {
  batchId: string
  sessionKey: string
  identityRevision: string
  fromSeq: number
  throughSeq: number
  messages: InboxMessage[]
  hasMore: boolean
  hasGap: boolean
  createdAt: number
}

export type InboxBatch = Omit<InboxBatchInternal, 'createdAt'>

export interface InboxSession {
  sessionKey: string
  identityRevision: string
  platform: string
  connectionId: string
  conversation: InboxConversation
  nextSeq: number
  cursor: number
  revision: number
  droppedCount: number
  gapThroughSeq: number
  messages: InboxMessage[]
  dedup: InboxDedupEntry[]
  batch: InboxBatchInternal | null
}

interface AcknowledgedBatch {
  batchId: string
  sessionKey: string
  identityRevision: string
  throughSeq: number
}

interface InboxDoc {
  version: 1
  sessions: InboxSession[]
  acknowledged: AcknowledgedBatch[]
}

export interface InboxNotice {
  kind: 'social.inbox_changed'
  sessionKey: string
  platform: string
  connectionId: string
  conversation: InboxConversation
  identityRevision: string
  revision: number
  unreadCount: number
  mentionsSelf: boolean
  firstUnreadAt?: number
  lastMessageAt?: number
  hasGap: boolean
  droppedCount: number
}

export interface InboxAppendResult {
  accepted: boolean
  duplicate: boolean
  sessionKey: string
  seq: number
  retained?: boolean
}

export interface InboxAckResult {
  acknowledged: true
  throughSeq: number
}

export interface InboxSnapshotHandle {
  read(maxBytes: number): Promise<string>
  write(encoded: string): Promise<void>
  close(): void
}

export interface InboxStorage {
  openInbox(directory: string): Promise<InboxSnapshotHandle>
}

export interface InboxStore {
  append(message: unknown, options?: { identityRevision?: unknown }): Promise<InboxAppendResult>
  listNotices(): Promise<InboxNotice[]>
  readBatch(input: unknown): Promise<InboxBatch | null>
  acknowledgeBatch(input: unknown, authorize?: () => void): Promise<InboxAckResult>
  close(): Promise<void>
}

interface MutableInboxLimits {
  maxSessions: number
  maxMessagesPerSession: number
  maxBytesPerSession: number
  maxMessages: number
  maxBytes: number
  maxMessageBytes: number
  ttlMs: number
  maxBatchMessages: number
  maxBatchChars: number
  maxBatches: number
  maxRetainedBatchBytes: number
  batchTtlMs: number
  maxDedupEntriesPerSession: number
  maxAcknowledgedBatches: number
  maxStateBytes: number
  maxPendingOperations: number
}

interface IndexedState {
  doc: InboxDoc
  sessionMap: Map<string, InboxSession>
  sessionBytes: Map<InboxSession, number>
  dedupMaps: Map<InboxSession, Map<string, number>>
  totalMessages: number
  totalBytes: number
  monotonicMessages: boolean
  monotonicDedup: boolean
  maxMsgAt: number
  maxDedupAt: number
}

class InboxError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const clone = <T>(value: T): T => structuredClone(value)
const fail = (code: string, message: string): InboxError => new InboxError(code, message)
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const partitionKey = (sessionKey: string, revision: string): string => `${sessionKey.length}:${sessionKey}:${revision}`
const arrayBytes = (count: number, contentBytes: number): number => count === 0 ? 2 : 2 + count - 1 + contentBytes

function setLimit(config: MutableInboxLimits, key: string, value: number): void {
  switch (key) {
    case 'maxSessions': config.maxSessions = value; return
    case 'maxMessagesPerSession': config.maxMessagesPerSession = value; return
    case 'maxBytesPerSession': config.maxBytesPerSession = value; return
    case 'maxMessages': config.maxMessages = value; return
    case 'maxBytes': config.maxBytes = value; return
    case 'maxMessageBytes': config.maxMessageBytes = value; return
    case 'ttlMs': config.ttlMs = value; return
    case 'maxBatchMessages': config.maxBatchMessages = value; return
    case 'maxBatchChars': config.maxBatchChars = value; return
    case 'maxBatches': config.maxBatches = value; return
    case 'maxRetainedBatchBytes': config.maxRetainedBatchBytes = value; return
    case 'batchTtlMs': config.batchTtlMs = value; return
    case 'maxDedupEntriesPerSession': config.maxDedupEntriesPerSession = value; return
    case 'maxAcknowledgedBatches': config.maxAcknowledgedBatches = value; return
    case 'maxStateBytes': config.maxStateBytes = value; return
    case 'maxPendingOperations': config.maxPendingOperations = value; return
    default: throw fail('INBOX_INVALID_LIMIT', `Invalid inbox limit: ${key}`)
  }
}

function parseTarget(message: unknown): {
  platform: string
  connectionId: string
  conversation: InboxConversation
  key: string
} {
  if (!plain(message) || !isText(message.platform) || !isText(message.connectionId) || !plain(message.conversation)) {
    throw fail('INBOX_INVALID_MESSAGE', 'Invalid message target')
  }
  const conv = message.conversation
  if (!isText(conv.id) || (conv.guildId !== undefined && !isText(conv.guildId))) {
    throw fail('INBOX_INVALID_MESSAGE', 'Invalid message target')
  }
  let normalized: InboxConversation
  if (conv.type === 'channel') {
    if (!isText(conv.guildId)) throw fail('INBOX_INVALID_MESSAGE', 'Invalid message target')
    normalized = { ...conv, type: 'channel', id: conv.id, guildId: conv.guildId }
  } else if (conv.type === 'direct' || conv.type === 'group') {
    normalized = { ...conv, type: conv.type, id: conv.id, ...(typeof conv.guildId === 'string' ? { guildId: conv.guildId } : {}) }
  } else {
    throw fail('INBOX_INVALID_MESSAGE', 'Invalid message target')
  }
  const guild = typeof conv.guildId === 'string' ? conv.guildId : ''
  return {
    platform: message.platform,
    connectionId: message.connectionId,
    conversation: normalized,
    key: JSON.stringify([message.platform, message.connectionId, normalized.type, guild, normalized.id]),
  }
}

export function createSessionKey(message: unknown): string {
  return parseTarget(message).key
}

function parseMessageInput(message: unknown): { input: InboxMessageInput; sessionKey: string } {
  const target = parseTarget(message)
  if (
    !plain(message)
    || !isText(message.messageId)
    || typeof message.text !== 'string'
    || !plain(message.sender)
    || !isText(message.sender.id)
    || !isFiniteNumber(message.sentAt)
  ) {
    throw fail('INBOX_INVALID_MESSAGE', 'Invalid message fields')
  }
  const sender: InboxMessageInput['sender'] = {
    ...message.sender,
    id: message.sender.id,
    ...(typeof message.sender.name === 'string' ? { name: message.sender.name } : {}),
    ...(typeof message.sender.staffId === 'string' ? { staffId: message.sender.staffId } : {}),
    ...(typeof message.sender.corpId === 'string' ? { corpId: message.sender.corpId } : {}),
    ...(typeof message.sender.isBot === 'boolean' ? { isBot: message.sender.isBot } : {}),
  }
  return {
    sessionKey: target.key,
    input: {
      ...message,
      platform: target.platform,
      connectionId: target.connectionId,
      conversation: target.conversation,
      messageId: message.messageId,
      sender,
      text: message.text,
      sentAt: message.sentAt,
      ...(typeof message.provider === 'string' ? { provider: message.provider } : {}),
      ...(typeof message.mentionsSelf === 'boolean' ? { mentionsSelf: message.mentionsSelf } : {}),
      ...(typeof message.replyToSelf === 'boolean' ? { replyToSelf: message.replyToSelf } : {}),
    },
  }
}

function parseStoredMessage(
  raw: unknown,
  expectedSessionKey: string,
  minSeqExclusive: number,
  maxSeqLimit: number,
  inclusiveMax: boolean,
): InboxMessage {
  const check = (condition: boolean): void => {
    if (!condition) throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
  }
  const parsed = parseMessageInput(raw)
  check(plain(raw))
  if (!plain(raw)) throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
  const seq = raw.seq
  const receivedAt = raw.receivedAt
  check(
    parsed.sessionKey === expectedSessionKey
    && isPositiveSafeInt(seq)
    && seq > minSeqExclusive
    && (inclusiveMax ? seq <= maxSeqLimit : seq < maxSeqLimit)
    && isFiniteNumber(receivedAt),
  )
  if (!isPositiveSafeInt(seq) || !isFiniteNumber(receivedAt)) {
    throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
  }
  return { ...parsed.input, seq, receivedAt }
}

function indexValidatedState(
  rawState: unknown,
  msgByteCache: WeakMap<InboxMessage, number>,
): IndexedState {
  const check = (condition: boolean): void => {
    if (!condition) throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
  }
  if (!plain(rawState) || rawState.version !== 1 || !isArray(rawState.sessions) || !isArray(rawState.acknowledged)) {
    throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
  }
  const sessionMap = new Map<string, InboxSession>()
  const sessionBytes = new Map<InboxSession, number>()
  const dedupMaps = new Map<InboxSession, Map<string, number>>()
  const batchIds = new Set<string>()
  const sessions: InboxSession[] = []
  let totalMessages = 0
  let totalBytes = 0
  let monotonicMessages = true
  let monotonicDedup = true
  let maxMsgAt = -Infinity
  let maxDedupAt = -Infinity

  for (const item of rawState.sessions) {
    if (!plain(item) || !isText(item.identityRevision) || typeof item.sessionKey !== 'string') {
      throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
    }
    const target = parseTarget(item)
    check(item.sessionKey === target.key)
    const key = partitionKey(item.sessionKey, item.identityRevision)
    check(!sessionMap.has(key))
    if (
      !isPositiveSafeInt(item.nextSeq)
      || !isNonNegativeSafeInt(item.cursor)
      || item.cursor >= item.nextSeq
      || !isNonNegativeSafeInt(item.revision)
      || !isNonNegativeSafeInt(item.droppedCount)
      || !isNonNegativeSafeInt(item.gapThroughSeq)
      || item.gapThroughSeq >= item.nextSeq
      || !isArray(item.messages)
      || !isArray(item.dedup)
    ) {
      throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
    }
    const messages: InboxMessage[] = []
    let previous = item.cursor
    let prevMsgAt = -Infinity
    let sBytes = 0
    for (const rawMsg of item.messages) {
      const msg = parseStoredMessage(rawMsg, item.sessionKey, previous, item.nextSeq, false)
      previous = msg.seq
      if (msg.receivedAt < prevMsgAt) monotonicMessages = false
      prevMsgAt = msg.receivedAt
      if (msg.receivedAt > maxMsgAt) maxMsgAt = msg.receivedAt
      const size = jsonBytes(msg)
      msgByteCache.set(msg, size)
      sBytes += size
      totalBytes += size
      totalMessages += 1
      messages.push(msg)
    }
    const dedupMap = new Map<string, number>()
    const dedup: InboxDedupEntry[] = []
    let prevDedupAt = -Infinity
    for (const d of item.dedup) {
      if (
        !plain(d)
        || !isText(d.messageId)
        || !isPositiveSafeInt(d.seq)
        || d.seq >= item.nextSeq
        || !isFiniteNumber(d.at)
        || dedupMap.has(d.messageId)
      ) {
        throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
      }
      if (d.at < prevDedupAt) monotonicDedup = false
      prevDedupAt = d.at
      if (d.at > maxDedupAt) maxDedupAt = d.at
      dedupMap.set(d.messageId, d.seq)
      dedup.push({ messageId: d.messageId, seq: d.seq, at: d.at })
    }
    let batch: InboxBatchInternal | null = null
    if (item.batch !== null) {
      const b = item.batch
      if (
        !plain(b)
        || !isText(b.batchId)
        || batchIds.has(b.batchId)
        || b.sessionKey !== item.sessionKey
        || b.identityRevision !== item.identityRevision
        || !isPositiveSafeInt(b.fromSeq)
        || b.fromSeq <= item.cursor
        || !isPositiveSafeInt(b.throughSeq)
        || b.throughSeq < b.fromSeq
        || b.throughSeq >= item.nextSeq
        || !isFiniteNumber(b.createdAt)
        || typeof b.hasMore !== 'boolean'
        || typeof b.hasGap !== 'boolean'
        || !isArray(b.messages)
        || b.messages.length === 0
      ) {
        throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
      }
      batchIds.add(b.batchId)
      const batchMessages: InboxMessage[] = []
      previous = b.fromSeq - 1
      for (const rawMsg of b.messages) {
        const msg = parseStoredMessage(rawMsg, item.sessionKey, previous, b.throughSeq, true)
        previous = msg.seq
        batchMessages.push(msg)
      }
      check(batchMessages[0].seq === b.fromSeq && previous === b.throughSeq)
      batch = {
        batchId: b.batchId,
        sessionKey: item.sessionKey,
        identityRevision: item.identityRevision,
        fromSeq: b.fromSeq,
        throughSeq: b.throughSeq,
        messages: batchMessages,
        hasMore: b.hasMore,
        hasGap: b.hasGap,
        createdAt: b.createdAt,
      }
    }
    const session: InboxSession = {
      sessionKey: item.sessionKey,
      identityRevision: item.identityRevision,
      platform: target.platform,
      connectionId: target.connectionId,
      conversation: target.conversation,
      nextSeq: item.nextSeq,
      cursor: item.cursor,
      revision: item.revision,
      droppedCount: item.droppedCount,
      gapThroughSeq: item.gapThroughSeq,
      messages,
      dedup,
      batch,
    }
    sessionMap.set(key, session)
    sessionBytes.set(session, sBytes)
    dedupMaps.set(session, dedupMap)
    sessions.push(session)
  }

  const acknowledged: AcknowledgedBatch[] = []
  for (const a of rawState.acknowledged) {
    if (
      !plain(a)
      || !isText(a.batchId)
      || typeof a.sessionKey !== 'string'
      || !isText(a.identityRevision)
      || !isPositiveSafeInt(a.throughSeq)
    ) {
      throw fail('INBOX_CORRUPT', 'Invalid inbox snapshot')
    }
    const s = sessionMap.get(partitionKey(a.sessionKey, a.identityRevision))
    check(!!s && a.throughSeq <= s.cursor && !batchIds.has(a.batchId))
    batchIds.add(a.batchId)
    acknowledged.push({
      batchId: a.batchId,
      sessionKey: a.sessionKey,
      identityRevision: a.identityRevision,
      throughSeq: a.throughSeq,
    })
  }
  return {
    doc: { version: 1, sessions, acknowledged },
    sessionMap,
    sessionBytes,
    dedupMaps,
    totalMessages,
    totalBytes,
    monotonicMessages,
    monotonicDedup,
    maxMsgAt,
    maxDedupAt,
  }
}

/** Internal storage only: authorization/current identity checks belong to the caller.
 * One writer process per directory. Every method returns a Promise; failed writes
 * poison this instance so it cannot report success from an ambiguous disk state.
 */
export async function createInboxStore({
  directory,
  limits = {},
  now = Date.now,
  storage,
}: {
  directory: string
  limits?: Partial<InboxLimits>
  now?: () => number
  storage: InboxStorage
}): Promise<InboxStore> {
  if (typeof directory !== 'string' || !directory) throw fail('INBOX_INVALID_DIRECTORY', 'Directory is required')
  const config: MutableInboxLimits = { ...DEFAULT_INBOX_LIMITS }
  for (const [key, value] of Object.entries(limits)) {
    if (!Object.hasOwn(config, key) || !isPositiveSafeInt(value)) {
      throw fail('INBOX_INVALID_LIMIT', `Invalid inbox limit: ${key}`)
    }
    setLimit(config, key, value)
  }
  if (typeof now !== 'function') throw fail('INBOX_INVALID_CLOCK', 'Clock must be a function')

  const snapshot = await storage.openInbox(directory)
  const msgByteCache = new WeakMap<InboxMessage, number>()
  let state: IndexedState = {
    doc: { version: 1, sessions: [], acknowledged: [] },
    sessionMap: new Map(),
    sessionBytes: new Map(),
    dedupMaps: new Map(),
    totalMessages: 0,
    totalBytes: 0,
    monotonicMessages: true,
    monotonicDedup: true,
    maxMsgAt: -Infinity,
    maxDedupAt: -Infinity,
  }

  try {
    try {
      const envelope: unknown = JSON.parse(await snapshot.read(config.maxStateBytes))
      if (!plain(envelope) || typeof envelope.payload !== 'string' || digest(envelope.payload) !== envelope.sha256) {
        throw fail('INBOX_CORRUPT', 'Inbox snapshot checksum mismatch')
      }
      const rawPayload: unknown = JSON.parse(envelope.payload)
      const parsed = indexValidatedState(rawPayload, msgByteCache)
      const batches: InboxBatchInternal[] = []
      let retainedBatchBytes = 0
      for (const s of parsed.doc.sessions) {
        if (s.batch) {
          batches.push(s.batch)
          retainedBatchBytes += jsonBytes(s.batch)
        }
      }
      if (
        parsed.doc.sessions.length > config.maxSessions
        || parsed.doc.acknowledged.length > config.maxAcknowledgedBatches
        || batches.length > config.maxBatches
        || retainedBatchBytes > config.maxRetainedBatchBytes
        || parsed.doc.sessions.some(s => s.dedup.length > config.maxDedupEntriesPerSession)
        || batches.some(b => {
          if (b.messages.length > config.maxBatchMessages) return true
          let chars = 0
          for (const m of b.messages) chars += m.text.length
          return chars > config.maxBatchChars
        })
      ) {
        throw fail('INBOX_CORRUPT', 'Recovered metadata exceeds configured bounds')
      }
      state = parsed
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') throw fail('INBOX_CORRUPT', 'Inbox recovery failed; original snapshot preserved')
    }
  } catch (error) { snapshot.close(); throw error }

  let tail: Promise<unknown> = Promise.resolve()
  let pendingOperations = 0
  let closed = false
  let closePromise: Promise<void> | undefined
  let poisoned: InboxError | null = null

  const clock = (): number => {
    const value = now()
    if (!Number.isFinite(value)) throw fail('INBOX_INVALID_CLOCK', 'Clock must return finite milliseconds')
    return value
  }
  const messageSize = (message: InboxMessage): number => {
    const cached = msgByteCache.get(message)
    if (cached !== undefined) return cached
    const size = jsonBytes(message)
    msgByteCache.set(message, size)
    return size
  }

  function needsPrune(current: IndexedState, at: number): boolean {
    if (current.doc.acknowledged.length > config.maxAcknowledgedBatches) return true
    if (current.totalMessages > config.maxMessages || current.totalBytes > config.maxBytes) return true
    for (const s of current.doc.sessions) {
      if (s.batch && at - s.batch.createdAt >= config.batchTtlMs) return true
      const sBytes = current.sessionBytes.get(s) ?? 0
      if (s.messages.length > config.maxMessagesPerSession || arrayBytes(s.messages.length, sBytes) > config.maxBytesPerSession) {
        return true
      }
      if (s.dedup.length > config.maxDedupEntriesPerSession) return true
      if (s.messages.length > 0) {
        if (current.monotonicMessages) {
          if (at - s.messages[0].receivedAt >= config.ttlMs) return true
        } else {
          for (const m of s.messages) if (at - m.receivedAt >= config.ttlMs) return true
        }
      }
      if (s.dedup.length > 0) {
        if (current.monotonicDedup) {
          if (at - s.dedup[0].at >= config.ttlMs) return true
        } else {
          for (const d of s.dedup) if (at - d.at >= config.ttlMs) return true
        }
      }
    }
    return false
  }

  interface DraftCtx {
    next: IndexedState
    dirty: boolean
    cloned: Set<InboxSession>
    sessionsCopied: boolean
    ackCopied: boolean
  }

  function ensureDraft(ctx: DraftCtx | null): DraftCtx {
    if (ctx) return ctx
    return {
      next: {
        doc: { version: 1, sessions: state.doc.sessions, acknowledged: state.doc.acknowledged },
        sessionMap: state.sessionMap,
        sessionBytes: state.sessionBytes,
        dedupMaps: state.dedupMaps,
        totalMessages: state.totalMessages,
        totalBytes: state.totalBytes,
        monotonicMessages: state.monotonicMessages,
        monotonicDedup: state.monotonicDedup,
        maxMsgAt: state.maxMsgAt,
        maxDedupAt: state.maxDedupAt,
      },
      dirty: false,
      cloned: new Set(),
      sessionsCopied: false,
      ackCopied: false,
    }
  }

  function touchSession(ctx: DraftCtx, index: number): InboxSession {
    if (!ctx.sessionsCopied) {
      ctx.next.doc.sessions = ctx.next.doc.sessions.slice()
      ctx.next.sessionMap = new Map(ctx.next.sessionMap)
      ctx.next.sessionBytes = new Map(ctx.next.sessionBytes)
      ctx.next.dedupMaps = new Map(ctx.next.dedupMaps)
      ctx.sessionsCopied = true
    }
    const existing = ctx.next.doc.sessions[index]
    if (ctx.cloned.has(existing)) return existing
    const copied: InboxSession = {
      ...existing,
      messages: existing.messages.slice(),
      dedup: existing.dedup.slice(),
    }
    const origBytes = ctx.next.sessionBytes.get(existing) ?? 0
    const origDedup = ctx.next.dedupMaps.get(existing) ?? new Map<string, number>()
    ctx.next.doc.sessions[index] = copied
    ctx.next.sessionMap.set(partitionKey(copied.sessionKey, copied.identityRevision), copied)
    ctx.next.sessionBytes.set(copied, origBytes)
    ctx.next.dedupMaps.set(copied, new Map(origDedup))
    ctx.cloned.add(copied)
    return copied
  }

  function enforceCapacity(ctx: DraftCtx): void {
    const sessions = ctx.next.doc.sessions
    for (let i = 0; i < sessions.length; i++) {
      let s = sessions[i]
      let sBytes = ctx.next.sessionBytes.get(s) ?? 0
      if (s.messages.length > config.maxMessagesPerSession || arrayBytes(s.messages.length, sBytes) > config.maxBytesPerSession) {
        s = touchSession(ctx, i)
        let head = 0
        while (
          s.messages.length - head > config.maxMessagesPerSession
          || arrayBytes(s.messages.length - head, sBytes) > config.maxBytesPerSession
        ) {
          if (head >= s.messages.length) break
          const m = s.messages[head++]
          const size = messageSize(m)
          sBytes -= size
          ctx.next.totalBytes -= size
          ctx.next.totalMessages -= 1
          s.droppedCount += 1
          s.gapThroughSeq = Math.max(s.gapThroughSeq, m.seq)
          s.revision += 1
        }
        if (head > 0) {
          s.messages = s.messages.slice(head)
          ctx.next.sessionBytes.set(s, sBytes)
          ctx.dirty = true
        }
      }
      if (s.dedup.length > config.maxDedupEntriesPerSession) {
        s = touchSession(ctx, i)
        const dropCount = s.dedup.length - config.maxDedupEntriesPerSession
        const dedupMap = ctx.next.dedupMaps.get(s)
        if (dedupMap) {
          for (let k = 0; k < dropCount; k++) dedupMap.delete(s.dedup[k].messageId)
        }
        s.dedup = s.dedup.slice(dropCount)
        ctx.dirty = true
      }
    }
    if (ctx.next.totalMessages > config.maxMessages || ctx.next.totalBytes > config.maxBytes) {
      const heads = new Int32Array(sessions.length)
      while (ctx.next.totalMessages > config.maxMessages || ctx.next.totalBytes > config.maxBytes) {
        let bestIdx = -1
        let bestAt = Infinity
        for (let i = 0; i < sessions.length; i++) {
          const msgs = sessions[i].messages
          const h = heads[i]
          if (h < msgs.length && msgs[h].receivedAt < bestAt) {
            bestAt = msgs[h].receivedAt
            bestIdx = i
          }
        }
        if (bestIdx < 0) break
        const s = touchSession(ctx, bestIdx)
        const m = s.messages[heads[bestIdx]++]
        const size = messageSize(m)
        const sBytes = (ctx.next.sessionBytes.get(s) ?? 0) - size
        ctx.next.sessionBytes.set(s, sBytes)
        ctx.next.totalBytes -= size
        ctx.next.totalMessages -= 1
        s.droppedCount += 1
        s.gapThroughSeq = Math.max(s.gapThroughSeq, m.seq)
        s.revision += 1
        ctx.dirty = true
      }
      for (let i = 0; i < sessions.length; i++) {
        if (heads[i] > 0) sessions[i].messages = sessions[i].messages.slice(heads[i])
      }
    }
  }

  function prune(ctx: DraftCtx, at: number): void {
    const sessions = ctx.next.doc.sessions
    for (let i = 0; i < sessions.length; i++) {
      let s = sessions[i]
      if (s.messages.length > 0) {
        let hasExpired = false
        if (ctx.next.monotonicMessages) {
          hasExpired = at - s.messages[0].receivedAt >= config.ttlMs
        } else {
          for (const m of s.messages) {
            if (at - m.receivedAt >= config.ttlMs) { hasExpired = true; break }
          }
        }
        if (hasExpired) {
          s = touchSession(ctx, i)
          let sBytes = ctx.next.sessionBytes.get(s) ?? 0
          const kept: InboxMessage[] = []
          for (const m of s.messages) {
            if (at - m.receivedAt >= config.ttlMs) {
              const size = messageSize(m)
              sBytes -= size
              ctx.next.totalBytes -= size
              ctx.next.totalMessages -= 1
              s.droppedCount += 1
              s.gapThroughSeq = Math.max(s.gapThroughSeq, m.seq)
              s.revision += 1
            } else {
              kept.push(m)
            }
          }
          s.messages = kept
          ctx.next.sessionBytes.set(s, sBytes)
          ctx.dirty = true
        }
      }
      if (s.dedup.length > 0) {
        let hasExpired = false
        if (ctx.next.monotonicDedup) {
          hasExpired = at - s.dedup[0].at >= config.ttlMs
        } else {
          for (const d of s.dedup) {
            if (at - d.at >= config.ttlMs) { hasExpired = true; break }
          }
        }
        if (hasExpired) {
          s = touchSession(ctx, i)
          const dedupMap = ctx.next.dedupMaps.get(s)
          const kept: InboxDedupEntry[] = []
          for (const d of s.dedup) {
            if (at - d.at >= config.ttlMs) dedupMap?.delete(d.messageId)
            else kept.push(d)
          }
          s.dedup = kept
          ctx.dirty = true
        }
      }
      if (s.batch && at - s.batch.createdAt >= config.batchTtlMs) {
        s = touchSession(ctx, i)
        s.batch = null
        ctx.dirty = true
      }
    }
    enforceCapacity(ctx)
    if (ctx.next.doc.acknowledged.length > config.maxAcknowledgedBatches) {
      ctx.next.doc.acknowledged = ctx.next.doc.acknowledged.slice(-config.maxAcknowledgedBatches)
      ctx.ackCopied = true
      ctx.dirty = true
    }
  }

  async function persist(doc: InboxDoc): Promise<void> {
    const payload = JSON.stringify(doc)
    const encoded = JSON.stringify({ sha256: digest(payload), payload })
    if (Buffer.byteLength(encoded) > config.maxStateBytes) {
      throw fail('INBOX_CAPACITY', 'Inbox snapshot capacity reached')
    }
    try {
      await snapshot.write(encoded)
    } catch {
      poisoned = fail('INBOX_WRITE_FAILED', 'Inbox commit failed; close and recover before further use')
      throw poisoned
    }
  }

  function transaction<T>(fn: (getDraft: () => DraftCtx, current: IndexedState, at: number) => T): Promise<T> {
    if (closed) return Promise.reject(fail('INBOX_CLOSED', 'Inbox is closed'))
    if (pendingOperations >= config.maxPendingOperations) return Promise.reject(fail('INBOX_CAPACITY', 'Inbox operation queue is full'))
    pendingOperations += 1
    const operation = tail.then(async () => {
      if (poisoned) throw poisoned
      const at = clock()
      let draft: DraftCtx | null = null
      if (needsPrune(state, at)) {
        draft = ensureDraft(draft)
        prune(draft, at)
      }
      const getDraft = (): DraftCtx => {
        draft = ensureDraft(draft)
        return draft
      }
      const result = fn(getDraft, draft ? draft.next : state, at)
      if (draft && draft.dirty) {
        await persist(draft.next.doc)
        state = draft.next
      }
      return clone(result)
    }).finally(() => { pendingOperations -= 1 })
    tail = operation.catch(() => {})
    return operation
  }

  const checkRef = (input: unknown): { sessionKey: string; identityRevision: string; raw: Record<string, unknown> } => {
    if (!plain(input) || typeof input.sessionKey !== 'string' || !isText(input.identityRevision)) {
      throw fail('INBOX_INVALID_REFERENCE', 'Session key and identity revision are required')
    }
    return { sessionKey: input.sessionKey, identityRevision: input.identityRevision, raw: input }
  }
  const sameRef = (a: AcknowledgedBatch | InboxBatchInternal, b: AcknowledgedBatch): boolean =>
    a.batchId === b.batchId && a.sessionKey === b.sessionKey && a.identityRevision === b.identityRevision && a.throughSeq === b.throughSeq
  const publicBatch = ({ createdAt: _createdAt, ...batch }: InboxBatchInternal): InboxBatch => batch

  return {
    append(message: unknown, { identityRevision }: { identityRevision?: unknown } = {}) {
      // Capture input now: callers cannot mutate a queued append after validation.
      let parsed: { input: InboxMessageInput; sessionKey: string }
      let revision: string
      try {
        const raw = JSON.stringify(message)
        const decoded: unknown = JSON.parse(raw)
        parsed = parseMessageInput(decoded)
        if (!isText(identityRevision)) throw fail('INBOX_INVALID_REFERENCE', 'Identity revision is required')
        revision = identityRevision
        if (Buffer.byteLength(raw) > config.maxMessageBytes || parsed.input.text.length > config.maxBatchChars) {
          throw fail('INBOX_MESSAGE_TOO_LARGE', 'Message exceeds inbox or batch limit')
        }
      } catch (error) { return Promise.reject(error) }
      const { input, sessionKey } = parsed
      return transaction((getDraft, current, at) => {
        const pKey = partitionKey(sessionKey, revision)
        const existing = current.sessionMap.get(pKey)
        if (existing) {
          const dupSeq = current.dedupMaps.get(existing)?.get(input.messageId)
          if (dupSeq !== undefined) return { accepted: false, duplicate: true, sessionKey, seq: dupSeq }
        }
        const ctx = getDraft()
        let s: InboxSession
        if (!existing) {
          if (ctx.next.doc.sessions.length >= config.maxSessions) {
            throw fail('INBOX_CAPACITY', 'Inbox session capacity reached')
          }
          if (!ctx.sessionsCopied) {
            ctx.next.doc.sessions = ctx.next.doc.sessions.slice()
            ctx.next.sessionMap = new Map(ctx.next.sessionMap)
            ctx.next.sessionBytes = new Map(ctx.next.sessionBytes)
            ctx.next.dedupMaps = new Map(ctx.next.dedupMaps)
            ctx.sessionsCopied = true
          }
          s = {
            sessionKey,
            identityRevision: revision,
            platform: input.platform,
            connectionId: input.connectionId,
            conversation: input.conversation,
            nextSeq: 1,
            cursor: 0,
            revision: 0,
            droppedCount: 0,
            gapThroughSeq: 0,
            messages: [],
            dedup: [],
            batch: null,
          }
          ctx.next.doc.sessions.push(s)
          ctx.next.sessionMap.set(pKey, s)
          ctx.next.sessionBytes.set(s, 0)
          ctx.next.dedupMaps.set(s, new Map())
          ctx.cloned.add(s)
        } else {
          s = touchSession(ctx, ctx.next.doc.sessions.indexOf(existing))
        }
        if (!Number.isSafeInteger(s.nextSeq + 1)) throw fail('INBOX_CAPACITY', 'Inbox sequence exhausted')
        const seq = s.nextSeq++
        const stored: InboxMessage = { ...input, seq, receivedAt: at }
        const size = jsonBytes(stored)
        msgByteCache.set(stored, size)
        s.messages.push(stored)
        s.dedup.push({ messageId: input.messageId, seq, at })
        ctx.next.dedupMaps.get(s)?.set(input.messageId, seq)
        ctx.next.sessionBytes.set(s, (ctx.next.sessionBytes.get(s) ?? 0) + size)
        ctx.next.totalBytes += size
        ctx.next.totalMessages += 1
        if (at < ctx.next.maxMsgAt) ctx.next.monotonicMessages = false
        else ctx.next.maxMsgAt = at
        if (at < ctx.next.maxDedupAt) ctx.next.monotonicDedup = false
        else ctx.next.maxDedupAt = at
        s.revision += 1
        ctx.dirty = true
        enforceCapacity(ctx)
        const lastMsg = s.messages.at(-1)
        return { accepted: true, duplicate: false, sessionKey, seq, retained: lastMsg?.seq === seq }
      })
    },
    listNotices() {
      return transaction((_getDraft, current) => current.doc.sessions.map((s): InboxNotice => {
        let mentionsSelf = false
        for (const m of s.messages) {
          if (m.mentionsSelf === true || m.replyToSelf === true) { mentionsSelf = true; break }
        }
        return {
          kind: 'social.inbox_changed',
          sessionKey: s.sessionKey,
          platform: s.platform,
          connectionId: s.connectionId,
          conversation: s.conversation,
          identityRevision: s.identityRevision,
          revision: s.revision,
          unreadCount: s.messages.length,
          mentionsSelf,
          ...(s.messages.length ? { firstUnreadAt: s.messages[0].receivedAt, lastMessageAt: s.messages[s.messages.length - 1].receivedAt } : {}),
          hasGap: s.gapThroughSeq > s.cursor,
          droppedCount: s.droppedCount,
        }
      }))
    },
    readBatch(input: unknown) {
      let ref: { sessionKey: string; identityRevision: string; raw: Record<string, unknown> }
      try { ref = checkRef(clone(input)) } catch (error) { return Promise.reject(error) }
      return transaction((getDraft, current, at) => {
        const maxMessages = ref.raw.maxMessages ?? config.maxBatchMessages
        const maxChars = ref.raw.maxChars ?? config.maxBatchChars
        if (!isPositiveSafeInt(maxMessages) || !isPositiveSafeInt(maxChars)) {
          throw fail('INBOX_INVALID_LIMIT', 'Batch limits must be positive integers')
        }
        const existing = current.sessionMap.get(partitionKey(ref.sessionKey, ref.identityRevision))
        if (!existing) return null
        // A retry must respect the same content/limits, not silently get a larger batch.
        if (existing.batch) {
          let batchChars = 0
          for (const m of existing.batch.messages) batchChars += m.text.length
          if (existing.batch.messages.length > maxMessages || batchChars > maxChars) {
            throw fail('INBOX_BATCH_LIMIT', 'Existing stable batch exceeds requested limits')
          }
          return publicBatch(existing.batch)
        }
        if (!existing.messages.length) return null
        const msgLimit = Math.min(maxMessages, config.maxBatchMessages)
        const charLimit = Math.min(maxChars, config.maxBatchChars)
        const messages: InboxMessage[] = []
        let chars = 0
        for (const m of existing.messages) {
          if (messages.length >= msgLimit || chars + m.text.length > charLimit) break
          messages.push(clone(m))
          chars += m.text.length
        }
        if (!messages.length) throw fail('INBOX_MESSAGE_TOO_LARGE', 'First unread message exceeds requested character limit')
        const batch: InboxBatchInternal = {
          batchId: randomUUID(),
          sessionKey: existing.sessionKey,
          identityRevision: existing.identityRevision,
          fromSeq: messages[0].seq,
          throughSeq: messages[messages.length - 1].seq,
          messages,
          hasMore: messages.length < existing.messages.length,
          hasGap: existing.gapThroughSeq > existing.cursor,
          createdAt: at,
        }
        let batchCount = 0
        let retainedBytes = jsonBytes(batch)
        for (const item of current.doc.sessions) {
          if (item.batch) {
            batchCount += 1
            retainedBytes += jsonBytes(item.batch)
          }
        }
        if (batchCount >= config.maxBatches || retainedBytes > config.maxRetainedBatchBytes) {
          throw fail('INBOX_CAPACITY', 'Retained batch capacity reached')
        }
        const ctx = getDraft()
        const s = touchSession(ctx, ctx.next.doc.sessions.indexOf(existing))
        s.batch = batch
        ctx.dirty = true
        return publicBatch(batch)
      })
    },
    acknowledgeBatch(input: unknown, authorize: () => void = () => {}) {
      let ackRef: AcknowledgedBatch
      try {
        const ref = checkRef(clone(input))
        if (!isText(ref.raw.batchId) || !isPositiveSafeInt(ref.raw.throughSeq)) {
          throw fail('INBOX_INVALID_REFERENCE', 'Invalid batch reference')
        }
        ackRef = {
          batchId: ref.raw.batchId,
          sessionKey: ref.sessionKey,
          identityRevision: ref.identityRevision,
          throughSeq: ref.raw.throughSeq,
        }
      } catch (error) { return Promise.reject(error) }
      return transaction((getDraft, current) => {
        authorize()
        if (current.doc.acknowledged.some(a => sameRef(a, ackRef))) {
          return { acknowledged: true as const, throughSeq: ackRef.throughSeq }
        }
        const existing = current.sessionMap.get(partitionKey(ackRef.sessionKey, ackRef.identityRevision))
        const batch = existing?.batch
        if (!existing || !batch || !sameRef(batch, ackRef)) {
          throw fail('INBOX_BATCH_MISMATCH', 'Unknown, expired, or mismatched batch')
        }
        const ctx = getDraft()
        const s = touchSession(ctx, ctx.next.doc.sessions.indexOf(existing))
        s.cursor = batch.throughSeq
        let sBytes = ctx.next.sessionBytes.get(s) ?? 0
        const kept: InboxMessage[] = []
        for (const m of s.messages) {
          if (m.seq > s.cursor) kept.push(m)
          else {
            const size = messageSize(m)
            sBytes -= size
            ctx.next.totalBytes -= size
            ctx.next.totalMessages -= 1
          }
        }
        s.messages = kept
        ctx.next.sessionBytes.set(s, sBytes)
        s.batch = null
        s.revision += 1
        if (!ctx.ackCopied) {
          ctx.next.doc.acknowledged = ctx.next.doc.acknowledged.slice()
          ctx.ackCopied = true
        }
        ctx.next.doc.acknowledged.push(ackRef)
        if (ctx.next.doc.acknowledged.length > config.maxAcknowledgedBatches) {
          ctx.next.doc.acknowledged = ctx.next.doc.acknowledged.slice(-config.maxAcknowledgedBatches)
        }
        ctx.dirty = true
        return { acknowledged: true as const, throughSeq: s.cursor }
      })
    },
    close() {
      if (!closePromise) {
        closed = true
        closePromise = tail.then(() => {
          snapshot.close()
          if (poisoned) throw poisoned
        })
      }
      return closePromise
    },
  }
}

export default createInboxStore
