import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.js'
import { bindScheduleToolRunner } from '../../../core/modules/schedule/tools.js'
import { createResources } from '../../shared/resources/index.js'
import { desktopPlugins } from '../modules/index.js'
import { handleScheduledTaskCommand } from '../modules/scheduled-tasks.js'
import { startPageServer } from '../page-server.js'

const policy = DESKTOP.scheduledTasks
const first = Date.parse('2026-12-25T01:00:00Z')
const create = { action: 'create', actor: 'yueyue', title: '喝水', prompt: '提醒喝水', recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai' }
const ref = ({ id, version }) => ({ id, version })
const plugins = ['desktop.plugins', 'companion.state', 'companion.persona', 'companion.chat',
  'companion.proactive', 'companion.schedule', policy.pluginId]
const definitions = desktopPlugins.filter(p => plugins.includes(p.id))

// 真实桌面装配、授权文件、聊天运行时和仓库。只替换模型，不装配模型、CLI 或其他执行器。
async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: first - 60_000 })
  const homeRoot = await mkdtemp(join(tmpdir(), 'desktop-scheduled-'))
  const path = createResources({ homeRoot, env: {} }).paths.schedule
  const calls = []
  let host, seq = 0
  function sendTurn(text, { signal }) {
    const turn = Promise.withResolvers()
    calls.push({ text, ...turn })
    signal.addEventListener('abort', () => turn.reject(signal.reason), { once: true })
    return turn.promise
  }
  async function open() {
    await host?.close()
    host = await startPageServer({ homeRoot, definitions, sendTurn, shell: { requirePanelSession: true } })
    await host.modules.schedule?.host?.scan()
  }
  t.after(async () => {
    await host?.close()
    await rm(homeRoot, { recursive: true, force: true })
  })
  function request(input, patch) {
    return handleScheduledTaskCommand(host, {
      type: policy.command, requestId: 'test-' + ++seq, revision: host.catalog.revision, input, ...patch,
    })
  }
  function set(id, enabled) { host.setEnabled({ id, enabled, revision: host.catalog.revision }) }
  await open()
  const ok = async input => {
    const result = await request(input)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
  }
  const runs = async id => (await ok({ action: 'runs', ...(id && { id }) })).runs
  const scan = () => host.modules.schedule.host.scan()
  async function until(predicate) {
    for (let i = 0; i < 150; i++) {
      const rows = await runs()
      if (predicate(rows)) return rows
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.fail(JSON.stringify(await runs()))
  }
  function panel(sessionId = host.runtime.sessionId) { host.modules.proactive.registerActiveSession(sessionId) }
  return { request, ok, runs, calls, until, open, path, set, panel, scan, get host() { return host } }
}

test('私有管道独立授权、严格参数与版本，旧 HTTP 只读，工具不可提升来源或改写主人任务', async t => {
  const f = await fixture(t)
  const { request, ok, host } = f
  for (const patch of [{ type: 'plugins.set' }, { requestId: 'x\ny' }, { origin: 'https://evil.invalid' },
    { requestId: 'a'.repeat(policy.requestIdChars + 1) }]) {
    assert.equal((await request(create, patch)).error.code, 'VALIDATION')
  }
  assert.equal((await request(create, { revision: 'stale' })).error.code, 'VERSION_CONFLICT')
  for (const input of [null, [], { action: 'constructor' }, { action: 'runs', id: '' }, { action: 'delete', id: 'x' },
    ...[{ actor: 'work' }, { source: 'owner' }, { sessionId: 'x' }, { projectId: 'x' }, { title: 1 },
      { at: '25:30' }, { prompt: ' ' }, { daysOfWeek: [1] }, { recurrence: 'weekly', daysOfWeek: [7] },
      { recurrence: 'once', at: '2027-02-30T12:00' }, { recurrence: 'once', at: '2027-01-02T24:00Z' },
      { misfirePolicy: 'all' }, { timezone: 'none' }, { title: 'x'.repeat(policy.requestBytes) }].map(p => ({ ...create, ...p }))]) {
    assert.equal((await request(input)).error.code, 'VALIDATION', JSON.stringify(input))
  }
  assert.equal((await ok({ action: 'list' })).items.length, 0)
  const { item } = await ok({ ...create, recurrence: 'weekly', daysOfWeek: [0] })
  assert.equal(item.source, 'owner')
  assert.equal(item.actor, 'yueyue')
  const update = { action: 'update', ...ref(item), title: '周日' }
  assert.equal((await request({ ...update, source: 'yueyue' })).error.code, 'VALIDATION')
  const tool = bindScheduleToolRunner(host.modules.schedule.service)
  for (const action of ['delete', 'disable', 'enable', 'update']) {
    await assert.rejects(tool.run({ ...update, action }), { code: 'DISABLED' })
  }
  const legacy = (await tool.run({ ...create, source: 'owner' })).item
  assert.equal(legacy.source, 'yueyue')
  const edited = (await ok(update)).item
  assert.equal(edited.source, 'owner')
  assert.deepEqual(edited.daysOfWeek, [0])
  for (const action of ['delete', 'disable', 'update']) {
    assert.equal((await request({ ...ref(item), action, ...(action === 'update' && { title: 'x' }) })).error.code, 'VERSION_CONFLICT')
  }
  const url = 'http://127.0.0.1:' + host.port + ROUTES.schedule
  const legacyHttp = await (await fetch(url)).json()
  assert.equal(legacyHttp.items.length, 2)
  assert.ok(!('runs' in legacyHttp || 'source' in legacyHttp.items[0]))
  assert.equal((await fetch(url, { method: 'HEAD' })).status, 200)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await fetch(url, { method, headers: { origin: 'https://evil.invalid' }, body: JSON.stringify(create) })).status, 405)
  }
  const paused = (await ok({ action: 'disable', ...ref(edited) })).item
  assert.equal(paused.enabled, false)
  const resumed = (await ok({ action: 'enable', ...ref(paused) })).item
  assert.equal(resumed.enabled, true)
  await ok({ action: 'delete', ...ref(resumed) })
  f.set(policy.pluginId, false)
  assert.equal((await request(create)).error.code, 'DISABLED')
  assert.equal((await request({ action: 'runs' })).error.code, 'DISABLED')
  assert.equal((await fetch(url)).status, 200)
  await f.open()
  assert.equal((await request(create)).error.code, 'DISABLED')
  assert.equal((await request({ action: 'list' })).error.code, 'DISABLED')
  assert.equal((await fetch('http://127.0.0.1:' + f.host.port + ROUTES.schedule)).status, 200)
  f.set(policy.pluginId, true)
  await f.open()
  assert.equal((await ok({ action: 'list' })).items.length, 1)
  f.set('companion.schedule', false)
  await f.open()
  assert.equal((await request(create)).error.code, 'DISABLED')
  assert.equal((await request({ action: 'list' })).error.code, 'DISABLED')
})

test('试跑只接受当前面板，真实回执关联旁白与轮次，done 区分成败，排队不改排期或未读', async t => {
  const { ok, request, host, scan, calls, panel, until, runs } = await fixture(t)
  const { item } = await ok(create)
  assert.equal((await ok({ action: 'list' })).target, null)
  panel('wrong')
  assert.equal((await ok({ action: 'list' })).target, null)
  panel()
  const { target } = await ok({ action: 'list' })
  const trial = { action: 'trial', ...ref(item), target }
  for (const patch of [{ epoch: 'stale' }, { sessionId: 'wrong' }]) {
    assert.equal((await request({ ...trial, target: { ...target, ...patch } })).error.code, 'DISABLED')
  }
  assert.equal((await request({ ...trial, version: 2 })).error.code, 'VERSION_CONFLICT')
  assert.equal((await host.runtime.deliver(target.sessionId, '拒绝', { epoch: 'old' })).ok, false)
  assert.deepEqual(await runs(), [])
  const { run } = await ok(trial)
  await scan()
  const [running] = await until(rows => rows[0]?.status === 'running')
  assert.equal(running.id, run.id)
  assert.equal(running.delivery, 'delivered')
  assert.equal(running.endedAt, null)
  assert.equal(running.sessionId, target.sessionId)
  assert.equal(running.epoch, target.epoch)
  const input = host.runtime.getEntries().find(row => row.id === running.messageId)
  assert.equal(input.visible, false)
  assert.deepEqual(input.source, { kind: 'chonkyfish-schedule', form: 'notice', title: item.title, scheduleId: item.id, fireId: run.id })
  const waiting = await Promise.all([ok(trial), ok(trial), ok(trial)])
  assert.equal(new Set(waiting.map(r => r.run.id)).size, 1)
  assert.equal(waiting[0].run.reason, 'task_busy')
  assert.equal((await runs()).length, 2)
  assert.equal(calls.length, 1)
  calls[0].resolve({ text: '好的' })
  const [next, success] = await until(rows => rows[0].status === 'running' && rows[1].status === 'success')
  assert.notEqual(next.messageId, success.messageId)
  assert.equal(calls.length, 2)
  calls[1].reject(new Error('private-model-error'))
  const [failed] = await until(rows => rows[0].status === 'failed')
  assert.equal(failed.reason, 'turn_failed')
  assert.ok(!JSON.stringify(failed).includes('private-model-error'))
  assert.deepEqual((await ok({ action: 'list' })).items, [item])
  assert.equal(host.modules.proactive.inspect().unreadCount, 0)
  assert.equal((await host.modules.schedule.service.load()).fires.length, 0)
})

test('同会话不同任务独立排队，暂停、删除及切换目标不会误发，保留原记录', async t => {
  const { ok, request, panel, host, scan, until, runs, calls } = await fixture(t)
  panel()
  const { target } = await ok({ action: 'list' })
  const busy = await host.runtime.deliver(target.sessionId, '已有轮次')
  const a = (await ok(create)).item
  const b = (await ok(create)).item
  const c = (await ok(create)).item
  const trial = item => ({ ...ref(item), action: 'trial', target })
  for (const item of [a, b, c]) await ok(trial(item))
  await scan()
  await until(rows => rows.length === 3 && rows.every(r => r.status === 'queued' && r.reason === 'session_busy'))
  const paused = (await ok({ ...ref(a), action: 'disable' })).item
  assert.equal((await request(trial(paused))).error.code, 'DISABLED')
  await ok({ ...ref(b), action: 'delete' })
  host.runtime.reset()
  await busy.done
  panel()
  assert.equal((await request(trial(c))).error.code, 'DISABLED')
  await scan()
  assert.deepEqual((await runs()).map(r => r.reason), ['target_changed', 'deleted', 'paused'])
  assert.deepEqual((await runs(b.id)).map(r => r.status), ['skipped'])
  assert.equal(calls.length, 1)
})

test('同一扫描器推进排期，缺少面板跳过，单次绑定真实轮次，三天只补最近一次', async t => {
  const { ok, panel, scan, until, runs, calls, host } = await fixture(t)
  const { item } = await ok(create)
  t.mock.timers.setTime(first)
  await scan()
  await until(rows => rows.some(run => run.taskId === item.id))
  assert.equal((await runs(item.id))[0].reason, 'no_target')
  assert.equal(calls.length, 0)
  panel()
  const once = (await ok({ ...create, recurrence: 'once', at: '2026-12-25T09:01' })).item
  t.mock.timers.setTime(first + 60_000)
  await scan()
  const [live] = await until(rows => rows[0].status === 'running')
  assert.equal(live.taskId, once.id)
  assert.equal(live.trigger, 'scheduled')
  assert.equal((await host.modules.schedule.service.load()).fires.at(-1).outcome, 'delivered')
  assert.equal((await ok({ action: 'list' })).items.find(r => r.id === once.id).enabled, false)
  const catchup = (await ok({ ...create, misfirePolicy: 'catchup_latest' })).item
  t.mock.timers.setTime(Date.parse('2026-12-28T02:00Z'))
  await scan()
  await until(rows => rows.some(r => r.taskId === catchup.id && r.reason === 'session_busy'))
  assert.equal((await runs(item.id))[0].reason, 'skipped_missed')
  calls[0].resolve({ text: '完成' })
  const [latest] = await until(rows => rows[0].status === 'running')
  assert.equal(latest.trigger, 'catchup_latest')
  assert.equal(latest.scheduledAt, '2026-12-28T01:00:00.000Z')
  calls[1].resolve({ text: '补跑' })
  await until(rows => rows[0].status === 'success')
  await scan()
  assert.equal(calls.length, 2)
  assert.equal((await runs(catchup.id)).length, 1)
})

test('旧任务来源未知，停用执行依赖即刻拒绝，损坏记录拒写', async t => {
  const { host, open, ok, panel, set, path, request } = await fixture(t)
  const item = (await ok(create)).item
  await host.close()
  const doc = JSON.parse(await readFile(path, 'utf8'))
  delete doc.items[0].source
  await writeFile(path, JSON.stringify(doc))
  await open()
  panel()
  const { items, target } = await ok({ action: 'list' })
  assert.equal(items[0].source, null)
  assert.equal((await ok({ ...ref(item), action: 'update', title: '旧日程' })).item.source, null)
  set('companion.chat', false)
  assert.equal((await ok({ action: 'list' })).target, null)
  assert.equal((await request({ id: item.id, version: 2, action: 'trial', target })).error.code, 'DISABLED')
  set('companion.schedule', false)
  assert.equal((await request(create)).error.code, 'DISABLED')
  const bad = JSON.stringify({ ...doc, runs: [{ status: 'queued' }] })
  await writeFile(path, bad)
  set('companion.schedule', true)
  assert.equal((await request(create)).ok, false)
  assert.equal(await readFile(path, 'utf8'), bad)
})

test('停用聊天后重开，管理与旧只读仍可用，不能试跑或借用其他会话', async t => {
  const f = await fixture(t)
  f.panel()
  const { target } = await f.ok({ action: 'list' })
  f.set('companion.chat', false)
  await f.open()
  assert.equal(f.host.modules.chat, undefined)
  const { item } = await f.ok(create)
  assert.equal((await f.ok({ action: 'list' })).target, null)
  assert.equal((await f.request({ ...ref(item), action: 'trial', target })).error.code, 'DISABLED')
  assert.deepEqual(await f.runs(), [])
  assert.equal((await fetch('http://127.0.0.1:' + f.host.port + ROUTES.schedule)).status, 200)
  assert.equal(f.calls.length, 0)
})

test('试跑与定时触发共用一个待执行位置，撤权阻止出队，重新授权也不补发', async t => {
  const f = await fixture(t)
  f.panel()
  const { target } = await f.ok({ action: 'list' })
  const busy = await f.host.runtime.deliver(target.sessionId, '已有轮次')
  const { item } = await f.ok(create)
  const { run } = await f.ok({ ...ref(item), action: 'trial', target })
  assert.equal(run.reason, 'session_busy')
  t.mock.timers.setTime(first)
  await f.scan()
  const [missed, trial] = await f.until(rows => rows.length === 2)
  assert.equal(missed.reason, 'already_queued')
  assert.equal(trial.status, 'queued')
  f.set(policy.pluginId, false)
  f.calls[0].resolve({ text: '完成' })
  await busy.done
  await f.scan()
  const rows = (await f.host.modules.schedule.service.load()).runs
  assert.equal(rows.find(r => r.id === run.id).status, 'skipped')
  f.set(policy.pluginId, true)
  await f.scan()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.runs()).length, 2)
})

test('单次到点前已有试跑排队，保留最早的请求，释放后仅执行一次', async t => {
  const f = await fixture(t)
  f.panel()
  const { target } = await f.ok({ action: 'list' })
  const busy = await f.host.runtime.deliver(target.sessionId, '占用')
  const { item } = await f.ok({ ...create, recurrence: 'once', at: new Date(first).toISOString() })
  const { run } = await f.ok({ ...ref(item), action: 'trial', target })
  t.mock.timers.setTime(first)
  await f.scan()
  await f.until(rows => rows[0]?.reason === 'already_queued')
  f.calls[0].resolve({ text: '完成' })
  await busy.done
  await f.scan()
  await f.until(rows => rows.some(row => row.id === run.id && row.status === 'running'))
  f.calls[1].resolve({ text: '试跑完成' })
  await f.until(rows => rows[1].status === 'success')
  assert.equal((await f.ok({ action: 'list' })).items[0].enabled, false)
  assert.equal(f.calls.length, 2)
})

test('执行方缺席时也能恢复中断的运行，排队项失效，原排期不受影响', async t => {
  const f = await fixture(t)
  f.panel()
  const { target } = await f.ok({ action: 'list' })
  const { item } = await f.ok(create)
  const trial = { action: 'trial', ...ref(item), target }
  await f.ok(trial)
  await f.until(rows => rows[0].status === 'running')
  await f.ok(trial)
  await f.host.modules.schedule.host.close()
  f.set('companion.chat', false)
  await f.open()
  assert.deepEqual((await f.runs()).map(r => r.status), ['skipped', 'unknown'])
  assert.deepEqual((await f.ok({ action: 'list' })).items, [item])
  assert.equal(f.calls.length, 1)
})
