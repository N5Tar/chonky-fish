import { conversation, digest, fail, getErrorCode, isArray, isNonNegativeSafeInt, jsonBytes, keys, plain, publicError, serial, text, type Conversation, type JsonStorage } from './core.ts'
import { extractAssistantText, isConversationalUserMessage, type SocialScope } from './policy.ts'

const FORMAT = 'channel-reply-v1'
const MAX_ROUTES = 1024
const MAX_TURNS = 2048
const MAX_EVENTS = 4096
const MAX_INPUTS = 128
const MAX_OUTPUTS = 256
const MAX_STATE_BYTES = 7 * 1024 * 1024
const STATES = new Set(['waiting', 'pending', 'sending', 'sent', 'failed', 'unknown', 'canceled'])
const FINAL_STATES = new Set(['pending', 'sending', 'sent', 'unknown', 'failed'])
const ADMISSION_CODES = new Set(['SOCIAL_NOT_CONNECTED', 'SOCIAL_RATE_LIMITED'])
const EVENT_TYPES = new Set(['turn/start', 'user/message', 'assistant/message', 'turn/end'])
const ERROR_CODE_RE = /^SOCIAL_[A-Z_]+$/
const STATE_KEYS = ['version', 'format', 'routes', 'turns'] as const
const ROUTE_KEYS = ['sessionId', 'inboundMessageId', 'connectionId', 'conversation', 'identityRevision', 'sessionKey', 'turn'] as const
const TURN_KEYS = ['sessionId', 'turn', 'status', 'ended', 'inputs', 'outputs', 'routeKeys', 'last', 'assistantMessageId', 'output', 'operationId', 'errorCode'] as const
const HASH_ENTRY_KEYS = ['id', 'hash'] as const
const LAST_KEYS = ['id', 'valid', 'text'] as const

type ChannelTurnStatus = 'waiting' | 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | 'canceled'

interface HashEntry {
  id: string
  hash: string
}

interface LastOutput {
  id: string
  valid: boolean
  text: string
}

interface ChannelRouteRow {
  sessionId: string
  inboundMessageId: string
  connectionId: string
  conversation: Conversation
  identityRevision: string
  sessionKey: string
  turn?: number
}

interface ChannelTurnRow {
  sessionId: string
  turn: number
  status: ChannelTurnStatus
  ended: boolean
  inputs: HashEntry[]
  outputs: HashEntry[]
  routeKeys: string[]
  last?: LastOutput
  assistantMessageId?: string
  output?: string
  operationId?: string
  errorCode?: string
}

interface ChannelReplyState {
  version: 1
  format: typeof FORMAT
  routes: ChannelRouteRow[]
  turns: ChannelTurnRow[]
}

export interface ChannelReplyService {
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

export interface ChannelReplyInspectRow {
  sessionId?: string
  inboundMessageId?: string
  turn?: number
  assistantMessageId?: string
  status: ChannelTurnStatus
  errorCode?: string
}

export interface ChannelReply {
  register(input: unknown): Promise<void>
  onEvent(session: unknown, event: unknown): void
  process(): Promise<{ pending: boolean }>
  inspect(): ChannelReplyInspectRow[]
  close(): Promise<void>
}

const routeKeyOf = (sessionId: string, inboundMessageId: string): string => JSON.stringify([sessionId, inboundMessageId])
const inputIndexKey = (sessionId: string, id: string, hash: string): string => `${sessionId.length}:${sessionId}:${id.length}:${id}:${hash}`
const targetKey = (row: ChannelRouteRow): string => JSON.stringify([row.connectionId, row.conversation, row.identityRevision, row.sessionKey])
const fingerprint = (value: unknown): string => digest(JSON.stringify(value))
const isAdmission = (code: string | undefined): boolean => code !== undefined && ADMISSION_CODES.has(code)
const isTurnStatus = (value: unknown): value is ChannelTurnStatus => typeof value === 'string' && STATES.has(value)

function getTurn(bySession: Map<string, Map<number, ChannelTurnRow>>, sessionId: string, turn: number): ChannelTurnRow | undefined {
  return bySession.get(sessionId)?.get(turn)
}

function setTurn(bySession: Map<string, Map<number, ChannelTurnRow>>, row: ChannelTurnRow): void {
  let bucket = bySession.get(row.sessionId)
  if (!bucket) { bucket = new Map(); bySession.set(row.sessionId, bucket) }
  bucket.set(row.turn, row)
}

function parseRoute(input: unknown): Omit<ChannelRouteRow, 'turn'> {
  if (
    !plain(input)
    || !text(input.sessionId)
    || !text(input.inboundMessageId)
    || !text(input.connectionId)
    || !text(input.identityRevision)
    || !text(input.sessionKey, 2048)
  ) {
    fail('SOCIAL_CHANNEL_REPLY_INVALID')
  }
  return {
    sessionId: input.sessionId,
    inboundMessageId: input.inboundMessageId,
    connectionId: input.connectionId,
    conversation: conversation(input.conversation),
    identityRevision: input.identityRevision,
    sessionKey: input.sessionKey,
  }
}

function operationIdFor(row: ChannelTurnRow, target: ChannelRouteRow): string {
  return digest(JSON.stringify([FORMAT, row.sessionId, row.turn, row.assistantMessageId, targetKey(target)]))
}

function parseHashList(raw: unknown, max: number): { entries: HashEntry[]; map: Map<string, string> } {
  if (!isArray(raw) || raw.length > max) fail('SOCIAL_CHANNEL_REPLY_INVALID')
  const map = new Map<string, string>()
  const entries: HashEntry[] = []
  for (const item of raw) {
    keys(item, HASH_ENTRY_KEYS)
    if (!text(item.id) || !text(item.hash, 64) || map.has(item.id)) fail('SOCIAL_CHANNEL_REPLY_INVALID')
    map.set(item.id, item.hash)
    entries.push({ id: item.id, hash: item.hash })
  }
  return { entries, map }
}

interface ChannelIndexes {
  state: ChannelReplyState
  routeByKey: Map<string, ChannelRouteRow>
  turnBySession: Map<string, Map<number, ChannelTurnRow>>
  unassignedBySession: Map<string, number>
  inputTurns: Map<string, Set<ChannelTurnRow>>
  inputMaps: WeakMap<ChannelTurnRow, Map<string, string>>
  outputMaps: WeakMap<ChannelTurnRow, Map<string, string>>
}

function mapFor(maps: WeakMap<ChannelTurnRow, Map<string, string>>, row: ChannelTurnRow): Map<string, string> {
  let map = maps.get(row)
  if (!map) { map = new Map(); maps.set(row, map) }
  return map
}

function addInputTurnIndex(index: Map<string, Set<ChannelTurnRow>>, sessionId: string, id: string, hash: string, row: ChannelTurnRow): void {
  const key = inputIndexKey(sessionId, id, hash)
  let bucket = index.get(key)
  if (!bucket) { bucket = new Set(); index.set(key, bucket) }
  bucket.add(row)
}

function validate(raw: unknown): ChannelIndexes {
  try {
    keys(raw, STATE_KEYS)
    if (
      raw.version !== 1
      || raw.format !== FORMAT
      || !isArray(raw.routes) || raw.routes.length > MAX_ROUTES
      || !isArray(raw.turns) || raw.turns.length > MAX_TURNS
    ) {
      fail('SOCIAL_CHANNEL_REPLY_INVALID')
    }
    const routeByKey = new Map<string, ChannelRouteRow>()
    const turnBySession = new Map<string, Map<number, ChannelTurnRow>>()
    const unassignedBySession = new Map<string, number>()
    const inputTurns = new Map<string, Set<ChannelTurnRow>>()
    const inputMaps = new WeakMap<ChannelTurnRow, Map<string, string>>()
    const outputMaps = new WeakMap<ChannelTurnRow, Map<string, string>>()
    const routes: ChannelRouteRow[] = []
    for (const value of raw.routes) {
      keys(value, ROUTE_KEYS)
      const checked = parseRoute(value)
      const key = routeKeyOf(checked.sessionId, checked.inboundMessageId)
      if (routeByKey.has(key) || (value.turn !== undefined && !isNonNegativeSafeInt(value.turn))) {
        fail('SOCIAL_CHANNEL_REPLY_INVALID')
      }
      const row: ChannelRouteRow = { ...checked, ...(typeof value.turn === 'number' ? { turn: value.turn } : {}) }
      routeByKey.set(key, row)
      routes.push(row)
      if (row.turn === undefined) {
        unassignedBySession.set(row.sessionId, (unassignedBySession.get(row.sessionId) ?? 0) + 1)
      }
    }
    const turns: ChannelTurnRow[] = []
    for (const rawRow of raw.turns) {
      keys(rawRow, TURN_KEYS)
      if (
        !text(rawRow.sessionId)
        || !isNonNegativeSafeInt(rawRow.turn)
        || !isTurnStatus(rawRow.status)
        || typeof rawRow.ended !== 'boolean'
        || !isArray(rawRow.routeKeys) || rawRow.routeKeys.length > MAX_INPUTS
      ) {
        fail('SOCIAL_CHANNEL_REPLY_INVALID')
      }
      if (getTurn(turnBySession, rawRow.sessionId, rawRow.turn)) fail('SOCIAL_CHANNEL_REPLY_INVALID')
      const { entries: inputs, map: inputMap } = parseHashList(rawRow.inputs, MAX_INPUTS)
      const { entries: outputs, map: outputMap } = parseHashList(rawRow.outputs, MAX_OUTPUTS)
      const routeKeys: string[] = []
      const seenRouteKeys = new Set<string>()
      const targets: ChannelRouteRow[] = []
      for (const rk of rawRow.routeKeys) {
        if (typeof rk !== 'string' || seenRouteKeys.has(rk)) fail('SOCIAL_CHANNEL_REPLY_INVALID')
        const target = routeByKey.get(rk)
        if (!target || target.sessionId !== rawRow.sessionId || target.turn !== rawRow.turn) {
          fail('SOCIAL_CHANNEL_REPLY_INVALID')
        }
        seenRouteKeys.add(rk)
        routeKeys.push(rk)
        targets.push(target)
      }
      if (rawRow.errorCode !== undefined && (typeof rawRow.errorCode !== 'string' || !ERROR_CODE_RE.test(rawRow.errorCode))) {
        fail('SOCIAL_CHANNEL_REPLY_INVALID')
      }
      let last: LastOutput | undefined
      if (rawRow.last !== undefined) {
        keys(rawRow.last, LAST_KEYS)
        if (!text(rawRow.last.id) || typeof rawRow.last.valid !== 'boolean' || typeof rawRow.last.text !== 'string' || rawRow.last.text.length > 8000) {
          fail('SOCIAL_CHANNEL_REPLY_INVALID')
        }
        last = { id: rawRow.last.id, valid: rawRow.last.valid, text: rawRow.last.text }
      }
      const row: ChannelTurnRow = {
        sessionId: rawRow.sessionId,
        turn: rawRow.turn,
        status: rawRow.status,
        ended: rawRow.ended,
        inputs,
        outputs,
        routeKeys,
        ...(last !== undefined ? { last } : {}),
        ...(typeof rawRow.assistantMessageId === 'string' ? { assistantMessageId: rawRow.assistantMessageId } : {}),
        ...(typeof rawRow.output === 'string' ? { output: rawRow.output } : {}),
        ...(typeof rawRow.operationId === 'string' ? { operationId: rawRow.operationId } : {}),
        ...(typeof rawRow.errorCode === 'string' ? { errorCode: rawRow.errorCode } : {}),
      }
      if (FINAL_STATES.has(row.status)) {
        if (!row.ended || !targets.length || row.inputs.length !== targets.length) fail('SOCIAL_CHANNEL_REPLY_INVALID')
        const baseTargetKey = targetKey(targets[0])
        for (const target of targets) {
          if (!inputMap.has(target.inboundMessageId) || targetKey(target) !== baseTargetKey) {
            fail('SOCIAL_CHANNEL_REPLY_INVALID')
          }
        }
        if (!text(row.assistantMessageId) || !text(row.output, 8000) || row.operationId !== operationIdFor(row, targets[0])) {
          fail('SOCIAL_CHANNEL_REPLY_INVALID')
        }
      }
      setTurn(turnBySession, row)
      inputMaps.set(row, inputMap)
      outputMaps.set(row, outputMap)
      for (const item of inputs) addInputTurnIndex(inputTurns, row.sessionId, item.id, item.hash, row)
      turns.push(row)
    }
    for (const value of routeByKey.values()) {
      if (value.turn !== undefined) {
        const ownerTurn = getTurn(turnBySession, value.sessionId, value.turn)
        if (!ownerTurn || !ownerTurn.routeKeys.includes(routeKeyOf(value.sessionId, value.inboundMessageId))) {
          fail('SOCIAL_CHANNEL_REPLY_INVALID')
        }
      }
    }
    return {
      state: { version: 1, format: FORMAT, routes, turns },
      routeByKey,
      turnBySession,
      unassignedBySession,
      inputTurns,
      inputMaps,
      outputMaps,
    }
  } catch { fail('SOCIAL_CHANNEL_REPLY_INVALID') }
}

/** Host-only per-turn routing. Consumes live committed events, never scans history.
 * Caller MUST await register before submitting its user message to the session. */
export async function createChannelReply({
  file,
  service,
  storage,
}: {
  file: string
  service: ChannelReplyService
  storage: JsonStorage
}): Promise<ChannelReply> {
  if (!text(file, 4096)) fail('SOCIAL_CHANNEL_REPLY_INVALID')
  const indexed = validate(await storage.readJson(file, { version: 1, format: FORMAT, routes: [], turns: [] }))
  const { state, routeByKey, turnBySession, unassignedBySession, inputTurns, inputMaps, outputMaps } = indexed
  const queue = serial(64)
  const events: { sessionId: string; event: Record<string, unknown> }[] = []
  const current = new Map<string, ChannelTurnRow>()
  let closed = false
  let poisoned = ''
  let scheduled = false
  let closePromise: Promise<void> | undefined

  function check(): void {
    if (poisoned) fail(poisoned)
    if (closed) fail('SOCIAL_BRIDGE_CLOSED')
  }
  async function persist(): Promise<void> {
    if (jsonBytes(state) > MAX_STATE_BYTES) { poisoned = 'SOCIAL_REPLY_CAPACITY'; fail(poisoned) }
    try { await storage.writeJson(file, state) } catch { poisoned = 'SOCIAL_REPLY_STORAGE_UNCERTAIN'; fail(poisoned) }
  }
  function cancel(row: ChannelTurnRow, code: string): void {
    row.status = 'canceled'
    row.errorCode = code
    delete row.last
    delete row.output
  }

  let recovered = false
  for (const row of state.turns) {
    if (row.status === 'sending') { row.status = 'unknown'; row.errorCode = 'SOCIAL_SEND_UNKNOWN'; recovered = true }
    // Missed live events cannot be reconstructed safely after a restart.
    if (!row.ended) { row.ended = true; cancel(row, 'SOCIAL_REPLY_RESTART_INCOMPLETE'); recovered = true }
  }
  if (recovered) await persist()

  function targetFor(row: ChannelTurnRow): ChannelRouteRow | undefined {
    return routeByKey.get(row.routeKeys[0])
  }

  async function dispatch(row: ChannelTurnRow): Promise<void> {
    if (closed || poisoned || row.status !== 'pending') return
    const target = targetFor(row)
    if (!target || typeof row.output !== 'string' || typeof row.operationId !== 'string') return
    let scope: SocialScope | undefined
    try {
      scope = service.issueScope({ sessionId: row.sessionId, connectionId: target.connectionId, conversation: target.conversation })
      if (scope.identityRevision !== target.identityRevision || scope.sessionKey !== target.sessionKey) fail('SOCIAL_SCOPE_STALE')
      service.scopedIdentity(scope)
    } catch (error) {
      if (scope) service.revokeScope(scope)
      row.errorCode = publicError(error)
      if (!isAdmission(getErrorCode(error))) row.status = 'failed'
      await persist()
      return
    }
    try {
      if (closed || poisoned) return
      row.status = 'sending'
      delete row.errorCode
      await persist() // Durable final output and operation identity precede the only external write.
      if (closed || poisoned) { row.status = 'pending'; await persist(); return }
      let result: { readonly status?: string; readonly errorCode?: string } | null | undefined
      try {
        result = await service.send(scope, {
          operationId: row.operationId,
          connectionId: target.connectionId,
          conversation: target.conversation,
          text: row.output,
        })
      } catch (error) {
        // Only service pre-admission throws are safe to retry. Driver returned failures are terminal.
        const code = getErrorCode(error)
        if (isAdmission(code)) { row.status = 'pending'; row.errorCode = code; await persist(); return }
        result = { status: 'unknown' }
      }
      row.status = result?.status === 'accepted' ? 'sent' : result?.status === 'failed' ? 'failed' : 'unknown'
      if (row.status !== 'sent') {
        row.errorCode = row.status === 'unknown' ? 'SOCIAL_SEND_UNKNOWN' : publicError({ code: result?.errorCode })
      }
      await persist()
    } finally { service.revokeScope(scope) }
  }

  async function consume({ sessionId, event }: { sessionId: string; event: Record<string, unknown> }): Promise<void> {
    const data = plain(event.data) ? event.data : undefined
    if (event.type === 'turn/start') {
      const turn = data?.turn
      if (!isNonNegativeSafeInt(turn)) { poisoned = 'SOCIAL_REPLY_TURN_INVALID'; return }
      if (getTurn(turnBySession, sessionId, turn)) return // Replayed starts never reset a turn or resurrect a completed route.
      // Local chat must not consume the channel ledger capacity.
      if ((unassignedBySession.get(sessionId) ?? 0) === 0) return
      if (state.turns.length >= MAX_TURNS) { poisoned = 'SOCIAL_REPLY_CAPACITY'; return }
      const previous = current.get(sessionId)
      if (previous && !previous.ended) { previous.ended = true; cancel(previous, 'SOCIAL_REPLY_TURN_INTERRUPTED') }
      const row: ChannelTurnRow = { sessionId, turn, status: 'waiting', ended: false, inputs: [], outputs: [], routeKeys: [] }
      state.turns.push(row)
      setTurn(turnBySession, row)
      inputMaps.set(row, new Map())
      outputMaps.set(row, new Map())
      current.set(sessionId, row)
      await persist()
      return
    }
    const row = current.get(sessionId)
    if (!row || row.ended) return // Never infer a previous target for local messages.
    if (event.type === 'user/message') {
      if (!isConversationalUserMessage(data) || !data) return
      if (!text(data.id)) { cancel(row, 'SOCIAL_REPLY_MIXED_TURN'); await persist(); return }
      const hash = fingerprint(data)
      const bucket = inputTurns.get(inputIndexKey(sessionId, data.id, hash))
      if (bucket && (bucket.size > 1 || !bucket.has(row))) return // A replayed committed input must not taint a later live turn.
      const inputMap = mapFor(inputMaps, row)
      const priorHash = inputMap.get(data.id)
      if (priorHash !== undefined) {
        if (priorHash !== hash) { cancel(row, 'SOCIAL_REPLY_MIXED_TURN'); await persist() }
        return
      }
      if (row.inputs.length >= MAX_INPUTS) { cancel(row, 'SOCIAL_REPLY_CAPACITY'); await persist(); return }
      row.inputs.push({ id: data.id, hash })
      inputMap.set(data.id, hash)
      addInputTurnIndex(inputTurns, sessionId, data.id, hash, row)
      delete row.last // Never attribute output that preceded the latest conversational input.
      const rk = routeKeyOf(sessionId, data.id)
      const target = routeByKey.get(rk)
      if (target && target.turn === undefined) {
        target.turn = row.turn
        row.routeKeys.push(rk)
        const remaining = (unassignedBySession.get(sessionId) ?? 1) - 1
        if (remaining > 0) unassignedBySession.set(sessionId, remaining)
        else unassignedBySession.delete(sessionId)
      } else if (target && target.turn !== row.turn) {
        cancel(row, 'SOCIAL_REPLY_ROUTE_MISMATCH')
        await persist()
        return
      }
      let mixed = event.surfaceOp !== undefined && event.surfaceOp !== 'append'
      if (!mixed && row.routeKeys.length > 0) {
        if (row.inputs.length !== row.routeKeys.length) mixed = true
        else {
          const firstTarget = routeByKey.get(row.routeKeys[0])
          const firstKey = firstTarget ? targetKey(firstTarget) : ''
          for (let i = 1; i < row.routeKeys.length; i++) {
            const candidate = routeByKey.get(row.routeKeys[i])
            if (!candidate || targetKey(candidate) !== firstKey) { mixed = true; break }
          }
        }
      }
      if (mixed) cancel(row, 'SOCIAL_REPLY_MIXED_TURN')
      await persist()
      return
    }
    if (event.type === 'assistant/message') {
      if (!data || data.turn !== row.turn) return
      const message = plain(data.message) ? data.message : undefined
      if (!message || !text(message.id)) { cancel(row, 'SOCIAL_REPLY_FINAL_MISSING'); await persist(); return }
      const hash = fingerprint(data)
      const outputMap = mapFor(outputMaps, row)
      const priorHash = outputMap.get(message.id)
      if (priorHash !== undefined) {
        if (priorHash !== hash) { cancel(row, 'SOCIAL_REPLY_AMBIGUOUS'); await persist() }
        return
      }
      if (row.outputs.length >= MAX_OUTPUTS) { cancel(row, 'SOCIAL_REPLY_CAPACITY'); await persist(); return }
      row.outputs.push({ id: message.id, hash })
      outputMap.set(message.id, hash)
      const output = isArray(message.content) ? extractAssistantText(message.content) : null
      const valid = !data.interrupted
        && message.role === 'assistant'
        && output !== null
        && (event.surfaceOp === undefined || event.surfaceOp === 'append')
        && text(output, 8000)
      row.last = { id: message.id, valid, text: valid ? output : '' }
      await persist()
      return
    }
    if (event.type === 'turn/end') {
      if (!data || data.turn !== row.turn) return
      row.ended = true
      current.delete(sessionId)
      if (row.status === 'canceled') { await persist(); return }
      const reason = plain(data.reason) ? data.reason : undefined
      if (reason?.kind !== 'completed') cancel(row, 'SOCIAL_REPLY_TURN_INTERRUPTED')
      else if (!row.routeKeys.length) cancel(row, 'SOCIAL_REPLY_LOCAL_ONLY')
      else if (!row.last?.valid) cancel(row, 'SOCIAL_REPLY_FINAL_MISSING')
      else {
        const target = targetFor(row)
        if (!target) { cancel(row, 'SOCIAL_REPLY_ROUTE_MISMATCH'); await persist(); return }
        row.assistantMessageId = row.last.id
        row.output = row.last.text
        delete row.last
        row.operationId = operationIdFor(row, target)
        row.status = 'pending'
      }
      await persist()
      await dispatch(row)
    }
  }

  async function drain(): Promise<void> {
    while (events.length && !poisoned) {
      const next = events.shift()
      if (next) await consume(next)
    }
  }
  function schedule(): void {
    if (scheduled) return
    scheduled = true
    void queue(async () => {
      try { await drain() }
      finally { scheduled = false; if (events.length && !poisoned && !closed) schedule() }
    }).catch(error => { poisoned ||= publicError(error); scheduled = false })
  }

  return {
    async register(input: unknown) {
      const checked = parseRoute(structuredClone(input))
      return queue(async () => {
        check()
        const key = routeKeyOf(checked.sessionId, checked.inboundMessageId)
        const existing = routeByKey.get(key)
        if (existing) {
          if (targetKey(existing) !== targetKey(checked)) fail('SOCIAL_REPLY_ROUTE_MISMATCH')
          return
        }
        if (state.routes.length >= MAX_ROUTES) fail('SOCIAL_REPLY_CAPACITY')
        state.routes.push(checked)
        routeByKey.set(key, checked)
        unassignedBySession.set(checked.sessionId, (unassignedBySession.get(checked.sessionId) ?? 0) + 1)
        await persist()
      })
    },
    onEvent(session: unknown, event: unknown) {
      if (closed || poisoned || !plain(event) || typeof event.type !== 'string' || !EVENT_TYPES.has(event.type)) return
      try {
        const sessionId = typeof session === 'string' ? session : plain(session) ? session.id : undefined
        if (!text(sessionId)) return
        if (events.length >= MAX_EVENTS) { poisoned = 'SOCIAL_REPLY_CAPACITY'; return }
        // Snapshot immediately, before any disk wait. The emitter does not await this listener.
        events.push({ sessionId, event: structuredClone(event) })
        schedule()
      } catch { poisoned = 'SOCIAL_REPLY_EVENT_INVALID' }
    },
    process() {
      return queue(async () => {
        if (closed || poisoned) return { pending: false }
        await drain()
        for (const row of state.turns) { if (closed || poisoned) break; await dispatch(row) }
        return { pending: !closed && !poisoned && state.turns.some(row => row.status === 'pending') }
      })
    },
    inspect() {
      const rows: ChannelReplyInspectRow[] = state.routes.map(target => {
        const row = target.turn === undefined ? undefined : getTurn(turnBySession, target.sessionId, target.turn)
        return {
          sessionId: target.sessionId,
          inboundMessageId: target.inboundMessageId,
          ...(row ? { turn: row.turn } : {}),
          ...(row?.assistantMessageId ? { assistantMessageId: row.assistantMessageId } : {}),
          status: poisoned ? 'failed' : row?.status ?? 'waiting',
          ...(poisoned || row?.errorCode ? { errorCode: poisoned || row?.errorCode } : {}),
        }
      })
      if (poisoned && !rows.length) rows.push({ status: 'failed', errorCode: poisoned })
      return rows
    },
    close() {
      if (!closePromise) { closed = true; closePromise = queue(async () => { await drain() }, true) }
      return closePromise
    },
  }
}
