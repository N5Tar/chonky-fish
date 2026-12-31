import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { parseDoctorOutput, resolveCuaBinary, runCuaDoctor, runCuaPermissionsGrant } from '../../cua/driver.ts'
import { createCuaSession } from '../../cua/session.ts'
import { readCuaConfig, writeCuaConfig } from '../../cua/store.ts'
import {
  applyToolsDisabledPrompt,
  contextOverflow,
  createToolLoopGuard,
  isToolsUnsupportedError,
  runToolLoop,
  streamCompletion,
  toolsDisabledNotice,
} from '../agent-loop.ts'
import {
  canonicalizeValue,
  checkToolStep,
  createToolLoopGuardState,
  evaluateToolStep,
  isToolResultError,
  toolCallSignature,
  toolResultFingerprint,
} from '../algorithms/tool-loop-guard.ts'
import {
  fetchWithRetry,
  formatFetchError,
  formatHttpError,
  isRetryableNetworkError,
  readSseRecords,
} from '../openai-stream.ts'
import {
  getActiveProvider,
  listProviders,
  maskApiKey,
  publicProvider,
  readModelsState,
  saveModelsState,
  saveProviders,
} from '../store.ts'

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x)
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

function makeTempDir(t, prefix = 'cf-b10-models-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

function oracleCanonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : oracleCanonicalize(item))).join(',')}]`
  const entries = Object.keys(value)
    .sort()
    .filter(k => value[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${oracleCanonicalize(value[k])}`)
  return `{${entries.join(',')}}`
}

function oracleSha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function oracleClassifyGrant(line) {
  const lower = line.toLowerCase()
  const pos = /(granted|enabled|authorized|allowed|ok|pass|ready|yes|✓|✔|✅)/i.test(lower)
  const neg = /(not\s+granted|denied|missing|disabled|not\s+authorized|failed|false|no\b|✗|✘|❌)/i.test(lower)
  if (pos && !neg) return 'granted'
  if (/(not\s+granted|denied|missing|disabled|not\s+authorized|failed|false|required|✗|✘|❌)/i.test(lower)) return 'denied'
  return 'unknown'
}

function sseResponse(parts) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part)
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

test('tool-loop-guard: canonicalizeValue / signatures / isToolResultError / 状态机随机序列与独立 oracle 等价', () => {
  const rng = makeRng(0xb100001)
  const pick = xs => xs[Math.floor(rng() * xs.length)]
  const randomJson = depth => {
    if (depth <= 0) return pick([null, undefined, true, false, 0, -0, 1, -42, 3.14, '', 'a', '中文😀', '"q"', NaN, Infinity])
    const kind = Math.floor(rng() * 5)
    if (kind < 2) {
      const len = Math.floor(rng() * 5)
      return Array.from({ length: len }, () => randomJson(depth - 1))
    }
    if (kind < 4) {
      const keys = ['b', 'a', '__proto__', 'constructor', 'z', '中文', 'k' + Math.floor(rng() * 3)]
      const obj = {}
      const n = Math.floor(rng() * 5)
      for (let i = 0; i < n; i += 1) {
        const key = pick(keys)
        const val = randomJson(depth - 1)
        Object.defineProperty(obj, key, { value: val, enumerable: true, configurable: true, writable: true })
      }
      return obj
    }
    return randomJson(0)
  }

  for (let i = 0; i < 300; i += 1) {
    const val = randomJson(3)
    assert.equal(canonicalizeValue(val), oracleCanonicalize(val), `canonicalize trial ${i}`)
  }
  // Non-JSON JS values match original template/join semantics
  const fnVal = () => 1
  assert.equal(canonicalizeValue([fnVal, 1]), oracleCanonicalize([fnVal, 1]))
  assert.equal(canonicalizeValue({ a: fnVal, b: undefined }), oracleCanonicalize({ a: fnVal, b: undefined }))
  // Circular references fall back safely without throwing
  const circular = { label: 'loop' }
  circular.self = circular
  const circSig = toolCallSignature('tool_a', circular)
  assert.equal(circSig, oracleSha256(`tool_a\0raw:${String(circular)}`))

  // Empty / whitespace / {} / null / undefined equivalence + 64-char tool name truncation
  const emptySig = toolCallSignature('echo', '{}')
  for (const raw of [undefined, null, '', '   ', '  {}  ', {}]) {
    assert.equal(toolCallSignature('echo', raw), emptySig)
  }
  assert.equal(toolCallSignature('a'.repeat(64) + 'X', '{}'), toolCallSignature('a'.repeat(64) + 'Y', '{}'))
  assert.equal(toolCallSignature('{"a":1}', '{"b":2}'), toolCallSignature(' {"a":1} ', { b: 2 }))
  assert.notEqual(toolCallSignature('echo', { a: 1, b: undefined }), toolCallSignature('echo', [1, undefined]))

  // isToolResultError edge cases (ASCII + Unicode whitespace, strict ok===false, explicitError===true)
  const errorCases = [
    ['{"ok":false}', false, true],
    [' \u3000\ufeff {"ok": false} \n\t ', false, true],
    ['{"ok":false,"msg":"x"}', false, true],
    ['{"ok":0}', false, false],
    ['{"ok":"false"}', false, false],
    ['[{"ok":false}]', false, false],
    ['{"\\u006fk":false}', false, true],
    ['{bad json}', false, false],
    ['plain text', false, false],
    ['plain text', 1, false],
    ['plain text', true, true],
    [null, false, false],
    ['   ' + 'x'.repeat(5000) + '   ', false, false],
  ]
  for (const [text, explicit, expected] of errorCases) {
    assert.equal(isToolResultError(text, explicit), expected, `${JSON.stringify(text)} / ${explicit}`)
  }

  // Random operation sequence verifying immutability, no secret retention, and exact streak transitions
  const secret = 'sk-secret-must-not-appear-in-guard-state'
  const limits = { maxIdenticalNoProgress: 3, maxConsecutiveFailures: 3, maxBlockedRetries: 2 }
  const toolNames = ['echo', 'read', 'write', '  echo  ']
  const argPool = [
    JSON.stringify({ a: 1, b: secret }),
    JSON.stringify({ b: secret, a: 1 }),
    JSON.stringify({ a: 2 }),
    'not-json-' + secret,
  ]
  const resPool = ['ok-1', 'ok-2', '{"ok":false,"err":"1"}', '{"ok":false,"err":"2"}']
  let state = createToolLoopGuardState()
  const model = { lastCall: '', lastRes: '', noProg: 0, lastFail: '', fail: 0, blocked: new Set(), bStreak: 0 }

  for (let step = 0; step < 500; step += 1) {
    const name = pick(toolNames)
    const rawArgs = pick(argPool)
    const sig = oracleSha256(`${name.trim().slice(0, 64)}\0${rawArgs.startsWith('not-json') ? `raw:${rawArgs}` : `json:${oracleCanonicalize(JSON.parse(rawArgs))}`}`)
    const prevBlockedSnapshot = new Set(state.blockedSigs)
    const pre = checkToolStep(state, { name, rawArgs }, limits)
    assert.deepEqual(state.blockedSigs, prevBlockedSnapshot)
    assert.equal(pre.blocked, model.blocked.has(sig))
    if (pre.blocked) {
      model.bStreak += 1
      assert.equal(pre.exhausted, model.bStreak >= limits.maxBlockedRetries)
      state = pre.state
      continue
    }
    const resultText = pick(resPool)
    const isError = rng() < 0.25
    const failed = isError || resultText.includes('"ok":false')
    const rSig = oracleSha256(`${failed ? '1' : '0'}\0${resultText}`)
    assert.equal(toolResultFingerprint(resultText, failed), rSig)
    const res = evaluateToolStep(state, { name, rawArgs, resultText, isError }, limits)
    assert.deepEqual(state.blockedSigs, prevBlockedSnapshot)

    model.noProg = sig === model.lastCall && rSig === model.lastRes ? model.noProg + 1 : 1
    model.fail = failed ? (sig === model.lastFail ? model.fail + 1 : 1) : 0
    const hitFail = model.fail >= limits.maxConsecutiveFailures
    const hitNoProg = !hitFail && model.noProg >= limits.maxIdenticalNoProgress
    assert.equal(res.newlyBlocked, hitFail || hitNoProg)
    if (hitFail || hitNoProg) {
      assert.equal(res.reason, hitFail ? 'repeated_failure' : 'no_progress')
      model.blocked.add(sig)
      model.lastCall = ''; model.lastRes = ''; model.noProg = 0; model.lastFail = ''; model.fail = 0; model.bStreak = 0
    } else {
      model.lastCall = sig; model.lastRes = rSig; model.lastFail = failed ? sig : ''; model.bStreak = 0
    }
    state = res.state
    assert.equal(state.blockedStreak, model.bStreak)
    assert.equal(JSON.stringify([...state.blockedSigs, state.lastCallSig, state.lastResultSig, state.lastFailureSig]).includes(secret), false)
    if (model.blocked.size >= 4) {
      // Periodically reset to explore more transitions
      state = createToolLoopGuardState()
      model.lastCall = ''; model.lastRes = ''; model.noProg = 0; model.lastFail = ''; model.fail = 0; model.blocked.clear(); model.bStreak = 0
    }
  }
})

test('openai-stream: readSseRecords 多字节 UTF-8 分片/CRLF/坏行/提前中断释放锁与错误格式化', async () => {
  const rng = makeRng(0xb100002)
  const encoder = new TextEncoder()
  for (let trial = 0; trial < 80; trial += 1) {
    const eol = rng() < 0.5 ? '\r\n' : '\n'
    const expected = []
    const lines = []
    const count = 1 + Math.floor(rng() * 35)
    for (let i = 0; i < count; i += 1) {
      const kind = Math.floor(rng() * 7)
      if (kind < 3) {
        const rec = { choices: [{ index: 0, delta: { content: `鱼${i}😀-${Math.floor(rng() * 999)}` } }] }
        expected.push(rec)
        lines.push(`data:${rng() < 0.5 ? ' ' : ''}${JSON.stringify(rec)}`)
      } else if (kind === 3) {
        lines.push(': keepalive comment')
      } else if (kind === 4) {
        lines.push('event: ping', 'data: {bad json')
      } else if (kind === 5) {
        lines.push('data: [DONE]', 'data: null', 'data: false', 'data: 0', 'data: ""')
      } else {
        lines.push('')
      }
    }
    const raw = lines.join(eol) + (rng() < 0.5 ? eol : '')
    const bytes = encoder.encode(raw)
    const chunks = []
    let pos = 0
    while (pos < bytes.length) {
      const size = 1 + Math.floor(rng() * 17)
      chunks.push(bytes.slice(pos, Math.min(bytes.length, pos + size)))
      pos += size
    }
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const got = []
    for await (const rec of readSseRecords(stream)) got.push(rec)
    assert.deepEqual(got, expected, `SSE trial ${trial}`)
  }

  // Reader lock released on early break and on read error
  let released = 0
  const fakeBody = {
    getReader() {
      let i = 0
      return {
        async read() {
          if (i++ === 0) return { done: false, value: encoder.encode('data: {"n":1}\ndata: {"n":2}\n') }
          return { done: true }
        },
        releaseLock() { released += 1 },
      }
    },
  }
  for await (const rec of readSseRecords(fakeBody)) {
    assert.deepEqual(rec, { n: 1 })
    break
  }
  assert.equal(released, 1)

  const errBody = {
    getReader() {
      return {
        async read() { throw new Error('boom') },
        releaseLock() { released += 1 },
      }
    },
  }
  await assert.rejects(async () => { for await (const _ of readSseRecords(errBody)) { /* noop */ } }, /boom/)
  assert.equal(released, 2)

  // formatHttpError / formatFetchError / isRetryableNetworkError
  assert.match(formatHttpError(401, JSON.stringify({ error: { message: 'bad key' } })), /鉴权失败 \(401\).*bad key/)
  assert.match(formatHttpError(404, JSON.stringify({ message: 'missing model' })), /404.*missing model/)
  assert.equal(formatHttpError(500, '  {"error":{"message":"   "}}  '), '模型接口 500：{"error":{"message":"   "}}')
  assert.equal(formatHttpError(502, 'x'.repeat(300)).length, '模型接口 502：'.length + 220)
  assert.equal(formatHttpError(503, ''), '模型接口 503')
  assert.equal(formatFetchError(null), 'fetch failed')
  assert.equal(formatFetchError('raw'), 'raw')
  assert.equal(formatFetchError(Object.assign(new Error('net'), { cause: { code: 'ECONNRESET', message: 'reset' } })), 'net (ECONNRESET: reset)')
  assert.equal(isRetryableNetworkError({ name: 'AbortError', code: 'ECONNRESET' }), false)
  assert.equal(isRetryableNetworkError({ cause: { code: 'UND_ERR_SOCKET' } }), true)
  assert.equal(isRetryableNetworkError({ message: 'socket hang up' }), true)
  assert.equal(isRetryableNetworkError({ message: 'HTTP 400 bad request' }), false)

  // fetchWithRetry preserves Headers / tuple arrays / plain objects with connection: close on retry
  for (const headerForm of [
    { authorization: 'Bearer k1', 'x-test': '1' },
    { authorization: 'Bearer k1', 'x-test': '1', Connection: 'keep-alive' },
    new Headers({ authorization: 'Bearer k1', 'x-test': '1' }),
    [['authorization', 'Bearer k1'], ['Connection', 'keep-alive'], ['x-test', '1']],
  ]) {
    let seen = 0
    const original = [...new Headers(headerForm)]
    const seenAuth = []
    const seenConn = []
    const res = await fetchWithRetry('https://example.test/v1/chat/completions', { headers: headerForm }, {
      retries: 1,
      retryDelayMs: 1,
      fetchImpl: async (_url, init) => {
        seen += 1
        const h = new Headers(init.headers)
        assert.equal(h.get('x-test'), '1')
        if (seen > 1) assert.equal(init.headers.connection, 'close')
        seenAuth.push(h.get('authorization'))
        seenConn.push(h.get('connection'))
        if (seen === 1) throw Object.assign(new Error('drop'), { code: 'ECONNRESET' })
        return new Response('ok', { status: 200 })
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(seenAuth, ['Bearer k1', 'Bearer k1'])
    assert.deepEqual([...new Headers(headerForm)], original)
    assert.deepEqual(seenConn, [new Headers(original).get('connection'), 'close'])
  }

  // Abort during retry delay rejects promptly without issuing another attempt
  const ac = new AbortController()
  let attempts = 0
  const started = Date.now()
  const retryPromise = fetchWithRetry('https://example.test', {}, {
    retries: 2,
    retryDelayMs: 5000,
    signal: ac.signal,
    fetchImpl: async () => {
      attempts += 1
      setTimeout(() => ac.abort(Object.assign(new Error('cancelled'), { name: 'AbortError' })), 15)
      throw Object.assign(new Error('drop'), { code: 'ECONNRESET' })
    },
  })
  await assert.rejects(retryPromise, { name: 'AbortError' })
  assert.equal(attempts, 1)
  assert.ok(Date.now() - started < 1000)

  // Exhausted retries wrap error with enumerable cause
  const rootCause = Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' })
  await assert.rejects(
    fetchWithRetry('https://example.test', {}, {
      retries: 1,
      retryDelayMs: 1,
      fetchImpl: async () => { throw rootCause },
    }),
    err => {
      assert.equal(Object.hasOwn(err, 'cause'), true)
      assert.equal(err.cause, rootCause)
      assert.match(err.message, /socket closed/)
      return true
    },
  )
})

test('agent-loop: toolsDisabled/contextOverflow/isToolsUnsupportedError/streamCompletion/runToolLoop 边界与交错', async () => {
  // Prototype key safety & prompt notice stripping
  for (const key of ['__proto__', 'constructor', 'toString', 'unknown', '']) {
    assert.equal(toolsDisabledNotice(key), '')
  }
  const sysPrompt = '头\n可用工具：a、b。需要时直接调用，不要假装调用过。\n\n## 工作台会话工具指引（仅本轮可用）\n- 删掉\n\n## 保留节\n内容'
  const stripped = applyToolsDisabledPrompt(sysPrompt, 'revoked')
  assert.equal(stripped.includes('工作台会话工具指引'), false)
  assert.equal(stripped.includes('可用工具：'), false)
  assert.ok(stripped.includes('## 保留节'))
  assert.ok(stripped.includes('当前没有可用工具。'))
  assert.ok(stripped.includes(toolsDisabledNotice('revoked')))
  assert.equal(applyToolsDisabledPrompt(sysPrompt, 'unsupported', { includeNotice: false }).includes('不要从历史回复推断'), false)

  // contextOverflow checks detail only (not message)
  assert.equal(contextOverflow({ status: 400, detail: 'context_length_exceeded' }), true)
  assert.equal(contextOverflow({ status: 413, detail: 'maximum context length' }), true)
  assert.equal(contextOverflow({ status: 422, detail: 'context window is full' }), true)
  assert.equal(contextOverflow({ status: 500, detail: 'context_length_exceeded' }), false)
  assert.equal(contextOverflow({ status: 400, message: 'context_length_exceeded' }), false)

  // isToolsUnsupportedError rejects non-capability errors and accepts genuine unsupported signals
  assert.equal(isToolsUnsupportedError({ status: 400, detail: JSON.stringify({ error: { code: 'unsupported_parameter', param: 'tools', message: 'nope' } }) }), true)
  assert.equal(isToolsUnsupportedError({ status: 422, detail: 'tools are not supported' }), true)
  assert.equal(isToolsUnsupportedError({ status: 400, detail: JSON.stringify({ error: { code: 'unsupported_parameter', param: 'tool_choice', message: 'unsupported parameter: tools' } }) }), false)
  assert.equal(isToolsUnsupportedError({ status: 400, detail: JSON.stringify({ error: { code: 'invalid_function_parameters', param: 'tools', message: 'bad schema' } }) }), false)
  assert.equal(isToolsUnsupportedError({ status: 400, detail: 'tools[0].function.parameters invalid' }), false)
  assert.equal(isToolsUnsupportedError({ status: 500, detail: 'tools are not supported' }), false)

  // streamCompletion suppresses onDelta once tool call begins, merges fragmented tool_calls, and retries only before output
  const deltas = []
  let starts = 0
  let streamAttempt = 0
  const streamRes = await streamCompletion({
    baseUrl: 'https://example.test/v1/',
    apiKey: 'k',
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 't' } }],
    retries: 2,
    retryDelayMs: 5,
    onDelta: chunk => { deltas.push(chunk); throw new Error('listener err') },
    onToolCallStart: () => { starts += 1; throw new Error('start err') },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://example.test/v1/chat/completions')
      streamAttempt += 1
      if (streamAttempt === 1) {
        return new Response(new ReadableStream({
          start(c) { c.error(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })) },
        }), { status: 200 })
      }
      assert.equal(new Headers(init.headers).get('connection'), 'close')
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"前"}}]}\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"fi","arguments":"{\\"x\\":"}}]}}]}\n',
        'data: {"choices":[{"delta":{"content":"后","tool_calls":[{"index":0,"id":"id1","function":{"name":"sh","arguments":"1}"}}]}}]}\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":77}}\n',
        'data: [DONE]\n',
      ])
    },
  })
  assert.equal(streamAttempt, 2)
  assert.equal(starts, 1)
  assert.deepEqual(deltas, ['前'])
  assert.equal(streamRes.content, '前后')
  assert.equal(streamRes.finishReason, 'tool_calls')
  assert.equal(streamRes.promptTokens, 77)
  assert.deepEqual(streamRes.toolCalls, [{ id: 'id1', type: 'function', function: { name: 'fish', arguments: '{"x":1}' } }])

  // streamCompletion does NOT retry after partial content arrived
  let partialAttempts = 0
  await assert.rejects(
    streamCompletion({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      messages: [],
      retries: 2,
      retryDelayMs: 1,
      fetchImpl: async () => {
        partialAttempts += 1
        let emitted = false
        return new Response(new ReadableStream({
          pull(c) {
            if (!emitted) {
              emitted = true
              c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n'))
              return
            }
            c.error(Object.assign(new Error('other side closed'), { code: 'ECONNRESET' }))
          },
        }), { status: 200 })
      },
    }),
    /other side closed/,
  )
  assert.equal(partialAttempts, 1)

  // streamCompletion abort during mid-stream retry delay exits promptly
  const ac = new AbortController()
  let abortRetryAttempts = 0
  const t0 = Date.now()
  await assert.rejects(
    streamCompletion({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      messages: [],
      retries: 2,
      retryDelayMs: 5000,
      signal: ac.signal,
      fetchImpl: async () => {
        abortRetryAttempts += 1
        setTimeout(() => ac.abort(Object.assign(new Error('stop'), { name: 'AbortError' })), 15)
        return new Response(new ReadableStream({
          start(c) { c.error(Object.assign(new Error('other side closed'), { code: 'ECONNRESET' })) },
        }), { status: 200 })
      },
    }),
    { name: 'AbortError' },
  )
  assert.equal(abortRetryAttempts, 1)
  assert.ok(Date.now() - t0 < 1000)

  // runToolLoop: overflow compaction preserves appended tool results, maxSteps triggers step_limit final summary, caller messages untouched
  const originalMsgs = [{ role: 'system', content: sysPrompt }, { role: 'user', content: 'start' }]
  const seenRequests = []
  const observed = []
  let compactCalls = 0
  let step = 0
  const loopOut = await runToolLoop({
    baseUrl: 'https://example.test/v1',
    model: 'm',
    messages: originalMsgs,
    tools: [{ type: 'function', function: { name: 'step_tool' } }],
    maxSteps: 1,
    executeTool: async call => `res:${call.name}`,
    contextPolicy: {
      due: () => false,
      observe: (_h, _t, tokens) => observed.push(tokens),
      compact: async reason => {
        compactCalls += 1
        assert.equal(reason, 'overflow')
        return [{ role: 'system', content: 'compacted' }]
      },
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      seenRequests.push(body)
      step += 1
      if (step === 1) {
        return sseResponse(['data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"step_tool","arguments":"{}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12}}\n'])
      }
      if (step === 2) {
        return new Response(JSON.stringify({ error: { message: 'maximum context length exceeded' } }), { status: 400 })
      }
      return sseResponse(['data: {"choices":[{"delta":{"content":"summary"},"finish_reason":"stop"}]}\n'])
    },
  })
  assert.equal(originalMsgs.length, 2)
  assert.equal(compactCalls, 1)
  assert.deepEqual(observed, [12])
  assert.equal(loopOut.text, 'summary')
  assert.equal(loopOut.steps, 2)
  assert.equal(seenRequests[2].tools, undefined)
  assert.ok(seenRequests[2].messages[0].content.includes('compacted'))
  assert.ok(seenRequests[2].messages[0].content.includes(toolsDisabledNotice('step_limit')))
  assert.ok(seenRequests[2].messages.some(m => m.role === 'tool' && m.content === 'res:step_tool'))

  // runToolLoop: toolsUnsupported rolls back step count so maxSteps: 1 still gets pure-text answer
  let unsupportedStep = 0
  const degraded = await runToolLoop({
    baseUrl: 'https://example.test/v1',
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 't' } }],
    maxSteps: 1,
    executeTool: async () => 'never',
    fetchImpl: async (_url, init) => {
      unsupportedStep += 1
      if (unsupportedStep === 1) return new Response('tools are not supported', { status: 400 })
      assert.equal(JSON.parse(init.body).tools, undefined)
      return sseResponse(['data: {"choices":[{"delta":{"content":"plain"},"finish_reason":"stop"}]}\n'])
    },
  })
  assert.equal(degraded.text, 'plain')
  assert.equal(degraded.steps, 1)
})

test('models/store 与 cua/store: 原子读写、密钥保留/清除、上限与异常清理', t => {
  const dir = makeTempDir(t)
  const modelsFile = join(dir, 'models.json')
  // Malformed file recovers safely
  writeFileSync(modelsFile, '[1,2,3]')
  assert.deepEqual(readModelsState(modelsFile), { providers: [], activeId: '' })

  const manyModels = Array.from({ length: 250 }, (_, i) => `  m-${i % 210}  `)
  const saved = saveProviders(modelsFile, [
    { id: 'p1', name: 'P1', baseUrl: 'https://a.test/v1/', model: 'm1', apiKey: 'sk-1234567890', contextWindow: 8192, models: manyModels },
    { id: 'bad-proto', name: 'Bad', baseUrl: 'file:///etc/passwd', model: 'm' },
    { id: 'bad-url', name: 'Bad2', baseUrl: 'not a url', model: 'm' },
    null,
    [],
  ])
  assert.equal(saved.length, 1)
  assert.equal(saved[0].baseUrl, 'https://a.test/v1')
  assert.equal(saved[0].models.length, 200)
  assert.equal(getActiveProvider(modelsFile).id, 'p1')

  // Omit apiKey & contextWindow on same model/baseUrl -> preserved; changing baseUrl drops inherited contextWindow
  const kept = saveModelsState(modelsFile, {
    providers: [{ id: 'p1', name: 'P1', baseUrl: 'https://a.test/v1', model: 'm1' }],
  })
  assert.equal(kept.providers[0].apiKey, 'sk-1234567890')
  assert.equal(kept.providers[0].contextWindow, 8192)
  assert.equal(kept.providers[0].models.length, 200)

  const changedBase = saveModelsState(modelsFile, {
    providers: [{ id: 'p1', name: 'P1', baseUrl: 'https://b.test/v1', model: 'm1', clearKey: true }],
    activeId: 'missing-id',
  })
  assert.equal(changedBase.providers[0].apiKey, '')
  assert.equal(changedBase.providers[0].contextWindow, undefined)
  assert.equal(changedBase.activeId, 'p1')
  assert.equal(listProviders(modelsFile).length, 1)

  // maskApiKey and publicProvider never leak secret
  assert.equal(maskApiKey(''), '')
  assert.equal(maskApiKey('k'), 'k…k')
  assert.equal(maskApiKey('12345678'), '12…78')
  assert.equal(maskApiKey('123456789'), '1234…6789')
  assert.equal(publicProvider(null), null)
  const pub = publicProvider({ ...kept.providers[0], apiKey: 'sk-super-secret' })
  assert.equal(pub.hasApiKey, true)
  assert.equal(pub.apiKeyMask, 'sk-s…cret')
  assert.equal(Object.hasOwn(pub, 'apiKey'), false)

  // cua/store atomic merge ignores array/non-object patches & keeps sibling scope intact
  const cuaFile = join(dir, 'cua.json')
  writeCuaConfig(cuaFile, { scopes: { work: { enabled: false, disabledTools: ['click'] } } })
  const merged = writeCuaConfig(cuaFile, { deliveryMode: 'foreground', scopes: { pet: { enabled: true }, work: ['ignored'] } })
  assert.equal(merged.deliveryMode, 'foreground')
  assert.equal(merged.scopes.work.enabled, false)
  assert.deepEqual(merged.scopes.work.disabledTools, ['click'])
  assert.equal(merged.scopes.pet.enabled, true)
  if (process.getuid) assert.equal(statSync(cuaFile).mode & 0o077, 0)
  writeFileSync(cuaFile, '{corrupt')
  assert.deepEqual(readCuaConfig(cuaFile), readCuaConfig(join(dir, 'absent.json')))

  // Failed write into a path where target is a directory leaves no stray .tmp files
  const badDir = join(dir, 'as-dir')
  writeFileSync(modelsFile, '{}')
  chmodSync(modelsFile, 0o600)
  assert.throws(() => saveModelsState(dir, { providers: [] }))
  assert.equal(readdirSync(dir).filter(f => f.endsWith('.tmp')).length, 0)
  assert.throws(() => writeCuaConfig(badDir === '' ? dir : dir, {}))
  assert.equal(readdirSync(dir).filter(f => f.endsWith('.tmp')).length, 0)
})

test('cua/driver: resolveCuaBinary 无回退越权、parseDoctorOutput 随机与 oracle 等价、execFile 参数数组与中止', async () => {
  const rng = makeRng(0xb100003)
  const pick = xs => xs[Math.floor(rng() * xs.length)]

  // Configured invalid path MUST NOT fall back to PATH or fallbackPaths
  const binName = DESKTOP.cua.binaryName + (process.platform === 'win32' ? '.exe' : '')
  const pathHit = join('/opt/fake-bin', binName)
  const resolved = resolveCuaBinary(
    { binaryPath: '/bad/configured' },
    { env: { PATH: `/opt/fake-bin${delimiter}/opt/fake-bin` }, home: '/home/u', checkExecutable: p => p === pathHit },
  )
  assert.deepEqual(resolved, { found: false, path: '/bad/configured', source: 'config_invalid' })

  const checked = []
  const byPath = resolveCuaBinary(
    { binaryPath: '   ' },
    {
      env: { PATH: `/dup${delimiter}${delimiter}/dup${delimiter}/opt/fake-bin` },
      home: '/home/u',
      checkExecutable: p => { checked.push(p); return p === pathHit },
    },
  )
  assert.deepEqual(byPath, { found: true, path: pathHit, source: 'path' })
  assert.equal(checked.filter(p => p === join('/dup', binName)).length, 1)

  // parseDoctorOutput JSON mode & malformed fallback
  assert.deepEqual(
    parseDoctorOutput(JSON.stringify({ version: ' 1.2.3 ', daemon: 'unknown', accessibility: 'not granted', screenRecording: true }), 1),
    { version: '1.2.3', daemon: 'missing', accessibility: 'denied', screenRecording: 'granted' },
  )
  assert.deepEqual(parseDoctorOutput('{broken\nAccessibility: granted\n', 0), {
    version: '',
    daemon: 'ready',
    accessibility: 'granted',
    screenRecording: 'unknown',
  })

  // Random text lines compared against independent oracle
  const linePool = [
    '', '   ', 'cua-driver version 0.9.1-beta', 'version: 1.0.0',
    'CuaDriver.app daemon: ready', 'daemon missing', 'helper: failed',
    'Accessibility: granted', '辅助功能: denied', 'Accessibility: granted (no)', 'ax trust required',
    'Screen Recording: ✓', '录屏: ✗', '屏幕录制: authorized', 'misc line',
  ]
  for (let i = 0; i < 200; i += 1) {
    const eol = rng() < 0.5 ? '\r\n' : '\n'
    const exitCode = pick([0, 1])
    const lines = Array.from({ length: 1 + Math.floor(rng() * 8) }, () => pick(linePool))
    const text = lines.join(eol)
    let version = ''; let daemon = 'unknown'; let accessibility = 'unknown'; let screenRecording = 'unknown'
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      if (!version) {
        const m = trimmed.match(/(?:cua-driver|version)\s*[:v ]*\s*([0-9]+\.[0-9]+\.[0-9A-Za-z._-]*)/i)
        if (m) version = m[1]
      }
      if (/(daemon|cuadriver\.app|app\s+bundle|helper|driver\s+app)/i.test(trimmed)) {
        const st = oracleClassifyGrant(trimmed)
        if (st === 'granted') daemon = 'ready'
        else if (st === 'denied') daemon = 'missing'
      }
      if (/(accessibility|辅助功能|ax\s*trust)/i.test(trimmed)) {
        const st = oracleClassifyGrant(trimmed)
        if (st !== 'unknown') accessibility = st
      }
      if (/(screen\s*recording|录屏|屏幕录制)/i.test(trimmed)) {
        const st = oracleClassifyGrant(trimmed)
        if (st !== 'unknown') screenRecording = st
      }
    }
    if (exitCode === 0 && daemon === 'unknown' && accessibility === 'granted') daemon = 'ready'
    assert.deepEqual(parseDoctorOutput(text, exitCode), { version, daemon, accessibility, screenRecording }, `doctor trial ${i}`)
  }

  // runCuaDoctor uses execFile args array, truncates raw to 4000, skips --version when aborted
  const calls = []
  const ac = new AbortController()
  const doc = await runCuaDoctor({ binaryPath: '/bin/mock-cua' }, {
    checkExecutable: () => true,
    signal: ac.signal,
    execFileImpl: (file, args, opts, cb) => {
      calls.push({ file, args, opts })
      ac.abort()
      cb(null, 'ok ' + 'x'.repeat(5000), '')
    },
  })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ['doctor'])
  assert.equal(doc.raw.length, 4000)

  const missingGrant = await runCuaPermissionsGrant({ binaryPath: '' }, { env: { PATH: '' }, checkExecutable: () => false })
  assert.equal(missingGrant.ok, false)
})

test('cua/session: 单飞连接、listTools 重试一次、callTool 不重试、空闲回收、初始化中关闭与中止清理', async () => {
  const children = []
  function makeMockChild(behavior) {
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        destroyed: false,
        write(line, _enc, cb) {
          const msg = JSON.parse(line.trim())
          cb?.(null)
          behavior(child, msg)
        },
        end() { this.destroyed = true },
      }),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      pid: 1000 + children.length,
      killed: false,
      kill(sig) {
        this.killed = true
        this.signalCode = sig
        queueMicrotask(() => { this.emit('exit', null, sig) })
        return true
      },
    })
    children.push(child)
    return child
  }

  // 1) Concurrent ensureConnected spawns only once; listTools retries once; callTool NEVER retries
  let listAttempts = 0
  let callAttempts = 0
  const session = createCuaSession({
    binaryPath: '/mock/cua',
    idleMs: 120,
    requestTimeoutMs: 2000,
    spawnImpl: () => makeMockChild((child, msg) => {
      if (msg.method === 'initialize') {
        child.stderr.write('e'.repeat(2500))
        child.stdout.write('not json\n{"jsonrpc":"2.0","method":"log"}\n')
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
      } else if (msg.method === 'tools/list') {
        listAttempts += 1
        if (listAttempts === 1) {
          child.exitCode = 1
          child.emit('exit', 1, null)
          return
        }
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'click' }, { bad: true }] } }) + '\n')
      } else if (msg.method === 'tools/call') {
        callAttempts += 1
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { message: 'boom' } }) + '\n')
      }
    }),
  })
  const [r1, r2] = await Promise.all([session.listTools(), session.listTools()])
  assert.deepEqual(r1, [{ name: 'click' }])
  assert.deepEqual(r2, [{ name: 'click' }])
  assert.equal(listAttempts, 3, '1 failed on child 1 + both retried once on single-flight child 2')
  assert.equal(children.length, 2)
  await assert.rejects(session.callTool('click', { x: 1 }), /boom/)
  assert.equal(callAttempts, 1, 'non-idempotent callTool must not retry')

  // Pre-aborted signal rejects without spawning RPC
  await assert.rejects(session.callTool('click', {}, { signal: AbortSignal.abort() }), /取消/)
  assert.equal(callAttempts, 1)

  // Idle timer recycles session cleanly
  assert.equal(session.isConnected(), true)
  await delay(200)
  assert.equal(session.isConnected(), false)
  assert.equal(session.pid(), null)
  session.close()

  // 2) close() during in-flight initialize terminates child and rejects
  let initMsg = null
  let initChild = null
  const session2 = createCuaSession({
    binaryPath: '/mock/cua',
    spawnImpl: () => {
      initChild = makeMockChild((_child, msg) => { if (msg.method === 'initialize') initMsg = msg })
      return initChild
    },
  })
  const p = session2.listTools()
  await delay(10)
  session2.close()
  initChild.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: initMsg.id, result: {} }) + '\n')
  await assert.rejects(p, /初始化期间被关闭|已关闭|已停用/)
  assert.equal(initChild.killed, true)
  assert.equal(session2.isConnected(), false)
})
