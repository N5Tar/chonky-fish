// Fixed-seed property and historical-bug regression tests for the rpc migration group.
// Uses only in-memory streams/DBs and temp dirs via node:os tmpdir; never touches .ai or user state.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { encodeDraft } from '../../algorithms/composer.ts'
import { backgroundGroup } from '../../background.ts'
import { validAnswers } from '../../algorithms/answers.ts'
import { appIdentifier, stepContent, viewedImagePath } from '../../algorithms/step.ts'
import { decodeStepBody, encodeStepBody, isLazyStepText, StepCodecError } from '../../algorithms/step-codec.ts'
import { promptBlocks } from '../attachments.ts'
import { agyForm, agyInteraction, handleCodexQuestion } from '../questions.ts'
import {
  Connection,
  createFrameDecoder,
  frames,
  isEffort,
  isRecord,
  isReference,
  isToken,
  ProtocolError,
  SessionTransport,
} from '../rpc.ts'

const limits = DESKTOP.work

function makeRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0)
    },
    int(max) {
      return this.next() % max
    },
    bool(p = 0.5) {
      return (this.next() / 4294967296) < p
    },
    pick(list) {
      return list[this.int(list.length)]
    },
  }
}

function makeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
}

function splitRandomly(buf, rng) {
  const chunks = []
  let pos = 0
  while (pos < buf.length) {
    if (rng.bool(0.1)) {
      chunks.push(Buffer.alloc(0))
      continue
    }
    const maxLen = rng.bool(0.4) ? 5 : rng.bool(0.5) ? 32 : 256
    const len = 1 + rng.int(Math.min(maxLen, buf.length - pos))
    // Mix Buffer slices and non-zero byteOffset Uint8Array views.
    if (rng.bool(0.3)) {
      const padded = new Uint8Array(len + 7)
      buf.copy(padded, 3, pos, pos + len)
      chunks.push(padded.subarray(3, 3 + len))
    } else {
      chunks.push(buf.subarray(pos, pos + len))
    }
    pos += len
  }
  return chunks
}

function makeText(rng, minLen, maxLen, palette) {
  const len = minLen + rng.int(maxLen - minLen + 1)
  let out = ''
  for (let i = 0; i < len; i++) out += rng.pick(palette)
  return out
}

const VALID_ALPHA = ['a', 'Z', '0', '9', '_', '-', '.', '中', '文', '😀', '🐟', ' ', '!', '/', '(', ')', ':']
const UTF16_PALETTE = ['a', 'b', '中', '😀', '🐟', '\uD800', '\uDBFF', '\uDC00', '\uDFFF', '\r', '\n', '\x1b', '\u202e', '\x00', '\uFEFF']
const BIDI_CHARS = ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069']

test('property: createFrameDecoder and frames preserve arbitrary chunk splits, UTF-8, and reject corrupt frames', async () => {
  const rng = makeRng(0x52504301)
  const methods = ['session/update', 'item/completed', 'turn/started', 'custom/方法😀', 'a']

  for (const acp of [false, true]) {
    for (let trial = 0; trial < 120; trial++) {
      const count = 1 + rng.int(12)
      const expected = []
      const lines = []
      for (let i = 0; i < count; i++) {
        const kind = rng.int(3)
        let msg
        if (kind === 0) {
          msg = { method: rng.pick(methods), params: { text: makeText(rng, 0, 24, VALID_ALPHA), n: i } }
        } else if (kind === 1) {
          const id = rng.pick([0, 1, -1, 42, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 'req-' + i + '-😀'])
          msg = { id, method: rng.pick(methods), params: { s: makeText(rng, 0, 16, VALID_ALPHA) } }
        } else {
          const id = rng.pick([0, i + 1, 'res-' + i, null])
          msg = id === null
            ? { error: { code: -32603, message: makeText(rng, 0, 12, VALID_ALPHA) } }
            : { id, result: { ok: rng.bool(), text: makeText(rng, 0, 20, VALID_ALPHA) } }
        }
        if (acp) msg.jsonrpc = '2.0'
        expected.push(msg)
        if (rng.bool(0.25)) lines.push(rng.pick(['', '   ', '\r', '\t  \r']))
        const sep = rng.bool(0.3) ? '\r\n' : '\n'
        lines.push(JSON.stringify(msg) + sep)
      }
      const trailing = rng.bool(0.3) ? Buffer.from('{"partial":"' + makeText(rng, 1, 8, VALID_ALPHA)) : Buffer.alloc(0)
      const full = Buffer.concat([Buffer.from(lines.join(''), 'utf8'), trailing])
      const chunks = splitRandomly(full, rng)

      const decode = createFrameDecoder(acp)
      const gotSync = []
      for (const chunk of chunks) gotSync.push(...decode(chunk))
      assert.deepStrictEqual(gotSync, expected)

      async function* stream() {
        for (const chunk of chunks) yield chunk
      }
      const gotAsync = []
      for await (const msg of frames(stream(), acp)) gotAsync.push(msg)
      assert.deepStrictEqual(gotAsync, expected)
    }
  }

  // Exact byte boundary: maxFrameBytes passes, maxFrameBytes + 1 throws ProtocolError.
  const prefix = '{"m":"'
  const suffix = '"}'
  const exact = Buffer.alloc(limits.maxFrameBytes, 0x61)
  Buffer.from(prefix).copy(exact, 0)
  Buffer.from(suffix).copy(exact, limits.maxFrameBytes - suffix.length)
  const decExact = createFrameDecoder(false)
  assert.equal(decExact(exact).length, 0)
  assert.equal(decExact(Buffer.from('\n')).length, 1)

  const decOver = createFrameDecoder(false)
  assert.throws(() => decOver(Buffer.concat([Buffer.alloc(limits.maxFrameBytes + 1, 0x61), Buffer.from('\n')])), ProtocolError)

  // Valid frame before an oversized frame is emitted first; oversized throws on next chunk.
  const decMixed = createFrameDecoder(false)
  const validBeforeOver = Buffer.from('{"id":1,"result":{}}\n' + 'a'.repeat(limits.maxFrameBytes + 1))
  assert.throws(() => decMixed(validBeforeOver), ProtocolError)

  // Corrupt frames rejected for both ACP and Codex.
  const badRaw = [
    Buffer.from([0xff, 0x0a]),
    Buffer.from([0xc3, 0x28, 0x0a]),
    Buffer.from([0xe2, 0x82, 0x0a]),
    Buffer.from('null\n'),
    Buffer.from('[]\n'),
    Buffer.from('123\n'),
    Buffer.from('"str"\n'),
    Buffer.from('{bad json\n'),
    Buffer.from('{"method":""}\n'),
    Buffer.from('{"method":123}\n'),
    Buffer.from('{"method":"a\\nb"}\n'),
    Buffer.from('{"method":"a\\u202eb"}\n'),
    Buffer.from('{"id":1.5,"result":{}}\n'),
    Buffer.from('{"id":9007199254740992,"result":{}}\n'),
    Buffer.from('{"id":"","result":{}}\n'),
    Buffer.from('{"id":"x\\u2066y","result":{}}\n'),
    Buffer.from('{"id":{},"result":{}}\n'),
  ]
  for (const buf of badRaw) {
    assert.throws(() => createFrameDecoder(false)(buf))
  }
  // ACP additionally requires jsonrpc === '2.0'.
  for (const line of ['{"id":1,"result":{}}\n', '{"jsonrpc":"1.0","id":1,"result":{}}\n', '{"jsonrpc":2,"id":1,"result":{}}\n']) {
    assert.throws(() => createFrameDecoder(true)(Buffer.from(line)), ProtocolError)
  }
  // Non-ACP accepts missing jsonrpc.
  assert.equal(createFrameDecoder(false)(Buffer.from('{"id":1,"result":{}}\n')).length, 1)
})

test('property: guards (isRecord/isReference/isEffort/isToken) satisfy domain invariants', () => {
  const rng = makeRng(0x47554152)
  const samples = [
    null, undefined, true, false, 0, -0, 1, NaN, Infinity, [], {}, Object.create(null),
    '', 'a', 'A0._-', 'a-b_c', 'low', 'xhigh', 'High', '-bad', '_bad', '.bad', '0effort',
    'a'.repeat(limits.maxRequestIdChars),
    'a'.repeat(limits.maxRequestIdChars + 1),
    '../path', '/abs', 'id with space', 'a\nb', 'a\x00b', 'a\x7fb', 'a\u2028b', 'a\u2029b',
    ...BIDI_CHARS.map(ch => 'x' + ch + 'y'),
    '中文标识',
  ]
  const alpha = ['a', 'z', 'A', 'Z', '0', '9', '_', '-', '.', '/', ' ', '\n', '\x00', '\u202e', '中', '😀']
  for (let i = 0; i < 400; i++) samples.push(makeText(rng, 0, limits.maxRequestIdChars + 4, alpha))

  for (const value of samples) {
    const rec = isRecord(value)
    assert.equal(rec, value !== null && typeof value === 'object' && !Array.isArray(value))
    const ref = isReference(value)
    const eff = isEffort(value)
    const tok = isToken(value)
    if (eff) assert.ok(ref, `effort must be reference: ${JSON.stringify(value)}`)
    if (ref) assert.ok(tok, `reference must be token: ${JSON.stringify(value)}`)
    if (typeof value !== 'string' || value.length === 0 || value.length > limits.maxRequestIdChars) {
      assert.equal(ref, false)
      assert.equal(eff, false)
      assert.equal(tok, false)
    }
  }
})

test('property: isLazyStepText matches SQLite length(text), and step-codec rejects arbitrary corrupt frames', () => {
  const rng = makeRng(0x5A544432)
  const db = new DatabaseSync(':memory:')
  try {
    const sqlLen = db.prepare('SELECT length(?) AS n')
    for (const inlineLimit of [8, 32, 2048]) {
      // Exact boundaries with ASCII, emoji, and mixed early-exit strings.
      const mixed = '😀'.repeat(Math.floor(inlineLimit / 2)) + 'a'.repeat(inlineLimit - Math.floor(inlineLimit / 2) + 1)
      const boundary = [
        '',
        'a'.repeat(inlineLimit - 1),
        'a'.repeat(inlineLimit),
        'a'.repeat(inlineLimit + 1),
        '😀'.repeat(inlineLimit - 1),
        '😀'.repeat(inlineLimit),
        '😀'.repeat(inlineLimit + 1),
        mixed,
        mixed.slice(0, -1),
        '\uD800'.repeat(inlineLimit),
        '\uD800'.repeat(inlineLimit + 1),
      ]
      for (const s of boundary) {
        const expected = sqlLen.get(s).n > inlineLimit
        assert.equal(isLazyStepText(s, inlineLimit), expected, `limit=${inlineLimit} len=${s.length}`)
      }
      for (let i = 0; i < 80; i++) {
        const s = makeText(rng, 0, Math.min(inlineLimit * 2 + 10, 4200), ['a', '中', '😀', '🐟', '\uFEFF', '\x00'])
        assert.equal(isLazyStepText(s, inlineLimit), Array.from(s).length > inlineLimit)
        // SQLite length(text) stops at the first NUL byte; step.ts display() strips NUL before storage.
        if (s.isWellFormed() && !s.includes('\0')) {
          assert.equal(isLazyStepText(s, inlineLimit), sqlLen.get(s).n > inlineLimit)
        }
      }
    }
    // Documented boundary difference when NUL is passed directly without step.ts display().
    const withNul = 'a\0' + 'x'.repeat(40)
    assert.equal(sqlLen.get(withNul).n, 1)
    assert.equal(isLazyStepText(withNul, 8), true)
  } finally {
    db.close()
  }

  // Non-strings never trigger lazy compression.
  for (const bad of [null, undefined, 123, {}, []]) {
    assert.equal(isLazyStepText(bad, 8), false)
  }

  // Random limits + well-formed and lone-surrogate strings round-trip identically.
  const kinds = ['command', 'tool', 'read', 'reasoning', 'compaction', 'agent', '', null]
  const statuses = ['running', 'completed', 'failed', 'cancelled', undefined]
  for (let i = 0; i < 300; i++) {
    const inlineStepChars = 8 + rng.int(128)
    const maxStepChars = inlineStepChars + 1 + rng.int(1024)
    const l = { inlineStepChars, maxStepChars }
    const kind = rng.pick(kinds)
    const status = rng.pick(statuses)
    const text = rng.bool(0.15)
      ? makeText(rng, inlineStepChars, maxStepChars + 10, UTF16_PALETTE)
      : ('日志' + (i % 7) + '😀\n').repeat(1 + rng.int(Math.ceil((maxStepChars + 20) / 5))).slice(0, rng.int(maxStepChars + 40))
    const enc = encodeStepBody(text, kind, status, l)
    const wellFormed = text.isWellFormed()
    if (enc.detailZstd !== null) {
      assert.equal(enc.text, '')
      assert.ok(wellFormed)
      assert.ok(enc.detailZstd.byteLength < Buffer.byteLength(text, 'utf8'))
      assert.ok(isLazyStepText(text, inlineStepChars))
      assert.ok(text.length <= maxStepChars)
      assert.notEqual(status, 'running')
      assert.ok(typeof kind === 'string' && kind !== '' && kind !== 'compaction' && kind !== 'agent')
    } else {
      assert.equal(enc.text, text)
    }
    assert.equal(decodeStepBody({ text: enc.text, kind, status, detailZstd: enc.detailZstd }, l), text)
  }

  // Corrupt Zstd frames always raise StepCodecError with an explicit error code.
  const sample = 'ZSTD-CORRUPT-ORACLE-中文😀\n'.repeat(300)
  const valid = encodeStepBody(sample, 'command', 'completed', limits).detailZstd
  assert.ok(valid)
  const skippable = Buffer.alloc(12)
  skippable.writeUInt32LE(0x184D2A50, 0)
  skippable.writeUInt32LE(4, 4)
  const reservedBlock = new Uint8Array(valid)
  // Force block header type bits (bits 1-2) to 3 (reserved) after frame header.
  reservedBlock[5 + 1 + 2] = (reservedBlock[5 + 1 + 2] & ~0x06) | 0x06
  const bombs = [
    skippable,
    reservedBlock,
    new Uint8Array(valid.byteLength + 1),
    Buffer.concat([valid, Buffer.from([0])]),
    Buffer.concat([valid, valid]),
    zstdCompressSync(Buffer.alloc(0)),
    zstdCompressSync(Buffer.from([0xc3, 0x28])),
    zstdCompressSync(Buffer.alloc(limits.maxStepChars * 3 + 1, 0x41)),
  ]
  for (let i = 0; i < 60; i++) {
    const mutated = new Uint8Array(valid)
    const ops = 1 + rng.int(3)
    for (let j = 0; j < ops; j++) mutated[rng.int(mutated.byteLength)] ^= 1 + rng.int(255)
    if (!Buffer.from(mutated).equals(valid)) bombs.push(mutated)
  }
  for (const bad of bombs) {
    assert.throws(
      () => decodeStepBody({ text: '', kind: 'command', status: 'completed', detailZstd: bad }, limits),
      err => err instanceof StepCodecError && (err.code === 'STEP_CODEC_CORRUPT' || err.code === 'STEP_CODEC_TOO_LARGE'),
    )
  }
})

test('property: stepContent enforces well-formedness, bounds, control stripping, and credential redaction', () => {
  const rng = makeRng(0x53544550)
  const secrets = [
    'sk-' + 'a1B2c3D4'.repeat(3),
    'ghp_' + 'x9Y8z7W6'.repeat(4),
    'tok_secret_value_12345',
  ]
  for (let i = 0; i < 250; i++) {
    const rawDetail = [
      makeText(rng, 0, 80, UTF16_PALETTE),
      '\x1b[31mRED\x1b[0m',
      `https://alice:${secrets[2]}@example.test/api`,
      `Authorization: Bearer ${secrets[2]}`,
      `api_key="${secrets[2]}"`,
      `token=${secrets[0]}`,
      secrets[1],
      makeText(rng, 0, 200, UTF16_PALETTE),
    ].join(rng.bool() ? '\r\n' : '\n')
    const out = stepContent({
      kind: rng.pick(['command', 'tool', 'computer', 'read']),
      title: makeText(rng, 0, 60, UTF16_PALETTE),
      summary: makeText(rng, 0, 100, UTF16_PALETTE),
      detail: rawDetail,
      exitCode: rng.pick([0, 1, -2, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, undefined]),
      durationMs: rng.pick([0, 12.6, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, undefined]),
      viewedImagePath: rng.pick(['/tmp/a.png', 'https://x.test/a.png', '/tmp/•••.png', '/tmp/a\x00.png', 'relative/noext', null]),
      appId: rng.pick(['com.apple.finder', '../../etc', 'bad id', 'a'.repeat(limits.maxAppIdentifierChars + 1), null]),
    }, limits)

    assert.ok(out.title.length > 0 && out.title.length <= limits.maxStepSummaryChars)
    assert.ok(out.summary.length <= limits.maxStepSummaryChars)
    assert.ok(out.detail.length <= limits.maxStepChars)
    assert.ok(out.title.isWellFormed() && out.summary.isWellFormed() && out.detail.isWellFormed())
    assert.doesNotMatch(out.detail, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u)
    assert.doesNotMatch(out.detail, /\r/)
    for (const secret of secrets) {
      assert.equal(out.detail.includes(secret), false, `secret leaked: ${secret}`)
    }
    if (out.exitCode !== null) assert.ok(Number.isSafeInteger(out.exitCode))
    if (out.durationMs !== null) assert.ok(Number.isInteger(out.durationMs) && out.durationMs >= 0)
    if (out.viewedImagePath !== undefined) assert.equal(viewedImagePath(out.viewedImagePath, limits), out.viewedImagePath)
    if (out.appId !== undefined) assert.equal(appIdentifier(out.appId, limits), out.appId)
  }

  // Test summary/detail clipping boundaries directly with surrogate pairs at both cut points.
  const emojiLong = 'a' + '😀'.repeat(limits.maxStepChars)
  const clipped = stepContent({ title: '😀'.repeat(limits.maxStepSummaryChars), summary: '😀'.repeat(limits.maxStepSummaryChars), detail: emojiLong }, limits)
  assert.ok(clipped.title.isWellFormed() && clipped.title.length <= limits.maxStepSummaryChars)
  assert.ok(clipped.summary.isWellFormed() && clipped.summary.length <= limits.maxStepSummaryChars)
  assert.ok(clipped.detail.isWellFormed() && clipped.detail.length <= limits.maxStepChars)
  assert.equal(clipped.title.endsWith('\uFFFD…'), true)
  const bothCut = stepContent({ detail: '😀'.repeat(30) }, { ...limits, maxStepChars: 21 })
  assert.ok(bothCut.detail.isWellFormed() && bothCut.detail.length === 21)
  assert.equal(bothCut.detail, '😀😀\n… 已省略部分输出 …\n😀😀')
  const oddCut = stepContent({ detail: 'a' + '😀'.repeat(30) + 'z' }, { ...limits, maxStepChars: 21 })
  assert.ok(oddCut.detail.isWellFormed() && oddCut.detail.length === 21)
  assert.equal(oddCut.detail, 'a😀\uFFFD\n… 已省略部分输出 …\n\uFFFD😀z')
  assert.equal(viewedImagePath('/tmp/' + 'a'.repeat(limits.maxPathChars) + '.png', limits), undefined)
  assert.equal(appIdentifier('com.test.app_1-2', limits), 'com.test.app_1-2')
})

test('property: validAnswers, agyForm, agyInteraction, handleCodexQuestion enforce bounds and isolation', async () => {
  const rng = makeRng(0x51554553)
  const fields = [
    { title: '单选', type: 'choice', required: true, options: [{ label: 'dup' }, { label: 'dup' }] },
    { title: '多选', type: 'multi', required: false, min: 1, max: 2, options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] },
    { title: '整数', type: 'integer', required: true, options: [] },
    { title: '数字', type: 'number', required: false, options: [] },
    { title: '文本', type: 'text', required: false, options: [] },
  ]
  for (let i = 0; i < 200; i++) {
    const choice = rng.pick([[0], [1], [0, 1], [2], [-1], [1.5], null, 'other'])
    const multi = rng.pick([null, [], [0], [0, 2], [0, 0], [0, 1, 2], [3]])
    const intAns = rng.pick(['0', '-42', '3.14', '9007199254740992', 'NaN', 'Infinity', ' ', '1\x00', '\uD800', null])
    const numAns = rng.pick(['3.14', '-1e5', 'Infinity', 'abc', null])
    const txtAns = rng.pick(['ok', 'a'.repeat(20), null, '  ', '\uD800', 'x\x00y'])
    const answers = [choice, multi, intAns, numAns, txtAns]
    const limit = 16
    const ok = validAnswers(fields, answers, limit)

    // Independent oracle.
    let chars = 0
    const expected = (
      Array.isArray(choice) && choice.length === 1 && (choice[0] === 0 || choice[0] === 1) &&
      (multi === null || (Array.isArray(multi) && multi.length >= 1 && multi.length <= 2 && new Set(multi).size === multi.length && multi.every(n => n >= 0 && n <= 2))) &&
      (typeof intAns === 'string' && intAns.trim().length > 0 && !intAns.includes('\0') && intAns.isWellFormed() && Number.isSafeInteger(Number(intAns)) && (chars += intAns.length) <= limit) &&
      (numAns === null || (typeof numAns === 'string' && numAns.trim().length > 0 && !numAns.includes('\0') && numAns.isWellFormed() && Number.isFinite(Number(numAns)) && (chars += numAns.length) <= limit)) &&
      (txtAns === null || (typeof txtAns === 'string' && txtAns.trim().length > 0 && !txtAns.includes('\0') && txtAns.isWellFormed() && (chars += txtAns.length) <= limit))
    )
    assert.equal(ok, expected, JSON.stringify(answers))
  }

  // agyForm rejects wrong session, bidi controls, invalid schema, and folds q0 + q0_other.
  let askCalls = 0
  const host = {
    identity: { sessionId: 's1' },
    options: {
      ask(qs) {
        askCalls++
        return qs.length === 1 ? ['custom'] : []
      },
    },
  }
  assert.deepEqual(await agyForm(host, { sessionId: 'other', mode: 'form', requestedSchema: { properties: {} } }), { action: 'decline' })
  assert.deepEqual(await agyForm(host, {
    sessionId: 's1', mode: 'form',
    requestedSchema: { properties: { q: { type: 'string', title: 'hi\u202ebidi' } } },
  }), { action: 'decline' })
  assert.equal(askCalls, 0)
  assert.deepEqual(await agyForm(host, {
    sessionId: 's1', mode: 'form',
    requestedSchema: {
      properties: {
        q0: { type: 'string', title: 'Choice', oneOf: [{ const: 'a', title: 'A' }] },
        q0_other: { type: 'string', title: 'Other' },
      },
    },
  }), { action: 'accept', content: { q0_other: 'custom' } })
  assert.equal(askCalls, 1)

  // agyInteraction returns undefined on malformed toolCall or invalid answer.
  assert.equal(await agyInteraction({ options: { ask: () => [[0]] } }, { toolCall: null, options: [{ optionId: 'a', name: 'A' }] }), undefined)
  assert.equal(await agyInteraction({ options: { ask: () => [[5]] } }, { toolCall: { toolCallId: 'i1', title: 'Pick' }, options: [{ optionId: 'a', name: 'A' }] }), undefined)

  // handleCodexQuestion works with minimal multiplexer-style host (no Connection instance).
  const written = []
  const muxHost = { options: {}, handle: (msg, denied, action) => { written.push([msg.id, denied]); return action() } }
  assert.equal(handleCodexQuestion(muxHost, { id: 7, method: 'other/method' }, true), false)
  assert.equal(handleCodexQuestion(muxHost, { id: 8, method: 'item/tool/requestUserInput', params: { questions: [] } }, false), true)
  assert.deepEqual(written, [[8, { result: { answers: {} } }]])
})

test('property: Connection and SessionTransport enforce single-reply, prototype-safe setup, retrySetup, and park handoff', async () => {
  // 1. Pre-aborted signal writes zero bytes.
  {
    const child = makeChild()
    const sent = []
    child.stdin.on('data', d => sent.push(d))
    const ac = new AbortController()
    ac.abort()
    const res = await new Connection({ child, provider: 'codex', signal: ac.signal }).run(async () => ({ status: 'completed' }))
    assert.deepEqual(res, { status: 'cancelled' })
    assert.equal(sent.length, 0)
  }

  // 2. Prototype property names in setup() never leak Function.prototype.toString.
  {
    const child = makeChild()
    child.stdin.on('data', chunk => {
      const req = JSON.parse(chunk.toString())
      child.stdout.write(JSON.stringify({ id: req.id, error: { code: -32600, message: 'secret-body' } }) + '\n')
    })
    const res = await new Connection({ child, provider: 'codex' }).run(async rpc => {
      await rpc.setup('toString', {})
      return { status: 'completed' }
    })
    assert.equal(res.status, 'failed')
    assert.equal(res.error, '执行器请求失败（toString，错误码 -32600）。')
    assert.doesNotMatch(res.error, /native code|secret-body/)
  }

  // 3. Temporary failure before start() sets retrySetup; after start() yields unknown without retrySetup.
  for (const submitted of [false, true]) {
    const child = makeChild()
    child.stdin.on('data', chunk => {
      const req = JSON.parse(chunk.toString())
      child.stdout.write(JSON.stringify({ id: req.id, error: { code: -32603, message: 'ECONNRESET secret' } }) + '\n')
    })
    const res = await new Connection({ child, provider: 'codex' }).run(async rpc => {
      if (submitted) rpc.start('turn/start', {})
      await rpc.setup('initialize', {})
      return { status: 'completed' }
    })
    assert.equal(res.status, submitted ? 'unknown' : 'failed')
    assert.equal(Boolean(res.retrySetup), !submitted)
    assert.doesNotMatch(res.error, /secret/)
  }

  // 4. handle() enforces duplicate rejection, maxPending cap, and at-most-one reply under withdraw/abort races.
  {
    const child = makeChild()
    const replies = []
    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) replies.push(JSON.parse(line))
      }
    })
    const ac = new AbortController()
    const res = await new Connection({ child, provider: 'codex', signal: ac.signal }).run(async rpc => {
      const deferred = []
      const handles = []
      for (let i = 1; i <= limits.maxPending + 2; i++) {
        const d = Promise.withResolvers()
        deferred.push(d)
        handles.push(rpc.handle({ id: i }, { result: { denied: i } }, () => d.promise))
      }
      assert.throws(() => rpc.handle({ id: 1 }, { result: {} }, () => ({})), ProtocolError)
      // Over-cap requests were denied immediately.
      assert.ok(replies.some(r => r.id === limits.maxPending + 1 && r.result.denied === limits.maxPending + 1))
      assert.ok(replies.some(r => r.id === limits.maxPending + 2 && r.result.denied === limits.maxPending + 2))
      // Withdraw #2 and resolve it late: must not emit a response for #2.
      assert.equal(handles[1].withdraw(), true)
      assert.equal(handles[1].withdraw(), false)
      deferred[1].resolve({ late: true })
      await handles[1].done
      assert.equal(replies.some(r => r.id === 2), false)
      // Abort while #1, #3..maxPending are pending: each gets exactly one denial after start().
      rpc.start('turn/start', {})
      ac.abort()
      for (const d of deferred) d.resolve({ late: true })
      await Promise.all(handles.filter(Boolean).map(h => h.done))
      return { status: 'cancelled' }
    })
    assert.equal(res.status, 'cancelled')
    const byId = new Map()
    for (const r of replies) {
      if (r.id === undefined || r.method) continue
      byId.set(r.id, (byId.get(r.id) ?? 0) + 1)
    }
    assert.equal(byId.get(2), undefined)
    for (const [id, count] of byId) assert.equal(count, 1, `duplicate reply for id=${id}`)
  }

  // 5. SessionTransport preserves frames across next(timeout) -> park(), routes background only when present,
  //    and disconnects on matching close notification or missing session.
  {
    const child = makeChild()
    const transport = new SessionTransport(child, 'codex')
    const pending = transport.next(5)
    assert.equal(await pending, null)
    const receivedBg = []
    const bgGroup = {
      items: new Map(),
      receive(msg) {
        if (msg.method === 'bg/event') { receivedBg.push(msg); return true }
        return false
      },
      accepts: () => false,
      close() {},
    }
    transport.background.add(bgGroup)
    let retired = 0
    transport.park(() => { retired++ })
    // Unrelated close does not disconnect; bg/event is routed to background group.
    transport.session = { sessionId: 'mine' }
    child.stdout.write(JSON.stringify({ method: 'bg/event', params: { ok: 1 } }) + '\n')
    child.stdout.write(JSON.stringify({ method: 'session/closed', params: { sessionId: 'other' } }) + '\n')
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(retired, 0)
    assert.equal(receivedBg.length, 1)
    // Matching session/closed disconnects once.
    child.stdout.write(JSON.stringify({ method: 'session/closed', params: { sessionId: 'mine' } }) + '\n')
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(retired, 1)
    assert.equal(transport.disconnected, true)
    child.stdout.end()
  }

  // 6. SessionTransport.park() disconnects if closed arrives with an id when session is unset.
  {
    const child = makeChild()
    const transport = new SessionTransport(child, 'codex')
    let retired = 0
    transport.park(() => { retired++ })
    child.stdout.write(JSON.stringify({ method: 'thread/closed', params: { threadId: 't1' } }) + '\n')
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(retired, 1)
    child.stdout.end()
  }

  // 7. After Connection.run closes, emit() passes the exact original event object
  //    (including numeric step IDs and delta/diff/agent events) to background.accepts().
  {
    const child = makeChild()
    const seenByAccepts = []
    const emitted = []
    const bg = backgroundGroup(() => {})
    bg.items.set('step:42', { id: '42', kind: 'command', startedAt: 0, updatedAt: 0, lastProgressAt: 0, progressSeq: 0, stallNotifiedSeq: -1, lastRealProgress: '', progressSignal: '', outputSeq: 0, awaited: true, native: true })
    const spy = Object.assign(Object.create(bg), {
      accepts(event) {
        seenByAccepts.push(event)
        return bg.accepts(event)
      },
    })
    let conn
    const res = await new Connection({
      child,
      provider: 'codex',
      background: spy,
      onEvent: event => emitted.push(event),
    }).run(async rpc => {
      conn = rpc
      return { status: 'completed' }
    })
    assert.equal(res.status, 'completed')
    const numStep = { type: 'step', id: 42, kind: 'command', title: '执行', status: 'completed' }
    const otherNumStep = { type: 'step', id: 99, kind: 'command', title: '执行', status: 'completed' }
    const delta = { type: 'delta', id: 42, text: 'hi' }
    const agent = { type: 'agent', agentId: 'a1', name: 'sub', status: 'completed' }
    conn.emit(numStep)
    conn.emit(otherNumStep)
    conn.emit(delta)
    conn.emit(agent)
    assert.equal(seenByAccepts.length, 4)
    assert.equal(seenByAccepts[0], numStep)
    assert.equal(seenByAccepts[1], otherNumStep)
    assert.equal(seenByAccepts[2], delta)
    assert.equal(seenByAccepts[3], agent)
    assert.deepEqual(emitted, [numStep, delta])
    assert.equal(emitted[0], numStep)
    assert.equal(emitted[1], delta)
    bg.close()
    conn.emit(numStep)
    assert.equal(seenByAccepts.length, 5)
    assert.equal(seenByAccepts[4], numStep)
    assert.equal(emitted.length, 2)
  }
})

test('property: promptBlocks enforces provider block rules, inline image byte budget, and issue checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-rpc-prop-img-'))
  try {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII='
    const pngBytes = Buffer.from(pngBase64, 'base64')
    const imgPath = join(dir, 'one.png')
    const fakePath = join(dir, 'fake.png')
    writeFileSync(imgPath, pngBytes)
    writeFileSync(fakePath, 'not-an-image')

    const files = [
      { kind: 'image', path: imgPath },
      { kind: 'image', path: fakePath },
      { kind: 'skill', path: '/skills/demo/SKILL.md' },
    ]
    const draft = encodeDraft('check', files, undefined, undefined, { id: 7, title: 'T' })
    const codexBlocks = promptBlocks(draft, 'codex', { issueTool: true, checkIssue: () => {} })
    assert.deepEqual(codexBlocks.slice(2), [
      { type: 'localImage', path: imgPath },
      { type: 'localImage', path: fakePath },
      { type: 'skill', name: 'demo', path: '/skills/demo/SKILL.md' },
    ])
    const agyBlocks = promptBlocks(draft, 'agy', { images: true, issueTool: true, checkIssue: () => {} })
    assert.deepEqual(agyBlocks.slice(2), [{ type: 'image', mimeType: 'image/png', data: pngBase64 }])

    // Missing checkIssue behaves identically to throwing checkIssue.
    assert.throws(() => promptBlocks(draft, 'codex', { issueTool: true }), /停用/)
    assert.throws(() => promptBlocks(draft, 'codex', { issueTool: false }), /不可用/)
    assert.throws(() => promptBlocks(draft, 'codex', { attachments: false, issueTool: true, checkIssue: () => {} }), ProtocolError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
