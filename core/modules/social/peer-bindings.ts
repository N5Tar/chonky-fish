import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { conversation, digest, fail, isArray, isNonNegativeSafeInt, keys, plain, serial, text, type Conversation, type DirectConversation, type JsonStorage } from './core.ts'

const PREFIX = 'FISH-PAIR-'
const TTL = 10 * 60 * 1000
const WINDOW = 60 * 1000
const MAX_BINDINGS = 64
const MAX_PEERS = 1024
const MAX_GUESSES = 2048
const HASH_RE = /^[a-f0-9]{64}$/
const SESSION_RE = /^social-peer-[a-f0-9-]{36}$/
const CODE_RE = /^FISH-PAIR-[A-Za-z0-9_-]{32}$/
const PAIR_PREFIX_RE = /^FISH-PAIR/i
const INVALID = 'SOCIAL_PEER_BINDINGS_INVALID'
const STATE_KEYS = ['version', 'owners', 'codes', 'peers', 'guesses'] as const
const OWNER_KEYS = ['connectionId', 'identityRevision', 'sender', 'conversation', 'boundAt', 'claimId'] as const
const SENDER_KEYS = ['id', 'corpId', 'staffId', 'name'] as const
const CODE_KEYS = ['connectionId', 'identityRevision', 'hash', 'issuedAt', 'expiresAt'] as const
const PEER_KEYS = ['key', 'identityKey', 'connectionId', 'identityRevision', 'scope', 'sessionId', 'status'] as const
const GUESS_KEYS = ['key', 'windowStart', 'count'] as const
const DIRECT_SCOPE_KEYS = ['type'] as const
const BINDING_INPUT_KEYS = ['connectionId', 'identityRevision'] as const
const GUESS_LIMITS = [5, 30] as const

interface PeerBindingRef {
  connectionId: string
  identityRevision: string
}

export interface PeerSender {
  id: string
  corpId?: string
  staffId?: string
  name?: string
}

export interface PeerOwnerRecord extends PeerBindingRef {
  sender: PeerSender
  conversation: DirectConversation
  boundAt: number
  claimId?: string
}

interface PairingCodeRow extends PeerBindingRef {
  hash: string
  issuedAt: number
  expiresAt: number
}

type PeerScope = { type: 'direct' } | Exclude<Conversation, DirectConversation>

interface PeerSessionRow extends PeerBindingRef {
  key: string
  identityKey: string
  scope: PeerScope
  sessionId: string
  status: 'reserved' | 'ready'
}

interface GuessRow {
  key: string
  windowStart: number
  count: number
}

interface PeerBindingsState {
  version: 1
  owners: PeerOwnerRecord[]
  codes: PairingCodeRow[]
  peers: PeerSessionRow[]
  guesses: GuessRow[]
}

export interface PeerInspectResult {
  ownerCount: number
  peerCount: number
  pendingCodeCount: number
}

export interface PeerConsumeResult {
  handled: boolean
  bound: boolean
}

export interface PeerBindings {
  issueCode(input: unknown): Promise<{ code: string; expiresAt: number }>
  consumeCode(message: unknown, identityRevision: unknown): Promise<PeerConsumeResult>
  owner(connectionId: unknown, identityRevision: unknown): PeerOwnerRecord | null
  isOwner(message: unknown, identityRevision: unknown): boolean
  inspect(): PeerInspectResult
  hasPeerSession(sessionId: unknown): boolean
  ensurePeerSession(
    message: unknown,
    identityRevision: unknown,
    create: (input: { sessionId: string }) => Promise<{ sessionId?: unknown } | undefined> | { sessionId?: unknown } | undefined,
  ): Promise<string>
  close(): Promise<void>
}

function binding(value: unknown): PeerBindingRef {
  if (!plain(value) || !text(value.connectionId, 80) || !text(value.identityRevision)) fail(INVALID)
  return { connectionId: value.connectionId, identityRevision: value.identityRevision }
}

function bindingKey(value: PeerBindingRef): string {
  return digest(JSON.stringify([value.connectionId, value.identityRevision]))
}

function ownerMapKey(connectionId: string, identityRevision: string): string {
  return `${connectionId.length}:${connectionId}:${identityRevision}`
}

function identityKey(value: PeerBindingRef, sender: PeerSender): string {
  return digest(JSON.stringify([value.connectionId, value.identityRevision, sender.id, sender.corpId ?? '']))
}

function peerKey(value: { identityKey: string; scope: PeerScope }): string {
  return digest(JSON.stringify([value.identityKey, value.scope]))
}

function messageIdentity(message: unknown, identityRevision: unknown): PeerBindingRef & {
  sender: PeerSender
  conversation: Conversation
  identityKey: string
} {
  if (!plain(message)) fail(INVALID)
  const ownerRef = binding({ connectionId: message.connectionId, identityRevision })
  if (!plain(message.sender) || !text(message.sender.id)) fail(INVALID)
  const corp = message.sender.corpId ?? message.senderCorpId
  if (corp !== undefined && !text(corp)) fail(INVALID)
  if (message.sender.corpId !== undefined && message.senderCorpId !== undefined && message.sender.corpId !== message.senderCorpId) {
    fail(INVALID)
  }
  const sender: PeerSender = { id: message.sender.id, ...(typeof corp === 'string' ? { corpId: corp } : {}) }
  const staffId = message.sender.staffId ?? message.senderStaffId
  if (text(staffId)) sender.staffId = staffId
  if (text(message.sender.name)) sender.name = message.sender.name
  return { ...ownerRef, sender, conversation: conversation(message.conversation), identityKey: identityKey(ownerRef, sender) }
}

function validate(raw: unknown): PeerBindingsState {
  try {
    keys(raw, STATE_KEYS)
    if (
      raw.version !== 1
      || !isArray(raw.owners) || raw.owners.length > MAX_BINDINGS
      || !isArray(raw.codes) || raw.codes.length > MAX_BINDINGS
      || !isArray(raw.peers) || raw.peers.length > MAX_PEERS
      || !isArray(raw.guesses) || raw.guesses.length > MAX_GUESSES
    ) {
      fail(INVALID)
    }
    const ownerIds = new Set<string>()
    const codeIds = new Set<string>()
    const peerIds = new Set<string>()
    const sessions = new Set<string>()
    const guessIds = new Set<string>()
    const owners: PeerOwnerRecord[] = []
    for (const row of raw.owners) {
      keys(row, OWNER_KEYS)
      const ref = binding(row)
      const sender = row.sender
      keys(sender, SENDER_KEYS)
      if (row.claimId !== undefined && !text(row.claimId)) fail(INVALID)
      if (
        !text(sender.id)
        || (sender.corpId !== undefined && !text(sender.corpId))
        || (sender.staffId !== undefined && !text(sender.staffId))
        || (sender.name !== undefined && !text(sender.name))
      ) {
        fail(INVALID)
      }
      const conv = conversation(row.conversation)
      if (conv.type !== 'direct' || !isNonNegativeSafeInt(row.boundAt)) fail(INVALID)
      const key = bindingKey(ref)
      if (ownerIds.has(key)) fail(INVALID)
      ownerIds.add(key)
      owners.push({
        ...ref,
        sender: {
          id: sender.id,
          ...(typeof sender.corpId === 'string' ? { corpId: sender.corpId } : {}),
          ...(typeof sender.staffId === 'string' ? { staffId: sender.staffId } : {}),
          ...(typeof sender.name === 'string' ? { name: sender.name } : {}),
        },
        conversation: conv,
        boundAt: row.boundAt,
        ...(typeof row.claimId === 'string' ? { claimId: row.claimId } : {}),
      })
    }
    const codes: PairingCodeRow[] = []
    for (const row of raw.codes) {
      keys(row, CODE_KEYS)
      const ref = binding(row)
      if (
        typeof row.hash !== 'string' || !HASH_RE.test(row.hash)
        || !isNonNegativeSafeInt(row.issuedAt)
        || !isNonNegativeSafeInt(row.expiresAt)
        || row.expiresAt - row.issuedAt !== TTL
      ) {
        fail(INVALID)
      }
      const key = bindingKey(ref)
      if (codeIds.has(key)) fail(INVALID)
      codeIds.add(key)
      codes.push({ ...ref, hash: row.hash, issuedAt: row.issuedAt, expiresAt: row.expiresAt })
    }
    const peers: PeerSessionRow[] = []
    for (const row of raw.peers) {
      keys(row, PEER_KEYS)
      const ref = binding(row)
      if (
        typeof row.key !== 'string' || !HASH_RE.test(row.key)
        || typeof row.identityKey !== 'string' || !HASH_RE.test(row.identityKey)
        || typeof row.sessionId !== 'string' || !SESSION_RE.test(row.sessionId)
        || (row.status !== 'reserved' && row.status !== 'ready')
      ) {
        fail(INVALID)
      }
      let scope: PeerScope
      if (plain(row.scope) && row.scope.type === 'direct') {
        keys(row.scope, DIRECT_SCOPE_KEYS)
        scope = { type: 'direct' }
      } else {
        const conv = conversation(row.scope)
        if (conv.type === 'direct') fail(INVALID)
        scope = conv
      }
      if (row.key !== peerKey({ identityKey: row.identityKey, scope }) || peerIds.has(row.key) || sessions.has(row.sessionId)) {
        fail(INVALID)
      }
      peerIds.add(row.key)
      sessions.add(row.sessionId)
      peers.push({ ...ref, key: row.key, identityKey: row.identityKey, scope, sessionId: row.sessionId, status: row.status })
    }
    const guesses: GuessRow[] = []
    for (const row of raw.guesses) {
      keys(row, GUESS_KEYS)
      if (
        typeof row.key !== 'string' || !HASH_RE.test(row.key)
        || !isNonNegativeSafeInt(row.windowStart)
        || typeof row.count !== 'number' || !Number.isSafeInteger(row.count) || row.count < 1 || row.count > 30
        || guessIds.has(row.key)
      ) {
        fail(INVALID)
      }
      guessIds.add(row.key)
      guesses.push({ key: row.key, windowStart: row.windowStart, count: row.count })
    }
    return { version: 1, owners, codes, peers, guesses }
  } catch { fail(INVALID) }
}

/** Local Host store only. Never send inspect(), ownership data or codes to a model.
 * create({sessionId}) must resume that reserved ID before trying to create it.
 * A failed callback keeps the reservation: crash recovery retries the SAME ID.
 * All callers for one file must share this instance (single Host ownership). */
export async function createPeerBindings({
  file,
  now = Date.now,
  storage,
}: {
  file: string
  now?: () => number
  storage: JsonStorage
}): Promise<PeerBindings> {
  if (!text(file, 4096)) fail(INVALID)
  let state: PeerBindingsState
  try { state = validate(await storage.readJson(file, { version: 1, owners: [], codes: [], peers: [], guesses: [] })) }
  catch { fail(INVALID) }
  const run = serial(128)
  const committedOwnerMap = new Map<string, PeerOwnerRecord>()
  const committedPeerSessions = new Set<string>()
  const syncCommitted = (): void => {
    committedOwnerMap.clear()
    for (const row of state.owners) committedOwnerMap.set(ownerMapKey(row.connectionId, row.identityRevision), structuredClone(row))
    committedPeerSessions.clear()
    for (const row of state.peers) committedPeerSessions.add(row.sessionId)
  }
  syncCommitted()
  let closed = false
  let poisoned = false
  let closePromise: Promise<void> | undefined

  function active(): void {
    if (closed) fail('SOCIAL_PEER_BINDINGS_CLOSED')
    if (poisoned) fail('SOCIAL_PEER_STORAGE_UNCERTAIN')
  }
  function at(): number {
    const value = now()
    if (!isNonNegativeSafeInt(value) || !isNonNegativeSafeInt(value + TTL)) fail(INVALID)
    return value
  }
  async function persist(): Promise<void> {
    try {
      await storage.writeJson(file, state)
      syncCommitted()
    } catch {
      poisoned = true
      fail('SOCIAL_PEER_STORAGE_UNCERTAIN')
    }
  }
  function owner(connectionId: unknown, identityRevision: unknown): PeerOwnerRecord | null {
    if (closed || poisoned) return null
    try {
      const ref = binding({ connectionId, identityRevision })
      const found = committedOwnerMap.get(ownerMapKey(ref.connectionId, ref.identityRevision))
      return found ? structuredClone(found) : null
    } catch { return null }
  }
  function isOwner(message: unknown, identityRevision: unknown): boolean {
    if (closed || poisoned || !plain(message) || message.platform !== 'dingtalk') return false
    try {
      if (typeof message.connectionId !== 'string' || typeof identityRevision !== 'string') return false
      if (!plain(message.sender) || !text(message.sender.id)) return false
      const rawCorp = message.sender.corpId
      const rawSenderCorp = message.senderCorpId
      const corp = rawCorp ?? rawSenderCorp
      if (corp !== undefined && !text(corp)) return false
      if (rawCorp !== undefined && rawSenderCorp !== undefined && rawCorp !== rawSenderCorp) {
        return false
      }
      conversation(message.conversation)
      if (!text(message.connectionId, 80) || !text(identityRevision)) return false
      const found = committedOwnerMap.get(ownerMapKey(message.connectionId, identityRevision))
      return !!found
        && found.sender.id === message.sender.id
        && (found.sender.corpId ?? '') === (typeof corp === 'string' ? corp : '')
    } catch { return false }
  }
  function expire(time: number): void {
    if (state.codes.some(row => row.expiresAt <= time)) {
      state.codes = state.codes.filter(row => row.expiresAt > time)
    }
    if (state.guesses.some(row => time - row.windowStart >= WINDOW)) {
      state.guesses = state.guesses.filter(row => time - row.windowStart < WINDOW)
    }
  }
  return {
    issueCode(input: unknown) {
      const captured = structuredClone(input)
      return run(async () => {
        active()
        keys(captured, BINDING_INPUT_KEYS)
        const selected = binding(captured)
        const key = bindingKey(selected)
        const time = at()
        expire(time)
        const existingIndex = state.codes.findIndex(row => bindingKey(row) === key)
        if (state.codes.length >= MAX_BINDINGS && existingIndex < 0) fail('SOCIAL_PEER_CAPACITY')
        const code = PREFIX + randomBytes(24).toString('base64url')
        const expiresAt = time + TTL
        const nextRow: PairingCodeRow = { ...selected, hash: digest(code), issuedAt: time, expiresAt }
        if (existingIndex >= 0) state.codes.splice(existingIndex, 1)
        state.codes.push(nextRow)
        await persist() // No plaintext code is ever stored.
        return { code, expiresAt }
      })
    },
    consumeCode(message: unknown, identityRevision: unknown) {
      const captured = structuredClone(message)
      return run(async () => {
        active()
        const candidate = plain(captured) && typeof captured.text === 'string' ? captured.text.trim() : ''
        if (!PAIR_PREFIX_RE.test(candidate)) return { handled: false, bound: false }
        // Reserved-prefix input is consumed even malformed, expired or in a group.
        if (!plain(captured) || captured.platform !== 'dingtalk' || !plain(captured.conversation) || captured.conversation.type !== 'direct') {
          return { handled: true, bound: false }
        }
        let peer: ReturnType<typeof messageIdentity>
        try { peer = messageIdentity(captured, identityRevision) } catch { return { handled: true, bound: false } }
        const time = at()
        expire(time)
        const ownerKey = bindingKey(peer)
        const rateKeys = [digest(JSON.stringify(['sender', peer.identityKey])), digest(JSON.stringify(['binding', ownerKey]))]
        const rows = rateKeys.map(key => state.guesses.find(row => row.key === key))
        let missing = 0
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]
          if (row && row.count >= GUESS_LIMITS[i]) return { handled: true, bound: false }
          if (!row) missing++
        }
        if (state.guesses.length + missing > MAX_GUESSES) return { handled: true, bound: false }
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]
          if (row) row.count++
          else state.guesses.push({ key: rateKeys[i], windowStart: time, count: 1 })
        }
        const code = state.codes.find(row => bindingKey(row) === ownerKey)
        const valid = CODE_RE.test(candidate)
          && !!code
          && time >= code.issuedAt
          && time < code.expiresAt
          && timingSafeEqual(Buffer.from(code.hash, 'hex'), Buffer.from(digest(candidate), 'hex'))
        if (!valid) { await persist(); return { handled: true, bound: false } }
        const existingOwnerIndex = state.owners.findIndex(row => bindingKey(row) === ownerKey)
        if (state.owners.length >= MAX_BINDINGS && existingOwnerIndex < 0) {
          await persist()
          return { handled: true, bound: false }
        }
        const { identityKey: _identityKey, conversation: conv, ...record } = peer
        if (conv.type !== 'direct') { await persist(); return { handled: true, bound: false } }
        if (existingOwnerIndex >= 0) state.owners.splice(existingOwnerIndex, 1)
        state.owners.push({ ...record, conversation: conv, boundAt: time, claimId: randomUUID() })
        state.codes = state.codes.filter(row => bindingKey(row) !== ownerKey)
        await persist() // Atomic owner replacement AND single-use code consumption.
        return { handled: true, bound: true }
      })
    },
    owner,
    isOwner,
    inspect() {
      if (closed || poisoned) return { ownerCount: 0, peerCount: 0, pendingCodeCount: 0 }
      const time = now()
      let pendingCodeCount = 0
      for (const row of state.codes) if (row.expiresAt > time) pendingCodeCount++
      return { ownerCount: state.owners.length, peerCount: state.peers.length, pendingCodeCount }
    },
    hasPeerSession(sessionId: unknown) {
      return !closed && !poisoned && typeof sessionId === 'string' && committedPeerSessions.has(sessionId)
    },
    ensurePeerSession(message, identityRevision, create) {
      const captured = structuredClone(message)
      return run(async () => {
        active()
        const peer = messageIdentity(captured, identityRevision)
        if (peer.conversation.type === 'direct' && isOwner(captured, identityRevision)) fail('SOCIAL_PEER_IS_OWNER')
        const scope: PeerScope = peer.conversation.type === 'direct' ? { type: 'direct' } : peer.conversation
        const key = peerKey({ identityKey: peer.identityKey, scope })
        let row = state.peers.find(value => value.key === key)
        if (row?.status === 'ready') return row.sessionId
        if (typeof create !== 'function') fail('SOCIAL_PEER_CREATE_REQUIRED')
        if (!row) {
          if (state.peers.length >= MAX_PEERS) fail('SOCIAL_PEER_CAPACITY')
          row = {
            key,
            identityKey: peer.identityKey,
            connectionId: peer.connectionId,
            identityRevision: peer.identityRevision,
            scope,
            sessionId: 'social-peer-' + randomUUID(),
            status: 'reserved',
          }
          state.peers.push(row)
          await persist()
        }
        active()
        let result: { sessionId?: unknown } | undefined
        try { result = await create({ sessionId: row.sessionId }) } catch { fail('SOCIAL_PEER_CREATE_FAILED') }
        active()
        if (result !== undefined && (!plain(result) || result.sessionId !== row.sessionId)) fail('SOCIAL_PEER_SESSION_MISMATCH')
        row.status = 'ready'
        await persist()
        return row.sessionId
      })
    },
    close() {
      if (!closePromise) { closed = true; closePromise = run(async () => {}, true) }
      return closePromise
    },
  }
}
