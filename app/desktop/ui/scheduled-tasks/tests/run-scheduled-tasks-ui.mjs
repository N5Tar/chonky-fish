import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { DESKTOP, LIMITS, ROUTES } from '../../../../../core/contracts/spec.ts'
import { createFishRuntime } from '../../../fish-runtime.ts'
import { scheduledTasksPageHtml } from '../../../pages/scheduled-tasks-page.ts'
import { startPageServer } from '../../../page-server.ts'
import { buildScheduledTasksBundle } from '../build.mjs'
import {
  buildCreatePayload,
  buildUpdatePayload,
  describePauseReason,
  describeSource,
  filterRuns,
  filterTasks,
  hasActiveRuns,
  jumpReasonMessage,
  normalizeDaysOfWeek,
  resolveRunJumpTarget,
  toggleWeekday,
  validateTaskForm,
} from '../algorithms/schedule-view.ts'

test('schedule-view 纯算法：周日为 0、严格校验、禁止写入 source、非每周省略 daysOfWeek', () => {
  assert.deepEqual(toggleWeekday([1, 5], 0), [0, 1, 5])
  assert.deepEqual(toggleWeekday([0, 1, 5], 0), [1, 5])
  assert.deepEqual(normalizeDaysOfWeek([7, -1, 0, 5, 5, 2]), [0, 2, 5])

  const workNew = buildCreatePayload({
    actor: 'work', projectId: 'p-1', targetMode: 'new', title: '周报', prompt: '汇总本周进度',
    recurrence: 'weekly', at: '18:00', timezone: 'Asia/Shanghai', daysOfWeek: [5], misfirePolicy: 'skip',
  }, LIMITS.schedule)
  assert.equal(workNew.ok, true)
  assert.deepEqual(workNew.payload, {
    action: 'create',
    actor: 'work',
    target: { projectId: 'p-1' },
    title: '周报',
    prompt: '汇总本周进度',
    recurrence: 'weekly',
    at: '18:00',
    timezone: 'Asia/Shanghai',
    misfirePolicy: 'skip',
    daysOfWeek: [5],
  })
  assert.equal(Object.hasOwn(workNew.payload, 'source'), false)

  const workSession = buildCreatePayload({
    actor: 'work', projectId: 'p-1', targetMode: 'session', threadId: 't-1', title: '日报', prompt: '继续整理',
    recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai', misfirePolicy: 'skip',
  }, LIMITS.schedule)
  assert.equal(workSession.ok, true)
  assert.deepEqual(workSession.payload.target, { projectId: 'p-1', threadId: 't-1' })

  const badWorkCmd = buildCreatePayload({
    actor: 'work', projectId: 'p-1', targetMode: 'new', title: '测试', prompt: '/compact',
    recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai',
  })
  assert.equal(badWorkCmd.ok, false)
  assert.equal(badWorkCmd.errors.prompt, 'scheduledTasks.validationWorkPromptCommand')

  const missingProject = buildCreatePayload({
    actor: 'work', projectId: '', targetMode: 'new', title: '测试', prompt: '内容',
    recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai',
  })
  assert.equal(missingProject.ok, false)
  assert.equal(missingProject.errors.projectId, 'scheduledTasks.validationProjectRequired')

  const missingSession = buildCreatePayload({
    actor: 'work', projectId: 'p-1', targetMode: 'session', threadId: '', title: '测试', prompt: '内容',
    recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai',
  })
  assert.equal(missingSession.ok, false)
  assert.equal(missingSession.errors.threadId, 'scheduledTasks.validationSessionRequired')

  const origWork = {
    id: 'w1', version: 2, actor: 'work', source: 'yueyue',
    target: { projectId: 'p-1', threadId: 't-1', generation: 4 },
    title: '旧周报', prompt: '整理本周', recurrence: 'daily',
    at: '09:00', timezone: 'Asia/Shanghai', misfirePolicy: 'skip',
  }
  const ordinaryEdit = buildUpdatePayload(origWork, {
    ...origWork, projectId: 'p-1', targetMode: 'session', threadId: 't-1', title: '新周报',
  })
  assert.equal(ordinaryEdit.ok, true)
  assert.equal(ordinaryEdit.changed, true)
  assert.deepEqual(ordinaryEdit.payload, { action: 'update', id: 'w1', version: 2, title: '新周报' })
  assert.equal(Object.hasOwn(ordinaryEdit.payload, 'target'), false)
  assert.equal(Object.hasOwn(ordinaryEdit.payload, 'actor'), false)
  assert.equal(Object.hasOwn(ordinaryEdit.payload, 'source'), false)

  const reselected = buildUpdatePayload(origWork, {
    ...origWork, projectId: 'p-1', targetMode: 'session', threadId: 't-1',
  }, LIMITS.schedule, { reselectTarget: true })
  assert.equal(reselected.ok, true)
  assert.equal(reselected.changed, true)
  assert.deepEqual(reselected.payload, { action: 'update', id: 'w1', version: 2, target: { projectId: 'p-1', threadId: 't-1' } })
  assert.equal(Object.hasOwn(reselected.payload.target, 'generation'), false)

  const switchedToNew = buildUpdatePayload(origWork, {
    ...origWork, projectId: 'p-1', targetMode: 'new', threadId: '',
  })
  assert.deepEqual(switchedToNew.payload, { action: 'update', id: 'w1', version: 2, target: { projectId: 'p-1' } })

  const daily = buildCreatePayload({
    actor: 'yueyue', source: 'yueyue', title: '喝水', prompt: '提醒喝水',
    recurrence: 'daily', at: '09:30', timezone: 'Asia/Shanghai', daysOfWeek: [0, 1], misfirePolicy: 'catchup_latest',
  }, LIMITS.schedule)
  assert.equal(daily.ok, true)
  assert.deepEqual(daily.payload, {
    action: 'create',
    actor: 'yueyue',
    title: '喝水',
    prompt: '提醒喝水',
    recurrence: 'daily',
    at: '09:30',
    timezone: 'Asia/Shanghai',
    misfirePolicy: 'catchup_latest',
  })
  assert.equal(Object.hasOwn(daily.payload, 'source'), false)
  assert.equal(Object.hasOwn(daily.payload, 'daysOfWeek'), false)

  const weekly = buildCreatePayload({
    actor: 'yueyue', title: '周日复盘', prompt: '复盘一下',
    recurrence: 'weekly', at: '20:00', timezone: 'Asia/Shanghai', daysOfWeek: [6, 0], misfirePolicy: 'skip',
  }, LIMITS.schedule)
  assert.equal(weekly.ok, true)
  assert.deepEqual(weekly.payload.daysOfWeek, [0, 6])

  const noDay = validateTaskForm({
    actor: 'yueyue', title: '周任务', prompt: '内容',
    recurrence: 'weekly', at: '09:00', timezone: 'Asia/Shanghai', daysOfWeek: [],
  })
  assert.equal(noDay.ok, false)
  assert.equal(noDay.errors.daysOfWeek, 'scheduledTasks.validationWeekdaysRequired')

  const original = {
    id: 't1', version: 3, title: '喝水', prompt: '提醒喝水', recurrence: 'daily',
    at: '09:30', timezone: 'Asia/Shanghai', misfirePolicy: 'skip',
  }
  assert.equal(buildUpdatePayload(original, { ...original, actor: 'yueyue' }).changed, false)
  const updated = buildUpdatePayload(original, { ...original, actor: 'yueyue', recurrence: 'weekly', daysOfWeek: [0, 3], misfirePolicy: 'catchup_latest' })
  assert.equal(updated.ok, true)
  assert.equal(updated.changed, true)
  assert.deepEqual(updated.payload, {
    action: 'update',
    id: 't1',
    version: 3,
    recurrence: 'weekly',
    at: '09:30',
    misfirePolicy: 'catchup_latest',
    daysOfWeek: [0, 3],
  })
})

test('schedule-view 筛选、按项目搜索、在途检测、来源/暂停原因与原会话匹配', () => {
  const items = [
    { id: 'a', actor: 'yueyue', title: '喝水提醒', prompt: '起来喝水', timezone: 'Asia/Shanghai' },
    { id: 'b', actor: 'yueyue', title: '晚安问候', prompt: '准备睡觉', timezone: 'Asia/Shanghai' },
    { id: 'w', actor: 'work', source: 'yueyue', target: { projectId: 'p-report', threadId: null, generation: 0 }, title: '写周报', prompt: '汇总进度', timezone: 'Asia/Shanghai' },
  ]
  assert.equal(filterTasks(items, { actor: 'all', query: '喝水' }).length, 1)
  assert.equal(filterTasks(items, { actor: 'work', query: '' }).length, 1)
  assert.deepEqual(filterTasks(items, { actor: 'all', query: '周报项目', projectNames: { 'p-report': '周报项目' } }).map(r => r.id), ['w'])

  const tStub = (k, p) => (p?.name ? `T:${k}:${p.name}` : `T:${k}`)
  assert.equal(describeSource('yueyue', '月月', tStub, 'work'), 'T:scheduledTasks.sourceDelegated:月月')
  assert.equal(describeSource('yueyue', '月月', tStub, 'yueyue'), 'T:scheduledTasks.sourceYueyue:月月')
  assert.equal(describeSource('owner', '月月', tStub, 'work'), 'T:scheduledTasks.sourceOwner')
  for (const r of ['thread_settled', 'thread_missing', 'project_changed', 'project_missing']) {
    assert.equal(describePauseReason(r, tStub), `T:scheduledTasks.pauseReason.${r}`)
  }
  assert.equal(describePauseReason('unknown_reason', k => k), 'unknown_reason')

  const runs = [
    { id: 'r1', actor: 'yueyue', status: 'dispatching' },
    { id: 'r2', actor: 'yueyue', status: 'success' },
    { id: 'r3', actor: 'work', status: 'skipped', projectId: 'p-report', threadId: null, turnId: null },
  ]
  assert.equal(hasActiveRuns(runs), true)
  assert.equal(hasActiveRuns(runs.slice(1)), false)
  assert.deepEqual(filterRuns(runs, { actor: 'all', status: 'running' }).map(r => r.id), ['r1'])
  assert.deepEqual(filterRuns(runs, { actor: 'work', status: 'all' }).map(r => r.id), ['r3'])

  const run = { id: 'r2', actor: 'yueyue', status: 'success', sessionId: 'desktop', epoch: 'e1', messageId: 'notice-1' }
  assert.deepEqual(resolveRunJumpTarget(run, { ok: true, sessionId: 'desktop', epoch: 'e1', messages: [{ id: 'reply-1', role: 'fish', turnMessageId: 'notice-1' }] }), {
    available: true,
    kind: 'yueyue',
    targetMessageId: 'reply-1',
    triggerMessageId: 'notice-1',
    sessionId: 'desktop',
    epoch: 'e1',
  })
  assert.equal(resolveRunJumpTarget(run, { ok: true, sessionId: 'desktop', epoch: 'e2', messages: [] }).reason, 'session_changed')
  assert.equal(resolveRunJumpTarget({ ...run, messageId: null, status: 'queued' }, null).reason, 'not_started')
  assert.equal(resolveRunJumpTarget(run, null, { chatActive: false }).reason, 'chat_disabled')

  const workRun = { id: 'wr1', actor: 'work', status: 'success', projectId: 'p-report', threadId: 't-9', turnId: 'turn-7' }
  assert.deepEqual(resolveRunJumpTarget(workRun, null, { chatActive: false, workActive: true }), {
    available: true,
    kind: 'work',
    projectId: 'p-report',
    threadId: 't-9',
    turnId: 'turn-7',
  })
  assert.equal(resolveRunJumpTarget(workRun, null, { workActive: false }).reason, 'work_disabled')
  assert.equal(resolveRunJumpTarget({ ...workRun, status: 'queued', turnId: null }, null, { workActive: true }).reason, 'not_started')
  assert.equal(resolveRunJumpTarget({ ...workRun, threadId: null, turnId: null }, null, { workActive: true }).reason, 'no_receipt')
  assert.equal(jumpReasonMessage('work_thread_missing', tStub), 'T:scheduledTasks.jumpReasonWorkThreadMissing')
})

test('fish-runtime.getMessages() 精确绑定隐藏日程旁白到可见回复的 turnMessageId，且不绑定工作台主动汇报', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-turn-match-'))
  const runtime = createFishRuntime({
    sessionFile: join(dir, 'chat-session.json'),
    sendTurn: async (text) => ({ text: `reply:${text}` }),
  })
  try {
    const delivered = await runtime.deliver(runtime.sessionId, '喝水时间到', {
      epoch: runtime.epoch,
      source: { kind: 'chonkyfish-schedule', form: 'notice', scheduleId: 's1', fireId: 'f1', title: '喝水' },
    })
    assert.equal(delivered.ok, true)
    await delivered.done
    const report = await runtime.deliverReport(runtime.sessionId, {
      promptText: 'summary',
      fallbackText: '工作台任务已完成',
      reportKeys: ['k1'],
    })
    assert.equal(report.ok, true)
    const messages = runtime.getMessages()
    const reply = messages.find(m => m.text === 'reply:喝水时间到')
    const reportMsg = messages.find(m => m.text === '工作台任务已完成')
    assert.equal(reply?.turnMessageId, delivered.messageId)
    assert.equal(reportMsg?.turnMessageId, undefined)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('定时任务页 HTML、bundle 与 HTTP 写拒绝：未授权不泄漏 revision，授权后带 revision 且脚本合法', async () => {
  const bundle = buildScheduledTasksBundle({ refresh: true })
  assert.ok(bundle.length > 1000)
  assert.doesNotThrow(() => new vm.Script(bundle))
  assert.doesNotMatch(bundle, /第 3 步|Step 3|versionBadge|版本 v\{version\}|openLegacySchedule/)

  const basePlugins = [
    { id: 'desktop.plugins', title: '插件管理', views: ['plugins', 'scheduled-tasks'], permissions: ['routes', 'plugins.manage'], requires: [], enabled: true, status: 'active' },
    { id: 'companion.schedule', title: '日程', views: ['schedule'], permissions: ['routes', 'tools', 'chat.deliver', 'timer'], requires: [], enabled: true, status: 'active' },
    { id: 'work.workspace', title: '工作台', views: [], permissions: ['work.execute'], requires: [], enabled: true, status: 'active' },
    { id: 'desktop.scheduled-tasks', title: '定时任务管理', views: [], permissions: ['schedule.manage'], requires: ['companion.schedule'], enabled: false, status: 'disabled' },
  ]
  const deniedCatalog = { revision: 'secret-rev-1', active: ['desktop.plugins', 'companion.schedule', 'work.workspace'], plugins: basePlugins }
  const deniedHtml = scheduledTasksPageHtml({ hostContext: { catalog: deniedCatalog } })
  assert.ok(!deniedHtml.includes('secret-rev-1'))
  assert.ok(!deniedHtml.includes('"schedulePage"'))
  assert.match(deniedHtml, /"manageActive":false/)
  assert.match(deniedHtml, /"workActive":true/)
  assert.match(deniedHtml, /\/desktop\/ui\/scheduled-tasks\.js/)

  const grantedCatalog = {
    revision: 'secret-rev-2',
    active: ['desktop.plugins', 'companion.schedule', 'desktop.scheduled-tasks'],
    plugins: basePlugins.map(p => p.id === 'desktop.scheduled-tasks' ? { ...p, enabled: true, status: 'active' } : p),
  }
  const grantedHtml = scheduledTasksPageHtml({ hostContext: { catalog: grantedCatalog } })
  assert.ok(grantedHtml.includes('secret-rev-2'))
  assert.match(grantedHtml, /"manageActive":true/)

  const home = mkdtempSync(join(tmpdir(), 'cf-st-http-'))
  let server = await startPageServer({ homeRoot: home, sendTurn: async () => ({ text: '好' }) })
  try {
    const base = `http://127.0.0.1:${server.port}`
    const defaultPageRes = await fetch(`${base}${DESKTOP.routes.scheduledTasksPage}`)
    assert.equal(defaultPageRes.status, 200)
    const defaultHtml = await defaultPageRes.text()
    assert.match(defaultHtml, /"manageActive":true/)
    assert.ok(defaultHtml.includes(server.catalog.revision))
    assert.equal((await fetch(`${base}${DESKTOP.routes.scheduledTasksPage}`, { method: 'POST' })).status, 405)
    const jsRes = await fetch(`${base}${DESKTOP.routes.uiScheduledTasksJs}`)
    assert.equal(jsRes.status, 200)
    assert.match(jsRes.headers.get('content-type') || '', /javascript/)
    assert.equal((await fetch(`${base}${ROUTES.schedule}`, { method: 'POST' })).status, 405)

    // Explicit disable persists across restart and stops leaking revision.
    server.setEnabled({ id: DESKTOP.scheduledTasks.pluginId, enabled: false, revision: server.catalog.revision })
    await server.close()
    server = await startPageServer({ homeRoot: home, sendTurn: async () => ({ text: '好' }) })
    const offBase = `http://127.0.0.1:${server.port}`
    const offHtml = await (await fetch(`${offBase}${DESKTOP.routes.scheduledTasksPage}`)).text()
    assert.match(offHtml, /"manageActive":false/)
    assert.ok(!offHtml.includes(server.catalog.revision))
    assert.equal((await fetch(`${offBase}${DESKTOP.routes.scheduledTasksPage}`, { method: 'POST' })).status, 405)
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})
