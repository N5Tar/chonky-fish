import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { workToolEnvKeys } from '../cli.js'
import { canShareCodexPolicy, codexThreadConfig } from '../codex-environment.js'
import { threadParams } from '../protocol/codex.js'
import { runTurn } from '../protocol/index.js'
import { THREAD_UNLOAD_UNCONFIRMED_CODE } from '../protocol/codex-multiplexer.js'
import { SessionTransport } from '../protocol/rpc.js'

const CODEX_BIN = process.env.CODEX_TEST_BIN || ''
const hasCodex = Boolean(CODEX_BIN && existsSync(CODEX_BIN))
const prefix = 'shell_environment_policy.set.'
const defaultPolicy = () => ({
  inherit: null,
  ignore_default_excludes: null,
  exclude: null,
  set: null,
  include_only: null,
  filters: null,
  experimental_use_profile: null,
})

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try { return fn() } finally { Object.defineProperty(process, 'platform', original) }
}

function mockChild(onMessage) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid: 42, exitCode: null, signalCode: null })
  const send = msg => stdout.write(JSON.stringify(msg) + '\n')
  createInterface({ input: stdin }).on('line', line => onMessage(JSON.parse(line), send, child))
  return child
}

test('empty or falsy-only environments are shareable with empty config', () => {
  assert.deepEqual(codexThreadConfig(), {})
  assert.deepEqual(codexThreadConfig(null), {})
  assert.deepEqual(codexThreadConfig({}), {})
  assert.deepEqual(codexThreadConfig({ CHONKYFISH_VISUAL: '', CHONKYFISH_PANEL: undefined, CHONKYFISH_WAIT: null }), {})
  assert.deepEqual(codexThreadConfig({}, { args: ['-c', 'mcp_servers.demo.command="/bin/echo"'], env: { CUSTOM: 'ok' } }), {})
})

test('all allowlisted tool keys map to dotted shell_environment_policy.set entries preserving exact values', () => {
  const env = Object.fromEntries(workToolEnvKeys.map((key, index) => [
    key,
    index === 0 ? `a b 'c' "d" $HOME \\\\ e=f\nline2` : index === 1 ? '中文/路径 C:\\Program Files\\node.exe' : `/tmp/s-${index}`,
  ]))
  const expected = Object.fromEntries(Object.entries(env).map(([k, v]) => [prefix + k, v]))
  withPlatform('darwin', () => {
    assert.deepEqual(codexThreadConfig(env), expected)
  })
  withPlatform('win32', () => {
    assert.deepEqual(codexThreadConfig(env), { ...expected, [prefix + 'CHONKYFISH_NODE']: process.execPath })
    assert.deepEqual(codexThreadConfig({}), {})
  })
})

test('codexThreadConfig fails closed on invalid environments or CHONKYFISH_* runtime env overrides', () => {
  const env = { CHONKYFISH_WORK_THREAD: 't-1' }
  const expected = { [prefix + 'CHONKYFISH_WORK_THREAD']: 't-1' }
  assert.deepEqual(withPlatform('darwin', () => codexThreadConfig(env, { env: { CUSTOM_FLAG: '1', HTTPS_PROXY: 'http://127.0.0.1:8080' } })), expected)
  assert.deepEqual(withPlatform('darwin', () => codexThreadConfig(env, { args: ['-c', 'mcp_servers.demo.command="/bin/echo"'] })), expected)

  const rejectedCases = [
    [{ PATH: '/evil' }],
    [{ GITHUB_TOKEN: 'secret' }],
    [{ CHONKYFISH_UNKNOWN: '1' }],
    [{ CHONKYFISH_NODE: '/custom/node' }],
    [{ ['__proto__']: 'pollute' }],
    [{ constructor: 'pollute' }],
    [{ CHONKYFISH_WORK_THREAD: 123 }],
    [{ CHONKYFISH_WORK_THREAD: false }],
    [{ CHONKYFISH_WORK_THREAD: {} }],
    [{ CHONKYFISH_WORK_THREAD: 'bad\0value' }],
    [{ CHONKYFISH_WORK_THREAD: 'bad\ud800value' }],
    [['CHONKYFISH_WORK_THREAD']],
    [new Map([['CHONKYFISH_WORK_THREAD', 't-1']])],
    [Object.assign({}, env, { [Symbol('x')]: '1' })],
    [env, { env: { CHONKYFISH_VISUAL: 'leak' } }],
    [env, { env: { chonkyfish_browser_socket: '/tmp/x' } }],
    [{}, { env: { CHONKYFISH_AGENT: '/bin/agent' } }],
    [env, { env: Object.assign({}, { [Symbol('k')]: 'v' }) }],
    [env, { env: ['bad'] }],
    [env, 'bad-runtime'],
  ]
  for (const [e, r] of rejectedCases) {
    assert.equal(codexThreadConfig(e, r), null, `expected null for ${String(e)} / ${JSON.stringify(r)}`)
  }
})

test('canShareCodexPolicy permits clean effective policies and rejects conflicts, missing or unknown shapes', () => {
  const allowed = [
    { profile: null, shell_environment_policy: defaultPolicy() },
    { shell_environment_policy: { ...defaultPolicy(), inherit: 'all' } },
    { shell_environment_policy: { ...defaultPolicy(), exclude: [] } },
    { shell_environment_policy: { ...defaultPolicy(), ignore_default_excludes: true } },
    { shell_environment_policy: { ...defaultPolicy(), ignore_default_excludes: false } },
    { shell_environment_policy: { ...defaultPolicy(), experimental_use_profile: false } },
    { shell_environment_policy: { ...defaultPolicy(), set: {} } },
    { shell_environment_policy: { ...defaultPolicy(), set: { USER_SET: 'from_toml', CLI_SET: 'from_cli' } } },
  ]
  for (const config of allowed) assert.equal(canShareCodexPolicy(config), true, JSON.stringify(config))

  const rejected = [
    null,
    undefined,
    'bad',
    [],
    {},
    { shell_environment_policy: null },
    { shell_environment_policy: 'bad' },
    { shell_environment_policy: [] },
    { profile: 'strict', shell_environment_policy: defaultPolicy() },
    { profile: '', shell_environment_policy: defaultPolicy() },
    { shell_environment_policy: { ...defaultPolicy(), inherit: 'core' } },
    { shell_environment_policy: { ...defaultPolicy(), inherit: 'none' } },
    { shell_environment_policy: { ...defaultPolicy(), inherit: 'unknown' } },
    { shell_environment_policy: { ...defaultPolicy(), exclude: ['KEEP_EXCLUDED'] } },
    { shell_environment_policy: { ...defaultPolicy(), exclude: 'bad' } },
    { shell_environment_policy: { ...defaultPolicy(), include_only: [] } },
    { shell_environment_policy: { ...defaultPolicy(), include_only: ['PATH'] } },
    { shell_environment_policy: { ...defaultPolicy(), filters: {} } },
    { shell_environment_policy: { ...defaultPolicy(), filters: { FOO: 'exclude' } } },
    { shell_environment_policy: { ...defaultPolicy(), filters: { PATH: 'include' } } },
    { shell_environment_policy: { ...defaultPolicy(), experimental_use_profile: true } },
    { shell_environment_policy: { ...defaultPolicy(), experimental_use_profile: 'yes' } },
    { shell_environment_policy: { ...defaultPolicy(), ignore_default_excludes: 'yes' } },
    { shell_environment_policy: { ...defaultPolicy(), set: 'bad' } },
    { shell_environment_policy: { ...defaultPolicy(), set: { CHONKYFISH_WORK_THREAD: 'preset' } } },
    { shell_environment_policy: { ...defaultPolicy(), set: { chonkyfish_panel: '/p' } } },
    { shell_environment_policy: { ...defaultPolicy(), set: { [Symbol('k')]: '1' } } },
    { shell_environment_policy: { ...defaultPolicy(), future_filter: ['x'] } },
    { shell_environment_policy: Object.assign(defaultPolicy(), { [Symbol('s')]: true }) },
  ]
  for (const config of rejected) assert.equal(canShareCodexPolicy(config), false, String(config))

  const clean = { profile: null, shell_environment_policy: defaultPolicy() }
  const reason = 'To load project-local config, add as trusted.'
  assert.equal(canShareCodexPolicy(clean, []), true)
  assert.equal(canShareCodexPolicy(clean, [{ name: { type: 'project', dotCodexFolder: '/p/.codex' }, disabledReason: reason, config: {} }]), true)
  assert.equal(canShareCodexPolicy(clean, [{ name: { type: 'project', dotCodexFolder: '/p/.codex' }, disabledReason: reason, config: { model: 'x' } }]), true)
  assert.equal(canShareCodexPolicy(
    { profile: null, shell_environment_policy: { ...defaultPolicy(), set: { USER_SET: '1' } } },
    [{ name: { type: 'project', dotCodexFolder: '/p/.codex' }, config: { shell_environment_policy: { set: { USER_SET: '1' } } } }],
  ), true)
  const rejectedLayers = [
    null,
    'bad',
    [null],
    [{ name: null, config: {} }],
    [{ name: { type: 'project' }, config: null }],
    [{ name: { type: 'project' }, disabledReason: reason, config: Object.assign({}, { [Symbol('s')]: 1 }) }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { shell_environment_policy: { exclude: ['FOO'] } } }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { shell_environment_policy: { include_only: ['PATH'] } } }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { shell_environment_policy: { inherit: 'core' } } }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { shell_environment_policy: { filters: { FOO: 'exclude' } } } }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { shell_environment_policy: { set: { USER_SET: '1' } } } }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { shell_environment_policy: {} } }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { profile: 'strict' } }],
    [{ name: { type: 'project' }, disabledReason: reason, config: { 'shell_environment_policy.exclude': ['FOO'] } }],
  ]
  for (const layers of rejectedLayers) {
    assert.equal(canShareCodexPolicy(clean, layers), false, String(layers))
  }
})

test('property-based invariants hold across 500 randomized environments, runtimes and policies', () => {
  const rand = mulberry32(0xc0de5e7)
  const sampleValues = ['simple', 'a b', "q'u\"o$te", 'C:\\dir\\node.exe', '中文=1\nline2', '', undefined, null]
  const pick = arr => arr[Math.floor(rand() * arr.length)]
  const allowedSet = new Set(workToolEnvKeys)
  const started = performance.now()
  for (let i = 0; i < 500; i++) {
    const env = {}
    for (let j = 0; j < Math.floor(rand() * 5); j++) env[pick(workToolEnvKeys)] = pick(sampleValues)
    const injectBadKey = rand() < 0.2
    if (injectBadKey) env[pick(['PATH', 'GITHUB_TOKEN', 'CHONKYFISH_EXTRA', 'CHONKYFISH_NODE'])] = 'x'
    const injectBadVal = !injectBadKey && rand() < 0.15
    if (injectBadVal) env[pick(workToolEnvKeys)] = pick(['a\0b', '\ud800', 7, true])
    const injectBadRuntimeEnv = rand() < 0.15
    const runtime = { env: injectBadRuntimeEnv ? { CHONKYFISH_LEAK: '1' } : { NORMAL_VAR: 'ok' } }

    const envSnapshot = structuredClone(env)
    const runtimeSnapshot = structuredClone(runtime)
    const out = withPlatform('darwin', () => codexThreadConfig(env, runtime))
    assert.deepEqual(out, withPlatform('darwin', () => codexThreadConfig(env, runtime)))
    assert.deepEqual(env, envSnapshot)
    assert.deepEqual(runtime, runtimeSnapshot)

    if (injectBadRuntimeEnv || injectBadKey || injectBadVal) {
      assert.equal(out, null)
    } else {
      assert.ok(out && typeof out === 'object')
      for (const [k, v] of Object.entries(out)) {
        assert.ok(k.startsWith(prefix))
        const raw = k.slice(prefix.length)
        assert.ok(allowedSet.has(raw))
        assert.equal(v, env[raw])
        assert.equal(typeof v, 'string')
        assert.ok(v.isWellFormed() && !v.includes('\0'))
      }
      for (const [k, v] of Object.entries(env)) {
        if (allowedSet.has(k) && typeof v === 'string' && v.length > 0) assert.equal(out[prefix + k], v)
        else assert.ok(!Object.hasOwn(out, prefix + k))
      }
    }

    const policy = defaultPolicy()
    const reason = pick(['ok', 'inherit', 'exclude', 'include_only', 'filters', 'profile', 'use_profile', 'preset', 'future'])
    const config = { profile: null, shell_environment_policy: policy }
    if (reason === 'inherit') policy.inherit = pick(['core', 'none'])
    else if (reason === 'exclude') policy.exclude = ['X']
    else if (reason === 'include_only') policy.include_only = ['PATH']
    else if (reason === 'filters') policy.filters = { FOO: 'exclude' }
    else if (reason === 'profile') config.profile = 'strict'
    else if (reason === 'use_profile') policy.experimental_use_profile = true
    else if (reason === 'preset') policy.set = { [pick(['CHONKYFISH_WORK_THREAD', 'chonkyfish_x'])]: '1' }
    else if (reason === 'future') policy.unknown_rule = true
    else {
      policy.inherit = pick([null, 'all'])
      policy.set = { OTHER_VAR: '1' }
    }
    assert.equal(canShareCodexPolicy(config), reason === 'ok')
  }
  const elapsedMs = performance.now() - started
  const benchEnv = { CHONKYFISH_WORK_THREAD: 't-bench', CHONKYFISH_VISUAL_DIR: '/tmp/v', CHONKYFISH_BROWSER_SOCKET: '/tmp/b.sock' }
  const benchStart = performance.now()
  for (let i = 0; i < 10_000; i++) codexThreadConfig(benchEnv)
  const benchMs = performance.now() - benchStart
  console.log(`property 500x: ${elapsedMs.toFixed(2)}ms; codexThreadConfig 10000x: ${benchMs.toFixed(2)}ms (${(benchMs * 100).toFixed(2)}ns/call)`)
})

test('runTurn checks config/read before start/resume/fork, forces exclusive without sending prompts, and preserves errors and reuse', async () => {
  const cfg = codexThreadConfig({ CHONKYFISH_WORK_THREAD: 't-alpha' })
  assert.ok(!Object.hasOwn(threadParams({ cwd: '/tmp' }), 'config'))
  assert.ok(!Object.hasOwn(threadParams({ cwd: '/tmp', codexThreadConfig: null }), 'config'))
  assert.ok(!Object.hasOwn(threadParams({ cwd: '/tmp', codexThreadConfig: {} }), 'config'))
  const built = threadParams({ cwd: '/tmp', codexThreadConfig: cfg })
  assert.deepEqual(built.config, cfg)
  assert.notEqual(built.config, cfg)
  assert.throws(() => threadParams({ cwd: '/tmp', codexThreadConfig: 'bad' }))
  assert.throws(() => threadParams({ cwd: '/tmp', codexThreadConfig: [] }))

  // Positive path: start, resume, fork verify config/read({ cwd, includeLayers: false }) then send config.
  for (const mode of ['start', 'resume', 'fork']) {
    const methods = []
    let readParams, threadConfig
    const child = mockChild((msg, send) => {
      if (msg.method) methods.push(msg.method)
      if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'mock' } })
      if (msg.method === 'config/read') {
        readParams = msg.params
        return send({ id: msg.id, result: {
          config: { profile: null, shell_environment_policy: { ...defaultPolicy(), set: { USER_SET: '1' } } },
          layers: [{ name: { type: 'project', dotCodexFolder: '/tmp/.codex' }, disabledReason: 'untrusted', config: { model: 'x' } }],
        } })
      }
      if (msg.method === 'thread/start' || msg.method === 'thread/resume' || msg.method === 'thread/fork') {
        threadConfig = msg.params.config
        return send({ id: msg.id, result: { thread: { id: mode === 'resume' ? 'src' : 'new-thread', cwd: '/tmp' } } })
      }
      if (msg.method === 'thread/turns/list') return send({ id: msg.id, result: { data: [{ id: 'cut' }] } })
      if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 'turn-1' } } })
        send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn-1', status: 'completed' } } })
      }
    })
    const result = await runTurn({
      provider: 'codex', cwd: '/tmp', text: 'hi', child, codexThreadConfig: cfg,
      ...(mode === 'resume' && { sessionId: 'src' }),
      ...(mode === 'fork' && { fork: { sessionId: 'src', nativeId: 'cut' } }),
      onEvent() {},
    })
    assert.equal(result.status, 'completed')
    assert.deepEqual(readParams, { cwd: '/tmp', includeLayers: true })
    assert.deepEqual(threadConfig, cfg)
    assert.equal(methods.indexOf('config/read'), 2)
    assert.equal(methods.indexOf('thread/' + mode), 3)
  }

  // Fallback counterexamples: conflict, missing policy, malformed result, or unsupported RPC -> forceExclusive with zero thread/turn RPCs.
  const fallbacks = [
    { reply: { result: { config: { profile: null, shell_environment_policy: { ...defaultPolicy(), exclude: ['FOO'] } }, layers: [] } } },
    { reply: { result: { config: { profile: null, shell_environment_policy: { ...defaultPolicy(), include_only: ['PATH'] } }, layers: [] } } },
    { reply: { result: { config: { profile: null, shell_environment_policy: { ...defaultPolicy(), inherit: 'core' } }, layers: [] } } },
    { reply: { result: { config: { profile: 'strict', shell_environment_policy: defaultPolicy() }, layers: [] } } },
    { reply: { result: { config: { profile: null, shell_environment_policy: { ...defaultPolicy(), set: { CHONKYFISH_WORK_THREAD: 'old' } } }, layers: [] } } },
    { reply: { result: { config: { profile: null, shell_environment_policy: defaultPolicy() }, layers: [{ name: { type: 'project', dotCodexFolder: '/tmp/.codex' }, disabledReason: 'untrusted', config: { shell_environment_policy: { exclude: ['FOO'] } } }] } } },
    { reply: { result: { config: { profile: null, shell_environment_policy: defaultPolicy() }, layers: [{ name: { type: 'project', dotCodexFolder: '/tmp/.codex' }, disabledReason: 'untrusted', config: { profile: 'strict' } }] } } },
    { reply: { result: { config: { profile: null, shell_environment_policy: defaultPolicy() } } } },
    { reply: { result: { config: {}, layers: [] } } },
    { reply: { result: 'not-an-object' } },
    { reply: { error: { code: -32601, message: 'Method not found' } } },
  ]
  for (const mode of ['start', 'resume', 'fork']) {
    for (const { reply } of fallbacks) {
      const methods = []
      let hooks = 0
      const child = mockChild((msg, send) => {
        if (msg.method) methods.push(msg.method)
        if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'mock' } })
        if (msg.method === 'initialized') return
        if (msg.method === 'config/read') return send({ id: msg.id, ...reply })
        throw new Error('unexpected RPC after fallback: ' + msg.method)
      })
      const transport = new SessionTransport(child, 'codex')
      const result = await runTurn({
        provider: 'codex', cwd: '/tmp', text: 'secret prompt', child, transport, codexThreadConfig: cfg,
        ...(mode === 'resume' && { sessionId: 'src' }),
        ...(mode === 'fork' && { fork: { sessionId: 'src', nativeId: 'cut' } }),
        onNativeFork: () => hooks++, onContext: () => hooks++, onHandoff: () => hooks++,
        onEvent() {},
      })
      assert.deepEqual(result, { forceExclusive: true })
      assert.deepEqual(methods, ['initialize', 'initialized', 'config/read'])
      assert.equal(hooks, 0)
      assert.equal(transport.session, undefined)
    }
  }

  // Virtual thread/resume returning THREAD_UNLOAD_UNCONFIRMED_CODE (-32002) forces exclusive only with non-empty codexThreadConfig.
  for (const scenario of [
    { name: 'resume-shared', sessionId: 'src', config: cfg, code: THREAD_UNLOAD_UNCONFIRMED_CODE, expected: { forceExclusive: true } },
    { name: 'resume-empty', sessionId: 'src', config: {}, code: THREAD_UNLOAD_UNCONFIRMED_CODE, expectedStatus: 'failed' },
    { name: 'start-shared', sessionId: undefined, config: cfg, code: THREAD_UNLOAD_UNCONFIRMED_CODE, expectedStatus: 'failed' },
    { name: 'resume-other-error', sessionId: 'src', config: cfg, code: -32602, expectedStatus: 'failed' },
  ]) {
    const methods = []
    let hooks = 0
    const child = mockChild((msg, send) => {
      if (msg.method) methods.push(msg.method)
      if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'mock' } })
      if (msg.method === 'initialized') return
      if (msg.method === 'config/read') {
        return send({ id: msg.id, result: { config: { profile: null, shell_environment_policy: defaultPolicy() }, layers: [] } })
      }
      if (msg.method === 'thread/resume' || msg.method === 'thread/start') {
        return send({ id: msg.id, error: { code: scenario.code, message: 'Thread unsubscribe not confirmed' } })
      }
      throw new Error('unexpected RPC: ' + msg.method)
    })
    const transport = new SessionTransport(child, 'codex')
    const result = await runTurn({
      provider: 'codex', cwd: '/tmp', text: 'do not send', child, transport,
      sessionId: scenario.sessionId, codexThreadConfig: scenario.config,
      onContext: () => hooks++, onHandoff: () => hooks++, onEvent() {},
    })
    if (scenario.expected) assert.deepEqual(result, scenario.expected, scenario.name)
    else {
      assert.equal(result.forceExclusive, undefined, scenario.name)
      assert.equal(result.status, scenario.expectedStatus, scenario.name)
      assert.equal(result.retrySetup, undefined, scenario.name)
    }
    assert.ok(!methods.includes('turn/start') && !methods.includes('thread/inject_items'), scenario.name)
    assert.equal(hooks, 0, scenario.name)
    assert.equal(transport.session, undefined, scenario.name)
  }

  // Abort concurrent with THREAD_UNLOAD_UNCONFIRMED_CODE preserves cancellation.
  const acResume = new AbortController()
  const abortResumeChild = mockChild((msg, send) => {
    if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'mock' } })
    if (msg.method === 'initialized') return
    if (msg.method === 'config/read') {
      return send({ id: msg.id, result: { config: { profile: null, shell_environment_policy: defaultPolicy() }, layers: [] } })
    }
    if (msg.method === 'thread/resume') {
      acResume.abort()
      return send({ id: msg.id, error: { code: THREAD_UNLOAD_UNCONFIRMED_CODE, message: 'unconfirmed' } })
    }
  })
  assert.deepEqual(
    await runTurn({ provider: 'codex', cwd: '/tmp', text: 'hi', child: abortResumeChild, signal: acResume.signal, sessionId: 'src', codexThreadConfig: cfg, onEvent() {} }),
    { status: 'cancelled' },
  )

  // Disconnect and temporary RPC errors keep existing failed + retrySetup semantics.
  for (const kind of ['eof', 'temp-error']) {
    const child = mockChild((msg, send, c) => {
      if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'mock' } })
      if (msg.method === 'config/read') {
        if (kind === 'eof') c.stdout.end()
        else send({ id: msg.id, error: { code: -32603, message: 'connection reset by peer' } })
      }
    })
    const result = await runTurn({ provider: 'codex', cwd: '/tmp', text: 'hi', child, codexThreadConfig: cfg, onEvent() {} })
    assert.equal(result.forceExclusive, undefined)
    assert.equal(result.status, 'failed')
    assert.equal(result.retrySetup, true)
  }

  // Abort during config/read preserves cancellation.
  const ac = new AbortController()
  const abortChild = mockChild((msg, send) => {
    if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'mock' } })
    if (msg.method === 'config/read') ac.abort()
  })
  const aborted = await runTurn({ provider: 'codex', cwd: '/tmp', text: 'hi', child: abortChild, signal: ac.signal, codexThreadConfig: cfg, onEvent() {} })
  assert.deepEqual(aborted, { status: 'cancelled' })

  // Warm reuse with transport.session skips initialize and config/read.
  const reuseMethods = []
  const reuseChild = mockChild((msg, send) => {
    if (msg.method) reuseMethods.push(msg.method)
    if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn-2' } } })
      send({ method: 'turn/completed', params: { threadId: 'src', turn: { id: 'turn-2', status: 'completed' } } })
    }
  })
  const reuseTransport = new SessionTransport(reuseChild, 'codex')
  reuseTransport.session = { sessionId: 'src', model: 'm1' }
  const reused = await runTurn({ provider: 'codex', cwd: '/tmp', text: 'next', child: reuseChild, transport: reuseTransport, codexThreadConfig: cfg, onEvent() {} })
  assert.equal(reused.status, 'completed')
  assert.deepEqual(reuseMethods, ['turn/start'])

  // Empty codexThreadConfig skips config/read and omits config.
  const emptyMethods = []
  let emptyStartParams
  const emptyChild = mockChild((msg, send) => {
    if (msg.method) emptyMethods.push(msg.method)
    if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'mock' } })
    if (msg.method === 'thread/start') {
      emptyStartParams = msg.params
      return send({ id: msg.id, result: { thread: { id: 'clean-t', cwd: '/tmp' } } })
    }
    if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn-3' } } })
      send({ method: 'turn/completed', params: { threadId: 'clean-t', turn: { id: 'turn-3', status: 'completed' } } })
    }
  })
  const emptyRes = await runTurn({ provider: 'codex', cwd: '/tmp', text: 'hi', child: emptyChild, codexThreadConfig: {}, onEvent() {} })
  assert.equal(emptyRes.status, 'completed')
  assert.deepEqual(emptyMethods, ['initialize', 'initialized', 'thread/start', 'turn/start'])
  assert.ok(!Object.hasOwn(emptyStartParams, 'config'))
})

function createFakeResponsesServer() {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(body)
      const input = Array.isArray(body.input) ? body.input : []
      let lastUserIdx = -1
      for (let i = input.length - 1; i >= 0; i--) if (input[i]?.role === 'user') { lastUserIdx = i; break }
      const tail = lastUserIdx >= 0 ? input.slice(lastUserIdx + 1) : input
      const hasToolOutput = tail.some(item => item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output')
      const lastUser = lastUserIdx >= 0 ? input[lastUserIdx] : null
      const userText = lastUser
        ? (Array.isArray(lastUser.content) ? lastUser.content.map(c => c.text || '').join('\n') : String(lastUser.content || ''))
        : ''
      const id = String(requests.length)
      let events
      if (!hasToolOutput) {
        const cmd = (/CMD:(.+)/.exec(userText)?.[1] ?? 'echo NO_CMD').trim()
        const toolName = (body.tools || []).map(t => t.name).find(n => ['shell', 'exec_command', 'shell_command'].includes(n)) || 'exec_command'
        const args = toolName === 'exec_command' ? { cmd } : toolName === 'shell_command' ? { command: cmd } : { command: ['sh', '-c', cmd] }
        const argsJson = JSON.stringify(args)
        const item = { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: toolName, arguments: argsJson }
        events = [
          { type: 'response.created', response: { id: 'r_' + id, object: 'response', status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
          { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: argsJson },
          { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: argsJson },
          { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
          { type: 'response.completed', response: { id: 'r_' + id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ]
      } else {
        const item = { type: 'message', id: 'm_' + id, role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }
        events = [
          { type: 'response.created', response: { id: 'r_' + id, object: 'response', status: 'in_progress', output: [] } },
          { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
          { type: 'response.completed', response: { id: 'r_' + id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ]
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const ev of events) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
      res.end()
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r) }),
  })))
}

function startIsolatedCodex({ home, codexHome, tmpdir, cwd, extraEnv = {}, extraArgs = [] }) {
  const child = spawn(CODEX_BIN, ['app-server', '--stdio', ...extraArgs], {
    cwd,
    env: { HOME: home, CODEX_HOME: codexHome, TMPDIR: tmpdir, PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-fake-local-only', ...extraEnv },
    stdio: 'pipe',
  })
  let seq = 0
  const pending = new Map()
  const events = []
  const stderr = []
  child.stderr.on('data', d => stderr.push(d.toString('utf8')))
  child.once('exit', code => {
    for (const p of pending.values()) p.reject(new Error(`codex exited ${code}: ${stderr.join('')}`))
    pending.clear()
  })
  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.id != null && !msg.method && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))
      else p.resolve(msg.result)
    } else if (msg.method && msg.id != null) {
      child.stdin.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Unexpected server request' } }) + '\n')
    } else events.push(msg)
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  async function init() {
    await rpc('initialize', { clientInfo: { name: 'chonkyfish_work', title: 'test', version: '1.0.0' }, capabilities: { experimentalApi: true, requiredHumanApproval: true } })
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n')
  }
  async function waitTurn(threadId, turnId, timeoutMs = 15000) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const ev = events.find(e => e.method === 'turn/completed' && e.params?.threadId === threadId && e.params?.turn?.id === turnId)
      if (ev) return { turn: ev.params.turn, related: events.filter(e => e.params?.threadId === threadId && e.params?.turnId === turnId) }
      await new Promise(r => setTimeout(r, 15))
    }
    throw new Error(`Timed out waiting for turn ${turnId}: ${stderr.join('')}`)
  }
  async function runCmd(threadId, cmd) {
    const { turn } = await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'CMD:' + cmd }] })
    const { turn: done, related } = await waitTurn(threadId, turn.id)
    assert.equal(done.status, 'completed')
    const out = related
      .filter(e => e.method === 'item/completed' && e.params?.item?.type === 'commandExecution')
      .map(e => (e.params.item.aggregatedOutput ?? '').trim())
      .join('')
    return { turnId: turn.id, out }
  }
  const close = () => new Promise(resolve => {
    if (child.exitCode != null) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), 1500).unref()
  })
  return { child, rpc, init, runCmd, close }
}

function scanTree(root, needle, hits = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name)
    if (entry.isDirectory()) scanTree(p, needle, hits)
    else if (entry.isFile()) {
      try { if (statSync(p).size < 10_000_000 && readFileSync(p).includes(needle)) hits.push(p) } catch {}
    }
  }
  return hits
}

const dumpCmd = 'printf "T=%s|V=%s|B=%s|P=%s|N=%s|U=%s|SH=%s|C=%s" "$CHONKYFISH_WORK_THREAD" "$CHONKYFISH_VISUAL_DIR" "$CHONKYFISH_BROWSER_SOCKET" "$CHONKYFISH_PANEL" "$CHONKYFISH_WAIT_SOCKET" "$USER_SET" "$SHARED_KEY" "$CLI_SET"'

test('real codex via CODEX_TEST_BIN enforces config/read before prompts and isolates dual threads, resume, and fork', { skip: !hasCodex && 'set CODEX_TEST_BIN to run real codex probe' }, async t => {
  const root = mkdtempSync('/tmp/cxe-')
  const server = await createFakeResponsesServer()
  t.after(async () => {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const makeDirs = name => {
    const s = join(root, name), home = join(s, 'h'), codexHome = join(s, 'c'), tmpdir = join(s, 't'), cwd = join(s, 'w')
    for (const d of [home, codexHome, tmpdir, cwd]) mkdirSync(d, { recursive: true })
    return { s, home, codexHome, tmpdir, cwd }
  }
  const writeCfg = (codexHome, body = '') => writeFileSync(join(codexHome, 'config.toml'),
    `model = "fake-model"\nmodel_provider = "local_fake"\n[model_providers.local_fake]\nname = "Local Fake"\nbase_url = "${server.url}"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\n${body}`)

  // Real policy conflicts must return forceExclusive without sending any prompt to the local model.
  const conflicts = [
    ['inherit_core', `[shell_environment_policy]\ninherit = "core"\n`, [], null],
    ['exclude', `[shell_environment_policy]\nexclude = ["KEEP_EXCLUDED"]\n`, [], null],
    ['include_only', `[shell_environment_policy]\ninclude_only = ["PATH","HOME"]\n`, [], null],
    ['filters', `[shell_environment_policy]\nfilters = { FOO = "exclude" }\n`, [], null],
    ['preset_chonky', `[shell_environment_policy.set]\nCHONKYFISH_WORK_THREAD = "preset"\n`, [], null],
    ['cli_inherit_core', '', ['-c', 'shell_environment_policy.inherit="core"'], null],
    ['cli_include_only', '', ['-c', 'shell_environment_policy.include_only=["PATH"]'], null],
    ['cli_preset_chonky', '', ['-c', 'shell_environment_policy.set.CHONKYFISH_PANEL="/p"'], null],
    ['untrusted_proj_exclude', '', [], `[shell_environment_policy]\nexclude = ["KEEP_EXCLUDED"]\n`],
    ['untrusted_proj_include_only', '', [], `[shell_environment_policy]\ninclude_only = ["PATH","HOME"]\n`],
    ['untrusted_proj_set', '', [], `[shell_environment_policy.set]\nUSER_SET = "1"\n`],
  ]
  for (const [name, body, extraArgs, projToml] of conflicts) {
    const ctx = makeDirs('conflict-' + name)
    writeCfg(ctx.codexHome, body)
    if (projToml != null) {
      mkdirSync(join(ctx.cwd, '.codex'), { recursive: true })
      writeFileSync(join(ctx.cwd, '.codex', 'config.toml'), projToml)
    }
    const before = server.requests.length
    const child = spawn(CODEX_BIN, ['app-server', '--stdio', ...extraArgs], {
      cwd: ctx.cwd,
      env: { HOME: ctx.home, CODEX_HOME: ctx.codexHome, TMPDIR: ctx.tmpdir, PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-fake-local-only' },
      stdio: 'pipe',
    })
    try {
      const res = await runTurn({
        provider: 'codex', cwd: ctx.cwd, text: 'CMD:echo SHOULD_NOT_RUN',
        child, codexThreadConfig: codexThreadConfig({ CHONKYFISH_WORK_THREAD: 't-' + name }), onEvent() {},
      })
      assert.deepEqual(res, { forceExclusive: true }, name)
      assert.equal(server.requests.length, before, name + ' sent a model request')
    } finally {
      await new Promise(resolve => {
        if (child.exitCode != null) return resolve()
        child.once('exit', resolve)
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 1500).unref()
      })
    }
  }

  // Compatible policy: config.toml set + CLI -c set/developer_instructions/mcp_servers + --strict-config.
  const unprintedSentinel = 'DO_NOT_PERSIST_CODEX_ENV_SENTINEL_7319'
  const ctx = makeDirs('main')
  writeCfg(ctx.codexHome, `[shell_environment_policy.set]\nUSER_SET = "from_toml"\nSHARED_KEY = "from_toml"\n`)
  const app = startIsolatedCodex({
    ...ctx,
    extraArgs: [
      '--strict-config',
      '-c', 'shell_environment_policy.set.CLI_SET="from_cli"',
      '-c', 'developer_instructions="KEEP_DEV_INSTR"',
      '-c', 'mcp_servers.demo.command="/bin/echo"',
    ],
  })
  try {
    await app.init()
    const env1 = { CHONKYFISH_WORK_THREAD: 't-1', CHONKYFISH_VISUAL_DIR: '/tmp/v1', CHONKYFISH_BROWSER_SOCKET: '/tmp/b1.sock', CHONKYFISH_PANEL_SOCKET: unprintedSentinel }
    const env2 = { CHONKYFISH_WORK_THREAD: 't-2', CHONKYFISH_VISUAL_DIR: '/tmp/v2', CHONKYFISH_PANEL: '/bin/panel-2' }
    const cfgRes = await app.rpc('config/read', { cwd: ctx.cwd, includeLayers: true })
    assert.equal(canShareCodexPolicy(cfgRes.config, cfgRes.layers), true)
    const [t1, t2, t3] = await Promise.all([
      app.rpc('thread/start', threadParams({ cwd: ctx.cwd, codexThreadConfig: codexThreadConfig(env1) })),
      app.rpc('thread/start', threadParams({ cwd: ctx.cwd, codexThreadConfig: codexThreadConfig(env2) })),
      app.rpc('thread/start', threadParams({ cwd: ctx.cwd, codexThreadConfig: codexThreadConfig({}) })),
    ])
    const [r1, r2, r3] = await Promise.all([
      app.runCmd(t1.thread.id, dumpCmd),
      app.runCmd(t2.thread.id, dumpCmd),
      app.runCmd(t3.thread.id, dumpCmd),
    ])
    assert.equal(r1.out, 'T=t-1|V=/tmp/v1|B=/tmp/b1.sock|P=|N=|U=from_toml|SH=from_toml|C=from_cli')
    assert.equal(r2.out, 'T=t-2|V=/tmp/v2|B=|P=/bin/panel-2|N=|U=from_toml|SH=from_toml|C=from_cli')
    assert.equal(r3.out, 'T=|V=|B=|P=|N=|U=from_toml|SH=from_toml|C=from_cli')
    assert.ok(server.requests.some(req => JSON.stringify(req).includes('KEEP_DEV_INSTR')))
    assert.deepEqual((await app.rpc('mcpServerStatus/list', {})).data.map(item => item.name), ['demo'])

    // Same-process resume counterexample: without unsubscribe, old config sticks; after unsubscribe, new config applies.
    const staleCfg = codexThreadConfig({ CHONKYFISH_WORK_THREAD: 't-1-stale', CHONKYFISH_WAIT_SOCKET: '/tmp/w-new.sock' })
    await app.rpc('thread/resume', threadParams({ sessionId: t1.thread.id, cwd: ctx.cwd, codexThreadConfig: staleCfg }))
    assert.equal((await app.runCmd(t1.thread.id, dumpCmd)).out, r1.out)
    await app.rpc('thread/unsubscribe', { threadId: t1.thread.id })
    await app.rpc('thread/resume', threadParams({ sessionId: t1.thread.id, cwd: ctx.cwd, codexThreadConfig: staleCfg }))
    assert.equal((await app.runCmd(t1.thread.id, dumpCmd)).out,
      'T=t-1-stale|V=|B=|P=|N=/tmp/w-new.sock|U=from_toml|SH=from_toml|C=from_cli')

    // Fork isolates forked thread from parent; fork with {} inherits no parent keys.
    const forked = await app.rpc('thread/fork', {
      ...threadParams({ cwd: ctx.cwd, codexThreadConfig: codexThreadConfig({ CHONKYFISH_WORK_THREAD: 't-fork', CHONKYFISH_VISUAL_DIR: '/tmp/vf' }) }),
      threadId: t1.thread.id, lastTurnId: r1.turnId, excludeTurns: true,
    })
    assert.equal((await app.runCmd(forked.thread.id, dumpCmd)).out,
      'T=t-fork|V=/tmp/vf|B=|P=|N=|U=from_toml|SH=from_toml|C=from_cli')
    assert.equal((await app.runCmd(t1.thread.id, dumpCmd)).out,
      'T=t-1-stale|V=|B=|P=|N=/tmp/w-new.sock|U=from_toml|SH=from_toml|C=from_cli')
    const forkedClean = await app.rpc('thread/fork', {
      ...threadParams({ cwd: ctx.cwd, codexThreadConfig: codexThreadConfig({}) }),
      threadId: forked.thread.id, excludeTurns: true,
    })
    assert.equal((await app.runCmd(forkedClean.thread.id, dumpCmd)).out,
      'T=|V=|B=|P=|N=|U=from_toml|SH=from_toml|C=from_cli')

    // Fresh process resume applies new config; resume with {} sees nothing persisted.
    await app.close()
    const fresh1 = startIsolatedCodex({ ...ctx })
    try {
      await fresh1.init()
      await fresh1.rpc('thread/resume', threadParams({
        sessionId: t1.thread.id, cwd: ctx.cwd, codexThreadConfig: codexThreadConfig({ CHONKYFISH_WORK_THREAD: 't-1-fresh' }),
      }))
      assert.equal((await fresh1.runCmd(t1.thread.id, dumpCmd)).out,
        'T=t-1-fresh|V=|B=|P=|N=|U=from_toml|SH=from_toml|C=')
    } finally { await fresh1.close() }

    const fresh2 = startIsolatedCodex({ ...ctx })
    try {
      await fresh2.init()
      await fresh2.rpc('thread/resume', threadParams({ sessionId: t1.thread.id, cwd: ctx.cwd, codexThreadConfig: codexThreadConfig({}) }))
      assert.equal((await fresh2.runCmd(t1.thread.id, dumpCmd)).out,
        'T=|V=|B=|P=|N=|U=from_toml|SH=from_toml|C=')
    } finally { await fresh2.close() }

    assert.deepEqual(scanTree(ctx.s, unprintedSentinel), [])
  } finally {
    await app.close()
  }

  // Untrusted project .codex/config.toml without env policy or profile stays shareable.
  const projCtx = makeDirs('untrusted-no-policy')
  writeCfg(projCtx.codexHome, '')
  mkdirSync(join(projCtx.cwd, '.codex'), { recursive: true })
  writeFileSync(join(projCtx.cwd, '.codex', 'config.toml'), 'model = "fake-model"\n')
  const projChild = spawn(CODEX_BIN, ['app-server', '--stdio'], {
    cwd: projCtx.cwd,
    env: { HOME: projCtx.home, CODEX_HOME: projCtx.codexHome, TMPDIR: projCtx.tmpdir, PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-fake-local-only' },
    stdio: 'pipe',
  })
  try {
    const res = await runTurn({
      provider: 'codex', cwd: projCtx.cwd, text: 'CMD:printf "%s" "$CHONKYFISH_WORK_THREAD"',
      child: projChild, codexThreadConfig: codexThreadConfig({ CHONKYFISH_WORK_THREAD: 'proj-ok' }), onEvent() {},
    })
    assert.equal(res.status, 'completed')
  } finally {
    await new Promise(resolve => {
      if (projChild.exitCode != null) return resolve()
      projChild.once('exit', resolve)
      projChild.kill('SIGTERM')
      setTimeout(() => projChild.kill('SIGKILL'), 1500).unref()
    })
  }
})
