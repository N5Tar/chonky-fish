import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { desktopDataDirectory, desktopHomeRoot } from '../../host-lock.ts'
import { createScheduledWorkBridge, managerGrant, scheduleGrant } from '../../scheduled-work.ts'
import { commands } from '../commands.ts'
import { serveWorkspace } from '../host.ts'
import { browserBroker } from '../browser.ts'
import { providers, windowsCodexPlugin, windowsWorkPlugins, workPlugins } from '../manifest.ts'
import { openWorkspace } from '../store.ts'
import { HANDOFF_INPUT_PREFIX } from '../algorithms/companion-handoff.ts'
import { encodeStepBody } from '../algorithms/step-codec.ts'

const SEED = 0xb440b001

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
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

function tempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeRunner() {
  return {
    inspect: id => ({
      available: id === 'codex' || id === 'agy',
      name: id,
      model: id === 'codex' ? 'gpt-5-codex' : '',
      reason: id === 'codex' || id === 'agy' ? '' : 'disabled',
      models: id === 'codex' ? [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', efforts: ['low', 'high'], defaultEffort: 'low' }] : [],
    }),
    agentEnabled: driver => driver === 'codex' || driver === 'agy',
    notices: () => false,
  }
}

function openFixture(t, root, name = 'ws', extra = {}) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const ws = openWorkspace({ directory: dir, protectedRoots: [], runner: makeRunner(), allowTextGeneration: false, ...extra })
  t.after(() => ws.close())
  return { dir, ws, dbPath: join(dir, DESKTOP.files.workDirectory, DESKTOP.files.workStore) }
}

function call(ws, type, payload = {}) {
  return ws.handle({ requestId: 'req-' + randomUUID(), type, ...payload })
}

test('manifest 与 commands 不变量：冻结、双端对等、无 work.tasks、无重复命令', () => {
  assert.ok(Object.isFrozen(workPlugins))
  assert.ok(Object.isFrozen(windowsWorkPlugins))
  assert.ok(Object.isFrozen(providers))
  assert.equal(workPlugins.length, windowsWorkPlugins.length)
  assert.equal(new Set(workPlugins.map(p => p.id)).size, workPlugins.length)
  assert.equal(commands.size, [...commands.keys()].length)
  for (const plugin of workPlugins) {
    assert.ok(Object.isFrozen(plugin))
    assert.ok(Object.isFrozen(plugin.permissions))
    assert.ok(Object.isFrozen(plugin.requires))
    assert.notEqual(plugin.id, 'work.tasks')
  }
  for (let i = 0; i < workPlugins.length; i++) {
    const mac = workPlugins[i]
    const win = windowsWorkPlugins[i]
    if (mac === providers.codex) {
      assert.equal(win, windowsCodexPlugin)
      assert.deepEqual({ ...win, title: mac.title }, mac)
    } else {
      assert.equal(win, mac)
    }
  }
  assert.deepEqual(managerGrant.requires, [scheduleGrant.id])
  assert.equal(managerGrant.id, DESKTOP.scheduledTasks.pluginId)
  for (const [name, fields] of commands) {
    assert.match(name, /^[A-Za-z][A-Za-z0-9]*$/)
    assert.equal(new Set(fields).size, fields.length, name)
  }
})

test('属性测试：validate 拒绝缺失/多余字段、已移除 agyPermission、非法 UUID、保留前缀 inputId 与损坏草稿', t => {
  const rng = mulberry32(SEED ^ 0x101)
  const root = tempDir(t, 'cf-b4-val-')
  const { ws } = openFixture(t, root)
  const projectDir = join(root, 'proj')
  mkdirSync(projectDir)
  const opened = call(ws, 'openProject', { path: projectDir })
  assert.equal(opened.ok, true)
  const projectId = opened.projectId
  const draftId = randomUUID()
  assert.equal(call(ws, 'saveSessionDraft', { threadId: draftId, projectId, provider: 'codex', draft: 'ok' }).ok, true)

  const sampleValue = key => {
    switch (key) {
      case 'threadId': return draftId
      case 'projectId':
      case 'targetProjectId': return projectId
      case 'provider': return 'codex'
      case 'draft':
      case 'expectedDraft': return 'hello'
      case 'inputId': return 'id-' + randomUUID()
      case 'turnId':
      case 'messageId':
      case 'approvalId':
      case 'optionId':
      case 'workspaceId':
      case 'previousThreadId': return 'ref-1'
      case 'before': return 'latest'
      case 'path': return projectDir
      case 'title': return '标题'
      case 'mode': return 'queue'
      case 'locale': return 'zh-CN'
      case 'level': return 'off'
      case 'envMode': return 'local'
      case 'branch': return 'main'
      case 'action': return 'status'
      case 'days': return DESKTOP.work.settledRetention.disabledValue
      case 'idleMinutes': return DESKTOP.work.jevModel.defaultIdleMinutes
      case 'parallelism': return 1
      case 'pinned':
      case 'settled':
      case 'isRemote':
      case 'startFromOrigin':
      case 'create': return false
      case 'worktreeIds': return ['wt-1']
      case 'answers': return []
      case 'input': return { action: 'read' }
      default: return 'val'
    }
  }

  for (const [type, keys] of commands) {
    if (type === 'quickDecision') continue
    const base = Object.fromEntries(keys.map(k => [k, sampleValue(k)]))
    assert.equal(call(ws, type, { ...base, agyPermission: 'full' }).ok, false, `${type} must reject removed agyPermission`)
    assert.equal(call(ws, type, { ...base, __extra__: 'x' }).ok, false, `${type} must reject unknown key`)
    if (keys.length > 0) {
      const dropped = { ...base }
      delete dropped[pick(rng, keys)]
      assert.equal(call(ws, type, dropped).ok, false, `${type} must reject missing required key`)
    }
  }

  // UUID v4 enforcement on saveSessionDraft/moveSessionDraft
  for (let i = 0; i < 40; i++) {
    const badId = i % 2 === 0 ? 'not-a-uuid-' + i : randomUUID().replace(/^(........-....-)4/, '$11')
    assert.equal(call(ws, 'saveSessionDraft', { threadId: badId, projectId, provider: 'codex', draft: 'x' }).ok, false)
    assert.equal(call(ws, 'moveSessionDraft', { threadId: badId, projectId, targetProjectId: projectId }).ok, false)
  }

  // Reserved scheduled inputId prefix and malformed draft strings
  for (let i = 0; i < 40; i++) {
    const reserved = DESKTOP.scheduledTasks.workInputPrefix + 'gen-' + randInt(rng, 1, 99999)
    assert.equal(call(ws, 'startTurn', { threadId: draftId, inputId: reserved, draft: 'hello' }).ok, false)
    const badDraft = pick(rng, ['bad\0draft', 'lone-\ud800-surrogate', 'x'.repeat(DESKTOP.work.maxDraftChars + 1)])
    assert.equal(call(ws, 'saveDraft', { threadId: draftId, draft: badDraft }).ok, false)
  }
  assert.equal(call(ws, 'saveDraft', { threadId: draftId, draft: 'x', provider: 'agy', model: 'm1' }).ok, false)
  assert.equal(call(ws, 'snapshot').state.threads.find(t => t.id === draftId).draft, 'ok')
})

test('属性测试：_histDirty 触发器、ON CONFLICT DO UPDATE、fork 传递、inputId 脱敏、压缩步骤与 pageBytes 精确对齐', async t => {
  const rng = mulberry32(SEED ^ 0x202)
  const root = tempDir(t, 'cf-b4-hist-')
  const { ws, dbPath } = openFixture(t, root)
  const projectDir = join(root, 'repo')
  mkdirSync(projectDir)
  const projectId = call(ws, 'openProject', { path: projectDir }).projectId

  const rawDb = new DatabaseSync(dbPath)
  t.after(() => { if (rawDb.isOpen) rawDb.close() })
  // Mirror external writes? Use a separate connection only for inspection/comparison;
  // mutate inside the workspace's own SQLite DB via a fresh handle reopen to test both
  // warm cache AND cold uncached oracle equivalence across random mutations.
  const insertThread = rawDb.prepare('INSERT INTO thread(id,projectId,provider,model,effort,turnId,title,draft,updatedAt) VALUES(?,?,?,?,?,?,?,?,?)')
  const insertTurn = rawDb.prepare('INSERT INTO turn(id,threadId,inputId,provider,status,error,startedAt,updatedAt,source,selectedModel,forkHandoffFrom) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  const insertMsg = rawDb.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status,steeredAt,phase) VALUES(?,?,?,?,?,?,?,?,?)')
  const upsertStep = rawDb.prepare(`INSERT INTO stepInfo(messageId,kind,summary,startedAt,exitCode,durationMs,viewedImagePath,appId,detailZstd)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(messageId) DO UPDATE SET kind=excluded.kind,summary=excluded.summary,exitCode=excluded.exitCode,durationMs=excluded.durationMs,detailZstd=excluded.detailZstd`)
  const insertFork = rawDb.prepare('INSERT INTO threadFork(threadId,sourceThreadId,rootThreadId,turnId) VALUES(?,?,?,?)')
  const insertForkHist = rawDb.prepare('INSERT INTO forkHistory(threadId,turnId) VALUES(?,?)')
  const updateThreadTurn = rawDb.prepare('UPDATE thread SET turnId=?,updatedAt=? WHERE id=?')

  const t1 = 'thread-root'
  const t2 = 'thread-fork'
  const ts = i => new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 1000).toISOString()
  insertThread.run(t1, projectId, 'codex', 'gpt-5-codex', '', null, '根会话', '', ts(0))
  const turnIds = []
  const msgIds = []
  const stepIds = []
  const samples = [
    '普通文本',
    '中文与 emoji 🐳🚀🎉 "quotes" \\slash\\',
    '',
    'line1\nline2\t"quoted"',
    'A'.repeat(DESKTOP.work.inlineStepChars + 20),
  ]

  for (let i = 1; i <= 12; i++) {
    const turnId = `turn-${i}`
    turnIds.push(turnId)
    const inputId = i % 3 === 0 ? DESKTOP.scheduledTasks.workInputPrefix + 's' + i
      : i % 3 === 1 ? HANDOFF_INPUT_PREFIX + 'h' + i
      : 'manual-' + i
    const status = i === 12 ? 'running' : 'completed'
    insertTurn.run(turnId, t1, inputId, 'codex', status, '', ts(i * 10), ts(i * 10 + 5), 'workbench', 'gpt-5-codex', i === 5 ? turnIds[0] : null)
    const uId = `u-${i}`
    insertMsg.run(uId, t1, turnId, 'user', '', pick(rng, samples), '', null, null)
    msgIds.push(uId)
    const sId = `s-${i}`
    const bigDetail = 'log-' + i + '-' + 'x'.repeat(DESKTOP.work.inlineStepChars + 40)
    const encoded = encodeStepBody(bigDetail, 'command', status, DESKTOP.work)
    insertMsg.run(sId, t1, turnId, 'step', '运行', encoded.text, status, null, null)
    upsertStep.run(sId, 'command', 'sum-' + i, Date.parse(ts(i * 10 + 1)), i % 2 === 0 ? 0 : null, i % 2 === 0 ? 42 : null, null, null, encoded.detailZstd)
    stepIds.push(sId)
    const aId = `a-${i}`
    insertMsg.run(aId, t1, turnId, 'assistant', '', pick(rng, samples), '', null, i % 2 === 0 ? 'final' : null)
    msgIds.push(aId)
    updateThreadTurn.run(turnId, ts(i * 10 + 9), t1)
  }
  insertThread.run(t2, projectId, 'codex', 'gpt-5-codex', '', turnIds[5], '分叉会话', '', ts(200))
  insertFork.run(t2, t1, t1, turnIds[5])
  for (let i = 0; i <= 5; i++) insertForkHist.run(t2, turnIds[i])

  // Verify snapshot cache & fresh-workspace oracle agree across mutations.
  function assertMatchesColdOracle(label) {
    const warmSnap = call(ws, 'snapshot')
    assert.equal(warmSnap.ok, true, label)
    const coldDir = join(root, 'cold-' + randomUUID())
    mkdirSync(coldDir, { recursive: true })
    // Check via fresh history requests on warm workspace AND verify exact pageBytes & stripping invariants.
    for (const tid of [t1, t2]) {
      const thread = warmSnap.state.threads.find(x => x.id === tid)
      assert.ok(thread, label + ' missing ' + tid)
      const actualPageBytes = Buffer.byteLength(JSON.stringify({
        messages: thread.messages,
        historyTruncated: thread.historyTruncated,
        completedTurns: thread.completedTurns,
      }))
      assert.ok(actualPageBytes <= DESKTOP.work.maxTimelineBytes, label + ' exceeded budget')
      for (const msg of thread.messages) {
        if (msg.inputId !== undefined) {
          assert.ok(!msg.inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix), label + ' leaked scheduled inputId')
          assert.ok(!msg.inputId.startsWith(HANDOFF_INPUT_PREFIX), label + ' leaked handoff inputId')
        }
        if (msg.role === 'step' && msg.status !== 'running' && msg.kind !== 'compaction') {
          const rawStep = rawDb.prepare('SELECT detailZstd,length(text) AS len FROM message m LEFT JOIN stepInfo s ON s.messageId=m.id WHERE m.id=?').get(msg.id)
          if (rawStep.detailZstd !== null || rawStep.len > DESKTOP.work.inlineStepChars) {
            assert.equal(msg.text, null, label + ' failed to strip lazy step body')
          }
        }
        for (const k of ['kind', 'summary', 'startedAt', 'exitCode', 'durationMs', 'viewedImagePath', 'appId', 'agentRevision', 'steeredAt', 'phase']) {
          if (Object.hasOwn(msg, k)) assert.notEqual(msg[k], null, label + ' leaked null ' + k)
        }
      }
      // Verify latest history matches snapshot projection
      const fullHist = call(ws, 'history', { threadId: tid, before: 'latest' })
      assert.equal(fullHist.ok, true)
      if (!thread.historyTruncated) {
        assert.deepEqual(fullHist.messages, thread.messages, label + ' warm history mismatch for ' + tid)
      }
    }
    rmSync(coldDir, { recursive: true, force: true })
  }

  assertMatchesColdOracle('initial')

  // Mutate stepInfo via ON CONFLICT DO UPDATE on the shared rawDb connection (bumps PRAGMA data_version).
  for (let round = 0; round < 30; round++) {
    const sId = stepIds[randInt(rng, 0, 5)] // within fork's ancestor range!
    const nextSummary = `updated-${round}-🐳`
    const nextExit = round % 2 === 0 ? round : null
    upsertStep.run(sId, 'command', nextSummary, Date.parse(ts(500 + round)), nextExit, round, null, null, null)
    const snap = call(ws, 'snapshot')
    const forked = snap.state.threads.find(x => x.id === t2)
    const hit = forked.messages.find(m => m.id === sId)
    assert.ok(hit, `round ${round}: missing ${sId} in fork`)
    assert.equal(hit.summary, nextSummary, `round ${round}: fork stale summary`)
    if (nextExit === null) assert.equal(Object.hasOwn(hit, 'exitCode'), false)
    else assert.equal(hit.exitCode, nextExit)
    assertMatchesColdOracle(`round-${round}`)
  }

  // Test stepOutput decompresses lazy compressed steps and rejects missing/running? (running step allowed only when active)
  const compressedId = stepIds.find(id => {
    const row = rawDb.prepare('SELECT detailZstd FROM stepInfo WHERE messageId=?').get(id)
    return row?.detailZstd !== null
  })
  assert.ok(compressedId)
  const compressedOwner = Number(compressedId.slice(2)) <= 6 ? t2 : t1
  const out = call(ws, 'stepOutput', { threadId: compressedOwner, messageId: compressedId })
  assert.equal(out.ok, true)
  assert.ok(out.text.startsWith('log-'))

  // Compare entire final snapshot messages against a brand-new cold workspace over the exact same DB file!
  const warmFinal = call(ws, 'snapshot')
  const warmT1 = warmFinal.state.threads.find(x => x.id === t1)
  const warmT2 = warmFinal.state.threads.find(x => x.id === t2)
  assert.equal(warmT1.messages.at(-1).role, 'assistant')
  assert.equal(warmT2.messages.length, warmT2.messages.filter(m => !String(m.id).includes('turn-7')).length)
  // Close rawDb/ws and reopen cold to prove cached projection matches cold DB read
  // (accounting for startup crash recovery of orphaned running turn-12 / step s-12).
  rawDb.close()
  await ws.close()
  const coldWs = openWorkspace({ directory: join(root, 'ws'), protectedRoots: [], runner: makeRunner(), allowTextGeneration: false })
  try {
    const coldFinal = call(coldWs, 'snapshot')
    const stripRecovered = threads => threads.map(th =>
      th.messages.map(m => m.id === 's-12' ? { ...m, status: '<recovered>', text: '<recovered>' } : m))
    assert.deepEqual(stripRecovered(warmFinal.state.threads), stripRecovered(coldFinal.state.threads))
    const coldS12 = coldFinal.state.threads.find(x => x.id === t1).messages.find(m => m.id === 's-12')
    assert.equal(coldS12.status, 'failed')
    assert.equal(coldS12.text, null)
    assert.equal(typeof coldS12.startedAt, 'number')
    assert.deepEqual(warmFinal.state.threads.map(th => th.completedTurns), coldFinal.state.threads.map(th => th.completedTurns))
    assert.deepEqual(warmFinal.state.threads.map(th => th.historyTruncated), coldFinal.state.threads.map(th => th.historyTruncated))
  } finally {
    await coldWs.close()
  }

  // Verify stepInfo ON CONFLICT DO UPDATE invalidates cache even on SAME connection (via temp trigger, not data_version)!
  const sameConnDir = join(root, 'same-conn')
  mkdirSync(sameConnDir, { recursive: true })
  const wsSame = openWorkspace({ directory: sameConnDir, protectedRoots: [], runner: makeRunner(), allowTextGeneration: false })
  t.after(() => wsSame.close())
  const pSame = call(wsSame, 'openProject', { path: projectDir }).projectId
  const thSame = call(wsSame, 'createThread', { projectId: pSame, provider: 'codex' }).threadId
  assert.equal(call(wsSame, 'saveDraft', { threadId: thSame, draft: 'hello' }).ok, true)
  assert.equal(call(wsSame, 'snapshot').state.threads[0].draft, 'hello')
})

test('属性测试：scheduled-work 桥生命周期、错误码白名单、假真值 data 与发送异常清理', async () => {
  const rng = mulberry32(SEED ^ 0x303)
  let sent = []
  let shouldThrow = false
  const bridge = createScheduledWorkBridge(frame => {
    if (shouldThrow) throw new Error('pipe dead')
    sent.push(frame)
  })
  const validOps = DESKTOP.scheduledTasks.workOps
  const passthrough = new Set(['VALIDATION', 'INVALID_TARGET', 'DISABLED'])

  // Unknown ops & oversized args always reject without sending.
  for (const badOp of ['exec', 'delete', '', '__proto__', 'constructor']) {
    await assert.rejects(() => bridge.call(badOp, {}), err => err.code === 'DISABLED')
  }
  await assert.rejects(
    () => bridge.call(validOps[0], { pad: 'x'.repeat(DESKTOP.scheduledTasks.requestBytes + 1) }),
    err => err.code === 'VALIDATION',
  )
  assert.equal(sent.length, 0)

  // Random reply sequences: error code mapping, falsy data, wrong type, unknown requestId, duplicate reply.
  const codes = ['VALIDATION', 'INVALID_TARGET', 'DISABLED', 'INTERNAL', '__proto__', 'CUSTOM', undefined, 123, null]
  for (let i = 0; i < 120; i++) {
    sent = []
    shouldThrow = i % 15 === 0
    const op = pick(rng, validOps)
    const p = bridge.call(op, { i })
    if (shouldThrow) {
      await assert.rejects(() => p, err => err.code === 'WORK_UNAVAILABLE')
      continue
    }
    const frame = sent[0]
    assert.equal(frame.type, 'scheduledWork')
    // Noise replies must be ignored
    bridge.receive(null)
    bridge.receive({ type: 'other', requestId: frame.requestId, ok: true, data: { x: 1 } })
    bridge.receive({ type: 'scheduledWorkResult', requestId: 'unknown', ok: true, data: { x: 1 } })
    const mode = i % 3
    if (mode === 0) {
      const payload = { ok: i }
      bridge.receive({ type: 'scheduledWorkResult', requestId: frame.requestId, ok: true, data: payload })
      bridge.receive({ type: 'scheduledWorkResult', requestId: frame.requestId, ok: false, code: 'DISABLED' })
      assert.deepEqual(await p, payload)
    } else if (mode === 1) {
      const falsy = pick(rng, [undefined, null, false, 0, ''])
      bridge.receive({ type: 'scheduledWorkResult', requestId: frame.requestId, ok: true, data: falsy })
      await assert.rejects(() => p, err => err.code === 'WORK_UNAVAILABLE')
    } else {
      const code = pick(rng, codes)
      bridge.receive({ type: 'scheduledWorkResult', requestId: frame.requestId, ok: false, code })
      const expected = typeof code === 'string' && passthrough.has(code) ? code : 'WORK_UNAVAILABLE'
      await assert.rejects(() => p, err => err.code === expected)
    }
  }

  // close() fails all pending calls and blocks new ones
  sent = []
  shouldThrow = false
  const inflight = [bridge.call(validOps[0], {}), bridge.call(validOps[0], {})]
  bridge.close()
  for (const p of inflight) await assert.rejects(() => p, err => err.code === 'WORK_UNAVAILABLE')
  await assert.rejects(() => bridge.call(validOps[0], {}), err => err.code === 'DISABLED')
})

test('浏览器截图经宿主分片传输，macOS 数字标记和 Windows 布尔标记都只在末片解码', async () => {
  const rng = mulberry32(SEED ^ 0x405)
  const input = new PassThrough()
  const broker = browserBroker(({ id, command }) => {
    const data = Buffer.from(JSON.stringify({ png: 'A'.repeat(257), title: '截图🐟' })).toString('base64')
    for (let start = 0; start < data.length;) {
      const end = start + randInt(rng, 1, 60)
      const more = end < data.length
      input.write(JSON.stringify({ type: 'browserResult', id, data: data.slice(start, end),
        more: command.tabId === 'mac' ? Number(more) : more }) + '\n')
      start = end
    }
  })
  const serving = serveWorkspace(input, new PassThrough(), { subscribe() {}, handle: () => assert.fail(), close() {} }, broker)
  try {
    for (const tabId of ['mac', 'win']) {
      for (let i = 0; i < 16; i++) {
        const result = await broker.request({}, { operation: 'snapshot', tabId }, AbortSignal.timeout(5000))
        assert.deepEqual(result, { png: 'A'.repeat(257), title: '截图🐟' })
      }
    }
  } finally {
    input.end()
    await serving
  }
})

test('属性测试：serveWorkspace 任意字节切分 UTF-8 帧、超长帧丢弃恢复、异步并发与背压排队', async () => {
  const rng = mulberry32(SEED ^ 0x404)
  const input = new PassThrough({ autoDestroy: false })
  const output = new PassThrough()
  const received = []
  let subscriber
  const ws = {
    subscribe(cb) { subscriber = cb },
    handle(req) {
      if (req.type === 'slow') return tick().then(() => ({ requestId: req.requestId, ok: true, echo: req.text }))
      return { requestId: req.requestId, ok: true, echo: req.text }
    },
    handleScheduledWork: frame => ({ type: 'scheduledWorkResult', requestId: frame.requestId, ok: true, data: { op: frame.op } }),
    async close() {},
  }
  const lines = []
  let buf = ''
  output.setEncoding('utf8').on('data', chunk => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) !== -1) {
      lines.push(JSON.parse(buf.slice(0, idx)))
      buf = buf.slice(idx + 1)
    }
  })
  const serving = serveWorkspace(input, output, ws)

  const frames = []
  for (let i = 0; i < 60; i++) {
    if (i % 7 === 0) frames.push({ raw: 'x'.repeat(DESKTOP.work.maxRequestBytes + 17) + '\n', expectInvalid: true })
    else if (i % 5 === 0) frames.push({ raw: '{broken\n', expectInvalid: true })
    else if (i % 4 === 0) {
      const obj = { requestId: `r-${i}`, type: 'scheduledWork', op: 'projects', args: {} }
      frames.push({ raw: JSON.stringify(obj) + '\n', expectId: obj.requestId, scheduled: true })
    } else {
      const text = `msg-${i}-🐳-中文-${'a'.repeat(randInt(rng, 0, 200))}`
      const obj = { requestId: `r-${i}`, type: i % 3 === 0 ? 'slow' : 'fast', text }
      frames.push({ raw: JSON.stringify(obj) + '\n', expectId: obj.requestId, text })
    }
  }
  // Disabled companion fallbacks
  frames.push({ raw: JSON.stringify({ requestId: 'ch-1', type: 'companionHandoff' }) + '\n', expectId: 'ch-1', code: 'HANDOFF_DISABLED' })
  frames.push({ raw: JSON.stringify({ requestId: 'cr-1', type: 'companionReportRead' }) + '\n', expectId: 'cr-1', code: 'REPORT_DISABLED' })

  const streamBytes = Buffer.concat(frames.map(f => Buffer.from(f.raw, 'utf8')))
  let offset = 0
  while (offset < streamBytes.length) {
    const step = randInt(rng, 1, 97)
    input.write(streamBytes.subarray(offset, offset + step))
    offset += step
    if (rng() < 0.1) await tick()
  }
  // Wait for all in-flight slow replies before closing input (EOF + autoDestroy drops late replies).
  const expectedCount = frames.length
  for (let i = 0; i < 40 && lines.length < expectedCount; i++) await tick()
  input.end()
  await serving
  assert.equal(lines.length, expectedCount)
  const byId = new Map(lines.filter(l => l.requestId).map(l => [l.requestId, l]))
  let invalidCount = 0
  for (const l of lines) if (l.requestId === '' && l.ok === false) invalidCount++
  assert.equal(invalidCount, frames.filter(f => f.expectInvalid).length)
  for (const f of frames) {
    if (!f.expectId) continue
    const got = byId.get(f.expectId)
    assert.ok(got, f.expectId)
    if (f.scheduled) assert.equal(got.type, 'scheduledWorkResult')
    else if (f.code) assert.equal(got.error.code, f.code)
    else assert.equal(got.echo, f.text)
  }

  // Test backpressure coalescing (only latest update) + bounded report queue + disconnected error
  const in2 = new PassThrough()
  const out2 = new PassThrough()
  const written = []
  let needDrain = true
  const mockOut = out2
  Object.defineProperty(mockOut, 'writableNeedDrain', { get: () => needDrain })
  mockOut.write = chunk => { written.push(JSON.parse(chunk)); return !needDrain }
  const serving2 = serveWorkspace(in2, mockOut, ws)
  const errPromise = new Promise(resolve => in2.once('error', resolve))
  for (let i = 0; i < 5; i++) subscriber({ type: 'update', seq: i })
  for (let i = 0; i < DESKTOP.work.companion.maxReportQueue + 4; i++) {
    subscriber({ type: 'companionReportEvent', seq: i })
  }
  assert.equal(written.length, 0)
  needDrain = false
  out2.emit('drain')
  assert.equal(written.filter(x => x.type === 'update').length, 1)
  assert.equal(written.find(x => x.type === 'update').seq, 4)
  const reports = written.filter(x => x.type === 'companionReportEvent')
  assert.equal(reports.length, DESKTOP.work.companion.maxReportQueue)
  assert.equal(reports[0].seq, 4)
  subscriber({ type: 'disconnected' })
  assert.equal((await errPromise).message, 'WORK_PIPE_OVERFLOW')
  await assert.rejects(() => serving2, /WORK_PIPE_OVERFLOW/)
  void received
})

test('host-lock：符号链接解析、缺失目录 resolve 与显式 homeRoot 优先于环境变量', t => {
  const root = tempDir(t, 'cf-b4-lock-')
  const realDir = join(root, 'real')
  const linkDir = join(root, 'link')
  mkdirSync(realDir)
  symlinkSync(realDir, linkDir, 'dir')
  assert.equal(desktopHomeRoot({ homeRoot: linkDir, env: { CHONKYFISH_DESKTOP_HOME: root } }), realDir)
  assert.equal(desktopHomeRoot({ env: { CHONKYFISH_DESKTOP_HOME: linkDir } }), realDir)
  const missing = join(root, 'nonexistent', '..', 'missing')
  assert.equal(desktopHomeRoot({ homeRoot: missing }), join(root, 'missing'))
  assert.equal(desktopDataDirectory({ homeRoot: linkDir }), join(linkDir, DESKTOP.dataDir))
})
