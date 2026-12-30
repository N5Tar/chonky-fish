// Isolated in-memory tests, generative property checks, and throughput benchmark for codex-multiplexer.
// No real CLI, working tree, credentials, or user home is touched.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { performance } from 'node:perf_hooks'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { DESKTOP } from '../../../../../core/contracts/spec.js'
import { createCodexMultiplexer, THREAD_UNLOAD_UNCONFIRMED_CODE } from '../codex-multiplexer.js'
import { runTurn } from '../index.js'
import { createFrameDecoder, frames, SessionTransport } from '../rpc.js'

const cwd = '/workspace/shared-project'
const helloParams = {
  clientInfo: { name: 'chonkyfish_work', title: '大肥鱼工作台', version: '1.0.0' },
  capabilities: { experimentalApi: true, requiredHumanApproval: true },
}
const helloResult = { userAgent: 'codex_app_server/0.1.0' }
const threadReply = (id, dir = cwd) => ({ cwd: dir, thread: { id, cwd: dir }, model: 'model-1' })

function makePhysical(pid = 4242) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
  })
  const sent = []
  const decode = createFrameDecoder(false)
  let closed = 0
  const waiters = []
  child.stdin.on('data', chunk => {
    for (const msg of decode(chunk)) {
      sent.push(msg)
      const waiter = waiters.findIndex(entry => entry.match(msg))
      if (waiter !== -1) waiters.splice(waiter, 1)[0].resolve(msg)
    }
  })
  function send(...msgs) {
    child.stdout.write(msgs.map(msg => JSON.stringify(msg) + '\n').join(''))
  }
  function reply(req, result) {
    send({ id: req.id, result })
  }
  function fail(req, error) {
    send({ id: req.id, error })
  }
  function waitFor(match, label = 'frame') {
    const existing = sent.find(match)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), 3000)
      timer.unref()
      waiters.push({
        match,
        resolve(msg) { clearTimeout(timer); resolve(msg) },
      })
    })
  }
  function waitNew(fromIndex, match, label = 'frame') {
    for (let i = fromIndex; i < sent.length; i++) {
      if (match(sent[i])) return Promise.resolve(sent[i])
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), 3000)
      timer.unref()
      const idx = { value: fromIndex }
      waiters.push({
        match: msg => sent.indexOf(msg) >= idx.value && match(msg),
        resolve(msg) { clearTimeout(timer); resolve(msg) },
      })
    })
  }
  const cli = {
    child,
    async close() {
      closed++
      if (child.exitCode == null && child.signalCode == null) child.exitCode = 0
      child.stdout.end()
      child.emit('exit', child.exitCode, child.signalCode)
    },
  }
  return { cli, child, sent, send, reply, fail, waitFor, waitNew, get closed() { return closed } }
}

function makeRawClient(handle) {
  const received = []
  const waiters = []
  const iter = frames(handle.child.stdout, false)
  const done = (async () => {
    for await (const msg of iter) {
      received.push(msg)
      const idx = waiters.findIndex(w => w.match(msg))
      if (idx !== -1) waiters.splice(idx, 1)[0].resolve(msg)
    }
  })()
  const write = msg => handle.child.stdin.write(JSON.stringify(msg) + '\n')
  const waitFor = (match, label = 'client frame') => {
    const existing = received.find(match)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), 3000)
      timer.unref()
      waiters.push({ match, resolve(msg) { clearTimeout(timer); resolve(msg) } })
    })
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  return { handle, received, write, waitFor, flush, done }
}

function makeSessionTurn(t, handle, options = {}) {
  const transport = options.transport ?? new SessionTransport(handle.child, 'codex')
  const controller = options.controller ?? new AbortController()
  const events = []
  const done = runTurn({
    child: handle.child,
    transport,
    cwd,
    provider: 'codex',
    text: options.text ?? '测试',
    signal: controller.signal,
    onEvent: event => events.push(event),
    ...options,
  })
  t.after(async () => {
    controller.abort()
    await handle.close()
    await done.catch(() => {})
  })
  return { transport, controller, events, done }
}

test('Concurrent SessionTransport + runTurn sessions share one physical initialize/initialized and stay isolated', async t => {
  const phys = makePhysical()
  let onCloseCount = 0
  const mux = createCodexMultiplexer(phys.cli, { onClose: () => { onCloseCount++ } })
  t.after(() => mux.close())

  const hA = mux.open()
  const hB = mux.open()
  assert.equal(hA.child.pid, 4242)
  assert.equal(hB.child.pid, 4242)

  const approvals = { a: [], b: [] }
  const turnA = makeSessionTurn(t, hA, {
    text: 'task A',
    approve(q) { approvals.a.push(q); return 'accept' },
  })
  const turnB = makeSessionTurn(t, hB, {
    text: 'task B',
    approve(q) { approvals.b.push(q); return 'decline' },
  })

  const initReq = await phys.waitFor(m => m.method === 'initialize')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(phys.sent.filter(m => m.method === 'initialize').length, 1)
  phys.reply(initReq, helloResult)

  await phys.waitFor(m => m.method === 'initialized')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(phys.sent.filter(m => m.method === 'initialized').length, 1)

  // Both threads start concurrently with colliding virtual RPC ids (both use id=2).
  await phys.waitFor(() => phys.sent.filter(m => m.method === 'thread/start').length === 2)
  const [start1, start2] = phys.sent.filter(m => m.method === 'thread/start')
  assert.notEqual(start1.id, start2.id)
  // Reply out of order: second request gets thread-B first.
  phys.reply(start2, threadReply('thread-B'))
  phys.reply(start1, threadReply('thread-A'))

  await phys.waitFor(() => phys.sent.filter(m => m.method === 'turn/start').length === 2)
  const promptA = phys.sent.find(m => m.method === 'turn/start' && m.params.threadId === 'thread-A')
  const promptB = phys.sent.find(m => m.method === 'turn/start' && m.params.threadId === 'thread-B')
  assert.ok(promptA && promptB)

  // Child turn/started + child item + child turn/completed arrive BEFORE turn/start ACK (v2 race).
  phys.send(
    { method: 'turn/started', params: { threadId: 'child-A', turn: { id: 'ca-1', rootTurnId: 'turn-A', status: 'inProgress' } } },
    { method: 'item/completed', params: { threadId: 'child-A', turnId: 'ca-1', item: { id: 'm1', type: 'agentMessage', text: 'A-child-ok' } } },
    { method: 'turn/completed', params: { threadId: 'child-A', turn: { id: 'ca-1', rootTurnId: 'turn-A', status: 'completed', items: [] } } },
    { method: 'item/completed', params: { threadId: 'thread-A', turnId: 'turn-A', item: { id: 'sp-a', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-A', agentPath: '/root/a' } } },
  )
  // Reply to turn/start for both.
  phys.reply(promptB, { turn: { id: 'turn-B' } })
  phys.reply(promptA, { turn: { id: 'turn-A' } })

  // Interleaved deltas, unscoped noise, and separate approvals on A and B.
  phys.send(
    { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 50 } } } },
    { method: 'unknown/global', params: { text: 'noise' } },
    {},
    { method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-A', itemId: 'a1', delta: 'ALPHA' } },
    { method: 'item/agentMessage/delta', params: { threadId: 'thread-B', turnId: 'turn-B', itemId: 'b1', delta: 'BETA' } },
    { id: 77, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-A', turnId: 'turn-A', itemId: 'cmdA', command: 'echo A' } },
    { id: 78, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-B', turnId: 'turn-B', itemId: 'cmdB', command: 'echo B' } },
    { id: 79, method: 'mcpServer/elicitation/request', params: { threadId: 'stranger', serverName: 'x', mode: 'form', message: 'nope', requestedSchema: { type: 'object', properties: {} } } },
    { id: 80, method: 'mcpServer/elicitation/request', params: { threadId: 'stranger', serverName: 'cua_repl', mode: 'form', message: 'nope', requestedSchema: { type: 'object', properties: {} } } },
    { method: 'turn/completed', params: { threadId: 'thread-A', turnId: 'turn-A', turn: { id: 'turn-A', status: 'completed' } } },
    { method: 'turn/completed', params: { threadId: 'thread-B', turnId: 'turn-B', turn: { id: 'turn-B', status: 'completed' } } },
  )

  const replyA = await phys.waitFor(m => m.id === 77 && !m.method)
  const replyB = await phys.waitFor(m => m.id === 78 && !m.method)
  const replyStranger = await phys.waitFor(m => m.id === 79 && !m.method)
  const replyComputer = await phys.waitFor(m => m.id === 80 && !m.method)
  assert.deepEqual(replyA.result, { decision: 'accept' })
  assert.deepEqual(replyB.result, { decision: 'decline' })
  assert.deepEqual(replyStranger.result, { action: 'decline', content: null })
  assert.deepEqual(replyComputer.result, { action: 'cancel' })

  const [resA, resB] = await Promise.all([turnA.done, turnB.done])
  assert.equal(resA.status, 'completed')
  assert.equal(resB.status, 'completed')
  assert.equal(resA.sessionId, 'thread-A')
  assert.equal(resB.sessionId, 'thread-B')
  assert.deepEqual(turnA.events.filter(e => e.type === 'delta').map(e => e.text), ['ALPHA'])
  assert.deepEqual(turnB.events.filter(e => e.type === 'delta').map(e => e.text), ['BETA'])
  assert.deepEqual(turnA.events.filter(e => e.type === 'agent' && e.message).map(e => e.message.text), ['A-child-ok'])
  assert.equal(turnB.events.filter(e => e.type === 'agent').length, 0)
  assert.equal(approvals.a.length, 1)
  assert.equal(approvals.b.length, 1)
  assert.match(approvals.a[0].detail, /echo A/)
  assert.match(approvals.b[0].detail, /echo B/)

  // Warm reuse on A (no second initialize or thread/start) while closing B sends only thread/unsubscribe(thread-B).
  const beforeIdx = phys.sent.length
  await hB.close()
  await hB.close() // idempotent
  const unsub = await phys.waitNew(beforeIdx, m => m.method === 'thread/unsubscribe')
  assert.deepEqual(unsub.params, { threadId: 'thread-B' })
  assert.equal(phys.sent.filter(m => m.method === 'thread/unsubscribe').length, 1)
  assert.equal(onCloseCount, 0)
  assert.equal(phys.closed, 0)

  const turnA2 = makeSessionTurn(t, hA, { transport: turnA.transport, text: 'task A2' })
  const promptA2 = await phys.waitNew(beforeIdx, m => m.method === 'turn/start' && m.params.threadId === 'thread-A')
  phys.reply(promptA2, { turn: { id: 'turn-A2' } })
  phys.send(
    { method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-A2', itemId: 'a2', delta: 'WARM' } },
    { method: 'turn/completed', params: { threadId: 'thread-A', turnId: 'turn-A2', turn: { id: 'turn-A2', status: 'completed' } } },
  )
  assert.equal((await turnA2.done).status, 'completed')
  assert.deepEqual(turnA2.events.filter(e => e.type === 'delta').map(e => e.text), ['WARM'])
  assert.equal(phys.sent.filter(m => m.method === 'initialize').length, 1)
  assert.equal(phys.sent.filter(m => m.method === 'initialized').length, 1)
})

test('Raw JSONL child.stdin/stdout works with split UTF-8, coalesced frames, and pre-ACK thread/start/resume/fork events', async t => {
  const phys = makePhysical()
  const mux = createCodexMultiplexer(phys.cli)
  t.after(() => mux.close())

  const a = makeRawClient(mux.open())
  const b = makeRawClient(mux.open())

  // Split multibyte UTF-8 across two raw writes into virtual stdin.
  const initRaw = Buffer.from(JSON.stringify({ id: 1, method: 'initialize', params: helloParams }) + '\n')
  const cut = initRaw.indexOf('大') + 1
  a.handle.child.stdin.write(initRaw.subarray(0, cut))
  a.handle.child.stdin.write(initRaw.subarray(cut))
  const physInit = await phys.waitFor(m => m.method === 'initialize')

  // Initiator A closes before initialize ACK while B waits on the same physical initialize!
  b.write({ id: 5, method: 'initialize', params: helloParams })
  await a.flush()
  await a.handle.close()
  assert.equal(phys.sent.filter(m => m.method === 'initialize').length, 1)
  phys.reply(physInit, helloResult)
  const bInit = await b.waitFor(m => m.id === 5)
  assert.deepEqual(bInit.result, helloResult)
  assert.equal(phys.sent.filter(m => m.method === 'initialized').length, 1)

  // Incompatible initialize params rejected without sending a second physical initialize.
  const bad = makeRawClient(mux.open())
  bad.write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'other' }, capabilities: {} } })
  const badReply = await bad.waitFor(m => m.id === 1)
  assert.equal(badReply.error.code, -32602)
  assert.equal(phys.sent.filter(m => m.method === 'initialize').length, 1)
  await bad.handle.close()

  // Concurrent thread/start + thread/fork with pre-ACK events flushed strictly to matching ACK owners.
  const c = makeRawClient(mux.open())
  c.write({ id: 1, method: 'initialize', params: helloParams })
  await c.waitFor(m => m.id === 1)
  // Extra initialized notifications are swallowed.
  b.write({ method: 'initialized', params: {} })
  c.write({ method: 'initialized', params: {} })

  b.write({ id: 2, method: 'thread/start', params: { cwd, config: { model_provider: 'custom' } } })
  c.write({ id: 2, method: 'thread/fork', params: { threadId: 'src-1', cwd } })
  await phys.waitFor(() => phys.sent.filter(m => m.method === 'thread/start' || m.method === 'thread/fork').length === 2)
  const bStart = phys.sent.find(m => m.method === 'thread/start')
  const cFork = phys.sent.find(m => m.method === 'thread/fork')
  assert.deepEqual(bStart.params.config, { model_provider: 'custom' })

  // Pre-ACK notifications for both new threads + noise for src-1.
  phys.send(
    { method: 'thread/started', params: { thread: { id: 'new-C' } } },
    { method: 'thread/status/changed', params: { threadId: 'new-C', status: 'idle' } },
    { method: 'thread/started', params: { thread: { id: 'new-B' } } },
    { method: 'item/completed', params: { threadId: 'src-1', item: { id: 'x' } } },
  )
  // Reply out of order.
  phys.reply(cFork, threadReply('new-C'))
  phys.reply(bStart, threadReply('new-B'))

  await b.waitFor(m => m.method === 'thread/started' && m.params.thread.id === 'new-B')
  await c.waitFor(m => m.method === 'thread/status/changed' && m.params.threadId === 'new-C')
  assert.equal(b.received.some(m => JSON.stringify(m).includes('new-C') || JSON.stringify(m).includes('src-1')), false)
  assert.equal(c.received.some(m => JSON.stringify(m).includes('new-B') || JSON.stringify(m).includes('src-1')), false)

  // Conflict: C cannot resume B's thread-B, and B cannot hijack via fork returning thread-B.
  c.write({ id: 9, method: 'thread/resume', params: { threadId: 'new-B' } })
  const conflictResume = await c.waitFor(m => m.id === 9)
  assert.equal(conflictResume.error.code, -32001)

  const d = makeRawClient(mux.open())
  d.write({ id: 1, method: 'initialize', params: helloParams })
  await d.waitFor(m => m.id === 1)
  d.write({ id: 2, method: 'thread/fork', params: { threadId: 'new-B', cwd } })
  const dFork = await phys.waitFor(m => m.method === 'thread/fork' && m.params.threadId === 'new-B')
  phys.reply(dFork, threadReply('new-B')) // server fails to create distinct thread
  await d.waitFor(m => m.id === 2)
  // B still owns new-B; D must not be able to start a turn on new-B.
  d.write({ id: 3, method: 'turn/start', params: { threadId: 'new-B', input: [] } })
  const dTurnErr = await d.waitFor(m => m.id === 3)
  assert.equal(dTurnErr.error.code, -32001)

  // Pre-ACK thread/resume buffering waits for confirmed thread/unsubscribe first.
  await b.handle.close()
  const bUnsub = await phys.waitFor(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'new-B')

  const e = makeRawClient(mux.open())
  e.write({ id: 1, method: 'initialize', params: helloParams })
  await e.waitFor(m => m.id === 1)
  e.write({ id: 2, method: 'thread/resume', params: { threadId: 'new-B' } })
  await e.flush()
  assert.equal(phys.sent.some(m => m.method === 'thread/resume' && m.params.threadId === 'new-B'), false)
  phys.reply(bUnsub, { status: 'unsubscribed' })
  const eResume = await phys.waitFor(m => m.method === 'thread/resume' && m.params.threadId === 'new-B')
  phys.send({ method: 'thread/status/changed', params: { threadId: 'new-B', status: 'active' } })
  phys.reply(eResume, threadReply('new-B'))
  await e.waitFor(m => m.method === 'thread/status/changed' && m.params.threadId === 'new-B')

  // Abandoned thread/start sends unsubscribe when late ACK arrives.
  const f = makeRawClient(mux.open())
  f.write({ id: 1, method: 'initialize', params: helloParams })
  await f.waitFor(m => m.id === 1)
  f.write({ id: 2, method: 'thread/start', params: { cwd } })
  const fStart = await phys.waitFor(m => m.id > bStart.id && m.method === 'thread/start')
  await f.handle.close()
  phys.reply(fStart, threadReply('orphan-T'))
  await phys.waitFor(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'orphan-T')

  // Abandoned thread/resume must NOT unsubscribe a thread reclaimed by a new owner.
  const g = makeRawClient(mux.open())
  g.write({ id: 1, method: 'initialize', params: helloParams })
  await g.waitFor(m => m.id === 1)
  g.write({ id: 2, method: 'thread/resume', params: { threadId: 'reclaimed-T' } })
  const gResume = await phys.waitFor(m => m.method === 'thread/resume' && m.params.threadId === 'reclaimed-T')
  await g.handle.close()
  const h = makeRawClient(mux.open())
  h.write({ id: 1, method: 'initialize', params: helloParams })
  await h.waitFor(m => m.id === 1)
  h.write({ id: 2, method: 'thread/resume', params: { threadId: 'reclaimed-T' } })
  const hResume = await phys.waitFor(m => m.id !== gResume.id && m.method === 'thread/resume' && m.params.threadId === 'reclaimed-T')
  phys.reply(hResume, threadReply('reclaimed-T'))
  await h.waitFor(m => m.id === 2)
  const unsubBefore = phys.sent.filter(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'reclaimed-T').length
  phys.reply(gResume, threadReply('reclaimed-T'))
  await h.flush()
  assert.equal(phys.sent.filter(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'reclaimed-T').length, unsubBefore)

  await Promise.all([c.handle.close(), d.handle.close(), e.handle.close(), h.handle.close()])
})

test('Initialize error/invalid result delivers exact error once, never replays, and invalidates physical mux', async t => {
  for (const mode of ['error', 'invalid']) {
    const phys = makePhysical()
    let onCloseCount = 0
    const mux = createCodexMultiplexer(phys.cli, { onClose: () => { onCloseCount++ } })
    const a = makeRawClient(mux.open())
    const b = makeRawClient(mux.open())
    a.write({ id: 1, method: 'initialize', params: helloParams })
    b.write({ id: 2, method: 'initialize', params: helloParams })
    const req = await phys.waitFor(m => m.method === 'initialize')
    if (mode === 'error') phys.fail(req, { code: -32000, message: 'auth denied' })
    else phys.reply(req, 'not-an-object')
    const [rA, rB] = await Promise.all([a.waitFor(m => m.id === 1), b.waitFor(m => m.id === 2)])
    if (mode === 'error') {
      assert.deepEqual(rA.error, { code: -32000, message: 'auth denied' })
      assert.deepEqual(rB.error, { code: -32000, message: 'auth denied' })
    } else {
      assert.equal(rA.result, 'not-an-object')
      assert.equal(rB.result, 'not-an-object')
    }
    assert.equal(phys.sent.filter(m => m.method === 'initialize').length, 1)
    assert.equal(phys.sent.filter(m => m.method === 'initialized').length, 0)
    assert.equal(onCloseCount, 1)
    assert.equal(phys.closed, 1)
    const late = mux.open()
    assert.equal(late.child.stdin.writable, false)
    assert.equal(late.child.stdout.readableEnded, true)
    assert.notEqual(late.child.exitCode, null)
    await late.close()
    await mux.close()
    assert.equal(onCloseCount, 1)
    assert.equal(phys.closed, 1)
  }
})

test('Legacy v1 children, retained child conflicts, serverRequest/resolved, duplicate ids, spoofed replies, and child interrupt', async t => {
  const phys = makePhysical()
  const mux = createCodexMultiplexer(phys.cli)
  t.after(() => mux.close())

  const a = makeRawClient(mux.open())
  const b = makeRawClient(mux.open())
  for (const c of [a, b]) {
    c.write({ id: 1, method: 'initialize', params: helloParams })
    if (c === a) phys.reply(await phys.waitFor(m => m.method === 'initialize'), helloResult)
    await c.waitFor(m => m.id === 1)
    c.write({ id: 2, method: 'thread/start', params: { cwd } })
  }
  await phys.waitFor(() => phys.sent.filter(m => m.method === 'thread/start').length === 2)
  const [sA, sB] = phys.sent.filter(m => m.method === 'thread/start')
  phys.reply(sA, threadReply('PA'))
  phys.reply(sB, threadReply('PB'))
  await Promise.all([a.waitFor(m => m.id === 2), b.waitFor(m => m.id === 2)])

  // Legacy v1 child linked to PA before turn/start ACK (run-protocol.mjs:488-491 pattern).
  a.write({ id: 3, method: 'turn/start', params: { threadId: 'PA', input: [] } })
  const tA = await phys.waitFor(m => m.method === 'turn/start' && m.params.threadId === 'PA')
  phys.send(
    { method: 'item/started', params: { threadId: 'PA', turnId: 'rA', item: { id: 'sp', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['kid'] } } },
    { method: 'thread/started', params: { thread: { id: 'kid', parentThreadId: 'PA', agentNickname: 'Sage' } } },
    { method: 'turn/started', params: { threadId: 'kid', turn: { id: 'kid-1' } } },
  )
  phys.reply(tA, { turn: { id: 'rA' } })
  await a.waitFor(m => m.method === 'turn/started' && m.params.threadId === 'kid')
  assert.equal(b.received.some(m => m.params?.threadId === 'kid' || m.params?.thread?.id === 'kid'), false)

  // Server approval for kid routes to A; duplicate live id=50 does NOT overwrite or cross-talk; B cannot spoof reply.
  phys.send(
    { id: 50, method: 'item/commandExecution/requestApproval', params: { threadId: 'kid', turnId: 'kid-1', itemId: 's1', command: 'ls' } },
    { id: 50, method: 'item/commandExecution/requestApproval', params: { threadId: 'PB', turnId: 'rB', itemId: 's2', command: 'rm' } },
  )
  await a.waitFor(m => m.id === 50)
  await a.flush()
  assert.equal(b.received.some(m => m.id === 50), false)
  b.write({ id: 50, result: { decision: 'accept' } })
  await a.flush()
  assert.equal(phys.sent.some(m => m.id === 50 && !m.method), false)
  a.write({ id: 50, result: { decision: 'decline' } })
  assert.deepEqual((await phys.waitFor(m => m.id === 50 && !m.method)).result, { decision: 'decline' })

  // Duplicate response from A is dropped.
  a.write({ id: 50, result: { decision: 'accept' } })
  await a.flush()
  assert.equal(phys.sent.filter(m => m.id === 50 && !m.method).length, 1)

  // Owned child turn/interrupt succeeds for A, fails for B.
  b.write({ id: 4, method: 'turn/interrupt', params: { threadId: 'kid', turnId: 'kid-1' } })
  assert.equal((await b.waitFor(m => m.id === 4)).error.code, -32001)
  a.write({ id: 4, method: 'turn/interrupt', params: { threadId: 'kid', turnId: 'kid-1' } })
  const intr = await phys.waitFor(m => m.method === 'turn/interrupt' && m.params.threadId === 'kid')
  phys.reply(intr, {})
  await a.waitFor(m => m.id === 4)

  // Mismatched serverRequest/resolved does not cancel A's request; matching one does.
  phys.send({ id: 51, method: 'item/tool/call', params: { threadId: 'PA', turnId: 'rA', callId: 'c1', tool: 'browser' } })
  await a.waitFor(m => m.id === 51)
  phys.send({ method: 'serverRequest/resolved', params: { threadId: 'PB', requestId: 51 } })
  await a.flush()
  assert.equal(a.received.some(m => m.method === 'serverRequest/resolved'), false)
  phys.send({ method: 'serverRequest/resolved', params: { threadId: 'PA', requestId: 51 } })
  await a.waitFor(m => m.method === 'serverRequest/resolved')
  // Late reply after resolved is dropped.
  a.write({ id: 51, result: { success: true } })
  await a.flush()
  assert.equal(phys.sent.some(m => m.id === 51 && !m.method), false)

  // Cross-parent conflict on 'kid' disables ambiguous rootless routing and null-turnId MCP elicitation, while rootTurnId stays exact!
  b.write({ id: 3, method: 'turn/start', params: { threadId: 'PB', input: [] } })
  const tB = await phys.waitFor(m => m.method === 'turn/start' && m.params.threadId === 'PB')
  phys.reply(tB, { turn: { id: 'rB' } })
  await b.waitFor(m => m.id === 3)
  phys.send(
    { method: 'item/completed', params: { threadId: 'PB', turnId: 'rB', item: { id: 'sp2', type: 'subAgentActivity', kind: 'started', agentThreadId: 'kid' } } },
    { id: 52, method: 'mcpServer/elicitation/request', params: { threadId: 'kid', turnId: null, serverName: 's', mode: 'form', message: 'ambiguous', requestedSchema: { type: 'object', properties: {} } } },
    { method: 'turn/started', params: { threadId: 'kid', turn: { id: 'kid-b', rootTurnId: 'rB' } } },
  )
  const amb = await phys.waitFor(m => m.id === 52 && !m.method)
  assert.deepEqual(amb.result, { action: 'decline', content: null })
  await b.waitFor(m => m.method === 'turn/started' && m.params.turn.id === 'kid-b')
  assert.equal(a.received.some(m => m.params?.turn?.id === 'kid-b'), false)

  // Unanswered server request on A is safely cancelled when A closes, leaving B alive.
  phys.send({ id: 53, method: 'item/commandExecution/requestApproval', params: { threadId: 'PA', turnId: 'rA', itemId: 's3', command: 'sleep' } })
  await a.waitFor(m => m.id === 53)
  await a.handle.close()
  assert.deepEqual((await phys.waitFor(m => m.id === 53 && !m.method)).result, { decision: 'decline' })
  // thread/closed removes ownership so subsequent close does not send redundant unsubscribe.
  phys.send({ method: 'thread/closed', params: { threadId: 'PB' } })
  await b.waitFor(m => m.method === 'thread/closed')
  await b.handle.close()
  assert.equal(phys.sent.some(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'PB'), false)
})

test('Compact pairing, stalled-client overflow isolation, oversized outbound error, and physical faults', async t => {
  // 1. Compact pairing + stalled client overflow closes only the stalled client.
  const phys = makePhysical()
  const mux = createCodexMultiplexer(phys.cli)
  const healthy = mux.open()
  const stalled = mux.open()
  const hTurn = makeSessionTurn(t, healthy, { sessionId: 'H', text: '/compact' })
  const sClient = makeRawClient(stalled)
  // Drain nothing from stalled raw iterator by pausing via a direct handle instead.
  await sClient.handle.close()
  const stalled2 = mux.open()

  const init = await phys.waitFor(m => m.method === 'initialize')
  phys.reply(init, helloResult)
  const hResume = await phys.waitFor(m => m.method === 'thread/resume' && m.params.threadId === 'H')
  phys.reply(hResume, threadReply('H'))
  const compact = await phys.waitFor(m => m.method === 'thread/compact/start')
  // Pair turn/started BEFORE compact ACK.
  phys.send({ method: 'turn/started', params: { threadId: 'H', turn: { id: 'ct-1' } } })
  phys.reply(compact, {})
  // Resume a thread for stalled2 and flood past maxFrameBytes without reading.
  stalled2.child.stdin.write(JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 'S' } }) + '\n')
  const sResume = await phys.waitFor(m => m.method === 'thread/resume' && m.params.threadId === 'S')
  phys.reply(sResume, threadReply('S'))
  await new Promise(resolve => setImmediate(resolve))
  const bigChunk = 'x'.repeat(2 * 1024 * 1024)
  for (let i = 0; i < 6; i++) {
    phys.send({ method: 'item/agentMessage/delta', params: { threadId: 'S', itemId: 'd', delta: bigChunk } })
  }
  await phys.waitFor(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'S')
  assert.notEqual(stalled2.child.exitCode, null)
  assert.equal(healthy.child.exitCode, null)

  // Oversized outbound frame throws synchronously without killing healthy mux.
  assert.throws(() => healthy.child.stdin.write(JSON.stringify({ id: 99, method: 'thread/read', params: { pad: 'z'.repeat(DESKTOP.work.maxFrameBytes + 10) } }) + '\n'))
  phys.send({ method: 'turn/completed', params: { threadId: 'H', turnId: 'ct-1', turn: { id: 'ct-1', status: 'completed' } } })
  assert.equal((await hTurn.done).status, 'completed')
  await mux.close()

  // Verify config/read allowed after init without leaking or retaining response,
  // unsubscribe unconfirmed returns THREAD_UNLOAD_UNCONFIRMED_CODE without killing siblings,
  // and account/updated invalidation (ignoring initial handshake notice).
  {
    const phys = makePhysical()
    let onCloseCount = 0
    const mux = createCodexMultiplexer(phys.cli, { onClose: () => { onCloseCount++ } })
    const a = makeRawClient(mux.open())
    const b = makeRawClient(mux.open())
    a.write({ id: 1, method: 'initialize', params: helloParams })
    phys.reply(await phys.waitFor(m => m.method === 'initialize'), helloResult)
    await a.waitFor(m => m.id === 1)
    // Initial handshake account/updated does NOT kill the fresh connection.
    phys.send({ method: 'account/updated', params: { authMode: 'chatgpt' } })
    b.write({ id: 1, method: 'initialize', params: helloParams })
    await b.waitFor(m => m.id === 1)
    assert.equal(onCloseCount, 0)

    // config/read allowed before thread/start; response stays isolated to requester.
    a.write({ id: 2, method: 'config/read', params: {} })
    const cfgReq = await phys.waitFor(m => m.method === 'config/read')
    phys.reply(cfgReq, { config: { secret: 'CANARY_SECRET_TOKEN' } })
    const cfgReply = await a.waitFor(m => m.id === 2)
    assert.equal(cfgReply.result.config.secret, 'CANARY_SECRET_TOKEN')
    await b.flush()
    assert.equal(b.received.some(m => JSON.stringify(m).includes('CANARY_SECRET_TOKEN')), false)

    // Start threads on A and B.
    a.write({ id: 3, method: 'thread/start', params: { cwd } })
    b.write({ id: 3, method: 'thread/start', params: { cwd } })
    await phys.waitFor(() => phys.sent.filter(m => m.method === 'thread/start').length === 2)
    const [sa, sb] = phys.sent.filter(m => m.method === 'thread/start')
    phys.reply(sa, threadReply('TA'))
    phys.reply(sb, threadReply('TB'))
    await Promise.all([a.waitFor(m => m.id === 3), b.waitFor(m => m.id === 3)])

    // Unconfirmed unsubscribe (status !== unsubscribed / error / missing status) blocks resume with -32002 without killing B.
    await a.handle.close()
    const unsubA = await phys.waitFor(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'TA')
    const c = makeRawClient(mux.open())
    c.write({ id: 1, method: 'initialize', params: helloParams })
    await c.waitFor(m => m.id === 1)
    c.write({ id: 2, method: 'thread/resume', params: { threadId: 'TA' } })
    await c.flush()
    assert.equal(phys.sent.some(m => m.method === 'thread/resume' && m.params.threadId === 'TA'), false)
    phys.reply(unsubA, { status: 'stillSubscribed' })
    assert.equal((await c.waitFor(m => m.id === 2)).error.code, THREAD_UNLOAD_UNCONFIRMED_CODE)
    assert.equal(phys.sent.some(m => m.method === 'thread/resume' && m.params.threadId === 'TA'), false)
    // Subsequent resume stays blocked until thread/closed confirms unload.
    c.write({ id: 3, method: 'thread/resume', params: { threadId: 'TA' } })
    assert.equal((await c.waitFor(m => m.id === 3)).error.code, THREAD_UNLOAD_UNCONFIRMED_CODE)
    // B is completely unaffected!
    b.write({ id: 4, method: 'turn/start', params: { threadId: 'TB', input: [] } })
    const tbStart = await phys.waitFor(m => m.method === 'turn/start' && m.params.threadId === 'TB')
    phys.reply(tbStart, { turn: { id: 'tb-1' } })
    await b.waitFor(m => m.id === 4)
    // thread/closed confirms unload so TA can be resumed again.
    phys.send({ method: 'thread/closed', params: { threadId: 'TA' } })
    await c.flush()
    c.write({ id: 4, method: 'thread/resume', params: { threadId: 'TA' } })
    const taResume = await phys.waitFor(m => m.method === 'thread/resume' && m.params.threadId === 'TA')
    phys.reply(taResume, threadReply('TA'))
    await c.waitFor(m => m.id === 4)

    // account/updated during active turn on B fires onClose immediately, blocks new open/turns, lets B finish, then closes physical!
    phys.send({ method: 'account/updated', params: { authMode: 'apiKey' } })
    await b.flush()
    assert.equal(onCloseCount, 1)
    assert.equal(phys.closed, 0)
    const lateOpen = mux.open()
    assert.equal(lateOpen.child.stdin.writable, false)
    c.write({ id: 5, method: 'turn/start', params: { threadId: 'TA', input: [] } })
    assert.equal((await c.waitFor(m => m.id === 5)).error.code, -32001)
    phys.send({ method: 'turn/completed', params: { threadId: 'TB', turnId: 'tb-1', turn: { id: 'tb-1', status: 'completed' } } })
    await b.waitFor(m => m.method === 'turn/completed')
    assert.equal(phys.closed, 1)
    assert.equal(onCloseCount, 1)
    await mux.close()
  }

  // Verify notSubscribed is treated as unconfirmed (-32002), notLoaded is confirmed,
  // and onRetire prevents premature invalidation during active and post-turn background drain.
  {
    const phys = makePhysical()
    let onCloseCount = 0, onRetireCount = 0
    const mux = createCodexMultiplexer(phys.cli, {
      onClose: () => { onCloseCount++ },
      onRetire: () => { onRetireCount++ },
    })
    const a = makeRawClient(mux.open())
    const b = makeRawClient(mux.open())
    a.write({ id: 1, method: 'initialize', params: helloParams })
    phys.reply(await phys.waitFor(m => m.method === 'initialize'), helloResult)
    await a.waitFor(m => m.id === 1)
    b.write({ id: 1, method: 'initialize', params: helloParams })
    await b.waitFor(m => m.id === 1)
    a.write({ id: 2, method: 'thread/start', params: { cwd } })
    b.write({ id: 2, method: 'thread/start', params: { cwd } })
    await phys.waitFor(() => phys.sent.filter(m => m.method === 'thread/start').length === 2)
    const [sa, sb] = phys.sent.filter(m => m.method === 'thread/start')
    phys.reply(sa, threadReply('TA'))
    phys.reply(sb, threadReply('TB'))
    await Promise.all([a.waitFor(m => m.id === 2), b.waitFor(m => m.id === 2)])

    // notSubscribed does not prove unload -> -32002; notLoaded does prove unload.
    await a.handle.close()
    const unsubA = await phys.waitFor(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'TA')
    const c = makeRawClient(mux.open())
    c.write({ id: 1, method: 'initialize', params: helloParams })
    await c.waitFor(m => m.id === 1)
    c.write({ id: 2, method: 'thread/resume', params: { threadId: 'TA' } })
    await c.flush()
    phys.reply(unsubA, { status: 'notSubscribed' })
    assert.equal((await c.waitFor(m => m.id === 2)).error.code, THREAD_UNLOAD_UNCONFIRMED_CODE)
    assert.equal(phys.sent.some(m => m.method === 'thread/resume' && m.params.threadId === 'TA'), false)
    assert.equal(b.handle.child.exitCode, null)
    await c.handle.close()

    const d = makeRawClient(mux.open())
    d.write({ id: 1, method: 'initialize', params: helloParams })
    await d.waitFor(m => m.id === 1)
    d.write({ id: 2, method: 'thread/start', params: { cwd } })
    const sd = await phys.waitFor(m => m.method === 'thread/start' && m.id !== sa.id && m.id !== sb.id)
    phys.reply(sd, threadReply('TD'))
    await d.waitFor(m => m.id === 2)
    await d.handle.close()
    const unsubD = await phys.waitFor(m => m.method === 'thread/unsubscribe' && m.params.threadId === 'TD')
    phys.reply(unsubD, { status: 'notLoaded' })
    const e = makeRawClient(mux.open())
    e.write({ id: 1, method: 'initialize', params: helloParams })
    await e.waitFor(m => m.id === 1)
    e.write({ id: 2, method: 'thread/resume', params: { threadId: 'TD' } })
    const re = await phys.waitFor(m => m.method === 'thread/resume' && m.params.threadId === 'TD')
    phys.reply(re, threadReply('TD'))
    await e.waitFor(m => m.id === 2)

    // account/updated during active turn invokes onRetire (not onClose), keeps mux alive after last turn/completed.
    b.write({ id: 3, method: 'turn/start', params: { threadId: 'TB', input: [] } })
    phys.reply(await phys.waitFor(m => m.method === 'turn/start' && m.params.threadId === 'TB'), { turn: { id: 'tb-1' } })
    await b.waitFor(m => m.id === 3)
    phys.send({ method: 'account/updated', params: { authMode: 'apiKey' } })
    await b.flush()
    assert.equal(onRetireCount, 1)
    assert.equal(onCloseCount, 0)
    assert.equal(phys.closed, 0)
    assert.equal(mux.open().child.stdin.writable, false)
    e.write({ id: 3, method: 'turn/start', params: { threadId: 'TD', input: [] } })
    assert.equal((await e.waitFor(m => m.id === 3)).error.code, -32001)
    // Repeated account/updated does not double-fire onRetire.
    phys.send({ method: 'account/updated', params: { authMode: 'chatgpt' } })
    // Last turn completes; mux MUST stay open so trailing/background frames are still delivered until pool closes it.
    phys.send(
      { method: 'turn/completed', params: { threadId: 'TB', turnId: 'tb-1', turn: { id: 'tb-1', status: 'completed' } } },
      { method: 'item/completed', params: { threadId: 'TB', turnId: 'tb-1', item: { id: 'bg-1', type: 'agentMessage', text: 'bg-tail' } } },
    )
    await b.waitFor(m => m.method === 'item/completed' && m.params.item?.id === 'bg-1')
    assert.equal(onRetireCount, 1)
    assert.equal(onCloseCount, 0)
    assert.equal(phys.closed, 0)
    assert.equal(b.handle.child.exitCode, null)
    // Physical close still fires onClose once.
    await mux.close()
    assert.equal(onCloseCount, 1)
    assert.equal(phys.closed, 1)
  }

  // Verify idle account/updated invalidates immediately.
  {
    const phys = makePhysical()
    let onCloseCount = 0
    const mux = createCodexMultiplexer(phys.cli, { onClose: () => { onCloseCount++ } })
    const a = makeRawClient(mux.open())
    a.write({ id: 1, method: 'initialize', params: helloParams })
    phys.reply(await phys.waitFor(m => m.method === 'initialize'), helloResult)
    await a.waitFor(m => m.id === 1)
    a.write({ id: 2, method: 'thread/start', params: { cwd } })
    phys.reply(await phys.waitFor(m => m.method === 'thread/start'), threadReply('TI'))
    await a.waitFor(m => m.id === 2)
    a.write({ id: 3, method: 'turn/start', params: { threadId: 'TI', input: [] } })
    phys.reply(await phys.waitFor(m => m.method === 'turn/start'), { turn: { id: 'ti-1' } })
    await a.waitFor(m => m.id === 3)
    phys.send({ method: 'turn/completed', params: { threadId: 'TI', turnId: 'ti-1', turn: { id: 'ti-1', status: 'completed' } } })
    await a.waitFor(m => m.method === 'turn/completed')
    phys.send({ method: 'account/updated', params: { authMode: 'apiKey' } })
    await a.done
    assert.equal(onCloseCount, 1)
    assert.equal(phys.closed, 1)
  }

  // 2. Physical faults: bad UTF-8, oversized frame, stdin error, and blocked approval wake-up.
  for (const fault of ['utf8', 'json', 'oversized', 'stdin', 'exit', 'close']) {
    const p = makePhysical()
    let closes = 0
    const m = createCodexMultiplexer(p.cli, { onClose: () => { closes++ } })
    const h = m.open()
    const approvalStarted = Promise.withResolvers()
    const turn = makeSessionTurn(t, h, {
      approve() {
        approvalStarted.resolve()
        return new Promise(() => {}) // never resolves
      },
    })
    p.reply(await p.waitFor(x => x.method === 'initialize'), helloResult)
    p.reply(await p.waitFor(x => x.method === 'thread/start'), threadReply('FT'))
    const ts = await p.waitFor(x => x.method === 'turn/start')
    p.reply(ts, { turn: { id: 'ft-1' } })
    p.send({ id: 9, method: 'item/commandExecution/requestApproval', params: { threadId: 'FT', turnId: 'ft-1', itemId: 'i1', command: 'wait' } })
    await approvalStarted.promise
    const sentBefore = p.sent.length
    if (fault === 'utf8') p.child.stdout.write(Buffer.from([0xff, 0x0a]))
    else if (fault === 'json') p.child.stdout.write('{broken\n')
    else if (fault === 'oversized') p.child.stdout.write(Buffer.alloc(DESKTOP.work.maxFrameBytes + 1, 0x61))
    else if (fault === 'stdin') p.child.stdin.emit('error', new Error('EPIPE'))
    else if (fault === 'exit') { p.child.exitCode = 1; p.child.emit('exit', 1, null) }
    else await m.close()
    const result = await turn.done
    assert.equal(result.status, 'unknown', fault)
    assert.equal(closes, 1, fault)
    assert.equal(p.sent.length, sentBefore, fault + ': no auto replay or unsubscribe on physical fault')
    await Promise.all([m.close(), m.close()])
    assert.equal(closes, 1, fault)
    assert.equal(p.closed, 1, fault)
  }
})

test('Generative property test: random interleaved Codex traces satisfy strict isolation and lifecycle invariants', async () => {
  // Deterministic Mulberry32 PRNG.
  let seed = 0x20261230
  const rand = () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = arr => arr[Math.floor(rand() * arr.length)]

  for (let trial = 0; trial < 40; trial++) {
    const phys = makePhysical(1000 + trial)
    let onCloseCount = 0
    const mux = createCodexMultiplexer(phys.cli, { onClose: () => { onCloseCount++ } })
    const clients = []
    const expectedRpcOwner = new Map() // physId -> { clientIdx, virtualId, method, target }
    const expectedThreadOwner = new Map() // threadId -> clientIdx
    const expectedTurnOwner = new Map() // rootTurnId -> clientIdx
    const expectedServerReq = new Map() // reqId -> clientIdx
    const pendingOpens = []
    const pendingTurns = []
    let nextThread = 0, nextTurn = 0, nextReq = 0

    const openClient = () => {
      const idx = clients.length
      const c = makeRawClient(mux.open())
      Object.assign(c, {
        idx,
        closed: false,
        nextId: 1,
        initOk: false,
        threads: new Set(),
        turns: new Set(),
        pending: new Map(), // virtualId -> { method, threadId? }
        seenReplies: new Set(),
      })
      clients.push(c)
      return c
    }

    for (let k = 0; k < 4; k++) openClient()

    const stepCount = 50
    for (let step = 0; step < stepCount; step++) {
      const action = rand()
      const live = clients.filter(c => !c.closed)
      if (!live.length) break

      if (action < 0.18) {
        // Initialize a client (always compatible params).
        const c = pick(live)
        if (c.initOk) continue
        const vid = c.nextId++
        c.pending.set(vid, { method: 'initialize' })
        c.write({ id: vid, method: 'initialize', params: helloParams })
      } else if (action < 0.30) {
        // Start or fork a thread.
        const c = pick(live)
        const vid = c.nextId++
        const method = rand() < 0.7 ? 'thread/start' : 'thread/fork'
        const params = method === 'thread/fork' ? { threadId: 'src-' + Math.floor(rand() * 3), cwd } : { cwd }
        c.pending.set(vid, { method, source: params.threadId })
        c.write({ id: vid, method, params })
      } else if (action < 0.40) {
        // Resume a random thread (possibly conflicting!).
        const c = pick(live)
        const vid = c.nextId++
        const tid = 'T' + Math.floor(rand() * 4)
        c.pending.set(vid, { method: 'thread/resume', threadId: tid })
        c.write({ id: vid, method: 'thread/resume', params: { threadId: tid } })
      } else if (action < 0.50) {
        // Start a turn on an owned or foreign thread (tests rejection).
        const c = pick(live)
        const owned = [...c.threads]
        const tid = owned.length && rand() < 0.75 ? pick(owned) : 'T' + Math.floor(rand() * 4)
        const vid = c.nextId++
        c.pending.set(vid, { method: 'turn/start', threadId: tid })
        c.write({ id: vid, method: 'turn/start', params: { threadId: tid, input: [] } })
      } else if (action < 0.62) {
        // Acknowledge a random pending physical request out of order.
        await new Promise(resolve => setImmediate(resolve))
        for (const msg of phys.sent) {
          if (msg.method && msg.id != null && !expectedRpcOwner.has(msg.id)) {
            if (msg.method === 'thread/unsubscribe') {
              expectedRpcOwner.set(msg.id, { internal: true })
              if (rand() < 0.7) phys.reply(msg, rand() < 0.8 ? { status: 'unsubscribed' } : { status: 'stillSubscribed' })
            } else if (msg.method === 'initialize') {
              expectedRpcOwner.set(msg.id, { init: true })
            } else if (msg.method === 'thread/start' || msg.method === 'thread/fork' || msg.method === 'thread/resume') {
              expectedRpcOwner.set(msg.id, { open: true })
              pendingOpens.push(msg)
            } else if (msg.method === 'turn/start') {
              expectedRpcOwner.set(msg.id, { turn: true })
              pendingTurns.push(msg)
            }
          }
        }
        const initReq = phys.sent.find(m => m.method === 'initialize')
        if (initReq && !expectedRpcOwner.get(initReq.id)?.replied && rand() < 0.8) {
          expectedRpcOwner.get(initReq.id).replied = true
          phys.reply(initReq, helloResult)
        } else if (pendingOpens.length && rand() < 0.7) {
          const req = pendingOpens.splice(Math.floor(rand() * pendingOpens.length), 1)[0]
          const tid = req.method === 'thread/resume' ? req.params.threadId : 'T' + (++nextThread)
          if (rand() < 0.15) phys.fail(req, { code: -32603, message: 'err' })
          else {
            if (expectedThreadOwner.has(tid)) phys.reply(req, threadReply(tid))
            else {
              phys.reply(req, threadReply(tid))
              expectedThreadOwner.set(tid, null) // assigned upon delivery verification below
            }
          }
        } else if (pendingTurns.length) {
          const req = pendingTurns.splice(Math.floor(rand() * pendingTurns.length), 1)[0]
          const rt = 'RT' + (++nextTurn)
          if (rand() < 0.15) phys.fail(req, { code: -32603, message: 'turn err' })
          else {
            // Emit a pre-ACK child event with rootTurnId half the time!
            if (rand() < 0.5) {
              phys.send({ method: 'turn/started', params: { threadId: 'child-' + rt, turn: { id: 'c-' + rt, rootTurnId: rt } } })
            }
            phys.reply(req, { turn: { id: rt } })
            expectedTurnOwner.set(rt, req.params.threadId)
          }
        }
      } else if (action < 0.78) {
        // Send notifications: owned root, unscoped noise, or child with rootTurnId.
        const r = rand()
        if (r < 0.3) {
          phys.send({ method: 'mystery/event', params: { text: 'drop' } })
        } else if (r < 0.65 && expectedThreadOwner.size) {
          const tid = pick([...expectedThreadOwner.keys()])
          phys.send({ method: 'item/agentMessage/delta', params: { threadId: tid, itemId: 'i' + step, delta: 'd' } })
        } else if (expectedTurnOwner.size) {
          const rt = pick([...expectedTurnOwner.keys()])
          phys.send({ method: 'item/completed', params: { threadId: 'child-' + rt, turnId: 'c-' + rt, rootTurnId: rt, item: { id: 'ci' + step, type: 'agentMessage', text: 'ok' } } })
        }
      } else if (action < 0.90) {
        // Send server request (possibly duplicate id or unowned thread).
        const r = rand()
        const id = r < 0.15 && expectedServerReq.size ? pick([...expectedServerReq.keys()]) : ++nextReq
        const tid = r < 0.3 ? 'unowned-' + step : (expectedThreadOwner.size ? pick([...expectedThreadOwner.keys()]) : 'none')
        if (!expectedServerReq.has(id)) expectedServerReq.set(id, tid)
        phys.send({ id, method: 'item/commandExecution/requestApproval', params: { threadId: tid, turnId: 'x', itemId: 'i', command: 'echo' } })
      } else {
        // Close a live client (virtual close must not affect siblings or trigger onClose).
        const c = pick(live)
        c.closed = true
        for (const tid of c.threads) expectedThreadOwner.delete(tid)
        c.threads.clear()
        await c.handle.close()
        assert.equal(onCloseCount, 0)
      }

      // Sync client observations and check invariants continuously!
      await new Promise(resolve => setImmediate(resolve))
      for (const c of clients) {
        for (const msg of c.received) {
          // Invariant 1: unscoped/global notifications must NEVER reach any client.
          assert.notEqual(msg.method, 'account/updated')
          assert.notEqual(msg.method, 'mystery/event')
          assert.notEqual(msg.method, 'account/rateLimits/updated')
          // Invariant 2: responses for a client virtualId appear at most once.
          if (!('method' in msg) && msg.id != null) {
            if (c.pending.has(msg.id)) {
              const meta = c.pending.get(msg.id)
              c.pending.delete(msg.id)
              assert.equal(c.seenReplies.has(msg.id), false, 'duplicate reply for virtualId ' + msg.id)
              c.seenReplies.add(msg.id)
              if (meta.method === 'initialize' && !msg.error) c.initOk = true
              if ((meta.method === 'thread/start' || meta.method === 'thread/fork' || meta.method === 'thread/resume') &&
                  !msg.error && msg.result?.thread?.id && msg.result.thread.id !== meta.source) {
                const tid = msg.result.thread.id
                // Invariant 3: two live clients can never both claim the same threadId.
                for (const other of clients) {
                  if (other !== c && !other.closed) assert.equal(other.threads.has(tid), false, 'dual ownership of ' + tid)
                }
                c.threads.add(tid)
              }
              if (meta.method === 'turn/start' && !msg.error && msg.result?.turn?.id) {
                c.turns.add(msg.result.turn.id)
              }
            }
          }
          // Invariant 4: every delivered thread-scoped notification belongs to this client's owned thread or owned rootTurn.
          if (msg.method && msg.params?.threadId && !c.closed) {
            const tid = msg.params.threadId
            const rt = msg.params.turn?.rootTurnId ?? msg.params.rootTurnId
            const ownsTid = c.threads.has(tid)
            const ownsRt = rt != null && c.turns.has(rt)
            assert.ok(ownsTid || ownsRt, `trial ${trial}: cross-wire ${msg.method} thread=${tid} rt=${rt} to client ${c.idx}`)
          }
        }
        c.received.length = 0
      }
    }

    // Invariant 5: physical initialize and initialized each sent at most once.
    assert.ok(phys.sent.filter(m => m.method === 'initialize').length <= 1)
    assert.ok(phys.sent.filter(m => m.method === 'initialized').length <= 1)
    await mux.close()
    await mux.close()
    assert.equal(onCloseCount, 1)
    assert.equal(phys.closed, 1)
    await Promise.all(clients.map(c => c.done))
  }
})

test('Benchmark: zero-copy mux vs double-JSONL PassThrough baseline and warm open vs cold spawn', async () => {
  const N = 4000
  const sample = (tid, i) => ({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId: 't1', itemId: 'm1', delta: 'chunk-' + i + ' 你好世界' } })

  // Baseline: raw double JSON.stringify -> PassThrough -> frames() per virtual client.
  const tBase0 = performance.now()
  {
    const phys = makePhysical()
    const out = new PassThrough()
    const consumer = (async () => {
      let count = 0
      for await (const msg of frames(out, false)) { if (msg.method) count++ }
      return count
    })()
    const reader = (async () => {
      for await (const msg of frames(phys.child.stdout, false)) {
        out.write(JSON.stringify(msg) + '\n')
      }
      out.end()
    })()
    const lines = []
    for (let i = 0; i < N; i++) lines.push(JSON.stringify(sample('T1', i)) + '\n')
    phys.child.stdout.write(lines.join(''))
    phys.child.stdout.end()
    await reader
    assert.equal(await consumer, N)
  }
  const baseMs = performance.now() - tBase0

  // Multiplexer: single frames() reader + zero-copy readFrames/writeFrame SessionTransport.
  const tMux0 = performance.now()
  {
    const phys = makePhysical()
    const mux = createCodexMultiplexer(phys.cli)
    const h = mux.open()
    const transport = new SessionTransport(h.child, 'codex')
    const initDone = (async () => {
      const req = await phys.waitFor(m => m.method === 'initialize')
      phys.reply(req, helloResult)
      const st = await phys.waitFor(m => m.method === 'thread/start')
      phys.reply(st, threadReply('T1'))
    })()
    h.child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: helloParams }) + '\n')
    assert.deepEqual((await transport.next()).value.result, helloResult)
    h.child.stdin.write(JSON.stringify({ id: 2, method: 'thread/start', params: { cwd } }) + '\n')
    assert.equal((await transport.next()).value.result.thread.id, 'T1')
    await initDone
    const lines = []
    for (let i = 0; i < N; i++) lines.push(JSON.stringify(sample('T1', i)) + '\n')
    phys.child.stdout.write(lines.join(''))
    for (let i = 0; i < N; i++) await transport.next()
    await mux.close()
  }
  const muxMs = performance.now() - tMux0

  // Warm open() + cached initialize vs cold minimal node child spawn baseline.
  const tCold0 = performance.now()
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    p.once('error', reject)
    p.once('exit', () => resolve())
  })
  const coldSpawnMs = performance.now() - tCold0

  const phys = makePhysical()
  const mux = createCodexMultiplexer(phys.cli)
  const first = mux.open()
  const fT = new SessionTransport(first.child, 'codex')
  first.child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: helloParams }) + '\n')
  phys.reply(await phys.waitFor(m => m.method === 'initialize'), helloResult)
  await fT.next()

  const opens = 200
  const tWarm0 = performance.now()
  for (let i = 0; i < opens; i++) {
    const h = mux.open()
    const tr = new SessionTransport(h.child, 'codex')
    h.child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: helloParams }) + '\n')
    await tr.next()
    await h.close()
  }
  const warmPerOpenMs = (performance.now() - tWarm0) / opens
  await mux.close()

  console.log(JSON.stringify({
    benchmark: 'codex-multiplexer',
    frames: N,
    doubleJsonlBaselineMs: Number(baseMs.toFixed(2)),
    muxZeroCopyMs: Number(muxMs.toFixed(2)),
    frameSpeedup: Number((baseMs / Math.max(muxMs, 0.001)).toFixed(2)),
    coldNodeSpawnMs: Number(coldSpawnMs.toFixed(2)),
    warmOpenPlusInitMs: Number(warmPerOpenMs.toFixed(4)),
    warmOpenSpeedupVsNodeSpawn: Number((coldSpawnMs / Math.max(warmPerOpenMs, 0.0001)).toFixed(1)),
  }))
})
