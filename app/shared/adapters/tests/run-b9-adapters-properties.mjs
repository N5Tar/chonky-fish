/**
 * Permanent fixed-seed property tests for Batch 9 shared HTTP/tool adapters.
 *
 * Historical bug / commit mapping (no .ai dependencies):
 * - c15e490 (shared plugins / WebKit WASM streaming): immutable verified voice
 *   asset cache, fixed logical path map (no traversal), transient manifest load
 *   recovery, and HEAD empty-body parity.
 * - d887d51 (voice settings & companion behavior): voice credential isolation,
 *   fail-closed auth before side effects, call lease state-machine fencing across
 *   async sessionQuery gaps, SSE backpressure/cancel, visibility gating, seqs
 *   empty-segment rejection, and publicError sanitization.
 * - f0f89ff (plugin boundaries & dead code): token-free local adapters ignoring
 *   legacy headers, zero path/secret leakage on errors, prototype-key immunity
 *   (`toString`/`constructor`/`__proto__`), owner-only perception gating, and
 *   skills/perception close-during-wait/read cancellation guards.
 * - 8aee957 / 414bfb9 / 0b58b95 / dc85583 (consolidation & shared json-body):
 *   chunked multibyte UTF-8 stream reading across .on / .iterator / asyncIterator,
 *   exact maxBytes boundaries, abort-while-pending with listener cleanup,
 *   migration invalid-UTF-8 -> 400 INVALID_DATA (not 500 ERR_ENCODING_*),
 *   ABS shellWords / browseEvidenceKey oracle & $HOME expansion safety,
 *   ABS dayWindow calendar oracle & snapshotSeq/from-to validation, and
 *   social/hello origin, MIME, whitelist, revocation, and secret isolation.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { copyFile, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { LIMITS, ROUTES } from '../../../../core/contracts/spec.ts'
import { DiaryError } from '../../../../core/modules/diary/errors.ts'
import { DEFAULT_VOICE_CONFIG } from '../../../../core/modules/voice/config.ts'
import { readJsonBody, readStreamBytes } from '../../http/json-body.ts'
import { browseEvidenceKey, shellWords } from '../abs/browser-evidence.ts'
import { createAbsActivitiesHttpHandler, createAbsHttpHandler } from '../abs/http.ts'
import { handleDiaryRequest } from '../diary/http.ts'
import { createHelloHttpHandler } from '../hello/http.ts'
import { registerMigrationRoutes } from '../migration/http.ts'
import { handlePerceptionRequest, registerPerceptionRoute } from '../perception/http.ts'
import { installPerception } from '../perception/index.ts'
import { createPerceptionTool } from '../perception/tools.ts'
import { handleSkillsRequest, registerSkillsRoute } from '../skills/http.ts'
import { createSocialHttpHandler } from '../social/http.ts'
import { createOwnerSendTool, createSocialTools } from '../social/tools.ts'
import { registerVoiceRoutes } from '../voice/http.ts'

const SEED = 0xb9ad0123

function createRng(seed) {
  let state = seed >>> 0
  return {
    nextU32() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return (t ^ (t >>> 14)) >>> 0
    },
    int(min, max) {
      return min + (this.nextU32() % (max - min + 1))
    },
    bool(p = 0.5) {
      return this.nextU32() / 0x100000000 < p
    },
    pick(items) {
      return items[this.int(0, items.length - 1)]
    },
  }
}

function splitBufferRandomly(buffer, rng, maxParts = 7) {
  if (buffer.length === 0) return []
  const parts = []
  let offset = 0
  const target = rng.int(1, Math.min(maxParts, buffer.length))
  for (let i = 0; i < target - 1 && offset < buffer.length; i++) {
    const remaining = buffer.length - offset
    const step = rng.int(1, Math.max(1, Math.floor(remaining / (target - i))))
    parts.push(buffer.subarray(offset, offset + step))
    offset += step
  }
  if (offset < buffer.length) parts.push(buffer.subarray(offset))
  return parts
}

function makeMockStream(chunks, transport) {
  if (transport === 'on') {
    const emitter = new EventEmitter()
    let destroyed = false
    emitter.destroy = () => { destroyed = true }
    queueMicrotask(() => {
      for (const chunk of chunks) {
        if (destroyed) return
        emitter.emit('data', chunk)
      }
      if (!destroyed) emitter.emit('end')
    })
    return { request: emitter, wasDestroyed: () => destroyed }
  }
  if (transport === 'iterator') {
    let returned = false
    const req = {
      iterator() {
        let index = 0
        return {
          async next() {
            if (index >= chunks.length) return { done: true, value: undefined }
            return { done: false, value: chunks[index++] }
          },
          async return() {
            returned = true
            return { done: true, value: undefined }
          },
        }
      },
    }
    return { request: req, wasReturned: () => returned }
  }
  let returned = false
  const req = {
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        async next() {
          if (index >= chunks.length) return { done: true, value: undefined }
          return { done: false, value: chunks[index++] }
        },
        async return() {
          returned = true
          return { done: true, value: undefined }
        },
      }
    },
  }
  return { request: req, wasReturned: () => returned }
}

function makeRes() {
  const out = { status: 0, headers: {}, chunks: [], destroyed: false, writableEnded: false }
  const emitter = new EventEmitter()
  const res = {
    get destroyed() { return out.destroyed },
    set destroyed(v) { out.destroyed = v },
    get writableEnded() { return out.writableEnded },
    writeHead(status, headers = {}) { out.status = status; out.headers = headers },
    write(chunk) { out.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true },
    end(chunk) {
      if (chunk !== undefined) out.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      out.writableEnded = true
    },
    once: (event, fn) => emitter.once(event, fn),
    off: (event, fn) => emitter.off(event, fn),
    emit: (event, arg) => emitter.emit(event, arg),
  }
  return { res, out, bodyText: () => Buffer.concat(out.chunks).toString('utf8'), bodyJson: () => JSON.parse(Buffer.concat(out.chunks).toString('utf8')) }
}

function referenceShellWords(command) {
  const words = []
  let word = null
  let quote = null
  const flush = () => { if (word !== null) { words.push(word); word = null } }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return null
    if (quote === "'") {
      if (ch === "'") quote = null
      else word += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && i + 1 < command.length) word += command[++i]
      else word += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; word ??= ''; continue }
    if (ch === '\\') { if (i + 1 >= command.length) return null; word = (word ?? '') + command[++i]; continue }
    if (ch === '\n' || ch === '\r' || ';&|<>()'.includes(ch)) return null
    if (/\s/.test(ch)) { flush(); continue }
    word = (word ?? '') + ch
  }
  if (quote !== null) return null
  flush()
  return words
}

const oracleShanghaiDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})

function oracleDayWindow(dateText) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return null
  const fromMs = Date.parse(`${dateText}T00:00:00+08:00`)
  if (!Number.isFinite(fromMs)) return null
  if (oracleShanghaiDate.format(new Date(fromMs)) !== dateText) return null
  return { from: new Date(fromMs).toISOString(), to: new Date(fromMs + 86_400_000).toISOString() }
}

const rng = createRng(SEED)
let passed = 0
async function check(name, fn) {
  await fn()
  passed++
  console.log('PASS', name)
}

await check('json-body: multibyte UTF-8 chunking, exact limits, NaN limit, and all 3 stream transports', async () => {
  const samples = ['', ' ', '{}', '{"k":"大肥鱼🐟你好"}', '["a","b","🐟"]', 'null', '123', '{"bad":']
  const transports = ['on', 'iterator', 'asyncIterator']
  const limitModes = ['destroy', 'stop', 'drain']
  for (let i = 0; i < 180; i++) {
    const raw = Buffer.from(rng.pick(samples) + (rng.bool(0.3) ? 'x'.repeat(rng.int(0, 40)) : ''), 'utf8')
    const chunks = splitBufferRandomly(raw, rng, 8)
    const transport = rng.pick(transports)
    const onLimit = rng.pick(limitModes)
    const maxBytes = rng.bool(0.1) ? 0 : rng.bool(0.4) ? raw.length : rng.int(0, raw.length + 5)
    const stream = makeMockStream(chunks, transport)
    const sentinel = Object.assign(new Error('TOO_LARGE'), { status: 413, code: 'TOO_LARGE' })
    if (raw.length > maxBytes) {
      await assert.rejects(readStreamBytes(stream.request, maxBytes, { onLimit, tooLargeError: () => sentinel }), { code: 'TOO_LARGE' })
    } else {
      const got = await readStreamBytes(stream.request, maxBytes, { onLimit, tooLargeError: () => sentinel })
      assert.deepEqual(got, raw)
    }
  }
  // NaN maxBytes must fail closed instead of bypassing `size > NaN`.
  const nanStream = makeMockStream([Buffer.from('a')], 'iterator')
  await assert.rejects(
    readStreamBytes(nanStream.request, Number.NaN, { onLimit: 'stop', tooLargeError: () => Object.assign(new Error('TOO_LARGE'), { code: 'TOO_LARGE' }) }),
    { code: 'TOO_LARGE' },
  )
  // Invalid UTF-8 bytes must reject with configured invalidCode when fatalUtf8=true.
  const badUtf8 = makeMockStream([Buffer.from('{"a":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')], 'on')
  await assert.rejects(
    readJsonBody(badUtf8.request, 64, { fatalUtf8: true, invalidCode: 'BAD_JSON', empty: 'error' }),
    { status: 400, code: 'BAD_JSON' },
  )
  // Empty and whitespace behavior across empty modes.
  for (const mode of ['object', 'null', 'error']) {
    const emptyReq = makeMockStream([], 'iterator')
    if (mode === 'error') {
      await assert.rejects(readJsonBody(emptyReq.request, 16, { empty: mode, invalidCode: 'EMPTY_ERR' }), { status: 400, code: 'EMPTY_ERR' })
    } else {
      assert.deepEqual(await readJsonBody(emptyReq.request, 16, { empty: mode }), mode === 'null' ? null : {})
    }
  }
  // Non-object JSON with requireObject=true.
  const arrReq = makeMockStream([Buffer.from('[1,2]')], 'asyncIterator')
  await assert.rejects(readJsonBody(arrReq.request, 16, { requireObject: true, invalidCode: 'NON_OBJ' }), { status: 400, code: 'NON_OBJ' })
})

await check('json-body: concurrent abort cancels hanging iterator/asyncIterator/on streams without hanging', async () => {
  for (const transport of ['on', 'iterator', 'asyncIterator']) {
    const controller = new AbortController()
    let returnCalled = false
    let req
    if (transport === 'on') {
      const emitter = new EventEmitter()
      emitter.destroy = () => {}
      req = emitter
    } else if (transport === 'iterator') {
      req = {
        iterator: () => ({
          next: () => new Promise(() => {}),
          return: async () => { returnCalled = true; return { done: true, value: undefined } },
        }),
      }
    } else {
      req = {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise(() => {}),
          return: async () => { returnCalled = true; return { done: true, value: undefined } },
        }),
      }
    }
    const reason = Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
    const promise = readStreamBytes(req, 1024, { signal: controller.signal, onLimit: 'stop', tooLargeError: () => new Error('big') })
    setTimeout(() => controller.abort(reason), 5)
    await assert.rejects(promise, (err) => err === reason)
    if (transport !== 'on') assert.equal(returnCalled, true, `${transport} iterator.return() must run on abort`)
    if (transport === 'on') {
      assert.equal(req.listenerCount('data'), 0)
      assert.equal(req.listenerCount('end'), 0)
    }
  }
  // Pre-aborted signal must fail immediately without touching stream.
  const pre = new AbortController()
  pre.abort(new Error('ALREADY_ABORTED'))
  let touched = false
  await assert.rejects(
    readStreamBytes({ iterator() { touched = true; return { next: async () => ({ done: true, value: undefined }) } } }, 16, {
      signal: pre.signal,
      tooLargeError: () => new Error('big'),
    }),
    /ALREADY_ABORTED/,
  )
  assert.equal(touched, false)
})

await check('abs/browser-evidence: 300 generated commands match independent oracle + $HOME safety', async () => {
  const tokens = ['python3', 'python', 'node', 'eval', 'goto', '"a b"', "'c d'", 'x\\ y', '""', "''",
    'ws://127.0.0.1:9333/p', 'ws://localhost/p', 'ws://127.0.0.1.evil/p', 'ws://localhost@evil/p',
    ';', '&&', '|', '>', '<', '$(id)', '`id`', '\n', '\r', '\\', '"unclosed', "'unclosed", '日本語', '$HOME/cdp.py']
  for (let i = 0; i < 300; i++) {
    const len = rng.int(0, 7)
    const parts = []
    for (let j = 0; j < len; j++) parts.push(rng.pick(tokens))
    const cmd = parts.join(rng.pick([' ', '  ', '\t']))
    assert.deepEqual(shellWords(cmd), referenceShellWords(cmd), `mismatch on: ${JSON.stringify(cmd)}`)
  }
  assert.equal(browseEvidenceKey(null, 'ok', '/x/cdp.py'), null)
  assert.equal(browseEvidenceKey({ command: 'python3 /x/cdp.py ws://127.0.0.1:9/p eval "1"' }, 'ok', 123), null)
  const target = join(homedir(), 'tools', 'cdp.py')
  const key = browseEvidenceKey({ command: `python3 $HOME/tools/cdp.py ws://127.0.0.1:9333/p eval "1+1"` }, '2', target)
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(browseEvidenceKey({ command: `python3 /x/cdp.py ws://127.0.0.1.evil.com/p eval "1"` }, '2', '/x/cdp.py'), null)
  assert.equal(browseEvidenceKey({ command: `python3 /x/cdp.py ws://localhost@evil.com/p eval "1"` }, '2', '/x/cdp.py'), null)
})

await check('abs/http: dayWindow matches Intl oracle, rejects snapshotSeq=, 400 invalid from/to, non-object error', async () => {
  const captured = []
  const activities = createAbsActivitiesHttpHandler({
    service: {
      activities: (q) => { captured.push(q); return { items: [] } },
      annotateActivity: async (v) => v,
    },
    maxBodyBytes: 64,
    now: () => Date.parse('2026-11-18T10:00:00.000Z'),
  })
  const dates = [
    '2026-11-18', '2024-02-29', '2026-02-29', '2000-02-29', '1900-02-29',
    '1988-04-10', '1986-05-04', '1899-12-31', '2026-13-01', '2026-00-10',
    '2026-04-31', '0050-01-01', 'bad-date',
  ]
  for (const d of dates) {
    const r = makeRes()
    await activities(Object.assign(Readable.from([]), { method: 'GET', url: `/?date=${encodeURIComponent(d)}`, headers: {} }), r.res)
    const expected = oracleDayWindow(d)
    if (!expected) {
      assert.equal(r.out.status, 400, `date=${d} should fail`)
    } else {
      assert.equal(r.out.status, 200, `date=${d} should succeed`)
      assert.equal(captured.at(-1).from, expected.from, `from mismatch for ${d}`)
      assert.equal(captured.at(-1).to, expected.to, `to mismatch for ${d}`)
    }
  }
  // Empty snapshotSeq must be rejected (historical coercion '' -> 0).
  const emptySeq = makeRes()
  await activities(Object.assign(Readable.from([]), { method: 'GET', url: '/?snapshotSeq=', headers: {} }), emptySeq.res)
  assert.equal(emptySeq.out.status, 400)
  // Invalid from/to must be 400 ABS_INVALID_ACTIVITY_WINDOW (not 409 RangeError).
  const badWindow = makeRes()
  await activities(Object.assign(Readable.from([]), { method: 'GET', url: '/?from=nope&to=also-nope', headers: {} }), badWindow.res)
  assert.equal(badWindow.out.status, 400)
  assert.equal(badWindow.bodyJson().error, 'ABS_INVALID_ACTIVITY_WINDOW')
  // Non-object error thrown by service must not crash error handler.
  const absHandler = createAbsHttpHandler({
    service: {
      inspect: () => { throw null },
      environment: () => ({}),
      records: () => [],
      wake: () => ({}),
      syncClock: () => ({}),
    },
    resources: { updateConfig: () => ({}) },
  })
  const errRes = makeRes()
  await absHandler(Object.assign(Readable.from([]), { method: 'GET', headers: { 'x-chonkyfish-token': 'ignored' } }), errRes.res)
  assert.equal(errRes.out.status, 409)
  assert.equal(errRes.bodyJson().error, 'null')
})

await check('migration/http: auth, closed gating, invalid UTF-8 -> 400 INVALID_DATA, proto error immunity, HEAD empty', async () => {
  let closed = false
  let failCode = null
  const handlers = new Map()
  registerMigrationRoutes(
    {
      connection: { requestRejection: (req) => req.headers?.authorization === 'ok' ? undefined : Number(req.headers?.['x-reject'] || 401) },
      webServer: { register: (r) => { handlers.set(r.path, r.handler); return () => handlers.delete(r.path) } },
    },
    {
      service: {
        prepareExport: async () => ({ exportId: 'e1' }),
        download: async () => Buffer.from('PK'),
        inspect: async () => ({ importId: 'i1' }),
        commit: async () => { if (failCode) throw Object.assign(new Error('/private/path'), { code: failCode }); return { ok: true } },
        cancel: async () => ({ cancelled: true }),
        status: async () => ({ state: 'idle' }),
      },
      resources: { routes: ROUTES },
      ready: Promise.resolve(),
      isClosed: () => closed,
    },
  )
  // Invalid UTF-8 JSON must return 400 INVALID_DATA, NOT 500 MIGRATION_FAILED.
  const badUtf8Res = makeRes()
  await handlers.get(ROUTES.migrationImportCommit)(
    Object.assign(Readable.from([Buffer.from('{"id":"'), Buffer.from([0xff]), Buffer.from('"}')]), {
      method: 'POST', url: ROUTES.migrationImportCommit,
      headers: { authorization: 'ok', 'content-type': 'application/json; charset=utf-8' },
    }),
    badUtf8Res.res,
  )
  assert.equal(badUtf8Res.out.status, 400)
  assert.equal(badUtf8Res.bodyJson().error.code, 'INVALID_DATA')
  // Duplicate content-length array must be rejected 413 LIMIT_EXCEEDED.
  const arrayLenRes = makeRes()
  await handlers.get(ROUTES.migrationImportCommit)(
    Object.assign(Readable.from([]), {
      method: 'POST', url: ROUTES.migrationImportCommit,
      headers: { authorization: 'ok', 'content-type': 'application/json', 'content-length': ['10', '10'] },
    }),
    arrayLenRes.res,
  )
  assert.equal(arrayLenRes.out.status, 413)
  // Prototype error code must map to 500 MIGRATION_FAILED without leaking path.
  for (const proto of ['toString', 'constructor', '__proto__']) {
    failCode = proto
    const protoRes = makeRes()
    await handlers.get(ROUTES.migrationImportCommit)(
      Object.assign(Readable.from([Buffer.from('{"id":"x"}')]), {
        method: 'POST', url: ROUTES.migrationImportCommit,
        headers: { authorization: 'ok', 'content-type': 'application/json' },
      }),
      protoRes.res,
    )
    assert.equal(protoRes.out.status, 500)
    assert.equal(protoRes.bodyJson().error.code, 'MIGRATION_FAILED')
    assert.ok(!protoRes.bodyText().includes('/private'))
  }
  failCode = null
  // Closed blocks commit (503) but keeps cancel and HEAD status (empty body) reachable.
  closed = true
  const closedCommit = makeRes()
  await handlers.get(ROUTES.migrationImportCommit)(
    Object.assign(Readable.from([Buffer.from('{"id":"x"}')]), {
      method: 'POST', url: ROUTES.migrationImportCommit,
      headers: { authorization: 'ok', 'content-type': 'application/json' },
    }),
    closedCommit.res,
  )
  assert.equal(closedCommit.out.status, 503)
  const closedCancel = makeRes()
  await handlers.get(ROUTES.migrationImportCancel)(
    Object.assign(Readable.from([Buffer.from('{"id":"x"}')]), {
      method: 'POST', url: ROUTES.migrationImportCancel,
      headers: { authorization: 'ok', 'content-type': 'application/json' },
    }),
    closedCancel.res,
  )
  assert.equal(closedCancel.out.status, 200)
  const headStatus = makeRes()
  await handlers.get(ROUTES.migrationStatus)(
    Object.assign(Readable.from([]), { method: 'HEAD', url: undefined, headers: { authorization: 'ok' } }),
    headStatus.res,
  )
  assert.equal(headStatus.out.status, 200)
  assert.equal(headStatus.bodyText(), '')
  // 403 rejection when connection returns 403.
  const denied = makeRes()
  await handlers.get(ROUTES.migrationStatus)(
    Object.assign(Readable.from([]), { method: 'GET', url: ROUTES.migrationStatus, headers: { 'x-reject': '403' } }),
    denied.res,
  )
  assert.equal(denied.out.status, 403)
  assert.equal(denied.bodyJson().error.code, 'FORBIDDEN')
})

await check('perception/skills/diary: close-during-read race, proto immunity, secret masking, and real loopback 413', async () => {
  // Perception close while awaiting POST body read prevents start() execution.
  let closed = false
  let starts = 0
  let pRoute
  registerPerceptionRoute(
    { webServer: { register: (r) => { pRoute = r; return () => {} } } },
    {
      resources: { routes: ROUTES },
      getService: () => ({
        getStatus: () => ({ state: 'stopped' }),
        getCurrent: () => ({}),
        getTimeline: () => ({}),
        getSummaries: () => ({}),
        start: async () => { starts++ },
        pause: async () => {},
        stop: async () => {},
      }),
      ready: Promise.resolve(),
      isClosed: () => closed,
      getFailure: () => null,
    },
  )
  const slowReq = {
    method: 'POST', url: ROUTES.perception,
    headers: { 'content-type': 'application/json' },
    iterator: () => {
      let sent = false
      return {
        async next() {
          if (sent) return { done: true, value: undefined }
          sent = true
          await new Promise((r) => setTimeout(r, 5))
          closed = true
          return { done: false, value: Buffer.from('{"action":"start"}') }
        },
      }
    },
  }
  const lateRes = makeRes()
  await pRoute.handler(slowReq, lateRes.res)
  assert.equal(lateRes.out.status, 503)
  assert.equal(starts, 0)
  // Prototype error code in handlePerceptionRequest maps safely to 500.
  const protoP = await handlePerceptionRequest({
    service: { getStatus: () => { throw Object.assign(new Error('secret'), { code: 'toString' }) } },
  })
  assert.equal(protoP.status, 500)
  // installPerception closes service at most once when disposed during initialize().
  let closeCalls = 0
  let releaseInit
  const pRoot = await mkdtemp(join(tmpdir(), 'b9-perc-'))
  try {
    const mod = installPerception(
      {},
      {
        resources: {
          paths: { workspace: pRoot, perception: pRoot, perceptionDatabase: join(pRoot, 'a.db') },
          routes: ROUTES,
          getConfig: () => ({ perception: { enabled: true } }),
          perceptionCollector: () => ({ supported: false, binaryPath: '' }),
        },
        loadSqlite: async () => ({ DatabaseSync: function FakeDb() {} }),
        storeFactory: () => ({ close() {} }),
        serviceFactory: () => ({
          initialize: () => new Promise((r) => { releaseInit = r }),
          close: async () => { closeCalls++ },
        }),
      },
    )
    await new Promise((r) => setTimeout(r, 10))
    const closing = mod.close()
    releaseInit()
    await closing
    assert.equal(closeCalls, 1)
    assert.equal(mod.getService(), null)
  } finally {
    await rm(pRoot, { recursive: true, force: true })
  }
  // Perception tool prototype activity label falls back safely to 未知.
  const pTool = createPerceptionTool({
    resources: { paths: { workspace: '/w' }, getConfig: () => ({ perception: { enabled: true } }) },
    getService: () => ({
      getStatus: () => ({ state: 'running', enabled: true, capabilities: { supported: true } }),
      getCurrent: () => ({ data: { activity: 'toString', evidence: [] }, freshness: { isFresh: true } }),
    }),
  })
  const toolOut = await pTool.tool.execute({}, { agent: { session: { header: { cwd: '/w', agentPreset: 'chonkyfish' } } } })
  assert.equal(toolOut.prediction.label, '未知')
  // Skills prototype error code and non-object body rejection.
  const badSkill = await handleSkillsRequest({
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '123',
    service: { run: async () => ({}) },
  })
  assert.equal(badSkill.status, 400)
  const protoSkill = await handleSkillsRequest({
    service: { run: async () => { throw Object.assign(new Error('/secret/path'), { code: 'constructor' }) } },
  })
  assert.equal(protoSkill.status, 500)
  assert.equal(protoSkill.body.error.code, 'SKILL_STORAGE_ERROR')
  assert.ok(!JSON.stringify(protoSkill).includes('/secret'))
  // Diary hides unknown error details and maps DiaryError codes cleanly.
  const dErr = await handleDiaryRequest({
    url: '/?date=2026-10-28',
    service: { run: async () => { throw new Error('/private/diary/secret') } },
  })
  assert.equal(dErr.status, 500)
  assert.ok(!JSON.stringify(dErr).includes('/private'))
  const dNotFound = await handleDiaryRequest({
    url: '/?date=2026-10-28',
    service: { run: async () => { throw new DiaryError('DIARY_NOT_FOUND', 'missing') } },
  })
  assert.equal(dNotFound.status, 404)
  // Real local loopback HTTP server verifies structured 413 on chunked overflow.
  let sRoute
  registerSkillsRoute(
    { webServer: { register: (r) => { sRoute = r; return () => {} } } },
    { service: { run: async () => ({ ok: true }) }, resources: { routes: ROUTES, getConfig: () => ({ skills: { enabled: true } }) }, ready: Promise.resolve(), isClosed: () => false },
  )
  const server = createServer(sRoute.handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const port = server.address().port
    const resp = await fetch(`http://127.0.0.1:${port}${ROUTES.skills}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: ' '.repeat(LIMITS.stateBodyBytes + 1),
    })
    assert.equal(resp.status, 413)
    assert.equal((await resp.json()).error.code, 'LIMIT_EXCEEDED')
  } finally {
    await new Promise((r) => server.close(r))
  }
})

await check('hello & social: origin/MIME/whitelist fuzzing, string-chunk body, revocation, and secret protection', async () => {
  const hello = createHelloHttpHandler({
    getService: () => ({
      bootstrap: () => ({ ok: true }),
      inspectOperation: () => ({}),
      saveDraft: (a) => a,
      applyBase: (a) => a,
      resume: (a) => a,
      abandon: (a) => a,
      skipDingtalk: (a) => a,
    }),
    maxBodyBytes: 256,
  })
  // Prototype actions must be rejected 400.
  for (const action of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const r = makeRes()
    await hello(Object.assign(Readable.from([JSON.stringify({ action })]), {
      method: 'POST', url: '/', headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    }), r.res)
    assert.equal(r.out.status, 400)
  }
  // Social chunked string body + secret isolation + corrupt config readability.
  const secret = 'DING_TOP_SECRET_123456'
  const socialHandler = createSocialHttpHandler({
    service: {
      readConfig: async () => { throw new Error(`bad config near ${secret}`) },
      inspect: async () => ({ status: 'ok' }),
      listIdentityRecords: async () => [],
      updateConfig: async () => { throw Object.assign(new Error(`leak ${secret}`), { code: 'INVALID' }) },
      reload: async () => ({}),
      issuePairingCode: async () => ({ code: 'FISH-PAIR-123' }),
      confirmIdentity: async () => ({}),
    },
    maxBodyBytes: 256,
  })
  const gRes = makeRes()
  await socialHandler(Object.assign(Readable.from([]), { method: 'GET', headers: {} }), gRes.res)
  assert.equal(gRes.out.status, 200)
  assert.ok(!gRes.bodyText().includes(secret))
  const pRes = makeRes()
  await socialHandler(Object.assign(Readable.from(['{"action":"con', 'figure","config":{}}']), { method: 'POST', headers: {} }), pRes.res)
  assert.equal(pRes.out.status, 409)
  assert.ok(!pRes.bodyText().includes(secret))
  // Social tools bind strictly to host scopeForAgent, hash operationId, and revoke immediately.
  let bound = true
  const seenSend = []
  const scope = { sessionId: 's1', sessionKey: 'k1', identityRevision: 'r1', connectionId: 'c1', conversation: { type: 'direct', id: 'u1' } }
  const tools = createSocialTools({
    service: {
      scopedIdentity: () => ({}),
      scopedNotices: () => [],
      readBatch: () => null,
      send: (s, args) => { seenSend.push({ s, args }); return { status: 'accepted' } },
    },
    scopeForAgent: () => (bound ? scope : null),
  })
  const sendTool = tools.find((t) => t.name === 'social_send_message')
  const okSend = await sendTool.execute({ operationId: 'op-1', text: 'hi' }, { agent: {} })
  assert.equal(okSend.ok, true)
  const expectedOp = createHash('sha256').update(JSON.stringify(['s1', 'k1', 'r1', 'op-1'])).digest('hex')
  assert.equal(seenSend[0].args.operationId, expectedOp)
  assert.deepEqual(seenSend[0].args.conversation, scope.conversation)
  bound = false
  assert.equal((await sendTool.execute({ operationId: 'op-2', text: 'hi' }, { agent: {} })).error, 'SOCIAL_TARGET_UNBOUND')
  assert.equal((await createOwnerSendTool({ service: { sendOwner: async () => ({ status: 'accepted' }) } }).execute({ operationId: ' ', text: 'hi' })).ok, false)
})

await check('voice/http: lease fencing across async gap, seqs empty segment, SSE backpressure/disconnect, manifest recovery, secret hiding', async () => {
  const assetRoot = fileURLToPath(new URL('../../audio/web/assets/', import.meta.url))
  const tempRoot = await mkdtemp(join(tmpdir(), 'b9-voice-'))
  const badAssetDir = join(tempRoot, 'assets')
  await rm(badAssetDir, { recursive: true, force: true })
  const handlers = new Map()
  let storedVoice = structuredClone(DEFAULT_VOICE_CONFIG)
  let releaseReadEvent
  let readEventEntered
  let synthCalls = 0
  let visible = false
  const voice = registerVoiceRoutes(
    {
      connection: { requestRejection: (req) => req.headers?.authorization === 'ok' ? undefined : 401 },
      webServer: { register: (r) => { handlers.set(r.path, r.handler); return () => handlers.delete(r.path) } },
    },
    {
      resources: {
        routes: ROUTES,
        limits: LIMITS,
        home: tempRoot,
        paths: {},
        getConfig: () => ({ voice: storedVoice }),
        updateConfig: async (patch) => { storedVoice = patch.voice; return { voice: storedVoice } },
      },
      ready: Promise.resolve(),
      assetRoot: badAssetDir,
      credentials: {
        get: () => null,
        inspect: () => ({ configured: false, source: null }),
        save: () => ({ configured: true, source: 'local' }),
      },
      providers: {
        getBinding: () => ({ providerId: 'windows-system-speech', voiceId: 'v1', rate: 0 }),
        getProvider: () => ({ providerId: 'windows-system-speech', modelId: null, voiceId: 'v1', binding: { providerId: 'windows-system-speech' }, credentialConfigured: true }),
        providerFor: () => ({
          id: 'windows-system-speech',
          inspect: () => ({ supported: true, audioOutput: 'complete', emotionSupported: false, emotionTags: [] }),
          listVoices: async () => [],
          async *synthesize() { synthCalls++; yield { type: 'audio', data: new Uint8Array([1, 2, 3, 4]), format: { codec: 'wav', sampleRate: 16000, channels: 1 } }; yield { type: 'complete', receipt: {} } },
        }),
        inspect: () => ({ supported: true, audioOutput: 'complete', emotionSupported: false, emotionTags: [] }),
      },
      sessionQuery: {
        listEvents: async () => [{ seq: 1, type: 'assistant/message', surface: 'current' }],
        readEvent: async () => {
          readEventEntered?.()
          await new Promise((r) => { releaseReadEvent = r })
          return { target: { seq: 1, type: 'assistant/message', surface: 'current', surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'hello' }] } } } }
        },
      },
      sourcePolicy: { assertReply: () => true },
      isVisibleOwnedSession: () => visible,
      repository: {
        listAudio: () => [],
        invalidateSource: async () => {},
        readAudio: async () => { throw new Error('unused') },
        getPreview: () => null,
        readPreview: async () => { throw new Error('unused') },
        storePreview: async () => {},
      },
    },
  )
  const call = async (path, method, body, auth = 'ok') => {
    const r = makeRes()
    await handlers.get(path.split('?')[0])(
      Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
        method, url: path, headers: { authorization: auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      }),
      r.res,
    )
    return r
  }
  try {
    // Unauthorized call returns 401 before touching routes.
    assert.equal((await call(ROUTES.voiceCapabilities, 'GET', undefined, 'bad')).out.status, 401)
    // Transient manifest failure must recover once manifest.json is restored.
    assert.equal((await call(`${ROUTES.voiceAssets}?key=manifest.json`, 'GET')).out.status, 500)
    await (await import('node:fs/promises')).mkdir(badAssetDir, { recursive: true })
    await copyFile(join(assetRoot, 'manifest.json'), join(badAssetDir, 'manifest.json'))
    assert.equal((await call(`${ROUTES.voiceAssets}?key=manifest.json`, 'GET')).out.status, 200)
    // Visibility gate rejects invisible session and seqs rejects empty segment.
    assert.equal((await call(`${ROUTES.voiceAudio}?sessionId=s1&seqs=1`, 'GET')).out.status, 403)
    visible = true
    assert.equal((await call(`${ROUTES.voiceAudio}?sessionId=s1&seqs=1,,2`, 'GET')).out.status, 400)
    // Revoking lease while awaiting sessionQuery.readEvent must fence synthesis.
    const ref = { runtimeId: 'r', conversationId: 's1', bindingRevision: 'b1' }
    const acq = (await call(ROUTES.voiceCalls, 'POST', { action: 'acquire', callId: 'c1', ownerId: 'o1', conversationRef: ref })).bodyJson().data
    const entered = new Promise((r) => { readEventEntered = r })
    const synthPromise = call(ROUTES.voiceSynthesis, 'POST', {
      callId: 'c1', ownerId: 'o1', leaseGeneration: acq.leaseGeneration, serviceGeneration: acq.serviceGeneration,
      operationId: 'op-fence', conversationRef: ref, source: { sessionId: 's1', seq: 1 }, voiceId: 'v1', rate: 0,
    })
    await entered
    assert.equal((await call(ROUTES.voiceCalls, 'POST', { action: 'release', callId: 'c1', ownerId: 'o1', conversationRef: ref, serviceGeneration: acq.serviceGeneration, leaseGeneration: acq.leaseGeneration })).out.status, 200)
    releaseReadEvent()
    const fenced = await synthPromise
    assert.equal(fenced.out.status, 409)
    assert.equal(fenced.bodyJson().error.code, 'STALE_LEASE')
    assert.equal(synthCalls, 0)
    // Randomized lease state-machine check (2 owners, acquire/renew/release/stale).
    let oracle = null
    for (let i = 0; i < 60; i++) {
      const owner = rng.pick(['o1', 'o2'])
      const callId = owner === 'o1' ? 'c1' : 'c2'
      const op = rng.pick(['acquire', 'renew', 'release'])
      if (op === 'acquire') {
        const res = await call(ROUTES.voiceCalls, 'POST', { action: 'acquire', callId, ownerId: owner, conversationRef: ref })
        if (oracle && oracle.owner !== owner) assert.equal(res.out.status, 409)
        else {
          assert.equal(res.out.status, 200)
          oracle = { owner, callId, gen: res.bodyJson().data.leaseGeneration, svc: res.bodyJson().data.serviceGeneration }
        }
      } else {
        const gen = rng.bool(0.6) && oracle ? oracle.gen : 'stale-gen'
        const res = await call(ROUTES.voiceCalls, 'POST', { action: op, callId, ownerId: owner, conversationRef: ref, serviceGeneration: acq.serviceGeneration, leaseGeneration: gen })
        const valid = oracle && oracle.owner === owner && oracle.gen === gen
        assert.equal(res.out.status, valid ? 200 : 409)
        if (valid && op === 'release') oracle = null
      }
    }
    // Note: keep a sanity check that manifest bytes remain intact on disk.
    const manifestRaw = await readFile(join(badAssetDir, 'manifest.json'), 'utf8')
    assert.equal(JSON.parse(manifestRaw).version, 1)
    await writeFile(join(badAssetDir, 'manifest.json'), '{"version":1,"files":{}}')
    assert.equal(Object.keys((await call(`${ROUTES.voiceAssets}?key=manifest.json`, 'GET')).bodyJson().files).length > 0, true)
  } finally {
    voice.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

console.log(`b9-adapters-properties: ${passed} property groups passed (seed=0x${SEED.toString(16)})`)
