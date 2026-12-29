import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { DESKTOP, ROUTES } from '../../../../core/contracts/spec.js'
import { desktopPlugins } from '../../modules/index.js'
import { handleScheduledTaskCommand } from '../../modules/scheduled-tasks.js'
import { createPluginGrantReader } from '../../plugin-host.js'
import { serveWorkspace } from '../host.js'
import { workPlugins } from '../manifest.js'
import { openDatabase } from '../database.js'
import { createScheduledWorkBridge, managerGrant, scheduleGrant } from '../../scheduled-work.js'
import { startPageServer } from '../../page-server.js'
import { openWorkspace } from '../store.js'
import { bindScheduleToolRunner } from '../../../../core/modules/schedule/tools.js'

const first = Date.parse('2026-12-25T01:00:00Z')
const spec = DESKTOP.scheduledTasks
const base = { title: '工作台专属标题', prompt: '工作台专属正文', recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai' }
const ref = ({ id, version }) => ({ id, version })
const trial = item => ({ action: 'trial', ...ref(item), target: item.target })

async function fixture(t, { chat = false, loseReply = false, memories = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: first - 60_000 })
  const homeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'work-schedule-')))
  const directory = join(homeRoot, 'work')
  mkdirSync(directory)
  let permission = true, handoff = chat, host, owner
  const calls = [], events = [], requests = []
  const runner = {
    inspect: name => ({ available: name === 'codex', name, model: '' }),
    agentEnabled: driver => driver === 'codex', notices: () => false,
    run(options) {
      const job = Promise.withResolvers()
      const finish = (status = 'completed') => job.resolve({ status })
      calls.push({ ...options, finish })
      options.signal.addEventListener('abort', () => finish('cancelled'), { once: true })
      options.onEvent({ type: 'session', sessionId: 'fake-' + options.threadId, model: 'test-model' })
      return job.promise
    },
  }
  const workspace = openWorkspace({ directory, protectedRoots: [], runner, scheduleEnabled: () => permission,
    memoriesEnabled: () => memories, allowTextGeneration: false,
    handoffEnabled: () => handoff, reportEnabled: () => true })
  workspace.subscribe(event => events.push(event))
  const ui = (type, args = {}) => {
    const result = workspace.handle({ type, requestId: randomUUID(), ...args })
    assert.ok(result.ok, result.error)
    return result
  }
  function project(name) {
    const path = join(homeRoot, name)
    mkdirSync(path)
    return ui('openProject', { path }).projectId
  }
  const projectId = project('测试项目')
  const other = project('另一个项目')
  const scheduledWorkBridge = createScheduledWorkBridge(frame => {
    requests.push(frame)
    const result = workspace.handleScheduledWork(structuredClone(frame))
    if (loseReply && frame.op === 'start') {
      scheduledWorkBridge.receive({ type: result.type, requestId: result.requestId, ok: false, code: 'WORK_UNAVAILABLE' })
    } else scheduledWorkBridge.receive(result)
  })
  const workHandoffBridge = { async call({ op, args, origin }) {
    return workspace.handleCompanion({ type: 'companionHandoff', requestId: randomUUID(), op, args, origin })
  } }
  const enabled = ['desktop.plugins', 'companion.schedule', spec.pluginId, 'work.workspace', 'work.visual', 'work.inspector',
    ...(chat ? ['companion.state', 'companion.persona', 'companion.chat', 'companion.proactive', 'work.handoff'] : [])]
  async function open() {
    await host?.close()
    host = await startPageServer({ homeRoot, definitions: desktopPlugins.filter(row => enabled.includes(row.id)),
      scheduledWorkBridge, workHandoffBridge, shell: { requirePanelSession: true },
      sendTurn: async (text, { workHandoff }) => { await owner?.(workHandoff, text); return { text: '好' } } })
    await host.modules.schedule.host.scan()
  }
  t.after(async () => {
    scheduledWorkBridge.close()
    await host?.close()
    await workspace.close()
    rmSync(homeRoot, { recursive: true, force: true })
  })
  await open()
  const request = input => handleScheduledTaskCommand(host, { type: spec.command, requestId: randomUUID(), revision: host.catalog.revision, input })
  async function ok(input) {
    const r = await request(input)
    assert.ok(r.ok, JSON.stringify(r))
    return r
  }
  const create = async (target = { projectId }, patch = {}) =>
    (await ok({ action: 'create', actor: 'work', target, ...base, ...patch })).item
  const list = async () => (await ok({ action: 'list' })).items
  const runs = async () => (await ok({ action: 'runs' })).runs
  const scan = () => host.modules.schedule.host.scan()
  async function until(predicate) {
    for (let i = 0; i < 80; i++) {
      const rows = await runs()
      if (predicate(rows)) return rows
      await tick()
    }
    assert.fail(JSON.stringify(await runs()))
  }
  async function manual() {
    const threadId = ui('createThread', { projectId, provider: 'codex' }).threadId
    const draft = '手动启动'
    ui('saveDraft', { threadId, draft })
    ui('startTurn', { threadId, inputId: randomUUID(), draft })
    await tick()
    return threadId
  }
  return { homeRoot, ui, projectId, other, workspace, calls, events, requests, create, ok, request, list, scan, until, runs, manual, open,
    get host() { return host }, permission: granted => { permission = granted }, handoff: granted => { handoff = granted },
    owner: fn => { owner = fn } }
}

test('关闭聊天和转交，工作台仍能自动新建、补跑及试跑，按实际输入和轮次查终态', async t => {
  const f = await fixture(t)
  assert.equal(f.host.modules.chat, undefined)
  const projects = await f.ok({ action: 'projects' })
  assert.equal(projects.projects.length, 2)
  assert.ok(!JSON.stringify(projects).includes('path'))
  const item = await f.create(undefined, { misfirePolicy: 'catchup_latest' })
  assert.equal(item.source, 'owner')
  assert.equal(item.target.threadId, null)
  t.mock.timers.setTime(first)
  await f.scan()
  const [running] = await f.until(rows => rows[0]?.status === 'running')
  assert.equal(running.delivery, 'accepted')
  assert.equal(running.threadId, f.calls[0].threadId)
  assert.equal(running.turnId, f.calls[0].turnId)
  assert.equal(running.projectId, f.projectId)
  const start = f.requests.find(r => r.op === 'start')
  assert.equal(f.workspace.handleScheduledWork(start).data.turnId, running.turnId)
  const conflict = f.workspace.handleScheduledWork({ ...start, args: { ...start.args, prompt: '其他输入' } })
  assert.equal(conflict.data.status, 'failed')
  assert.equal(f.calls.length, 1)
  await f.open()
  assert.equal((await f.runs())[0].status, 'running')
  f.calls[0].finish()
  await f.until(rows => rows[0].status === 'success')
  t.mock.timers.setTime(first + 3 * 86400000 + 600000)
  await f.scan()
  const [latest] = await f.until(rows => rows[0]?.trigger === 'catchup_latest' && rows[0].status === 'running')
  assert.notEqual(latest.threadId, running.threadId)
  f.calls[1].finish('failed')
  await f.until(rows => rows[0].status === 'failed')
  const [before] = await f.list()
  await f.ok(trial(before))
  const [third] = await f.until(rows => rows[0].trigger === 'trial' && rows[0].status === 'running')
  assert.equal(new Set([third.threadId, latest.threadId, running.threadId]).size, 3)
  f.calls[2].finish()
  await f.until(rows => rows[0].status === 'success')
  assert.deepEqual(await f.list(), [before])
  assert.equal(f.calls.length, 3)
  assert.equal((await f.ok({ action: 'runs', id: item.id })).runs.length, 3)
})

test('指定会话等待正常审批，只保留一个待执行位置，保留草稿和原会话，撤权拦截', async t => {
  const f = await fixture(t)
  const threadId = await f.manual()
  const target = { projectId: f.projectId, threadId }
  assert.equal((await f.ok({ action: 'sessions', projectId: f.projectId })).sessions[0].threadId, threadId)
  assert.equal((await f.request({ ...base, action: 'create', actor: 'work', target: { ...target, projectId: f.other } })).ok, false)
  const item = await f.create(target)
  f.ui('saveDraft', { threadId, draft: '未发草稿' })
  const pending = f.calls[0].approve({ title: '请确认', detail: '等待主人', options: [{ id: 'allow', label: '允许' }, { id: 'deny', label: '拒绝' }] })
  await tick()
  await f.ok(trial(item))
  await f.until(rows => rows[0].reason === 'approval_pending')
  await Promise.all([f.ok(trial(item)), f.ok(trial(item))])
  assert.equal((await f.runs()).length, 1)
  const row = f.ui('snapshot').state.threads.find(row => row.id === threadId)
  assert.equal(row.draft, '未发草稿')
  assert.equal(row.followUps.length, 0)
  assert.equal(f.calls.length, 1)
  f.ui('answer', { threadId, turnId: row.turnId, approvalId: row.approvals[0].id, optionId: row.approvals[0].options[1].id })
  assert.equal(await pending, 'deny')
  f.calls[0].finish()
  await tick()
  await f.scan()
  const [live] = await f.until(rows => rows[0].status === 'running')
  assert.equal(live.threadId, threadId)
  assert.notEqual(live.turnId, row.turnId)
  assert.equal(f.ui('snapshot').state.threads[0].draft, '未发草稿')
  f.calls[1].finish()
  await f.until(rows => rows[0].status === 'success')
  f.permission(false)
  assert.equal((await f.request(trial(item))).error.code, 'DISABLED')
  assert.equal(f.calls.length, 2)
})

test('收尾后即使已手动恢复也自动暂停，重选才恢复；删除不改投，手动停用保持', async t => {
  const f = await fixture(t)
  const threadId = await f.manual()
  const item = await f.create({ projectId: f.projectId, threadId })
  await f.ok(trial(item))
  await f.until(rows => rows[0].reason === 'session_busy')
  f.calls[0].finish()
  await tick()
  f.ui('setSettled', { threadId, settled: true })
  assert.deepEqual((await f.ok({ action: 'sessions', projectId: f.projectId })).sessions, [])
  f.ui('setSettled', { threadId, settled: false })
  await f.scan()
  await f.until(rows => rows[0].status === 'skipped')
  const [paused] = await f.list()
  assert.equal(paused.enabled, false)
  assert.equal(paused.pauseReason, 'thread_settled')
  assert.equal((await f.request({ action: 'enable', ...ref(paused) })).ok, false)
  const resumed = (await f.ok({ action: 'update', ...ref(paused), target: { projectId: f.projectId, threadId } })).item
  assert.equal(resumed.enabled, true)
  f.ui('deleteThread', { threadId })
  const [deleted] = await f.list()
  assert.equal(deleted.pauseReason, 'thread_missing')
  const reset = (await f.ok({ action: 'update', ...ref(deleted), target: { projectId: f.projectId } })).item
  assert.equal(reset.enabled, true)
  const stopped = (await f.ok({ action: 'disable', ...ref(reset) })).item
  const edited = await f.ok({ action: 'update', ...ref(stopped), target: { projectId: f.other } })
  assert.equal(edited.item.enabled, false)
  assert.equal(f.calls.length, 1)
})

test('代建只接受本轮主人与同项目引用，禁改派，不向私聊、汇报、旧日程或工作台命令暴露管理能力', async t => {
  const f = await fixture(t, { chat: true, memories: true })
  const name = 'work_schedule_create'
  const chat = f.host.runtime
  let previous, built, activeTool, stale, denied, duplicate
  f.owner(async handoff => {
    activeTool = handoff
    const projects = (await handoff.execute('work_project_list', {})).data.projects
    previous = projects[0].projectRef
    denied = await handoff.execute(name, { ...base, projectRef: previous })
  })
  await chat.send('我每天都在想这个项目')
  assert.equal(denied.ok, false)
  await chat.send('不要创建工作台定时任务，只看一下项目情况')
  assert.equal(denied.ok, false)
  f.owner(async handoff => {
    activeTool = handoff
    stale = await handoff.execute(name, { ...base, projectRef: previous })
    const projects = (await handoff.execute('work_project_list', {})).data.projects
    const args = { ...base, projectRef: projects[0].projectRef }
    assert.equal((await handoff.execute(name, { ...args, itemIndex: 1000 })).ok, false)
    assert.equal((await handoff.execute(name, { ...args, prompt: '/compact' })).ok, false)
    assert.equal((await handoff.execute(name, { ...args, title: '/Users/example/secrets.txt' })).ok, false)
    built = await handoff.execute(name, args)
    duplicate = await handoff.execute(name, args)
  })
  const result = await chat.send('请帮我在测试项目每天九点安排工作台任务')
  assert.ok(result.ok, result.error)
  assert.equal(stale.ok, false)
  assert.deepEqual(built, { ok: true, data: { outcome: 'scheduled' } })
  assert.equal(duplicate.ok, false)
  assert.equal((await activeTool.execute(name, {})).ok, false)
  assert.equal(chat.tools.has(name), false)
  const [item] = await f.list()
  assert.equal(item.actor, 'work')
  assert.equal(item.source, 'yueyue')
  assert.equal(item.target.projectId, f.projectId)
  assert.equal((await f.list()).length, 1)
  assert.ok(!JSON.stringify(item).includes('projectRef'))
  for (const patch of [{ source: 'owner' }, { actor: 'yueyue' }]) {
    assert.equal((await f.request({ ...ref(item), action: 'update', ...patch })).ok, false)
  }
  const tool = bindScheduleToolRunner(f.host.modules.schedule.service)
  assert.deepEqual((await tool.run({ action: 'list' })).items, [])
  for (const action of ['update', 'delete', 'enable', 'disable']) {
    await assert.rejects(tool.run({ action, ...ref(item), title: '越权' }), { code: 'NOT_FOUND' })
  }
  await assert.rejects(tool.run({ action: 'create', actor: 'work', target: item.target, ...base }))
  assert.deepEqual((await (await fetch('http://127.0.0.1:' + f.host.port + ROUTES.schedule)).json()).items, [])
  const invalid = { type: 'scheduledWork', op: 'start', requestId: 'ui', args: {} }
  assert.equal(f.workspace.handle(invalid).ok, false)
  assert.equal(f.workspace.handleScheduledWork({ ...invalid, op: 'create' }).ok, false)
  f.handoff(false)
  f.host.setEnabled({ id: 'work.handoff', enabled: false, revision: f.host.catalog.revision })
  f.owner(async handoff => { denied = await handoff.execute(name, { ...base, projectRef: previous }) })
  await chat.send('每天九点完成同一任务')
  assert.equal(denied.ok, false)
  let internal
  f.owner(async handoff => { internal = await handoff.execute(name, {}) })
  const notice = await chat.deliver(chat.sessionId, '每天九点安排工作', { source: { kind: 'chonkyfish-schedule' } })
  await notice.done
  assert.equal(internal.ok, false)
  await f.ok(trial(item))
  await f.until(rows => rows[0].status === 'running')
  assert.equal(f.calls[0].memoryCommand, undefined)
  f.calls[0].onEvent({ type: 'delta', id: 'answer', text: '工作结果不可汇报', phase: 'final_answer' })
  f.calls[0].finish()
  await f.until(rows => rows[0].status === 'success')
  assert.equal(f.events.some(frame => frame.type === 'companionReportEvent'), false)
  f.handoff(true)
  const sessions = f.workspace.handleCompanion({ type: 'companionHandoff', op: 'session_list', args: {},
    requestId: 'check', origin: { sessionId: 'desktop', epoch: 'e', messageId: 'm' } })
  assert.deepEqual(sessions.data.sessions, [])
  const resultProjects = f.workspace.handleCompanion({ type: 'companionHandoff', op: 'project_list', args: {},
    requestId: 'projects', origin: { sessionId: 'desktop', epoch: 'e', messageId: 'm' } })
  assert.equal(resultProjects.data.projects[0].sessionCount, 0)
  assert.doesNotMatch(JSON.stringify(chat.getEntries()), /工作台专属|工作结果不可汇报/)
})

test('指定会话代建拒绝跨项目，权限撤回后出队不投递，暂停删除后保留原记录', async t => {
  const f = await fixture(t, { chat: true })
  const threadId = await f.manual()
  let rejected, built, sessionRef, origin
  f.owner(async handoff => {
    const projects = (await handoff.execute('work_project_list', {})).data.projects
    const sessions = (await handoff.execute('work_session_list', { projectRef: projects[0].projectRef })).data.sessions
    sessionRef = sessions[0].sessionRef
    const args = { ...base, sessionRef }
    rejected = await handoff.execute('work_schedule_create', { ...args, projectRef: projects[1].projectRef })
    built = await handoff.execute('work_schedule_create', { ...args, projectRef: projects[0].projectRef })
  })
  await f.host.runtime.send('请每周安排工作台定时任务')
  assert.equal(rejected.ok, false)
  assert.ok(built.ok, JSON.stringify(built))
  origin = f.requests.find(r => r.op === 'delegate').args.origin
  const [item] = await f.list()
  assert.equal(item.target.threadId, threadId)
  await f.ok(trial(item))
  await f.until(rows => rows[0].reason === 'session_busy')
  f.host.setEnabled({ id: 'work.workspace', enabled: false, revision: f.host.catalog.revision })
  f.calls[0].finish()
  await tick()
  await f.scan()
  await f.until(rows => rows[0].reason === 'disabled')
  assert.equal(f.calls.length, 1)
  f.host.setEnabled({ id: 'work.workspace', enabled: true, revision: f.host.catalog.revision })
  await f.ok(trial(item))
  await f.until(rows => rows[0].status === 'running')
  const read = f.workspace.handleCompanion({ type: 'companionHandoff', op: 'session_read', requestId: 'late', args: { sessionRef }, origin })
  assert.equal(read.ok, false)
  f.calls[1].finish()
  await f.until(rows => rows[0].status === 'success')
  const paused = (await f.ok({ ...ref(item), action: 'disable' })).item
  await f.ok({ ...ref(paused), action: 'delete' })
  assert.equal((await f.list()).length, 0)
  assert.equal((await f.runs())[0].threadId, threadId)
})

test('私有工作管道复核与桌面相同的默认授权，停用后即时拒绝', async t => {
  const f = await fixture(t)
  const directory = join(f.homeRoot, DESKTOP.dataDir)
  const allowed = createPluginGrantReader(directory, [...workPlugins, scheduleGrant, managerGrant], new Set(f.host.catalog.active))
  assert.equal(DESKTOP.plugins.schema, 18)
  assert.ok(allowed(managerGrant))
  const request = { type: 'scheduledWork', requestId: 'request', op: 'projects', args: {} }
  const output = new PassThrough()
  await serveWorkspace(Readable.from([Buffer.from(JSON.stringify(request) + '\n')]), output, f.workspace)
  const reply = JSON.parse(output.read().toString())
  assert.equal(reply.type, 'scheduledWorkResult')
  assert.equal(reply.requestId, request.requestId)
  assert.equal(reply.data.projects.length, 2)
  assert.equal(f.workspace.handle(request).ok, false)
  f.host.setEnabled({ id: spec.pluginId, enabled: false, revision: f.host.catalog.revision })
  assert.equal(allowed(managerGrant), false)
  assert.equal((await f.request({ action: 'projects' })).error.code, 'DISABLED')
})

test('工作库 51 升级保留项目、会话与草稿，旧目标从零次收尾开始', t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'work-schedule-upgrade-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const old = openDatabase(directory)
  try {
    old.db.exec(`
      INSERT INTO project(id,name,path,device,inode) VALUES('p','项目','project','1','2');
      INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('s','p','codex','主人草稿','2026-12-25T01:00:00Z');
      ALTER TABLE thread DROP COLUMN scheduleGeneration;
      PRAGMA user_version=51;
    `)
  } finally { old.close() }
  const current = openDatabase(directory)
  try {
    assert.equal(current.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.deepEqual({ ...current.db.prepare("SELECT projectId, draft, scheduleGeneration FROM thread WHERE id='s'").get() },
      { projectId: 'p', draft: '主人草稿', scheduleGeneration: 0 })
  } finally { current.close() }
})

test('工作宿主已启动但回执丢失，只按输入标识核对原轮次，不再发送', async t => {
  const f = await fixture(t, { loseReply: true })
  const item = await f.create()
  const result = await f.ok(trial(item))
  const [recovered] = await f.until(rows => rows[0]?.status === 'running')
  assert.equal(recovered.id, result.run.id)
  assert.equal(recovered.delivery, 'accepted')
  await tick()
  assert.equal(recovered.threadId, f.calls[0].threadId)
  assert.equal(recovered.turnId, f.calls[0].turnId)
  await f.open()
  f.calls[0].finish()
  await f.until(rows => rows[0]?.status === 'success')
  assert.equal(f.requests.filter(frame => frame.op === 'start').length, 1)
  assert.equal(f.calls.length, 1)
})
