import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { zstdCompressSync } from 'node:zlib'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { decodeStepBody, encodeStepBody, isLazyStepText } from '../algorithms/step-codec.js'
import { openWorkspace } from '../store.js'

const limits = DESKTOP.work
const maxBytes = limits.maxStepChars * 3

function makeRng(seed) {
  let state = seed >>> 0
  return {
    nextInt(max) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state % max
    },
    pick(list) {
      return list[this.nextInt(list.length)]
    },
  }
}

function randomAscii(seed, codePoints) {
  const rng = makeRng(seed)
  let out = ''
  for (let i = 0; i < codePoints; i++) out += String.fromCharCode(33 + rng.nextInt(94))
  return out
}

function fixture(t, { backgroundEnabled = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-step-zstd-')))
  const directory = join(root, 'private')
  const project = join(root, 'project')
  mkdirSync(directory)
  mkdirSync(project)
  const calls = []
  const runner = {
    inspect: name => ({ available: ['codex', 'agy'].includes(name), model: '', reason: '' }),
    notices: () => false,
    ...(backgroundEnabled && { background: () => true }),
    run(options) {
      const response = Promise.withResolvers()
      const call = { ...options, finish(status = 'completed') { response.resolve({ status }) } }
      calls.push(call)
      options.signal.addEventListener('abort', () => call.finish('cancelled'))
      options.onEvent({ type: 'session', sessionId: 'cli-' + options.threadId, model: options.model || 'm' })
      return response.promise
    },
  }
  let workspace
  const open = () => {
    workspace = openWorkspace({ runner, directory, protectedRoots: [] })
  }
  open()
  t.after(async () => {
    await workspace?.close()
    rmSync(root, { recursive: true, force: true })
  })
  const dbFile = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const request = (type, args = {}, ok = true) => {
    const res = workspace.handle({ requestId: randomUUID(), type, ...args })
    assert.equal(res.ok, ok, `${type}: ${res.error}`)
    return res
  }
  const create = (provider = 'codex') => {
    const { projectId } = request('openProject', { path: project })
    return request('createThread', { provider, projectId }).threadId
  }
  const draft = (threadId, text = '执行') => {
    request('saveDraft', { threadId, draft: text })
    return { threadId, draft: text, inputId: randomUUID() }
  }
  const thread = id => request('snapshot').state.threads.find(item => item.id === id)
  async function start(threadId, text) {
    const { turnId } = request('startTurn', draft(threadId, text))
    await setImmediate()
    return { turnId, call: calls.at(-1) }
  }
  async function finish(call = calls.at(-1), status = 'completed') {
    call.finish(status)
    await setImmediate()
  }
  async function reopen(mutate) {
    await workspace.close()
    if (mutate) {
      const db = new DatabaseSync(dbFile)
      try { typeof mutate === 'function' ? mutate(db) : db.exec(mutate) }
      finally { db.close() }
    }
    open()
  }
  function inspectRow(messageId) {
    const db = new DatabaseSync(dbFile, { readOnly: true })
    try {
      return db.prepare(`SELECT m.role,m.status,m.text,s.kind,s.detailZstd
        FROM message m LEFT JOIN stepInfo s ON s.messageId=m.id WHERE m.id=?`).get(messageId)
    } finally { db.close() }
  }
  return { root, dbFile, calls, request, create, draft, thread, start, finish, reopen, inspectRow, close: () => workspace.close(), open }
}

test('纯编解码边界：码点阈值、BOM、非 ASCII、无损往返、净省空间与损坏和解压上限', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const sqlLen = db.prepare('SELECT length(?) AS n')
    for (const sample of [
      '',
      'a'.repeat(limits.inlineStepChars),
      'a'.repeat(limits.inlineStepChars + 1),
      '😀'.repeat(1500),
      '😀'.repeat(limits.inlineStepChars),
      '😀'.repeat(limits.inlineStepChars + 1),
      '中😀a'.repeat(682) + '中😀',
      '中😀a'.repeat(682) + '中😀a',
    ]) {
      assert.equal(isLazyStepText(sample, limits.inlineStepChars), sqlLen.get(sample).n > limits.inlineStepChars)
    }
  } finally { db.close() }

  // Leading BOM, CJK, emoji and null byte round-trip strictly without loss.
  const bom = '\uFEFF' + '中文日志😀\nLINE\r\n\0'.repeat(400)
  const encBom = encodeStepBody(bom, 'command', 'completed', limits)
  assert.equal(encBom.text, '')
  assert.ok(encBom.detailZstd instanceof Uint8Array)
  assert.ok(encBom.detailZstd.byteLength < Buffer.byteLength(bom, 'utf8'))
  assert.equal(decodeStepBody({ text: '', kind: 'command', status: 'completed', detailZstd: encBom.detailZstd }, limits), bom)

  // Non-zero byteOffset Uint8Array view works identically.
  const padded = new Uint8Array(encBom.detailZstd.byteLength + 11)
  padded.set(encBom.detailZstd, 5)
  const slice = padded.subarray(5, 5 + encBom.detailZstd.byteLength)
  assert.equal(decodeStepBody({ text: '', kind: 'command', status: 'completed', detailZstd: slice }, limits), bom)

  // Standard Zstd frame without checksum also decodes.
  const noCsum = zstdCompressSync(Buffer.from(bom, 'utf8'))
  assert.equal(decodeStepBody({ text: '', kind: 'command', status: 'completed', detailZstd: noCsum }, limits), bom)

  // Ineligible states/kinds/lengths stay uncompressed with null BLOB.
  for (const [text, kind, status] of [
    [bom, 'command', 'running'],
    [bom, 'compaction', 'completed'],
    [bom, 'agent', 'completed'],
    [bom, '', 'completed'],
    [bom, null, 'completed'],
    [bom, 'command', undefined],
    ['😀'.repeat(1500), 'command', 'completed'],
    ['x'.repeat(limits.inlineStepChars), 'command', 'completed'],
    ['a'.repeat(limits.maxStepChars + 1), 'command', 'completed'],
    ['\uD800'.repeat(3000), 'command', 'completed'],
  ]) {
    const res = encodeStepBody(text, kind, status, limits)
    assert.equal(res.detailZstd, null)
    assert.equal(res.text, text)
  }

  // Net-savings guard: when Zstd frame overhead exceeds raw UTF-8 bytes, stay plaintext.
  const tinyRandom = randomAscii(20261230, 16)
  const noSave = encodeStepBody(tinyRandom, 'command', 'completed', { inlineStepChars: 8, maxStepChars: 1024 })
  assert.equal(noSave.detailZstd, null)
  assert.equal(noSave.text, tinyRandom)

  // Every truncation offset (including cut 4-byte checksum) is rejected.
  for (let len = 0; len < encBom.detailZstd.byteLength; len++) {
    assert.throws(() => decodeStepBody({
      text: '', kind: 'command', status: 'completed', detailZstd: encBom.detailZstd.subarray(0, len),
    }, limits))
  }

  // Every single-byte flip is rejected.
  for (let i = 0; i < encBom.detailZstd.byteLength; i++) {
    const flipped = new Uint8Array(encBom.detailZstd)
    flipped[i] ^= 0x01
    assert.throws(() => decodeStepBody({ text: '', kind: 'command', status: 'completed', detailZstd: flipped }, limits),
      `bit flip at byte ${i}`)
  }

  // Trailing garbage and concatenated frames are rejected.
  const trailing = Buffer.concat([encBom.detailZstd, Buffer.from([0])])
  const doubled = Buffer.concat([encBom.detailZstd, encBom.detailZstd])
  const reservedFhd = new Uint8Array(encBom.detailZstd)
  reservedFhd[4] |= 0x10
  for (const bad of [
    new Uint8Array(0),
    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
    trailing,
    doubled,
    reservedFhd,
    'not-a-blob',
    new Uint8Array(maxBytes + 1),
    zstdCompressSync(Buffer.alloc(0)),
    zstdCompressSync(Buffer.from([0xff, 0xfe, 0x80])),
    zstdCompressSync(Buffer.alloc(maxBytes + 1, 0x41)),
    zstdCompressSync(Buffer.from('a'.repeat(limits.maxStepChars + 1))),
    zstdCompressSync(Buffer.alloc(4 * 1024 * 1024, 0x41)),
  ]) {
    assert.throws(() => decodeStepBody({ text: '', kind: 'command', status: 'completed', detailZstd: bad }, limits))
  }

  // Dual storage and invalid metadata with non-null BLOB are rejected.
  for (const row of [
    { text: 'plaintext', kind: 'command', status: 'completed', detailZstd: encBom.detailZstd },
    { text: '', kind: 'compaction', status: 'completed', detailZstd: encBom.detailZstd },
    { text: '', kind: 'agent', status: 'completed', detailZstd: encBom.detailZstd },
    { text: '', kind: null, status: 'completed', detailZstd: encBom.detailZstd },
    { text: '', kind: 'command', status: 'running', detailZstd: encBom.detailZstd },
  ]) {
    assert.throws(() => decodeStepBody(row, limits))
  }

  // Legacy uncompressed row always returns text verbatim.
  assert.equal(decodeStepBody({ text: 'legacy', kind: null, status: 'completed', detailZstd: null }, limits), 'legacy')
})

test('多次更新、长短切换、emoji 码点边界、随机 ASCII 正文、compaction 与非步骤语义', async t => {
  const { request, create, thread, start, finish, reopen, inspectRow } = fixture(t)
  const threadId = create()
  const { call } = await start(threadId, '检查压缩切换')
  const emit = (overrides) => call.onEvent({ type: 'step', id: 's1', kind: 'command', title: '执行命令', summary: 'cmd', ...overrides })
  const longA = '日志A😀\n'.repeat(1200)
  const longB = '日志B中文\uFEFF\n'.repeat(1500)
  const emojiInline = '😀'.repeat(1500)
  const uncomp = randomAscii(42, 3200)
  const short = '短输出'

  // 1. running (long) -> stays plaintext in DB and inline in snapshot.
  emit({ detail: longA, status: 'running' })
  const stepId = thread(threadId).messages.at(-1).id
  assert.equal(inspectRow(stepId).detailZstd, null)
  assert.equal(inspectRow(stepId).text, longA)
  assert.equal(thread(threadId).messages.at(-1).text, longA)

  // 2. completed (long) -> compressed, message.text='', snapshot text=null, stepOutput exact.
  emit({ detail: longA, status: 'completed', exitCode: 0 })
  const row2 = inspectRow(stepId)
  assert.equal(row2.text, '')
  assert.ok(row2.detailZstd instanceof Uint8Array && row2.detailZstd.byteLength < Buffer.byteLength(longA, 'utf8'))
  assert.equal(thread(threadId).messages.at(-1).text, null)
  assert.equal(request('stepOutput', { threadId, messageId: stepId }).text, longA)

  // 3. completed (short) -> clears BLOB and restores plaintext inline.
  emit({ detail: short, status: 'completed' })
  assert.equal(inspectRow(stepId).detailZstd, null)
  assert.equal(inspectRow(stepId).text, short)
  assert.equal(thread(threadId).messages.at(-1).text, short)
  assert.equal(request('stepOutput', { threadId, messageId: stepId }).text, short)

  // 4. completed (longB with BOM/CJK) -> re-compressed cleanly.
  emit({ detail: longB, status: 'completed' })
  assert.equal(inspectRow(stepId).text, '')
  assert.ok(inspectRow(stepId).detailZstd instanceof Uint8Array)
  assert.equal(request('stepOutput', { threadId, messageId: stepId }).text, longB)

  // 5. completed (high-entropy long ASCII) -> net-smaller Zstd frame stays lazy and round-trips strictly.
  emit({ detail: uncomp, status: 'completed' })
  const row5 = inspectRow(stepId)
  assert.equal(row5.detailZstd !== null && row5.text !== '', false)
  if (row5.detailZstd) assert.ok(row5.detailZstd.byteLength < Buffer.byteLength(uncomp, 'utf8'))
  assert.equal(thread(threadId).messages.at(-1).text, null)
  assert.equal(request('stepOutput', { threadId, messageId: stepId }).text, uncomp)

  // 6. completed (emoji 1500 code points / 3000 UTF-16 units) -> inline, uncompressed.
  emit({ detail: emojiInline, status: 'completed' })
  assert.equal(inspectRow(stepId).detailZstd, null)
  assert.equal(thread(threadId).messages.at(-1).text, emojiInline)

  // 7. completed (longA) -> running (longB) -> clears BLOB immediately.
  emit({ detail: longA, status: 'completed' })
  assert.ok(inspectRow(stepId).detailZstd instanceof Uint8Array)
  emit({ detail: longB, status: 'running' })
  assert.equal(inspectRow(stepId).detailZstd, null)
  assert.equal(inspectRow(stepId).text, longB)

  // 8. completed (longA) -> kind='compaction' -> clears BLOB and stays inline.
  emit({ detail: longA, status: 'completed' })
  assert.ok(inspectRow(stepId).detailZstd instanceof Uint8Array)
  emit({ kind: 'compaction', detail: longA, status: 'completed' })
  assert.equal(inspectRow(stepId).detailZstd, null)
  assert.equal(thread(threadId).messages.at(-1).text, longA)

  // 9. Distinct ended long reasoning step compresses; long user/assistant stay uncompressed.
  call.onEvent({ type: 'step', id: 'r1', kind: 'reasoning', title: '分析', detail: longA, status: 'completed' })
  const reasoningId = thread(threadId).messages.at(-1).id
  assert.equal(inspectRow(reasoningId).text, '')
  assert.ok(inspectRow(reasoningId).detailZstd instanceof Uint8Array)
  call.onEvent({ type: 'delta', text: longB })
  const assistantId = thread(threadId).messages.at(-1).id
  assert.equal(inspectRow(assistantId).detailZstd, null)
  assert.equal(inspectRow(assistantId).text, longB)

  // 10. Orphan running long step compresses atomically when turn finishes.
  call.onEvent({ type: 'step', id: 'orphan', kind: 'tool', title: '未结束工具', detail: longA, status: 'running' })
  const orphanId = thread(threadId).messages.at(-1).id
  assert.equal(inspectRow(orphanId).detailZstd, null)
  await finish(call)
  assert.equal(inspectRow(orphanId).status, 'failed')
  assert.equal(inspectRow(orphanId).text, '')
  assert.ok(inspectRow(orphanId).detailZstd instanceof Uint8Array)
  assert.equal(request('stepOutput', { threadId, messageId: orphanId }).text, longA)

  await reopen()
  assert.equal(request('stepOutput', { threadId, messageId: reasoningId }).text, longA)
  assert.equal(request('stepOutput', { threadId, messageId: orphanId }).text, longA)
  assert.equal(thread(threadId).messages.find(m => m.id === reasoningId).text, null)
  assert.equal(thread(threadId).messages.find(m => m.id === orphanId).text, null)
})

test('后台长步骤在保留期保持明文运行态，收尾时原子压缩', async t => {
  const { request, create, start, finish, reopen, inspectRow } = fixture(t, { backgroundEnabled: true })
  const threadId = create()
  const { call } = await start(threadId, '后台运行')
  const body = 'BG-OUT '.repeat(1200)
  call.onEvent({ type: 'step', id: 'bg1', kind: 'command', backgroundKind: 'command', title: '命令', summary: 'long', detail: body, status: 'running' })
  const bgId = request('snapshot').state.threads.find(x => x.id === threadId).messages.at(-1).id
  await finish(call, 'completed')
  assert.equal(inspectRow(bgId).status, 'running')
  assert.equal(inspectRow(bgId).detailZstd, null)
  assert.equal(request('stepOutput', { threadId, messageId: bgId }).text, body)
  await reopen()
  const settled = inspectRow(bgId)
  assert.equal(settled.status, 'cancelled')
  assert.equal(settled.text, '')
  assert.ok(settled.detailZstd instanceof Uint8Array)
  assert.equal(request('stepOutput', { threadId, messageId: bgId }).text, body)
})

test('v54 升级可重入且不做全库改写；旧记录、新记录、分叉删除、跨会话隔离与损坏报错安全', async t => {
  const { request, create, thread, start, finish, reopen, dbFile, inspectRow } = fixture(t)
  const owner = create()
  const other = create()
  const { call } = await start(owner, '初始问题')
  const legacyBody = 'LEGACY-LOG '.repeat(1000)
  const compressedBody = 'NEW-LOG '.repeat(1000)
  call.onEvent({ type: 'step', id: 'leg', kind: 'command', title: '旧命令', detail: legacyBody, status: 'completed' })
  call.onEvent({ type: 'step', id: 'cmp', kind: 'command', title: '新命令', detail: compressedBody, status: 'completed' })
  call.onEvent({ type: 'delta', text: '答复完成' })
  await finish(call)
  const msgs = thread(owner).messages
  const legId = msgs[1].id, cmpId = msgs[2].id, answerId = msgs[3].id
  const forkId = request('forkThread', { threadId: owner, messageId: answerId }).threadId

  // Downgrade to v54 with plaintext legacy step, then verify migration skips rewriting existing rows.
  await reopen(db => {
    db.prepare('UPDATE message SET text=? WHERE id=?').run(legacyBody, legId)
    db.prepare('UPDATE message SET text=? WHERE id=?').run(compressedBody, cmpId)
    db.exec('ALTER TABLE stepInfo DROP COLUMN detailZstd; PRAGMA user_version=54')
  })
  assert.equal(inspectRow(legId).detailZstd, null)
  assert.equal(inspectRow(legId).text, legacyBody)
  assert.equal(inspectRow(cmpId).detailZstd, null)
  assert.equal(inspectRow(cmpId).text, compressedBody)
  assert.equal(request('stepOutput', { threadId: owner, messageId: legId }).text, legacyBody)

  // Re-entrant upgrade: column already exists while user_version is still 54.
  await reopen('PRAGMA user_version=54')
  assert.equal(request('stepOutput', { threadId: owner, messageId: legId }).text, legacyBody)
  const dbCheck = new DatabaseSync(dbFile, { readOnly: true })
  assert.equal(dbCheck.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  dbCheck.close()

  // New step written after v55 upgrade IS compressed, and fork/isolation/delete all hold.
  const turn2 = await start(owner, '第二轮')
  turn2.call.onEvent({ type: 'step', id: 'post', kind: 'command', title: '升级后命令', detail: compressedBody, status: 'completed' })
  turn2.call.onEvent({ type: 'delta', text: '第二轮答复' })
  await finish(turn2.call)
  const postId = thread(owner).messages.at(-2).id
  assert.equal(inspectRow(postId).text, '')
  assert.ok(inspectRow(postId).detailZstd instanceof Uint8Array)

  // Cross-session isolation: unrelated thread cannot read owner's compressed step.
  request('stepOutput', { threadId: other, messageId: postId }, false)

  // Fork inherits original step; deleting owner preserves fork's compressed step across reopen.
  const secondFork = request('forkThread', { threadId: owner, messageId: thread(owner).messages.at(-1).id }).threadId
  request('deleteThread', { threadId: owner })
  request('deleteThread', { threadId: forkId })
  await reopen()
  assert.equal(request('stepOutput', { threadId: secondFork, messageId: postId }).text, compressedBody)
  assert.equal(thread(secondFork).messages.find(m => m.id === postId).text, null)

  // External corruption returns safe error without leaking zlib internals or serving stale plaintext.
  const ext = new DatabaseSync(dbFile)
  try {
    const cur = ext.prepare('SELECT detailZstd FROM stepInfo WHERE messageId=?').get(postId).detailZstd
    const bad = new Uint8Array(cur)
    bad[bad.length - 1] ^= 0xff
    ext.prepare('UPDATE stepInfo SET detailZstd=? WHERE messageId=?').run(bad, postId)
  } finally { ext.close() }
  const corruptRes = request('stepOutput', { threadId: secondFork, messageId: postId }, false)
  assert.equal(corruptRes.error, '步骤内容已损坏，无法读取。')
  assert.doesNotMatch(corruptRes.error, /zstd|zlib|buffer|sql/i)
  assert.equal(thread(secondFork).messages.find(m => m.id === postId).text, null)

  // External restoration invalidates historyCache cleanly.
  const ext2 = new DatabaseSync(dbFile)
  try {
    ext2.prepare('UPDATE stepInfo SET detailZstd=NULL WHERE messageId=?').run(postId)
    ext2.prepare('UPDATE message SET text=? WHERE id=?').run('restored-short', postId)
  } finally { ext2.close() }
  assert.equal(thread(secondFork).messages.find(m => m.id === postId).text, 'restored-short')
  assert.equal(request('stepOutput', { threadId: secondFork, messageId: postId }).text, 'restored-short')

  // External dual-storage violation is rejected safely.
  const ext3 = new DatabaseSync(dbFile)
  try {
    ext3.prepare('UPDATE stepInfo SET detailZstd=? WHERE messageId=?').run(encodeStepBody(compressedBody, 'command', 'completed', limits).detailZstd, postId)
    ext3.prepare('UPDATE message SET text=? WHERE id=?').run('stale-plaintext', postId)
  } finally { ext3.close() }
  assert.equal(request('stepOutput', { threadId: secondFork, messageId: postId }, false).error, '步骤内容已损坏，无法读取。')
  assert.equal(thread(secondFork).messages.find(m => m.id === postId).text, null)
})

test('随机可复现属性测试：纯编解码 500 组 + 工作台 180 步多会话/分叉/切换等价', async t => {
  const rng = makeRng(0x55C0DEC)
  const kinds = ['command', 'tool', 'read', 'reasoning', 'compaction', 'agent']
  const statuses = ['running', 'completed', 'failed', 'cancelled', 'unknown']
  const chunks = ['ascii-log=ok ', '中文输出😀 ', '\uFEFF头\n', 'LINE\t12345\n']

  for (let i = 0; i < 500; i++) {
    const mode = rng.nextInt(5)
    let text
    if (mode === 0) text = ''
    else if (mode === 1) text = randomAscii(i + 1, 2040 + rng.nextInt(1500))
    else if (mode === 2) text = '😀'.repeat(2045 + rng.nextInt(12))
    else {
      const target = 2040 + rng.nextInt(10000)
      const c = rng.pick(chunks)
      text = c.repeat(Math.ceil(target / c.length)).slice(0, target).toWellFormed()
    }
    const kind = rng.pick(kinds)
    const status = rng.pick(statuses)
    const enc = encodeStepBody(text, kind, status, limits)
    if (enc.detailZstd !== null) {
      assert.equal(enc.text, '')
      assert.ok(enc.detailZstd.byteLength < Buffer.byteLength(text, 'utf8'))
      assert.ok(isLazyStepText(text, limits.inlineStepChars))
      assert.notEqual(status, 'running')
      assert.ok(kind !== 'compaction' && kind !== 'agent')
    } else {
      assert.equal(enc.text, text)
    }
    const dec = decodeStepBody({ text: enc.text, kind, status, detailZstd: enc.detailZstd }, limits)
    assert.equal(dec, text)
  }

  // Stateful workbench equivalence against an in-memory reference model.
  const { request, create, thread, start, finish, inspectRow } = fixture(t)
  const threads = [create('codex'), create('codex')]
  const model = new Map() // stepMessageId -> { ownerThreads: Set, text, kind, status }
  const activeSteps = [] // { threadId, call, key, messageId }

  let curTurn = await start(threads[0], 'prop-0')
  let activeThread = threads[0]
  for (let step = 0; step < 180; step++) {
    const op = rng.nextInt(10)
    if (op === 0 && activeSteps.length > 0) {
      const target = rng.pick(activeSteps)
      if (target.threadId !== activeThread) continue
      const kind = rng.pick(kinds)
      const status = rng.pick(statuses)
      const shape = rng.nextInt(4)
      const detail = shape === 0 ? 's-' + step
        : shape === 1 ? '😀'.repeat(1500)
          : shape === 2 ? randomAscii(step + 99, 2400)
            : ('\uFEFFprop-' + step + '-中文😀\n').repeat(300 + rng.nextInt(150))
      target.call.onEvent({ type: 'step', id: target.key, kind, title: 'cmd', detail, status })
      const entry = model.get(target.messageId)
      Object.assign(entry, { text: detail, kind, status })
    } else if (op === 1) {
      const key = 'k-' + step
      const kind = rng.pick(kinds)
      const status = rng.pick(statuses)
      const detail = rng.nextInt(2) === 0 ? 'short-' + step : ('log-' + (step % 5) + '中😀\n').repeat(500)
      curTurn.call.onEvent({ type: 'step', id: key, kind, title: 'step-' + step, detail, status })
      const id = thread(activeThread).messages.at(-1).id
      activeSteps.push({ threadId: activeThread, call: curTurn.call, key, messageId: id })
      model.set(id, { text: detail, kind, status, owner: activeThread })
    } else if (op === 2 && activeSteps.length > 0) {
      const target = rng.pick(activeSteps)
      const entry = model.get(target.messageId)
      const row = inspectRow(target.messageId)
      assert.equal(row.detailZstd !== null && row.text !== '', false)
      const snapMsg = thread(target.threadId).messages.find(m => m.id === target.messageId)
      if (snapMsg) {
        const expectedLazy = entry.kind !== 'agent' && entry.kind !== 'compaction' && entry.status !== 'running' && isLazyStepText(entry.text, limits.inlineStepChars)
        assert.equal(snapMsg.text, entry.kind === 'agent' ? '' : expectedLazy ? null : entry.text)
      }
      if (entry.kind !== 'agent' && (entry.status !== 'running')) {
        assert.equal(request('stepOutput', { threadId: target.threadId, messageId: target.messageId }).text, entry.text)
        const otherId = threads.find(id => id !== target.threadId)
        if (otherId) request('stepOutput', { threadId: otherId, messageId: target.messageId }, false)
      }
    } else if (op === 3) {
      curTurn.call.onEvent({ type: 'delta', text: 'ans-' + step })
      await finish(curTurn.call)
      for (const s of activeSteps) {
        if (s.threadId === activeThread) {
          const entry = model.get(s.messageId)
          if (entry.status === 'running') entry.status = entry.kind === 'compaction' ? 'completed' : 'failed'
        }
      }
      activeSteps.length = 0
      activeThread = rng.pick(threads)
      curTurn = await start(activeThread, 'prop-' + step)
    }
  }
  await finish(curTurn.call)
  for (const [id, entry] of model) {
    if (entry.status === 'running') entry.status = entry.kind === 'compaction' ? 'completed' : 'failed'
    const row = inspectRow(id)
    assert.equal(row.detailZstd !== null && row.text !== '', false)
    if (entry.kind !== 'agent') {
      assert.equal(request('stepOutput', { threadId: entry.owner, messageId: id }).text, entry.text)
    }
  }
})
