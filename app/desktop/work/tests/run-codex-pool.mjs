import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { cliEnvironment, workToolEnvKeys } from '../cli.js'
import { codexScope, createCodexPool } from '../codex-pool.js'
import { createTurnExecutor } from '../turn-executor.js'
import { backgroundGroup } from '../background.js'
import { workDetails, workMemories, workVisual } from '../manifest.js'
import { buildWorkMemory } from '../tools/build-work-tools.mjs'
import { DESKTOP } from '../../../../core/contracts/spec.js'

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

// Fake physical Codex app-server speaking JSONL over stdin/stdout (works with real codex-multiplexer.js).
function createPhysicalHarness({ onTurn, configFor, onResume } = {}) {
  let nextPid = 100
  let nextSession = 0
  let nextTurn = 0
  const physicals = []

  function launch(provider, cwd, signal, env, runtime) {
    const pid = nextPid++
    const child = makeFakeChild(pid)
    let closes = 0
    const record = {
      pid, provider, cwd, signal, env, runtime, child,
      requests: [], threadStarts: [], interrupts: [], closed: false,
      get closes() { return closes },
      close() {
        closes++
        record.closed = true
        child.killed = true
        child.exitCode = 0
        child.stdin.end()
        child.stdout.end()
        child.emit('exit', 0, null)
        return Promise.resolve()
      },
      crash() {
        child.exitCode = 1
        child.stdin.end()
        child.stdout.end()
        child.emit('exit', 1, null)
      },
    }
    physicals.push(record)
    signal?.addEventListener('abort', () => { record.signalAborted = true }, { once: true })
    const rl = createInterface({ input: child.stdin })
    const send = msg => {
      if (!child.stdout.destroyed && !child.stdout.writableEnded) {
        child.stdout.write(JSON.stringify(msg) + '\n')
      }
    }
    const activeTurns = new Map()
    rl.on('line', line => {
      const req = JSON.parse(line)
      record.requests.push(req)
      const { id, method, params } = req
      const reply = result => send({ id, result })
      if (method === 'initialize') {
        reply({ userAgent: 'fake-codex' })
      } else if (method === 'config/read') {
        reply({ config: configFor ? configFor(record) : { shell_environment_policy: {} }, layers: [] })
      } else if (method === 'thread/start' || method === 'thread/resume') {
        if (method === 'thread/resume' && onResume?.({ record, req, send })) return
        const sessionId = params.threadId || `sess-${pid}-${++nextSession}`
        record.threadStarts.push({ method, sessionId, params })
        reply({ thread: { id: sessionId, cwd: params.cwd }, model: params.model || 'm' })
      } else if (method === 'thread/unsubscribe') {
        reply({ status: 'unsubscribed' })
      } else if (method === 'thread/inject_items') {
        reply({})
      } else if (method === 'turn/start') {
        const turnId = `turn-${++nextTurn}`
        activeTurns.set(turnId, params.threadId)
        reply({ turn: { id: turnId } })
        const ctx = {
          record, params, turnId, send,
          complete: () => {
            activeTurns.delete(turnId)
            send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } })
          },
          interrupt: () => {
            activeTurns.delete(turnId)
            send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'interrupted' } } })
          },
        }
        if (onTurn) onTurn(ctx)
        else ctx.complete()
      } else if (method === 'turn/interrupt') {
        record.interrupts.push(params)
        if (activeTurns.delete(params.turnId)) {
          send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } } })
        }
      }
    })
    return { child, close: () => record.close() }
  }

  return { physicals, launch }
}

// Lightweight fake mux for direct createCodexPool unit & property-based tests.
function createUnitMuxHarness({ onOpen } = {}) {
  let nextPid = 500
  const physicals = []

  function launch(provider, cwd, signal, env, runtime) {
    const pid = nextPid++
    const child = makeFakeChild(pid)
    let closes = 0
    const record = {
      pid, provider, cwd, signal, env, runtime, child,
      muxCloses: 0, closed: false, onClose: null, onRetire: null,
      get closes() { return closes },
      disconnect() { this.onClose?.() },
      retire() { this.onRetire?.() },
    }
    physicals.push(record)
    signal?.addEventListener('abort', () => { record.signalAborted = true }, { once: true })
    return {
      child,
      close() {
        closes++
        record.closed = true
        child.killed = true
        child.exitCode = 0
        child.stdin.end()
        child.stdout.end()
        child.emit('exit', 0, null)
        return Promise.resolve()
      },
    }
  }

  function createMultiplexer(cli, { onClose, onRetire } = {}) {
    const record = physicals.find(p => p.child === cli.child)
    assert.ok(record)
    record.onClose = onClose
    record.onRetire = onRetire
    let muxClosed = false
    return {
      open() {
        if (onOpen) {
          const override = onOpen(record)
          if (override === 'throw') throw new Error('mux open failed')
          if (override) return override
        }
        const vChild = makeFakeChild(record.pid)
        return {
          child: vChild,
          close() { vChild.exitCode = 0; vChild.stdin.end(); vChild.stdout.end() },
        }
      },
      // Match real codex-multiplexer.js: mux owns cli.close() once and stays idempotent.
      close() {
        if (muxClosed) return Promise.resolve()
        muxClosed = true
        record.muxCloses++
        return cli.close()
      },
    }
  }

  return { physicals, launch, createMultiplexer }
}

function makeTempEnv(t, prefix = 'cf-pool-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6 }))
  return root
}

test('codexScope isolates every compatibility dimension and reuses cliEnvironment', () => {
  const baseEnv = {
    HOME: '/u', PATH: '/bin', CODEX_HOME: '/default-codex', XDG_CONFIG_HOME: '/u/.config',
    API_SECRET: 'super-secret-value', FOO: '1', BAR: '2',
  }
  const base = {
    instanceId: 'codex',
    provider: 'codex',
    cwd: '/repo/a',
    project: { device: '1', inode: '2' },
    binaryIdentity: 'bin-v1',
    mcpServers: [{ name: 'm1', command: 'node', args: ['a.js'] }],
    runtime: {
      binaryPath: '/usr/local/bin/codex',
      homePath: '/homes/a',
      generation: 'g1',
      args: ['-c', 'sandbox_mode="danger-full-access"'],
      env: { API_SECRET: 'super-secret-value', FOO: '1', BAR: '2' },
    },
    processEnv: baseEnv,
  }
  // Default path calls cliEnvironment directly without failing
  assert.ok(codexScope({ ...base, processEnv: undefined }))
  assert.equal(cliEnvironment('codex', { homePath: '/homes/a' }).CODEX_HOME, '/homes/a')

  const s0 = codexScope(base)
  assert.ok(s0)
  assert.ok(!s0.key.includes('super-secret-value'))
  assert.ok(!s0.accountKey.includes('super-secret-value'))

  // Key order invariance in env & undefined stripping
  const sOrder = codexScope({
    ...base,
    runtime: { ...base.runtime, extra: undefined, env: { BAR: '2', API_SECRET: 'super-secret-value', FOO: '1' } },
    processEnv: { BAR: '2', FOO: '1', HOME: '/u', XDG_CONFIG_HOME: '/u/.config', CODEX_HOME: '/default-codex', PATH: '/bin', API_SECRET: 'super-secret-value' },
  })
  assert.equal(sOrder.key, s0.key)
  assert.equal(sOrder.accountKey, s0.accountKey)

  const variants = [
    { ...base, instanceId: 'codex.alt' },
    { ...base, runtime: { ...base.runtime, generation: 'g2' } },
    { ...base, binaryIdentity: 'bin-v2' },
    { ...base, runtime: { ...base.runtime, binaryPath: '/opt/codex' } },
    { ...base, runtime: { ...base.runtime, homePath: '/homes/b' } },
    { ...base, processEnv: { ...baseEnv, CODEX_HOME: '/other-codex' } },
    { ...base, processEnv: { ...baseEnv, HOME: '/other-home' } },
    { ...base, processEnv: { ...baseEnv, XDG_CONFIG_HOME: '/other/.config' } },
    { ...base, processEnv: { ...baseEnv, HTTPS_PROXY: 'http://127.0.0.1:8080' } },
    { ...base, runtime: { ...base.runtime, env: { ...base.runtime.env, FOO: '9' } } },
    { ...base, runtime: { ...base.runtime, env: { ...base.runtime.env, EMPTY: '' } } },
    { ...base, cwd: '/repo/b' },
    { ...base, project: { device: '1', inode: '3' } },
    { ...base, project: { device: '2', inode: '2' } },
    { ...base, runtime: { ...base.runtime, args: ['-c', 'sandbox_mode="read-only"'] } },
    { ...base, runtime: { ...base.runtime, args: ['-c', 'a=1', '-c', 'b=2'] } },
    { ...base, runtime: { ...base.runtime, args: ['-c', 'b=2', '-c', 'a=1'] } },
    { ...base, mcpServers: [{ name: 'm1', command: 'node', args: ['b.js'] }] },
    { ...base, mcpServers: [] },
  ]
  const seen = new Set([s0.key])
  for (let i = 0; i < variants.length; i++) {
    const v = codexScope(variants[i])
    assert.ok(v)
    assert.ok(!seen.has(v.key), `variant ${i} collided`)
    seen.add(v.key)
  }

  const cyclic = {}
  cyclic.self = cyclic
  assert.equal(codexScope({ ...base, runtime: cyclic }), null)
  assert.equal(codexScope({ ...base, runtime: { fn: () => {} } }), null)
  assert.equal(codexScope({ ...base, runtime: { bad: NaN } }), null)
  assert.equal(codexScope({ ...base, runtime: { date: new Date() } }), null)
})

test('createCodexPool avoids double cli.close(), cleans draining procs on releaseInstance/close, handles ABA/LRU/failures', async () => {
  let openMode = null
  const h = createUnitMuxHarness({
    onOpen: () => {
      if (openMode === 'throw') { openMode = null; return 'throw' }
      return null
    },
  })
  const pool = createCodexPool({
    launch: h.launch,
    createMultiplexer: h.createMultiplexer,
    maxIdleProcesses: 2,
    maxEmptyProcesses: 2,
  })
  const makeReq = (id, opts = {}) => ({
    ...codexScope({
      instanceId: opts.instanceId ?? 'codex',
      provider: 'codex',
      cwd: opts.cwd ?? '/r/' + id,
      project: { device: '1', inode: id },
      binaryIdentity: 'b1',
      runtime: { generation: opts.generation ?? 'g1', homePath: opts.homePath ?? '/h1' },
      processEnv: { HOME: '/u', CODEX_HOME: opts.homePath ?? '/h1' },
    }),
    provider: 'codex',
    cwd: opts.cwd ?? '/r/' + id,
    runtime: { generation: opts.generation ?? 'g1', homePath: opts.homePath ?? '/h1' },
    onDisconnect: opts.onDisconnect,
  })

  // Stale open() failure evicts broken process (closing cli exactly once) and spawns replacement
  const l1 = pool.acquire(makeReq('a'))
  assert.equal(l1.reused, false)
  openMode = 'throw'
  const l2 = pool.acquire(makeReq('a'))
  assert.equal(l2.reused, false)
  assert.notEqual(l2.process, l1.process)
  assert.equal(h.physicals[0].closes, 1, 'cli.close must be called exactly once')
  assert.equal(pool.stats().launches, 2)
  assert.equal(pool.stats().reuses, 0)
  assert.equal(pool.stats().invalidations, 1)
  assert.equal(pool.stats().closes, 1)

  // Late ABA disconnect from old process must NOT touch the replacement
  l1.process.onPhysicalClose()
  await l1.cli.close()
  assert.equal(l2.process.dead, false)
  assert.equal(pool.stats().processes, 1)
  await l2.cli.close()
  assert.equal(pool.stats().emptyProcesses, 1)

  // Empty LRU eviction caps at maxEmptyProcesses = 2
  const lb = pool.acquire(makeReq('b'))
  const lc = pool.acquire(makeReq('c'))
  await lb.cli.close()
  await lc.cli.close()
  assert.equal(pool.stats().emptyProcesses, 2)
  assert.equal(pool.stats().evictions, 1)
  assert.equal(h.physicals[1].closed, true)
  assert.equal(h.physicals[1].closes, 1)

  // Generation change drains active process without killing it, AND releaseInstance still finds & closes it!
  const staleEvents = []
  const g1 = pool.acquire(makeReq('x', { instanceId: 'codex.gen', generation: 'g1', onDisconnect: (_p, r) => staleEvents.push(r) }))
  const g2 = pool.acquire(makeReq('x', { instanceId: 'codex.gen', generation: 'g2' }))
  assert.equal(g1.process.draining, true)
  assert.equal(g1.process.closed, false)
  assert.deepEqual(staleEvents, ['stale'])
  const g1Phys = h.physicals.find(p => p.child === g1.process.cli.child)
  const g2Phys = h.physicals.find(p => p.child === g2.process.cli.child)
  await pool.releaseInstance('codex.gen')
  assert.equal(g1Phys.closed, true, 'draining active process must be cleaned up on releaseInstance')
  assert.equal(g1Phys.closes, 1)
  assert.equal(g2Phys.closed, true)
  assert.equal(g2Phys.closes, 1)

  // onRetire drains active process without killing in-flight work, stops accepting new leases,
  // releases idle non-bg leases, and closes once the last active lease exits.
  const rReasons = []
  const rActive = pool.acquire(makeReq('ret', { instanceId: 'codex.ret', onDisconnect: (_p, r) => rReasons.push(r) }))
  const rIdle = pool.acquire(makeReq('ret', { instanceId: 'codex.ret', onDisconnect: (_p, r) => rReasons.push(r) }))
  rIdle.setState('parked', false)
  const rPhys = h.physicals.find(p => p.child === rActive.process.cli.child)
  rPhys.retire()
  assert.deepEqual(rReasons, ['stale'])
  assert.equal(rActive.process.draining, true)
  assert.equal(rActive.process.closed, false)
  assert.equal(rPhys.closes, 0)
  const rNext = pool.acquire(makeReq('ret', { instanceId: 'codex.ret' }))
  assert.notEqual(rNext.process, rActive.process)
  await rIdle.cli.close()
  assert.equal(rPhys.closes, 0)
  await rActive.cli.close()
  assert.equal(rPhys.closed, true)
  assert.equal(rPhys.closes, 1)
  await rNext.cli.close()

  // Draining active process must also be cleaned up on pool.close()
  const d1 = pool.acquire(makeReq('y', { instanceId: 'codex.drain', generation: 'g1' }))
  const d2 = pool.acquire(makeReq('y', { instanceId: 'codex.drain', generation: 'g2' }))
  assert.equal(d1.process.draining, true)
  assert.equal(d1.process.closed, false)
  const d1Phys = h.physicals.find(p => p.child === d1.process.cli.child)
  await pool.close()
  assert.equal(d1Phys.closed, true, 'draining active process must be cleaned up on pool.close()')
  assert.equal(d1Phys.closes, 1)
  assert.equal(d1.process.closed, true)
  assert.equal(d2.process.closed, true)
  assert.equal(pool.stats().processes, 0)
  assert.equal(pool.stats().handles, 0)
  assert.equal(pool.stats().launches, pool.stats().closes)
  assert.ok(h.physicals.every(p => p.closes === 1), 'every physical cli.close must run exactly once')

  // Launch/mux failures fall back cleanly to single cli.close() with zero leaks
  const badPool = createCodexPool({
    launch: (p, c, s, e, r) => {
      if (r.mode === 'throw') throw new Error('boom')
      if (r.mode === 'nopid') return { child: makeFakeChild(0), close: async () => {} }
      return h.launch(p, c, s, e, r)
    },
    createMultiplexer: (cli, opts) => {
      if (h.physicals.at(-1)?.runtime?.mode === 'badmux') return {}
      return h.createMultiplexer(cli, opts)
    },
  })
  assert.throws(() => badPool.acquire({ ...makeReq('f1'), runtime: { mode: 'throw' } }))
  assert.throws(() => badPool.acquire({ ...makeReq('f2'), runtime: { mode: 'nopid' } }))
  assert.throws(() => badPool.acquire({ ...makeReq('f3'), runtime: { mode: 'badmux' } }))
  assert.equal(h.physicals.at(-1).closes, 1, 'badmux must fall back to closing cli exactly once')
  assert.equal(badPool.stats().launchFailures, 3)
  assert.equal(badPool.stats().launches, 0)
  assert.equal(badPool.stats().processes, 0)
  await badPool.close()
})

test('createTurnExecutor shares one Codex process via real mux and codex-environment with full isolation', async t => {
  const root = makeTempEnv(t)
  const memTool = buildWorkMemory(root)
  const prevMem = process.env.CHONKYFISH_WORK_MEMORY
  process.env.CHONKYFISH_WORK_MEMORY = memTool
  const visualTool = join(root, DESKTOP.files.workVisual)
  writeFileSync(visualTool, '')
  const prevVisual = process.env.CHONKYFISH_WORK_VISUAL
  process.env.CHONKYFISH_WORK_VISUAL = visualTool
  t.after(() => {
    if (prevMem === undefined) delete process.env.CHONKYFISH_WORK_MEMORY
    else process.env.CHONKYFISH_WORK_MEMORY = prevMem
    if (prevVisual === undefined) delete process.env.CHONKYFISH_WORK_VISUAL
    else process.env.CHONKYFISH_WORK_VISUAL = prevVisual
  })

  const cliEvents = []
  const onCli = msg => cliEvents.push(msg)
  subscribe('chonkyfish.work.cli', onCli)
  t.after(() => unsubscribe('chonkyfish.work.cli', onCli))

  const held = []
  const h = createPhysicalHarness({
    onTurn(ctx) {
      if (ctx.params.input?.[0]?.text === 'hold-a') { held.push(ctx); return }
      ctx.complete()
    },
  })
  const executor = createTurnExecutor(
    p => p === workDetails || p === workMemories || p === workVisual,
    null,
    h.launch,
    undefined,
    undefined,
    { sharedCodex: true },
  )
  t.after(() => executor.close())

  const pids = {}
  const makeOpts = (threadId, text, extra = {}) => ({
    provider: 'codex',
    instanceId: 'codex',
    project: { id: 'p1', path: root, device: 'd1', inode: 'i1' },
    threadId,
    turnId: 'turn-' + text,
    sessionId: null,
    model: 'm',
    text,
    signal: new AbortController().signal,
    onEvent() {},
    onProcess: pid => { pids[threadId + ':' + text] = pid },
    ...extra,
  })

  // Concurrent compatible turns share 1 physical process over the real multiplexer
  const acA = new AbortController()
  const runA = executor.run(makeOpts('tA', 'hold-a', { signal: acA.signal }))
  while (!held.length) await delay(5)

  const resB = await executor.run(makeOpts('tB', 'fast-b'))
  assert.equal(resB.status, 'completed')
  assert.equal(h.physicals.length, 1)
  assert.equal(pids['tA:hold-a'], pids['tB:fast-b'])
  for (const key of workToolEnvKeys) {
    assert.equal(h.physicals[0].env[key], undefined, `physical env leaked ${key}`)
  }
  const startA = h.physicals[0].threadStarts.find(s => s.params.config?.['shell_environment_policy.set.CHONKYFISH_WORK_THREAD'] === 'tA')
  const startB = h.physicals[0].threadStarts.find(s => s.params.config?.['shell_environment_policy.set.CHONKYFISH_WORK_THREAD'] === 'tB')
  assert.ok(startA?.params.config['shell_environment_policy.set.CHONKYFISH_MEMORY_SOCKET'])
  assert.ok(startB?.params.config['shell_environment_policy.set.CHONKYFISH_VISUAL_DIR'])

  // Session abort sends turn/interrupt on A without aborting physical signal or closing process
  acA.abort()
  const resA = await runA
  assert.equal(resA.status, 'cancelled')
  assert.equal(h.physicals[0].signalAborted, undefined)
  assert.equal(h.physicals[0].closed, false)
  assert.equal(h.physicals[0].interrupts.length, 1)

  // Warm thread reuse emits threadReused: true; idle unload keeps physical process warm and reconnects
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const resB2 = await executor.run(makeOpts('tB', 'fast-b2', { sessionId: startB.sessionId }))
  assert.equal(resB2.status, 'completed')
  assert.equal(h.physicals.length, 1)
  assert.equal(cliEvents.at(-1).action, 'reuse')
  assert.equal(cliEvents.at(-1).shared, true)
  assert.equal(cliEvents.at(-1).threadReused, true)

  const unsubsBefore = h.physicals[0].requests.filter(r => r.method === 'thread/unsubscribe').length
  t.mock.timers.tick(DESKTOP.work.cliIdleMs - 1)
  assert.equal(h.physicals[0].requests.filter(r => r.method === 'thread/unsubscribe').length, unsubsBefore)
  t.mock.timers.tick(1)
  assert.ok(h.physicals[0].requests.filter(r => r.method === 'thread/unsubscribe').length > unsubsBefore)
  assert.equal(h.physicals[0].closed, false)
  t.mock.timers.reset()

  const resB3 = await executor.run(makeOpts('tB', 'after-idle', { sessionId: startB.sessionId }))
  assert.equal(resB3.status, 'completed')
  assert.equal(h.physicals.length, 1)
  assert.equal(cliEvents.at(-1).action, 'reuse')
  assert.equal(cliEvents.at(-1).shared, true)
  assert.equal(cliEvents.at(-1).threadReused, false)
  assert.equal(executor.codexStats().launches, 1)
  assert.equal(executor.codexStats().reuses, 2)

  // Subagent bypasses pool completely
  const subRes = await executor.run(makeOpts('tSub', 'sub-task', { subagent: true }))
  assert.equal(subRes.status, 'completed')
  assert.equal(h.physicals.length, 2)
  assert.equal(cliEvents.at(-1).shared, undefined)

  // Local incompatibility (runtime.env containing CHONKYFISH_*) fails closed before touching the pool
  // and remembers the exclusive entry on the same scope across follow-up turns.
  const fbRes = await executor.run(makeOpts('tFb', 'fallback', { runtime: { env: { CHONKYFISH_CUSTOM: '1' } } }))
  assert.equal(fbRes.status, 'completed')
  assert.equal(h.physicals.length, 3)
  assert.equal(h.physicals[2].env.CHONKYFISH_WORK_THREAD, 'tFb')
  assert.equal(cliEvents.at(-1).shared, undefined)
  const fbSess = h.physicals[2].threadStarts[0].sessionId
  const fbRes2 = await executor.run(makeOpts('tFb', 'fallback-2', { sessionId: fbSess, runtime: { env: { CHONKYFISH_CUSTOM: '1' } } }))
  assert.equal(fbRes2.status, 'completed')
  assert.equal(h.physicals.length, 3, 'local candidate===null fallback must reuse warm exclusive entry on same scope')
  assert.equal(h.physicals[2].closed, false)
  assert.equal(cliEvents.at(-1).action, 'reuse')
  assert.equal(cliEvents.at(-1).shared, undefined)

  // Wake after physical crash returns exact error without spawning
  const cRes = await executor.run(makeOpts('tC', 'wake-src'))
  assert.equal(cRes.status, 'completed')
  const cSess = h.physicals[0].threadStarts.at(-1).sessionId
  h.physicals[0].crash()
  await delay(5)
  const wakeRes = await executor.run(makeOpts('tC', 'wake-after-drop', { sessionId: cSess, wake: true, monitorWake: true }))
  assert.equal(wakeRes.status, 'failed')
  assert.match(wakeRes.error, /原执行器连接已关闭/)
  assert.equal(h.physicals.length, 3)

  // releaseInstance only closes matching instanceId (including empty resident process)
  await executor.run(makeOpts('tIA', 'inst-a', { instanceId: 'codex.one' }))
  await executor.run(makeOpts('tIB', 'inst-b', { instanceId: 'codex.two' }))
  const procOne = h.physicals[3]
  const procTwo = h.physicals[4]
  await executor.release('tIA')
  assert.equal(procOne.closed, false)
  await executor.releaseInstance('codex.one')
  assert.equal(procOne.closed, true)
  assert.equal(procOne.closes, 1)
  assert.equal(procTwo.closed, false)

  await executor.close()
  assert.equal(executor.codexStats().processes, 0)
  assert.equal(executor.codexStats().handles, 0)
  assert.equal(executor.codexStats().launches, executor.codexStats().closes)
  assert.ok(h.physicals.every(p => p.closes === 1), 'no double cli.close() through real mux + pool')
})

test('background group end rechecks idle and empty-process capacity without killing concurrent/background work', async t => {
  const root = makeTempEnv(t)
  const h = createPhysicalHarness()
  const maxIdle = DESKTOP.work.maxIdleProcesses
  const executor = createTurnExecutor(() => false, null, h.launch, undefined, undefined, { sharedCodex: true })
  t.after(() => executor.close())

  const makeTurn = (threadId, scopeId, extra = {}) => ({
    provider: 'codex',
    instanceId: 'codex.' + scopeId,
    project: { id: 'p', path: root, device: 'd', inode: scopeId },
    threadId, turnId: 't-' + threadId, sessionId: null, model: 'm', text: 'run',
    signal: new AbortController().signal, onEvent() {}, onProcess() {},
    ...extra,
  })

  const bg = backgroundGroup(() => {})
  bg.observe({ type: 'step', id: 'cmd-1', backgroundKind: 'command', status: 'running', processId: 'p1' }, 'm1', { title: 'cmd' })
  assert.equal((await executor.run(makeTurn('tBg', 'bg', { background: bg }))).status, 'completed')
  const bgProc = h.physicals[0]

  for (let i = 0; i < maxIdle; i++) {
    assert.equal((await executor.run(makeTurn('tIdle' + i, 'idle' + i))).status, 'completed')
  }
  assert.equal(bgProc.closed, false)
  assert.equal(executor.codexStats().processes, maxIdle + 1)

  const oldestIdleProc = h.physicals[1]
  bg.close()
  assert.equal(oldestIdleProc.closed, true)
  assert.equal(oldestIdleProc.closes, 1)
  assert.equal(bgProc.closed, false)
  const stats = executor.codexStats()
  assert.ok(stats.emptyProcesses + stats.parkedOnlyProcesses <= maxIdle, JSON.stringify(stats))
  assert.equal(stats.processes, maxIdle)

  await executor.close()
})

test('后台结果仅在提交前重连原会话，退避有界，禁止跨身份或重放', async t => {
  const root = makeTempEnv(t)
  for (const mode of ['draining', 'crash', 'handoff', 'launch', 'once', 'exhaust', 'wrong-session', 'after-send', 'cancel', 'changed', 'disabled', 'disable-on-resume']) {
    const retries = [], submissions = []
    const controller = new AbortController()
    let resumes = 0
    const h = createPhysicalHarness({
      onTurn({ record, params, send, complete }) {
        submissions.push(params.input[0].text)
        if (submissions.length === 1 && mode === 'draining') send({ method: 'account/updated', params: {} })
        if (submissions.length === 2 && mode === 'after-send') record.crash()
        else complete()
      },
      onResume({ req, send }) {
        resumes++
        assert.equal(req.params.threadId, sessionId)
        if (mode === 'exhaust' || (mode === 'once' && resumes === 1)) {
          send({ id: req.id, error: { code: -32603, message: 'ECONNRESET' } })
        } else if (mode === 'wrong-session') {
          send({ id: req.id, result: { thread: { id: 'foreign' } } })
        } else return false
        return true
      },
    })
    const executor = createTurnExecutor(() => false, null, (...args) => {
      if (mode === 'launch' && retries.length === 1) throw Object.assign(new Error(), { code: 'EAGAIN' })
      return h.launch(...args)
    }, undefined, undefined, { sharedCodex: true })
    t.after(() => executor.close())
    const group = backgroundGroup(() => {})
    group.observe({ type: 'agent', helper: true, agentId: 'a', status: 'running' }, 'msg-a')
    const opts = { provider: 'codex', threadId: 'th', project: { path: root }, model: 'm',
      signal: controller.signal, onEvent() {}, onProcess() {} }
    const { sessionId } = await executor.run({ ...opts, background: group, text: 'source' })
    assert.ok(sessionId)
    if (!['draining', 'handoff'].includes(mode)) h.physicals[0].crash()
    await delay(0)
    assert.ok(group.active)
    group.observe({ type: 'agent', helper: true, agentId: 'a', status: 'completed' }, 'msg-a')
    group.wakePending = true
    group.close()
    if (mode === 'handoff') h.physicals[0].crash()
    const result = await executor.run({ ...opts, text: 'result', sessionId, wake: true,
      ...(mode === 'changed' && { runtime: { generation: 'another' } }),
      canResume: () => mode !== 'disabled' && !(mode === 'disable-on-resume' && resumes),
      onRetry(n) {
        retries.push(n)
        if (mode === 'cancel') controller.abort()
      },
    })
    const success = ['draining', 'crash', 'handoff', 'launch', 'once'].includes(mode)
    assert.equal(result.status, success ? 'completed' : mode === 'cancel' ? 'cancelled' :
      mode === 'after-send' ? 'unknown' : 'failed', mode)
    const count = mode === 'exhaust' ? DESKTOP.work.cliStartRetryDelaysMs.length : ['launch', 'once'].includes(mode) ? 2 :
      mode === 'changed' ? 0 : 1
    assert.deepEqual(retries, Array.from({ length: count }, (_, i) => i + 1), mode)
    assert.equal(resumes, ['cancel', 'disabled'].includes(mode) ? 0 : count - Number(mode === 'launch'), mode)
    assert.deepEqual(submissions, success || mode === 'after-send' ? ['source', 'result'] : ['source'], mode)
    assert.equal(h.physicals.flatMap(p => p.requests).filter(r => r.method === 'thread/start').length, 1)
    await executor.close()
    assert.ok(h.physicals.every(p => p.closes === 1), mode)
  }
})

test('injected launch without sharedCodex stays exclusive and solo retrySetup invalidates physical process', async t => {
  const root = makeTempEnv(t)
  const h = createPhysicalHarness()
  const exclusiveExec = createTurnExecutor(() => false, null, h.launch)
  t.after(() => exclusiveExec.close())
  const opts = threadId => ({
    provider: 'codex', project: { path: root }, threadId, turnId: 'u', sessionId: null,
    model: '', text: 'hi', signal: new AbortController().signal, onEvent() {}, onProcess() {},
  })
  assert.equal((await exclusiveExec.run(opts('e1'))).status, 'completed')
  assert.equal((await exclusiveExec.run(opts('e2'))).status, 'completed')
  assert.equal(h.physicals.length, 2)
  assert.equal(exclusiveExec.codexStats(), null)

  let physCount = 0
  const physList = []
  const retryExec = createTurnExecutor(() => false, null, () => {
    const idx = ++physCount
    const child = makeFakeChild(700 + idx)
    const rec = { child, closed: false, closes: 0 }
    physList.push(rec)
    createInterface({ input: child.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      const send = body => child.stdout.write(JSON.stringify({ id, ...body }) + '\n')
      if (method === 'initialize') {
        if (idx === 1) send({ error: { code: -32603, message: 'ECONNRESET' } })
        else send({ result: { userAgent: 'ok' } })
      } else if (method === 'config/read') send({ result: { config: { shell_environment_policy: {} }, layers: [] } })
      else if (method === 'thread/start') send({ result: { thread: { id: 's-ok' }, model: 'm' } })
      else if (method === 'thread/unsubscribe') send({ result: { status: 'unsubscribed' } })
      else if (method === 'turn/start') {
        send({ result: { turn: { id: 't1' } } })
        child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 's-ok', turn: { id: 't1', status: 'completed' } } }) + '\n')
      }
    })
    return { child, close: async () => { rec.closes++; rec.closed = true; child.exitCode = 0; child.stdin.end(); child.stdout.end(); child.emit('exit', 0, null) } }
  }, undefined, undefined, { sharedCodex: true })
  t.after(() => retryExec.close())
  assert.equal((await retryExec.run(opts('r1'))).status, 'completed')
  assert.equal(physCount, 2)
  assert.equal(physList[0].closed, true)
  assert.equal(physList[0].closes, 1)
  assert.equal(physList[1].closed, false)
})

test('config/read policy fallback remembers exclusive entry per scope, keeps background wake warm, drops solo empty shared proc, and protects siblings', async t => {
  const root = makeTempEnv(t)
  let configReads = 0
  let policyUnsafe = true
  const h = createPhysicalHarness({
    configFor: () => {
      configReads++
      return policyUnsafe
        ? { profile: 'custom', shell_environment_policy: {} }
        : { shell_environment_policy: {} }
    },
  })
  const cliEvents = []
  const onCli = msg => cliEvents.push(msg)
  subscribe('chonkyfish.work.cli', onCli)
  t.after(() => unsubscribe('chonkyfish.work.cli', onCli))

  const executor = createTurnExecutor(
    p => p === workDetails,
    null,
    h.launch,
    undefined,
    undefined,
    { sharedCodex: true },
  )
  t.after(() => executor.close())

  const pids = []
  const mk = (threadId, text, extra = {}) => ({
    provider: 'codex',
    instanceId: 'codex',
    project: { id: 'p', path: root, device: 'd1', inode: 'i1' },
    threadId, turnId: 'turn-' + text, sessionId: null, model: 'm', text,
    signal: new AbortController().signal,
    onEvent() {},
    onProcess: pid => pids.push(pid),
    ...extra,
  })

  // Solo policy rejection: shared proc closes immediately (no useless empty proc), exclusive fallback keeps bg + wake warm
  const bg = backgroundGroup(() => {})
  bg.observe({ type: 'step', id: 'cmd-1', backgroundKind: 'command', status: 'running', processId: 'p1' }, 'm1', { title: 'cmd' })
  assert.equal((await executor.run(mk('tSolo', 'one', { background: bg }))).status, 'completed')
  assert.equal(configReads, 1)
  assert.equal(h.physicals.length, 2)
  assert.equal(h.physicals[0].closed, true, 'solo rejected shared process must close immediately')
  assert.equal(h.physicals[0].closes, 1)
  assert.equal(executor.codexStats().processes, 0)
  const exclusiveProc = h.physicals[1]
  assert.equal(exclusiveProc.closed, false)
  assert.equal(exclusiveProc.env.CHONKYFISH_WORK_THREAD, 'tSolo')
  const soloSession = exclusiveProc.threadStarts[0].sessionId

  // Same scope follow-up and background wake reuse the warm exclusive entry without retrying shared or config/read
  assert.equal((await executor.run(mk('tSolo', 'wake', { sessionId: soloSession, wake: true }))).status, 'completed')
  assert.equal((await executor.run(mk('tSolo', 'two', { sessionId: soloSession }))).status, 'completed')
  assert.equal(configReads, 1, 'same scope must not retry shared or config/read')
  assert.equal(h.physicals.length, 2)
  assert.equal(exclusiveProc.closed, false)
  assert.equal(cliEvents.at(-1).action, 'reuse')
  assert.equal(cliEvents.at(-1).shared, undefined)
  assert.equal(bg.active, true, 'background group must stay alive across warm exclusive reuse')

  // Scope/identity change (generation) invalidates the remembered exclusive entry and re-evaluates sharing cleanly
  policyUnsafe = false
  assert.equal((await executor.run(mk('tSolo', 'new-gen', {
    sessionId: soloSession,
    runtime: { generation: 'g2' },
  }))).status, 'completed')
  assert.equal(exclusiveProc.closed, true, 'different generation must invalidate remembered exclusive entry')
  assert.equal(configReads, 2)
  assert.equal(executor.codexStats().processes, 1)

  // Sibling protection: when a sibling thread shares the physical process, policy rejection must NOT kill the sibling
  const sib = h.physicals[2]
  const sibSess = sib.threadStarts[0].sessionId
  policyUnsafe = true
  assert.equal((await executor.run(mk('tReject', 'rej', {
    runtime: { generation: 'g2' },
  }))).status, 'completed')
  assert.equal(sib.closed, false, 'policy rejection on one session must not kill sibling shared process')
  // Sibling continues reusing its warm shared handle cleanly
  assert.equal((await executor.run(mk('tSolo', 'sib-cont', {
    sessionId: sibSess,
    runtime: { generation: 'g2' },
  }))).status, 'completed')
  assert.equal(sib.closed, false)
  assert.equal(cliEvents.at(-1).shared, true)
  assert.equal(cliEvents.at(-1).threadReused, true)
  bg.close()
  await executor.close()
  assert.equal(executor.codexStats().processes, 0)
  assert.ok(h.physicals.every(p => p.closes === 1))
})

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('generative property-based test verifies all pool invariants across randomized histories', async () => {
  for (const seed of [1, 42, 2026]) {
    const rng = makeRng(seed)
    const maxIdle = 3, maxEmpty = 2
    let openThrows = false
    const h = createUnitMuxHarness({ onOpen: () => (openThrows ? 'throw' : null) })
    const model = new Map()
    const pool = createCodexPool({ launch: h.launch, createMultiplexer: h.createMultiplexer, maxIdleProcesses: maxIdle, maxEmptyProcesses: maxEmpty })
    let nextLease = 1, expectedLaunches = 0, expectedReuses = 0
    const instances = ['codex.a', 'codex.b']
    const gens = new Map(instances.map(id => [id, 'g0']))
    const homes = new Map(instances.map(id => [id, '/h0']))
    const cwds = ['/w0', '/w1', '/w2', '/w3']

    function checkInvariants(step) {
      const stats = pool.stats()
      const procs = new Set(), byKeyLive = new Map()
      let liveHandles = 0, activeOrBgEvicted = false
      for (const rec of model.values()) {
        liveHandles++
        const p = rec.lease.process
        procs.add(p)
        assert.equal(p.key, rec.scope.key, `seed=${seed} step=${step} cross-scope lease`)
        if (!p.closed && !p.dead && !p.draining) {
          if (byKeyLive.has(p.key)) assert.equal(byKeyLive.get(p.key), p, `seed=${seed} step=${step} duplicate scope proc`)
          byKeyLive.set(p.key, p)
        }
        if ((rec.state === 'active' || rec.bg) && p.closed && !rec.allowedClose) activeOrBgEvicted = true
      }
      assert.equal(activeOrBgEvicted, false, `seed=${seed} step=${step} active/bg proc closed unexpectedly`)
      for (const p of procs) {
        if (p.closed) continue
        const recs = [...model.values()].filter(r => r.lease.process === p)
        assert.equal(p.leases.size, recs.length)
        assert.equal(p.activeCount, recs.filter(r => r.state === 'active').length)
        assert.equal(p.bgCount, recs.filter(r => r.bg).length)
      }
      assert.ok(stats.emptyProcesses <= maxEmpty)
      if (stats.emptyProcesses > 0) assert.ok(stats.emptyProcesses + stats.parkedOnlyProcesses <= maxIdle)
      assert.equal(stats.launches, expectedLaunches)
      assert.equal(stats.reuses, expectedReuses)
      assert.equal(stats.launches - stats.closes, stats.processes)
      assert.equal(stats.handles, liveHandles)
      for (const rec of h.physicals) {
        if (!rec.closed) assert.equal(rec.signalAborted, undefined)
        if (rec.closed) assert.equal(rec.closes, 1, `seed=${seed} step=${step} double cli.close`)
      }
    }

    function dropProcessLeases(proc, onlyNonBg = false) {
      for (const [id, rec] of [...model]) {
        if (rec.lease.process !== proc) continue
        if (onlyNonBg && (rec.state === 'active' || rec.bg)) continue
        rec.allowedClose = true
        rec.lease.cli.close()
        model.delete(id)
      }
    }

    for (let step = 0; step < 200; step++) {
      const r = rng()
      if (r < 0.35) {
        const instanceId = instances[Math.floor(rng() * instances.length)]
        const cwd = cwds[Math.floor(rng() * cwds.length)]
        const generation = gens.get(instanceId), homePath = homes.get(instanceId)
        const scope = codexScope({
          instanceId, provider: 'codex', cwd, project: { device: '1', inode: cwd },
          binaryIdentity: 'bin1', runtime: { generation, homePath },
          processEnv: { HOME: '/u', CODEX_HOME: homePath },
        })
        openThrows = rng() < 0.08
        try {
          const lease = pool.acquire({
            ...scope, provider: 'codex', cwd, runtime: { generation, homePath },
            onDisconnect: (proc, reason) => dropProcessLeases(proc, reason === 'stale'),
          })
          if (lease.reused) expectedReuses++; else expectedLaunches++
          model.set(nextLease++, { lease, scope, state: 'active', bg: false, allowedClose: false })
        } catch {
          assert.equal(openThrows, true)
        } finally {
          openThrows = false
        }
      } else if (r < 0.52 && model.size) {
        const [, rec] = [...model.entries()][Math.floor(rng() * model.size)]
        rec.state = 'parked'
        rec.bg = rng() < 0.35
        rec.lease.setState('parked', rec.bg)
        pool.trim()
      } else if (r < 0.64 && model.size) {
        const [, rec] = [...model.entries()][Math.floor(rng() * model.size)]
        rec.bg = false
        rec.lease.setBackground(false)
        pool.trim()
      } else if (r < 0.78 && model.size) {
        const [id, rec] = [...model.entries()][Math.floor(rng() * model.size)]
        rec.allowedClose = true
        rec.lease.cli.close()
        model.delete(id)
      } else if (r < 0.85) {
        const instanceId = instances[Math.floor(rng() * instances.length)]
        for (const rec of model.values()) if (rec.scope.instanceId === instanceId) rec.allowedClose = true
        await pool.releaseInstance(instanceId)
        for (const [id, rec] of [...model]) if (rec.scope.instanceId === instanceId) model.delete(id)
      } else if (r < 0.91) {
        gens.set(instances[Math.floor(rng() * instances.length)], 'g' + (step + 1))
      } else if (r < 0.95) {
        homes.set(instances[Math.floor(rng() * instances.length)], '/h' + (step + 1))
      } else if (model.size) {
        const rec = [...model.values()][Math.floor(rng() * model.size)]
        const proc = rec.lease.process
        for (const other of model.values()) if (other.lease.process === proc) other.allowedClose = true
        proc.onPhysicalClose()
        dropProcessLeases(proc, false)
      }
      checkInvariants(step)
    }

    await pool.close()
    model.clear()
    assert.equal(pool.stats().processes, 0)
    assert.equal(pool.stats().handles, 0)
    assert.equal(pool.stats().launches, pool.stats().closes)
    assert.ok(h.physicals.every(p => p.closes === 1))
  }
})

test('synthetic benchmark compares 100 turns on same scope (exclusive vs pooled over real mux)', async t => {
  const root = makeTempEnv(t)
  const N = 100, simulatedSpawnMs = 2
  const exH = createPhysicalHarness()
  const poolH = createPhysicalHarness()
  const exclusiveExec = createTurnExecutor(() => false, null, (...args) => {
    const start = performance.now()
    while (performance.now() - start < simulatedSpawnMs) { /* simulate spawn cost */ }
    return exH.launch(...args)
  })
  const pooledExec = createTurnExecutor(() => false, null, (...args) => {
    const start = performance.now()
    while (performance.now() - start < simulatedSpawnMs) { /* simulate spawn cost */ }
    return poolH.launch(...args)
  }, undefined, undefined, { sharedCodex: true })
  t.after(() => Promise.all([exclusiveExec.close(), pooledExec.close()]))

  const mk = i => ({
    provider: 'codex', instanceId: 'codex', project: { id: 'p', path: root, device: 'd', inode: 'i' },
    threadId: 'bench-' + i, turnId: 'u-' + i, sessionId: null, model: 'm', text: 'ping',
    signal: new AbortController().signal, onEvent() {}, onProcess() {},
  })

  const t0 = performance.now()
  for (let i = 0; i < N; i++) assert.equal((await exclusiveExec.run(mk(i))).status, 'completed')
  const exclusiveMs = performance.now() - t0

  const t1 = performance.now()
  for (let i = 0; i < N; i++) assert.equal((await pooledExec.run(mk(i))).status, 'completed')
  const pooledMs = performance.now() - t1

  assert.equal(poolH.physicals.length, 1)
  assert.equal(pooledExec.codexStats().launches, 1)
  assert.equal(pooledExec.codexStats().reuses, N - 1)
  console.log(`BENCH_SYNTHETIC exclusive=${exclusiveMs.toFixed(2)}ms pooled=${pooledMs.toFixed(2)}ms speedup=${(exclusiveMs / pooledMs).toFixed(2)}x spawns=${N}->${poolH.physicals.length}`)
})
