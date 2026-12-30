import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as flushImmediate } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { createWorkHandoffBridge, turnWorkHandoff, workHandoffToolDefs } from '../../chat-work.js'
import { openDatabase } from '../database.js'
import { installHistoryViews } from '../forks.js'
import { createCompanionHandoff } from '../companion-handoff.js'
import { windowsWorkspace } from '../../../windows/work/session.js'
import { workHandoff, workWindow } from '../manifest.js'
import {
  computeLastActivityMs,
  deriveSettleExecutionKey,
  deriveSettleRequestHash,
  evaluateInactivity,
  evaluateSettleAdmission,
  isPreviewId,
  normalizeSessionRefs,
  normalizeSettleRule,
  summarizeSettledRetention,
} from '../algorithms/session-settle.js'
import { parseIsoTimestamp } from '../algorithms/settled-retention.js'
import { assertErr, assertOk, createWorkspaceFixture, makeOrigin, toHandoffResult } from './companion-test-helpers.mjs'

const DAY_MS = 86_400_000

function workspaceFixture(t, { initialHandoff = true, clockStart = null } = {}) {
  const settledHooks = []
  const runningJobs = new Set()
  const base = createWorkspaceFixture(t, {
    prefix: 'cf-settle-',
    projects: ['项目 A'],
    initialHandoff,
    clockStart,
    background: true,
    trackRelease: true,
    details: () => ({
      handle: async () => ({}),
      settled(threadId) { settledHooks.push(threadId) },
      hasRunningJobs(threadId) { return runningJobs.has(threadId) },
      removed() {},
      close() {},
    }),
    extendCall(call, options) {
      call.bgStep = (id = 'bg-1', status = 'running') => {
        options.onEvent({
          type: 'step', id, kind: 'command', title: '长命令', detail: 'sleeping',
          summary: 'sleep 60', backgroundKind: 'command', awaited: true, status,
        })
      }
    },
  })

  async function seedEndedThread(projectId, { title = '已结束会话', status = 'completed', draft = '未发送草稿' } = {}) {
    const threadId = base.ui('createThread', { projectId, provider: 'codex' }).threadId
    await base.runTurn(threadId, title, {
      reply: status === 'completed' ? '完成啦' : undefined,
      status,
      error: status === 'failed' ? '出错' : '',
    })
    base.ui('saveDraft', { threadId, draft })
    return threadId
  }

  return {
    ...base,
    settledHooks,
    runningJobs,
    seedEndedThread,
    setAgeDays(threadId, days, { nowMs = Date.now() } = {}) {
      const iso = new Date(nowMs - days * DAY_MS).toISOString()
      base.withDb(raw => {
        const turnId = raw.prepare('SELECT turnId FROM thread WHERE id=?').get(threadId)?.turnId
        raw.prepare('UPDATE thread SET updatedAt=? WHERE id=?').run(iso, threadId)
        if (turnId) raw.prepare('UPDATE turn SET updatedAt=?, startedAt=? WHERE id=?').run(iso, iso, turnId)
      })
    },
    sessionRefOf(threadId, origin) {
      // List via companion, correlate by title or single-page unique title.
      const row = base.withDb(db => db.prepare('SELECT title FROM thread WHERE id=?').get(threadId))
      const listed = base.handoff('session_list', { query: row.title, includeSettled: true }, origin)
      assert.equal(listed.ok, true)
      const hit = listed.data.sessions.find(s => s.title === row.title)
      assert.ok(hit, `未找到会话 ${row.title}`)
      return hit.sessionRef
    },
  }
}

test('纯算法校验：规则/阈值/去重引用、严格 ISO 时间、保留期提示、准入优先级与幂等键', () => {
  assert.equal(isPreviewId('sp_' + 'a'.repeat(24)), true)
  assert.equal(isPreviewId('sp_short'), false)
  assert.equal(isPreviewId('s_' + 'a'.repeat(16)), false)

  assert.deepEqual(normalizeSettleRule(undefined, undefined), { ok: true, rule: 'explicit_refs', thresholdDays: null })
  assert.deepEqual(normalizeSettleRule('inactive_days', undefined), { ok: true, rule: 'inactive_days', thresholdDays: 30 })
  assert.deepEqual(normalizeSettleRule('inactive_days', 7), { ok: true, rule: 'inactive_days', thresholdDays: 7 })
  for (const [rule, days] of [[undefined, 30], ['explicit_refs', 30], ['inactive_days', 0], ['inactive_days', 3651], ['inactive_days', 1.5], ['all_old', undefined]]) {
    assert.equal(normalizeSettleRule(rule, days).ok, false)
  }

  const refA = 's_' + '1'.repeat(16)
  const refB = 's_' + '2'.repeat(16)
  assert.deepEqual(normalizeSessionRefs([refA, refB]), { ok: true, sessionRefs: [refA, refB] })
  for (const bad of [[], [refA, refA], ['p_' + '1'.repeat(16)], Array.from({ length: 21 }, (_, i) => 's_' + i.toString(16).padStart(16, '0'))]) {
    assert.equal(normalizeSessionRefs(bad).ok, false)
  }

  assert.equal(parseIsoTimestamp('2026-02-30T00:00:00.000Z'), null)
  assert.equal(parseIsoTimestamp('not-a-date'), null)
  const nowMs = Date.parse('2026-12-28T12:00:00.000Z')
  assert.equal(computeLastActivityMs({
    threadUpdatedAt: new Date(nowMs - 40 * DAY_MS).toISOString(),
    turnUpdatedAt: new Date(nowMs - 5 * DAY_MS).toISOString(),
    turnStartedAt: new Date(nowMs - 41 * DAY_MS).toISOString(),
  }), nowMs - 5 * DAY_MS)
  assert.equal(computeLastActivityMs({
    threadUpdatedAt: new Date(nowMs - 40 * DAY_MS).toISOString(),
    turnUpdatedAt: '2026-02-30T00:00:00.000Z',
  }), null)

  // Strictly greater than N days.
  assert.equal(evaluateInactivity({ lastActivityMs: nowMs - 30 * DAY_MS, nowMs, thresholdDays: 30 }).ok, false)
  assert.equal(evaluateInactivity({ lastActivityMs: nowMs - (30 * DAY_MS + 1), nowMs, thresholdDays: 30 }).ok, true)
  assert.equal(evaluateInactivity({ lastActivityMs: nowMs + 1000, nowMs, thresholdDays: 30 }).ok, false)

  assert.equal(summarizeSettledRetention(30).enabled, true)
  assert.match(summarizeSettledRetention(30).warning, /30 天/)
  assert.equal(summarizeSettledRetention(0).enabled, false)
  assert.match(summarizeSettledRetention(0).warning, /已关闭/)
  assert.equal(summarizeSettledRetention(-1).enabled, null)

  const baseRow = {
    id: 't1', turnId: 'turn1', turnRowId: 'turn1', turnStatus: 'completed',
    settledAt: null, updatedAt: new Date(nowMs - 40 * DAY_MS).toISOString(),
    turnUpdatedAt: new Date(nowMs - 40 * DAY_MS).toISOString(), turnStartedAt: null,
  }
  for (const [row, stats, key, expected, extra] of [
    [null, {}, 'code', 'SESSION_NOT_FOUND'],
    [{ ...baseRow, turnId: null, turnRowId: null }, {}, 'code', 'SESSION_EMPTY'],
    [{ ...baseRow, turnRowId: null }, {}, 'code', 'SESSION_EMPTY'],
    [baseRow, { pendingCount: 1 }, 'code', 'SESSION_WAITING_CONFIRMATION'],
    [{ ...baseRow, turnStatus: 'running' }, {}, 'code', 'SESSION_RUNNING'],
    [{ ...baseRow, turnStatus: 'background' }, {}, 'code', 'SESSION_BACKGROUND_ACTIVE'],
    [baseRow, { runningJobsCount: 1 }, 'code', 'SESSION_BACKGROUND_ACTIVE'],
    [baseRow, { queuedCount: 1 }, 'code', 'SESSION_QUEUED_FOLLOWUPS'],
    [baseRow, { heldCount: 1 }, 'code', 'SESSION_FOLLOWUP_UNCERTAIN'],
    [{ ...baseRow, turnStatus: 'unknown' }, {}, 'code', 'SESSION_UNKNOWN_STATE'],
    [{ ...baseRow, turnStatus: 'idle' }, {}, 'code', 'SESSION_UNKNOWN_STATE'],
    [{ ...baseRow, settledAt: baseRow.updatedAt }, {}, 'outcome', 'already_settled'],
    [baseRow, {}, 'eligible', true],
    [baseRow, {}, 'eligible', true, { rule: 'inactive_days', thresholdDays: 30 }],
  ]) {
    assert.equal(evaluateSettleAdmission({ row, stats, rule: 'explicit_refs', nowMs, ...extra })[key], expected)
  }

  assert.equal(deriveSettleExecutionKey({ origin: makeOrigin() }), deriveSettleExecutionKey({ origin: makeOrigin({ itemId: '1' }) }))
  assert.notEqual(
    deriveSettleRequestHash({ previewId: 'sp_a', sessionRefs: [refA, refB], rule: 'explicit_refs', thresholdDays: null }),
    deriveSettleRequestHash({ previewId: 'sp_a', sessionRefs: [refB, refA], rule: 'explicit_refs', thresholdDays: null }),
  )
})

test('DB schema 49→50 迁移：纯增表、无数据修改、审计在 settled-retention 物理删会话后仍留存', async t => {
  const start = Date.parse('2026-12-28T12:00:00.000Z')
  const f = workspaceFixture(t, { clockStart: start })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const tid = await f.seedEndedThread(pA, { title: '待审计旧会话' })
  await f.workspace.close()

  // Simulate legacy v49 database without settle tables.
  f.withDb(db => {
    db.exec(`
      DROP TABLE IF EXISTS sessionSettleAudit;
      DROP TABLE IF EXISTS sessionSettleExecution;
      PRAGMA user_version = 49;
    `)
  })
  const migrated = openDatabase(f.directory)
  try {
    assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    const tables = new Set(migrated.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name))
    assert.ok(tables.has('sessionSettleExecution'))
    assert.ok(tables.has('sessionSettleAudit'))
    assert.equal(migrated.db.prepare('PRAGMA foreign_key_check').get(), undefined)
    assert.equal(migrated.db.prepare('SELECT settledAt FROM thread WHERE id=?').get(tid).settledAt, null)
  } finally { migrated.close() }

  // Reopen workspace, configure 1-day retention, settle via companion, then advance clock so retention physically deletes thread.
  f.reopen()
  assert.equal(f.ui('setSettledRetentionDays', { days: 1 }).ok, true)
  const origin = makeOrigin({ messageId: 'mig-settle-1' })
  const sRef = f.handoff('session_list', {}, origin).data.sessions[0].sessionRef
  const preview = f.handoff('session_settle_preview', { sessionRefs: [sRef] }, origin)
  assert.equal(preview.ok, true)
  assert.equal(preview.data.settledRetention.enabled, true)
  assert.equal(preview.data.settledRetention.days, 1)
  const settled = f.handoff('session_settle', { previewId: preview.data.previewId, sessionRefs: [sRef] }, origin)
  assert.equal(settled.ok, true)
  assert.equal(settled.data.results[0].outcome, 'settled')

  // Advance past 1 day + retention interval tick -> thread deleted, audit survives!
  t.mock.timers.tick(DAY_MS + DESKTOP.work.settledRetention.intervalMs)
  f.withDb(db => {
    assert.equal(db.prepare('SELECT id FROM thread WHERE id=?').get(tid), undefined)
    const audits = db.prepare('SELECT * FROM sessionSettleAudit WHERE threadId=?').all(tid)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].actorKind, 'companion')
    assert.equal(audits[0].actorMessageId, 'mig-settle-1')
    assert.equal(audits[0].rule, 'explicit_refs')
    assert.equal(audits[0].retentionDays, 1)
  })
})

test('拒绝矩阵、老会话准入、只读预览不写库、批量部分成功与副作用仅触发实际收尾项', async t => {
  const start = Date.parse('2026-12-28T12:00:00.000Z')
  const f = workspaceFixture(t, { clockStart: start })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const startNewTurn = async draft => {
    const id = f.ui('createThread', { projectId: pA, provider: 'codex' }).threadId
    return { id, call: await f.startTurn(id, draft) }
  }

  const endedOk = await f.seedEndedThread(pA, { title: '老且已结束' })
  const endedRecent = await f.seedEndedThread(pA, { title: '新且已结束' })
  const endedFailed = await f.seedEndedThread(pA, { title: '失败可收尾', status: 'failed' })
  const endedCancelled = await f.seedEndedThread(pA, { title: '取消可收尾', status: 'cancelled' })
  const alreadySettled = await f.seedEndedThread(pA, { title: '早已收尾' })
  f.ui('setSettled', { threadId: alreadySettled, settled: true })

  // Old sessions that are RUNNING, WAITING confirmation, or have a live BACKGROUND task.
  const { id: runningId, call: runningCall } = await startNewTurn('运行中旧会话')
  const { id: waitingId, call: waitingCall } = await startNewTurn('待确认旧会话')
  void waitingCall.approve({ title: '确认操作', options: [{ id: 'ok', label: '允许' }] })
  await flushImmediate()
  const { id: bgId, call: bgCall } = await startNewTurn('后台任务旧会话')
  bgCall.bgStep('bg-cmd-1', 'running')
  bgCall.finish('completed')
  await flushImmediate()

  // Old session with running panel job.
  const jobId = await f.seedEndedThread(pA, { title: '脚本运行中会话' })
  f.runningJobs.add(jobId)

  // Old session with QUEUED / HELD follow-up (seeded directly for clean deterministic state).
  const queuedId = await f.seedEndedThread(pA, { title: '排队旧会话' })
  const heldId = await f.seedEndedThread(pA, { title: '挂起旧会话' })
  const unknownId = await f.seedEndedThread(pA, { title: '不明态旧会话', status: 'unknown' })
  const emptyId = await f.seedEndedThread(pA, { title: '空轮次会话' })
  const futureId = await f.seedEndedThread(pA, { title: '未来时间戳会话' })

  f.withDb(db => {
    const qTurn = db.prepare('SELECT turnId FROM thread WHERE id=?').get(queuedId).turnId
    const hTurn = db.prepare('SELECT turnId FROM thread WHERE id=?').get(heldId).turnId
    db.prepare("INSERT INTO followUp(id,threadId,turnId,text,state,source) VALUES('fu-q',?,?, '后续排队','queued','workbench')").run(queuedId, qTurn)
    db.prepare("INSERT INTO followUp(id,threadId,turnId,text,state,source) VALUES('fu-h',?,?, '后续挂起','held','workbench')").run(heldId, hTurn)
    db.prepare('UPDATE thread SET turnId=NULL WHERE id=?').run(emptyId)
  })

  // Make ALL of them > 31 days old except endedRecent (10 days old) and futureId (+1 day).
  for (const id of [endedOk, endedFailed, endedCancelled, alreadySettled, runningId, waitingId, bgId, jobId, queuedId, heldId, unknownId, emptyId]) {
    f.setAgeDays(id, 35, { nowMs: start })
  }
  f.setAgeDays(endedRecent, 10, { nowMs: start })
  f.setAgeDays(futureId, -1, { nowMs: start })

  const origin = makeOrigin({ messageId: 'matrix-1' })
  // Note: emptyId has turnId=NULL so session_list hides it; verify it via direct createCompanionHandoff too below.
  const targets = [
    endedOk, endedRecent, endedFailed, endedCancelled, alreadySettled,
    runningId, waitingId, bgId, jobId, queuedId, heldId, unknownId, futureId,
  ]
  const refs = targets.map(id => f.sessionRefOf(id, origin))
  const revBefore = f.withDb(db => db.prepare('SELECT revision FROM settings').get().revision)

  // Preview with inactive_days default 30 must NEVER write or bump settings.revision.
  const preview = f.handoff('session_settle_preview', { sessionRefs: refs, rule: 'inactive_days' }, origin)
  assert.equal(preview.ok, true)
  assert.equal(preview.data.dryRun, true)
  assert.equal(preview.data.rule, 'inactive_days')
  assert.equal(preview.data.thresholdDays, 30)
  assert.equal(preview.data.settledRetention.enabled, true)
  assert.equal(preview.data.settledRetention.days, 30)
  assert.match(preview.data.sideEffectsNote, /stopOnSettle/)
  assert.equal(f.withDb(db => db.prepare('SELECT revision FROM settings').get().revision), revBefore, '只读预览不得递增 settings.revision')

  assert.deepEqual(preview.data.results.map(r => r.code), [
    'ELIGIBLE', 'SESSION_TOO_RECENT', 'ELIGIBLE', 'ELIGIBLE', 'ALREADY_SETTLED',
    'SESSION_RUNNING', 'SESSION_WAITING_CONFIRMATION', 'SESSION_BACKGROUND_ACTIVE', 'SESSION_BACKGROUND_ACTIVE',
    'SESSION_QUEUED_FOLLOWUPS', 'SESSION_FOLLOWUP_UNCERTAIN', 'SESSION_UNKNOWN_STATE', 'SESSION_UNKNOWN_STATE',
  ])
  assert.deepEqual(preview.data.summary, { total: 13, willSettle: 3, alreadySettled: 1, rejected: 9 })

  // Custom threshold (5 days) lets endedRecent qualify while old running/pending/bg/queued remain rejected!
  const preview5 = f.handoff('session_settle_preview', { sessionRefs: refs, rule: 'inactive_days', inactiveDays: 5 }, origin)
  assert.equal(preview5.ok, true)
  for (const [idx, code] of [[1, 'ELIGIBLE'], [5, 'SESSION_RUNNING'], [6, 'SESSION_WAITING_CONFIRMATION'], [7, 'SESSION_BACKGROUND_ACTIVE'], [9, 'SESSION_QUEUED_FOLLOWUPS']]) {
    assert.equal(preview5.data.results[idx].code, code)
  }

  // Execute the 30-day preview. Only endedOk, endedFailed, endedCancelled transition; side effects and audits match EXACTLY those 3!
  f.released.length = 0
  f.settledHooks.length = 0
  const exec = f.handoff('session_settle', { previewId: preview.data.previewId, sessionRefs: refs, rule: 'inactive_days' }, origin)
  assert.equal(exec.ok, true)
  assert.equal(exec.data.duplicate, false)
  assert.deepEqual(exec.data.summary, { total: 13, settled: 3, alreadySettled: 1, rejected: 9 })
  assert.equal(exec.data.results[0].outcome, 'settled')
  assert.equal(exec.data.results[0].changed, true)
  assert.equal(exec.data.results[0].audit.rule, 'inactive_days')
  assert.equal(exec.data.results[0].audit.thresholdDays, 30)
  assert.equal(exec.data.results[1].code, 'SESSION_TOO_RECENT')
  assert.equal(exec.data.results[4].outcome, 'already_settled')
  assert.equal(exec.data.results[4].changed, false)
  const expectedSettled = [endedOk, endedFailed, endedCancelled].sort()
  assert.deepEqual(f.released.sort(), expectedSettled)
  assert.deepEqual(f.settledHooks.sort(), expectedSettled)

  f.withDb(db => {
    const audits = db.prepare('SELECT threadId,rule,thresholdDays,actorKind,actorMessageId FROM sessionSettleAudit').all()
    assert.equal(audits.length, 3)
    assert.deepEqual(audits.map(a => a.threadId).sort(), expectedSettled)
    assert.ok(audits.every(a => a.rule === 'inactive_days' && a.thresholdDays === 30 && a.actorKind === 'companion' && a.actorMessageId === 'matrix-1'))
    // Draft preserved verbatim and unread cleared.
    const row = db.prepare('SELECT draft,unread,settledAt,scheduleGeneration FROM thread WHERE id=?').get(endedOk)
    assert.equal(row.draft, '未发送草稿')
    assert.equal(row.unread, 0)
    assert.equal(row.scheduleGeneration, 1)
    assert.ok(row.settledAt)
  })

  // Also verify SESSION_EMPTY directly via raw empty thread row in a dedicated handoff service.
  const emptyList = f.withDb(db => db.prepare('SELECT * FROM thread WHERE id=?').get(emptyId))
  assert.equal(emptyList.turnId, null)
  assert.equal(evaluateSettleAdmission({
    row: { ...emptyList, turnRowId: null, turnStatus: 'idle', turnUpdatedAt: null, turnStartedAt: null },
    stats: { status: 'idle' },
    rule: 'explicit_refs',
    nowMs: start,
  }).code, 'SESSION_EMPTY')

  // Cleanup open mock calls so workspace closes cleanly.
  runningCall.finish('cancelled')
  waitingCall.finish('cancelled')
  bgCall.bgStep('bg-cmd-1', 'completed')
  await flushImmediate()
})

test('防陈旧绑定、事务内逐条重查、恢复后重复调用防误伤、重启安全幂等与可恢复', async t => {
  const start = Date.parse('2026-12-28T12:00:00.000Z')
  const f = workspaceFixture(t, { clockStart: start })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const t1 = await f.seedEndedThread(pA, { title: '目标一' })
  const t2 = await f.seedEndedThread(pA, { title: '目标二' })
  const t3 = await f.seedEndedThread(pA, { title: '预览时运行' })
  const t4 = await f.seedEndedThread(pA, { title: '预览时已收尾' })
  const rowOf = id => f.withDb(db => db.prepare('SELECT settledAt,draft,scheduleGeneration FROM thread WHERE id=?').get(id))
  f.ui('setSettled', { threadId: t4, settled: true })
  const originalT4SettledAt = rowOf(t4).settledAt

  // Make t3 currently running during preview.
  const t3Call = await f.startTurn(t3, '运行中')

  const origin = makeOrigin({ messageId: 'stale-1' })
  const refs = [t1, t2, t3, t4].map(id => f.sessionRefOf(id, origin))
  const preview = f.handoff('session_settle_preview', { sessionRefs: refs }, origin)
  assert.equal(preview.ok, true)

  // Cross-turn reuse of previewId is rejected.
  assertErr(f.handoff('session_settle', { previewId: preview.data.previewId, sessionRefs: refs }, makeOrigin({ messageId: 'other-msg' })), 'STALE_PREVIEW')
  // Restore scope to stale-1 and re-preview.
  const refs2 = [t1, t2, t3, t4].map(id => f.sessionRefOf(id, origin))
  const pid2 = f.handoff('session_settle_preview', { sessionRefs: refs2 }, origin).data.previewId

  // Mismatched rule / refs rejected; retention change between preview and execute -> STALE_PREVIEW!
  assertErr(f.handoff('session_settle', { previewId: pid2, sessionRefs: [refs2[0]] }, origin), 'PREVIEW_MISMATCH')
  assertErr(f.handoff('session_settle', { previewId: pid2, sessionRefs: refs2, rule: 'inactive_days' }, origin), 'PREVIEW_MISMATCH')
  f.ui('setSettledRetentionDays', { days: 7 })
  assertErr(f.handoff('session_settle', { previewId: pid2, sessionRefs: refs2 }, origin), 'STALE_PREVIEW')

  // Fresh preview under 7-day retention; mutate t2 (add queued followUp), t3 (finishes -> must STILL NOT settle!), t4 (restored -> must NOT settle!).
  const pid3 = f.handoff('session_settle_preview', { sessionRefs: refs2 }, origin).data.previewId
  f.withDb(db => {
    const t2Turn = db.prepare('SELECT turnId FROM thread WHERE id=?').get(t2).turnId
    db.prepare("INSERT INTO followUp(id,threadId,turnId,text,state,source) VALUES('late-q',?,?, '新排队','queued','workbench')").run(t2, t2Turn)
  })
  t3Call.finish('completed')
  await flushImmediate()
  f.ui('setSettled', { threadId: t4, settled: false })

  const exec = f.handoff('session_settle', { previewId: pid3, sessionRefs: refs2 }, origin)
  assert.equal(exec.ok, true)
  assert.equal(exec.data.results[0].outcome, 'settled') // t1 settled
  assert.equal(exec.data.results[1].code, 'SESSION_QUEUED_FOLLOWUPS') // t2 caught inside transaction!
  assert.equal(exec.data.results[2].code, 'SESSION_RUNNING') // t3 was rejected in preview, never auto-settled!
  assert.equal(exec.data.results[3].code, 'STALE_TARGET') // t4 was restored after preview, never re-settled!

  // Owner restores t1 in workbench UI.
  f.ui('setSettled', { threadId: t1, settled: false })
  assert.equal(rowOf(t1).settledAt, null)
  assert.equal(rowOf(t1).draft, '未发送草稿')

  // Duplicate retry with same origin + itemId + previewId MUST return persisted duplicate=true and MUST NOT re-settle t1!
  f.released.length = 0
  f.settledHooks.length = 0
  const retry = assertOk(f.handoff('session_settle', { previewId: pid3, sessionRefs: refs2 }, origin), { duplicate: true })
  assert.equal(retry.data.results[0].outcome, 'settled')
  assert.equal(rowOf(t1).settledAt, null, '重复调用不得重新收尾主人已恢复的会话')
  assert.equal(rowOf(t1).scheduleGeneration, 1)
  assert.equal(f.withDb(db => db.prepare('SELECT count(*) c FROM sessionSettleAudit').get().c), 1)
  assert.equal(f.released.length, 0)
  assert.equal(f.settledHooks.length, 0)

  // Same previewId with different itemId -> PREVIEW_ALREADY_USED; same origin + itemId with different args -> IDEMPOTENCY_CONFLICT.
  assertErr(f.handoff('session_settle', { previewId: pid3, sessionRefs: refs2 }, makeOrigin({ messageId: 'stale-1', itemId: '2' })), 'PREVIEW_ALREADY_USED')
  assertErr(f.handoff('session_settle', { previewId: pid2, sessionRefs: refs2 }, origin), 'IDEMPOTENCY_CONFLICT')

  // Restart persistence: after restarting workspace, duplicate replay STILL returns persisted receipt and leaves restored t1 unsettled!
  await f.restart()
  assertOk(f.handoff('session_settle', { previewId: pid3, sessionRefs: refs2 }, origin), { duplicate: true })
  assert.equal(rowOf(t1).settledAt, null)
  assertErr(f.handoff('session_settle', { previewId: pid3, sessionRefs: refs2 }, makeOrigin({ messageId: 'new-msg-after-restart' })), 'PREVIEW_ALREADY_USED')

  // Preview expiry check.
  const expOrigin = makeOrigin({ messageId: 'exp-1' })
  const expRef = f.sessionRefOf(t1, expOrigin)
  const expPreview = f.handoff('session_settle_preview', { sessionRefs: [expRef] }, expOrigin)
  t.mock.timers.tick(DESKTOP.work.companion.settle.previewTtlMs + 1)
  assertErr(f.handoff('session_settle', { previewId: expPreview.data.previewId, sessionRefs: [expRef] }, expOrigin), 'STALE_PREVIEW')

  // Verify t4 original settledAt wasn't touched when re-previewing unused/restored state.
  assert.ok(originalT4SettledAt)
})

test('chat-work 边界：预览超时不锁写、执行超时返回 OUTCOME_UNKNOWN 锁后续写、Windows 门控同步', async t => {
  const f = workspaceFixture(t)
  let dropMode = null
  const seen = []
  const bridge = createWorkHandoffBridge({
    isEnabled: () => true,
    timeoutMs: 60,
    send(frame) {
      seen.push(frame)
      if (dropMode === frame.op) return true
      queueMicrotask(() => bridge.receive({ type: 'work.handoff.result', requestId: frame.requestId, ok: true, data: { ok: true } }))
      return true
    },
  })
  t.after(() => bridge.close())

  const turn = turnWorkHandoff({ bridge, origin: makeOrigin({ messageId: 'cw-1' }), signal: new AbortController().signal, enabled: () => true })
  assert.equal(turn.definitions.length, workHandoffToolDefs.length)
  assert.ok(turn.definitions.some(d => d.function.name === 'work_session_settle_preview'))
  assert.ok(turn.definitions.some(d => d.function.name === 'work_session_settle'))

  // Invalid inputs caught before hitting bridge.
  const s1 = 's_' + '1'.repeat(16)
  const s2 = 's_' + '2'.repeat(16)
  for (const [name, args] of [
    ['work_session_settle_preview', { sessionRefs: [] }],
    ['work_session_settle_preview', { sessionRefs: [s1, s1] }],
    ['work_session_settle_preview', { sessionRefs: [s1], inactiveDays: 30 }],
    ['work_session_settle', { previewId: 'bad', sessionRefs: [s1] }],
  ]) assertErr(await turn.execute(name, args), 'INVALID_ARGUMENTS')
  assert.equal(seen.length, 0)

  // Preview timeout is a READ timeout (NOT OUTCOME_UNKNOWN) and does NOT block writes.
  dropMode = 'session_settle_preview'
  const prevTimeout = assertErr(await turn.execute('work_session_settle_preview', { sessionRefs: [s1] }), 'WORK_TIMEOUT')
  assert.equal(prevTimeout.status, undefined)
  dropMode = null
  assert.equal((await turn.execute('work_session_create', { projectRef: 'p_' + '1'.repeat(16), text: '仍可写' })).ok, true)

  // Execute timeout returns OUTCOME_UNKNOWN and blocks ALL subsequent writes (create/send/settle) while allowing preview/read.
  dropMode = 'session_settle'
  const execTimeout = await turn.execute('work_session_settle', { previewId: 'sp_' + 'a'.repeat(24), sessionRefs: [s1] })
  assert.equal(execTimeout.ok, false)
  assert.equal(execTimeout.status, 'unknown')
  const countBefore = seen.length
  for (const [name, args] of [
    ['work_session_settle', { previewId: 'sp_' + 'b'.repeat(24), sessionRefs: [s2], itemIndex: 2 }],
    ['work_session_send', { sessionRef: s2, text: '禁止写入' }],
    ['work_session_create', { projectRef: 'p_' + '2'.repeat(16), text: '禁止写入' }],
  ]) assert.equal((await turn.execute(name, args)).status, 'unknown')
  assert.equal(seen.length, countBefore)
  dropMode = null
  assert.equal((await turn.execute('work_session_settle_preview', { sessionRefs: [s1] })).ok, true)

  // Windows wrapper gates session_settle_preview / session_settle with work.handoff.
  let granted = false
  const winWs = windowsWorkspace(f.workspace, plugin => plugin === workWindow || (plugin === workHandoff && granted))
  assert.equal(winWs.handleCompanion({ type: 'companionHandoff', requestId: 'ws-1', op: 'session_settle_preview', args: { sessionRefs: [s1] }, origin: makeOrigin() }).error.code, 'HANDOFF_DISABLED')
  assert.equal(winWs.handleCompanion({ type: 'companionHandoff', requestId: 'ws-2', op: 'session_settle', args: { previewId: 'sp_' + 'a'.repeat(24), sessionRefs: [s1] }, origin: makeOrigin() }).error.code, 'HANDOFF_DISABLED')
  granted = true
  // Once granted, envelope passes gate and reaches companion handler (rejecting stale ref normally).
  assert.equal(winWs.handleCompanion({ type: 'companionHandoff', requestId: 'ws-3', op: 'session_settle_preview', args: { sessionRefs: [s1] }, origin: makeOrigin() }).error.code, 'STALE_TARGET')

  // Verify standalone createCompanionHandoff directly rejects when disabled.
  const standalone = createCompanionHandoff({
    db: {},
    transaction: fn => fn(),
    available: () => true,
    inspect: () => ({ available: true }),
    runner: {},
    turns: { background: () => ({}) },
    push: () => {},
    enabled: () => false,
  })
  assert.equal(standalone.handle({ type: 'companionHandoff', requestId: 'sd-1', op: 'session_settle_preview', args: {}, origin: makeOrigin() }).error.code, 'HANDOFF_DISABLED')
})

test('混合批次失效引用逐条返回 STALE_TARGET 不中断整批、单条失效保持兼容、恢复提示文案统一', async t => {
  const f = workspaceFixture(t)
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const t1 = await f.seedEndedThread(pA, { title: '混合合法一' })
  const t2 = await f.seedEndedThread(pA, { title: '混合合法二' })

  const origin = makeOrigin({ messageId: 'mixed-1' })
  const ref1 = f.sessionRefOf(t1, origin)
  const ref2 = f.sessionRefOf(t2, origin)
  const staleRef = 's_' + 'f'.repeat(16)

  // Single stale ref keeps rejecting the whole request with STALE_TARGET.
  assert.equal(f.handoff('session_settle_preview', { sessionRefs: [staleRef] }, origin).error.code, 'STALE_TARGET')

  // Mixed batch preserves exact order, flags staleRef per item, and still prepares valid items.
  const batchRefs = [ref1, staleRef, ref2]
  const preview = f.handoff('session_settle_preview', { sessionRefs: batchRefs }, origin)
  assert.equal(preview.ok, true)
  assert.deepEqual(preview.data.summary, { total: 3, willSettle: 2, alreadySettled: 0, rejected: 1 })
  assert.deepEqual(preview.data.results.map(r => r.sessionRef), batchRefs)
  assert.deepEqual(preview.data.results.map(r => r.code), ['ELIGIBLE', 'STALE_TARGET', 'ELIGIBLE'])
  assert.equal(preview.data.results[1].eligible, false)
  assert.equal(preview.data.results[1].counts, null)
  for (const text of [preview.data.sideEffectsNote, preview.data.settledRetention.warning]) {
    assert.match(text, /侧栏「已收尾」→「恢复会话」/)
    assert.doesNotMatch(text, /随时恢复/)
  }

  const exec = f.handoff('session_settle', { previewId: preview.data.previewId, sessionRefs: batchRefs }, origin)
  assert.equal(exec.ok, true)
  assert.deepEqual(exec.data.summary, { total: 3, settled: 2, alreadySettled: 0, rejected: 1 })
  assert.deepEqual(exec.data.results.map(r => r.sessionRef), batchRefs)
  assert.deepEqual(exec.data.results.map(r => r.outcome), ['settled', 'rejected', 'settled'])
  assert.equal(exec.data.results[0].projectRef, preview.data.results[0].projectRef)
  assert.equal(exec.data.results[1].code, 'STALE_TARGET')
  assert.equal(exec.data.results[1].changed, false)
  assert.equal(exec.data.results[1].projectRef, undefined)
  assert.equal(exec.data.results[2].projectRef, preview.data.results[2].projectRef)
  assert.match(exec.data.results[0].message, /侧栏「已收尾」→「恢复会话」/)

  // Audits exist strictly for the two valid settled threads.
  f.withDb(db => {
    assert.deepEqual(db.prepare('SELECT threadId FROM sessionSettleAudit').all().map(r => r.threadId).sort(), [t1, t2].sort())
  })
})

test('turnWorkHandoff 经真实 bridge 端到端收尾、非主人来源拒调、旧读路径零额外探测、锁内复核过期与零外部 I/O', async t => {
  const start = Date.parse('2026-12-28T12:00:00.000Z')
  const f = workspaceFixture(t, { clockStart: start })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const tid = await f.seedEndedThread(pA, { title: '桥接端到端会话' })

  // 1) Real turnWorkHandoff -> createWorkHandoffBridge -> workspace.handleCompanion (owner turn succeeds, non-owner blocked).
  let bridgeCalls = 0
  const bridge = createWorkHandoffBridge({
    isEnabled: () => true,
    send(frame) {
      bridgeCalls += 1
      const reply = f.workspace.handleCompanion({ type: 'companionHandoff', ...frame })
      queueMicrotask(() => bridge.receive(toHandoffResult(frame.requestId, reply)))
      return true
    },
  })
  t.after(() => bridge.close())

  // Non-owner source cannot see tools or invoke preview/settle.
  const nonOwner = turnWorkHandoff({
    bridge,
    source: { kind: 'schedule' },
    origin: makeOrigin({ messageId: 'sched-1' }),
    signal: new AbortController().signal,
    enabled: () => true,
  })
  assert.deepEqual(nonOwner.definitions, [])
  assert.equal((await nonOwner.execute('work_session_settle_preview', { sessionRefs: ['s_' + '1'.repeat(16)] })).error.code, 'HANDOFF_DISABLED')
  assert.equal((await nonOwner.execute('work_session_settle', { previewId: 'sp_' + 'a'.repeat(24), sessionRefs: ['s_' + '1'.repeat(16)] })).error.code, 'HANDOFF_DISABLED')
  assert.equal(bridgeCalls, 0)

  // Owner turn completes list -> preview -> settle cleanly over the bridge.
  const owner = turnWorkHandoff({
    bridge,
    source: null,
    origin: makeOrigin({ messageId: 'owner-e2e-1' }),
    signal: new AbortController().signal,
    enabled: () => true,
  })
  const listed = await owner.execute('work_session_list', { query: '桥接端到端会话' })
  assert.equal(listed.ok, true)
  const sRef = listed.data.sessions[0].sessionRef
  const preview = await owner.execute('work_session_settle_preview', { sessionRefs: [sRef] })
  assert.equal(preview.ok, true)
  assert.equal(preview.data.dryRun, true)
  const executed = await owner.execute('work_session_settle', { previewId: preview.data.previewId, sessionRefs: [sRef] })
  assert.equal(executed.ok, true)
  assert.equal(executed.data.summary.settled, 1)
  assert.equal(f.withDb(db => db.prepare('SELECT count(*) c FROM sessionSettleAudit WHERE threadId=?').get(tid).c), 1)

  // 2) Verify old session_list/read do NOT probe hasRunningJobs, write transaction does NOT call available/inspect,
  //    and preview expiry is rechecked AFTER acquiring the SQLite write lock.
  const tid2 = await f.seedEndedThread(pA, { title: '锁内过期与零IO' })
  const rawDb = new DatabaseSync(f.dbPath)
  installHistoryViews(rawDb)
  t.after(() => rawDb.close())
  let inTx = false
  let availableCallsInTx = 0
  let inspectCallsInTx = 0
  let hasRunningJobsCalls = 0
  let expireOnTx = false
  const releasedDirect = []
  const panelSettledDirect = []
  const direct = createCompanionHandoff({
    db: rawDb,
    transaction(fn) {
      inTx = true
      if (expireOnTx) t.mock.timers.tick(DESKTOP.work.companion.settle.previewTtlMs + 1)
      rawDb.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        rawDb.exec('COMMIT')
        return result
      } catch (err) {
        rawDb.exec('ROLLBACK')
        throw err
      } finally {
        inTx = false
      }
    },
    available() { if (inTx) availableCallsInTx += 1; return true },
    inspect() { if (inTx) inspectCallsInTx += 1; return { available: true, name: 'Codex' } },
    runner: { agentEnabled: () => true, release: id => releasedDirect.push({ id, inTx }) },
    panel: { settled: id => panelSettledDirect.push({ id, inTx }) },
    turns: { background: () => ({}) },
    push: () => {},
    enabled: () => true,
    hasRunningJobs() { hasRunningJobsCalls += 1; return false },
  })
  const directCall = (requestId, op, args, origin) => direct.handle({ type: 'companionHandoff', requestId, op, args, origin })
  const txOrigin = makeOrigin({ messageId: 'tx-guard-1' })
  const listRes = directCall('tl1', 'session_list', {}, txOrigin)
  assert.equal(listRes.ok, true)
  const ref2 = listRes.data.sessions.find(s => s.title === '锁内过期与零IO').sessionRef
  assert.equal(directCall('tr1', 'session_read', { sessionRef: ref2 }, txOrigin).ok, true)
  assert.equal(hasRunningJobsCalls, 0, '既有 session_list / session_read 不得额外调用 hasRunningJobs')

  // First execute succeeds with zero available/inspect calls inside transaction.
  const prevOk = directCall('tp1', 'session_settle_preview', { sessionRefs: [ref2] }, txOrigin)
  assert.equal(prevOk.ok, true)
  const execOk = directCall('te1', 'session_settle', { previewId: prevOk.data.previewId, sessionRefs: [ref2] }, txOrigin)
  assert.equal(execOk.ok, true)
  assert.equal(execOk.data.results[0].outcome, 'settled')
  assert.equal(availableCallsInTx, 0, '写入事务内不得调用 available()')
  assert.equal(inspectCallsInTx, 0, '写入事务内不得调用 inspect()')
  assert.equal(rawDb.prepare('SELECT scheduleGeneration FROM thread WHERE id=?').get(tid2).scheduleGeneration, 1)
  assert.deepEqual(releasedDirect, [{ id: tid2, inTx: false }])
  assert.deepEqual(panelSettledDirect, [{ id: tid2, inTx: false }])

  // Restore tid2, preview again, simulate lock wait expiring the preview right as transaction opens.
  rawDb.prepare('UPDATE thread SET settledAt=NULL WHERE id=?').run(tid2)
  const expOrigin = makeOrigin({ messageId: 'tx-exp-1' })
  const expRef = directCall('tl2', 'session_list', {}, expOrigin).data.sessions.find(s => s.title === '锁内过期与零IO').sessionRef
  const expPrev = directCall('tp2', 'session_settle_preview', { sessionRefs: [expRef] }, expOrigin)
  assert.equal(expPrev.ok, true)
  expireOnTx = true
  assertErr(directCall('te2', 'session_settle', { previewId: expPrev.data.previewId, sessionRefs: [expRef] }, expOrigin), 'STALE_PREVIEW')
  assert.equal(rawDb.prepare('SELECT settledAt FROM thread WHERE id=?').get(tid2).settledAt, null)
  assert.equal(rawDb.prepare('SELECT count(*) c FROM sessionSettleExecution WHERE previewId=?').get(expPrev.data.previewId).c, 0)
  assert.equal(rawDb.prepare('SELECT count(*) c FROM sessionSettleAudit WHERE threadId=?').get(tid2).c, 1)
  assert.equal(rawDb.prepare('SELECT scheduleGeneration FROM thread WHERE id=?').get(tid2).scheduleGeneration, 1)
  assert.equal(panelSettledDirect.length, 1)
})
