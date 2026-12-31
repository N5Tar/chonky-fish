import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as flushImmediate } from 'node:timers/promises'
import { DESKTOP, HOME_DIR } from '../../../../core/contracts/spec.ts'
import {
  STORAGE_CATEGORY_ORDER,
  aggregateStorageReport,
  buildSegmentedBar,
  buildStoragePlan,
  diskBytes,
  formatBytes,
  isSafeCacheFilename,
} from '../../storage/algorithms/usage.ts'
import { createStorageService } from '../../storage/service.ts'
import { scanStorage } from '../../storage/worker.ts'
import { decodeStepBody } from '../algorithms/step-codec.ts'
import { encodeDraft, decodeDraft } from '../algorithms/composer.ts'
import { expiredSettlement, isValidSettledRetentionDays, parseIsoTimestamp } from '../algorithms/settled-retention.ts'
import { evaluateCompactionPlan } from '../algorithms/storage-maintenance.ts'
import { openDatabase } from '../database.ts'
import { correctMessage, forkSource, forkThread, installHistoryViews } from '../forks.ts'
import { responseSource } from '../response-source.ts'
import { startSettledRetention } from '../settled-retention.ts'
import { resolveWorkStoragePaths } from '../storage-maintenance.ts'
import { timeline, titleOf } from '../timeline.ts'

const SEED = 0xB4570846

function makeRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    },
    int(max) {
      return Math.floor(this.next() * max)
    },
    pick(items) {
      return items[this.int(items.length)]
    },
    bool(p = 0.5) {
      return this.next() < p
    },
  }
}

function makeSandbox(t, prefix = 'cf-b4-prop-') {
  const base = realpathSync(tmpdir())
  const root = mkdtempSync(join(base, prefix))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

function installRetainForkTrigger(db) {
  db.exec(`
    DROP TRIGGER IF EXISTS temp.retain_fork_history;
    CREATE TEMP TRIGGER retain_fork_history BEFORE DELETE ON thread
    WHEN EXISTS(SELECT 1 FROM turn t JOIN forkHistory h ON h.turnId=t.id WHERE t.threadId=OLD.id)
    BEGIN
      UPDATE turn SET threadId=(SELECT threadId FROM forkHistory WHERE turnId=turn.id LIMIT 1)
        WHERE threadId=OLD.id AND EXISTS(SELECT 1 FROM forkHistory WHERE turnId=turn.id);
      UPDATE message SET threadId=(SELECT threadId FROM turn WHERE id=message.turnId)
        WHERE threadId=OLD.id AND EXISTS(SELECT 1 FROM forkHistory WHERE turnId=message.turnId);
      DELETE FROM forkHistory WHERE (threadId,turnId) IN (SELECT threadId,id FROM turn);
    END;
  `)
}

function oracleForkTitle(title) {
  const suffix = ' fork'
  return Array.from(title || '新会话').slice(0, DESKTOP.work.maxTitleChars - suffix.length).join('') + suffix
}

test('property: multi-level fork visibility, correction, parent deletion trigger, responseSource, and forkSource match oracle', t => {
  const root = makeSandbox(t, 'cf-b4-forks-')
  const opened = openDatabase(root)
  const { db } = opened
  installHistoryViews(db)
  installRetainForkTrigger(db)
  t.after(() => opened.close())

  const projDir = join(root, 'proj')
  mkdirSync(projDir)
  db.prepare('INSERT INTO project(id,name,path,device,inode,scratch) VALUES(?,?,?,?,?,0)').run('p1', 'P1', projDir, 'd1', 'i1')
  db.prepare('INSERT INTO project(id,name,path,device,inode,scratch) VALUES(?,?,?,?,?,1)').run('ps', 'Scratch', join(root, 'scratch'), 'd2', 'i2')

  const workspaces = { assertReady() {} }
  const rng = makeRng(SEED)

  // Independent oracle model
  const threads = new Map()
  const turns = new Map()
  const messages = new Map()
  let nextTurnNum = 0
  let nextMsgNum = 0

  function addThread(projectId = 'p1', provider = 'codex', title = '') {
    const id = randomUUID()
    const instanceId = provider === 'codex' && rng.bool(0.3) ? 'codex.alt' : null
    db.prepare('INSERT INTO thread(id,projectId,provider,instanceId,model,effort,title,updatedAt) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, projectId, provider, instanceId, 'm1', '', title, new Date().toISOString())
    db.prepare('INSERT INTO checkout(threadId,id,mode,branch,isRemote,startFromOrigin,path,device,inode,cleaned) VALUES(?,?,?,?,?,?,?,?,?,0)')
      .run(id, randomUUID(), 'local', 'main', 0, 0, projDir, 'd1', 'i1')
    const state = {
      id, projectId, scratch: projectId === 'ps', provider, instanceId,
      title, visibleTurnIds: [], turnId: null, fork: null, hasCheckout: true,
    }
    threads.set(id, state)
    return state
  }

  function addTurn(threadState, status, { legacy = false, withAgents = true, withNative = true, multiPart = true } = {}) {
    const turnId = `turn-${++nextTurnNum}`
    const ordinal = nextTurnNum
    const effProvider = threadState.instanceId || threadState.provider
    db.prepare('INSERT INTO turn(id,threadId,inputId,provider,instanceId,status,updatedAt,source) VALUES(?,?,?,?,?,?,?,?)')
      .run(turnId, threadState.id, `in-${turnId}`, threadState.provider, threadState.instanceId, status, new Date().toISOString(), 'workbench')
    const msgs = []
    const addMsg = (role, title, text, msgStatus) => {
      const id = `msg-${++nextMsgNum}`
      db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
        .run(id, threadState.id, turnId, role, title, text, msgStatus)
      const m = { id, seq: nextMsgNum, turnId, role, title, text, status: msgStatus, childId: null }
      msgs.push(m)
      messages.set(id, m)
      return m
    }
    const userMsg = addMsg('user', '', `question-${turnId}`, '')
    if (withAgents && rng.bool(0.5)) {
      const a1 = addMsg('agent', 'agent-A', '', 'completed')
      a1.childId = `child-${a1.id}`
      db.prepare('INSERT INTO agentThread(messageId,childId,revision,instanceId,model,avatar) VALUES(?,?,1,?,?,?)')
        .run(a1.id, a1.childId, effProvider, 'm1', '')
    }
    const openStatus = legacy ? '' : 'start'
    const openMsg = addMsg('assistant', '', `head-${turnId}`, openStatus)
    if (multiPart) {
      addMsg('assistant', '', `-cont1-${turnId}`, legacy ? '' : 'continuation')
      if (rng.bool(0.6)) addMsg('assistant', '', `-cont2-${turnId}`, legacy ? '' : 'continuation')
    }
    if (rng.bool(0.5)) {
      addMsg('step', 'tool', `step-${turnId}`, 'completed')
      if (rng.bool(0.5)) addMsg('user', '', `steer-${turnId}`, '')
      const lateAgent = addMsg('agent', 'agent-B', '', 'completed')
      lateAgent.childId = `child-${lateAgent.id}`
      db.prepare('INSERT INTO agentThread(messageId,childId,revision,instanceId,model,avatar) VALUES(?,?,1,?,?,?)')
        .run(lateAgent.id, lateAgent.childId, effProvider, 'm1', '')
      addMsg('assistant', '', `after-${turnId}`, 'start')
      addMsg('assistant', '', `-tail-${turnId}`, 'continuation')
    }
    let native = null
    if (withNative && threadState.provider === 'codex') {
      native = { sessionId: `sess-${turnId}`, nativeId: `nat-${turnId}`, cwd: projDir }
      db.prepare('INSERT INTO nativeTurn(turnId,sessionId,nativeId,cwd) VALUES(?,?,?,?)')
        .run(turnId, native.sessionId, native.nativeId, native.cwd)
    }
    db.prepare('UPDATE thread SET turnId=? WHERE id=?').run(turnId, threadState.id)
    threadState.turnId = turnId
    threadState.visibleTurnIds.push(turnId)
    const turn = { id: turnId, ordinal, status, provider: threadState.provider, instanceId: threadState.instanceId, msgs, native }
    turns.set(turnId, turn)
    return { turn, userMsg, openMsg }
  }

  function oracleResponseSource(threadState, messageId) {
    const visible = new Set(threadState.visibleTurnIds)
    const msg = messages.get(messageId)
    if (!msg || !visible.has(msg.turnId) || msg.role !== 'assistant' || msg.status === 'continuation') return null
    const turn = turns.get(msg.turnId)
    let text = msg.text
    for (const row of turn.msgs) {
      if (row.seq <= msg.seq) continue
      if (row.role !== 'assistant' || !(row.status === 'continuation' || (row.status === '' && msg.status === ''))) break
      text += row.text
    }
    let floor = 0
    for (const row of turn.msgs) {
      if (row.seq < msg.seq && row.role === 'user') floor = row.seq
    }
    const agents = turn.msgs
      .filter(row => row.childId && row.seq < msg.seq && row.seq > floor)
      .slice(0, DESKTOP.work.composer.replyAgents)
      .map(row => ({ title: row.title, childId: row.childId }))
    return { text, agents }
  }

  function assertOracleMatches(threadState) {
    const dbTurns = db.prepare('SELECT id FROM visibleTurn WHERE viewId=? ORDER BY ordinal').all(threadState.id).map(r => r.id)
    const expectedTurns = [...threadState.visibleTurnIds].sort((a, b) => turns.get(a).ordinal - turns.get(b).ordinal)
    assert.deepEqual(dbTurns, expectedTurns)
    for (const tid of expectedTurns) {
      for (const m of turns.get(tid).msgs) {
        if (m.role !== 'assistant' || m.status === 'continuation') continue
        assert.deepEqual(responseSource(db, threadState.id, m.id), oracleResponseSource(threadState, m.id))
      }
    }
    if (threadState.fork) {
      if (threadState.turnId === threadState.fork.turnId) {
        const ft = turns.get(threadState.fork.turnId)
        const eff = threadState.instanceId || threadState.provider
        const ftEff = ft.instanceId || ft.provider
        const match = ft.provider === 'codex' && ftEff === eff && ft.native && ft.native.cwd === projDir
        assert.deepEqual({ ...forkSource(db, threadState, projDir) }, match
          ? { sessionId: ft.native.sessionId, nativeId: ft.native.nativeId }
          : { sessionId: null, nativeId: null })
        assert.deepEqual({ ...forkSource(db, threadState, null) }, { sessionId: null, nativeId: null })
        assert.deepEqual({ ...forkSource(db, threadState, join(root, 'other')) }, { sessionId: null, nativeId: null })
      } else {
        assert.equal(forkSource(db, threadState, projDir), undefined)
      }
    }
  }

  const rootA = addThread('p1', 'codex', '😀'.repeat(DESKTOP.work.maxTitleChars + 5))
  const rootS = addThread('ps', 'agy', '')
  const unrelated = addThread('p1', 'codex', 'other')
  const { openMsg: unrelOpen } = addTurn(rootA, 'completed', { legacy: true })
  assert.throws(() => responseSource(db, unrelated.id, unrelOpen.id))
  addTurn(rootS, 'completed', { withNative: false })

  for (let step = 0; step < 180; step++) {
    const liveThreads = [...threads.values()]
    const op = rng.int(6)
    if (op <= 1) {
      const target = rng.pick(liveThreads)
      const status = rng.pick(['completed', 'completed', 'failed', 'cancelled', 'background', 'unknown'])
      addTurn(target, status, { legacy: rng.bool(0.25), multiPart: rng.bool(0.75) })
      assertOracleMatches(target)
    } else if (op === 2) {
      const target = rng.pick(liveThreads)
      const candidates = target.visibleTurnIds
        .map(id => turns.get(id))
        .filter(tr => tr.status === 'completed')
        .flatMap(tr => tr.msgs.filter(m => m.role === 'assistant' && m.status !== 'continuation' && m.text.trim()))
      if (!candidates.length) continue
      const pick = rng.pick(candidates)
      const boundary = turns.get(pick.turnId)
      const res = forkThread(db, workspaces, { threadId: target.id, messageId: pick.id })
      const inherited = target.visibleTurnIds.filter(tid => {
        const tr = turns.get(tid)
        return tr.ordinal <= boundary.ordinal && ['completed', 'failed', 'cancelled'].includes(tr.status)
      })
      const forkedState = {
        id: res.threadId, projectId: target.projectId, scratch: target.scratch,
        provider: target.provider, instanceId: target.instanceId,
        title: oracleForkTitle(target.title), visibleTurnIds: inherited,
        turnId: boundary.id, fork: { turnId: boundary.id }, hasCheckout: true,
      }
      threads.set(res.threadId, forkedState)
      assert.equal(db.prepare('SELECT title FROM thread WHERE id=?').get(res.threadId).title, forkedState.title)
      assertOracleMatches(forkedState)
    } else if (op === 3) {
      const target = rng.pick(liveThreads)
      const userMsgs = target.visibleTurnIds
        .map(id => turns.get(id))
        .flatMap(tr => tr.msgs.filter(m => m.role === 'user' && m.text.trim()))
      if (!userMsgs.length) continue
      const pick = rng.pick(userMsgs)
      const pickTurn = turns.get(pick.turnId)
      // Embed both a visible reply reference and a bogus one to exercise rebindDraft
      const prevAssistant = target.visibleTurnIds
        .map(id => turns.get(id))
        .flatMap(tr => tr.msgs.filter(m => m.role === 'assistant' && m.status !== 'continuation'))[0]
      if (prevAssistant) {
        const draftWithRef = encodeDraft('edit me', [], { messageId: prevAssistant.id, text: 'q', agents: [] })
        db.prepare('UPDATE message SET text=? WHERE id=?').run(draftWithRef, pick.id)
      }
      const res = correctMessage(db, workspaces, { threadId: target.id, messageId: pick.id })
      const priorCompleted = target.visibleTurnIds
        .map(id => turns.get(id))
        .filter(tr => tr.ordinal < pickTurn.ordinal && tr.status === 'completed')
        .sort((a, b) => b.ordinal - a.ordinal)[0]
      const inherited = priorCompleted
        ? target.visibleTurnIds.filter(tid => {
            const tr = turns.get(tid)
            return tr.ordinal <= priorCompleted.ordinal && ['completed', 'failed', 'cancelled'].includes(tr.status)
          })
        : []
      const hasCheckout = db.prepare('SELECT count(*) c FROM checkout WHERE threadId=?').get(res.threadId).c > 0
      assert.equal(hasCheckout, Boolean(priorCompleted || !target.scratch))
      const correctedDraft = decodeDraft(db.prepare('SELECT draft FROM thread WHERE id=?').get(res.threadId).draft)
      if (prevAssistant) {
        const prevVisible = inherited.includes(prevAssistant.turnId)
        assert.equal(Boolean(correctedDraft.replyTo), prevVisible)
      }
      const correctedState = {
        id: res.threadId, projectId: target.projectId, scratch: target.scratch,
        provider: target.provider, instanceId: target.instanceId,
        title: priorCompleted ? oracleForkTitle(target.title) : '',
        visibleTurnIds: inherited, turnId: priorCompleted?.id ?? null,
        fork: priorCompleted ? { turnId: priorCompleted.id } : null,
        hasCheckout,
      }
      threads.set(res.threadId, correctedState)
      assertOracleMatches(correctedState)
    } else if (op === 4 && liveThreads.length > 3) {
      const victim = rng.pick(liveThreads)
      if (victim.id === unrelated.id) continue
      db.prepare('DELETE FROM thread WHERE id=?').run(victim.id)
      threads.delete(victim.id)
      for (const survivor of threads.values()) {
        assertOracleMatches(survivor)
      }
    } else if (op === 5) {
      const target = rng.pick(liveThreads)
      const badMsg = target.visibleTurnIds.map(id => turns.get(id)).flatMap(tr => tr.msgs.filter(m => m.status === 'continuation'))[0]
      if (badMsg) {
        assert.throws(() => forkThread(db, workspaces, { threadId: target.id, messageId: badMsg.id }))
        assert.throws(() => responseSource(db, target.id, badMsg.id))
      }
    }
  }
})

test('property: settled-retention ISO oracle, boundaries, and recheck-under-lock concurrency safety', t => {
  const policy = DESKTOP.work.settledRetention
  const rng = makeRng(SEED ^ 0x1111)
  const utcIsoRe = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

  // Canonical vs malformed/normalized ISO strings
  for (const [value, expected] of [
    ['2024-02-29T23:59:59.999Z', Date.UTC(2024, 1, 29, 23, 59, 59, 999)],
    ['2026-02-29T00:00:00.000Z', null],
    ['2026-02-30T00:00:00.000Z', null],
    ['2026-04-31T00:00:00.000Z', null],
    ['2026-01-01T00:00:00Z', null],
    ['2026-01-01T00:00:00.000+00:00', null],
    ['0000-01-01T00:00:00.000Z', Date.parse('0000-01-01T00:00:00.000Z')],
    ['+010000-01-01T00:00:00.000Z', Date.parse('+010000-01-01T00:00:00.000Z')],
    ['-000001-01-01T00:00:00.000Z', Date.parse('-000001-01-01T00:00:00.000Z')],
    ['', null],
    ['2026-01-01', null],
    [null, null],
    [1234567890000, null],
  ]) {
    assert.equal(parseIsoTimestamp(value), expected, `parseIsoTimestamp(${JSON.stringify(value)})`)
  }

  for (let i = 0; i < 400; i++) {
    const ms = Math.floor((rng.next() - 0.1) * 4_000_000_000_000)
    const iso = new Date(ms).toISOString()
    assert.match(iso, utcIsoRe)
    assert.equal(parseIsoTimestamp(iso), ms)
    const days = 1 + rng.int(policy.maxDays)
    const threshold = days * 86_400_000
    assert.equal(expiredSettlement(iso, days, ms + threshold - 1, policy), false)
    assert.equal(expiredSettlement(iso, days, ms + threshold, policy), true)
    assert.equal(expiredSettlement(iso, policy.disabledValue, ms + threshold * 10, policy), false)
    assert.equal(expiredSettlement(iso, NaN, ms + threshold * 10, policy), false)
    assert.equal(expiredSettlement(iso, -1, ms + threshold * 10, policy), false)
    assert.equal(expiredSettlement(iso, policy.maxDays + 1, ms + threshold * 10, policy), false)
    assert.equal(isValidSettledRetentionDays(days + 0.5, policy), false)
    assert.equal(isValidSettledRetentionDays(String(days), policy), false)
  }

  // Concurrency safety: restored, re-settled, retention changed, and SQLITE_BUSY break
  const root = makeSandbox(t, 'cf-b4-ret-')
  const opened = openDatabase(root)
  const { db } = opened
  t.after(() => opened.close())
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p1', 'P', join(root, 'p'), 'd', 'i')
  db.prepare('UPDATE settings SET settledRetentionDays=7').run()
  const oldIso = new Date(Date.now() - 10 * 86_400_000).toISOString()
  const seed = id => {
    db.prepare('INSERT INTO thread(id,projectId,provider,turnId,settledAt,updatedAt) VALUES(?,?,?,?,?,?)').run(id, 'p1', 'codex', `t-${id}`, oldIso, oldIso)
  }
  for (const id of ['restored', 'resettled', 'busy-a', 'busy-b', 'ok']) seed(id)

  const removed = []
  let txCount = 0
  const handle = startSettledRetention({
    db,
    active: () => true,
    transaction(fn) {
      txCount++
      if (txCount === 1) {
        db.prepare('UPDATE thread SET settledAt=NULL WHERE id=?').run('restored')
      } else if (txCount === 2) {
        db.prepare('UPDATE thread SET settledAt=? WHERE id=?').run(new Date().toISOString(), 'resettled')
      } else if (txCount === 3) {
        throw Object.assign(new Error('SQLITE_BUSY'), { errcode: 5 })
      }
      return opened.transaction(fn)
    },
    remove(id) {
      db.prepare('DELETE FROM thread WHERE id=?').run(id)
    },
    onRemoved(ids) { removed.push(...ids) },
  })
  handle.close()
  assert.deepEqual(removed, [])
  assert.ok(db.prepare('SELECT id FROM thread WHERE id=?').get('restored'))
  assert.ok(db.prepare('SELECT id FROM thread WHERE id=?').get('resettled'))
  assert.ok(db.prepare('SELECT id FROM thread WHERE id=?').get('busy-a'))
  assert.ok(db.prepare('SELECT id FROM thread WHERE id=?').get('busy-b'))
  assert.equal(txCount, 3, 'SQLITE_BUSY (errcode=5) must stop scanning remaining rows')
})

test('property: storage-maintenance path guards and compaction plan oracle', () => {
  for (const bad of ['', '   ', 'relative', '/abs/\0bad', '/']) {
    assert.throws(() => resolveWorkStoragePaths(bad), { code: 'INVALID_ROOT' })
  }
  assert.throws(() => resolveWorkStoragePaths('/tmp/cf-dsh', { env: { DSH_HOME: '/tmp/cf-dsh' } }), { code: 'PROTECTED_ROOT' })
  assert.throws(() => resolveWorkStoragePaths('/tmp/cf-dsh/sub', { env: { DSH_HOME: '/tmp/cf-dsh' } }), { code: 'PROTECTED_ROOT' })
  assert.throws(() => resolveWorkStoragePaths('/tmp/cf-parent', { env: { DSH_HOME: '/tmp/cf-parent/dsh' } }), { code: 'PROTECTED_ROOT' })

  const paths = resolveWorkStoragePaths('/tmp/cf-safe', { env: { DSH_HOME: '/tmp/cf-dsh' } })
  assert.equal(paths.dbPath, join('/tmp/cf-safe', DESKTOP.dataDir, DESKTOP.files.workDirectory, DESKTOP.files.workStore))

  const policy = DESKTOP.work.maintenance
  const minPages = Math.ceil(policy.minFreelistBytes / 4096)
  // Exact byte/ratio boundary around minFreelistBytes & minFreelistRatio
  assert.equal(evaluateCompactionPlan({ fileBytes: minPages * 4096, pageSize: 4096, pageCount: minPages, freelistCount: minPages - 1, freeDiskBytes: 1e12, policy }).reason, 'below_min_freelist_bytes')
  assert.equal(evaluateCompactionPlan({ fileBytes: minPages * 4096, pageSize: 4096, pageCount: minPages, freelistCount: minPages, freeDiskBytes: 1e12, policy }).reason, 'eligible')
  const required = Math.ceil(minPages * 4096 * policy.diskHeadroomMultiplier + policy.diskReserveBytes)
  assert.equal(evaluateCompactionPlan({ fileBytes: minPages * 4096, pageSize: 4096, pageCount: minPages, freelistCount: minPages, freeDiskBytes: required - 1, policy }).reason, 'insufficient_disk_space')
  assert.equal(evaluateCompactionPlan({ fileBytes: minPages * 4096, pageSize: 4096, pageCount: minPages, freelistCount: minPages, freeDiskBytes: required, policy }).reason, 'eligible')
  assert.equal(evaluateCompactionPlan({ fileBytes: Number.MAX_SAFE_INTEGER, pageSize: 4096, pageCount: 1000, freelistCount: 500, freeDiskBytes: Number.MAX_SAFE_INTEGER, policy }).reason, 'insufficient_disk_space')
})

test('property: storage usage plan disjointness, prototype safety, cache allowlist, and worker oracle equivalence', async t => {
  const rng = makeRng(SEED ^ 0x2222)

  // Cache filename safety allowlist
  const forbidden = [
    DESKTOP.files.workStore,
    `${DESKTOP.files.workStore}-wal`,
    `${DESKTOP.files.workStore}-shm`,
    DESKTOP.files.workProviderKey,
    DESKTOP.files.workMemoryFiles.index,
    DESKTOP.files.session,
    DESKTOP.files.pluginLock,
    'notes.md',
    '',
  ]
  for (const name of forbidden) {
    for (const scope of ['work', 'memories', 'desktop', 'unknown']) {
      assert.equal(isSafeCacheFilename(name, scope), false, `${scope}:${name}`)
    }
  }
  assert.equal(isSafeCacheFilename(DESKTOP.files.workUsageCache, 'work'), true)
  assert.equal(isSafeCacheFilename(DESKTOP.files.workUsageCache, 'desktop'), false)
  assert.equal(isSafeCacheFilename(DESKTOP.files.workMemoryFiles.temporaryPrefix + 'xyz', 'memories'), true)
  assert.equal(isSafeCacheFilename('a.tmp', 'unknown'), false)

  // diskBytes edge cases
  assert.equal(diskBytes({ blocks: 0, size: 0 }), 0)
  assert.equal(diskBytes({ blocks: 0, size: 4096 }), 4096)
  assert.equal(diskBytes({ blocks: 8, size: 100 }), 4096)
  assert.equal(diskBytes({ blocks: -1, size: 100 }), 100)
  assert.equal(diskBytes({ blocks: NaN, size: -5 }), 0)
  assert.equal(formatBytes(NaN), '0 B')
  assert.equal(formatBytes(-100), '0 B')

  // Build plan disjointness & ancestor exclusion over randomized layouts
  for (let i = 0; i < 120; i++) {
    const base = `/tmp/cf-layout-${i}`
    const desktopDir = `${base}/desktop`
    const plan = buildStoragePlan({
      desktopDir,
      homeRoot: base,
      quickHome: rng.bool(0.5) ? desktopDir : `${base}/quick`,
      appearanceDir: rng.bool(0.5) ? `${desktopDir}/appearance` : `${base}/appearance`,
      attachmentsDir: rng.bool(0.5) ? `${desktopDir}/attachments` : `${base}/attachments`,
      cacheDirs: rng.bool(0.5) ? [`${desktopDir}/cache`, `${desktopDir}/cache`, `${base}/ext-cache`] : [],
      canonicalize: p => {
        if (rng.bool(0.1)) throw new Error('boom')
        return p
      },
    })
    const seenRoots = new Set()
    const allRoots = []
    for (const cat of plan.categories) {
      for (const r of cat.roots) {
        assert.equal(seenRoots.has(r), false, `duplicate root ${r}`)
        seenRoots.add(r)
        allRoots.push(r)
      }
    }
    for (const cat of plan.categories) {
      for (const r of cat.roots) {
        for (const other of allRoots) {
          if (other !== r && other.startsWith(r + '/')) {
            assert.ok(cat.excludeRoots.includes(other), `${cat.id} missing excludeRoot ${other}`)
          }
        }
      }
    }
  }

  // Prototype-safety & byte conservation on buildSegmentedBar + aggregateStorageReport
  for (let i = 0; i < 200; i++) {
    const ids = [...STORAGE_CATEGORY_ORDER, 'toString', 'constructor', '__proto__']
    const items = ids.slice(0, 1 + rng.int(ids.length)).map(id => ({
      id,
      bytes: rng.bool(0.2) ? 0 : rng.int(100_000),
      files: rng.int(50),
      exists: rng.bool(0.8),
      partial: rng.bool(0.1),
    }))
    const report = aggregateStorageReport(items)
    for (const c of report.categories) {
      assert.equal(typeof c.color, 'string')
      assert.match(c.color, /^#[0-9a-f]{6}$/)
    }
    if (report.totalBytes > 0) {
      const segSum = report.segments.reduce((sum, s) => sum + s.bytes, 0)
      assert.equal(segSum, report.totalBytes)
      assert.ok(report.segments.length <= DESKTOP.storage.barMaxSegments + 1)
    } else {
      assert.deepEqual(report.segments, [])
    }
    const bar = buildSegmentedBar(report.categories, report.totalBytes)
    assert.deepEqual(bar, report.segments)
  }

  // End-to-end Worker direct load vs expected sizes on nested/symlink/hardlink tree
  const root = makeSandbox(t, 'cf-b4-worker-')
  const homeRoot = join(root, DESKTOP.productDir)
  const desktopDir = join(homeRoot, 'desktop')
  const workDir = join(desktopDir, DESKTOP.files.workDirectory)
  const memoriesDir = join(workDir, DESKTOP.files.workMemories)
  const worktreesDir = join(homeRoot, DESKTOP.files.worktrees)
  const companionDir = join(homeRoot, HOME_DIR)
  const outsideDir = join(root, 'outside')
  for (const d of [workDir, memoriesDir, join(worktreesDir, 'r1'), join(worktreesDir, 'r2'), companionDir, outsideDir]) {
    mkdirSync(d, { recursive: true })
  }
  const f1 = join(worktreesDir, 'r1', 'file1.bin')
  writeFileSync(f1, Buffer.alloc(16_384, 1))
  linkSync(f1, join(worktreesDir, 'r2', 'hardlink.bin'))
  linkSync(f1, join(companionDir, 'cross-cat-hardlink.bin'))
  writeFileSync(join(workDir, DESKTOP.files.workStore), Buffer.alloc(4096, 2))
  writeFileSync(join(workDir, 'a.tmp'), Buffer.alloc(8192, 3))
  writeFileSync(join(memoriesDir, DESKTOP.files.workMemoryFiles.temporaryPrefix + '1'), Buffer.alloc(4096, 4))
  writeFileSync(join(desktopDir, 'b.tmp'), Buffer.alloc(4096, 5))
  writeFileSync(join(outsideDir, 'secret.bin'), Buffer.alloc(65_536, 6))
  symlinkSync(outsideDir, join(worktreesDir, 'escape'))
  symlinkSync(join(outsideDir, 'secret.bin'), join(workDir, 'evil.tmp'))
  // 0-byte file
  writeFileSync(join(companionDir, 'empty.txt'), '')

  const service = createStorageService({ desktopDir, homeRoot, quickHome: desktopDir, cacheDirs: [] })
  t.after(() => service.close())
  const report = await service.scan({ force: true })
  assert.equal(report.reclaimableFiles, 3)
  const byId = Object.fromEntries(report.categories.map(c => [c.id, c]))
  // Cross-category hardlink counted at most once globally!
  assert.equal(byId.worktrees.files + byId.companion.files, 2, 'hardlink across categories must be counted once')
  assert.ok(byId.other.bytes < 16_384)
})

test('property: storage worker batches lstat at concurrency<=16, stops on deadline with partial, dedups hardlinks, skips symlinks, and streams measureReclaimable', async () => {
  const fakeDirent = (name, kind) => ({
    name,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  })
  const fakeStat = (kind, { size = 1024, blocks = 2, dev = 1, ino = 1, nlink = 1 } = {}) => ({
    size, blocks, dev, ino, nlink,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  })

  // Case 1: flat directory of 60 files; deadline expires during batch 1 (after 16 files).
  // Must stop before starting batch 2, mark partial=true, skip symlinks, dedup hardlinks, and keep concurrency <= 16.
  {
    const rootDir = '/fake/flat'
    const excludedDir = '/fake/flat/excluded'
    const items = [
      fakeDirent('sym-file', 'symlink'),
      fakeDirent('sym-dir', 'symlink'),
      fakeDirent('excluded', 'dir'),
      ...Array.from({ length: 60 }, (_, i) => fakeDirent(`f-${String(i).padStart(2, '0')}.bin`, 'file')),
    ]
    const statsByPath = new Map()
    for (let i = 0; i < 60; i++) {
      const p = join(rootDir, `f-${String(i).padStart(2, '0')}.bin`)
      // f-01 is a hardlink to f-00; f-02 is a symlink race detected by lstat
      if (i === 1) statsByPath.set(p, fakeStat('file', { ino: 1000, nlink: 2, size: 512, blocks: 1 }))
      else if (i === 0) statsByPath.set(p, fakeStat('file', { ino: 1000, nlink: 2, size: 512, blocks: 1 }))
      else if (i === 2) statsByPath.set(p, fakeStat('symlink'))
      else statsByPath.set(p, fakeStat('file', { ino: 2000 + i, nlink: 1, size: 1024, blocks: 2 }))
    }

    let clock = 0
    let inFlight = 0
    let maxInFlight = 0
    let fileStatsStarted = 0
    let batch1Done = false
    let resolveGate
    const gate = new Promise(resolve => { resolveGate = resolve })

    const res = await scanStorage({
      plan: {
        desktopDir: '', workDataDir: '', memoriesDir: '',
        categories: [{ id: 'other', roots: [rootDir], excludeRoots: [excludedDir], topChildren: false, color: '#94a3b8' }],
      },
      timeoutMs: 1000,
      maxEntriesPerCategory: 500_000,
      topItems: 8,
    }, {
      now: () => clock,
      async readdir(dir) {
        assert.equal(dir, rootDir)
        return items
      },
      async lstat(path) {
        if (path === rootDir) return fakeStat('dir')
        fileStatsStarted++
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        if (inFlight === 16) resolveGate()
        await gate
        inFlight--
        if (!batch1Done && fileStatsStarted === 16 && inFlight === 0) {
          batch1Done = true
          // Advance past deadline (1000ms) right as batch 1 completes.
          clock = 1000
        }
        const st = statsByPath.get(path)
        assert.ok(st, `unexpected lstat for ${path}`)
        return st
      },
    })

    assert.equal(maxInFlight, 16)
    assert.equal(fileStatsStarted, 16, 'must not start batch 2 after deadline expires')
    assert.equal(res.categories[0].partial, true)
    // 16 statted: f-00 (512), f-01 (hardlink dup skipped), f-02 (symlink skipped), f-03..f-15 (13 * 1024)
    assert.equal(res.categories[0].files, 14)
    assert.equal(res.categories[0].bytes, 512 + 13 * 1024)
    assert.equal(res.durationMs, 1000)
  }

  // Case 2: already-expired deadline before first batch returns immediately with 0 file lstats.
  {
    const rootDir = '/fake/instant'
    let clock = 0
    let fileStatsStarted = 0
    const res = await scanStorage({
      plan: {
        desktopDir: '', workDataDir: '', memoriesDir: '',
        categories: [{ id: 'other', roots: [rootDir], excludeRoots: [], topChildren: false, color: '#94a3b8' }],
      },
      timeoutMs: 1000,
      maxEntriesPerCategory: 500_000,
      topItems: 8,
    }, {
      now: () => clock,
      async readdir() {
        clock = 1500
        return Array.from({ length: 5 }, (_, i) => fakeDirent(`f-${i}.bin`, 'file'))
      },
      async lstat(path) {
        if (path === rootDir) return fakeStat('dir')
        fileStatsStarted++
        return fakeStat('file')
      },
    })
    assert.equal(fileStatsStarted, 0)
    assert.equal(res.categories[0].partial, true)
    assert.equal(res.categories[0].files, 0)
  }

  // Case 3: measureReclaimable streams in batches of <=16, ignores nlink>1 and non-cache files.
  {
    const workDir = '/fake/work'
    let inFlight = 0
    let maxInFlight = 0
    const seenPaths = []
    const items = [
      fakeDirent(DESKTOP.files.workStore, 'file'),
      ...Array.from({ length: 35 }, (_, i) => fakeDirent(`tmp-${i}.tmp`, 'file')),
    ]
    let batchWait = Promise.withResolvers()
    const res = await scanStorage({
      plan: { desktopDir: '', workDataDir: workDir, memoriesDir: '', categories: [] },
      timeoutMs: 1000,
      maxEntriesPerCategory: 500_000,
      topItems: 8,
    }, {
      now: () => 0,
      async readdir() { return items },
      async lstat(path) {
        seenPaths.push(path)
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        const idx = Number(/tmp-(\d+)\.tmp$/.exec(path)?.[1] ?? -1)
        const currentWait = batchWait
        if (inFlight === 16 || path.endsWith('tmp-34.tmp')) {
          batchWait = Promise.withResolvers()
          currentWait.resolve()
        }
        await currentWait.promise
        inFlight--
        return fakeStat('file', { ino: 100 + idx, nlink: idx === 0 ? 2 : 1, size: 1024, blocks: 2 })
      },
    })
    assert.equal(maxInFlight, 16)
    assert.equal(seenPaths.length, 35)
    assert.equal(seenPaths.some(p => p.endsWith(DESKTOP.files.workStore)), false)
    assert.equal(res.reclaimableFiles, 34)
    assert.equal(res.reclaimableBytes, 34 * 1024)
  }

  // Case 4: maxEntries boundary flushes the counted tail (<16) when within deadline and sets partial.
  {
    const rootDir = '/fake/cap'
    let clock = 0
    let fileStatsStarted = 0
    const res = await scanStorage({
      plan: {
        desktopDir: '', workDataDir: '', memoriesDir: '',
        categories: [{ id: 'other', roots: [rootDir], excludeRoots: [], topChildren: false, color: '#94a3b8' }],
      },
      timeoutMs: 1000,
      maxEntriesPerCategory: 1000,
      topItems: 8,
    }, {
      now: () => clock,
      async readdir() {
        return Array.from({ length: 1005 }, (_, i) => fakeDirent(`f-${i}.bin`, 'file'))
      },
      async lstat(path) {
        if (path === rootDir) return fakeStat('dir')
        fileStatsStarted++
        return fakeStat('file', { ino: 5000 + fileStatsStarted, size: 512, blocks: 1 })
      },
    })
    assert.equal(fileStatsStarted, 1000)
    assert.equal(res.categories[0].partial, true)
    assert.equal(res.categories[0].files, 1000)
    assert.equal(res.categories[0].bytes, 1000 * 512)
  }
})

test('property: timeline idempotency, surrogate-safe delta splitting, diff/replace, retry frozen spell, and settleStepBodies', async t => {
  const root = makeSandbox(t, 'cf-b4-tl-')
  const projDir = join(root, 'proj')
  mkdirSync(projDir)
  const opened = openDatabase(root)
  const { db, transaction } = opened
  installHistoryViews(db)

  const calls = []
  const runner = {
    inspect: id => ({ available: id === 'codex', generation: 1, reason: '' }),
    run(options) {
      const d = Promise.withResolvers()
      const call = { ...options, finish: (status = 'completed') => d.resolve({ status }) }
      calls.push(call)
      options.signal.addEventListener('abort', () => call.finish('cancelled'))
      options.onEvent({ type: 'session', sessionId: 's-' + options.threadId, model: 'm1' })
      return d.promise
    },
  }
  const workspaces = {
    plan: () => ({ row: null, base: { scratch: false }, target: { id: 'p1', path: projDir } }),
    prepare: async () => {},
  }
  const tl = timeline({
    db, transaction, available: () => true, runner,
    resolveApi: () => { throw new Error('unused') },
    translate: k => k, push() {}, notice() {}, workspaces,
  })
  t.after(async () => {
    await tl.shutdown()
    opened.close()
  })

  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p1', 'P', projDir, 'd', 'i')
  db.prepare('INSERT INTO spell(id,cmd,hint,body,category,revision,uses,deleted) VALUES(?,?,?,?,?,?,?,0)')
    .run('sp1', 'greet', 'g', 'EXPANDED_ORIGINAL', 'spark', 1, 0)
  const threadId = 'thr-tl-1'
  db.prepare('INSERT INTO thread(id,projectId,provider,model,draft,updatedAt) VALUES(?,?,?,?,?,?)')
    .run(threadId, 'p1', 'codex', 'm1', '/greet world', new Date().toISOString())

  // Start & verify idempotency
  const inputId = randomUUID()
  const started = transaction(() => tl.start({ threadId, inputId, draft: '/greet world' }, false, undefined, 'companion'))
  started.afterCommit?.()
  const dup = transaction(() => tl.start({ threadId, inputId, draft: '/greet world' }))
  assert.equal(dup.turnId, started.turnId)
  assert.throws(() => transaction(() => tl.start({ threadId, inputId, draft: 'different' })))
  await flushImmediate()

  const call = calls.at(-1)
  // Companion source must not expand workbench spells.
  assert.equal(call.text, '/greet world')

  // Surrogate pair exactly across maxMessageChars boundary
  const maxChars = DESKTOP.work.maxMessageChars
  const emojiBoundary = 'a'.repeat(maxChars - 1) + '😀' + 'b'.repeat(5)
  call.onEvent({ type: 'delta', id: 'r1', text: emojiBoundary, phase: 'commentary' })
  const r1Rows = db.prepare("SELECT text,status,phase FROM message WHERE turnId=? AND role='assistant' ORDER BY seq").all(started.turnId)
  assert.equal(r1Rows.length, 2)
  assert.equal(r1Rows[0].text.isWellFormed(), true)
  assert.equal(r1Rows[1].text.isWellFormed(), true)
  assert.equal(r1Rows[0].text + r1Rows[1].text, emojiBoundary)
  assert.equal(r1Rows[0].phase, 'commentary')

  // Replace shrinks continuation rows back to 1
  call.onEvent({ type: 'delta', id: 'r1', text: 'replaced', replace: true, phase: 'final_answer' })
  const r1After = db.prepare("SELECT text,phase FROM message WHERE turnId=? AND role='assistant' ORDER BY seq").all(started.turnId)
  assert.equal(r1After.length, 1)
  assert.equal(r1After[0].text, 'replaced')
  assert.equal(r1After[0].phase, 'final_answer')

  // Diff grow then shrink
  const bigDiff = 'd'.repeat(maxChars + 10)
  call.onEvent({ type: 'diff', id: 'df1', text: bigDiff, applied: true })
  assert.equal(db.prepare("SELECT count(*) c FROM message WHERE turnId=? AND role='diff'").get(started.turnId).c, 2)
  call.onEvent({ type: 'diff', id: 'df1', text: 'small', applied: true })
  const diffRows = db.prepare("SELECT text,title FROM message WHERE turnId=? AND role='diff'").all(started.turnId)
  assert.equal(diffRows.length, 1)
  assert.equal(diffRows[0].text, 'small')
  assert.equal(diffRows[0].title, '已写入项目')

  // Running long step compressed atomically when turn finishes (runningStepsAll path)
  const longDetail = 'LONG-STEP-BODY\n'.repeat(600)
  call.onEvent({ type: 'step', id: 'st1', kind: 'command', title: 'run', detail: longDetail, status: 'running' })
  call.finish('failed')
  await flushImmediate()
  const stepRow = db.prepare(`SELECT m.id,m.text,m.status,s.kind,s.detailZstd FROM message m JOIN stepInfo s ON s.messageId=m.id WHERE m.turnId=?`).get(started.turnId)
  assert.equal(stepRow.status, 'failed')
  assert.equal(stepRow.text, '')
  assert.equal(decodeStepBody(stepRow, DESKTOP.work), longDetail)

  // Retry preserves frozen spellBody (null here), and workbench turn captures spellBody even if spell later deleted
  assert.equal(tl.canRetry({ id: threadId, turnId: started.turnId }), true)
  const wbThread = 'thr-tl-2'
  db.prepare('INSERT INTO thread(id,projectId,provider,model,draft,updatedAt) VALUES(?,?,?,?,?,?)')
    .run(wbThread, 'p1', 'codex', 'm1', '/greet team', new Date().toISOString())
  const wbStart = transaction(() => tl.start({ threadId: wbThread, inputId: randomUUID(), draft: '/greet team' }))
  wbStart.afterCommit?.()
  await flushImmediate()
  const wbCall = calls.at(-1)
  assert.match(wbCall.text, /EXPANDED_ORIGINAL/)
  db.prepare('UPDATE spell SET deleted=1 WHERE id=?').run('sp1')
  wbCall.finish('failed')
  await flushImmediate()
  const wbRetry = transaction(() => tl.retry({ threadId: wbThread, turnId: wbStart.turnId }))
  wbRetry.afterCommit?.()
  await flushImmediate()
  assert.match(calls.at(-1).text, /EXPANDED_ORIGINAL/)
  calls.at(-1).finish('completed')
  await flushImmediate()
})
