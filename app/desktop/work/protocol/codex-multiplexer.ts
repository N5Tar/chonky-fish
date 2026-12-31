// Multiplex multiple virtual Codex app-server clients over one physical stdio child.
// Route strictly by provable ownership; never broadcast, guess, or replay across closes.
import { EventEmitter } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { handleCodexApproval } from './codex-approval.ts'
import { handleCodexQuestion } from './questions.ts'
import { createFrameDecoder, frames, isRecord, isReference, isRpcId, isToken, ProtocolError, readFrames, writeFrame } from './rpc.ts'
import type { RpcId, RpcMessage, RpcOutgoingMessage, RpcReplyPayload } from './rpc-types.ts'
import type {
  CodexMultiplexer,
  CodexMultiplexerOptions,
  CodexPhysicalCli,
  CodexReadableStream,
  CodexVirtualChild,
  CodexVirtualClientHandle,
} from './codex-types.ts'

type JsonRecord = Record<string, unknown>

const limits = DESKTOP.work
const CONFLICT = Symbol('conflict')
export const THREAD_UNLOAD_UNCONFIRMED_CODE = -32002
const unsubStatuses = new Set<unknown>(['unsubscribed', 'notLoaded'])
const isUnsubConfirmed = (msg: RpcMessage): boolean =>
  !msg.error && isRecord(msg.result) && unsubStatuses.has(msg.result.status)
const MAX_ENTRIES = limits.maxEntries
const CLEANUP_MS = limits.background.stopTimeoutMs
const rootTurnOf = (p: JsonRecord | undefined): unknown => {
  const turn = isRecord(p?.turn) ? p.turn : undefined
  return turn?.rootTurnId ?? p?.rootTurnId
}
const threadKey = (threadId: string, turnId: string): string => threadId + '\0' + turnId
const isOpen = (m: string | undefined): boolean => m === 'thread/start' || m === 'thread/resume' || m === 'thread/fork'
const isTurnStart = (m: string | undefined): boolean => m === 'turn/start' || m === 'thread/compact/start'
const ownedMethods = new Set([
  'turn/start', 'thread/compact/start', 'turn/steer', 'thread/inject_items',
  'thread/backgroundTerminals/list', 'thread/backgroundTerminals/terminate', 'thread/unsubscribe',
])

// Fast exact UTF-8 JSON byte length for plain decoded RPC messages without
// allocating an intermediate JSON string; falls back for exotic values.
function jsonStringBytes(value: string): number {
  let bytes = 2
  const len = value.length
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i)
    if (c === 34 || c === 92) bytes += 2
    else if (c < 0x20) bytes += (c === 8 || c === 9 || c === 10 || c === 12 || c === 13) ? 2 : 6
    else if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < len) {
        const next = value.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) { i++; bytes += 4; continue }
      }
      bytes += 6
    } else if (c >= 0xdc00 && c <= 0xdfff) bytes += 6
    else bytes += 3
  }
  return bytes
}

function jsonBytesInner(value: unknown, depth: number): number {
  if (value === null) return 4
  const type = typeof value
  if (type === 'string') return jsonStringBytes(value as string)
  if (type === 'number') return Number.isFinite(value) ? String(value).length : 4
  if (type === 'boolean') return value ? 4 : 5
  if (type !== 'object' || depth > 16) return -1
  const obj = value as object
  if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') return -1
  if (Array.isArray(obj)) {
    let total = 2
    for (let i = 0; i < obj.length; i++) {
      if (i > 0) total++
      const el: unknown = obj[i]
      if (el === undefined || typeof el === 'function' || typeof el === 'symbol') total += 4
      else {
        const n = jsonBytesInner(el, depth + 1)
        if (n < 0) return -1
        total += n
      }
    }
    return total
  }
  const proto = Object.getPrototypeOf(obj)
  if (proto !== Object.prototype && proto !== null) return -1
  const rec = obj as JsonRecord
  const keys = Object.keys(rec)
  let total = 2
  let count = 0
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const v = rec[k]
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
    const n = jsonBytesInner(v, depth + 1)
    if (n < 0) return -1
    if (count > 0) total++
    total += jsonStringBytes(k) + 1 + n
    count++
  }
  return total
}

const frameBytes = (msg: unknown): number => {
  const fast = jsonBytesInner(msg, 0)
  return fast >= 0 ? fast : Buffer.byteLength(JSON.stringify(msg))
}

interface BoundedBucket {
  readonly items: RpcMessage[]
  bytes: number
}

interface BoundedBuffers {
  readonly has: (key: string) => boolean
  readonly drop: (key: string) => void
  readonly clear: () => void
  readonly push: (key: string, msg: RpcMessage) => boolean
  readonly take: (key: string) => RpcMessage[]
}

function boundedBuffers(): BoundedBuffers {
  const buckets = new Map<string, BoundedBucket>()
  let bytes = 0
  const drop = (key: string): void => {
    const b = buckets.get(key)
    if (!b) return
    bytes -= b.bytes
    buckets.delete(key)
  }
  return {
    has: key => buckets.has(key),
    drop,
    clear: () => { buckets.clear(); bytes = 0 },
    push(key, msg) {
      const size = frameBytes(msg)
      let b = buckets.get(key)
      if (!b) {
        if (buckets.size >= MAX_ENTRIES) return false
        b = { items: [], bytes: 0 }
        buckets.set(key, b)
      }
      if (b.items.length >= MAX_ENTRIES || bytes + size > limits.maxTurnChars) return false
      b.items.push(msg)
      b.bytes += size
      bytes += size
      return true
    },
    take(key) {
      const b = buckets.get(key)
      if (!b) return []
      drop(key)
      return b.items
    },
  }
}

type FrameIterResult = IteratorResult<RpcMessage, undefined>

interface FrameQueue extends CodexReadableStream {
  readonly end: () => void
  readonly destroy: () => void
  readonly push: (msg: RpcMessage) => boolean
}

function frameQueue(onOverflow: () => void): FrameQueue {
  const msgs: (RpcMessage | undefined)[] = []
  const sizes: number[] = []
  let head = 0
  let queuedBytes = 0
  let ended = false
  let waiter: ((value: FrameIterResult) => void) | null = null
  const clear = (): void => { msgs.length = 0; sizes.length = 0; head = 0; queuedBytes = 0 }
  const finish = (): void => {
    if (ended) return
    ended = true
    const resolve = waiter
    waiter = null
    resolve?.({ done: true, value: undefined })
  }
  const shift = (): RpcMessage => {
    const msg = msgs[head]!
    queuedBytes -= sizes[head]
    msgs[head++] = undefined
    if (head === msgs.length) { msgs.length = 0; sizes.length = 0; head = 0 }
    else if (head >= 64 && head * 2 >= msgs.length) { msgs.splice(0, head); sizes.splice(0, head); head = 0 }
    return msg
  }
  const next = (): Promise<FrameIterResult> => {
    if (head < msgs.length) return Promise.resolve({ done: false, value: shift() })
    if (ended) return Promise.resolve({ done: true, value: undefined })
    return new Promise(resolve => { waiter = resolve })
  }
  const iter = (): AsyncIterableIterator<RpcMessage> => ({
    next,
    return: () => { clear(); finish(); return Promise.resolve({ done: true, value: undefined }) },
    [Symbol.asyncIterator]() { return this },
  })
  return {
    end: finish,
    destroy: () => { clear(); finish() },
    get hasQueued() { return head < msgs.length },
    get readableEnded() { return ended && head >= msgs.length },
    push(msg) {
      if (ended) return false
      if (waiter) {
        const resolve = waiter
        waiter = null
        resolve({ done: false, value: msg })
        return true
      }
      const size = frameBytes(msg)
      if (msgs.length - head >= limits.maxTurnEvents ||
          (queuedBytes > 0 && queuedBytes + size > limits.maxFrameBytes)) {
        clear(); finish(); onOverflow()
        return false
      }
      msgs.push(msg)
      sizes.push(size)
      queuedBytes += size
      return true
    },
    [readFrames]: iter,
    [Symbol.asyncIterator]() {
      const inner = iter()
      return {
        async next() {
          const frame = await inner.next()
          return frame.done ? { done: true, value: undefined } : { done: false, value: Buffer.from(JSON.stringify(frame.value) + '\n') }
        },
        return: async () => { await inner.return?.(); return { done: true, value: undefined } },
        [Symbol.asyncIterator]() { return this },
      }
    },
  }
}

interface TimedEntry {
  timer?: ReturnType<typeof setTimeout>
  readonly onEvict?: () => void
}

function trackTimed<K, V extends TimedEntry>(
  map: Map<K, V>,
  key: K,
  value: V,
  onExpire?: (entry: V) => void,
): void {
  if (map.size >= MAX_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      const old = map.get(oldest)
      clearTimeout(old?.timer)
      map.delete(oldest)
      old?.onEvict?.()
    }
  }
  value.timer = setTimeout(() => {
    if (map.get(key) !== value) return
    map.delete(key)
    onExpire?.(value)
  }, CLEANUP_MS)
  value.timer.unref?.()
  map.set(key, value)
}

function clearTimed<K, V extends TimedEntry>(map: Map<K, V>): void {
  for (const entry of map.values()) clearTimeout(entry.timer)
  map.clear()
}

interface RootTurnMeta {
  readonly client: VirtualClient
  readonly rootThreadId: string
  activeChildren: number
}

interface ChildTurnMeta {
  readonly client: VirtualClient
  readonly rootThreadId: string
  readonly rootTurnId: string | null
  readonly childId: string
  readonly childTurnId: string
}

interface LegacyChildLink {
  readonly client: VirtualClient
  readonly rootThreadId: string
}

interface VirtualClient {
  readonly child: CodexVirtualChild
  stdout: FrameQueue
  closed: boolean
  stdinEnded: boolean
  readonly pendingRpc: Map<RpcId, number | 'initialize'>
  readonly pendingServerReq: Set<RpcId>
  readonly pendingTurns: Set<number>
  readonly runningTurns: Set<string>
  awaitingCompact: number
  readonly ownedThreads: Set<string>
  readonly rootTurns: Map<string, RootTurnMeta>
  readonly childTurns: Map<string, ChildTurnMeta>
  readonly legacyChildren: Set<string>
}

interface PendingResume {
  readonly client: VirtualClient
  readonly physicalId: number
  deferred: boolean
}

interface PendingTurnStart {
  readonly client: VirtualClient
  readonly rootThreadId: string
}

interface PendingRpcEntry {
  readonly client: VirtualClient
  readonly virtualId: RpcId
  readonly method: string
  readonly params: JsonRecord | undefined
}

interface PendingServerReqEntry {
  readonly client: VirtualClient
  readonly threadId: string | null
  readonly method: string
}

interface PendingUnsubEntry extends TimedEntry {
  readonly internalId: number
  readonly threadId: string
  waiting: { readonly physicalId: number; readonly params: JsonRecord | undefined } | null
}

interface AbandonedOpenEntry extends TimedEntry {
  readonly sourceThreadId: string | null
}

interface ResolvedOwner {
  readonly client: VirtualClient
  readonly rootThreadId?: string
  readonly rootTurnId?: string | null
  readonly childStarted?: string
  readonly isRoot?: boolean
  readonly isChild?: boolean
}

type ChildTurnEntry = ChildTurnMeta | typeof CONFLICT
type RootTurnEntry = RootTurnMeta | typeof CONFLICT
type LegacyChildEntry = LegacyChildLink | typeof CONFLICT

export function createCodexMultiplexer(
  cli: CodexPhysicalCli | null | undefined,
  options: CodexMultiplexerOptions = {},
): CodexMultiplexer {
  const { onClose, onRetire } = options
  const physical = cli?.child
  const clients = new Set<VirtualClient>()
  const initWaiters = new Map<VirtualClient, RpcId>()
  const threadOwners = new Map<string, VirtualClient>()
  const pendingResumes = new Map<string, PendingResume>()
  const pendingOpens = new Set<number>()
  const pendingTurnStarts = new Map<number, PendingTurnStart>()
  const pendingRpc = new Map<number, PendingRpcEntry>()
  const pendingServerReq = new Map<RpcId, PendingServerReqEntry>()
  const internalReq = new Map<number, PendingUnsubEntry>()
  const pendingUnsub = new Map<string, PendingUnsubEntry>()
  const unconfirmedUnloads = new Set<string>()
  const abandonedOpens = new Map<number, AbandonedOpenEntry>()
  const rootTurnOwners = new Map<string, RootTurnEntry>()
  const childTurnOwners = new Map<string, Map<string, ChildTurnEntry>>()
  const legacyChildLinks = new Map<string, LegacyChildEntry>()
  const childTurnToRoot = new Map<string, string | typeof CONFLICT>()
  const preAckThreads = boundedBuffers()
  const preAckTurns = boundedBuffers()
  const preAckResumes = boundedBuffers()

  let nextId = 0
  let initState: 'idle' | 'pending' | 'ready' | 'failed' = 'idle'
  let initPhysicalId = 0
  let initParams: unknown = null
  let initResult: JsonRecord | null = null
  let hasTurnActivity = false
  let initialAccountSeen = false
  let accountExpired = false
  let unloadsOverflowed = false
  let closed = false
  let notified = false
  let retired = false
  let closePromise: Promise<void> | null = null
  let reader: AsyncGenerator<RpcMessage, void, unknown> | null = null

  const hasRetire = typeof onRetire === 'function'
  const notifyRetire = (): void => {
    if (retired) return
    retired = true
    try { onRetire?.() } catch { /* Observer failures cannot break teardown. */ }
  }
  const markUnconfirmed = (threadId: string): void => {
    if (unconfirmedUnloads.size >= MAX_ENTRIES) { unloadsOverflowed = true; return }
    unconfirmedUnloads.add(threadId)
  }

  const getChildTurn = (childId: string, childTurnId: string): ChildTurnEntry | undefined =>
    childTurnOwners.get(childId)?.get(childTurnId)
  const setChildTurn = (childId: string, childTurnId: string, entry: ChildTurnEntry): void => {
    let turns = childTurnOwners.get(childId)
    if (!turns) {
      turns = new Map()
      childTurnOwners.set(childId, turns)
    }
    turns.set(childTurnId, entry)
  }
  const deleteChildTurn = (childId: string, childTurnId: string): void => {
    const turns = childTurnOwners.get(childId)
    if (!turns) return
    turns.delete(childTurnId)
    if (!turns.size) childTurnOwners.delete(childId)
  }

  const anyActiveTurn = (): boolean => {
    for (const c of clients) if (c.pendingTurns.size || c.runningTurns.size || c.awaitingCompact) return true
    return false
  }
  const notifyClose = (error?: unknown): void => {
    if (notified) return
    notified = true
    try { onClose?.(error) } catch { /* Observer failures cannot break teardown. */ }
  }
  const allocateId = (): number => {
    if (nextId >= Number.MAX_SAFE_INTEGER) throw new ProtocolError('执行器请求编号已耗尽。')
    return ++nextId
  }
  const writePhysical = (message: RpcOutgoingMessage): void => {
    if (closed || !physical?.stdin?.writable || physical.stdin.destroyed) throw new ProtocolError('执行器连接已关闭。')
    const line = JSON.stringify(message)
    if (line.length * 3 > limits.maxFrameBytes && Buffer.byteLength(line) > limits.maxFrameBytes) {
      throw new ProtocolError('单条执行器请求过大。')
    }
    try { physical.stdin.write(line + '\n', err => { if (err) invalidate(err) }) }
    catch (err) { invalidate(err); throw err }
  }
  const safeWrite = (message: RpcOutgoingMessage): boolean => {
    try { writePhysical(message); return true } catch { return false }
  }
  const denyUnowned = (msg: RpcMessage): void => {
    const rpc = {
      options: {},
      handle: (m: { readonly id: RpcId }, denied: RpcReplyPayload) => {
        safeWrite({ id: m.id, ...denied })
      },
    }
    if (handleCodexQuestion(rpc, msg, false) || handleCodexApproval(rpc, msg, false)) return
    safeWrite(msg.method === 'item/tool/call'
      ? { id: msg.id, result: { success: false, contentItems: [{ type: 'inputText', text: 'Tool unavailable for this request.' }] } }
      : { id: msg.id, error: { code: -32601, message: 'Unsupported method' } })
  }
  const deliver = (client: VirtualClient, msg: RpcMessage): boolean => !client.closed && client.stdout.push(msg)
  const dropChildMap = (rt: string): void => {
    if (!childTurnToRoot.size) return
    for (const [k, v] of childTurnToRoot) if (v === rt) childTurnToRoot.delete(k)
  }
  const clearPreAckTurnsIfIdle = (): void => {
    if (!pendingTurnStarts.size) { preAckTurns.clear(); childTurnToRoot.clear() }
  }
  const clearPreAckThreadsIfIdle = (): void => {
    if (!pendingOpens.size) preAckThreads.clear()
  }
  const maybeCloseOnAccountChange = (): void => {
    if (accountExpired && !hasRetire && !anyActiveTurn()) invalidate()
  }

  function settleUnsub(threadId: string, confirmed = false): void {
    const unsub = pendingUnsub.get(threadId)
    if (!unsub) {
      if (confirmed) unconfirmedUnloads.delete(threadId)
      return
    }
    pendingUnsub.delete(threadId)
    clearTimeout(unsub.timer)
    internalReq.delete(unsub.internalId)
    if (confirmed) unconfirmedUnloads.delete(threadId)
    else markUnconfirmed(threadId)
    const waiting = unsub.waiting
    if (!waiting) return
    const entry = pendingRpc.get(waiting.physicalId)
    if (!entry || entry.client.closed) return
    const failCode = closed || accountExpired ? -32001 : (!confirmed || unloadsOverflowed) ? THREAD_UNLOAD_UNCONFIRMED_CODE : 0
    if (failCode) {
      pendingRpc.delete(waiting.physicalId)
      pendingResumes.delete(threadId)
      entry.client.pendingRpc.delete(entry.virtualId)
      deliver(entry.client, {
        id: entry.virtualId,
        error: { code: failCode, message: failCode === -32001 ? 'Account changed' : 'Thread unsubscribe not confirmed' },
      })
      return
    }
    const pending = pendingResumes.get(threadId)
    if (pending?.physicalId === waiting.physicalId) pending.deferred = false
    safeWrite({ id: waiting.physicalId, method: 'thread/resume', params: waiting.params })
  }

  function sendUnsubscribe(threadId: string): void {
    if (closed || initState !== 'ready' || !isReference(threadId)) return
    if (pendingUnsub.has(threadId)) return
    let id: number
    try { id = allocateId() } catch { invalidate(); return }
    const entry: PendingUnsubEntry = { internalId: id, threadId, waiting: null, onEvict: () => settleUnsub(threadId, false) }
    trackTimed(internalReq, id, entry, () => settleUnsub(threadId, false))
    pendingUnsub.set(threadId, entry)
    if (!safeWrite({ id, method: 'thread/unsubscribe', params: { threadId } })) settleUnsub(threadId, false)
  }

  function decChild(meta: ChildTurnEntry | undefined): void {
    const root = meta && meta !== CONFLICT && meta.rootTurnId && meta.client.rootTurns.get(meta.rootTurnId)
    if (root && root.activeChildren > 0) root.activeChildren--
  }

  function removeChildTurn(childId: string, childTurnId: string): void {
    const meta = getChildTurn(childId, childTurnId)
    if (!meta || meta === CONFLICT) return
    deleteChildTurn(childId, childTurnId)
    meta.client.childTurns.delete(threadKey(childId, childTurnId))
    decChild(meta)
  }

  function releaseThread(client: VirtualClient, threadId: string, unsubscribe: boolean): void {
    client.ownedThreads.delete(threadId)
    if (threadOwners.get(threadId) === client) threadOwners.delete(threadId)
    for (const [turnId, meta] of client.rootTurns) {
      if (meta.rootThreadId !== threadId) continue
      client.rootTurns.delete(turnId)
      client.runningTurns.delete(turnId)
      if (rootTurnOwners.get(turnId) === meta) rootTurnOwners.delete(turnId)
    }
    for (const [k, meta] of client.childTurns) {
      if (meta.rootThreadId !== threadId) continue
      client.childTurns.delete(k)
      if (getChildTurn(meta.childId, meta.childTurnId) === meta) deleteChildTurn(meta.childId, meta.childTurnId)
    }
    for (const childId of client.legacyChildren) {
      const link = legacyChildLinks.get(childId)
      if (link && link !== CONFLICT && link.client === client && link.rootThreadId === threadId) {
        legacyChildLinks.delete(childId)
        client.legacyChildren.delete(childId)
      }
    }
    if (unsubscribe) sendUnsubscribe(threadId)
    maybeCloseOnAccountChange()
  }

  function recordRootTurn(client: VirtualClient, rootThreadId: string, rootTurnId: unknown): boolean {
    if (!isReference(rootTurnId) || !isReference(rootThreadId)) return false
    const existing = rootTurnOwners.get(rootTurnId)
    if (existing === CONFLICT) return false
    if (existing) {
      if (existing.client === client && existing.rootThreadId === rootThreadId) return true
      rootTurnOwners.set(rootTurnId, CONFLICT)
      return false
    }
    if (client.rootTurns.size >= MAX_ENTRIES) {
      let evict: string | null = null
      for (const [tid, meta] of client.rootTurns) {
        if (!meta.activeChildren && !client.runningTurns.has(tid)) { evict = tid; break }
        evict ??= tid
      }
      if (evict !== null) {
        const meta = client.rootTurns.get(evict)
        client.rootTurns.delete(evict)
        if (rootTurnOwners.get(evict) === meta) rootTurnOwners.delete(evict)
      }
    }
    const meta: RootTurnMeta = { client, rootThreadId, activeChildren: 0 }
    client.rootTurns.set(rootTurnId, meta)
    rootTurnOwners.set(rootTurnId, meta)
    return true
  }

  function recordLegacyChild(client: VirtualClient, rootThreadId: string, childId: unknown): void {
    if (!isReference(childId) || childId === rootThreadId || threadOwners.has(childId)) return
    const existing = legacyChildLinks.get(childId)
    if (existing === CONFLICT) return
    if (existing) {
      if (existing.client !== client || existing.rootThreadId !== rootThreadId) legacyChildLinks.set(childId, CONFLICT)
      return
    }
    if (client.legacyChildren.size >= MAX_ENTRIES) {
      const oldest = client.legacyChildren.values().next().value
      if (oldest !== undefined) {
        client.legacyChildren.delete(oldest)
        const old = legacyChildLinks.get(oldest)
        if (old && old !== CONFLICT && old.client === client) legacyChildLinks.delete(oldest)
      }
    }
    legacyChildLinks.set(childId, { client, rootThreadId })
    client.legacyChildren.add(childId)
  }

  function recordChildTurn(
    client: VirtualClient,
    rootThreadId: string,
    childId: string,
    childTurnId: unknown,
    rootTurnId: string | null | undefined,
  ): void {
    if (!isReference(childId) || !isReference(childTurnId)) return
    const existing = getChildTurn(childId, childTurnId)
    if (existing === CONFLICT) return
    if (existing) {
      if (existing.client === client && existing.rootThreadId === rootThreadId &&
          (existing.rootTurnId === rootTurnId || (!existing.rootTurnId && !rootTurnId))) return
      decChild(existing)
      setChildTurn(childId, childTurnId, CONFLICT)
      return
    }
    if (client.childTurns.size >= MAX_ENTRIES) {
      const oldest = client.childTurns.keys().next().value
      if (oldest !== undefined) {
        const old = client.childTurns.get(oldest)
        client.childTurns.delete(oldest)
        decChild(old)
        if (old && getChildTurn(old.childId, old.childTurnId) === old) deleteChildTurn(old.childId, old.childTurnId)
      }
    }
    const key = threadKey(childId, childTurnId)
    const meta: ChildTurnMeta = { client, rootThreadId, rootTurnId: rootTurnId ?? null, childId, childTurnId }
    client.childTurns.set(key, meta)
    setChildTurn(childId, childTurnId, meta)
    const root = rootTurnId ? client.rootTurns.get(rootTurnId) : undefined
    if (root) root.activeChildren++
  }

  function uniqueActiveChildOwner(childId: string): VirtualClient | typeof CONFLICT | null {
    const turns = childTurnOwners.get(childId)
    if (!turns) return null
    let found: VirtualClient | null = null
    for (const meta of turns.values()) {
      if (meta === CONFLICT) continue
      if (found && found !== meta.client) return CONFLICT
      found = meta.client
    }
    return found
  }

  function resolveOwner(msg: RpcMessage): ResolvedOwner | null {
    const { method, params: p, id } = msg
    if (!p) return null
    if (method === 'thread/started' && id == null) {
      const t = isRecord(p.thread) ? p.thread : undefined
      const source = isRecord(t?.source) ? t.source : undefined
      const subAgent = isRecord(source?.subAgent) ? source.subAgent : undefined
      const spawn = isRecord(subAgent?.thread_spawn) ? subAgent.thread_spawn : undefined
      const childId = t?.id
      const parent = t && isReference(childId) ? (t.parentThreadId ?? spawn?.parent_thread_id) : null
      if (!isReference(parent) || !isReference(childId)) return null
      const owner = threadOwners.get(parent)
      return owner ? { client: owner, rootThreadId: parent, childStarted: childId } : null
    }
    const tid = p.threadId
    if (!isReference(tid)) return null
    const rootOwner = threadOwners.get(tid)
    if (rootOwner) return { client: rootOwner, rootThreadId: tid, isRoot: true }
    const turnObj = isRecord(p.turn) ? p.turn : undefined
    if (p.rootTurnId != null && turnObj?.rootTurnId != null && p.rootTurnId !== turnObj.rootTurnId) return null
    if (p.turnId != null && turnObj?.id != null && p.turnId !== turnObj.id) return null
    const rt = rootTurnOf(p)
    if (rt != null) {
      if (!isReference(rt)) return null
      const meta = rootTurnOwners.get(rt)
      return meta && meta !== CONFLICT ? { client: meta.client, rootThreadId: meta.rootThreadId, rootTurnId: rt, isChild: true } : null
    }
    const turnId = p.turnId ?? turnObj?.id
    if (isReference(turnId)) {
      const meta = getChildTurn(tid, turnId)
      if (meta === CONFLICT) return null
      if (meta) return { client: meta.client, rootThreadId: meta.rootThreadId, rootTurnId: meta.rootTurnId, isChild: true }
    } else if (method === 'mcpServer/elicitation/request' && p.turnId == null) {
      const unique = uniqueActiveChildOwner(tid)
      const link = legacyChildLinks.get(tid)
      if (unique === CONFLICT || link === CONFLICT || (unique && link && link.client !== unique)) return null
      if (unique) return { client: unique, isChild: true }
      return link ? { client: link.client, rootThreadId: link.rootThreadId, isChild: true } : null
    }
    const link = legacyChildLinks.get(tid)
    return link && link !== CONFLICT ? { client: link.client, rootThreadId: link.rootThreadId, isChild: true } : null
  }

  function flush(buffer: BoundedBuffers, key: string, owner: ResolvedOwner): void {
    for (const msg of buffer.take(key)) {
      if (!deliver(owner.client, msg)) break
      observeDelivered(msg, owner)
    }
  }

  function observeDelivered(msg: RpcMessage, owner: ResolvedOwner): void {
    const { method, params: p, id } = msg
    if (!p || id != null) return
    const { client, rootThreadId } = owner
    if (owner.childStarted && rootThreadId) return recordLegacyChild(client, rootThreadId, owner.childStarted)
    if (owner.isRoot && rootThreadId && p.threadId === rootThreadId) {
      if (method === 'thread/closed') {
        unconfirmedUnloads.delete(rootThreadId)
        return releaseThread(client, rootThreadId, false)
      }
      const turnObj = isRecord(p.turn) ? p.turn : undefined
      const turnId = turnObj?.id
      if (method === 'turn/started' && isReference(turnId) && (turnObj?.rootTurnId == null || turnObj.rootTurnId === turnId)) {
        if (client.awaitingCompact > 0) client.awaitingCompact--
        client.runningTurns.add(turnId)
        if (recordRootTurn(client, rootThreadId, turnId)) {
          dropChildMap(turnId)
          flush(preAckTurns, turnId, { client, rootThreadId, rootTurnId: turnId, isChild: true })
        }
        return
      }
      if (method === 'turn/completed' && isReference(turnId)) {
        client.runningTurns.delete(turnId)
        maybeCloseOnAccountChange()
        return
      }
      const item = isRecord(p.item) ? p.item : undefined
      if (item) {
        if (item.type === 'subAgentActivity' && item.kind === 'started') recordLegacyChild(client, rootThreadId, item.agentThreadId)
        else if (item.type === 'collabAgentToolCall' &&
            (item.tool === 'spawnAgent' || item.tool === 'sendInput' || item.tool === 'followupTask') &&
            Array.isArray(item.receiverThreadIds)) {
          for (const childId of item.receiverThreadIds) recordLegacyChild(client, rootThreadId, childId)
        }
      }
      return
    }
    if (owner.isChild && isReference(p.threadId)) {
      if (method === 'thread/closed') {
        const link = legacyChildLinks.get(p.threadId)
        if (link && link !== CONFLICT && link.client === client) {
          legacyChildLinks.delete(p.threadId)
          client.legacyChildren.delete(p.threadId)
        }
        const turns = childTurnOwners.get(p.threadId)
        if (turns) {
          for (const [ctid, meta] of [...turns]) {
            if (meta !== CONFLICT && meta.client === client) {
              deleteChildTurn(p.threadId, ctid)
              client.childTurns.delete(threadKey(p.threadId, ctid))
              decChild(meta)
            }
          }
        }
        return
      }
      const turnObj = isRecord(p.turn) ? p.turn : undefined
      const turnId = p.turnId ?? turnObj?.id
      if (method === 'turn/started' && rootThreadId) recordChildTurn(client, rootThreadId, p.threadId, turnId, owner.rootTurnId)
      else if (method === 'turn/completed' && isReference(turnId)) removeChildTurn(p.threadId, turnId)
    }
  }

  function bufferPreAck(msg: RpcMessage): void {
    const { method, params: p } = msg
    if (!p) return
    if (method === 'thread/started' && isRecord(p.thread) && isReference(p.thread.id)) {
      const source = isRecord(p.thread.source) ? p.thread.source : undefined
      const subAgent = isRecord(source?.subAgent) ? source.subAgent : undefined
      const spawn = isRecord(subAgent?.thread_spawn) ? subAgent.thread_spawn : undefined
      if (p.thread.parentThreadId == null && spawn?.parent_thread_id == null) {
        if (pendingOpens.size && !threadOwners.has(p.thread.id) && !pendingResumes.has(p.thread.id)) {
          preAckThreads.push(p.thread.id, msg)
        }
        return
      }
    }
    const tid = p.threadId
    if (!isReference(tid)) return
    if (pendingResumes.has(tid)) {
      if (method !== 'thread/closed') preAckResumes.push(tid, msg)
      return
    }
    const rt = rootTurnOf(p)
    const turnObj = isRecord(p.turn) ? p.turn : undefined
    if (pendingTurnStarts.size &&
        !(p.rootTurnId != null && turnObj?.rootTurnId != null && p.rootTurnId !== turnObj.rootTurnId) &&
        !(p.turnId != null && turnObj?.id != null && p.turnId !== turnObj.id)) {
      const turnId = p.turnId ?? turnObj?.id
      if (isReference(rt) && !rootTurnOwners.has(rt)) {
        if (preAckTurns.push(rt, msg) && isReference(turnId)) {
          const key = threadKey(tid, turnId)
          const prev = childTurnToRoot.get(key)
          if (prev && prev !== CONFLICT && prev !== rt) childTurnToRoot.set(key, CONFLICT)
          else if (!prev && childTurnToRoot.size < MAX_ENTRIES) childTurnToRoot.set(key, rt)
        }
        return
      }
      const mapped = rt == null && isReference(turnId) ? childTurnToRoot.get(threadKey(tid, turnId)) : undefined
      if (mapped && mapped !== CONFLICT && preAckTurns.has(mapped)) { preAckTurns.push(mapped, msg); return }
    }
    if (pendingOpens.size && rt == null && method !== 'thread/closed' && !threadOwners.has(tid) && !legacyChildLinks.has(tid)) {
      preAckThreads.push(tid, msg)
    }
  }

  function handleResponse(msg: RpcMessage): void {
    const id = msg.id
    if (typeof id === 'number') {
      const internal = internalReq.get(id)
      if (internal) { settleUnsub(internal.threadId, isUnsubConfirmed(msg)); return }
      const abandoned = abandonedOpens.get(id)
      if (abandoned) {
        clearTimeout(abandoned.timer)
        abandonedOpens.delete(id)
        const result = !msg.error && isRecord(msg.result) ? msg.result : undefined
        const thread = isRecord(result?.thread) ? result.thread : undefined
        const returnedId = thread?.id
        if (isReference(returnedId) && returnedId !== abandoned.sourceThreadId && !threadOwners.has(returnedId) && !pendingResumes.has(returnedId)) {
          sendUnsubscribe(returnedId)
        }
        return
      }
    }
    if (typeof id !== 'number') return
    const entry = pendingRpc.get(id)
    if (!entry) return
    pendingRpc.delete(id)
    const { client, virtualId, method, params } = entry
    client.pendingRpc.delete(virtualId)

    if (method === 'initialize') {
      initPhysicalId = 0
      const waiters = [...initWaiters]
      initWaiters.clear()
      for (const [w, wId] of waiters) w.pendingRpc.delete(wId)
      if (msg.error || !isRecord(msg.result)) {
        initState = 'failed'
        for (const [w, wId] of waiters) deliver(w, { ...msg, id: wId })
        invalidate(undefined, { drain: true })
        return
      }
      initState = 'ready'
      initResult = msg.result
      safeWrite({ method: 'initialized', params: {} })
      for (const [w, wId] of waiters) deliver(w, { id: wId, result: structuredClone(initResult) })
      return
    }

    if (isOpen(method)) {
      const targetId = method === 'thread/resume' && typeof params?.threadId === 'string' ? params.threadId : null
      const sourceId = method === 'thread/fork' ? params?.threadId : null
      if (targetId != null && pendingResumes.get(targetId)?.physicalId === id) pendingResumes.delete(targetId)
      if (targetId == null) pendingOpens.delete(id)
      const buf = targetId != null ? preAckResumes : preAckThreads
      const result = !msg.error && isRecord(msg.result) ? msg.result : undefined
      const thread = isRecord(result?.thread) ? result.thread : undefined
      const returnedId = thread?.id
      if (client.closed) {
        if (targetId != null) buf.drop(targetId)
        else clearPreAckThreadsIfIdle()
        if (isReference(returnedId) && returnedId !== sourceId && !threadOwners.has(returnedId) && !pendingResumes.has(returnedId)) {
          sendUnsubscribe(returnedId)
        }
        return
      }
      if (!msg.error && isReference(returnedId) && returnedId !== sourceId) {
        if (targetId != null && returnedId !== targetId) {
          buf.drop(targetId)
          if (!threadOwners.has(returnedId) && !pendingResumes.has(returnedId)) sendUnsubscribe(returnedId)
        } else {
          const existing = threadOwners.get(returnedId)
          if ((existing && existing !== client) || (targetId == null && pendingResumes.has(returnedId))) {
            buf.drop(targetId ?? returnedId)
            clearPreAckThreadsIfIdle()
            deliver(client, { id: virtualId, error: { code: -32001, message: 'Thread ownership conflict' } })
            return
          }
          threadOwners.set(returnedId, client)
          client.ownedThreads.add(returnedId)
          deliver(client, { ...msg, id: virtualId })
          flush(buf, returnedId, { client, rootThreadId: returnedId, isRoot: true })
          clearPreAckThreadsIfIdle()
          return
        }
      } else if (targetId != null) buf.drop(targetId)
      clearPreAckThreadsIfIdle()
      deliver(client, { ...msg, id: virtualId })
      return
    }

    if (isTurnStart(method)) {
      const pendingTurn = pendingTurnStarts.get(id)
      pendingTurnStarts.delete(id)
      client.pendingTurns.delete(id)
      if (!client.closed && pendingTurn) {
        const result = !msg.error && isRecord(msg.result) ? msg.result : undefined
        const turn = isRecord(result?.turn) ? result.turn : undefined
        const rootTurnId = method === 'turn/start' ? turn?.id : null
        if (isReference(rootTurnId)) {
          if (!recordRootTurn(client, pendingTurn.rootThreadId, rootTurnId)) {
            deliver(client, { id: virtualId, error: { code: -32001, message: 'Turn ownership conflict' } })
            clearPreAckTurnsIfIdle(); maybeCloseOnAccountChange()
            return
          }
          client.runningTurns.add(rootTurnId)
          deliver(client, { ...msg, id: virtualId })
          dropChildMap(rootTurnId)
          flush(preAckTurns, rootTurnId, { client, rootThreadId: pendingTurn.rootThreadId, rootTurnId, isChild: true })
        } else {
          if (method === 'thread/compact/start' && !msg.error) client.awaitingCompact++
          deliver(client, { ...msg, id: virtualId })
        }
      }
      clearPreAckTurnsIfIdle()
      maybeCloseOnAccountChange()
      return
    }

    if (method === 'thread/unsubscribe' && isReference(params?.threadId)) {
      if (isUnsubConfirmed(msg)) {
        unconfirmedUnloads.delete(params.threadId)
        if (threadOwners.get(params.threadId) === client) releaseThread(client, params.threadId, false)
      } else {
        markUnconfirmed(params.threadId)
      }
    }
    deliver(client, { ...msg, id: virtualId })
  }

  function routeInbound(msg: RpcMessage): void {
    if (!('method' in msg)) { if (msg.id != null) handleResponse(msg); return }
    const { method, params: p, id } = msg
    if (id != null) {
      if (pendingServerReq.has(id)) return
      const owner = resolveOwner(msg)
      if (!owner || owner.client.closed || owner.client.pendingServerReq.size >= MAX_ENTRIES) { denyUnowned(msg); return }
      pendingServerReq.set(id, { client: owner.client, threadId: isReference(p?.threadId) ? p.threadId : null, method: method ?? '' })
      owner.client.pendingServerReq.add(id)
      deliver(owner.client, msg)
      return
    }
    if (method === 'account/updated') {
      if (initState !== 'ready' || (!hasTurnActivity && !initialAccountSeen)) { initialAccountSeen = true; return }
      accountExpired = true
      if (hasRetire) {
        if (clients.size) notifyRetire()
        else invalidate()
      } else if (!anyActiveTurn()) invalidate()
      else notifyClose()
      return
    }
    if (method === 'serverRequest/resolved') {
      const reqId = p?.requestId
      if (typeof reqId !== 'number' && typeof reqId !== 'string') return
      const rec = pendingServerReq.get(reqId)
      if (!rec || rec.threadId !== p?.threadId) return
      pendingServerReq.delete(reqId)
      rec.client.pendingServerReq.delete(reqId)
      deliver(rec.client, msg)
      return
    }
    if (method === 'thread/closed' && isReference(p?.threadId) && !threadOwners.has(p.threadId) &&
        (pendingUnsub.has(p.threadId) || unconfirmedUnloads.has(p.threadId))) {
      settleUnsub(p.threadId, true)
      return
    }
    const owner = resolveOwner(msg)
    if (owner) {
      if (deliver(owner.client, msg)) observeDelivered(msg, owner)
      return
    }
    bufferPreAck(msg)
  }

  function routeOutbound(client: VirtualClient, rawMsg: unknown): void {
    if (client.closed || closed) throw new ProtocolError('执行器连接已关闭。')
    if (!isRecord(rawMsg) || ('method' in rawMsg && !isToken(rawMsg.method)) ||
        (rawMsg.id != null && !isRpcId(rawMsg.id))) {
      throw new ProtocolError('执行器请求消息无效。')
    }
    const msg = rawMsg as RpcMessage
    if (!('method' in rawMsg)) {
      const rec = msg.id != null ? pendingServerReq.get(msg.id) : undefined
      if (!rec || rec.client !== client) return
      pendingServerReq.delete(msg.id!)
      client.pendingServerReq.delete(msg.id!)
      writePhysical(msg)
      return
    }
    const { method, params, id } = msg
    if (!method || id == null || client.pendingRpc.has(id)) return

    if (method === 'initialize') {
      if (initState === 'failed' || accountExpired) {
        deliver(client, { id, error: { code: -32603, message: 'Physical connection unavailable' } })
        return
      }
      if (initState !== 'idle' && !isDeepStrictEqual(params, initParams)) {
        deliver(client, { id, error: { code: -32602, message: 'Incompatible initialize params' } })
        return
      }
      if (initState === 'ready') {
        deliver(client, { id, result: structuredClone(initResult) })
        return
      }
      if (initWaiters.has(client)) return
      initWaiters.set(client, id)
      client.pendingRpc.set(id, initPhysicalId || 'initialize')
      if (initState === 'idle') {
        initState = 'pending'
        initParams = structuredClone(params)
        initPhysicalId = allocateId()
        client.pendingRpc.set(id, initPhysicalId)
        pendingRpc.set(initPhysicalId, { client, virtualId: id, method, params })
        writePhysical({ id: initPhysicalId, method, params })
      }
      return
    }
    if (initState !== 'ready') {
      deliver(client, { id, error: { code: -32600, message: 'Not initialized' } })
      return
    }
    if (accountExpired && (isOpen(method) || isTurnStart(method))) {
      deliver(client, { id, error: { code: -32001, message: 'Account changed' } })
      return
    }

    if (method === 'thread/resume') {
      const targetId = params?.threadId
      if (!isReference(targetId)) {
        deliver(client, { id, error: { code: -32602, message: 'Invalid threadId' } })
        return
      }
      if (unloadsOverflowed || unconfirmedUnloads.has(targetId)) {
        deliver(client, { id, error: { code: THREAD_UNLOAD_UNCONFIRMED_CODE, message: 'Thread unsubscribe not confirmed' } })
        return
      }
      const existing = threadOwners.get(targetId)
      if ((existing && existing !== client) || pendingResumes.has(targetId)) {
        deliver(client, { id, error: { code: -32001, message: 'Thread already attached' } })
        return
      }
      const physicalId = allocateId()
      const unsub = pendingUnsub.get(targetId)
      pendingResumes.set(targetId, { client, physicalId, deferred: !!unsub })
      client.pendingRpc.set(id, physicalId)
      pendingRpc.set(physicalId, { client, virtualId: id, method, params })
      if (unsub) unsub.waiting = { physicalId, params }
      else writePhysical({ id: physicalId, method, params })
      return
    }

    if (ownedMethods.has(method)) {
      const targetId = params?.threadId
      if (!isReference(targetId) || threadOwners.get(targetId) !== client) {
        deliver(client, { id, error: { code: -32001, message: 'Thread not owned by client' } })
        return
      }
    } else if (method === 'turn/interrupt') {
      const targetId = params?.threadId
      const targetTurn = params?.turnId
      const ownsRoot = isReference(targetId) && threadOwners.get(targetId) === client
      const meta = !ownsRoot && isReference(targetId) && isReference(targetTurn) ? getChildTurn(targetId, targetTurn) : undefined
      if (!ownsRoot && (!meta || meta === CONFLICT || meta.client !== client)) {
        deliver(client, { id, error: { code: -32001, message: 'Thread or turn not owned by client' } })
        return
      }
    }

    const physicalId = allocateId()
    if (method === 'thread/start' || method === 'thread/fork') pendingOpens.add(physicalId)
    else if (isTurnStart(method)) {
      const rootThreadId = params?.threadId
      if (!isReference(rootThreadId)) throw new ProtocolError('执行器请求消息无效。')
      hasTurnActivity = true
      pendingTurnStarts.set(physicalId, { client, rootThreadId })
      client.pendingTurns.add(physicalId)
    }
    client.pendingRpc.set(id, physicalId)
    pendingRpc.set(physicalId, { client, virtualId: id, method, params })
    writePhysical({ id: physicalId, method, params })
  }

  function finishClient(
    client: VirtualClient,
    opts: { sendUnsub?: boolean; error?: unknown; drain?: boolean; exitCode?: number | null; signalCode?: NodeJS.Signals | null } = {},
  ): void {
    const { sendUnsub = true, error = null, drain = false, exitCode = 0, signalCode = null } = opts
    if (client.closed) return
    client.closed = true
    client.stdinEnded = true
    clients.delete(client)
    initWaiters.delete(client)

    for (const physicalId of client.pendingRpc.values()) {
      if (physicalId === 'initialize' || physicalId === initPhysicalId) continue
      const entry = pendingRpc.get(physicalId)
      if (!entry || entry.client !== client) continue
      pendingRpc.delete(physicalId)
      if (entry.method === 'thread/resume') {
        const tid = entry.params?.threadId
        if (typeof tid === 'string') {
          const pending = pendingResumes.get(tid)
          if (pending?.physicalId === physicalId) {
            pendingResumes.delete(tid)
            preAckResumes.drop(tid)
            if (pending.deferred) {
              const unsub = pendingUnsub.get(tid)
              if (unsub?.waiting?.physicalId === physicalId) unsub.waiting = null
              continue
            }
          }
        }
      } else if (entry.method === 'thread/start' || entry.method === 'thread/fork') {
        pendingOpens.delete(physicalId)
        clearPreAckThreadsIfIdle()
      } else if (isTurnStart(entry.method)) {
        pendingTurnStarts.delete(physicalId)
        clearPreAckTurnsIfIdle()
      }
      if (sendUnsub && isOpen(entry.method)) {
        const sourceId = entry.method === 'thread/fork' && typeof entry.params?.threadId === 'string'
          ? entry.params.threadId : null
        trackTimed(abandonedOpens, physicalId, { sourceThreadId: sourceId })
      }
    }
    client.pendingRpc.clear()
    client.pendingTurns.clear()
    client.runningTurns.clear()
    client.awaitingCompact = 0

    for (const reqId of client.pendingServerReq) {
      const rec = pendingServerReq.get(reqId)
      if (!rec || rec.client !== client) continue
      pendingServerReq.delete(reqId)
      if (sendUnsub) denyUnowned({ id: reqId, method: rec.method, params: { threadId: rec.threadId } })
    }
    client.pendingServerReq.clear()
    for (const tid of [...client.ownedThreads]) releaseThread(client, tid, sendUnsub)
    for (const [turnId, meta] of client.rootTurns) if (rootTurnOwners.get(turnId) === meta) rootTurnOwners.delete(turnId)
    client.rootTurns.clear()
    for (const [, meta] of client.childTurns) {
      if (getChildTurn(meta.childId, meta.childTurnId) === meta) deleteChildTurn(meta.childId, meta.childTurnId)
    }
    client.childTurns.clear()
    for (const childId of client.legacyChildren) {
      const link = legacyChildLinks.get(childId)
      if (link && link !== CONFLICT && link.client === client) legacyChildLinks.delete(childId)
    }
    client.legacyChildren.clear()

    if ((drain && client.stdout.hasQueued) || error) client.stdout.end()
    else client.stdout.destroy()
    client.child.exitCode = signalCode ? null : exitCode
    client.child.signalCode = signalCode
    if (error && !drain) {
      if (client.child.listenerCount('error')) client.child.emit('error', error)
      else if (client.child.stdin.listenerCount('error')) client.child.stdin.emit('error', error)
    }
    client.child.emit('exit', client.child.exitCode, client.child.signalCode)
    maybeCloseOnAccountChange()
  }

  function invalidate(error?: unknown, opts: { drain?: boolean } = {}): Promise<void> {
    const { drain = false } = opts
    if (closed) return closePromise ?? Promise.resolve()
    closed = true
    const exitError = error ?? new Error('执行器连接已关闭。')
    const sig = physical?.signalCode ?? null
    const code = sig ? null : (physical?.exitCode ?? (drain || error ? 1 : 0))
    physical?.removeListener?.('error', onPhysicalError)
    physical?.removeListener?.('exit', onPhysicalExit)
    physical?.stdin?.removeListener?.('error', onPhysicalError)
    reader?.return(undefined).catch(() => {})
    reader = null
    for (const client of [...clients]) {
      finishClient(client, { sendUnsub: false, error: drain ? null : exitError, drain, exitCode: code, signalCode: sig })
    }
    initWaiters.clear()
    threadOwners.clear()
    pendingResumes.clear()
    pendingOpens.clear()
    pendingTurnStarts.clear()
    pendingRpc.clear()
    pendingServerReq.clear()
    rootTurnOwners.clear()
    childTurnOwners.clear()
    legacyChildLinks.clear()
    childTurnToRoot.clear()
    preAckThreads.clear()
    preAckTurns.clear()
    preAckResumes.clear()
    clearTimed(internalReq)
    pendingUnsub.clear()
    unconfirmedUnloads.clear()
    unloadsOverflowed = false
    clearTimed(abandonedOpens)
    try { closePromise = Promise.resolve(cli?.close?.()).then(() => {}, () => {}) }
    catch { closePromise = Promise.resolve() }
    notifyClose(error)
    return closePromise
  }

  const onPhysicalError = (err?: Error): void => { void invalidate(err) }
  const onPhysicalExit = (): void => { void invalidate() }

  function open(): CodexVirtualClientHandle {
    const isClosed = closed || accountExpired
    let client: VirtualClient
    const close = (): Promise<void> => { finishClient(client); return Promise.resolve() }
    const stdout = frameQueue(() => { void close() })
    if (isClosed) stdout.destroy()
    const decode = createFrameDecoder(false)
    const stdin = Object.defineProperty(
      Object.assign(new EventEmitter(), {
        writable: false as boolean,
        end() { client.stdinEnded = true; return stdin },
        destroy() { client.stdinEnded = true; return stdin },
        [writeFrame](msg: RpcOutgoingMessage, acp?: boolean, cb?: (error?: Error | null) => void): void {
          if (acp) {
            const err = new ProtocolError('Codex 多路复用器不支持 ACP 帧。')
            cb?.(err)
            throw err
          }
          routeOutbound(client, msg)
        },
        write(
          chunk: string | Buffer | Uint8Array,
          encoding?: BufferEncoding | ((error?: Error | null) => void),
          callback?: (error?: Error | null) => void,
        ): boolean {
          const cb = typeof encoding === 'function' ? encoding : callback
          if (client.closed || closed || client.stdinEnded) {
            const err = new ProtocolError('执行器连接已关闭。')
            if (cb) { cb(err); return false }
            throw err
          }
          try {
            const input = typeof chunk === 'string'
              ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined)
              : chunk
            for (const msg of decode(input)) {
              if (client.closed || closed) break
              routeOutbound(client, msg)
            }
            cb?.()
            return true
          } catch (err) {
            if (cb) { cb(err instanceof Error ? err : new Error(String(err))); return false }
            throw err
          }
        },
      }),
      'writable',
      { get: () => !client.closed && !closed && !client.stdinEnded && Boolean(physical?.stdin?.writable) && !physical?.stdin?.destroyed },
    )
    const child: CodexVirtualChild = Object.defineProperty(
      Object.assign(new EventEmitter(), {
        pid: undefined as number | undefined,
        stdin,
        stdout,
        exitCode: isClosed ? (physical?.signalCode ? null : (physical?.exitCode ?? 0)) : null,
        signalCode: isClosed ? (physical?.signalCode ?? null) : null,
      }),
      'pid',
      { get: () => physical?.pid },
    )
    client = {
      child, stdout, closed: isClosed, stdinEnded: isClosed,
      pendingRpc: new Map(), pendingServerReq: new Set(), pendingTurns: new Set(), runningTurns: new Set(),
      awaitingCompact: 0, ownedThreads: new Set(), rootTurns: new Map(), childTurns: new Map(), legacyChildren: new Set(),
    }
    if (!isClosed) clients.add(client)
    return { child, close }
  }

  if (!physical?.stdin || !physical?.stdout) queueMicrotask(() => { void invalidate(new ProtocolError('执行器管道无效。')) })
  else if (physical.exitCode != null || physical.signalCode != null) queueMicrotask(() => { void invalidate() })
  else {
    physical.on?.('error', onPhysicalError)
    physical.on?.('exit', onPhysicalExit)
    physical.stdin.on?.('error', onPhysicalError)
    reader = frames(physical.stdout, false)
    void (async () => {
      try {
        for await (const msg of reader!) {
          if (closed) break
          routeInbound(msg)
        }
        void invalidate()
      } catch (err) { void invalidate(err) }
    })()
  }

  return { open, close: () => invalidate() }
}
