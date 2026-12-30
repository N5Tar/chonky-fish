// Multiplex multiple virtual Codex app-server clients over one physical stdio child.
// Route strictly by provable ownership; never broadcast, guess, or replay across closes.
import { EventEmitter } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { handleCodexApproval } from './codex-approval.js'
import { handleCodexQuestion } from './questions.js'
import { createFrameDecoder, frames, isRecord, isReference, isToken, ProtocolError, readFrames, writeFrame } from './rpc.js'

const limits = DESKTOP.work
const CONFLICT = Symbol('conflict')
export const THREAD_UNLOAD_UNCONFIRMED_CODE = -32002
const unsubStatuses = new Set(['unsubscribed', 'notLoaded'])
const isUnsubConfirmed = msg => !msg.error && isRecord(msg.result) && unsubStatuses.has(msg.result.status)
const MAX_ENTRIES = limits.maxEntries
const CLEANUP_MS = limits.background.stopTimeoutMs
const rootTurnOf = p => p?.turn?.rootTurnId ?? p?.rootTurnId
const threadKey = (threadId, turnId) => threadId + '\0' + turnId
const frameBytes = msg => Buffer.byteLength(JSON.stringify(msg))
const isOpen = m => m === 'thread/start' || m === 'thread/resume' || m === 'thread/fork'
const isTurnStart = m => m === 'turn/start' || m === 'thread/compact/start'
const ownedMethods = new Set([
  'turn/start', 'thread/compact/start', 'turn/steer', 'thread/inject_items',
  'thread/backgroundTerminals/list', 'thread/backgroundTerminals/terminate', 'thread/unsubscribe',
])

function boundedBuffers() {
  const buckets = new Map()
  let bytes = 0
  const drop = key => {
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
        buckets.set(key, b = { items: [], bytes: 0 })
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

function frameQueue(onOverflow) {
  const queue = []
  let head = 0, queuedBytes = 0, ended = false, waiter = null
  const clear = () => { queue.length = 0; head = 0; queuedBytes = 0 }
  const finish = () => {
    if (ended) return
    ended = true
    const resolve = waiter
    waiter = null
    resolve?.({ done: true, value: undefined })
  }
  const shift = () => {
    const item = queue[head]
    queue[head++] = undefined
    queuedBytes -= item.bytes
    if (head === queue.length) { queue.length = 0; head = 0 }
    else if (head >= 64 && head * 2 >= queue.length) { queue.splice(0, head); head = 0 }
    return item.msg
  }
  const next = () => {
    if (head < queue.length) return Promise.resolve({ done: false, value: shift() })
    if (ended) return Promise.resolve({ done: true, value: undefined })
    return new Promise(resolve => { waiter = resolve })
  }
  const iter = () => ({
    next,
    return: () => { clear(); finish(); return Promise.resolve({ done: true, value: undefined }) },
    [Symbol.asyncIterator]() { return this },
  })
  return {
    end: finish,
    destroy: () => { clear(); finish() },
    get hasQueued() { return head < queue.length },
    get readableEnded() { return ended && head >= queue.length },
    push(msg) {
      if (ended) return false
      if (waiter) {
        const resolve = waiter
        waiter = null
        resolve({ done: false, value: msg })
        return true
      }
      const size = frameBytes(msg)
      if (queue.length - head >= limits.maxTurnEvents ||
          (queuedBytes > 0 && queuedBytes + size > limits.maxFrameBytes)) {
        clear(); finish(); onOverflow()
        return false
      }
      queue.push({ msg, bytes: size })
      queuedBytes += size
      return true
    },
    [readFrames]: iter,
    [Symbol.asyncIterator]() {
      const inner = iter()
      return {
        async next() {
          const frame = await inner.next()
          return frame.done ? frame : { done: false, value: Buffer.from(JSON.stringify(frame.value) + '\n') }
        },
        return: () => inner.return(),
        [Symbol.asyncIterator]() { return this },
      }
    },
  }
}

function trackTimed(map, key, value, onExpire) {
  if (map.size >= MAX_ENTRIES) {
    const oldest = map.keys().next().value
    const old = map.get(oldest)
    clearTimeout(old?.timer)
    map.delete(oldest)
    old?.onEvict?.()
  }
  value.timer = setTimeout(() => {
    if (map.get(key) !== value) return
    map.delete(key)
    onExpire?.(value)
  }, CLEANUP_MS)
  value.timer.unref?.()
  map.set(key, value)
}

function clearTimed(map) {
  for (const entry of map.values()) clearTimeout(entry.timer)
  map.clear()
}

export function createCodexMultiplexer(cli, { onClose, onRetire } = {}) {
  const physical = cli?.child
  const clients = new Set()
  const initWaiters = new Map()
  const threadOwners = new Map()
  const pendingResumes = new Map()
  const pendingOpens = new Set()
  const pendingTurnStarts = new Map()
  const pendingRpc = new Map()
  const pendingServerReq = new Map()
  const internalReq = new Map()
  const pendingUnsub = new Map()
  const unconfirmedUnloads = new Set()
  const abandonedOpens = new Map()
  const rootTurnOwners = new Map()
  const childTurnOwners = new Map()
  const legacyChildLinks = new Map()
  const childTurnToRoot = new Map()
  const preAckThreads = boundedBuffers()
  const preAckTurns = boundedBuffers()
  const preAckResumes = boundedBuffers()

  let nextId = 0, initState = 'idle', initPhysicalId = 0, initParams = null, initResult = null
  let hasTurnActivity = false, initialAccountSeen = false, accountExpired = false, unloadsOverflowed = false
  let closed = false, notified = false, retired = false, closePromise = null, reader = null
  const hasRetire = typeof onRetire === 'function'
  const notifyRetire = () => {
    if (retired) return
    retired = true
    try { onRetire?.() } catch { /* Observer failures cannot break teardown. */ }
  }
  const markUnconfirmed = threadId => {
    if (unconfirmedUnloads.size >= MAX_ENTRIES) { unloadsOverflowed = true; return }
    unconfirmedUnloads.add(threadId)
  }

  const anyActiveTurn = () => {
    for (const c of clients) if (c.pendingTurns.size || c.runningTurns.size || c.awaitingCompact) return true
    return false
  }
  const notifyClose = error => {
    if (notified) return
    notified = true
    try { onClose?.(error) } catch { /* Observer failures cannot break teardown. */ }
  }
  const allocateId = () => {
    if (nextId >= Number.MAX_SAFE_INTEGER) throw new ProtocolError('执行器请求编号已耗尽。')
    return ++nextId
  }
  const writePhysical = message => {
    if (closed || !physical?.stdin?.writable || physical.stdin.destroyed) throw new ProtocolError('执行器连接已关闭。')
    const line = JSON.stringify(message)
    if (Buffer.byteLength(line) > limits.maxFrameBytes) throw new ProtocolError('单条执行器请求过大。')
    try { physical.stdin.write(line + '\n', err => { if (err) invalidate(err) }) }
    catch (err) { invalidate(err); throw err }
  }
  const safeWrite = message => {
    try { writePhysical(message); return true } catch { return false }
  }
  const denyUnowned = msg => {
    const rpc = { options: {}, handle: (m, { result }) => safeWrite({ id: m.id, result }) }
    if (handleCodexQuestion(rpc, msg, false) || handleCodexApproval(rpc, msg, false)) return
    safeWrite(msg.method === 'item/tool/call'
      ? { id: msg.id, result: { success: false, contentItems: [{ type: 'inputText', text: 'Tool unavailable for this request.' }] } }
      : { id: msg.id, error: { code: -32601, message: 'Unsupported method' } })
  }
  const deliver = (client, msg) => !client.closed && client.stdout.push(msg)
  const dropChildMap = rt => { for (const [k, v] of childTurnToRoot) if (v === rt) childTurnToRoot.delete(k) }
  const clearPreAckTurnsIfIdle = () => { if (!pendingTurnStarts.size) { preAckTurns.clear(); childTurnToRoot.clear() } }
  const clearPreAckThreadsIfIdle = () => { if (!pendingOpens.size) preAckThreads.clear() }
  const maybeCloseOnAccountChange = () => { if (accountExpired && !hasRetire && !anyActiveTurn()) invalidate() }

  function settleUnsub(threadId, confirmed = false) {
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

  function sendUnsubscribe(threadId) {
    if (closed || initState !== 'ready' || !isReference(threadId)) return
    if (pendingUnsub.has(threadId)) return
    let id
    try { id = allocateId() } catch { invalidate(); return }
    const entry = { internalId: id, threadId, waiting: null, onEvict: () => settleUnsub(threadId, false) }
    trackTimed(internalReq, id, entry, () => settleUnsub(threadId, false))
    pendingUnsub.set(threadId, entry)
    if (!safeWrite({ id, method: 'thread/unsubscribe', params: { threadId } })) settleUnsub(threadId, false)
  }

  function decChild(meta) {
    const root = meta && meta !== CONFLICT && meta.rootTurnId && meta.client.rootTurns.get(meta.rootTurnId)
    if (root && root.activeChildren > 0) root.activeChildren--
  }

  function removeChildTurn(childId, childTurnId) {
    const key = threadKey(childId, childTurnId)
    const meta = childTurnOwners.get(key)
    if (!meta || meta === CONFLICT) return
    childTurnOwners.delete(key)
    meta.client.childTurns.delete(key)
    decChild(meta)
  }

  function releaseThread(client, threadId, unsubscribe) {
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
      if (childTurnOwners.get(k) === meta) childTurnOwners.delete(k)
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

  function recordRootTurn(client, rootThreadId, rootTurnId) {
    if (!isReference(rootTurnId) || !isReference(rootThreadId)) return false
    const existing = rootTurnOwners.get(rootTurnId)
    if (existing === CONFLICT) return false
    if (existing) {
      if (existing.client === client && existing.rootThreadId === rootThreadId) return true
      rootTurnOwners.set(rootTurnId, CONFLICT)
      return false
    }
    if (client.rootTurns.size >= MAX_ENTRIES) {
      let evict = null
      for (const [tid, meta] of client.rootTurns) {
        if (!meta.activeChildren && !client.runningTurns.has(tid)) { evict = tid; break }
        evict ??= tid
      }
      const meta = client.rootTurns.get(evict)
      client.rootTurns.delete(evict)
      if (rootTurnOwners.get(evict) === meta) rootTurnOwners.delete(evict)
    }
    const meta = { client, rootThreadId, activeChildren: 0 }
    client.rootTurns.set(rootTurnId, meta)
    rootTurnOwners.set(rootTurnId, meta)
    return true
  }

  function recordLegacyChild(client, rootThreadId, childId) {
    if (!isReference(childId) || childId === rootThreadId || threadOwners.has(childId)) return
    const existing = legacyChildLinks.get(childId)
    if (existing === CONFLICT) return
    if (existing) {
      if (existing.client !== client || existing.rootThreadId !== rootThreadId) legacyChildLinks.set(childId, CONFLICT)
      return
    }
    if (client.legacyChildren.size >= MAX_ENTRIES) {
      const oldest = client.legacyChildren.values().next().value
      client.legacyChildren.delete(oldest)
      const old = legacyChildLinks.get(oldest)
      if (old && old !== CONFLICT && old.client === client) legacyChildLinks.delete(oldest)
    }
    legacyChildLinks.set(childId, { client, rootThreadId })
    client.legacyChildren.add(childId)
  }

  function recordChildTurn(client, rootThreadId, childId, childTurnId, rootTurnId) {
    if (!isReference(childId) || !isReference(childTurnId)) return
    const key = threadKey(childId, childTurnId)
    const existing = childTurnOwners.get(key)
    if (existing === CONFLICT) return
    if (existing) {
      if (existing.client === client && existing.rootThreadId === rootThreadId &&
          (existing.rootTurnId === rootTurnId || (!existing.rootTurnId && !rootTurnId))) return
      decChild(existing)
      childTurnOwners.set(key, CONFLICT)
      return
    }
    if (client.childTurns.size >= MAX_ENTRIES) {
      const oldest = client.childTurns.keys().next().value
      const old = client.childTurns.get(oldest)
      client.childTurns.delete(oldest)
      decChild(old)
      if (childTurnOwners.get(oldest) === old) childTurnOwners.delete(oldest)
    }
    const meta = { client, rootThreadId, rootTurnId: rootTurnId ?? null }
    client.childTurns.set(key, meta)
    childTurnOwners.set(key, meta)
    const root = rootTurnId && client.rootTurns.get(rootTurnId)
    if (root) root.activeChildren++
  }

  function uniqueActiveChildOwner(childId) {
    let found = null
    const prefix = childId + '\0'
    for (const [key, meta] of childTurnOwners) {
      if (meta === CONFLICT || !key.startsWith(prefix)) continue
      if (found && found !== meta.client) return CONFLICT
      found = meta.client
    }
    return found
  }

  function resolveOwner(msg) {
    const { method, params: p, id } = msg
    if (!isRecord(p)) return null
    if (method === 'thread/started' && id == null) {
      const t = p.thread
      const parent = isRecord(t) && isReference(t.id) ? (t.parentThreadId ?? t.source?.subAgent?.thread_spawn?.parent_thread_id) : null
      const owner = isReference(parent) && threadOwners.get(parent)
      return owner ? { client: owner, rootThreadId: parent, childStarted: t.id } : null
    }
    const tid = p.threadId
    if (!isReference(tid)) return null
    const rootOwner = threadOwners.get(tid)
    if (rootOwner) return { client: rootOwner, rootThreadId: tid, isRoot: true }
    if (p.rootTurnId != null && p.turn?.rootTurnId != null && p.rootTurnId !== p.turn.rootTurnId) return null
    if (p.turnId != null && p.turn?.id != null && p.turnId !== p.turn.id) return null
    const rt = rootTurnOf(p)
    if (rt != null) {
      const meta = isReference(rt) && rootTurnOwners.get(rt)
      return meta && meta !== CONFLICT ? { client: meta.client, rootThreadId: meta.rootThreadId, rootTurnId: rt, isChild: true } : null
    }
    const turnId = p.turnId ?? p.turn?.id
    if (isReference(turnId)) {
      const meta = childTurnOwners.get(threadKey(tid, turnId))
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

  function flush(buffer, key, owner) {
    for (const msg of buffer.take(key)) {
      if (!deliver(owner.client, msg)) break
      observeDelivered(msg, owner)
    }
  }

  function observeDelivered(msg, owner) {
    const { method, params: p, id } = msg
    if (!isRecord(p) || id != null || !owner) return
    const { client, rootThreadId } = owner
    if (owner.childStarted) return recordLegacyChild(client, rootThreadId, owner.childStarted)
    if (owner.isRoot && p.threadId === rootThreadId) {
      if (method === 'thread/closed') {
        unconfirmedUnloads.delete(rootThreadId)
        return releaseThread(client, rootThreadId, false)
      }
      const turnId = p.turn?.id
      if (method === 'turn/started' && isReference(turnId) && (p.turn.rootTurnId == null || p.turn.rootTurnId === turnId)) {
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
      const item = p.item
      if (isRecord(item)) {
        if (item.type === 'subAgentActivity' && item.kind === 'started') recordLegacyChild(client, rootThreadId, item.agentThreadId)
        else if (item.type === 'collabAgentToolCall' && ['spawnAgent', 'sendInput', 'followupTask'].includes(item.tool) && Array.isArray(item.receiverThreadIds)) {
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
        const prefix = p.threadId + '\0'
        for (const [k, meta] of childTurnOwners) {
          if (meta !== CONFLICT && meta.client === client && k.startsWith(prefix)) {
            childTurnOwners.delete(k); client.childTurns.delete(k); decChild(meta)
          }
        }
        return
      }
      const turnId = p.turnId ?? p.turn?.id
      if (method === 'turn/started') recordChildTurn(client, rootThreadId, p.threadId, turnId, owner.rootTurnId)
      else if (method === 'turn/completed' && isReference(turnId)) removeChildTurn(p.threadId, turnId)
    }
  }

  function bufferPreAck(msg) {
    const { method, params: p } = msg
    if (!isRecord(p)) return
    if (method === 'thread/started' && isRecord(p.thread) && isReference(p.thread.id) &&
        p.thread.parentThreadId == null && p.thread.source?.subAgent?.thread_spawn?.parent_thread_id == null) {
      if (pendingOpens.size && !threadOwners.has(p.thread.id) && !pendingResumes.has(p.thread.id)) preAckThreads.push(p.thread.id, msg)
      return
    }
    const tid = p.threadId
    if (!isReference(tid)) return
    if (pendingResumes.has(tid)) {
      if (method !== 'thread/closed') preAckResumes.push(tid, msg)
      return
    }
    const rt = rootTurnOf(p)
    if (pendingTurnStarts.size &&
        !(p.rootTurnId != null && p.turn?.rootTurnId != null && p.rootTurnId !== p.turn.rootTurnId) &&
        !(p.turnId != null && p.turn?.id != null && p.turnId !== p.turn.id)) {
      const turnId = p.turnId ?? p.turn?.id
      if (isReference(rt) && !rootTurnOwners.has(rt)) {
        if (preAckTurns.push(rt, msg) && isReference(turnId)) {
          const key = threadKey(tid, turnId), prev = childTurnToRoot.get(key)
          if (prev && prev !== CONFLICT && prev !== rt) childTurnToRoot.set(key, CONFLICT)
          else if (!prev && childTurnToRoot.size < MAX_ENTRIES) childTurnToRoot.set(key, rt)
        }
        return
      }
      const mapped = rt == null && isReference(turnId) && childTurnToRoot.get(threadKey(tid, turnId))
      if (mapped && mapped !== CONFLICT && preAckTurns.has(mapped)) { preAckTurns.push(mapped, msg); return }
    }
    if (pendingOpens.size && rt == null && method !== 'thread/closed' && !threadOwners.has(tid) && !legacyChildLinks.has(tid)) {
      preAckThreads.push(tid, msg)
    }
  }

  function handleResponse(msg) {
    const internal = internalReq.get(msg.id)
    if (internal) { settleUnsub(internal.threadId, isUnsubConfirmed(msg)); return }
    const abandoned = abandonedOpens.get(msg.id)
    if (abandoned) {
      clearTimeout(abandoned.timer)
      abandonedOpens.delete(msg.id)
      const returnedId = !msg.error && isRecord(msg.result) ? msg.result.thread?.id : null
      if (isReference(returnedId) && returnedId !== abandoned.sourceThreadId && !threadOwners.has(returnedId) && !pendingResumes.has(returnedId)) {
        sendUnsubscribe(returnedId)
      }
      return
    }
    const entry = pendingRpc.get(msg.id)
    if (!entry) return
    pendingRpc.delete(msg.id)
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
      const targetId = method === 'thread/resume' ? params?.threadId : null
      const sourceId = method === 'thread/fork' ? params?.threadId : null
      if (targetId != null && pendingResumes.get(targetId)?.physicalId === msg.id) pendingResumes.delete(targetId)
      if (targetId == null) pendingOpens.delete(msg.id)
      const buf = targetId != null ? preAckResumes : preAckThreads
      const returnedId = !msg.error && isRecord(msg.result) ? msg.result.thread?.id : null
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
            buf.drop(returnedId)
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
      const pendingTurn = pendingTurnStarts.get(msg.id)
      pendingTurnStarts.delete(msg.id)
      client.pendingTurns.delete(msg.id)
      if (!client.closed) {
        const rootTurnId = method === 'turn/start' && !msg.error && isRecord(msg.result) ? msg.result.turn?.id : null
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

  function routeInbound(msg) {
    if (!('method' in msg)) { if (msg.id != null) handleResponse(msg); return }
    const { method, params: p, id } = msg
    if (id != null) {
      if (pendingServerReq.has(id)) return
      const owner = resolveOwner(msg)
      if (!owner || owner.client.closed || owner.client.pendingServerReq.size >= MAX_ENTRIES) { denyUnowned(msg); return }
      pendingServerReq.set(id, { client: owner.client, threadId: isReference(p?.threadId) ? p.threadId : null, method })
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
      const rec = isRecord(p) && p.requestId != null && pendingServerReq.get(p.requestId)
      if (!rec || rec.threadId !== p.threadId) return
      pendingServerReq.delete(p.requestId)
      rec.client.pendingServerReq.delete(p.requestId)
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

  function routeOutbound(client, msg) {
    if (client.closed || closed) throw new ProtocolError('执行器连接已关闭。')
    if (!isRecord(msg) || ('method' in msg && !isToken(msg.method)) ||
        (msg.id != null && !Number.isSafeInteger(msg.id) && !isToken(msg.id))) {
      throw new ProtocolError('执行器请求消息无效。')
    }
    if (!('method' in msg)) {
      const rec = msg.id != null && pendingServerReq.get(msg.id)
      if (!rec || rec.client !== client) return
      pendingServerReq.delete(msg.id)
      client.pendingServerReq.delete(msg.id)
      writePhysical(msg)
      return
    }
    const { method, params, id } = msg
    if (id == null || client.pendingRpc.has(id)) return

    if (method === 'initialize') {
      if (initState === 'failed' || accountExpired) {
        return deliver(client, { id, error: { code: -32603, message: 'Physical connection unavailable' } })
      }
      if (initState !== 'idle' && !isDeepStrictEqual(params, initParams)) {
        return deliver(client, { id, error: { code: -32602, message: 'Incompatible initialize params' } })
      }
      if (initState === 'ready') return deliver(client, { id, result: structuredClone(initResult) })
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
    if (initState !== 'ready') return deliver(client, { id, error: { code: -32600, message: 'Not initialized' } })
    if (accountExpired && (isOpen(method) || isTurnStart(method))) {
      return deliver(client, { id, error: { code: -32001, message: 'Account changed' } })
    }

    if (method === 'thread/resume') {
      const targetId = params?.threadId
      if (!isReference(targetId)) return deliver(client, { id, error: { code: -32602, message: 'Invalid threadId' } })
      if (unloadsOverflowed || unconfirmedUnloads.has(targetId)) {
        return deliver(client, { id, error: { code: THREAD_UNLOAD_UNCONFIRMED_CODE, message: 'Thread unsubscribe not confirmed' } })
      }
      const existing = threadOwners.get(targetId)
      if ((existing && existing !== client) || pendingResumes.has(targetId)) {
        return deliver(client, { id, error: { code: -32001, message: 'Thread already attached' } })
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
        return deliver(client, { id, error: { code: -32001, message: 'Thread not owned by client' } })
      }
    } else if (method === 'turn/interrupt') {
      const targetId = params?.threadId, targetTurn = params?.turnId
      const ownsRoot = isReference(targetId) && threadOwners.get(targetId) === client
      const meta = !ownsRoot && isReference(targetId) && isReference(targetTurn) && childTurnOwners.get(threadKey(targetId, targetTurn))
      if (!ownsRoot && (!meta || meta === CONFLICT || meta.client !== client)) {
        return deliver(client, { id, error: { code: -32001, message: 'Thread or turn not owned by client' } })
      }
    }

    const physicalId = allocateId()
    if (method === 'thread/start' || method === 'thread/fork') pendingOpens.add(physicalId)
    else if (isTurnStart(method)) {
      hasTurnActivity = true
      pendingTurnStarts.set(physicalId, { client, rootThreadId: params.threadId })
      client.pendingTurns.add(physicalId)
    }
    client.pendingRpc.set(id, physicalId)
    pendingRpc.set(physicalId, { client, virtualId: id, method, params })
    writePhysical({ id: physicalId, method, params })
  }

  function finishClient(client, { sendUnsub = true, error = null, drain = false, exitCode = 0, signalCode = null } = {}) {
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
      } else if (entry.method === 'thread/start' || entry.method === 'thread/fork') {
        pendingOpens.delete(physicalId)
        clearPreAckThreadsIfIdle()
      } else if (isTurnStart(entry.method)) {
        pendingTurnStarts.delete(physicalId)
        clearPreAckTurnsIfIdle()
      }
      if (sendUnsub && isOpen(entry.method)) {
        trackTimed(abandonedOpens, physicalId, { sourceThreadId: entry.method === 'thread/fork' ? entry.params?.threadId : null })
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
    for (const [k, meta] of client.childTurns) if (childTurnOwners.get(k) === meta) childTurnOwners.delete(k)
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

  function invalidate(error, { drain = false } = {}) {
    if (closed) return closePromise ?? Promise.resolve()
    closed = true
    const exitError = error ?? new Error('执行器连接已关闭。')
    const sig = physical?.signalCode ?? null
    const code = sig ? null : (physical?.exitCode ?? (drain || error ? 1 : 0))
    physical?.removeListener?.('error', onPhysicalError)
    physical?.removeListener?.('exit', onPhysicalExit)
    physical?.stdin?.removeListener?.('error', onPhysicalError)
    reader?.return?.().catch(() => {})
    reader = null
    for (const client of [...clients]) {
      finishClient(client, { sendUnsub: false, error: drain ? null : exitError, drain, exitCode: code, signalCode: sig })
    }
    for (const m of [initWaiters, threadOwners, pendingResumes, pendingOpens, pendingTurnStarts, pendingRpc,
      pendingServerReq, rootTurnOwners, childTurnOwners, legacyChildLinks, childTurnToRoot, preAckThreads, preAckTurns, preAckResumes]) m.clear()
    clearTimed(internalReq)
    pendingUnsub.clear()
    unconfirmedUnloads.clear()
    unloadsOverflowed = false
    clearTimed(abandonedOpens)
    try { closePromise = Promise.resolve(cli?.close?.()).catch(() => {}) }
    catch { closePromise = Promise.resolve() }
    notifyClose(error)
    return closePromise
  }

  const onPhysicalError = err => invalidate(err)
  const onPhysicalExit = () => invalidate()

  function open() {
    const isClosed = closed || accountExpired
    const child = new EventEmitter()
    const stdin = new EventEmitter()
    const client = {
      child, stdout: null, closed: isClosed, stdinEnded: isClosed,
      pendingRpc: new Map(), pendingServerReq: new Set(), pendingTurns: new Set(), runningTurns: new Set(),
      awaitingCompact: 0, ownedThreads: new Set(), rootTurns: new Map(), childTurns: new Map(), legacyChildren: new Set(),
    }
    const close = () => { finishClient(client); return Promise.resolve() }
    const stdout = frameQueue(close)
    if (isClosed) stdout.destroy()
    client.stdout = stdout
    const decode = createFrameDecoder(false)
    Object.defineProperty(child, 'pid', { get: () => physical?.pid })
    Object.defineProperty(stdin, 'writable', {
      get: () => !client.closed && !closed && !client.stdinEnded && Boolean(physical?.stdin?.writable) && !physical?.stdin?.destroyed,
    })
    stdin.end = stdin.destroy = () => { client.stdinEnded = true; return stdin }
    stdin[writeFrame] = (msg, acp, cb) => {
      if (acp) {
        const err = new ProtocolError('Codex 多路复用器不支持 ACP 帧。')
        cb?.(err)
        throw err
      }
      routeOutbound(client, msg)
    }
    stdin.write = (chunk, encoding, callback) => {
      const cb = typeof encoding === 'function' ? encoding : callback
      if (client.closed || closed || client.stdinEnded) {
        const err = new ProtocolError('执行器连接已关闭。')
        if (cb) { cb(err); return false }
        throw err
      }
      try {
        for (const msg of decode(typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined) : chunk)) {
          if (client.closed || closed) break
          routeOutbound(client, msg)
        }
        cb?.()
        return true
      } catch (err) {
        if (cb) { cb(err); return false }
        throw err
      }
    }
    child.stdin = stdin
    child.stdout = stdout
    child.exitCode = isClosed ? (physical?.signalCode ? null : (physical?.exitCode ?? 0)) : null
    child.signalCode = isClosed ? (physical?.signalCode ?? null) : null
    if (!isClosed) clients.add(client)
    return { child, close }
  }

  if (!physical?.stdin || !physical?.stdout) queueMicrotask(() => invalidate(new ProtocolError('执行器管道无效。')))
  else if (physical.exitCode != null || physical.signalCode != null) queueMicrotask(() => invalidate())
  else {
    physical.on?.('error', onPhysicalError)
    physical.on?.('exit', onPhysicalExit)
    physical.stdin.on?.('error', onPhysicalError)
    reader = frames(physical.stdout, false)
    void (async () => {
      try { for await (const msg of reader) { if (closed) break; routeInbound(msg) }; invalidate() }
      catch (err) { invalidate(err) }
    })()
  }

  return { open, close: () => invalidate() }
}
