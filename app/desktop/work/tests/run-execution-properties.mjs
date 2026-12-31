// Permanent fixed-seed property tests covering execution-group gaps:
// codexScope canonical oracle, single-pass surrogate oracle, prepareResume/writer handoff
// pool state machine, shared-Codex -32600/reopen/commit-phase/cancel/unknown-no-replay,
// turnToolBridge real-socket safety, disableCodexMcpOverrides quoting, and workRunner lifecycle.
// Never touches .ai/, real CLIs, or real user profiles.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { backgroundGroup } from '../background.ts'
import { cliEnvironment, disableCodexMcpOverrides, launchArguments, workToolEnvKeys } from '../cli.ts'
import { codexThreadConfig } from '../codex-environment.ts'
import { codexScope, createCodexPool } from '../codex-pool.ts'
import { drivers } from '../drivers.ts'
import { workDetails } from '../manifest.ts'
import { workRunner } from '../runner.ts'
import { connectTool } from '../tool-socket.ts'
import { createTurnExecutor } from '../turn-executor.ts'
import { turnToolBridge } from '../turn-tool-bridge.ts'

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const tick = () => new Promise(resolve => setImmediate(resolve))
const waitFor = async (pred, label, max = 300) => {
  for (let i = 0; i < max; i++) {
    if (pred()) return
    await tick()
  }
  assert.fail('Timed out waiting for: ' + label)
}
const defer = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Independent reference oracle matching original canonicalize + JSON.stringify + sha256.
const ORACLE_FAIL = Symbol('fail')
function oracleCanonicalize(value, seen = new Set()) {
  if (value === null) return null
  const t = typeof value
  if (t === 'boolean' || t === 'string') return value
  if (t === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : ORACLE_FAIL
  if (t === 'bigint') return { $bigint: value.toString() }
  if (t !== 'object' || seen.has(value)) return ORACLE_FAIL
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (const item of value) {
        if (item === undefined) { out.push({ $undef: 1 }); continue }
        const c = oracleCanonicalize(item, seen)
        if (c === ORACLE_FAIL) return ORACLE_FAIL
        out.push(c)
      }
      return out
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return ORACLE_FAIL
    const out = {}
    for (const k of Object.keys(value).sort()) {
      if (value[k] === undefined) continue
      const c = oracleCanonicalize(value[k], seen)
      if (c === ORACLE_FAIL) return ORACLE_FAIL
      out[k] = c
    }
    return out
  } finally { seen.delete(value) }
}
const oracleDigest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex')

function makeFakeChild(pid) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
  })
}

function makeFakeFleet(handlers = {}) {
  const physList = []
  let nextPid = 20000
  let nextSession = 0
  let nextTurn = 0
  function launch(provider, cwd, signal, env, runtime) {
    const pid = ++nextPid
    const child = makeFakeChild(pid)
    const phys = {
      pid, provider, cwd, env: env ? { ...env } : env, runtime, child,
      closed: false, crashed: false, closes: 0,
      threadRequests: [], starts: [], interrupts: [], requests: [],
      send(msg) {
        if (phys.closed || phys.crashed || child.stdout.writableEnded || child.stdout.destroyed) return
        child.stdout.write(JSON.stringify(msg) + '\n')
      },
      reply(id, result) { phys.send({ id, result }) },
      replyError(id, error) { phys.send({ id, error }) },
      crash() {
        if (phys.closed || phys.crashed) return
        phys.crashed = true
        child.exitCode = 1
        child.stdout.end()
        child.emit('exit', 1, null)
      },
      close() {
        phys.closes++
        if (phys.closed) return Promise.resolve()
        phys.closed = true
        child.killed = true
        child.exitCode = 0
        child.stdin.end()
        child.stdout.end()
        child.stderr.end()
        child.emit('exit', 0, null)
        return Promise.resolve()
      },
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
        if (!msg.method) continue
        if (msg.method === 'initialize') {
          phys.reply(msg.id, { userAgent: 'fake-codex' })
        } else if (msg.method === 'initialized') {
          // noop
        } else if (msg.method === 'config/read') {
          phys.requests.push(msg)
          if (handlers.onConfigRead?.(phys, msg) === true) continue
          phys.reply(msg.id, { layers: [], config: { shell_environment_policy: {} } })
        } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
          const threadId = msg.method === 'thread/resume' ? msg.params.threadId : 's-' + (++nextSession)
          const rec = { id: msg.id, method: msg.method, params: msg.params, threadId }
          phys.threadRequests.push(rec)
          if (handlers.onThread?.(phys, rec) === true) continue
          phys.reply(msg.id, { thread: { id: threadId, cwd: msg.params.cwd }, cwd: msg.params.cwd, model: 'm' })
        } else if (msg.method === 'thread/unsubscribe') {
          phys.requests.push(msg)
          phys.reply(msg.id, { status: 'unsubscribed' })
        } else if (msg.method === 'thread/inject_items') {
          phys.reply(msg.id, {})
        } else if (msg.method === 'turn/start') {
          const turnId = 'turn-' + (++nextTurn)
          const rec = { id: msg.id, params: msg.params, threadId: msg.params.threadId, turnId }
          phys.starts.push(rec)
          if (handlers.onTurnStart?.(phys, rec) === true) continue
          phys.reply(msg.id, { turn: { id: turnId } })
          phys.send({ method: 'turn/completed', params: { threadId: rec.threadId, turnId, turn: { id: turnId, status: 'completed' } } })
        } else if (msg.method === 'turn/interrupt') {
          phys.interrupts.push(msg)
          phys.send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turnId: msg.params.turnId, turn: { id: msg.params.turnId, status: 'interrupted' } } })
        } else {
          phys.requests.push(msg)
          phys.reply(msg.id, {})
        }
      }
    })
    physList.push(phys)
    return { child, close: () => phys.close() }
  }
  return { phys: physList, launch }
}

test('codexScope matches independent canonical-JSON oracle across 250 randomized nested inputs', () => {
  const rng = mulberry32(0x5c09e001)
  const keys = ['a', 'b', 'z', 'alpha', '中文', 'k"q', 'k\\s', '0']
  const genValue = depth => {
    const r = rng()
    if (depth <= 0 || r < 0.45) {
      return pick(rng, [null, true, false, 0, -0, 1, -42.5, 123n, -9n, '', 'plain', 'a"b\\c\n\0', '🐟', 'line\u2028sep'])
    }
    if (r < 0.72) {
      const len = Math.floor(rng() * 4)
      return Array.from({ length: len }, () => (rng() < 0.2 ? undefined : genValue(depth - 1)))
    }
    const obj = rng() < 0.2 ? Object.create(null) : {}
    const count = Math.floor(rng() * 4)
    for (let i = 0; i < count; i++) {
      obj[pick(rng, keys)] = rng() < 0.2 ? undefined : genValue(depth - 1)
    }
    return obj
  }
  const shuffleObj = value => {
    if (Array.isArray(value)) return value.map(shuffleObj)
    if (!value || typeof value !== 'object') return value
    const ks = Object.keys(value)
    for (let i = ks.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[ks[i], ks[j]] = [ks[j], ks[i]]
    }
    const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
    for (const k of ks) out[k] = shuffleObj(value[k])
    return out
  }

  for (let i = 0; i < 250; i++) {
    const env = { HOME: '/h', CODEX_HOME: '/c', XDG_CONFIG_HOME: rng() < 0.5 ? '/x' : undefined, SECRET: 's-' + i }
    const runtime = rng() < 0.1 ? undefined : { generation: pick(rng, ['g1', 1, undefined]), extra: genValue(2), env: rng() < 0.2 ? undefined : { API: 'tok-' + i, nested: genValue(1) } }
    const mcpServers = Array.from({ length: Math.floor(rng() * 3) }, () => genValue(2))
    const input = {
      instanceId: pick(rng, [undefined, 'codex', 'codex.alt']),
      provider: 'codex',
      cwd: '/repo/' + (i % 5),
      project: pick(rng, [null, { device: 'd' + (i % 2), inode: 'i' + (i % 3) }]),
      binaryIdentity: pick(rng, [null, undefined, 'bin-1']),
      mcpServers,
      runtime,
      processEnv: env,
    }
    const normInstance = input.instanceId ?? input.provider
    const gen = input.runtime?.generation ?? ''
    const cRt = input.runtime === undefined ? null : oracleCanonicalize(input.runtime)
    const cMcp = oracleCanonicalize(input.mcpServers)
    const cEnv = oracleCanonicalize(input.processEnv)
    const cAcct = oracleCanonicalize({
      codexHome: env.CODEX_HOME ?? '',
      home: env.HOME ?? '',
      xdgConfigHome: env.XDG_CONFIG_HOME ?? null,
      env: input.runtime?.env ?? null,
    })
    assert.ok(cRt !== ORACLE_FAIL && cMcp !== ORACLE_FAIL && cEnv !== ORACLE_FAIL && cAcct !== ORACLE_FAIL)
    const expectedKey = oracleDigest({
      provider: input.provider, instanceId: normInstance, generation: gen,
      binaryIdentity: input.binaryIdentity ?? null, cwd: input.cwd,
      device: input.project?.device ?? null, inode: input.project?.inode ?? null,
      env: cEnv, mcpServers: cMcp, runtime: cRt,
    })
    const expectedAcct = oracleDigest(cAcct)
    const actual = codexScope(input)
    assert.ok(actual)
    assert.equal(actual.key, expectedKey, `iter ${i} scope key mismatch`)
    assert.equal(actual.accountKey, expectedAcct, `iter ${i} accountKey mismatch`)
    assert.ok(!actual.key.includes('s-' + i) && !actual.key.includes('tok-' + i))
    assert.ok(!actual.accountKey.includes('s-' + i) && !actual.accountKey.includes('tok-' + i))

    // Key-order permutation invariance.
    const permuted = codexScope({
      ...input,
      processEnv: shuffleObj(input.processEnv),
      runtime: input.runtime === undefined ? undefined : shuffleObj(input.runtime),
      mcpServers: shuffleObj(input.mcpServers),
    })
    assert.deepEqual(permuted, actual)
  }

  // Non-canonical inputs fail closed.
  const cyclic = {}
  cyclic.self = cyclic
  for (const bad of [cyclic, { n: NaN }, { n: Infinity }, { n: -Infinity }, { d: new Date() }, { m: new Map() }, { s: new Set() }, { r: /x/ }, { f: () => {} }, { y: Symbol('s') }]) {
    assert.equal(codexScope({ provider: 'codex', cwd: '/r', runtime: bad, processEnv: {} }), null)
  }
  // -0 vs +0 equivalence and bigint distinctness from number/string.
  assert.deepEqual(
    codexScope({ provider: 'codex', cwd: '/r', runtime: { v: -0 }, processEnv: {} }),
    codexScope({ provider: 'codex', cwd: '/r', runtime: { v: 0 }, processEnv: {} }),
  )
  assert.notEqual(
    codexScope({ provider: 'codex', cwd: '/r', runtime: { v: 1n }, processEnv: {} }).key,
    codexScope({ provider: 'codex', cwd: '/r', runtime: { v: 1 }, processEnv: {} }).key,
  )
  assert.notEqual(
    codexScope({ provider: 'codex', cwd: '/r', runtime: { v: 1n }, processEnv: {} }).key,
    codexScope({ provider: 'codex', cwd: '/r', runtime: { v: '1' }, processEnv: {} }).key,
  )
})

test('codexThreadConfig single-pass surrogate and null check matches ES2024 isWellFormed oracle (400 inputs)', () => {
  const rng = mulberry32(0xe4700002)
  const pieces = ['a', '中文', '🐟', '\ud83d', '\udc1f', '\ud800', '\udfff', '\udc00\ud800', '\0', '=', ' ', '\\', '"']
  for (let i = 0; i < 400; i++) {
    const key = pick(rng, workToolEnvKeys)
    let value = ''
    const n = Math.floor(rng() * 5)
    for (let j = 0; j < n; j++) value += pick(rng, pieces)
    const oracleOk = value === '' || (value.isWellFormed() && !value.includes('\0'))
    const env = Object.create(null)
    env[key] = value
    const out = codexThreadConfig(env)
    if (!oracleOk) {
      assert.equal(out, null, `expected null for ${JSON.stringify(value)}`)
    } else if (value === '') {
      assert.deepEqual(out, {})
    } else {
      assert.equal(out['shell_environment_policy.set.' + key], value)
    }
  }
})

test('prepareResume and pool state machine protect active/bg siblings and other instances across 3 seeds', async () => {
  const instances = ['codex.a', 'codex.b']
  const sessionPool = ['s0', 's1', 's2', 's3', 's4']
  for (const seed of [0x32600003, 0x32600004, 0x32600005]) {
    const rng = mulberry32(seed)
    const physMap = new Map()
    let nextPid = 1000
    const launch = (provider, cwd, signal) => {
      const pid = ++nextPid
      const child = makeFakeChild(pid)
      const rec = { pid, closes: 0, closed: false, onClose: null, onRetire: null }
      physMap.set(child, rec)
      signal?.addEventListener('abort', () => { rec.aborted = true }, { once: true })
      return {
        child,
        close() {
          rec.closes++
          rec.closed = true
          child.exitCode = 0
          child.stdin.end()
          child.stdout.end()
          child.emit('exit', 0, null)
          return Promise.resolve()
        },
      }
    }
    const createMultiplexer = (cli, hooks) => {
      const rec = physMap.get(cli.child)
      rec.onClose = hooks.onClose
      rec.onRetire = hooks.onRetire
      let closed = false
      return {
        open() {
          const v = makeFakeChild(rec.pid)
          return { child: v, close() { v.exitCode = 0; v.stdin.end(); v.stdout.end() } }
        },
        close() {
          if (closed) return Promise.resolve()
          closed = true
          return cli.close()
        },
      }
    }
    const pool = createCodexPool({ launch, createMultiplexer, maxIdleProcesses: 3, maxEmptyProcesses: 2 })
    const leases = new Map() // id -> { lease, scope, state, bg, allowedClose }
    let nextId = 1
    const dropFor = (proc, onlyNonBg) => {
      for (const [id, item] of [...leases]) {
        if (item.lease.process !== proc) continue
        if (onlyNonBg && (item.state === 'active' || item.bg)) continue
        item.allowedClose = true
        item.lease.cli.close()
        leases.delete(id)
      }
    }
    const gens = new Map([['codex.a', 'g0'], ['codex.b', 'g0']])
    const scopes = ['/w0', '/w1', '/w2']
    const makeScope = (instanceId, cwd) => codexScope({
      instanceId, provider: 'codex', cwd, project: { device: '1', inode: cwd },
      binaryIdentity: 'b1', runtime: { generation: gens.get(instanceId), homePath: '/h/' + instanceId },
      processEnv: { HOME: '/u', CODEX_HOME: '/h/' + instanceId },
    })

    for (let step = 0; step < 250; step++) {
      const r = rng()
      if (r < 0.30) {
        const instanceId = pick(rng, instances)
        const cwd = pick(rng, scopes)
        const scope = makeScope(instanceId, cwd)
        const lease = pool.acquire({
          ...scope, provider: 'codex', cwd, runtime: { generation: gens.get(instanceId), homePath: '/h/' + instanceId },
          onDisconnect: (proc, reason) => dropFor(proc, reason === 'stale'),
        })
        leases.set(nextId++, { lease, scope, state: 'active', bg: false, allowedClose: false })
      } else if (r < 0.44 && leases.size) {
        const item = pick(rng, [...leases.values()])
        item.lease.rememberSession(pick(rng, sessionPool))
      } else if (r < 0.56 && leases.size) {
        const item = pick(rng, [...leases.values()])
        item.state = rng() < 0.4 ? 'active' : 'parked'
        item.bg = rng() < 0.35
        item.lease.setState(item.state, item.bg)
        pool.trim()
      } else if (r < 0.72) {
        // prepareResume must NEVER close/drain any active/bg writer or any foreign instance process.
        const instanceId = pick(rng, instances)
        const sid = pick(rng, sessionPool)
        const targetScope = makeScope(instanceId, pick(rng, scopes))
        const activeSnapshot = [...leases.values()].filter(l => (l.state === 'active' || l.bg) && !l.lease.process.closed)
        const foreignSnapshot = [...leases.values()].filter(l => l.scope.instanceId !== instanceId && !l.lease.process.closed)
        const maybeStop = pool.prepareResume(instanceId, sid, rng() < 0.2 ? null : targetScope.key)
        if (maybeStop) await maybeStop
        for (const l of activeSnapshot) {
          assert.equal(l.lease.process.closed, false, `seed=${seed} step=${step} prepareResume closed active/bg writer`)
        }
        for (const l of foreignSnapshot) {
          assert.equal(l.lease.process.closed, false, `seed=${seed} step=${step} prepareResume touched foreign instance`)
        }
      } else if (r < 0.84 && leases.size) {
        const [id, item] = pick(rng, [...leases.entries()])
        item.allowedClose = true
        await item.lease.cli.close()
        // Duplicate close must stay idempotent.
        await item.lease.cli.close()
        leases.delete(id)
      } else if (r < 0.90) {
        gens.set(pick(rng, instances), 'g' + step)
      } else if (r < 0.95) {
        const instanceId = pick(rng, instances)
        for (const item of leases.values()) if (item.scope.instanceId === instanceId) item.allowedClose = true
        await pool.releaseInstance(instanceId)
        for (const [id, item] of [...leases]) if (item.scope.instanceId === instanceId) leases.delete(id)
      } else if (leases.size) {
        const item = pick(rng, [...leases.values()])
        const proc = item.lease.process
        for (const other of leases.values()) if (other.lease.process === proc) other.allowedClose = true
        physMap.get(proc.cli.child)?.onRetire?.()
      }

      const stats = pool.stats()
      assert.equal(stats.handles, leases.size)
      assert.equal(stats.launches - stats.closes, stats.processes)
      assert.ok(stats.emptyProcesses <= 2)
      if (stats.emptyProcesses > 0) assert.ok(stats.emptyProcesses + stats.parkedOnlyProcesses <= 3)
      for (const rec of physMap.values()) {
        if (rec.closed) assert.equal(rec.closes, 1, `seed=${seed} step=${step} double cli.close`)
      }
    }
    await pool.close()
    assert.equal(pool.stats().processes, 0)
    assert.equal(pool.stats().launches, pool.stats().closes)
    assert.ok([...physMap.values()].every(r => r.closes === 1))
  }
})

test('shared Codex -32600, reopen, commit-phase EOF, cancel and native-bg isolation (24 seeded scenarios)', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-exec-prop-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rng = mulberry32(0x32600004)
  const modes = ['writer-busy', 'no-rollout', 'invalid-req', 'commit-eof', 'pre-cancel', 'post-cancel']

  for (let i = 0; i < 24; i++) {
    const mode = modes[i % modes.length]
    let tools = false
    let siblingTurn = null
    let aSubmitted = 0
    let aResumeRejected = false
    const fleet = makeFakeFleet({
      onThread(phys, rec) {
        if (rec.method === 'thread/resume' && !aResumeRejected &&
            ['writer-busy', 'no-rollout', 'invalid-req'].includes(mode)) {
          aResumeRejected = true
          const text = mode === 'writer-busy' ? 'thread already has an active writer SECRET_DATA'
            : mode === 'no-rollout' ? 'no rollout found for thread id SECRET_DATA'
            : 'bad request SECRET_DATA'
          phys.replyError(rec.id, { code: -32600, message: text, data: 'SECRET_DATA' })
          return true
        }
        return false
      },
      onTurnStart(phys, rec) {
        const prompt = rec.params.input?.[0]?.text ?? ''
        if (prompt === 'sibling-hold') {
          siblingTurn = rec
          phys.reply(rec.id, { turn: { id: rec.turnId } })
          return true
        }
        if (prompt.startsWith('target-')) {
          aSubmitted++
          if (mode === 'commit-eof') {
            // Simulate disconnect right after turn/start crosses the pipe (unknown outcome).
            phys.crash()
            return true
          }
          if (mode === 'post-cancel') {
            phys.reply(rec.id, { turn: { id: rec.turnId } })
            return true
          }
        }
        return false
      },
    })
    const executor = createTurnExecutor(k => tools && k === workDetails, null, fleet.launch, undefined, undefined, { sharedCodex: true })
    try {
      const mk = (threadId, text, extra = {}) => ({
        provider: 'codex', instanceId: 'codex', project: { id: 'p', path: root, device: 'd', inode: 'i' },
        threadId, turnId: 'u-' + threadId + '-' + text, sessionId: null, model: 'm', text,
        signal: new AbortController().signal, onEvent() {}, onProcess() {},
        ...extra,
      })
      const bgA = backgroundGroup(() => {})
      let stops = 0
      bgA.observe({ type: 'agent', helper: true, agentId: 'h-' + i, status: 'running' }, 'm-' + i)
      for (const item of bgA.items.values()) item.stop = () => stops++
      const rA0 = await executor.run(mk('A', 'seed', { background: bgA }))
      assert.equal(rA0.status, 'completed')

      // Start sibling B on the same shared physical process and hold it in flight.
      const pB = executor.run(mk('B', 'sibling-hold'))
      await waitFor(() => Boolean(siblingTurn), 'sibling started')
      const phys = fleet.phys[0]
      assert.equal(fleet.phys.length, 1)

      if (['writer-busy', 'no-rollout', 'invalid-req'].includes(mode)) {
        tools = true // Force virtual channel reopen without releasing writer or killing sibling B.
        if (rng() < 0.5) {
          bgA.observe({ type: 'agent', helper: true, agentId: 'h-' + i, status: 'completed' }, 'm-' + i)
          bgA.results.length = 0
          bgA.wakePending = true
          bgA.close()
        }
        const rA1 = await executor.run(mk('A', 'target-wake', { wake: true, sessionId: rA0.sessionId, canResume: () => true }))
        assert.equal(rA1.status, 'failed')
        assert.doesNotMatch(rA1.error, /SECRET_DATA/)
        assert.equal(aSubmitted, 0, `${mode} must not submit prompt`)
        assert.equal(stops, 0, `${mode} must not stop host background job`)
        assert.equal(phys.closed, false, `${mode} must not kill sibling physical process`)
      } else if (mode === 'pre-cancel') {
        const ac = new AbortController()
        ac.abort()
        const rA1 = await executor.run(mk('A', 'target-cancel', { sessionId: rA0.sessionId, signal: ac.signal }))
        assert.equal(rA1.status, 'cancelled')
        assert.equal(aSubmitted, 0)
        assert.equal(phys.closed, false)
      } else if (mode === 'post-cancel') {
        const ac = new AbortController()
        const pA1 = executor.run(mk('A', 'target-cancel', { sessionId: rA0.sessionId, signal: ac.signal }))
        await waitFor(() => aSubmitted === 1, 'target submitted')
        ac.abort()
        assert.equal((await pA1).status, 'cancelled')
        assert.equal(aSubmitted, 1)
        assert.equal(phys.interrupts.length, 1)
        assert.equal(phys.interrupts[0].params.threadId, rA0.sessionId)
        assert.equal(phys.closed, false)
      } else if (mode === 'commit-eof') {
        const rA1 = await executor.run(mk('A', 'target-eof', { sessionId: rA0.sessionId }))
        assert.equal(rA1.status, 'unknown')
        assert.equal(aSubmitted, 1, 'commit-eof must never replay prompt')
        assert.equal(fleet.phys.length, 1, 'commit-eof must never auto-relaunch')
        const rB = await pB
        assert.equal(rB.status, 'unknown')
        continue
      }

      // Sibling B must still finish cleanly on the same physical child.
      phys.send({ method: 'turn/completed', params: { threadId: siblingTurn.threadId, turnId: siblingTurn.turnId, turn: { id: siblingTurn.turnId, status: 'completed' } } })
      const rB = await pB
      assert.equal(rB.status, 'completed')
      assert.equal(fleet.phys.length, 1)
    } finally {
      await executor.close()
    }
  }

  // Native background job must NOT survive parent disconnect as keepHostBackground.
  const fleetNative = makeFakeFleet({
    onThread(phys, rec) {
      if (rec.method === 'thread/resume') {
        phys.replyError(rec.id, { code: -32600, message: 'already has an active writer' })
        return true
      }
      return false
    },
  })
  const execNative = createTurnExecutor(() => false, null, fleetNative.launch, undefined, undefined, { sharedCodex: true })
  try {
    const bgNative = backgroundGroup(() => {})
    bgNative.observe({ type: 'step', id: 'cmd-1', backgroundKind: 'command', status: 'running', processId: 'p1' }, 'm1', { title: 'cmd' })
    const first = await execNative.run({
      provider: 'codex', instanceId: 'codex', project: { id: 'p', path: root },
      threadId: 'nat', turnId: 'u1', sessionId: null, model: 'm', text: 'seed',
      background: bgNative, signal: new AbortController().signal, onEvent() {}, onProcess() {},
    })
    assert.equal(first.status, 'completed')
    fleetNative.phys[0].crash()
    await tick()
    const wake = await execNative.run({
      provider: 'codex', instanceId: 'codex', project: { id: 'p', path: root },
      threadId: 'nat', turnId: 'u2', sessionId: first.sessionId, model: 'm', text: 'wake',
      wake: true, signal: new AbortController().signal, onEvent() {}, onProcess() {},
    })
    assert.equal(wake.status, 'failed')
    assert.equal(wake.keepHostBackground, undefined)
  } finally {
    await execNative.close()
  }
})

test('turnToolBridge rejects invalid paths/frames, isolates re-bind, enforces response limit and cleans up', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cf-tb-')))
  const tool = join(dir, 'FishMock')
  writeFileSync(tool, '', { mode: 0o700 })
  const denied = 'DENIED'
  let bridge
  try {
    // Path validation fails closed.
    const opts = {
      filename: 'FishMock', prefix: 'cf-tb-s-', socketName: 's.sock', variable: 'CHONKYFISH_MOCK',
      commands: new Set(['echo', 'big', 'slow']), denied, safeError: () => 'ERR',
    }
    assert.equal(await turnToolBridge('FishMock', opts), undefined)
    assert.equal(await turnToolBridge(dir + '/sub/../FishMock', opts), undefined)
    assert.equal(await turnToolBridge(join(dir, 'Other'), opts), undefined)
    assert.equal(await turnToolBridge(dir, opts), undefined)

    bridge = await turnToolBridge(tool, opts)
    assert.ok(bridge)
    const sockPath = bridge.environment.CHONKYFISH_MOCK_SOCKET
    assert.ok(existsSync(sockPath))
    const sendRaw = raw => new Promise((resolve, reject) => {
      const s = connectTool(sockPath)
      let out = ''
      s.on('error', reject)
      s.on('data', c => { out += c })
      s.on('end', () => resolve(out))
      s.end(raw)
    })

    // Unbound -> denied.
    let called = 0
    assert.deepEqual(JSON.parse(await sendRaw('{"command":"echo","args":{}}\n')), { ok: false, error: denied })
    assert.equal(called, 0)

    // Bind active turn and fuzz bad frames.
    const ac = new AbortController()
    let slowGate = null
    bridge.bind({ threadId: 't1', projectId: 'p1', turnId: 'u1', signal: ac.signal }, (cmd, args) => {
      called++
      if (cmd === 'echo') return args
      if (cmd === 'big') return 'x'.repeat(DESKTOP.work.maxResponseBytes + 100)
      slowGate = defer()
      return slowGate.promise
    })
    assert.deepEqual(JSON.parse(await sendRaw('{"command":"echo","args":{"v":42}}\n')), { ok: true, data: { v: 42 } })
    assert.equal(called, 1)
    const badFrames = [
      Buffer.from('{"command":"nope","args":{}}\n'),
      Buffer.from('{"command":"echo","args":[],"extra":1}\n'),
      Buffer.from('{"command":"echo","args":[]}\n'),
      Buffer.from('{"command":"echo","args":{},"extra":1}\n'),
      Buffer.from('{"command":"echo","args":{}}\ntrailing'),
      Buffer.from('not-json\n'),
      Buffer.from([0x7b, 0xff, 0x7d, 0x0a]),
      Buffer.from('{"command":"echo","args":{"s":"' + 'a'.repeat(DESKTOP.work.maxRequestBytes) + '"}}\n'),
    ]
    for (const raw of badFrames) {
      const text = await sendRaw(raw)
      assert.deepEqual(JSON.parse(text), { ok: false, error: denied })
    }
    assert.equal(called, 1, 'bad frames must never invoke execute')
    // Oversized response degrades to deniedFrame.
    assert.deepEqual(JSON.parse(await sendRaw('{"command":"big","args":{}}\n')), { ok: false, error: denied })

    // Re-bind mid-flight destroys old client and blocks late resolve.
    const oldSocket = connectTool(sockPath)
    let oldClosed = false
    oldSocket.once('close', () => { oldClosed = true })
    oldSocket.on('error', () => {})
    oldSocket.write('{"command":"slow","args":{}}\n')
    await waitFor(() => Boolean(slowGate), 'slow request dispatched')
    let newCalled = 0
    bridge.bind({ threadId: 't2', projectId: 'p1', turnId: 'u2', signal: new AbortController().signal }, () => { newCalled++ })
    await waitFor(() => oldClosed, 'old socket destroyed on re-bind')
    slowGate.resolve({ leaked: true })
    await tick()
    assert.equal(newCalled, 0)

    // Aborted turn rejects cleanly.
    ac.abort()
    bridge.bind({ threadId: 't3', projectId: 'p1', turnId: 'u3', signal: ac.signal }, () => { newCalled++ })
    assert.deepEqual(JSON.parse(await sendRaw('{"command":"echo","args":{}}\n')), { ok: false, error: denied })
    assert.equal(newCalled, 0)

    bridge.close()
    bridge.close() // Idempotent.
    assert.equal(existsSync(sockPath), false)
  } finally {
    bridge?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('disableCodexMcpOverrides quoting, cliEnvironment isolation and launchArguments immutability', async () => {
  const rng = mulberry32(0xc1100006)
  const names = ['simple', 'with-dash', 'under_score', 'dot.name', 'quote"name', 'space name', '中文.srv']
  for (let i = 0; i < 60; i++) {
    const servers = Array.from({ length: Math.floor(rng() * 5) }, (_, idx) => ({
      name: pick(rng, names) + (idx ? '-' + idx : ''),
      enabled: rng() < 0.7,
    }))
    const verifyFail = rng() < 0.25
    const overrides = []
    const steps = []
    const ok = await disableCodexMcpOverrides(async (step, args) => {
      steps.push([step, [...args]])
      if (step === 'mcp-verify') return JSON.stringify(verifyFail ? [{ name: 'left', enabled: true }] : [])
      return JSON.stringify(servers)
    }, overrides)
    const enabledNames = servers.filter(s => s.enabled).map(s => s.name)
    if (!enabledNames.length) {
      assert.equal(ok, true)
      assert.equal(steps.length, 1)
      assert.deepEqual(overrides, [])
    } else {
      assert.equal(ok, !verifyFail)
      assert.equal(steps.length, 2)
      const tableArg = 'mcp_servers={' + enabledNames.map(n => JSON.stringify(n) + '={enabled=false}').join(',') + '}'
      assert.ok(overrides.includes(tableArg))
      for (const n of enabledNames) {
        assert.equal(overrides.includes('mcp_servers.' + n + '.enabled=false'), /^[\w-]+$/.test(n))
      }
    }
  }
  await assert.rejects(() => disableCodexMcpOverrides(async () => JSON.stringify([{ name: ' ', enabled: true }]), []))
  await assert.rejects(() => disableCodexMcpOverrides(async () => JSON.stringify([{ name: 'x', enabled: 'yes' }]), []))

  // cliEnvironment ignores arbitrary secrets and honors runtime.homePath.
  const prevSecret = process.env.AWS_SECRET_ACCESS_KEY
  process.env.AWS_SECRET_ACCESS_KEY = 'must-not-leak'
  try {
    const env = cliEnvironment('codex', { homePath: '/custom/codex', env: { CUSTOM_FLAG: '1' } })
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined)
    assert.equal(env.CODEX_HOME, '/custom/codex')
    assert.equal(env.CUSTOM_FLAG, '1')
  } finally {
    if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
    else process.env.AWS_SECRET_ACCESS_KEY = prevSecret
  }
  // launchArguments never mutates driver or runtime arrays.
  const orig = [...drivers.codex.launch.args]
  const extra = Object.freeze(['--flag'])
  assert.deepEqual(launchArguments('codex', { args: extra }), [...orig, '--flag'])
  assert.deepEqual(drivers.codex.launch.args, orig)
})

test('workRunner agentStop lifecycle, reconfigure isolation and disabled agentThreads', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cf-runner-prop-')))
  let codexEnabled = false
  const runner = workRunner(dir, p => codexEnabled && p.id === 'work.codex')
  try {
    const calls = []
    const offA = runner.registerAgentStop('codex.a', () => calls.push('a1'))
    runner.registerAgentStop('codex.a', () => calls.push('a2'))
    runner.registerAgentStop('codex.b', () => calls.push('b1'))
    offA()
    offA() // Idempotent unregister.
    runner.reconfigure('codex.a', false)
    assert.deepEqual(calls, [])
    runner.reconfigure('codex.a', true)
    assert.deepEqual(calls, ['a2'])
    assert.equal(await runner.agentThreads({ provider: 'codex', turnId: 't1' }), null)
    codexEnabled = true
    runner.releaseInstance('codex.b')
    assert.deepEqual(calls, ['a2', 'b1'])
    await runner.close()
    assert.equal(await runner.agentThreads({ provider: 'codex', turnId: 't2' }), null)
  } finally {
    await runner.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
