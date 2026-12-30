// Local in-process fake physical Codex CLI tests for createTurnExecutor(..., { sharedCodex: true }).
// Isolates HOME, CHONKYFISH_DESKTOP_HOME, TMPDIR and CODEX_HOME; never spawns real CLIs or touches user data.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { mock } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.js'

// Set isolated short paths before importing bridge modules that resolve tmpdir/home dynamically.
const root = mkdtempSync(process.platform === 'darwin' ? '/tmp/cfcs-' : join(tmpdir(), 'cfcs-'))
const homeDir = join(root, 'h')
const desktopDir = join(root, 'd')
const codexHome = join(root, 'c')
const projectA = join(root, 'pa')
for (const dir of [homeDir, desktopDir, codexHome, projectA]) mkdirSync(dir, { recursive: true })
process.env.HOME = homeDir
process.env.CHONKYFISH_DESKTOP_HOME = desktopDir
process.env.TMPDIR = root
process.env.CODEX_HOME = codexHome
for (const key of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'CHONKYFISH_WORK_WAIT', 'CHONKYFISH_WORK_PANEL',
  'CHONKYFISH_WORK_AGENT', 'CHONKYFISH_WORK_ISSUE', 'CHONKYFISH_WORK_MEMORY', 'CHONKYFISH_WORK_VISUAL',
  'CHONKYFISH_WORK_BROWSER']) delete process.env[key]

const { createTurnExecutor } = await import('../turn-executor.js')
const { backgroundGroup } = await import('../background.js')
const { workAutomation, workDetails, workIssues, workMemories, workVisual } = await import('../manifest.js')
const { encodeDraft } = await import('../algorithms/composer.js')
const { buildWorkIssue } = await import('../tools/build-work-issue.mjs')
const { buildWorkMemory } = await import('../tools/build-work-tools.mjs')
const { connectTool } = await import('../tool-socket.js')

const THREAD_ENV_KEYS = [
  'CHONKYFISH_WORK_THREAD',
  'CHONKYFISH_VISUAL_DIR',
  'CHONKYFISH_ISSUE_SOCKET',
  'CHONKYFISH_MEMORY_SOCKET',
  'CHONKYFISH_BROWSER_SOCKET',
  'CHONKYFISH_AGENT_SOCKET',
  'CHONKYFISH_WAIT_SOCKET',
]

const CONFIG_PREFIX = 'shell_environment_policy.set.'
function collectEnvValues(config) {
  const out = new Map()
  if (!config || typeof config !== 'object') return out
  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith(CONFIG_PREFIX + 'CHONKYFISH_') && typeof value === 'string') {
      out.set(key.slice(CONFIG_PREFIX.length), value)
    }
  }
  return out
}

function queryTool(endpoint, payload) {
  return new Promise((resolve, reject) => {
    const socket = connectTool(endpoint)
    let data = ''
    socket.on('error', reject)
    socket.on('data', chunk => { data += chunk })
    socket.on('end', () => {
      try { resolve(JSON.parse(data.trim())) } catch (error) { reject(error) }
    })
    socket.end(JSON.stringify(payload) + '\n')
  })
}

const defer = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const tick = () => new Promise(resolve => setImmediate(resolve))
const completeTurn = (phys, rec, status = 'completed') =>
  phys.send({ method: 'turn/completed', params: { threadId: rec.threadId, turnId: rec.turnId, turn: { id: rec.turnId, status } } })
const waitFor = async (predicate, label, maxSteps = 200) => {
  for (let i = 0; i < maxSteps; i++) {
    if (predicate()) return
    await tick()
  }
  assert.fail('Timed out waiting for: ' + label)
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function createFakeFleet(handlers = {}) {
  const physList = []
  let nextPid = 10000
  let nextSession = 0
  let nextTurn = 0
  let nextReq = 0

  function launch(provider, cwd, signal, env, runtime) {
    const pid = ++nextPid
    const child = Object.assign(new EventEmitter(), {
      pid,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      killed: false,
    })
    const seenClientIds = new Set()
    const phys = {
      pid, provider, cwd, env: env ? { ...env } : env, runtime, child,
      closed: false, crashed: false,
      initCount: 0, initializedCount: 0,
      threadRequests: [], starts: [], interrupts: [], injects: [],
      requests: [], responses: [], repliesById: new Map(),
      sessions: new Map(), // sessionId -> { envMap, config, cwd }
      send(msg) {
        if (phys.closed || phys.crashed || child.stdout.writableEnded || child.stdout.destroyed) return
        child.stdout.write(JSON.stringify(msg) + '\n')
      },
      reply(id, result) { phys.send({ id, result }) },
      replyError(id, error) { phys.send({ id, error }) },
      serverRequest(method, params) {
        const id = ++nextReq
        phys.send({ id, method, params })
        return id
      },
      crash(mode = 'eof') {
        if (phys.closed || phys.crashed) return
        phys.crashed = true
        if (mode === 'error') {
          child.emit('error', new Error('simulated crash'))
          child.stdout.end()
        } else if (mode === 'exit') {
          child.exitCode = 1
          child.emit('exit', 1, null)
          child.stdout.end()
        } else {
          child.stdout.end()
        }
      },
      async close() {
        if (phys.closed) return
        phys.closed = true
        child.killed = true
        if (child.exitCode === null && child.signalCode === null) {
          child.exitCode = 0
          child.stdout.end()
          child.stderr.end()
          child.emit('exit', 0, null)
        }
        await Promise.resolve()
      },
    }
    if (provider === 'agy') {
      let buf = ''
      child.stdin.on('data', chunk => {
        buf += chunk.toString('utf8')
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (!line) continue
          const msg = JSON.parse(line)
          if (msg.method === 'initialize') {
            phys.initCount++
            phys.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
          } else if (msg.method === 'session/new' || msg.method === 'session/load') {
            const sid = msg.params?.sessionId ?? ('agy-' + (++nextSession))
            phys.threadRequests.push(msg)
            phys.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, models: { currentModelId: 'm' } } })
          } else if (msg.method === 'session/prompt') {
            phys.starts.push(msg)
            phys.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          } else if (msg.method === 'session/cancel') {
            phys.interrupts.push(msg)
          }
        }
      })
      physList.push(phys)
      return { child, close: () => phys.close() }
    }

    let buf = ''
    child.stdin.on('data', chunk => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        if (!msg.method) {
          phys.responses.push(msg)
          phys.repliesById.set(msg.id, msg)
          handlers.onResponse?.(phys, msg)
          continue
        }
        if (msg.id != null) {
          assert.equal(seenClientIds.has(msg.id), false, `duplicate physical client request id ${msg.id} on pid ${pid}`)
          seenClientIds.add(msg.id)
        }
        if (msg.method === 'initialize') {
          phys.initCount++
          if (handlers.onInitialize?.(phys, msg) === true) continue
          phys.reply(msg.id, { userAgent: 'fake-codex' })
        } else if (msg.method === 'initialized') {
          phys.initializedCount++
        } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
          const sid = msg.method === 'thread/resume' ? msg.params.threadId : ('s-' + (++nextSession))
          const envMap = collectEnvValues(msg.params?.config)
          const rec = { id: msg.id, method: msg.method, params: msg.params, threadId: sid, envMap }
          phys.threadRequests.push(rec)
          phys.sessions.set(sid, { envMap, config: msg.params?.config, cwd: msg.params?.cwd })
          if (handlers.onThread?.(phys, rec) === true) continue
          phys.reply(msg.id, { thread: { id: sid, cwd: msg.params.cwd }, cwd: msg.params.cwd, model: msg.params.model ?? '' })
        } else if (msg.method === 'thread/inject_items') {
          phys.injects.push(msg)
          phys.reply(msg.id, {})
        } else if (msg.method === 'turn/start') {
          const turnId = 'turn-' + (++nextTurn)
          const rec = { id: msg.id, method: msg.method, params: msg.params, threadId: msg.params.threadId, turnId }
          phys.starts.push(rec)
          if (handlers.onTurnStart?.(phys, rec) === true) continue
          phys.reply(msg.id, { turn: { id: turnId } })
          completeTurn(phys, rec)
        } else if (msg.method === 'turn/interrupt') {
          phys.interrupts.push(msg)
          if (handlers.onInterrupt?.(phys, msg) === true) continue
          completeTurn(phys, { threadId: msg.params.threadId, turnId: msg.params.turnId }, 'interrupted')
        } else if (msg.method === 'thread/unsubscribe') {
          phys.requests.push(msg)
          if (handlers.onRequest?.(phys, msg) === true) continue
          phys.reply(msg.id, { status: 'unsubscribed' })
        } else if (msg.method === 'config/read') {
          phys.requests.push(msg)
          if (handlers.onRequest?.(phys, msg) === true) continue
          assert.equal(msg.params.includeLayers, true)
          phys.reply(msg.id, { layers: [], config: { shell_environment_policy: {} } })
        } else {
          phys.requests.push(msg)
          if (handlers.onRequest?.(phys, msg) === true) continue
          phys.reply(msg.id, {})
        }
      }
    })
    physList.push(phys)
    return { child, close: () => phys.close() }
  }

  return { phys: physList, launch }
}

function makeTurnOptions(overrides = {}) {
  const events = []
  const approvals = []
  let pid = null
  const controller = overrides.controller ?? new AbortController()
  const options = {
    provider: 'codex',
    project: { id: 'proj-a', path: projectA },
    threadId: 't-default',
    turnId: 'ui-default',
    sessionId: null,
    model: '',
    text: 'hello',
    signal: controller.signal,
    onProcess: id => { pid = id },
    onEvent: event => events.push(event),
    approve: prompt => { approvals.push(prompt); return Promise.resolve('decline') },
    ...overrides,
  }
  return { options, events, approvals, controller, getPid: () => pid }
}

const deltasOf = events => events.filter(e => e.type === 'delta').map(e => e.text).join('')
const visualsOf = events => events.filter(e => e.type === 'visual').map(e => e.text)

async function testCompatibleBarrierInterleavedAndEnvIsolation() {
  const brokerCalls = []
  const broker = {
    async request({ turnId }) {
      brokerCalls.push(turnId)
      return { turnId }
    },
  }
  const barrier = defer()
  const started = []
  let phase = 'barrier'
  const fleet = createFakeFleet({
    onTurnStart(phys, rec) {
      if (phase !== 'barrier') return false
      started.push(rec)
      if (started.length === 2) {
        const [a, b] = started
        if (fleet.phys.length === 1) {
          // Interleave early events for both sessions BEFORE either turn/start ACK arrives.
          phys.send({ method: 'turn/started', params: { threadId: b.threadId, turn: { id: b.turnId } } })
          phys.send({ method: 'item/agentMessage/delta', params: { threadId: a.threadId, turnId: a.turnId, itemId: 'm-1', delta: '[A:e1]' } })
          phys.send({ method: 'item/agentMessage/delta', params: { threadId: b.threadId, turnId: b.turnId, itemId: 'm-1', delta: '[B:e1]' } })
          phys.send({ method: 'item/agentMessage/delta', params: { threadId: a.threadId, turnId: a.turnId, itemId: 'm-1', delta: '[A:e2]' } })
          phys.send({ method: 'turn/diff/updated', params: { threadId: a.threadId, turnId: a.turnId, diff: 'diff-only-A' } })
          phys.send({ method: 'item/started', params: { threadId: b.threadId, turnId: b.turnId, item: { id: 'cmd-b', type: 'commandExecution', command: 'echo B', status: 'inProgress' } } })
          // Reply out of order (B first, then A).
          phys.reply(b.id, { turn: { id: b.turnId } })
          phys.reply(a.id, { turn: { id: a.turnId } })
        }
        queueMicrotask(() => barrier.resolve({ a, b, phys }))
      }
      return true
    },
  })
  const allowed = new Set([workDetails, workVisual, workIssues, workMemories, workAutomation])
  const executor = createTurnExecutor(plugin => allowed.has(plugin), broker, fleet.launch, undefined, undefined, { sharedCodex: true })
  const turnPaths = [], entryPaths = []
  let ok = false
  try {
    const a = makeTurnOptions({
      threadId: 'thread-A', turnId: 'ui-A1',
      text: encodeDraft('task A', [], undefined, undefined, { id: 24, title: 'issue A' }),
      checkIssue: id => assert.equal(id, 24),
      readIssue: id => ({ id, notes: [{ id: 1, text: 'issue-A' }] }),
      memoryCommand: (name, args, turn) => [{ body: 'mem-A:' + turn.turnId + ':' + args.subject }],
      resident: () => ({ text: 'pref-A', fingerprint: 'fp-a' }),
    })
    const b = makeTurnOptions({
      threadId: 'thread-B', turnId: 'ui-B1',
      text: encodeDraft('task B', [], undefined, undefined, { id: 25, title: 'issue B' }),
      checkIssue: id => assert.equal(id, 25),
      readIssue: id => ({ id, notes: [{ id: 1, text: 'issue-B' }] }),
      memoryCommand: (name, args, turn) => [{ body: 'mem-B:' + turn.turnId + ':' + args.subject }],
      resident: () => ({ text: 'pref-B', fingerprint: 'fp-b' }),
    })
    const pa = executor.run(a.options)
    const pb = executor.run(b.options)
    const { a: startA, b: startB, phys } = await barrier.promise

    // One physical process, one initialize, no per-thread env leaked onto physical spawn env.
    assert.equal(fleet.phys.length, 1)
    assert.equal(phys.initCount, 1)
    assert.equal(phys.initializedCount, 1)
    for (const key of THREAD_ENV_KEYS) {
      assert.equal(phys.env?.[key], undefined, `physical launch env leaked ${key}`)
    }
    const envA = phys.sessions.get(startA.threadId).envMap
    const envB = phys.sessions.get(startB.threadId).envMap
    assert.equal(envA.get('CHONKYFISH_WORK_THREAD'), 'thread-A')
    assert.equal(envB.get('CHONKYFISH_WORK_THREAD'), 'thread-B')
    // Serialized thread config objects must never cross-reference sibling values.
    const rawCfgA = JSON.stringify(phys.sessions.get(startA.threadId).config)
    const rawCfgB = JSON.stringify(phys.sessions.get(startB.threadId).config)
    for (const key of ['CHONKYFISH_VISUAL_DIR', 'CHONKYFISH_ISSUE_SOCKET', 'CHONKYFISH_MEMORY_SOCKET', 'CHONKYFISH_BROWSER_SOCKET']) {
      const valA = envA.get(key)
      const valB = envB.get(key)
      assert.ok(valA, `missing ${key} in thread-A config`)
      assert.ok(valB, `missing ${key} in thread-B config`)
      assert.notEqual(valA, valB, `${key} collided between concurrent threads`)
      assert.ok(!rawCfgA.includes(valB), `thread-A config leaked thread-B ${key}`)
      assert.ok(!rawCfgB.includes(valA), `thread-B config leaked thread-A ${key}`)
      const target = key === 'CHONKYFISH_VISUAL_DIR' || key === 'CHONKYFISH_BROWSER_SOCKET' ? turnPaths : entryPaths
      target.push(valA, valB)
    }
    // Exercise actual scoped tool sockets and visual dirs concurrently through the config values.
    const [issueA, issueB, memA, memB, browserA, browserB] = await Promise.all([
      queryTool(envA.get('CHONKYFISH_ISSUE_SOCKET'), { issueId: 24 }),
      queryTool(envB.get('CHONKYFISH_ISSUE_SOCKET'), { issueId: 25 }),
      queryTool(envA.get('CHONKYFISH_MEMORY_SOCKET'), { command: 'memory_search', args: { subject: 'S' } }),
      queryTool(envB.get('CHONKYFISH_MEMORY_SOCKET'), { command: 'memory_search', args: { subject: 'S' } }),
      queryTool(envA.get('CHONKYFISH_BROWSER_SOCKET'), { operation: 'status' }),
      queryTool(envB.get('CHONKYFISH_BROWSER_SOCKET'), { operation: 'status' }),
    ])
    assert.equal(issueA.notes[0].text, 'issue-A')
    assert.equal(issueB.notes[0].text, 'issue-B')
    assert.equal(memA.data[0].body, 'mem-A:ui-A1:S')
    assert.equal(memB.data[0].body, 'mem-B:ui-B1:S')
    assert.equal(browserA.turnId, 'ui-A1')
    assert.equal(browserB.turnId, 'ui-B1')
    assert.deepEqual(new Set(brokerCalls), new Set(['ui-A1', 'ui-B1']))
    writeFileSync(join(envA.get('CHONKYFISH_VISUAL_DIR'), '00000000-0000-4000-8000-000000000001.html'), '<!doctype html><title>vis-A</title>')
    writeFileSync(join(envB.get('CHONKYFISH_VISUAL_DIR'), '00000000-0000-4000-8000-000000000002.html'), '<!doctype html><title>vis-B</title>')

    phys.send({ method: 'item/agentMessage/delta', params: { threadId: startA.threadId, turnId: startA.turnId, itemId: 'm-1', delta: '[A:late]' } })
    phys.send({ method: 'item/agentMessage/delta', params: { threadId: startB.threadId, turnId: startB.turnId, itemId: 'm-1', delta: '[B:late]' } })
    completeTurn(phys, startB)
    completeTurn(phys, startA)

    const [resA, resB] = await Promise.all([pa, pb])
    assert.equal(resA.status, 'completed')
    assert.equal(resB.status, 'completed')
    assert.equal(a.getPid(), phys.pid)
    assert.equal(b.getPid(), phys.pid)
    assert.notEqual(resA.sessionId, resB.sessionId)
    assert.equal(deltasOf(a.events), '[A:e1][A:e2][A:late]')
    assert.equal(deltasOf(b.events), '[B:e1][B:late]')
    assert.deepEqual(a.events.filter(e => e.type === 'diff').map(e => e.text), ['diff-only-A'])
    assert.equal(b.events.filter(e => e.type === 'diff').length, 0)
    assert.deepEqual(visualsOf(a.events), ['<!doctype html><title>vis-A</title>'])
    assert.deepEqual(visualsOf(b.events), ['<!doctype html><title>vis-B</title>'])
    assert.ok(turnPaths.every(p => !existsSync(p)), 'per-turn visual/browser path leaked after completion')

    // Follow-up reuse on parked threads + a fresh 3rd thread must keep the single physical child.
    phase = 'plain'
    const a2 = makeTurnOptions({ threadId: 'thread-A', turnId: 'ui-A2', sessionId: resA.sessionId })
    const b2 = makeTurnOptions({ threadId: 'thread-B', turnId: 'ui-B2', sessionId: resB.sessionId })
    const c1 = makeTurnOptions({ threadId: 'thread-C', turnId: 'ui-C1' })
    const [ra2, rb2, rc1] = await Promise.all([executor.run(a2.options), executor.run(b2.options), executor.run(c1.options)])
    assert.equal(ra2.status, 'completed')
    assert.equal(rb2.status, 'completed')
    assert.equal(rc1.status, 'completed')
    assert.equal(fleet.phys.length, 1)
    assert.equal(phys.initCount, 1)
    console.log('1. compatible concurrency barrier, interleaved early events and env isolation passed')
    ok = true
  } finally {
    await executor.close()
    if (ok) {
      assert.ok(fleet.phys.every(p => p.closed))
      assert.ok(entryPaths.every(p => !existsSync(p)), 'per-entry tool socket leaked after close')
    } else for (const p of fleet.phys) p.close()
  }
}

async function testApprovalAndCancelOneSideContinues() {
  const started = new Map()
  const fleet = createFakeFleet({
    onTurnStart(phys, rec) {
      started.set(rec.threadId, rec)
      phys.reply(rec.id, { turn: { id: rec.turnId } })
      return true
    },
  })
  const executor = createTurnExecutor(plugin => plugin === workDetails, null, fleet.launch, undefined, undefined, { sharedCodex: true })
  try {
    const approveA = defer()
    const approveB = defer()
    const a = makeTurnOptions({
      threadId: 'thread-A', turnId: 'ui-A',
      approve: prompt => { a.approvals.push(prompt); return approveA.promise },
    })
    const b = makeTurnOptions({
      threadId: 'thread-B', turnId: 'ui-B',
      approve: prompt => { b.approvals.push(prompt); return approveB.promise },
    })
    const pa = executor.run(a.options)
    const pb = executor.run(b.options)
    await waitFor(() => started.size === 2, 'both turns started')
    const phys = fleet.phys[0]
    assert.equal(fleet.phys.length, 1)
    const [startA, startB] = [...started.values()]
    const sA = phys.sessions.get(startA.threadId).envMap.get('CHONKYFISH_WORK_THREAD') === 'thread-A' ? startA : startB
    const sB = sA === startA ? startB : startA

    // Colliding itemId across threads must remain strictly scoped.
    const reqA = phys.serverRequest('item/commandExecution/requestApproval', {
      threadId: sA.threadId, turnId: sA.turnId, itemId: 'shared-item', command: 'echo A', availableDecisions: ['accept', 'decline', 'cancel'],
    })
    const reqB = phys.serverRequest('item/commandExecution/requestApproval', {
      threadId: sB.threadId, turnId: sB.turnId, itemId: 'shared-item', command: 'echo B', availableDecisions: ['accept', 'decline', 'cancel'],
    })
    await waitFor(() => a.approvals.length === 1 && b.approvals.length === 1, 'both approval prompts shown')
    assert.match(a.approvals[0].detail, /echo A/)
    assert.doesNotMatch(a.approvals[0].detail, /echo B/)
    assert.match(b.approvals[0].detail, /echo B/)
    assert.doesNotMatch(b.approvals[0].detail, /echo A/)

    // Cancel A while its approval is pending; B must continue uninterrupted on the same physical child.
    a.controller.abort()
    const resA = await pa
    assert.equal(resA.status, 'cancelled')
    assert.equal(phys.closed, false)
    assert.deepEqual(phys.interrupts.map(m => [m.params.threadId, m.params.turnId]), [[sA.threadId, sA.turnId]])
    assert.deepEqual(phys.repliesById.get(reqA)?.result, { decision: 'decline' })
    assert.equal(phys.repliesById.has(reqB), false)

    approveB.resolve('accept')
    await waitFor(() => phys.repliesById.has(reqB), 'B approval response sent')
    assert.deepEqual(phys.repliesById.get(reqB).result, { decision: 'accept' })
    phys.send({ method: 'item/agentMessage/delta', params: { threadId: sB.threadId, turnId: sB.turnId, itemId: 'm-b', delta: '[B:alive]' } })
    completeTurn(phys, sB)
    const resB = await pb
    assert.equal(resB.status, 'completed')
    assert.equal(deltasOf(b.events), '[B:alive]')

    // Cancelled thread A can start a fresh turn on the same physical child without relaunch.
    const a2 = makeTurnOptions({ threadId: 'thread-A', turnId: 'ui-A2', sessionId: sA.threadId })
    const pa2 = executor.run(a2.options)
    await waitFor(() => phys.starts.length === 3, 'A follow-up started')
    completeTurn(phys, phys.starts[2])
    assert.equal((await pa2).status, 'completed')
    assert.equal(fleet.phys.length, 1)
    assert.equal(phys.initCount, 1)
    console.log('2. approval scoping and cancelling one side while sibling continues passed')
  } finally {
    await executor.close()
  }
}

async function testIdleTimeoutStaysResidentAndRecovers() {
  const fleet = createFakeFleet()
  const executor = createTurnExecutor(() => false, null, fleet.launch, undefined, undefined, { sharedCodex: true })
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const first = makeTurnOptions({ threadId: 'idle-0', turnId: 'ui-0' })
    const r0 = await executor.run(first.options)
    assert.equal(r0.status, 'completed')
    const phys = fleet.phys[0]
    const total = DESKTOP.work.maxIdleProcesses + 2
    for (let i = 1; i <= total; i++) {
      const t = makeTurnOptions({ threadId: 'idle-' + i, turnId: 'ui-' + i })
      assert.equal((await executor.run(t.options)).status, 'completed')
    }
    assert.equal(fleet.phys.length, 1)
    mock.timers.tick(DESKTOP.work.cliIdleMs - 1)
    mock.timers.tick(1)
    mock.timers.tick(DESKTOP.work.cliIdleMs)
    assert.equal(phys.closed, false, 'shared physical codex must stay resident after idle timeout')
    assert.equal(phys.child.exitCode, null)
    assert.equal(phys.child.signalCode, null)

    // Evicted/expired thread recovers on the SAME physical child.
    const resumed = makeTurnOptions({ threadId: 'idle-0', turnId: 'ui-0-resume', sessionId: r0.sessionId })
    const r0b = await executor.run(resumed.options)
    assert.equal(r0b.status, 'completed')
    assert.equal(resumed.getPid(), phys.pid)
    assert.equal(fleet.phys.length, 1)
    assert.equal(phys.initCount, 1)

    // Explicit thread release does not kill the shared physical child.
    await executor.release('idle-0')
    assert.equal(phys.closed, false)
    const afterRelease = makeTurnOptions({ threadId: 'idle-0', turnId: 'ui-0-after', sessionId: r0.sessionId })
    assert.equal((await executor.run(afterRelease.options)).status, 'completed')
    assert.equal(fleet.phys.length, 1)
  } finally {
    mock.timers.reset()
    await executor.close()
  }
  assert.equal(fleet.phys[0].closed, true)
  console.log('3. idle timeout residency, eviction recovery and release passed')
}

async function testBackgroundVerifyStopAndWake() {
  let bgStart, fgStart, wakeStart
  let listed = 0, terminated = []
  const listDeferred = defer()
  const fleet = createFakeFleet({
    onTurnStart(phys, rec) {
      phys.reply(rec.id, { turn: { id: rec.turnId } })
      if (!bgStart) {
        bgStart = rec
        phys.send({ method: 'item/started', params: { threadId: rec.threadId, turnId: rec.turnId,
          item: { id: 'bg-1', type: 'commandExecution', command: 'sleep 30', status: 'inProgress', processId: 'proc-a' } } })
        phys.send({ method: 'turn/completed', params: { threadId: rec.threadId, turnId: rec.turnId, turn: { id: rec.turnId, status: 'completed' } } })
      } else if (!fgStart) {
        fgStart = rec
      } else {
        wakeStart = rec
        phys.send({ method: 'turn/completed', params: { threadId: rec.threadId, turnId: rec.turnId, turn: { id: rec.turnId, status: 'completed' } } })
      }
      return true
    },
    onRequest(phys, msg) {
      if (msg.method === 'thread/backgroundTerminals/list') {
        listed++
        listDeferred.promise.then(() => phys.reply(msg.id, { data: [{ processId: 'proc-a' }], nextCursor: null }))
        return true
      }
      if (msg.method === 'thread/backgroundTerminals/terminate') {
        terminated.push(msg.params)
        phys.reply(msg.id, { terminated: true })
        return true
      }
      return false
    },
  })
  const executor = createTurnExecutor(plugin => plugin === workDetails, null, fleet.launch, undefined, undefined, { sharedCodex: true })
  try {
    const groupA = backgroundGroup(() => {})
    const a = makeTurnOptions({
      threadId: 'bg-thread', turnId: 'bg-turn-1', background: groupA,
      onEvent(event) {
        a.events.push(event)
        if (event.type === 'step') {
          groupA.observe(event, event.id, { title: event.title, summary: event.summary, detail: event.detail, exitCode: event.exitCode })
        }
      },
    })
    const resA = await executor.run(a.options)
    assert.equal(resA.status, 'completed')
    assert.equal(groupA.active, true)
    assert.equal(groupA.detached, true)

    // Run foreground B concurrently while A's background command stays retained on the same physical child.
    const b = makeTurnOptions({ threadId: 'fg-thread', turnId: 'fg-turn-1' })
    const pb = executor.run(b.options)
    await waitFor(() => Boolean(fgStart), 'foreground B started')
    const phys = fleet.phys[0]
    assert.equal(fleet.phys.length, 1)

    const verifyDone = groupA.verify()
    phys.send({ method: 'item/commandExecution/outputDelta', params: { threadId: bgStart.threadId, turnId: bgStart.turnId, itemId: 'bg-1', delta: 'bg-out-A' } })
    phys.send({ method: 'item/agentMessage/delta', params: { threadId: fgStart.threadId, turnId: fgStart.turnId, itemId: 'm-fg', delta: 'fg-out-B' } })
    listDeferred.resolve()
    await verifyDone
    assert.equal(listed, 1)
    assert.match(groupA.items.get('step:bg-1')?.output ?? '', /bg-out-A/)
    assert.equal(deltasOf(b.events), 'fg-out-B')
    assert.ok(!b.events.some(e => JSON.stringify(e).includes('bg-out-A')))

    // Stopping A's background task terminates only A's processId and leaves B running.
    groupA.stop()
    await waitFor(() => terminated.length === 1 && !groupA.active, 'background task terminated')
    assert.deepEqual(terminated, [{ threadId: bgStart.threadId, processId: 'proc-a' }])
    phys.send({ method: 'turn/completed', params: { threadId: fgStart.threadId, turnId: fgStart.turnId, turn: { id: fgStart.turnId, status: 'completed' } } })
    assert.equal((await pb).status, 'completed')

    // Wake turn reuses the live physical child.
    const wakeOk = makeTurnOptions({ threadId: 'bg-thread', turnId: 'bg-wake-1', sessionId: resA.sessionId, wake: true })
    assert.equal((await executor.run(wakeOk.options)).status, 'completed')
    assert.equal(wakeOk.getPid(), phys.pid)
    assert.equal(fleet.phys.length, 1)
    assert.ok(wakeStart)

    // Wake after physical crash must fail cleanly without relaunching or replaying.
    phys.crash('eof')
    await waitFor(() => executor.codexStats().processes === 0, 'pool invalidated after crash')
    const wakeDead = makeTurnOptions({ threadId: 'bg-thread', turnId: 'bg-wake-2', sessionId: resA.sessionId, wake: true })
    const resDead = await executor.run(wakeDead.options)
    assert.equal(resDead.status, 'failed')
    assert.equal(fleet.phys.length, 1, 'wake after crash must not relaunch')
    console.log('4. background retention, verify/stop isolation and wake passed')
  } finally {
    await executor.close()
  }
}

async function testCrashDoesNotReplayAndSetupRetry() {
  let activeCount = 0
  const fleet = createFakeFleet({
    onTurnStart(phys, rec) {
      phys.reply(rec.id, { turn: { id: rec.turnId } })
      activeCount++
      if (rec.params.input?.[0]?.text === 'bg-seed') {
        phys.send({ method: 'item/started', params: { threadId: rec.threadId, turnId: rec.turnId,
          item: { id: 'bg-c', type: 'commandExecution', command: 'sleep 9', status: 'inProgress', processId: 'proc-c' } } })
        phys.send({ method: 'turn/completed', params: { threadId: rec.threadId, turnId: rec.turnId, turn: { id: rec.turnId, status: 'completed' } } })
      }
      return true
    },
  })
  const executor = createTurnExecutor(() => false, null, fleet.launch, undefined, undefined, { sharedCodex: true })
  try {
    const groupC = backgroundGroup(() => {})
    const c = makeTurnOptions({
      threadId: 'crash-C', turnId: 'ui-C', text: 'bg-seed', background: groupC,
      onEvent(event) {
        c.events.push(event)
        if (event.type === 'step') groupC.observe(event, event.id, { title: event.title, summary: event.summary, detail: event.detail })
      },
    })
    assert.equal((await executor.run(c.options)).status, 'completed')
    assert.equal(groupC.active, true)

    const a = makeTurnOptions({ threadId: 'crash-A', turnId: 'ui-A', text: 'prompt-A' })
    const b = makeTurnOptions({ threadId: 'crash-B', turnId: 'ui-B', text: 'prompt-B' })
    const pa = executor.run(a.options)
    const pb = executor.run(b.options)
    await waitFor(() => activeCount === 3, 'all turns submitted')
    const phys = fleet.phys[0]
    phys.crash('eof')
    const [resA, resB] = await Promise.all([pa, pb])
    assert.equal(resA.status, 'unknown')
    assert.equal(resB.status, 'unknown')
    assert.equal(fleet.phys.length, 1, 'mid-turn crash must not auto-relaunch')
    assert.equal(phys.starts.filter(s => s.params.input?.[0]?.text === 'prompt-A').length, 1)
    assert.equal(phys.starts.filter(s => s.params.input?.[0]?.text === 'prompt-B').length, 1)
    assert.equal(groupC.lost, true)

    // Subsequent explicit turn launches a replacement physical child cleanly.
    const next = makeTurnOptions({ threadId: 'crash-A', turnId: 'ui-A2', sessionId: resA.sessionId, text: 'after-crash' })
    const pNext = executor.run(next.options)
    await waitFor(() => fleet.phys.length === 2 && fleet.phys[1].starts.length === 1, 'replacement launched')
    const sNext = fleet.phys[1].starts[0]
    fleet.phys[1].send({ method: 'turn/completed', params: { threadId: sNext.threadId, turnId: sNext.turnId, turn: { id: sNext.turnId, status: 'completed' } } })
    assert.equal((await pNext).status, 'completed')
    assert.notEqual(next.getPid(), phys.pid)
  } finally {
    await executor.close()
  }

  // Pre-submit setup failure retries cleanly and delivers prompt exactly once.
  let initAttempt = 0
  const retryFleet = createFakeFleet({
    onInitialize(phys) {
      initAttempt++
      if (initAttempt === 1) {
        phys.crash('eof')
        return true
      }
      return false
    },
  })
  const retryExec = createTurnExecutor(() => false, null, retryFleet.launch, undefined, undefined, { sharedCodex: true })
  const retries = []
  try {
    const t = makeTurnOptions({ threadId: 'setup-1', turnId: 'ui-s1', text: 'deliver-once', onRetry: n => retries.push(n) })
    const res = await retryExec.run(t.options)
    assert.equal(res.status, 'completed')
    assert.deepEqual(retries, [1])
    assert.equal(retryFleet.phys.length, 2)
    assert.equal(retryFleet.phys.reduce((n, p) => n + p.starts.length, 0), 1)
  } finally {
    await retryExec.close()
  }
  console.log('5. mid-turn crash no-replay, background lost and pre-submit setup retry passed')
}

async function testInstanceAndScopeIsolation() {
  const fleet = createFakeFleet()
  const executor = createTurnExecutor(() => false, null, fleet.launch, undefined, undefined, { sharedCodex: true })
  try {
    const rtA = { generation: 1, args: ['-c', 'plugins.test_a=false'] }
    const rtAGen2 = { generation: 2, args: ['-c', 'plugins.test_a=false'] }
    const rtOtherArgs = { generation: 1, args: ['-c', 'plugins.test_b=false'] }
    const a = makeTurnOptions({ threadId: 'inst-a', turnId: 'ia-1', instanceId: 'codex.alpha', runtime: rtA })
    const b = makeTurnOptions({ threadId: 'inst-b', turnId: 'ib-1', instanceId: 'codex.beta', runtime: rtA })
    const aGen2 = makeTurnOptions({ threadId: 'inst-a2', turnId: 'ia-2', instanceId: 'codex.alpha', runtime: rtAGen2 })
    const aArgs = makeTurnOptions({ threadId: 'inst-a3', turnId: 'ia-3', instanceId: 'codex.alpha', runtime: rtOtherArgs })
    const agy = makeTurnOptions({ provider: 'agy', threadId: 'agy-1', turnId: 'agy-t1', instanceId: 'agy.default' })

    const [ra, rb, rg, rarg, ragy] = await Promise.all([
      executor.run(a.options), executor.run(b.options), executor.run(aGen2.options),
      executor.run(aArgs.options), executor.run(agy.options),
    ])
    for (const res of [ra, rb, rg, rarg, ragy]) assert.equal(res.status, 'completed')
    const pids = new Set([a.getPid(), b.getPid(), aGen2.getPid(), aArgs.getPid(), agy.getPid()])
    assert.equal(pids.size, 5, 'distinct instanceId/generation/args/provider must never share a physical process')

    // releaseInstance closes only codex.alpha; codex.beta stays alive on its original pid.
    executor.releaseInstance('codex.alpha')
    await tick()
    assert.equal(fleet.phys.find(p => p.pid === a.getPid()).closed, true)
    assert.equal(fleet.phys.find(p => p.pid === b.getPid()).closed, false)

    const b2 = makeTurnOptions({ threadId: 'inst-b', turnId: 'ib-2', instanceId: 'codex.beta', runtime: rtA, sessionId: rb.sessionId })
    assert.equal((await executor.run(b2.options)).status, 'completed')
    assert.equal(b2.getPid(), b.getPid())

    const aNext = makeTurnOptions({ threadId: 'inst-a', turnId: 'ia-next', instanceId: 'codex.alpha', runtime: rtA, sessionId: ra.sessionId })
    assert.equal((await executor.run(aNext.options)).status, 'completed')
    assert.notEqual(aNext.getPid(), a.getPid())
    assert.notEqual(aNext.getPid(), b.getPid())
    console.log('6. instance, generation, args, provider and releaseInstance isolation passed')
  } finally {
    await executor.close()
  }
}

async function testStaleAndClosedEvents() {
  let turnIndex = 0
  const started = []
  const fleet = createFakeFleet({
    onTurnStart(phys, rec) {
      turnIndex++
      started.push(rec)
      phys.reply(rec.id, { turn: { id: rec.turnId } })
      if (turnIndex === 1) {
        phys.send({ method: 'turn/completed', params: { threadId: rec.threadId, turnId: rec.turnId, turn: { id: rec.turnId, status: 'completed' } } })
      }
      return true
    },
  })
  const executor = createTurnExecutor(() => false, null, fleet.launch, undefined, undefined, { sharedCodex: true })
  try {
    const a1 = makeTurnOptions({ threadId: 'stale-A', turnId: 'ua-1' })
    const ra1 = await executor.run(a1.options)
    assert.equal(ra1.status, 'completed')
    const oldTurnId = started[0].turnId
    const sA = ra1.sessionId

    const a2 = makeTurnOptions({ threadId: 'stale-A', turnId: 'ua-2', sessionId: sA })
    const b1 = makeTurnOptions({ threadId: 'stale-B', turnId: 'ub-1' })
    const pa2 = executor.run(a2.options)
    const pb1 = executor.run(b1.options)
    await waitFor(() => started.length === 3, 'a2 and b1 started')
    const phys = fleet.phys[0]
    const sA2 = started.find(r => r.threadId === sA && r.turnId !== oldTurnId)
    const sB1 = started.find(r => r.threadId !== sA)

    // Inject stale previous-turn delta/completed/approval, foreign thread events and stray resolution.
    phys.send({ method: 'item/agentMessage/delta', params: { threadId: sA, turnId: oldTurnId, itemId: 'old', delta: '[STALE]' } })
    phys.send({ method: 'turn/completed', params: { threadId: sA, turnId: oldTurnId, turn: { id: oldTurnId, status: 'completed' } } })
    const staleReq = phys.serverRequest('item/commandExecution/requestApproval', { threadId: sA, turnId: oldTurnId, itemId: 'old-cmd', command: 'rm -rf stale' })
    const foreignReq = phys.serverRequest('item/commandExecution/requestApproval', { threadId: 'ghost-thread', turnId: 'ghost-turn', itemId: 'g-cmd', command: 'rm -rf ghost' })
    phys.send({ method: 'item/agentMessage/delta', params: { threadId: 'ghost-thread', turnId: 'ghost-turn', itemId: 'g', delta: '[FOREIGN]' } })
    phys.send({ method: 'serverRequest/resolved', params: { threadId: sA, requestId: 999999 } })
    await waitFor(() => phys.repliesById.has(staleReq) && phys.repliesById.has(foreignReq), 'stale/foreign approvals declined')
    assert.equal(a2.approvals.length, 0)
    assert.equal(b1.approvals.length, 0)

    phys.send({ method: 'item/agentMessage/delta', params: { threadId: sA, turnId: sA2.turnId, itemId: 'ok-a', delta: '[A2:ok]' } })
    phys.send({ method: 'item/agentMessage/delta', params: { threadId: sB1.threadId, turnId: sB1.turnId, itemId: 'ok-b', delta: '[B1:ok]' } })
    completeTurn(phys, sA2)
    const ra2 = await pa2
    assert.equal(ra2.status, 'completed')

    // Idle thread/closed on A must not kill active B on the same physical child.
    phys.send({ method: 'thread/closed', params: { threadId: sA } })
    await tick()
    completeTurn(phys, sB1)
    const rb1 = await pb1
    assert.equal(rb1.status, 'completed')
    assert.equal(deltasOf(a2.events), '[A2:ok]')
    assert.equal(deltasOf(b1.events), '[B1:ok]')
    assert.equal(fleet.phys.length, 1)

    // After thread/closed, A re-opens cleanly on the same physical child.
    const a3 = makeTurnOptions({ threadId: 'stale-A', turnId: 'ua-3', sessionId: sA })
    const pa3 = executor.run(a3.options)
    await waitFor(() => started.length === 4, 'a3 started after thread/closed')
    completeTurn(phys, started[3])
    assert.equal((await pa3).status, 'completed')
    assert.equal(fleet.phys.length, 1)
    console.log('7. stale turn, foreign thread and idle thread/closed isolation passed')
  } finally {
    await executor.close()
  }
}

async function testGenerativeInterleavedSequences() {
  const seeds = [11, 29, 47, 83]
  for (const seed of seeds) {
    const rng = mulberry32(seed)
    const trace = []
    const threads = [
      { id: 'g-0', instanceId: 'codex.0' },
      { id: 'g-1', instanceId: 'codex.0' },
      { id: 'g-2', instanceId: 'codex.0' },
      { id: 'g-3', instanceId: 'codex.1' },
      { id: 'g-4', instanceId: 'codex.1' },
    ]
    const active = new Map() // turnKey -> state
    const pendingAck = [] // { phys, rec, state }
    const sessions = new Map() // threadId -> sessionId
    const history = [] // { threadId, sessionId, turnId, phys }
    const promptCounts = new Map()
    const physScope = new Map() // pid -> instanceId
    let seq = 0

    const fleet = createFakeFleet({
      onTurnStart(phys, rec) {
        const tag = rec.params.input?.[0]?.text ?? ''
        const state = active.get(tag)
        if (state) {
          state.submitted = true
          state.phys = phys
          state.nativeTurnId = rec.turnId
          state.sessionId = rec.threadId
          sessions.set(state.threadId, rec.threadId)
          promptCounts.set(tag, (promptCounts.get(tag) ?? 0) + 1)
          assert.equal(promptCounts.get(tag), 1, `seed ${seed}: prompt replayed for ${tag}`)
          if (physScope.has(phys.pid)) assert.equal(physScope.get(phys.pid), state.instanceId, `seed ${seed}: cross-instance pid sharing`)
          else physScope.set(phys.pid, state.instanceId)
          // Same-scope concurrently active turns must share the same live physical pid.
          for (const other of active.values()) {
            if (other !== state && other.phys && !other.phys.crashed && !other.phys.closed && other.instanceId === state.instanceId) {
              assert.equal(other.phys.pid, phys.pid, `seed ${seed}: concurrent same-scope turns split across pids`)
            }
          }
          pendingAck.push({ phys, rec, state })
        } else {
          phys.reply(rec.id, { turn: { id: rec.turnId } })
          phys.send({ method: 'turn/completed', params: { threadId: rec.threadId, turnId: rec.turnId, turn: { id: rec.turnId, status: 'completed' } } })
        }
        return true
      },
    })
    const executor = createTurnExecutor(() => false, null, fleet.launch, undefined, undefined, { sharedCodex: true })

    function assertTagIsolation() {
      for (const state of active.values()) {
        for (const ev of state.turn.events) {
          if (ev.type === 'delta') {
            assert.ok(ev.text.startsWith(`[${state.key}:`), `seed ${seed}: delta leaked "${ev.text}" into ${state.key}`)
          }
        }
        for (const p of state.turn.approvals) {
          assert.ok(p.detail.includes(state.key), `seed ${seed}: approval leaked "${p.detail}" into ${state.key}`)
        }
      }
    }

    async function finishState(state, expected) {
      const res = await state.promise
      active.delete(state.key)
      if (state.nativeTurnId && state.phys) {
        history.push({ threadId: state.threadId, sessionId: state.sessionId, turnId: state.nativeTurnId, phys: state.phys })
        if (history.length > 16) history.shift()
      }
      assertTagIsolation()
      for (const ev of state.turn.events) {
        if (ev.type === 'delta') assert.ok(ev.text.startsWith(`[${state.key}:`), `seed ${seed}: final delta leaked "${ev.text}" into ${state.key}`)
      }
      if (expected) assert.equal(res.status, expected, `seed ${seed} ${state.key}: trace=${trace.slice(-12).join(',')}`)
    }

    let ok = false
    try {
      for (let step = 0; step < 50; step++) {
        const roll = rng()
        if (roll < 0.30) {
          const t = threads[Math.floor(rng() * threads.length)]
          if ([...active.values()].some(s => s.threadId === t.id)) continue
          const key = `S${seed}-T${++seq}`
          trace.push(`start:${t.id}:${key}`)
          const controller = new AbortController()
          const pendingApprovals = []
          const turn = makeTurnOptions({
            threadId: t.id, instanceId: t.instanceId, turnId: key, text: key,
            sessionId: sessions.get(t.id) ?? null, controller,
            approve: prompt => {
              turn.approvals.push(prompt)
              const d = defer()
              pendingApprovals.push(d)
              return d.promise
            },
          })
          const state = { key, threadId: t.id, instanceId: t.instanceId, turn, controller, pendingApprovals, approvalIds: [], acked: false, submitted: false }
          active.set(key, state)
          state.promise = executor.run(turn.options)
          await waitFor(() => state.submitted, `submitted ${key}`)
        } else if (roll < 0.48 && pendingAck.length) {
          const idx = Math.floor(rng() * pendingAck.length)
          const item = pendingAck.splice(idx, 1)[0]
          if (item.phys.crashed || item.phys.closed || !active.has(item.state.key)) continue
          trace.push(`ack:${item.state.key}`)
          item.state.acked = true
          item.phys.reply(item.rec.id, { turn: { id: item.rec.turnId } })
          await tick()
        } else if (roll < 0.62 && active.size) {
          const list = [...active.values()].filter(s => s.phys && !s.phys.crashed && !s.phys.closed)
          if (!list.length) continue
          const state = list[Math.floor(rng() * list.length)]
          trace.push(`${state.acked ? 'delta' : 'early'}:${state.key}`)
          state.phys.send({ method: 'item/agentMessage/delta', params: { threadId: state.sessionId, turnId: state.nativeTurnId, itemId: 'd-' + seq, delta: `[${state.key}:${step}]` } })
          await tick()
        } else if (roll < 0.70 && history.length) {
          const old = history[Math.floor(rng() * history.length)]
          if (old.phys.crashed || old.phys.closed) continue
          trace.push(`stale:${old.turnId}`)
          old.phys.send({ method: 'item/agentMessage/delta', params: { threadId: old.sessionId, turnId: old.turnId, itemId: 'st', delta: `[STALE:${old.turnId}]` } })
          old.phys.send({ method: 'turn/completed', params: { threadId: old.sessionId, turnId: old.turnId, turn: { id: old.turnId, status: 'completed' } } })
          await tick()
        } else if (roll < 0.78 && active.size) {
          const list = [...active.values()].filter(s => s.acked && s.phys && !s.phys.crashed && !s.phys.closed)
          if (!list.length) continue
          const state = list[Math.floor(rng() * list.length)]
          if (rng() < 0.5) {
            trace.push(`approve:${state.key}`)
            const reqId = state.phys.serverRequest('item/commandExecution/requestApproval', {
              threadId: state.sessionId, turnId: state.nativeTurnId, itemId: 'ap-' + step,
              command: 'cmd ' + state.key, availableDecisions: ['accept', 'decline', 'cancel'],
            })
            state.approvalIds.push(reqId)
            await tick()
          } else if (state.pendingApprovals.length) {
            trace.push(`accept:${state.key}`)
            state.pendingApprovals.shift().resolve('accept')
            await tick()
          }
        } else if (roll < 0.85 && active.size) {
          const list = [...active.values()]
          const state = list[Math.floor(rng() * list.length)]
          trace.push(`cancel:${state.key}`)
          state.controller.abort()
          const idx = pendingAck.findIndex(x => x.state === state)
          if (idx >= 0) {
            const item = pendingAck.splice(idx, 1)[0]
            if (!item.phys.crashed && !item.phys.closed) {
              item.state.acked = true
              item.phys.reply(item.rec.id, { turn: { id: item.rec.turnId } })
            }
          }
          await finishState(state, 'cancelled')
        } else if (roll < 0.92 && active.size) {
          const list = [...active.values()].filter(s => s.acked && s.phys && !s.phys.crashed && !s.phys.closed &&
            s.approvalIds.every(id => s.phys.repliesById.has(id)))
          if (!list.length) continue
          const state = list[Math.floor(rng() * list.length)]
          trace.push(`complete:${state.key}`)
          state.phys.send({ method: 'turn/completed', params: { threadId: state.sessionId, turnId: state.nativeTurnId, turn: { id: state.nativeTurnId, status: 'completed' } } })
          await finishState(state, 'completed')
        } else if (roll < 0.95) {
          const idle = threads.find(t => ![...active.values()].some(s => s.threadId === t.id))
          if (idle) {
            trace.push(`release:${idle.id}`)
            await executor.release(idle.id)
          }
        } else if (roll < 0.97 && history.length) {
          const old = history.find(h => !h.phys.crashed && !h.phys.closed && ![...active.values()].some(s => s.threadId === h.threadId))
          if (!old) continue
          trace.push(`threadClosed:${old.sessionId}`)
          old.phys.send({ method: 'thread/closed', params: { threadId: old.sessionId } })
          await tick()
        } else if (roll < 0.985) {
          const alive = fleet.phys.filter(p => !p.closed && !p.crashed)
          if (!alive.length) continue
          const phys = alive[Math.floor(rng() * alive.length)]
          const victims = [...active.values()].filter(s => s.phys === phys)
          trace.push(`crash:${phys.pid}:${victims.length}`)
          const mode = ['eof', 'exit', 'error'][Math.floor(rng() * 3)]
          phys.crash(mode)
          for (const v of victims) {
            const idx = pendingAck.findIndex(x => x.state === v)
            if (idx >= 0) pendingAck.splice(idx, 1)
            await finishState(v, 'unknown')
          }
        } else {
          const inst = rng() < 0.5 ? 'codex.0' : 'codex.1'
          if ([...active.values()].some(s => s.instanceId === inst)) continue
          trace.push(`releaseInst:${inst}`)
          executor.releaseInstance(inst)
        }
        assertTagIsolation()
      }

      // Drain remaining active turns cleanly and verify invariants.
      for (const item of pendingAck.splice(0)) {
        if (!item.phys.crashed && !item.phys.closed && active.has(item.state.key)) {
          item.state.acked = true
          item.phys.reply(item.rec.id, { turn: { id: item.rec.turnId } })
        }
      }
      for (const state of [...active.values()]) {
        if (state.phys && !state.phys.crashed && !state.phys.closed && state.nativeTurnId) {
          await waitFor(() => {
            while (state.pendingApprovals.length) state.pendingApprovals.shift().resolve('decline')
            return state.approvalIds.every(id => state.phys.repliesById.has(id))
          }, `drain approvals ${state.key}`)
          completeTurn(state.phys, { threadId: state.sessionId, turnId: state.nativeTurnId })
        }
        await finishState(state)
      }
      assert.ok(fleet.phys.every(p => p.initCount <= 1), `seed ${seed}: physical child initialized more than once`)
      ok = true
    } finally {
      await executor.close()
      if (ok) assert.ok(fleet.phys.every(p => p.closed || p.crashed))
      else for (const p of fleet.phys) p.close()
    }
  }
  console.log('8. generative interleaved sequences (4 seeds x 50 ops) passed')
}

async function testConfigReadExcludeForcesExclusive() {
  const fleet = createFakeFleet({
    onRequest(phys, msg) {
      if (msg.method !== 'config/read') return false
      const exclude = fleet.phys.indexOf(phys) === 0 ? ['CHONKYFISH_*'] : []
      phys.reply(msg.id, { layers: [], config: { shell_environment_policy: { exclude } } })
      return true
    },
  })
  const executor = createTurnExecutor(plugin => plugin === workDetails, null, fleet.launch, undefined, undefined, { sharedCodex: true })
  let ok = false
  try {
    const turn = makeTurnOptions({ threadId: 'excl-A', turnId: 'ue-1', text: 'must-use-exclusive' })
    const res = await executor.run(turn.options)
    assert.equal(res.status, 'completed')
    assert.equal(fleet.phys.length, 2, 'exclude CHONKYFISH_* must trigger forceExclusive fallback')
    assert.ok(fleet.phys[0].requests.some(m => m.method === 'config/read'), 'shared connection must probe config/read')
    assert.equal(fleet.phys[0].starts.length, 0, 'shared connection must not send prompt when config excludes CHONKYFISH_*')
    assert.equal(fleet.phys[1].starts.length, 1, 'exclusive fallback must deliver prompt once')
    assert.equal(turn.getPid(), fleet.phys[1].pid)
    console.log('9. config/read exclude CHONKYFISH_* forces exclusive without prompt on shared passed')
    ok = true
  } finally {
    await executor.close()
    if (!ok) for (const p of fleet.phys) p.close()
  }
}

async function benchmarkExclusiveVsShared() {
  const N = 16
  async function runBatch(sharedCodex) {
    const fleet = createFakeFleet()
    const executor = createTurnExecutor(() => false, null, fleet.launch, undefined, undefined, { sharedCodex })
    const start = performance.now()
    try {
      await Promise.all(Array.from({ length: N }, (_, i) =>
        executor.run(makeTurnOptions({ threadId: 'bench-' + i, turnId: 'bt-' + i }).options)
      ))
      const elapsedMs = performance.now() - start
      return {
        launches: fleet.phys.length,
        inits: fleet.phys.reduce((n, p) => n + p.initCount, 0),
        elapsedMs: Number(elapsedMs.toFixed(2)),
      }
    } finally {
      await executor.close()
    }
  }
  const baseline = await runBatch(false)
  const shared = await runBatch(true)
  assert.equal(baseline.launches, N)
  assert.equal(shared.launches, 1)
  assert.equal(shared.inits, 1)
  console.log(`10. benchmark (N=${N} fake CLI): exclusive=${JSON.stringify(baseline)} shared=${JSON.stringify(shared)}`)
}

async function testHostWakeWriterIsolation() {
  const random = mulberry32(32600)
  const failures = [
    ['already has an active writer', /占用/],
    ['no rollout found for thread id', /历史记录/],
    ['invalid request', /-32600/],
  ]
  for (let i = 0; i < 16; i++) {
    let tools = false, stops = 0
    const failure = failures[i % 4]
    let reject = !!failure
    const fleet = createFakeFleet({
      onThread(phys, rec) {
        if (rec.method !== 'thread/resume' || !reject) return false
        reject = false
        phys.replyError(rec.id, { code: -32600, message: 'SECRET ' + failure[0], data: 'SECRET' })
        return true
      },
    })
    const executor = createTurnExecutor(k => tools && k === workDetails, null, fleet.launch, undefined, undefined, { sharedCodex: true })
    const group = backgroundGroup(() => {})
    const pending = Array.from({ length: 3 + Math.floor(random() * 4) }, (_, j) => 'agent-' + j)
    const observe = (agentId, status) => group.observe({ type: 'agent', helper: true, agentId, status }, agentId)
    for (const id of pending) observe(id, 'running')
    for (const item of group.items.values()) item.stop = () => stops++
    const run = extra => executor.run(makeTurnOptions({ threadId: 'parent', ...extra }).options)
    try {
      const { sessionId } = await run({ background: group })
      assert.ok(sessionId)
      let sent = 1
      while (pending.length) {
        const [id] = pending.splice(Math.floor(random() * pending.length), 1)
        observe(id, 'completed')
        group.results.length = 0
        if (!pending.length) {
          group.wakePending = true
          group.close()
        }
        tools = !tools // Force the virtual channel to reopen on the same writer.
        const expectFailure = reject
        const result = await run({ wake: true, sessionId, canResume: () => true, text: id, background: backgroundGroup(() => {}) })
        if (expectFailure) {
          assert.equal(result.status, 'failed')
          assert.equal(result.keepHostBackground, true)
          assert.match(result.error, failure[1])
          assert.doesNotMatch(result.error, /SECRET/)
          if (i % 2) {
            const manual = await run({ sessionId, text: '继续', background: backgroundGroup(() => {}) })
            assert.equal(manual.status, 'completed')
            assert.equal(manual.sessionId, sessionId)
            sent++
          }
        } else {
          assert.equal(result.status, 'completed')
          assert.equal(result.sessionId, sessionId)
          sent++
        }
        assert.equal(stops, 0)
        assert.equal(group.items.size, pending.length)
        assert.equal(fleet.phys.length, 1)
        assert.equal(fleet.phys[0].starts.length, sent)
        assert.ok(fleet.phys[0].threadRequests.every(r => r.threadId === sessionId))
      }
    } finally { await executor.close() }
  }
  console.log('11. randomized host completions preserve writer, siblings and at-most-once submission')
}

async function testWriterHandoff() {
  for (const busy of [true, false]) {
    let sibling
    const fleet = createFakeFleet({
      onTurnStart(phys, rec) {
        if (rec.params.input[0].text !== 'hold') return false
        sibling = rec
        phys.reply(rec.id, { turn: { id: rec.turnId } })
        return true
      },
      onThread(phys, rec) {
        if (rec.method !== 'thread/resume') return false
        assert.equal(fleet.phys[0].closed, !busy)
        if (!busy) return false
        phys.replyError(rec.id, { code: -32600, message: 'thread already has an active writer' })
        return true
      },
    })
    const executor = createTurnExecutor(() => false, null, fleet.launch, undefined, undefined, { sharedCodex: true })
    const run = extra => executor.run(makeTurnOptions(extra).options)
    try {
      const { sessionId } = await run({ threadId: 'a' })
      await executor.release('a')
      const running = busy && run({ threadId: 'b', text: 'hold' })
      if (busy) await waitFor(() => sibling)
      const result = await run({ threadId: 'a', sessionId, runtime: { args: ['--strict-config'] } })
      assert.equal(fleet.phys.length, 2)
      assert.equal(fleet.phys[1].starts.length, busy ? 0 : 1)
      if (busy) {
        assert.match(result.error, /占用/)
        completeTurn(fleet.phys[0], sibling)
        assert.equal((await running).status, 'completed')
      } else assert.equal(result.sessionId, sessionId)
    } finally { await executor.close() }
  }
  console.log('12. incompatible runtime hands off idle writer only')
}

try {
  process.env.CHONKYFISH_WORK_ISSUE = buildWorkIssue(root)
  process.env.CHONKYFISH_WORK_MEMORY = buildWorkMemory(root)
  for (const tool of ['visual', 'browser']) {
    const path = join(root, DESKTOP.files[tool === 'visual' ? 'workVisual' : 'workBrowser'])
    writeFileSync(path, '')
    process.env['CHONKYFISH_WORK_' + tool.toUpperCase()] = path
  }
  await testCompatibleBarrierInterleavedAndEnvIsolation()
  await testApprovalAndCancelOneSideContinues()
  await testIdleTimeoutStaysResidentAndRecovers()
  await testBackgroundVerifyStopAndWake()
  await testCrashDoesNotReplayAndSetupRetry()
  await testInstanceAndScopeIsolation()
  await testStaleAndClosedEvents()
  await testGenerativeInterleavedSequences()
  await testConfigReadExcludeForcesExclusive()
  await benchmarkExclusiveVsShared()
  await testHostWakeWriterIsolation()
  await testWriterHandoff()
  console.log('ALL codex shared tests passed')
} finally {
  mock.timers.reset()
  rmSync(root, { recursive: true, force: true })
}
