import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { buildWorkFiles } from '../../../macos/build-work-helpers.mjs'
import { buildWorkIssue } from '../tools/build-work-issue.mjs'
import { issueBridge } from '../issue-bridge.ts'
import { petAvailable } from '../../page-server.ts'
import { openWorkspace } from '../store.ts'
import { launchArguments } from '../cli.ts'
import { projectTools } from './files.js'
import { encodeDraft, decodeDraft, draftSummary, copyableDraftText, rebindDraft, promptText, potetoPrompt, bloodlustPrompt, isBloodlustCommand, isCompactCommand, isNativeCommand } from '../algorithms/composer.ts'
import { titleOf } from '../timeline.ts'
import { runWorkApi } from '../../providers/work-api.ts'
import { matchesIssueSelection } from '../algorithms/issue-selection.ts'
import { promptBlocks } from '../protocol/attachments.ts'
import { defersHistory, handoffBudget, handoffText } from '../algorithms/handoff.ts'
import { requiresNewTurn, supportsTextOnly } from '../algorithms/follow-up.ts'
import { contextMonitorView, monitorView } from '../../ui/work/algorithms/monitor.ts'
import { parseCallMonitorData } from '../../ui/work/monitor-data.ts'

function fixture(t, issuesEnabled) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-turn-')))
  const directory = join(root, 'private'), project = join(root, 'private-client-sentinel')
  mkdirSync(project)
  mkdirSync(directory)
  const calls = [], frames = []
  const runner = {
    inspect: name => ({ available: ['codex', 'agy'].includes(name), model: '', reason: '' }),
    notices: () => true,
    run(options) {
      const response = Promise.withResolvers()
      const call = { ...options, finish(status = 'completed') { response.resolve({ status }) } }
      calls.push(call)
      options.signal.addEventListener('abort', () => call.finish('cancelled'))
      options.onEvent({ type: 'session', sessionId: 'cli-' + options.threadId, model: options.model || 'internal-model' })
      return response.promise
    },
  }
  let workspace
  function open(options = {}) {
    workspace = openWorkspace({ runner, directory, protectedRoots: [], issuesEnabled, ...options })
    workspace.subscribe(frame => frames.push(frame))
  }
  open()
  t.after(async () => { await workspace.close(); rmSync(root, { recursive: true, force: true }) })
  function request(type, args = {}, ok = true) {
    const response = workspace.handle({ requestId: randomUUID(), type, ...args })
    assert.equal(response.ok, ok, type + ' ' + response.error)
    return response
  }
  const create = (path = project, provider = 'codex') => {
    const { projectId } = request('openProject', { path })
    return request('createThread', { provider, projectId }).threadId
  }
  const draft = (threadId, draft = '工作内容') => {
    request('saveDraft', { threadId, draft })
    return { threadId, draft, inputId: randomUUID() }
  }
  const thread = id => request('snapshot').state.threads.find(t => t.id === id)
  const dbFile = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  async function reopen(migrate, options) {
    await workspace.close()
    if (migrate) {
      const db = new DatabaseSync(dbFile)
      try { typeof migrate === 'function' ? migrate(db) : db.exec(migrate) }
      finally { db.close() }
    }
    open(options)
  }
  async function start(threadId, text) {
    const { turnId } = request('startTurn', draft(threadId, text))
    await setImmediate()
    return { turnId, call: calls.at(-1) }
  }
  async function finish(call = calls.at(-1), status = 'completed') {
    call.finish(status)
    await setImmediate()
  }
  async function complete(threadId, text, onCall, status = 'completed') {
    const { turnId } = request('startTurn', draft(threadId, text))
    await setImmediate()
    const call = calls.at(-1)
    onCall?.(call)
    call.finish(status)
    await setImmediate()
    return turnId
  }
  const notices = () => frames.filter(item => item.kind)
  return { create, thread, request, project, directory, root, runner, calls, frames, notices, draft, open,
    dbFile, reopen, start, finish, complete,
    handle: body => workspace.handle({ requestId: randomUUID(), ...body }),
    close: () => workspace.close() }
}

test('工作台不再接收、展示或传递旧 AGY 权限字段', async t => {
  const { request, thread, draft, calls, finish, project, dbFile } = fixture(t)
  const { projectId } = request('openProject', { path: project })
  const threadId = randomUUID()
  const body = { threadId, provider: 'agy', projectId, draft: 'hello' }
  request('saveSessionDraft', { ...body, agyPermission: 'ask' }, false)
  request('saveSessionDraft', body)
  const db = new DatabaseSync(dbFile)
  try { db.prepare("UPDATE thread SET agyPermission='ask' WHERE id=?").run(threadId) }
  finally { db.close() }
  request('saveDraft', { threadId, draft: '', agyPermission: 'full' }, false)
  request('saveDraft', { threadId, draft: 'hello' })
  assert.ok(!Object.hasOwn(thread(threadId), 'agyPermission'))
  request('startTurn', draft(threadId))
  await setImmediate()
  assert.ok(!Object.hasOwn(calls[0], 'agyPermission'))
  await finish(calls[0])
})

test('AGY 工作会话固定使用全权限启动参数', () => {
  const args = ['acp', '--stdio', '--dangerously-skip-permissions']
  assert.deepEqual(launchArguments('agy'), args)
  assert.deepEqual(launchArguments('agy', { agyPermission: 'ask' }), args)
})

test('无项目首次发送才分配独立目录，重开和分叉沿用原目录', async t => {
  const { request, thread, draft, calls, start, finish, reopen, root } = fixture(t)
  const { projectId, state } = request('openScratch')
  const base = join(root, DESKTOP.files.workScratch)
  assert.equal(state.projects[0].scratch, true)
  assert.equal(state.projects[0].name, '无项目')
  assert.equal(request('openScratch').projectId, projectId)
  request('openProject', { path: base }, false)
  request('removeProject', { projectId }, false)
  request('pinProject', { projectId, pinned: 'true' }, false)
  request('pinProject', { projectId, pinned: true })
  const create = () => request('createThread', { projectId, provider: 'codex' }).threadId
  const a = create(), b = create()
  assert.deepEqual(readdirSync(base), [])
  async function send(id) {
    const { call } = await start(id, 'Review files in my workspace 中文')
    assert.equal(call.threadId, id)
    call.onEvent({ type: 'delta', text: '完成' })
    await finish(call)
    const current = thread(id)
    assert.equal(current.worktreePath, call.project.path)
    assert.equal(current.canDeleteWorktree, false)
    return call.project.path
  }
  const path = await send(a)
  assert.equal(path[base.length], sep)
  assert.match(path.slice(base.length + 1), /^\d{4}-\d\d-\d\d-review-files-in-my-workspace-[a-z0-9]{8}$/)
  writeFileSync(join(path, 'test'), 'saved')
  const other = await send(b)
  assert.notEqual(path, other)
  assert(!existsSync(join(other, 'test')))
  await reopen()
  assert.equal(request('snapshot').state.projects[0].pinned, true)
  assert.equal(await send(a), path)
  const messageId = thread(a).messages.find(m => m.role === 'assistant').id
  const fork = request('forkThread', { threadId: a, messageId }).threadId
  assert.equal(await send(fork), path)
  assert.equal(readdirSync(base).length, 2)
  assert.equal(readFileSync(join(path, 'test'), 'utf8'), 'saved')
  request('deleteThread', { threadId: fork })
  assert.equal(readFileSync(join(path, 'test'), 'utf8'), 'saved')
  // Replacing a conversation folder must not redirect a resumed CLI to its parent.
  renameSync(path, path + '-saved')
  mkdirSync(path)
  assert.equal(thread(a).worktreeUnavailable, true)
  const count = calls.length
  request('startTurn', draft(a), false)
  assert.equal(calls.length, count)
})

test('无项目不能继承外层仓库', t => {
  const { request, root } = fixture(t)
  mkdirSync(join(root, DESKTOP.files.gitMetadata))
  assert.match(request('openScratch', {}, false).error, /Git/)
})

const question = {
  title: '项目变更', detail: '工作台私有正文',
  options: [{ id: 'once', label: '允许本次' }, { id: 'no', label: '拒绝' }],
}

test('过程消息与最终回复各自更新，保存后不把分析内容交接给其他执行器', async t => {
  const { create, request, thread, calls, start, complete, reopen } = fixture(t)
  const id = create(undefined, 'agy')
  await complete(id, undefined, ({ onEvent: emit }) => {
    emit({ type: 'step', id: 1, kind: 'reasoning', title: '分析', detail: '仅供查看', status: 'completed' })
    emit({ type: 'delta', id: 2, text: '进度' })
    emit({ type: 'delta', id: 2, text: '旧'.repeat(DESKTOP.work.maxMessageChars) })
    emit({ type: 'delta', id: 3, text: '最终' })
    emit({ type: 'delta', id: 2, text: '新进度', replace: true })
    emit({ type: 'delta', id: 3, text: '回复' })
  })
  await reopen()
  const replies = thread(id).messages.filter(row => row.role === 'assistant')
  assert.deepEqual(replies.map(row => row.text), ['新进度', '最终回复'])
  assert(replies.every(row => row.status === 'start'))
  request('saveDraft', { threadId: id, provider: 'codex', model: '', draft: '继续' })
  await start(id)
  assert.match(calls[1].handoff, /最终回复/)
  assert.doesNotMatch(calls[1].handoff, /仅供查看|旧/)
  calls[1].finish()
})

test('看板独立保存，重启后完整恢复，切换执行器不交接页面脚本', async t => {
  const { create, request, thread, calls, start, complete, reopen } = fixture(t)
  const id = create()
  const text = '<!doctype html><html><script>/*' + 'x'.repeat(DESKTOP.work.maxMessageChars) + '*/</script></html>'
  await complete(id, undefined, call => {
    call.onEvent({ type: 'visual', text })
    call.onEvent({ type: 'delta', text: '看板说明' })
  })
  await reopen()
  const rows = thread(id).messages
  assert.deepEqual(rows.map(row => row.role), ['user', 'visual', 'assistant'])
  assert.equal(rows[1].text, text)
  request('saveDraft', { threadId: id, provider: 'agy', model: '', draft: '继续' })
  await start(id)
  assert.match(calls[1].handoff, /看板说明/)
  assert.doesNotMatch(calls[1].handoff, /<script>/)
  calls[1].finish()
})

test('会话列表只列已受理过的执行器，按首次使用排序，运行时间不随审批和草稿重置', async t => {
  const { create, request, thread, calls, project, draft, finish, complete, reopen } = fixture(t)
  const id = create(project, 'agy')
  assert.deepEqual(thread(id).usedProviders, [])
  assert.equal(thread(id).startedAt, null)
  const { state } = request('startTurn', draft(id))
  const [accepted] = state.threads
  assert.equal(accepted.startedAt, accepted.updatedAt)
  assert(Number.isFinite(Date.parse(accepted.startedAt)))
  assert.deepEqual(accepted.usedProviders, ['agy'])
  await setImmediate()
  const [first] = calls
  assert(!Object.hasOwn(first, 'deviceName'))
  await setTimeout(5)
  draft(id, '下一条消息')
  assert.notEqual(thread(id).updatedAt, accepted.startedAt)
  assert.equal(thread(id).startedAt, accepted.startedAt)
  const permission = first.approve(question)
  const waiting = thread(id)
  assert.equal(waiting.startedAt, accepted.startedAt)
  assert.deepEqual(waiting.completedTurns, {})
  const [approval] = waiting.approvals
  request('answer', { threadId: id, turnId: waiting.turnId, approvalId: approval.id, optionId: approval.options[0].id })
  await permission
  await finish(first)
  assert.equal(thread(id).startedAt, null)
  const timing = thread(id).completedTurns[accepted.turnId]
  assert.equal(timing.startedAt, accepted.startedAt)
  assert(Date.parse(timing.completedAt) >= Date.parse(timing.startedAt))
  for (const provider of ['codex', 'agy', 'codex']) {
    const before = thread(id).usedProviders
    request('saveDraft', { threadId: id, provider, model: '', draft: '仅切换' })
    assert.deepEqual(thread(id).usedProviders, before)
    await complete(id, undefined, () => {
      assert.deepEqual(thread(id).usedProviders, ['agy', 'codex'])
      assert.notEqual(thread(id).startedAt, accepted.startedAt)
    })
  }
  const current = request('snapshot').state
  assert.equal(typeof current.deviceName, 'string')
  assert(current.deviceName.trim() && !/[\r\n]/.test(current.deviceName))
  await reopen()
  assert.deepEqual(thread(id).usedProviders, ['agy', 'codex'])
  assert.equal(thread(id).startedAt, null)
  assert.deepEqual(thread(id).completedTurns[accepted.turnId], timing)
})

test('完成未读按会话和轮次保存，旧回执、分叉、草稿和重启不影响新结果', async t => {
  const { create, request, thread, calls, draft, reopen } = fixture(t)
  const threadId = create()
  async function finish(status = 'completed') {
    const { turnId } = request('startTurn', draft(threadId))
    assert.ok(!thread(threadId).unread)
    await setImmediate()
    calls.at(-1).onEvent({ type: 'delta', text: '工作结果' })
    calls.at(-1).finish(status)
    await setImmediate()
    return turnId
  }
  const old = await finish()
  await reopen('ALTER TABLE thread DROP COLUMN unread; PRAGMA user_version=27;')
  assert.ok(!thread(threadId).unread, '升级不能把旧记录当成新完成')
  const turnId = await finish()
  draft(threadId, '下一条草稿')
  const { updatedAt, messages } = thread(threadId)
  const fork = request('forkThread', { threadId, messageId: messages.at(-1).id }).threadId
  assert.ok(!thread(fork).unread)
  await reopen()
  request('markRead', { threadId, turnId: old })
  request('markRead', { threadId: fork, turnId })
  assert.equal(thread(threadId).unread, true)
  request('markRead', { threadId, turnId })
  assert.ok(!thread(threadId).unread)
  assert.equal(thread(threadId).updatedAt, updatedAt)
  assert.equal(thread(threadId).draft, '下一条草稿')
  await reopen()
  assert.ok(!thread(threadId).unread)
  await finish()
  assert.equal(thread(threadId).unread, true)
  request('setSettled', { threadId, settled: true })
  request('setSettled', { threadId, settled: false })
  assert.ok(!thread(threadId).unread)
  for (const status of ['failed', 'cancelled']) {
    await finish(status)
    assert.ok(!thread(threadId).unread)
  }
})

test('会话收尾独立于轮次完成，保留草稿，仅拒绝正在执行的会话，只有新受理的发送自动恢复', async t => {
  const { create, request, thread, calls, draft, reopen } = fixture(t)
  const id = create()
  const settle = (settled, ok = true) => request('setSettled', { threadId: id, settled }, ok)
  assert.equal(request('snapshot').state.supportsSettlement, true)
  assert.equal(thread(id).settledAt, null)
  settle(true, false)
  settle(false, false)
  const original = draft(id)
  const { turnId } = request('startTurn', original)
  settle(true, false)
  await setImmediate()
  settle(false, false)
  const waiting = calls[0].approve(question)
  settle(true, false)
  request('cancel', { threadId: id, turnId })
  settle(true, false)
  await waiting
  await setImmediate()
  assert.equal(thread(id).settledAt, null)
  for (const invalid of ['true', 1, 0, null, []]) settle(invalid, false)
  request('setSettled', { threadId: id, settled: true, settledAt: new Date().toISOString() }, false)
  const next = draft(id, '以后再处理')
  settle(true)
  const settled = thread(id)
  assert(Number.isFinite(Date.parse(settled.settledAt)))
  assert.equal(settled.settledAt, settled.updatedAt)
  assert.equal(settled.draft, next.draft)
  await setTimeout(5)
  settle(true)
  assert.deepEqual(thread(id), settled)
  await reopen()
  assert.deepEqual(thread(id), settled)
  settle(false)
  assert.equal(thread(id).settledAt, null)
  assert.equal(thread(id).draft, next.draft)
  settle(true)
  request('startTurn', original)
  request('startTurn', { ...next, draft: '过期' }, false)
  assert(thread(id).settledAt)
  assert.equal(calls.length, 1)
  request('startTurn', next)
  assert.equal(thread(id).settledAt, null)
  await setImmediate()
  calls[1].finish('unknown')
  await setImmediate()
  settle(true)
  assert(thread(id).settledAt)
})

function retentionFixture(t) {
  const clock = t.mock.timers
  clock.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.parse('2026-12-28T12:00:00.000Z') })
  const f = fixture(t)
  const configure = days => f.request('setSettledRetentionDays', { days }).state
  async function settle(project) {
    const id = f.create(project)
    await f.complete(id, undefined, call => call.onEvent({ type: 'delta', text: '已完成' }))
    f.request('setSettled', { threadId: id, settled: true })
    return id
  }
  return { ...f, configure, settle, clock, file: f.dbFile }
}

test('收尾保留期校验数字、升级 v44、持久化和关闭后重新启用', async t => {
  const { request, thread, reopen, configure, settle, clock } = retentionFixture(t)
  const days = () => request('snapshot').state.settledRetentionDays
  assert.equal(days(), 30)
  for (const value of [-1, 3651, 1.5, '7', true, null, NaN, Infinity, [], {}]) {
    request('setSettledRetentionDays', { days: value }, false)
  }
  request('setSettledRetentionDays', {}, false)
  request('setSettledRetentionDays', { days: 1, deleteWorktree: true }, false)
  assert.equal(days(), 30)
  const id = await settle()
  await reopen('ALTER TABLE settings DROP COLUMN settledRetentionDays; PRAGMA user_version=44')
  assert.equal(days(), 30)
  assert.equal(configure(3650).settledRetentionDays, 3650)
  await reopen()
  assert.equal(days(), 3650)
  assert.equal(configure(0).settledRetentionDays, 0)
  clock.tick(31 * 86_400_000)
  assert.ok(thread(id))
  await reopen()
  assert.equal(days(), 0)
  assert.ok(thread(id))
  assert.equal(configure(1).settledRetentionDays, 1)
  clock.tick(DESKTOP.work.settledRetention.intervalMs)
  assert.equal(thread(id), undefined)
})

test('收尾保留期只按 settledAt 满整天清理，恢复、续发和异常日期保留，刷新订阅且停机释放', async t => {
  const { request, create, complete, thread, frames, close, clock, file, configure, settle } = retentionFixture(t)
  configure(1)
  const due = await settle(), restored = await settle(), resumed = await settle(), invalid = await settle()
  const unsent = create()
  request('setSettled', { threadId: restored, settled: false })
  await complete(resumed)
  const db = new DatabaseSync(file)
  try {
    db.prepare('UPDATE thread SET settledAt=? WHERE id=?').run('2026-02-30T12:00:00.000Z', invalid)
    clock.tick(86_400_000 - 1)
    assert.ok(thread(due))
    const fresh = await settle()
    request('renameThread', { threadId: due, title: '只改标题' })
    const revision = request('snapshot').state.revision
    clock.tick(1)
    assert.equal(thread(due), undefined)
    clock.tick(DESKTOP.work.pushDelayMs)
    const update = frames.at(-1)
    assert.equal(update.type, 'update')
    assert.equal(update.state.revision, revision + 1)
    assert.deepEqual(new Set(update.state.threads.map(row => row.id)), new Set([restored, resumed, invalid, fresh, unsent]))
    await close()
    clock.tick(2 * 86_400_000)
    assert.ok(db.prepare('SELECT 1 FROM thread WHERE id=?').get(fresh))
  } finally { db.close() }
})

test('收尾保留期启动补清理，级联回收且保留分叉历史、项目和工作树文件', async t => {
  const { request, thread, runner, close, open, settle, file, project, root, clock } = retentionFixture(t)
  const due = await settle(), source = await settle()
  const messageId = thread(source).messages.find(m => m.role === 'assistant').id
  const fork = request('forkThread', { threadId: source, messageId }).threadId
  const history = thread(fork).messages
  await close()
  clock.tick(30 * 86_400_000)
  const tree = join(root, 'worktree')
  mkdirSync(tree)
  for (const path of [project, tree]) writeFileSync(join(path, 'keep'), '保留')
  const db = new DatabaseSync(file)
  try {
    const stat = statSync(tree, { bigint: true })
    db.prepare(`INSERT OR REPLACE INTO checkout(threadId,id,mode,branch,isRemote,startFromOrigin,path,device,inode)
      VALUES(?,?,'worktree','test',0,0,?,?,?)`).run(due, randomUUID(), tree, String(stat.dev), String(stat.ino))
    db.prepare('INSERT INTO episodeStream(id,threadId) VALUES(?,?)').run(randomUUID().replaceAll('-', ''), due)
    const released = [], removed = []
    runner.release = id => { released.push(id); if (id === due) throw new Error('release failed') }
    open({ details: () => ({ removed: ids => removed.push(...ids), close() {} }) })
    assert.equal(thread(due), undefined)
    assert.equal(thread(source), undefined)
    assert.deepEqual(thread(fork).messages, history)
    assert.deepEqual(new Set(released), new Set([due, source]))
    assert.deepEqual(new Set(removed), new Set(released))
    await close()
    for (const table of ['turn', 'message', 'checkout', 'providerSession']) {
      assert.equal(db.prepare('SELECT 1 FROM ' + table + ' WHERE threadId=?').get(due), undefined)
    }
    assert.equal(db.prepare('SELECT 1 FROM episodeStream WHERE threadId IS NULL').get(), undefined)
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
    for (const path of [project, tree]) assert.equal(readFileSync(join(path, 'keep'), 'utf8'), '保留')
  } finally { db.close() }
})

test('收尾保留期隔离单条删除失败，跳过运行、后台、任务绑定、脚本和受保护目录，下轮重试', async t => {
  const { close, open, thread, settle, file, root, clock, configure } = retentionFixture(t)
  const protectedRoot = join(root, 'protected')
  mkdirSync(protectedRoot)
  const failed = await settle(), running = await settle(), background = await settle()
  const script = await settle(), protectedId = await settle(protectedRoot), busy = await settle(), due = await settle()
  const { projectId } = thread(busy)
  await close()
  let workspaces
  open({ protectedRoots: [protectedRoot], details: services => {
    workspaces = services.workspaces
    return { hasRunningJobs: id => id === script, removed() {}, close() {} }
  } })
  configure(1)
  const operation = Promise.withResolvers()
  const updating = workspaces.withProject(projectId, () => operation.promise, { threadId: busy })
  const db = new DatabaseSync(file)
  try {
    db.prepare("UPDATE turn SET status='running' WHERE threadId=?").run(running)
    db.prepare("UPDATE turn SET status='background' WHERE threadId=?").run(background)
    db.exec(`CREATE TRIGGER fail_one BEFORE DELETE ON thread WHEN OLD.id='${failed}'
      BEGIN SELECT RAISE(ABORT, 'blocked'); END`)
    clock.tick(86_400_000)
    assert.equal(thread(due), undefined)
    for (const id of [failed, running, background, script, protectedId, busy]) assert.ok(thread(id))
    db.exec('DROP TRIGGER fail_one')
    operation.resolve()
    await updating
    clock.tick(DESKTOP.work.settledRetention.intervalMs)
    assert.equal(thread(failed), undefined)
    assert.equal(thread(busy), undefined)
    await close()
    open({ protectedRoots: [protectedRoot] })
    assert.equal(thread(running).status, 'unknown')
    assert.equal(thread(background).status, 'cancelled')
    assert.equal(thread(running).settledAt, null)
    assert.equal(thread(background).settledAt, null)
  } finally { operation.resolve(); db.close() }
})

test('v11 升级后旧会话保持未收尾，重复升级保留显式选择和后续草稿', async t => {
  const { create, request, thread, draft, complete, reopen } = fixture(t)
  const id = create()
  await complete(id)
  draft(id, '不要丢失')
  const reopenFromV11 = dropColumn => reopen((dropColumn ? 'ALTER TABLE thread DROP COLUMN settledAt;' : '') + 'PRAGMA user_version=11')
  const before = thread(id)
  await reopenFromV11(true)
  assert.deepEqual(thread(id), before)
  request('setSettled', { threadId: id, settled: true })
  const saved = thread(id)
  await reopenFromV11(false)
  assert.deepEqual(thread(id), saved)
})

test('模型按需刷新，逐个 CLI 推送，不创建会话，窗口进程关闭后停止推送', async t => {
  const { request, runner, frames, calls, close } = fixture(t)
  const registry = {
    codex: { available: true, modelsStatus: 'idle', models: [] },
    agy: { available: true, modelsStatus: 'idle', models: [] },
  }
  runner.inspect = name => registry[name]
  let changed, stopped = 0
  const requests = []
  runner.refreshModels = (onChange, onlyMissing) => {
    requests.push(onlyMissing)
    changed = onChange
    for (const item of Object.values(registry)) item.modelsStatus = 'loading'
  }
  runner.close = () => { stopped++ }
  const first = request('snapshot').state
  request('refreshModels', { provider: 'other' }, false)
  assert.equal(changed, undefined)
  request('loadModels')
  const loading = request('refreshModels').state
  assert.deepEqual(requests, [true, false])
  assert.equal(loading.revision, first.revision)
  assert.equal(loading.providers.agy.modelsStatus, 'loading')
  registry.codex = { available: true, modelsStatus: 'ready', models: [{ id: 'a', name: 'A' }] }
  changed()
  await setTimeout(DESKTOP.work.pushDelayMs + 15)
  assert.equal(frames.at(-1).type, 'update')
  assert.deepEqual(frames.at(-1).state.providers.codex, registry.codex)
  assert.equal(frames.at(-1).state.providers.agy.modelsStatus, 'loading')
  registry.agy = { available: true, modelsStatus: 'error', models: [], modelError: '暂不可用' }
  changed()
  await setTimeout(DESKTOP.work.pushDelayMs + 15)
  assert.equal(frames.length, 2)
  assert.deepEqual(frames.at(-1).state.providers.agy, registry.agy)
  assert.deepEqual(frames.at(-1).state.threads, [])
  assert.deepEqual(calls, [])
  await close()
  assert.equal(stopped, 1)
  changed()
  await setTimeout(DESKTOP.work.pushDelayMs + 15)
  assert.equal(frames.length, 2)
})

test('后台验证时可从本地缓存选模型和写草稿，验证通过前不执行', async t => {
  const { request, runner, calls, create, thread, draft } = fixture(t)
  const info = { available: false, checking: true, modelsStatus: 'ready', models: [{ id: 'cached', efforts: ['high'] }] }
  runner.inspect = () => info
  const id = create()
  request('saveDraft', { threadId: id, draft: '', model: 'cached', effort: 'high' })
  const command = draft(id, '先写草稿')
  request('startTurn', command, false)
  assert.equal(thread(id).model, 'cached')
  assert.equal(calls.length, 0)
  Object.assign(info, { available: true, checking: false })
  request('startTurn', command)
  await setImmediate()
  assert.equal(calls[0].effort, 'high')
})

test('交接为本轮正文、完整回复、附件和后续工作预留窗口，不截取半条历史', () => {
  const row = { provider: 'agy', role: 'assistant', text: '工作🐟"\n'.repeat(30000) + '最后一行' }
  const user = text => ({ provider: 'codex', role: 'user', text })
  const latest = user('最后的要求')
  const first = user('起始问题')
  const recent = { ...row, text: '最新回复' }
  const limit = handoffBudget('本轮输入')
  assert.equal(limit, 16000)
  const history = handoffText([first, user('a'.repeat(15500)), row, recent, latest], limit)
  assert(Buffer.byteLength(JSON.stringify(history)) <= limit)
  assert.match(history, /omitted 2 items/)
  assert.deepEqual(history.split('\n').slice(1).map(line => JSON.parse(line)), [first, recent, latest])
  assert.equal(handoffBudget('新', null, { used: 5000, size: 20000 }), 4995)
  const draft = encodeDraft('新', [{ kind:'image', path:'/tmp/a.jpg' }], { messageId:'r', text:'摘要', agents:[] })
  assert.equal(handoffBudget(draft, () => ({ text: 'x'.repeat(12000) }), { used: 0, size: 40000 }) < 4096, true)
  assert.equal(handoffBudget(draft, null, { used: 2000, size: 20000 }), 0)
  assert.equal(handoffText([row], 0), '')
  assert(defersHistory('/compact'))
  assert(defersHistory('/review 变更'))
  assert(!defersHistory('/tmp/work/notes.md'))
  for (const input of ['/api', '/api 检查', '/var/log/app', '/help 页面', '/compact 参数']) {
    assert.equal(defersHistory(input), false)
    assert.equal(requiresNewTurn(input), false)
  }
  assert.equal(requiresNewTurn('/compact'), true)
})

test('agy 分叉长对话只交接完整的历史条目，保留本轮输入，重命名不影响草稿、原会话和执行', async t => {
  const { create, thread, request, draft, calls, start, finish, complete, reopen } = fixture(t)
  const parent = create(undefined, 'agy')
  await complete(parent, '开始任务', call => call.onEvent({ type:'delta', id:'answer', text:'旧'.repeat(DESKTOP.work.maxMessageChars) + '尾部片段' }))
  const messageId = thread(parent).messages.find(m => m.role === 'assistant').id
  const { threadId } = request('forkThread', { threadId:parent, messageId })
  const oversized = encodeDraft('保留输入', [], { messageId, text:'超长回答', agents:[] })
  const rejected = request('startTurn', draft(threadId, oversized), false)
  assert.match(rejected.error, /上下文不足/)
  assert.equal(thread(threadId).draft, oversized)
  assert.equal(calls.length, 1)
  const send = draft(threadId, '新'.repeat(2240) + '文末要求')
  request('renameThread', { threadId, title:'  自定义标题 🐟  ' })
  assert.equal(thread(threadId).title, '自定义标题 🐟')
  assert.equal(thread(threadId).draft, send.draft)
  assert.equal(thread(parent).title, '开始任务')
  request('startTurn', send)
  await setImmediate()
  assert.equal(calls[1].text, send.draft)
  assert.match(calls[1].handoff, /开始任务/)
  assert.doesNotMatch(calls[1].handoff, /旧|尾部片段/)
  assert(Buffer.byteLength(calls[1].handoff) <= DESKTOP.work.handoff.tokenCap)
  request('renameThread', { threadId, title:'进行中' })
  assert.equal(calls[1].signal.aborted, false)
  await finish(calls[1])
  request('setSettled', { threadId, settled:true })
  for (const title of ['  ', 'a\nb', '🐟'.repeat(DESKTOP.work.maxTitleChars + 1), 9]) {
    request('renameThread', { threadId, title }, false)
  }
  request('renameThread', { threadId, title:'已收尾' })
  await reopen()
  assert.equal(thread(threadId).title, '已收尾')
  assert(thread(threadId).settledAt)
  assert.equal(thread(threadId).messages.at(-1).text, send.draft)
})

test('运行中改选模型，旧回执不覆盖新选择，追加消息排入下一轮', async t => {
  const { request, create, calls, thread, draft } = fixture(t)
  const threadId = create()
  const { turnId } = request('startTurn', draft(threadId))
  request('saveDraft', { threadId, model: 'other-model', draft: '继续' })
  await setImmediate()
  assert.equal(thread(threadId).model, 'other-model')
  assert.equal(thread(threadId).canSteer, false)
  calls[0].onSteerReady(() => assert.fail('不应交给上一轮'))
  const inputId = randomUUID()
  request('followUp', { threadId, turnId, draft: '继续', inputId, mode: 'steer' })
  assert.equal(thread(threadId).followUps[0].state, 'queued')
  calls[0].finish()
  await setImmediate()
  await setImmediate()
  assert.equal(calls[1].model, 'other-model')
  assert.equal(calls[1].text, '继续')
  calls[1].finish()
})

test('切换只在发送时交接当前线程成功的对话，失败重试不丢历史，重开后恢复各自的会话', async t => {
  const { create, request, draft, calls, thread, start, complete, reopen } = fixture(t)
  const id = create()
  await complete(id, '上一轮问题', call => {
    request('saveDraft', { threadId: id, provider: 'agy', draft: '运行期间', model: '' })
    assert.equal(thread(id).provider, 'agy')
    call.onEvent({ type: 'step', id: 'tool', title: '工具步骤', detail: '不应交接的工具数据' })
    call.onEvent({ type: 'diff', text: '不应交接的差异' })
    call.onEvent({ type: 'delta', text: '上一轮回答' })
  })
  await complete(create(), '别的线程')
  request('saveDraft', { threadId: id, provider: 'agy', draft: '换 CLI', model: '' })
  assert.equal(thread(id).lastProvider, 'codex')
  await reopen()
  const command = draft(id, '下一轮')
  request('startTurn', { ...command, expectedProvider: 'codex' }, false)
  request('startTurn', { ...command, expectedProvider: 'agy' })
  await setImmediate()
  assert.equal(calls[2].sessionId, null)
  assert.match(calls[2].handoff, /上一轮问题/)
  assert.match(calls[2].handoff, /上一轮回答/)
  assert.doesNotMatch(calls[2].handoff, /不应交接|下一轮|别的线程/)
  calls[2].finish('failed')
  await setImmediate()
  await complete(id, '重试', call => assert.equal(call.handoff, calls[2].handoff))
  await reopen()
  request('saveDraft', { threadId: id, provider: 'codex', draft: '', model: '' })
  await start(id, '再次切换')
  assert.equal(calls[4].sessionId, 'cli-' + id)
  assert.match(calls[4].handoff, /重试/)
  assert.doesNotMatch(calls[4].handoff, /上一轮|下一轮/)
})

test('草稿可指定列表外的模型，离线保存与重启保留选择，切换 CLI 时不串用', async t => {
  const { request, runner, project, thread, reopen } = fixture(t)
  const projectId = request('openProject', { path: project }).projectId
  const threadId = randomUUID(), model = 'codex/test-v1'
  const local = { projectId, threadId, provider: 'codex', draft: '文档', model }
  const registry = {
    codex: { available: true, modelsStatus: 'ready', models: [{ id: model, name: '测试模型' }] },
    agy: { available: true, modelsStatus: 'ready', models: [{ id: 'agy-fast', name: '测试模型' }] },
  }
  runner.inspect = name => registry[name]
  for (const invalid of ['测试模型', null, {}, 1, '--opt', 'bad\nmodel', 'm'.repeat(DESKTOP.work.maxRequestIdChars + 1)]) {
    request('saveSessionDraft', { ...local, model: invalid }, false)
  }
  assert.equal(thread(threadId), undefined)
  request('saveSessionDraft', { ...local, model: 'other' })
  assert.equal(thread(threadId).model, 'other')
  request('saveSessionDraft', local)
  await reopen()
  registry.codex.available = false
  registry.agy.available = false
  request('saveSessionDraft', { ...local, provider: 'agy', model: 'agy-fast' })
  assert.equal(thread(threadId).model, 'agy-fast')
  request('saveSessionDraft', { ...local, draft: '离线保存' })
  request('saveDraft', { threadId, draft: '继续写作' })
  assert.equal(thread(threadId).model, model)
  assert.equal(thread(threadId).draft, '继续写作')
  registry.agy.available = true
  request('saveSessionDraft', { projectId, threadId, draft: '换 CLI', provider: 'agy' })
  assert.equal(thread(threadId).model, '')
  request('saveSessionDraft', { ...local, provider: 'agy', model: 'agy-fast' })
  assert.equal(thread(threadId).model, 'agy-fast')
  request('saveSessionDraft', { ...local, provider: 'agy', model: '' })
  assert.equal(thread(threadId).model, '')
})

test('只有明确选择的 Codex 模型接受对应思考强度，离线编辑保留选择，换模型或 CLI 时重置', async t => {
  const { request, project, thread, runner, reopen } = fixture(t)
  const projectId = request('openProject', { path: project }).projectId
  const threadId = randomUUID()
  const local = { threadId, projectId, provider: 'codex', draft: '起草', model: 'pro', effort: 'high' }
  const info = { available: true, modelsStatus: 'ready', models: [
    { id: 'pro', efforts: ['low', 'high'] }, { id: 'fast', efforts: ['low'] }, { id: 'basic' },
  ] }
  runner.inspect = () => info
  for (const patch of [
    { model: '' }, { provider: 'agy' },
    { effort: ['high'] }, { effort: null }, { effort: 'high\n' },
  ]) request('saveSessionDraft', { ...local, ...patch }, false)
  assert.equal(thread(threadId), undefined)
  request('saveSessionDraft', local)
  await reopen()
  assert.equal(thread(threadId).effort, 'high')
  info.available = false
  request('saveSessionDraft', { ...local, draft: '离线编辑' })
  request('saveDraft', { threadId, draft: '继续写作' })
  request('saveDraft', { threadId, draft: '继续写作', effort: 'medium' })
  assert.equal(thread(threadId).draft, '继续写作')
  assert.equal(thread(threadId).effort, 'medium')
  info.available = true
  request('saveDraft', { threadId, draft: '', model: 'fast' })
  assert.equal(thread(threadId).effort, '')
  request('saveDraft', { threadId, draft: '', effort: 'low' })
  assert.equal(thread(threadId).effort, 'low')
  request('saveSessionDraft', { threadId, projectId, provider: 'agy', draft: '', model: 'fast' })
  assert.equal(thread(threadId).effort, '')
})

test('受理时核对思考强度，运行中可改下轮选择，同一会话可调整并回到默认值', async t => {
  const { request, create, thread, runner, calls } = fixture(t)
  const entry = { id: 'pro', efforts: ['medium', 'xhigh'] }
  runner.inspect = () => ({ available: true, modelsStatus: 'ready', models: [entry] })
  const threadId = create()
  const first = { threadId, draft: '分析', inputId: randomUUID(), expectedModel: 'pro', expectedEffort: 'xhigh' }
  request('saveDraft', { threadId, draft: first.draft, model: 'pro', effort: 'xhigh' })
  for (const expectedEffort of ['medium', '', false, 'xhigh\0']) request('startTurn', { ...first, expectedEffort }, false)
  assert.equal(calls.length, 0)
  assert.equal(thread(threadId).draft, first.draft)
  entry.efforts.pop() // Cached choices cannot veto an already saved effort.
  request('startTurn', first)
  const next = { threadId, draft: '继续' }
  request('saveDraft', { ...next, effort: 'medium' })
  await setImmediate()
  assert.equal(calls[0].effort, 'xhigh')
  assert.equal(thread(threadId).effort, 'medium')
  request('saveDraft', { ...next, effort: '' })
  request('saveDraft', { ...next, effort: 'xhigh' })
  calls[0].finish()
  await setImmediate()
  for (const effort of ['medium', '']) {
    request('saveDraft', { ...next, effort })
    request('startTurn', { ...next, inputId: randomUUID(), expectedEffort: effort })
    await setImmediate()
    assert.equal(calls.at(-1).effort, effort)
    assert.equal(calls.at(-1).sessionId, 'cli-' + threadId)
    calls.at(-1).finish()
    await setImmediate()
  }
})

test('受理时核对模型，运行中允许写后续草稿，空闲后同一 CLI 会话可切换模型', async t => {
  const { request, create, thread, calls, runner, finish, reopen } = fixture(t)
  const info = { available: true, modelsStatus: 'ready', models: [{ id: 'fast' }, { id: 'pro' }] }
  runner.inspect = () => info
  const threadId = create()
  const first = { threadId, draft: '第一条', inputId: randomUUID(), expectedModel: 'fast' }
  request('saveDraft', { threadId, draft: first.draft, model: 'fast' })
  for (const expectedModel of ['pro', '', 'fast\0', false]) request('startTurn', { ...first, expectedModel }, false)
  assert.equal(calls.length, 0)
  assert.equal(thread(threadId).draft, first.draft)
  request('startTurn', first)
  const next = { threadId, draft: '继续' }
  request('saveDraft', { ...next, model: 'pro' })
  await setImmediate()
  assert.equal(calls[0].model, 'fast')
  assert.equal(thread(threadId).model, 'pro')
  assert.equal(thread(threadId).draft, next.draft)
  await finish(calls[0])
  request('saveDraft', { ...next, provider: 'agy' }, false)
  request('saveDraft', { ...next, model: 'pro' })
  await reopen()
  assert.equal(thread(threadId).model, 'pro')
  const input = { ...next, inputId: randomUUID(), expectedModel: 'pro' }
  // A stale list must not block a saved selection or switch to the default.
  info.models.pop()
  request('startTurn', input)
  await setImmediate()
  assert.equal(calls[1].model, 'pro')
  assert.equal(calls[1].changeModel, true)
  assert.equal(calls[1].sessionId, 'cli-' + threadId)
  calls[1].finish()
  await setImmediate()
  request('saveDraft', { ...next, model: '' })
  request('startTurn', { ...next, inputId: randomUUID(), expectedModel: '' })
  await setImmediate()
  assert.equal(calls[2].model, '')
  assert.equal(calls[2].sessionId, 'cli-' + threadId)
})

test('草稿按稳定标识保存，明确切换项目或执行器，首次受理才进入会话并锁定绑定', async t => {
  const { request, thread, calls, project, root, reopen } = fixture(t)
  const path = join(root, 'other')
  mkdirSync(path)
  const projectId = request('openProject', { path: project }).projectId
  const targetProjectId = request('openProject', { path }).projectId
  assert.deepEqual(request('snapshot').state.threads, [])
  const threadId = randomUUID(), draft = '待发送的内容'
  const body = { threadId, projectId, provider: 'codex', draft: '' }
  const save = (changes = {}, ok) => request('saveSessionDraft', { ...body, ...changes }, ok)
  assert.equal(save().threadId, threadId)
  assert.equal(save().state.threads.length, 1)
  assert.equal(thread(threadId).title, '新会话')
  save({ draft })
  save({ draft, provider: 'agy' })
  assert.equal(thread(threadId).provider, 'agy')
  assert.equal(thread(threadId).isDraft, true)
  assert.deepEqual(thread(threadId).messages, [])
  save({ projectId: targetProjectId }, false)
  const other = randomUUID()
  save({ threadId: other, projectId: targetProjectId, draft: '目标项目原有草稿' })
  const move = { threadId, projectId, targetProjectId }
  request('moveSessionDraft', { ...move, targetProjectId: projectId }, false)
  request('moveSessionDraft', { ...move, targetProjectId: randomUUID() }, false)
  request('moveSessionDraft', { ...move, threadId: randomUUID() }, false)
  const moved = request('moveSessionDraft', move)
  assert.equal(moved.projectId, targetProjectId)
  assert.equal(moved.threadId, threadId)
  request('moveSessionDraft', move, false)
  assert.equal(thread(other).draft, '目标项目原有草稿')
  await reopen()
  assert.equal(thread(threadId).projectId, targetProjectId)
  assert.equal(thread(threadId).draft, draft)
  assert.equal(thread(threadId).provider, 'agy')
  assert.equal(thread(threadId).isDraft, true)
  const input = { threadId, draft, inputId: randomUUID(), expectedProjectId: targetProjectId, expectedProvider: 'agy' }
  request('startTurn', { ...input, expectedProvider: 'codex' }, false)
  request('startTurn', { ...input, expectedProjectId: projectId }, false)
  assert.equal(thread(threadId).draft, draft)
  assert.equal(thread(threadId).isDraft, true)
  assert.equal(calls.length, 0)
  const accepted = request('startTurn', input)
  assert.equal(thread(threadId).isDraft, false)
  assert.equal(thread(threadId).title, draft)
  assert.equal(request('startTurn', input).turnId, accepted.turnId)
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'agy')
  assert.equal(calls[0].project.path, path)
  calls[0].finish()
  await setImmediate()
  save({ projectId: targetProjectId }, false)
  request('moveSessionDraft', { threadId, projectId: targetProjectId, targetProjectId: projectId }, false)
  assert.equal(thread(threadId).provider, 'agy')
  assert.equal(thread(threadId).draft, '')
  assert.equal(thread(threadId).messages[0].text, draft)
})

test('草稿校验标识和目录身份，超过旧上限仍可创建，重选目录可恢复', async t => {
  const { request, project, root, reopen } = fixture(t)
  const projectId = request('openProject', { path: project }).projectId
  const threadId = randomUUID()
  const body = { projectId, threadId, provider: 'codex', draft: '本机内容' }
  for (const changes of [
    { threadId: '../invalid' }, { threadId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
    { threadId: '12345678-1234-4123-8123-AAAAAAAAAAAA' }, { projectId: randomUUID() },
    { provider: 'other' }, { command: 'extra' }, { draft: 'x'.repeat(DESKTOP.work.maxDraftChars + 1) },
  ]) request('saveSessionDraft', { ...body, ...changes }, false)
  assert.equal(request('snapshot').state.threads.length, 0)
  request('saveSessionDraft', body)
  await reopen(db => {
    db.exec('BEGIN')
    const insert = db.prepare("INSERT INTO thread (id,projectId,provider,updatedAt) VALUES(?,?,'codex','')")
    for (let n = 1; n < 512; n++) insert.run(randomUUID(), projectId)
    db.exec('COMMIT')
  })
  assert.equal(request('saveSessionDraft', { ...body, threadId: randomUUID() }).state.threads.length, 513)
  request('saveSessionDraft', { ...body, draft: '可继续更新' })
  const second = join(root, 'second')
  mkdirSync(second)
  const secondId = request('openProject', { path: second }).projectId
  renameSync(project, join(root, 'moved'))
  mkdirSync(project)
  request('saveSessionDraft', { ...body, provider: 'agy' }, false)
  request('moveSessionDraft', { threadId, projectId, targetProjectId: secondId })
  request('moveSessionDraft', { threadId, projectId: secondId, targetProjectId: projectId }, false)
  assert.equal(request('openProject', { path: project }).projectId, projectId)
  request('moveSessionDraft', { threadId, projectId: secondId, targetProjectId: projectId })
})

// Recreate the single-session layout before exercising older migrations.
const V5_SQL = `ALTER TABLE thread ADD COLUMN sessionId TEXT;
  ALTER TABLE thread ADD COLUMN accountKey TEXT;
  UPDATE thread SET (sessionId,accountKey)=(SELECT sessionId,accountKey FROM providerSession WHERE threadId=thread.id);
  DROP TABLE providerSession;
  ALTER TABLE turn DROP COLUMN provider;
  PRAGMA user_version=5;`

for (const version of [2, 3]) test('升级 v' + version + ' 保留本地记录，新消息使用本机 CLI 且不重放旧历史', async t => {
  const { request, dbFile, project, thread, calls, create, draft, start, finish, complete, close, open, reopen, notices } = fixture(t)
  const provider = version === 2 ? 'codex' : 'agy'
  const id = create(project, provider)
  const unsent = create(project, provider)
  draft(unsent, '仍是草稿')
  request('setNotice', { level: 'all' })
  await complete(id, '原先的问题', call => call.onEvent({ type: 'delta', text: '原先的回复' }))
  const input = draft(id, '原先的后续草稿')
  const before = thread(id)
  const v3 = version === 3 ? `ALTER TABLE thread ADD COLUMN legacyProvider TEXT CHECK(legacyProvider IN ('codex','agy'));
    UPDATE thread SET legacyProvider = provider;
    UPDATE turn SET status='failed',error='执行器尚未登录或登录已失效，请在对应的隔离环境中登录。';` : ''
  await reopen(V5_SQL + v3 + `ALTER TABLE thread DROP COLUMN effort;
    CREATE TABLE retire(threadId TEXT PRIMARY KEY) STRICT;
    INSERT INTO retire VALUES ('old');
    PRAGMA user_version=${version}`)
  assert.equal(thread(id).title, before.title)
  assert.equal(thread(id).provider, provider)
  assert.equal(thread(id).draft, input.draft)
  assert.equal(thread(id).status, version === 3 ? 'failed' : 'completed')
  if (version === 3) assert.match(thread(id).error, /本机 CLI 登录/)
  assert.equal(thread(id).model, '')
  assert.equal(thread(id).projectId, before.projectId)
  const history = thread(id).messages
  assert.deepEqual(history.slice(0, -1), before.messages)
  assert.equal(history.at(-1).role, 'system')
  assert.match(history.at(-1).text, /本机 CLI 登录/)
  assert.equal(thread(unsent).draft, '仍是草稿')
  assert.deepEqual(thread(unsent).messages, [])
  assert.equal(calls.length, 1)
  assert.deepEqual(notices(), [{ v: 1, kind: 'completed' }])
  request('startTurn', input)
  await setImmediate()
  assert.equal(calls[1].sessionId, null)
  assert.equal(calls[1].text, input.draft)
  assert.equal(calls[1].project.path, project)
  await finish(calls[1])
  await close()
  const migrated = new DatabaseSync(dbFile, { readOnly: true })
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  assert(!migrated.prepare('PRAGMA table_info(thread)').all().some(column => column.name === 'legacyProvider'))
  assert(!migrated.prepare("SELECT 1 FROM sqlite_schema WHERE name='retire'").get())
  migrated.close()

  open()
  assert.equal(thread(id).messages.filter(row => row.role === 'system').length, 1)
  await complete(id, '继续本机对话', call => assert.equal(call.sessionId, 'cli-' + id))
})

test('新执行器直接收到压缩命令，下一轮仍会交接尚未看到的历史', async t => {
  const { request, calls, create, start, complete } = fixture(t)
  const threadId = create()
  await complete(threadId, '已完成的原始任务')
  request('saveDraft', { threadId, provider: 'agy', model: '', draft: '/compact' })
  await complete(threadId, '/compact', call => {
    assert.equal(call.text, '/compact')
    assert.equal(call.handoff, '')
  })
  await start(threadId, '接着聊')
  assert.match(calls[2].handoff, /已完成的原始任务/)
  calls[2].finish()
})

test('只允许手动重试当前失败轮次，沿用原输入，保留草稿和当前模型，重复点击不会重复发送', async t => {
  const { request, create, thread, calls, finish, reopen } = fixture(t)
  const threadId = create(undefined, 'agy')
  const original = encodeDraft('原来的问题', [{ path: '/tmp/example.js', kind: 'file' }])
  request('saveDraft', { threadId, draft: original, model: 'first' })
  const { turnId } = request('startTurn', { threadId, draft: original, inputId: randomUUID() })
  await setImmediate()
  const retry = { threadId, turnId }
  request('retryTurn', retry, false)
  await finish(calls[0], 'failed')
  request('saveDraft', { threadId, draft: '另外的草稿', model: 'second' })
  await reopen()
  assert.equal(thread(threadId).canRetry, true)
  request('retryTurn', { ...retry, turnId: randomUUID() }, false)
  request('retryTurn', { ...retry, draft: '替换原文' }, false)
  const next = request('retryTurn', retry)
  request('retryTurn', retry, false)
  assert.notEqual(next.turnId, turnId)
  await setImmediate()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].text, original)
  assert.equal(calls[1].sessionId, 'cli-' + threadId)
  assert.equal(calls[1].model, 'second')
  assert.equal(thread(threadId).draft, '另外的草稿')
  await finish(calls[1], 'unknown')
  request('retryTurn', { threadId, turnId: next.turnId }, false)
  assert(!thread(threadId).canRetry)
})

test('v21 升级保留历史回复原文、角色与状态，即使全文是模型错误提示', async t => {
  const { request, create, complete, reopen, calls, thread } = fixture(t)
  const warning = '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found\n'
  const ids = []
  for (const [provider, response] of [['agy', warning], ['agy', '日志片段' + warning], ['codex', warning]]) {
    const id = create(undefined, provider)
    ids.push(id)
    await complete(id, '继续任务', call => call.onEvent({ type: 'delta', text: response }))
    assert.equal(thread(id).status, 'completed')
  }
  await reopen('PRAGMA user_version=21')
  assert.equal(calls.length, 3)
  for (const id of ids) {
    const item = thread(id)
    assert.equal(item.status, 'completed')
    assert(!item.canRetry)
    assert.equal(item.messages.at(-1).role, 'assistant')
  }
  assert.equal(thread(ids[0]).messages.at(-1).text, warning)
  request('retryTurn', { threadId: ids[0], turnId: thread(ids[0]).turnId }, false)
})

test('新建会话后模型设置失败，重启后手动重试复用原会话并重新设置模型', async t => {
  const { request, create, thread, runner, reopen } = fixture(t)
  const threadId = create(undefined, 'agy')
  request('saveDraft', { threadId, draft: '继续任务', model: 'chosen' })
  const runs = []
  runner.run = async options => {
    runs.push(options)
    if (runs.length === 1) {
      options.onSessionCreated('existing')
      return { status: 'failed', error: '设置失败' }
    }
    options.onEvent({ type: 'session', sessionId: 'existing', model: 'chosen' })
    return { status: 'completed' }
  }
  request('startTurn', { threadId, inputId: randomUUID(), draft: '继续任务' })
  await setImmediate()
  await reopen()
  request('retryTurn', { threadId, turnId: thread(threadId).turnId })
  await setImmediate()
  assert.equal(runs[1].sessionId, 'existing')
  assert.equal(runs[1].changeModel, true)
  assert.equal(thread(threadId).status, 'completed')
})

test('v20 已有会话恢复时沿用原模型，显式切换成功后才更新记录', async t => {
  const { request, thread, calls, runner, create, start, finish, reopen } = fixture(t)
  const threadId = create(undefined, 'agy')
  request('saveDraft', { threadId, draft: '', model: 'saved-high' })
  await start(threadId)
  await finish()
  await reopen('ALTER TABLE providerSession DROP COLUMN appliedModel; PRAGMA user_version=20')
  await start(threadId)
  assert.equal(calls.at(-1).sessionId, 'cli-' + threadId)
  assert.equal(calls.at(-1).changeModel, false)
  await finish()

  request('saveDraft', { threadId, draft: '', model: 'new-low' })
  const run = runner.run
  let attempt
  runner.run = async options => {
    attempt = options
    return { status: 'failed', error: '设置模型失败（session/set_model，错误码 -32602）。' }
  }
  await start(threadId)
  assert.equal(attempt.changeModel, true)
  assert.equal(thread(threadId).status, 'failed')
  assert.equal(thread(threadId).model, 'new-low')
  runner.run = run
  await reopen()
  await start(threadId)
  assert.equal(calls.at(-1).changeModel, true)
  assert.equal(calls.at(-1).model, 'new-low')
  await finish()
  await start(threadId)
  assert.equal(calls.at(-1).changeModel, false)
  await finish()
})

test('升级 v4 保留模型、草稿与历史，首次发送用新 CLI 上下文，思考强度默认跟随 CLI', async t => {
  const { request, thread, calls, create, draft, complete, reopen } = fixture(t)
  const id = create()
  await complete(id, '原有工作')
  const next = draft(id, '继续工作')
  const before = thread(id)
  await reopen(V5_SQL + 'ALTER TABLE thread DROP COLUMN effort; PRAGMA user_version = 4')
  assert.deepEqual(thread(id), before)
  assert.equal(thread(id).effort, '')
  request('startTurn', { ...next, expectedEffort: '' })
  await setImmediate()
  assert.equal(calls[1].sessionId, null)
  assert.match(calls[1].handoff, /原有工作/)
  assert.equal(calls[1].model, before.model)
  assert.equal(calls[1].effort, '')
})

for (const provider of ['codex', 'agy']) test('v6 ' + provider + ' 清除旧限制、忽略旧账号指纹，首次成功后恢复原生会话', async t => {
  const { project, thread, calls, create, start, complete, reopen } = fixture(t)
  const id = create(project, provider)
  await complete(id, '原有提问', call => call.onEvent({ type: 'delta', text: '旧答复' }))
  const before = thread(id)
  await reopen("UPDATE providerSession SET sessionId='restricted',accountKey='legacy'; PRAGMA user_version=6")
  assert.deepEqual(thread(id), before)
  assert.equal(calls.length, 1)
  for (const status of ['failed', 'completed']) {
    await complete(id, '继续', call => {
      assert.equal(call.sessionId, status === 'failed' ? null : 'cli-' + id)
      assert.ok(!Object.hasOwn(call, 'accountKey'))
      assert.match(call.handoff, /原有提问/)
      assert.match(call.handoff, /旧答复/)
      assert.doesNotMatch(call.handoff, /继续/)
    }, status)
  }
  await reopen()
  await start(id, '新任务')
  assert.equal(calls.at(-1).sessionId, 'cli-' + id)
  assert.equal(calls.at(-1).handoff, '')
})

test('受理后启动前再次检查项目身份，目录被替换时不启动本机 CLI', async t => {
  const { request, project, root, thread, calls, create, draft } = fixture(t)
  const id = create()
  request('startTurn', draft(id))
  renameSync(project, join(root, 'moved'))
  mkdirSync(project)
  await setImmediate()
  assert.equal(calls.length, 0)
  assert.equal(thread(id).status, 'failed')
  assert.match(thread(id).error, /项目目录已变化/)
})

test('一个运行中项目的目录丢失不阻塞其他项目，重选替换目录后保留对话并新建 CLI 会话', async t => {
  const { root, project, request, thread, create, calls, start, finish } = fixture(t)
  const other = join(root, 'independent')
  mkdirSync(other)
  const original = create(), second = create(other)
  await start(original, '先前的提问')
  renameSync(project, join(root, 'retired'))
  mkdirSync(project)
  await start(second)
  assert.equal(calls[1].project.path, other)
  await finish(calls[0])
  assert.equal(request('openProject', { path: project }).projectId, thread(original).projectId)
  await start(original, '继续')
  assert.equal(calls[2].sessionId, null)
  assert.match(calls[2].handoff, /先前的提问/)
  calls[1].finish()
  calls[2].finish()
})

test('同目录、嵌套和不同项目可同时运行六轮，输入去重且消息不串流', async t => {
  const { request, create, calls, thread, project, root, draft, frames, notices } = fixture(t)
  const sub = join(project, 'sub'), other = join(root, 'second')
  mkdirSync(sub)
  mkdirSync(other)
  const id = create(), child = create(sub, 'agy'), b = create(other, 'agy')
  const input = draft(id)
  const first = request('startTurn', input)
  assert.equal(first.turnId, request('startTurn', input).turnId)
  request('startTurn', { ...input, draft: '换内容' }, false)
  request('startTurn', { ...input, threadId: child }, false)
  request('deleteThread', { threadId: id }, false)
  request('removeProject', { projectId: thread(id).projectId }, false)
  request('startTurn', draft(child))
  assert.equal(thread(id).draft, '')
  assert.equal(thread(id).status, 'starting')
  request('startTurn', draft(b))
  for (let i = 0; i < 3; i++) request('startTurn', draft(create()))
  await setImmediate()
  assert.equal(calls.length, 6)
  const [a, nested, agy] = calls
  assert.equal(nested.project.path, sub)
  for (const call of calls.slice(3)) assert.equal(call.project.path, project)
  assert.equal(agy.provider, 'agy')
  assert.equal(a.project.path, project)
  assert.equal(agy.project.path, other)
  a.onEvent({ type: 'step', id: 'step', title: '整理', status: 'running' })
  a.onEvent({ type: 'step', id: 'step', title: '整理', status: 'completed' })
  for (const text of ['测试', '内容']) a.onEvent({ type: 'delta', text })
  agy.onEvent({ type: 'delta', text: '项目二' })
  draft(id, '下次再发')
  a.finish()
  agy.finish('failed')
  await setTimeout(DESKTOP.work.pushDelayMs + 30)
  assert.equal(frames.at(-1).type, 'update')
  assert.deepEqual(notices(), [])
  assert.equal(thread(id).status, 'completed')
  assert.equal(thread(id).messages.length, 3)
  assert.equal(thread(id).messages.at(-1).text, '测试内容')
  assert.equal(thread(b).messages.at(-1).text, '项目二')
  assert.equal(thread(id).draft, '下次再发')
  assert(!JSON.stringify(frames).includes('cli-' + id))
  assert(!JSON.stringify(frames).includes('a'.repeat(64)))
  request('startTurn', draft(child), false)
  request('startTurn', draft(id))
})

test('多项审批绑定本轮、单次消费，通知只有闭合集合，停止不通报也不接受迟到结果', async t => {
  const { request, create, calls, thread, draft, finish, complete, notices } = fixture(t)
  const id = create()
  request('setNotice', { level: 'all' })
  const { turnId } = request('startTurn', draft(id))
  await setImmediate()
  const [call] = calls
  const first = call.approve(question), second = call.approve(question)
  const [a, b] = thread(id).approvals
  const answer = { threadId: id, turnId, approvalId: a.id, optionId: a.options[0].id }
  for (const patch of [{ turnId: 'stale' }, { optionId: 'once' }, { approvalId: b.id }, { threadId: 'other' }]) {
    request('answer', { ...answer, ...patch }, false)
  }
  request('answer', answer)
  request('answer', answer, false)
  assert.equal(await first, 'once')
  assert.equal(thread(id).status, 'waiting')
  request('answer', { ...answer, approvalId: b.id, optionId: b.options[1].id })
  assert.equal(await second, 'no')
  assert.equal(thread(id).status, 'running')
  await finish(call)
  assert.deepEqual(notices(), [{ v: 1, kind: 'needs_attention' }, { v: 1, kind: 'completed' }])
  const next = request('startTurn', draft(id))
  await setImmediate()
  assert.equal(calls[1].sessionId, 'cli-' + id)
  assert.equal(thread(id).model, '')
  assert.equal(calls[1].model, '')
  assert.equal(calls[1].changeModel, false)
  const waiting = calls[1].approve(question)
  request('cancel', { threadId: id, turnId }, false)
  request('cancel', { threadId: id, turnId: next.turnId })
  assert.equal(await waiting, undefined)
  await setImmediate()
  assert.equal(thread(id).status, 'cancelled')
  assert.deepEqual(thread(id).approvals, [])
  assert.equal(notices().length, 3)
  assert.throws(() => call.onEvent({ type: 'delta', text: '已过期' }))
  request('setNotice', { level: 'attention' })
  await complete(id, undefined, undefined, 'failed')
  assert.equal(notices().length, 3)
  request('setNotice', { level: 'all' })
  await complete(id, undefined, undefined, 'failed')
  assert.deepEqual(notices().at(-1), { v: 1, kind: 'failed' })
})

test('拒绝不可用执行器和草稿不匹配，停止与完成竞速服从终态，异常断开可直接重试', async t => {
  const { request, create, calls, thread, draft, runner, reopen } = fixture(t)
  const id = create(), input = draft(id)
  request('startTurn', { ...input, draft: '旧草稿' }, false)
  const inspect = runner.inspect
  runner.inspect = () => ({ available: false, reason: '执行器不可用' })
  request('startTurn', input, false)
  assert.equal(thread(id).draft, input.draft)
  runner.inspect = inspect
  const { turnId } = request('startTurn', input)
  await setImmediate()
  calls[0].finish('unknown')
  await setImmediate()
  assert.equal(thread(id).status, 'unknown')
  await reopen()
  assert.equal(request('startTurn', input).turnId, turnId)
  assert.equal(calls.length, 1)
  const fresh = draft(id)
  const next = request('startTurn', fresh)
  await setImmediate()
  calls[1].finish()
  request('cancel', { threadId: id, turnId: next.turnId })
  await setImmediate()
  assert.equal(thread(id).status, 'completed')
})

test('版本一草稿原样保留，崩溃残留的审批与任务不会再次执行或通知，旧进程号仍存在时可以发新消息', async t => {
  const { request, create, calls, thread, draft, start, reopen, notices } = fixture(t)
  const threadId = create()
  draft(threadId, '尚未发送')
  // v1 predates stepInfo. Remove its dependent triggers before dropping message.
  await reopen(V5_SQL + `DROP TRIGGER IF EXISTS monitor_bucket_thread_project_update;
    DROP TABLE pending; DROP TABLE stepInfo; DROP TABLE message; DROP TABLE turn; DROP TABLE settings;
    ALTER TABLE thread DROP COLUMN turnId; ALTER TABLE thread DROP COLUMN sessionId; ALTER TABLE thread DROP COLUMN accountKey;
    ALTER TABLE thread DROP COLUMN effort; ALTER TABLE thread DROP COLUMN model; ALTER TABLE thread DROP COLUMN title;
    PRAGMA user_version=1;`)
  assert.equal(thread(threadId).draft, '尚未发送')
  request('setNotice', { level: 'all' })
  const { turnId } = await start(threadId)
  calls[0].onProcess(process.pid)
  await reopen(db => {
    db.prepare("UPDATE turn SET status='waiting' WHERE id=?").run(turnId)
    db.prepare("INSERT INTO pending VALUES('stale',?,'{}')").run(turnId)
  })
  assert.equal(thread(threadId).status, 'unknown')
  assert.deepEqual(thread(threadId).approvals, [])
  assert.deepEqual(notices(), [])
  assert.equal(calls.length, 1)
  await start(threadId, '重新开始')
  assert.equal(calls[1].text, '重新开始')
})

test('大回复和历史记录分批读取，重开不重复任何工作或审批', async t => {
  const { request, create, calls, thread, complete, reopen } = fixture(t)
  const threadId = create()
  await complete(threadId, undefined, call => {
    for (let i = 0; i < 100; i++) call.onEvent({ type: 'diff', text: '大'.repeat(10000) + i })
  })
  await reopen()
  const latest = thread(threadId)
  assert(latest.historyTruncated)
  const index = request('historyIndex', { threadId, before: latest.messages[0].id })
  assert.equal(index.items.length, 1)
  assert.equal(index.items[0].user, '工作内容')
  assert.equal(index.items[0].assistant, '')
  assert.equal(index.more, false)
  assert(latest.completedTurns[latest.turnId]?.startedAt)
  const rows = [...latest.messages]
  for (let i = 0; i < 10 && rows.length < 101; i++) {
    const page = request('history', { threadId, before: rows[0].id })
    assert.deepEqual(page.completedTurns, latest.completedTurns)
    rows.unshift(...page.messages)
  }
  assert.equal(new Set(rows.map(row => row.id)).size, 101)
  assert.equal(rows[0].text, '工作内容')
  assert.equal(rows.at(-1).text.slice(-2), '99')
  assert.equal(calls.length, 1)
})

test('独立文件助手校验路径、内容和授权，工作台不向原生 CLI 注入助手', { skip: process.platform !== 'darwin' }, async t => {
  const { request, create, calls, thread, draft, project, root, directory } = fixture(t)
  const id = create()
  const file = join(project, '提纲.md')
  writeFileSync(file, '1\n草稿\n3\n')
  writeFileSync(join(project, 'secret.key'), '密钥')
  const { turnId } = request('startTurn', draft(id))
  await setImmediate()
  const { signal, finish } = calls[0]
  assert.equal(calls[0].fileTool, undefined)
  const fileTool = projectTools({ ...calls[0], executable: buildWorkFiles(root), policy: { protectedRoots: [directory] } })
  const read = path => fileTool('read', { path }, signal)
  assert.deepEqual(JSON.parse(await fileTool('list', { path: '.' }, signal)), ['提纲.md'])
  for (const bad of ['../提纲.md', '/etc/passwd', 'secret.key', '.git/config', '.env', 'tmp//a', 'a\0b']) await assert.rejects(read(bad))
  assert.equal(await read('提纲.md'), '1\n草稿\n3\n')
  const edit = (oldText, newText, path = '提纲.md') => fileTool('edit', { path, oldText, newText }, signal)
  function answer(allow) {
    const [item] = thread(id).approvals
    request('answer', { threadId: id, turnId, approvalId: item.id, optionId: item.options[allow ? 1 : 0].id })
  }
  let applying = edit('草稿', '确认')
  assert.match(thread(id).approvals[0].detail, /-草稿\n\+确认/)
  assert.equal(await read('提纲.md'), '1\n草稿\n3\n')
  answer(false)
  await assert.rejects(applying)
  applying = edit('草稿', '确认')
  writeFileSync(file, '外部更新')
  answer(true)
  await assert.rejects(applying)
  assert.equal(await read('提纲.md'), '外部更新')
  applying = edit('外部更新', '最终版本')
  answer(true)
  await applying
  assert.equal(await read('提纲.md'), '最终版本')
  applying = edit('', '新内容', '新文档.md')
  assert.equal(existsSync(join(project, '新文档.md')), false)
  answer(true)
  await applying
  assert.equal(thread(id).messages.filter(row => row.role === 'diff').length, 2)
  finish()
  await setImmediate()
  request('deleteThread', { threadId: id })
  assert.equal(readFileSync(file, 'utf8'), '最终版本')
})

test('查看可打扰状态时只依赖本机陪伴状态，通话、休息、聊天忙与静音都不弹窗', () => {
  const host = { catalog: { active: ['work.notice'] }, modules: {} }
  const day = new Date(2026, 1, 1, 12).getTime()
  assert(petAvailable(host, day))
  assert(!petAvailable(host, new Date(2026, 1, 1, 2).getTime()))
  for (const modules of [
    { chat: { isRunning: () => true } }, { voice: { isConversationActive: () => true } },
    { abs: { service: { inspect: () => ({ clockView: { rest: { resting: true } } }) } } },
  ]) assert(!petAvailable({ ...host, modules }, day))
  host.catalog = { active: [] }
  assert(!petAvailable(host, day))
})


test('旧版联系、等待和完成只提供子会话入口，历史请求不会保留已删除线程的内容', async t => {
  const { request, handle, thread, create, draft, complete, runner, project } = fixture(t)
  const threadId = create()
  const results = []
  runner.agentThreads = options => {
    const result = Promise.withResolvers()
    results.push({ options, ...result })
    return result.promise
  }
  await complete(threadId, undefined, call => {
    for (const title of ['联系子智能体','等待子智能体','子智能体完成']) {
      call.onEvent({ type: 'step', id: title, kind: 'agent', title, detail: '旧版重复结果',
        summary: '/root/helper', status: 'completed' })
    }
    call.onEvent({ type: 'delta', text: '父会话结果' })
  })
  const agent = thread(threadId).messages.find(m => m.role === 'agent')
  assert.equal(agent.agentHistory, true)
  assert.equal(results.length, 0)
  assert(!JSON.stringify(thread(threadId)).includes('旧版重复结果'))
  const query = { type: 'agentThread', threadId, messageId: agent.id }
  request('stepOutput', { threadId, messageId: agent.id }, false)
  const read = handle(query)
  assert.equal(results[0].options.cwd, project)
  assert.equal(results[0].options.sessionId, 'cli-' + threadId)
  assert.equal(results[0].options.steps.length, 3)
  draft(threadId, '继续编辑')
  const data = [{ id: 'PRIVATE', name: 'helper', status: 'completed', messages: [
    { id: 'PRIVATE', role: 'assistant', text: '仅显示在当前详情' },
  ] }]
  results[0].resolve(data)
  const reply = await read
  assert.equal(reply.agents[0].messages[0].text, '仅显示在当前详情')
  assert(!JSON.stringify(reply).includes('PRIVATE'))
  const late = handle(query)
  request('deleteThread', { threadId })
  results[1].resolve(data)
  assert.equal((await late).ok, false)
})

test('父会话只推送子会话链接，正文分开保存、去重、重连，复用子会话按点击轮次截断', async t => {
  const { request, handle, thread, create, calls, start, finish, reopen } = fixture(t)
  const threadId = create()
  const child = (idx, name, id, role, text, status = 'running') => calls[idx].onEvent({
    type: 'agent', agentId: 'private-' + name, nativeTurnId: 'private-native-' + idx, name, status,
    message: { role, text, id: 'private-item-' + idx + id },
  })
  const agents = () => thread(threadId).messages.filter(m => m.role === 'agent')
  const read = async (id, parent = threadId) => handle({ type: 'agentThread', threadId: parent, messageId: id })
  await start(threadId)
  child(0, 'a', 1, 'user', '子任务')
  child(0, 'b', 1, 'assistant', '另一个结果', 'completed')
  child(0, 'a', 2, 'assistant', '进度')
  const [first, second] = agents()
  assert.equal(agents().length, 2)
  assert.equal(first.status, 'running')
  assert.equal(first.agentRevision, 2)
  assert.doesNotMatch(JSON.stringify(thread(threadId)), /子任务|另一个结果|进度|private-/)
  assert.equal((await read(first.id)).agents[0].messages.at(-1).text, '进度')
  child(0, 'a', 2, 'assistant', '完成', 'completed')
  await finish(calls[0])
  await start(threadId, '继续')
  child(1, 'a', 1, 'assistant', '第二轮', 'completed')
  await finish(calls[1])
  await reopen()
  const texts = async id => (await read(id)).agents[0].messages.map(m => m.text)
  assert.deepEqual(await texts(first.id), ['子任务', '完成'])
  assert.deepEqual(await texts(second.id), ['另一个结果'])
  assert.deepEqual(await texts(agents()[2].id), ['子任务', '完成', '第二轮'])
  assert.doesNotMatch(JSON.stringify(await read(first.id)), /private-/)
  assert.equal((await read(first.id, create())).ok, false)
  assert.equal((await read(thread(threadId).messages[0].id)).ok, false)
  assert.equal((await handle({ type: 'agentThread', threadId, messageId: first.id, childId: 'private-a' })).ok, false)
  request('stepOutput', { threadId, messageId: first.id }, false)
  request('deleteThread', { threadId })
  assert.equal((await read(first.id)).ok, false)
})

test('agy 子智能体保存原生会话 ID，运行中即可按需回源读取步骤并保留初始任务提示，v29 升级兼容', async t => {
  const { handle, thread, create, start, finish, runner, reopen } = fixture(t)
  const threadId = create(undefined, 'agy')
  let remoteQueries = 0
  runner.agentThreads = async options => {
    remoteQueries++
    assert.equal(options.provider, 'agy')
    assert.equal(options.childSessionId, '9821bf5d-6a30-47f4-a922-534b7472ab80')
    assert.equal(options.turnStatus, 'running')
    return [{
      id: options.childId,
      name: options.name,
      status: 'running',
      messages: [
        { role: 'step', kind: 'read', title: '读取文件', summary: 'AGENTS.md', text: '', status: 'completed' },
        { role: 'step', kind: 'command', title: '执行命令', summary: 'cargo test', text: 'running...', status: 'running' },
      ],
    }]
  }
  const { call } = await start(threadId, '按方案开发')
  call.onEvent({
    type: 'agent', agentId: 'agy-child-1', nativeSessionId: '9821bf5d-6a30-47f4-a922-534b7472ab80',
    name: 'Backend Coder', status: 'completed',
    message: { id: 'task', role: 'user', text: '实现存储层' },
  })
  const [agentMsg] = thread(threadId).messages.filter(m => m.role === 'agent')
  const live = await handle({ type: 'agentThread', threadId, messageId: agentMsg.id })
  assert.equal(live.ok, true)
  assert.equal(remoteQueries, 1)
  assert.equal(live.agents[0].status, 'running')
  assert.deepEqual(live.agents[0].messages.map(m => [m.role, m.summary || m.text]), [
    ['user', '实现存储层'],
    ['step', 'AGENTS.md'],
    ['step', 'cargo test'],
  ])
  await finish(call)
  await reopen('ALTER TABLE agentThread DROP COLUMN nativeSessionId; PRAGMA user_version=29')
  const afterUpgrade = await handle({ type: 'agentThread', threadId, messageId: agentMsg.id })
  assert.equal(afterUpgrade.ok, true)
  assert.equal(afterUpgrade.agents[0].messages[0].text, '实现存储层')
})

test('调用监控属性：任意切换用量插件、刷新和搜索，关闭后立刻隔离缓存，重开只读新授权数据', async t => {
  const { runner, reopen, handle } = fixture(t)
  let usageEnabled = true, scans = 0, expected = 0, seed = 0x93a05
  await reopen(null, { providerDrivers: ['codex'], runner: {
    ...runner,
    configure({ entries }) { entries.get('codex').usageAccess = true },
    status: () => ({ plugin: true, usageEnabled }),
    async usage({ monitor }) {
      assert.ok(usageEnabled)
      return { warnings: [], monitorRecords: [{
        id: 'codex', driver: 'codex', requestDigest: 'sample', timestampMs: monitor.now,
        input: ++scans, read: 0, write: 0, output: 1,
        inputReported: true, readReported: true, writeReported: true, outputReported: true,
      }] }
    },
  } })
  for (let i = 0; i < 64; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    const previous = usageEnabled
    usageEnabled = i === 0 || (seed >>> 27) > 8
    const refresh = (seed & 16) !== 0
    if (usageEnabled && (!i || !previous || refresh)) expected++
    const result = await handle({ type: 'callMonitor', input: { days: 0, refresh, search: String(seed) } })
    assert.equal(result.ok, true)
    assert.equal(scans, expected, 'scan count at operation ' + i)
    assert.equal(result.data.dashboard.usage?.input ?? null, usageEnabled ? expected : null, 'usage at operation ' + i)
  }
})

test('调用监控按持久步骤计数，技能按轮去重，缺失计时不进入均值', async t => {
  const { request, create, complete, reopen, handle } = fixture(t)
  const wire = value => JSON.parse(JSON.stringify(value))
  const monitor = () => request('callMonitor').data
  const empty = wire(monitor())
  assert.deepEqual(monitorView(empty, false, '', 'count', -1), { calls: 0, uses: 0, time: null, rows: [] })
  assert.deepEqual(monitorView(empty, true, '', 'count', -1), { calls: 0, uses: 0, time: null, rows: [] })
  const emptyCtx = contextMonitorView(empty, new Map())
  assert.deepEqual([emptyCtx.turns, emptyCtx.injectedTurns, emptyCtx.totalResidentChars, emptyCtx.totalInjectedChars, emptyCtx.averageInjectedChars, emptyCtx.maxInjectedChars, emptyCtx.projects.length, emptyCtx.blocks.length],
    [0, 0, 0, 0, 0, 0, 0, 4])
  const threadId = create()
  const path = '/private/skills/pdf/SKILL.md'
  await complete(threadId, encodeDraft('使用技能', [{ path, kind: 'skill' }]), call => {
    const step = { type: 'step', id: 'a', kind: 'read', title: '读取文件', summary: path, status: 'running' }
    call.onEvent(step)
    assert.deepEqual(monitor().tools, [])
    call.onEvent({ ...step, status: 'completed', durationMs: 120 })
    call.onEvent({ ...step, id: 'b', status: 'failed' })
    call.onEvent({ ...step, id: 'c', kind: 'mcp', summary: 'server · tool', status: 'completed', durationMs: 0 })
    call.onEvent({ ...step, id: 'd', kind: 'command', summary: 'Get-Content "C:/private/demo/SKILL.md"' })
    call.onEvent({ ...step, id: 'd', kind: 'command', summary: 'Get-Content "C:/private/demo/SKILL.md"', status: 'completed' })
    call.onEvent({ ...step, id: 'e', kind: 'edit', title: '修改文件', summary: 'private.ts', status: 'completed' })
    call.onEvent({ ...step, id: 'f', kind: 'mcp', summary: '', status: 'completed' })
  })
  await complete(threadId, '第二轮读取技能', call => {
    call.onEvent({ type: 'step', id: 'g', kind: 'read', title: '读取文件', summary: path, status: 'completed', durationMs: 60 })
  })
  const data = monitor()
  assert.deepEqual(data.tools.find(row => row.name === 'read'), { name: 'read', count: 3, timed: 2, total: 180, average: 90 })
  const response = await handle({ type: 'callMonitor', input: { days: 0 } })
  assert.equal(response.ok, true, response.error)
  const page = parseCallMonitorData(wire(response.data))
  assert.deepEqual(page.tools.find(row => row.name === 'read'), { ...data.tools.find(row => row.name === 'read'), failed: 1 })
  assert.equal(page.dashboard.summary.skillTurns, 2)
  assert.equal(page.dashboard.summary.turns, 2)
  assert.equal(data.tools.find(row => row.name === 'MCP · server · tool').average, 0)
  assert.equal(data.tools.find(row => row.name === 'MCP').total, null)
  assert.equal(data.tools.find(row => row.name === 'edit').total, null)
  assert.equal(data.tools.find(row => row.name === 'command').timed, 1)
  assert.deepEqual(data.skills.sort((a,b) => a.name.localeCompare(b.name)), [{ name: 'demo', count: 1 }, { name: 'pdf', count: 2 }])
  assert(!JSON.stringify(data).includes('private'))
  await reopen()
  const serialized = wire(monitor())
  assert.equal(serialized.tools.length, 5)
  assert(!JSON.stringify(serialized).includes('private'))
  for (const dir of [1, -1]) {
    const toolView = monitorView(serialized, false, '', 'total', dir)
    assert.deepEqual([toolView.calls, toolView.uses, toolView.time], [7, 3, 180 + toolView.rows.find(r => r.name === 'command').total])
    if (dir === 1) assert.equal(toolView.rows.at(0).total, 0)
    else assert.equal(toolView.rows.at(0).name, 'read')
    assert.deepEqual(toolView.rows.slice(-2).map(r => r.total), [null, null])
  }
  const filtered = monitorView(serialized, false, 'READ', 'count', -1)
  assert.deepEqual([filtered.calls, filtered.uses, filtered.rows.map(r => r.name)], [7, 3, ['read']])
  const skillView = monitorView(serialized, true, '', 'count', -1)
  assert.deepEqual(skillView.rows.map(r => [r.name, r.count]), [['pdf', 2], ['demo', 1]])
  assert.ok(skillView.rows.every(r => !('total' in r) && !('average' in r)))
})

test('带查询监控匿名标题与详情/搜索一致，旧无参读取不携带标题或草稿', async t => {
  const { request, create, complete, dbFile, handle } = fixture(t)
  const threadId = create()
  const firstTurn = await complete(threadId, '首轮原始用户私密内容')
  const nextTurn = await complete(threadId, '请修复监控任务标题搜索过滤')
  request('renameThread', { threadId, title: '人工标题监控任务' })
  const db = new DatabaseSync(dbFile)
  try {
    const projectId = db.prepare('SELECT projectId FROM thread WHERE id=?').get(threadId).projectId
    const addTask = db.prepare(`INSERT INTO taskAnalysis(taskId,projectId,threadId,sessionId,turns,updatedAt,relation)
      VALUES(?,?,?,NULL,1,?,'new')`)
    const addInput = db.prepare('INSERT INTO taskAnalysisInput(inputId,taskId,turnId,isRetry) VALUES(?,?,?,0)')
    for (const turnId of [firstTurn, nextTurn]) {
      const turn = db.prepare('SELECT inputId,source,updatedAt FROM turn WHERE id=?').get(turnId)
      assert.equal(turn.source, 'workbench')
      addTask.run(turnId, projectId, threadId, turn.updatedAt)
      addInput.run(turn.inputId, turnId, turnId)
    }
  } finally { db.close() }

  const query = await handle({ type: 'callMonitor', input: { days: 0, taskId: nextTurn } })
  assert.equal(query.ok, true, query.error)
  const secondTask = query.data.dashboard.detail.task
  assert.ok(secondTask.title)
  assert.notEqual(secondTask.title, '人工标题监控任务', '只有会话首个任务可使用线程手动标题')
  assert.equal(query.data.dashboard.tasks.find(item => item.taskId === nextTurn)?.title, secondTask.title)
  assert.equal(query.data.dashboard.recent.find(item => item.taskId === nextTurn)?.title, secondTask.title)
  assert.equal(JSON.stringify(query.data).includes('首轮原始用户私密内容'), false)
  assert.equal(JSON.stringify(query.data).includes('请修复监控任务标题搜索过滤'), false)

  const byName = await handle({ type: 'callMonitor', input: { days: 0, search: secondTask.title } })
  assert.equal(byName.ok, true, byName.error)
  assert.ok(byName.data.dashboard.tasks.some(item => item.taskId === nextTurn))
  const byShortId = await handle({ type: 'callMonitor', input: { days: 0, search: '#' + nextTurn.slice(0, 8) } })
  assert.equal(byShortId.ok, true, byShortId.error)
  assert.ok(byShortId.data.dashboard.tasks.some(item => item.taskId === nextTurn))

  const legacy = await handle({ type: 'callMonitor' })
  assert.equal(legacy.ok, true, legacy.error)
  assert.equal(JSON.stringify(legacy.data).includes('首轮原始用户私密内容'), false)
  assert.equal(JSON.stringify(legacy.data).includes('请修复监控任务标题搜索过滤'), false)
  assert.equal(legacy.data.taskAnalysis.tasks.every(item => !Object.hasOwn(item, 'title')), true)
})

test('实时步骤更新同一行，结束后按线程读取长输出，重启保留结果且不把输出交给另一个 CLI', async t => {
  const { request, thread, create, calls, start, finish, reopen } = fixture(t)
  const threadId = create()
  const { call } = await start(threadId, '执行本地测试')
  const step = { type: 'step', id: 'provider-private-id', kind: 'command', title: '执行命令',
    summary: 'run --url https://abc:private@local/ API_KEY=private', status: 'running' }
  call.onEvent({ ...step, detail: '\x1b[34mFIRST\x1b[0m\r\nAuthorization: Bearer private' })
  const live = thread(threadId).messages.at(-1)
  assert.equal(live.kind, 'command')
  assert.equal(live.text, 'FIRST\nAuthorization: Bearer •••')
  assert.equal(live.summary, 'run --url https://•••@local/ API_KEY=•••')
  assert(!JSON.stringify(live).includes('private'))
  const query = { threadId, messageId: live.id }
  request('stepOutput', query, false)
  const detail = 'FIRST\n' + '日志😀'.repeat(12000) + '\nLAST'
  // The same bytes in successive live snapshots must not consume the whole turn limit.
  for (let n = 0; n < 132; n++) call.onEvent({ ...step, detail: detail + n })
  call.onEvent({ ...step, detail, status: 'failed', exitCode: 2, durationMs: 1807 })
  call.onEvent({ type: 'delta', text: '测试结果' })
  await finish(call)
  const saved = thread(threadId).messages
  assert.equal(saved.length, 3)
  assert.equal(saved[1].id, live.id)
  assert.equal(saved[1].text, null)
  assert.equal(saved[1].exitCode, 2)
  assert.equal(saved[1].durationMs, 1807)
  assert.equal(saved[1].startedAt, live.startedAt)
  assert.equal(saved[1].status, 'failed')
  const result = request('stepOutput', query)
  assert(result.text.startsWith('FIRST') && result.text.endsWith('LAST') && result.text.isWellFormed())
  assert.match(result.text, /省略/)
  assert(result.text.length <= DESKTOP.work.maxStepChars)
  request('stepOutput', { ...query, threadId: create() }, false)
  request('stepOutput', { ...query, messageId: saved[0].id }, false)
  await reopen()
  assert.deepEqual(thread(threadId).messages, saved)
  assert.equal(request('stepOutput', query).text, result.text)
  request('saveDraft', { threadId, provider: 'agy', model: '', draft: '继续' })
  request('startTurn', { threadId, draft: '继续', inputId: randomUUID() })
  await setImmediate()
  assert.match(calls[1].handoff, /测试结果/)
  assert.doesNotMatch(calls[1].handoff, /FIRST|LAST|API_KEY|日志/)
  await finish(calls[1])
  request('deleteThread', { threadId })
  request('stepOutput', query, false)
})

test('同一轮累计差异可增长、缩短与清空，独立文件差异不合并', async t => {
  const { create, start, thread } = fixture(t)
  const id = create()
  const { call } = await start(id)
  const emit = text => call.onEvent({ type: 'diff', id: 'turn', text })
  const changes = () => thread(id).messages.filter(m => m.role === 'diff')
  emit('v1')
  const key = changes()[0].id
  emit('大'.repeat(DESKTOP.work.maxMessageChars + 2))
  assert.equal(changes().length, 2)
  emit('v3')
  assert.equal(changes()[0].id, key)
  call.onEvent({ type: 'diff', text: '独立' })
  assert.deepEqual(changes().map(row => row.text), ['v3', '独立'])
  emit('')
  assert.deepEqual(changes().map(row => row.text), ['独立'])
  call.finish()
})

test('v9 升级新增工作树绑定，原项目路径、未发送草稿和 CLI 会话保持不变', async t => {
  const { request, create, calls, draft, thread, complete, reopen, project } = fixture(t)
  const id = create()
  await complete(id)
  const saved = draft(id, '升级后继续')
  await reopen('DROP TABLE checkout; PRAGMA user_version=9')
  assert.equal(thread(id).draft, saved.draft)
  assert(!thread(id).worktreePath)
  request('startTurn', saved)
  await setImmediate()
  assert.equal(calls[1].project.path, project)
  assert.equal(calls[1].sessionId, 'cli-' + id)
  calls[1].finish()
})

test('v13 升级保留旧回复和完成状态，不用最后更新时间冒充开始时间', async t => {
  const { create, thread, complete, reopen } = fixture(t)
  const id = create()
  const turnId = await complete(id, undefined, call => call.onEvent({ type: 'delta', text: '已有回复' }))
  const before = thread(id)
  await reopen(`ALTER TABLE turn DROP COLUMN startedAt;
    ALTER TABLE message DROP COLUMN steeredAt;
    ALTER TABLE message DROP COLUMN phase;
    PRAGMA user_version=13`)
  assert.deepEqual(thread(id).messages, before.messages)
  assert.deepEqual(thread(id).completedTurns[turnId], { ...before.completedTurns[turnId], startedAt: null })
})

test('图片步骤保存原始路径，翻页和重新加载保留同一条记录，不把图片放进会话正文', async t => {
  const { request, create, thread, complete, reopen } = fixture(t)
  const threadId = create()
  const step = { type: 'step', id: 'image', kind: 'read', title: '查看图片', summary: '图片 1.png',
    viewedImagePath: '/var/folders/test/图片  1.png' }
  let id
  await complete(threadId, undefined, call => {
    call.onEvent({ ...step, status: 'running' })
    id = thread(threadId).messages.at(-1).id
    call.onEvent({ ...step, status: 'completed' })
  })
  await reopen()
  const row = thread(threadId).messages.find(m => m.id === id)
  assert.equal(row.viewedImagePath, step.viewedImagePath)
  assert.equal(row.status, 'completed')
  assert.equal(row.text, '')
  const page = request('history', { threadId, before: 'latest' })
  assert.equal(page.threadId, threadId)
  assert.deepEqual(page.messages.find(m => m.id === id), row)
})

test('v14 历史只还原 Codex 查看图片的路径，不根据工具输出或普通标题授权', async t => {
  const { create, thread, complete, reopen } = fixture(t)
  const id = create()
  const summary = '/var/folders/test/旧图.png'
  await complete(id, undefined, call => {
    for (const title of ['查看图片', '读取文件']) {
      call.onEvent({ type: 'step', id: title, kind: 'read', status: 'completed', title, summary })
    }
  })
  await reopen('ALTER TABLE stepInfo DROP COLUMN viewedImagePath; PRAGMA user_version=14')
  assert.deepEqual(thread(id).messages.filter(m => m.role === 'step').map(m => m.viewedImagePath), [summary, undefined])
})

test('v7 升级保留原生会话和旧版标题，后续步骤能按新结构保存', async t => {
  const { create, thread, complete, reopen } = fixture(t)
  const threadId = create()
  await complete(threadId, undefined, call => call.onEvent({ type: 'step', id: 'op', title: '执行命令', status: 'completed' }))
  await reopen('DROP TABLE stepInfo; PRAGMA user_version=7')
  const old = thread(threadId).messages.at(-1)
  assert.equal(old.title, '执行命令')
  assert.equal(old.text, '')
  await complete(threadId, '继续执行', call => {
    assert.equal(call.sessionId, 'cli-' + threadId)
    call.onEvent({ type: 'step', id: 'op', kind: 'command', title: '执行命令',
      summary: 'echo "保留  空格"', detail: '保留  空格', status: 'completed', exitCode: 0 })
  })
  const current = thread(threadId).messages.at(-1)
  assert.equal(current.summary, 'echo "保留  空格"')
  assert.equal(current.text, '保留  空格')
  assert.equal(current.exitCode, 0)
  assert.notEqual(current.id, old.id)
})

test('插话在启动期间等待，回执分开前后消息，重复请求与回执不重复写入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { create, request, thread, calls, draft } = fixture(t)
  const id = create()
  const start = draft(id)
  const { turnId } = request('startTurn', start)
  const input = { ...draft(id, '追加约束'), mode: 'steer', turnId }
  request('followUp', input)
  request('followUp', input)
  await setImmediate()
  const sent = []
  const call = calls[0]
  call.onEvent({ type: 'steerAccepted', id: input.inputId })
  t.mock.timers.tick(DESKTOP.work.steerReceiptMs)
  assert.equal(thread(id).followUps[0].receipt, 'delayed')
  call.onSteerReady((...args) => sent.push(args))
  assert.deepEqual(sent, [[input.inputId, input.draft]])
  assert.equal(thread(id).followUps[0].state, 'steering')
  call.onEvent({ type: 'delta', text: '之前' })
  call.onEvent({ type: 'steered', id: input.inputId })
  call.onEvent({ type: 'steered', id: input.inputId })
  call.onEvent({ type: 'delta', text: '之后' })
  request('followUp', input)
  request('startTurn', start)
  assert.equal(sent.length, 1)
  assert.deepEqual(thread(id).messages.map(m => m.text), [start.draft, '之前', input.draft, '之后'])
  assert(Number.isFinite(Date.parse(thread(id).messages[2].steeredAt)))
  assert.equal(thread(id).messages[0].steeredAt, undefined)
  assert.deepEqual(thread(id).followUps, [])
  assert.equal(calls.length, 1)
  call.finish()
})

test('插话超时只刷新跟进条，迟到接收和拒绝分别结算，原回复不断段', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { create, request, thread, calls, start, draft, frames } = fixture(t)
  const threadId = create(undefined, 'agy')
  const { turnId, call } = await start(threadId)
  const sent = []
  call.onSteerReady(id => sent.push(id))
  call.onEvent({ type: 'delta', id: 1, text: '原' })
  const send = text => {
    const input = { ...draft(threadId, text), mode: 'steer', turnId }
    request('followUp', input)
    return input
  }
  const first = send('迟到拒绝'), second = send('迟到成功')
  const latest = () => frames.at(-1).state.threads.find(item => item.id === threadId)
  const tick = ms => t.mock.timers.tick(ms)
  assert.equal(DESKTOP.work.steerReceiptMs, 30_000)
  tick(DESKTOP.work.steerReceiptMs - 1)
  assert.equal(thread(threadId).followUps[0].receipt, undefined)
  tick(1)
  tick(DESKTOP.work.pushDelayMs)
  assert.deepEqual(latest().followUps.map(row => [row.text, row.state, row.receipt]), [
    [first.draft, 'steering', 'delayed'], [second.draft, 'steering', 'delayed'],
  ])
  for (const action of ['edit', 'promote', 'remove']) {
    request('manageFollowUp', { threadId, turnId, inputId: first.inputId, action }, false)
  }
  request('followUp', first)
  call.onSteerReady(() => assert.fail('不能重发'))
  call.onEvent({ type: 'steerAccepted', id: second.inputId })
  tick(DESKTOP.work.pushDelayMs)
  assert.deepEqual(latest().followUps.map(row => row.receipt), ['delayed', 'accepted'])
  assert.deepEqual(latest().messages.map(row => row.text), ['工作内容', '原'])
  call.onEvent({ type: 'steerFailed', id: second.inputId })
  call.onEvent({ type: 'delta', id: 1, text: '回复' })
  call.onEvent({ type: 'steerFailed', id: first.inputId })
  call.onEvent({ type: 'steered', id: second.inputId })
  call.onEvent({ type: 'delta', id: 2, text: '之后' })
  call.finish()
  await setImmediate()
  assert.deepEqual(thread(threadId).messages.map(row => row.text), ['工作内容', '原回复', second.draft, '之后'])
  assert.deepEqual(thread(threadId).followUps.map(row => [row.text, row.state]), [[first.draft, 'held']])
  assert.deepEqual(sent, [first.inputId, second.inputId])
  assert.equal(calls.length, 1)
})

test('插话启动超时后不支持写入或写入失败，保留原文且不转队列', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { create, request, thread, calls, draft } = fixture(t)
  let writes = 0
  const fail = () => { writes++; throw new Error('write failed') }
  for (const [writer, state] of [[null, 'held'], [fail, 'unconfirmed']]) {
    const id = create(undefined, 'agy')
    const { turnId } = request('startTurn', draft(id))
    const input = { ...draft(id, '保留原文'), mode: 'steer', turnId }
    request('followUp', input)
    await setImmediate()
    const call = calls.at(-1)
    t.mock.timers.tick(DESKTOP.work.steerReceiptMs)
    call.onSteerReady(writer)
    call.finish()
    await setImmediate()
    assert.deepEqual(thread(id).followUps.map(row => [row.state, row.text, row.receipt]), [[state, input.draft, undefined]])
    assert.equal(thread(id).messages.length, 1)
  }
  assert.equal(writes, 1)
  assert.equal(calls.length, 2)
})

test('超过 32 条的待发队列保持顺序，断开后仍可查看', async t => {
  const { create, request, thread, calls, draft, start, finish, reopen } = fixture(t)
  const threadId = create()
  const { turnId, call } = await start(threadId)
  const messages = Array.from({ length: 33 }, (_, n) => '第' + n + '条')
  for (const text of messages) request('followUp', { ...draft(threadId, text), mode: 'queue', turnId })
  await finish(call, 'unknown')
  await reopen()
  assert.deepEqual(thread(threadId).followUps.map(item => item.text), messages)
  assert.equal(calls.length, 1)
})

test('排队、提前插话、移除，正常结束后按顺序执行且不清空新草稿', async t => {
  const { create, request, thread, calls, draft, start } = fixture(t)
  const threadId = create()
  const { turnId } = await start(threadId)
  const sent = []
  calls[0].onSteerReady((...args) => sent.push(args))
  const send = (text, mode = 'queue') => {
    const body = { ...draft(threadId, text), mode, turnId }
    request('followUp', body)
    return body.inputId
  }
  const first = send('提前')
  send('下一轮')
  const removed = send('移除')
  send('/compact', 'steer')
  const change = (inputId, action) => request('manageFollowUp', { threadId, turnId, inputId, action })
  change(removed, 'remove')
  change(first, 'promote')
  assert.deepEqual(sent, [[first, '提前']])
  calls[0].onEvent({ type: 'steered', id: first })
  draft(threadId, '新草稿')
  calls[0].finish()
  await setImmediate()
  await setImmediate()
  assert.equal(calls[1].text, '下一轮')
  assert.equal(calls[1].sessionId, 'cli-' + threadId)
  assert.equal(thread(threadId).draft, '新草稿')
  assert.equal(thread(threadId).followUps.length, 1)
  calls[1].finish()
  await setImmediate()
  await setImmediate()
  assert.equal(calls[2].text, '/compact')
  assert.equal(thread(threadId).draft, '新草稿')
  assert.deepEqual(thread(threadId).followUps, [])
  calls[2].finish()
})

test('中止后未确认的插话与队列不重发，重启可恢复文字和默认行为', async t => {
  const { create, request, thread, calls, draft, start, reopen } = fixture(t)
  const threadId = create(undefined, 'agy')
  request('setFollowUpMode', { mode: 'queue' })
  const { turnId } = await start(threadId)
  calls[0].onSteerReady(() => {})
  const one = { ...draft(threadId, '未确认'), mode: 'steer', turnId }
  request('followUp', { ...one, turnId: 'wrong' }, false)
  request('followUp', one)
  const confirmed = ['已接收一', '已接收二'].map(text => {
    const input = { ...draft(threadId, text), mode: 'steer', turnId }
    request('followUp', input)
    return input
  })
  for (const item of confirmed.toReversed()) calls[0].onEvent({ type: 'steerAccepted', id: item.inputId })
  request('followUp', { ...draft(threadId, '还没发'), mode: 'queue', turnId })
  request('cancel', { threadId, turnId })
  await reopen()
  assert.equal(request('snapshot').state.followUpMode, 'queue')
  assert.deepEqual(thread(threadId).messages.map(row => row.text), ['工作内容', ...confirmed.map(item => item.draft)])
  assert.deepEqual(thread(threadId).followUps.map(item => item.state), ['unconfirmed', 'held'])
  request('manageFollowUp', { threadId, turnId, inputId: one.inputId, action: 'edit' })
  assert.equal(thread(threadId).draft, one.draft)
  assert.equal(calls.length, 1)
})

test('编辑排队消息不丢独立草稿，取消还原，轮到编辑中的消息时不抢发旧版', async t => {
  const { create, request, thread, calls, draft } = fixture(t)
  const threadId = create()
  const { turnId } = request('startTurn', draft(threadId))
  const queued = draft(threadId, '原指令')
  request('followUp', { ...queued, mode: 'queue', turnId })
  const change = action => request('manageFollowUp', { threadId, turnId, inputId: queued.inputId, action })
  draft(threadId, '我还在写')
  change('edit')
  assert.equal(thread(threadId).draft, '原指令')
  draft(threadId, '取消的编辑')
  change('discard')
  assert.equal(thread(threadId).draft, '我还在写')
  change('edit')
  draft(threadId, '已更正')
  change('update')
  assert.equal(thread(threadId).draft, '我还在写')
  assert.equal(thread(threadId).followUps[0].text, '已更正')
  change('edit')
  await setImmediate()
  calls[0].finish()
  await setImmediate()
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.equal(thread(threadId).followUps[0].state, 'held')
  change('discard')
  assert.equal(thread(threadId).draft, '我还在写')
})

test('纯附件草稿重启后可发，排队时保留文件，工作提醒不携带路径', async t => {
  const { create, request, thread, calls, draft, finish, reopen, notices } = fixture(t)
  const threadId = create()
  const files = [{ path: '/Users/example/仅工作台/输入文档.md', kind: 'file' }]
  const only = draft(threadId, encodeDraft('', files))
  await reopen()
  assert.deepEqual(decodeDraft(thread(threadId).draft), { text: '', files })
  const { turnId } = request('startTurn', only)
  await setImmediate()
  assert.equal(thread(threadId).title, '输入文档.md')
  assert.equal(calls[0].text, only.draft)
  const queued = draft(threadId, encodeDraft('再次检查', files))
  request('followUp', { ...queued, turnId, mode: 'queue' })
  calls[0].finish()
  await setImmediate()
  await setImmediate()
  assert.equal(calls[1].text, queued.draft)
  await finish(calls[1])
  assert(!JSON.stringify(notices()).includes('仅工作台'))
})

test('按指定回答分叉，分叉之间共享历史，独立续聊和删除，原生标识仅留在工作宿主', async t => {
  const { request, thread, calls, draft, create, start, finish, complete, reopen, handle } = fixture(t)
  const source = create()
  assert.equal(thread(source).memoryMode, undefined)
  const fork = (threadId, messageId, ok = true) => request('forkThread', { threadId, messageId }, ok).threadId
  await start(source, '第一问')
  calls[0].onNativeTurn('private-native-turn')
  calls[0].onEvent({ type: 'step', kind: 'command', id: 'cmd', title: '命令', status: 'completed', detail: '详情'.repeat(2600) })
  calls[0].onEvent({ type: 'agent', agentId: 'private-agent', name: '助手', status: 'completed',
    message: { id: 'one', role: 'assistant', text: '子智能体答复' } })
  calls[0].onEvent({ type: 'delta', text: '第一答' })
  const [user, step, agent, answer] = thread(source).messages
  fork(source, answer.id, false)
  await finish(calls[0])
  const first = thread(source)
  fork(source, user.id, false)
  fork(create(), answer.id, false)
  await complete(source, '后续问题', call => call.onEvent({ type: 'delta', text: '后续答复' }))
  draft(source, '原有草稿')
  request('setSettled', { threadId: source, settled: true })
  const id = fork(source, answer.id)
  const child = thread(id)
  assert.deepEqual(child.forkedFrom, { threadId: source, turnId: answer.turnId })
  assert.equal(child.memoryMode, undefined)
  assert.equal(thread(source).forkedFrom, undefined)
  assert.deepEqual(child.messages, first.messages)
  assert.deepEqual(child.completedTurns, first.completedTurns)
  assert.equal(child.title, '第一问 fork')
  assert.equal(child.draft, '')
  assert.equal(child.settledAt, null)
  assert.equal(child.model, first.model)
  assert.equal(child.isDraft, false)
  assert.equal(thread(source).draft, '原有草稿')
  assert.equal(calls.length, 2)
  assert.doesNotMatch(JSON.stringify(child), /private-native-turn|private-agent|cli-|后续/)
  const grandchild = fork(id, answer.id)
  assert.deepEqual(thread(grandchild).forkedFrom, { threadId: id, turnId: answer.turnId })
  request('deleteThread', { threadId: source })
  request('deleteThread', { threadId: id })
  await reopen()
  assert.deepEqual(thread(grandchild).messages, first.messages)
  assert.deepEqual(thread(grandchild).forkedFrom, { threadId: id, turnId: answer.turnId })
  assert.equal(request('stepOutput', { threadId: grandchild, messageId: step.id }).text, '详情'.repeat(2600))
  const childRead = await handle({ type: 'agentThread', threadId: grandchild, messageId: agent.id })
  assert.equal(childRead.agents[0].messages[0].text, '子智能体答复')
  assert.equal(request('history', { threadId: grandchild, before: agent.id }).messages.length, 2)
  assert.deepEqual(request('historyIndex', { threadId: grandchild, before: 'latest' }).items.map(m => m.user), ['第一问'])
  await start(grandchild, '分叉继续')
  const next = calls[2]
  assert.equal(next.sessionId, null)
  assert.equal(next.fork.sessionId, 'cli-' + source)
  assert.equal(next.fork.nativeId, 'private-native-turn')
  assert.match(next.handoff, /第一答/)
  assert.doesNotMatch(next.handoff, /后续|详情|子智能体答复/)
  await finish(next)
  await start(grandchild, '再问')
  assert.equal(calls[3].sessionId, 'cli-' + grandchild)
  assert(!calls[3].fork && !calls[3].handoff)
  assert(!thread(grandchild).messages.some(m => m.forkHandoff))
})

test('旧分叉显示来源。交接使用各轮选定的模型，不回填旧模型或随选择器变化', async t => {
  const { request, thread, calls, create, complete, reopen } = fixture(t)
  const source = create()
  const turnId = await complete(source, '初始问题', call => call.onEvent({ type: 'delta', text: '历史回答' }))
  const messageId = thread(source).messages.at(-1).id
  const { threadId } = request('forkThread', { threadId: source, messageId })
  await reopen('ALTER TABLE turn DROP COLUMN selectedModel; ALTER TABLE turn DROP COLUMN forkHandoffFrom; PRAGMA user_version=23')
  assert.deepEqual(thread(threadId).forkedFrom, { threadId: source, turnId })
  assert.deepEqual(thread(threadId).messages, thread(source).messages)
  request('saveDraft', { threadId, draft: '继续', model: 'selected' })
  request('startTurn', { threadId, inputId: randomUUID(), draft: '继续' })
  await setImmediate()
  const call = calls.at(-1)
  call.onHandoff()
  call.finish()
  await setImmediate()
  request('saveDraft', { threadId, draft: '', model: 'later' })
  const last = thread(threadId).messages.at(-1)
  assert.deepEqual(last.forkHandoff, { from: { provider: 'codex', model: null }, to: { provider: 'codex', model: 'selected' } })
  assert.equal(last.text, '继续')
})

test('议题选段只匹配可见文字，重复的文字需要可区分的上下文', () => {
  const source = '[目标](https://example.test/private) 与 **目标**'
  const selection = { start: 0, end: 2, text: '目标', prefix: '', suffix: '' }
  assert.equal(matchesIssueSelection(source, selection), false)
  assert.equal(matchesIssueSelection(source, { ...selection, suffix: ' 与 目标' }), true)
  assert.equal(matchesIssueSelection(source, { ...selection, text: 'private', end: 7 }), false)
  assert.equal(matchesIssueSelection('A &amp; B', { ...selection, text: 'A & B', end: 5 }), true)
})

test('议题只接收已关联会话的可见回答，验证 Markdown 选段并保留来源副本', async t => {
  let enabled = true
  const { request, thread, create, calls, start, finish, reopen } = fixture(t, () => enabled)
  const threadId = create(), other = create()
  const issue = (input, source, ok = true) => request('issues', { input, ...(source && { threadId: source }) }, ok)
  const { id: issueId } = issue({ action: 'create', title: '  验收目标  ' }).data
  const read = () => issue({ action: 'read', issueId }).data
  const second = issue({ action: 'create', title: '对照组' }, other).data.id
  assert.equal(read().title, '验收目标')
  assert.deepEqual(read().threadIds, [])
  assert.equal(calls.length, 0)
  const { call } = await start(threadId)
  const source = '保密前文 **查询耗时** 低于 100ms，保密后文。'
  call.onEvent({ type: 'delta', text: source })
  const messageId = thread(threadId).messages.at(-1).id
  const publish = { action: 'publish', issueId, messageId }
  issue(publish, threadId, false)
  issue({ action: 'link', issueId }, threadId)
  issue(publish, threadId, false)
  await finish(call)
  assert.equal(thread(threadId).messages.at(-1).id, messageId)
  issue({ ...publish, issueId: second }, other, false)
  issue({ ...publish, text: '伪造' }, threadId, false)
  issue({ ...publish, messageId: thread(threadId).messages[0].id }, threadId, false)
  const text = '查询耗时 低于 100ms'
  const selection = { start: 5, end: 5 + text.length, text, prefix: '保密前文 ', suffix: '，保密后文。' }
  issue({ ...publish, selection: { ...selection, text: '伪造内容 低于 100ms' } }, threadId, false)
  issue({ ...publish, selection }, threadId)
  issue({ ...publish, selection }, threadId)
  const copy = read()
  assert.equal(copy.notes.length, 1)
  assert.equal(copy.notes[0].text, text)
  assert.doesNotMatch(JSON.stringify(copy), /保密/)
  assert.ok(!('notes' in request('snapshot').state.issues.find(x => x.id === issueId)))
  issue({ action: 'link', issueId: second }, threadId)
  issue({ action: 'unlink', issueId }, threadId, false)
  issue(publish, threadId, false)
  issue({ action: 'remove', issueId: second, noteId: copy.notes[0].id }, undefined, false)
  assert.deepEqual(read().threadIds, [])
  assert.deepEqual(read().notes, copy.notes)
  issue({ action: 'unlink', issueId: second }, threadId)
  issue({ ...publish, issueId: second }, threadId, false)
  issue({ action: 'link', issueId }, threadId)
  const fork = request('forkThread', { threadId, messageId }).threadId
  assert.deepEqual(issue({ action: 'read', issueId: second }).data.threadIds, [other])
  request('setSettled', { threadId, settled: true })
  assert.deepEqual(read().threadIds, [threadId])
  assert.ok(thread(threadId).settledAt)
  assert.ok(!read().threadIds.includes(fork))
  enabled = false
  await reopen()
  assert.ok(!('issues' in request('snapshot').state))
  issue({ action: 'read', issueId }, undefined, false)
  issue(publish, threadId, false)
  enabled = true
  assert.deepEqual(read().notes, copy.notes)
  request('deleteThread', { threadId })
  assert.deepEqual(read().threadIds, [])
  assert.equal(read().notes[0].threadId, null)
  assert.equal(read().notes[0].text, text)
  issue({ action: 'remove', issueId, noteId: copy.notes[0].id })
  assert.equal(read().count, 0)
  issue({ action: 'delete', issueId: second })
  const replacement = issue({ action: 'create', title: '新目标' }).data
  assert.ok(replacement.id > second)
  assert.deepEqual(replacement.threadIds, [])
})

test('议题整条回答按原顺序保留看板，选段、插话和跨议题请求不能带出其他看板', async t => {
  let enabled = true
  const { request, thread, create, draft, start, finish, reopen, dbFile } = fixture(t, () => enabled)
  const threadId = create(), other = create()
  const issue = (input, source, ok = true) => request('issues', { input, ...(source && { threadId: source }) }, ok).data
  const issueId = issue({ action: 'create', title: '评测' }, threadId).id
  const second = issue({ action: 'create', title: '其他' }, other).id
  const { turnId, call } = await start(threadId)
  call.onEvent({ type: 'visual', text: '<html>插话前</html>' })
  call.onSteerReady(() => {})
  const steer = { ...draft(threadId, '补充评测'), mode: 'steer', turnId }
  request('followUp', steer)
  call.onEvent({ type: 'steered', id: steer.inputId })
  const before = '<html>评测看板' + 'x'.repeat(100_000) + '</html>'
  const after = '<html>附图</html>'
  call.onEvent({ type: 'visual', text: before })
  call.onEvent({ type: 'delta', text: '**结果**说明' })
  const messageId = thread(threadId).messages.at(-1).id
  const preview = { action: 'preview', issueId, messageId }
  issue(preview, threadId, false)
  call.onEvent({ type: 'visual', text: after })
  await finish(call)
  const expected = { before: [before], after: [after] }
  issue({ ...preview, issueId: second }, threadId, false)
  issue({ ...preview, issueId: second }, other, false)
  assert.deepEqual(issue(preview, threadId).visuals, expected)
  const publish = { action: 'publish', issueId, messageId }
  issue({ ...publish, visuals: expected }, threadId, false)
  issue(publish, threadId)
  issue({ ...publish, selection: { text: '结果', start: 0, end: 2, prefix: '', suffix: '说明' } }, threadId)
  const read = () => issue({ action: 'read', issueId }).notes
  const [answer, excerpt] = read()
  const visuals = { action: 'visuals', issueId, noteId: answer.id }
  const checkCopies = () => {
    const notes = read()
    assert.doesNotMatch(JSON.stringify(notes), /<html>/)
    assert.ok(notes[0].hasVisuals && !notes[1].hasVisuals)
    assert.deepEqual(issue(visuals).visuals, expected)
    assert.equal(issue({ ...visuals, noteId: excerpt.id }).visuals, null)
  }
  checkCopies()
  issue({ ...visuals, issueId: second }, undefined, false)
  enabled = false
  issue(visuals, undefined, false)
  issue(preview, threadId, false)
  enabled = true
  await reopen(`ALTER TABLE issueNote DROP COLUMN visuals;
    ALTER TABLE turn ADD COLUMN issueSnapshot TEXT;
    ALTER TABLE followUp ADD COLUMN issueSnapshot TEXT;
    UPDATE turn SET issueSnapshot='旧版自动附带的正文';
    PRAGMA user_version=28;`)
  checkCopies()
  const upgraded = new DatabaseSync(dbFile, { readOnly: true })
  for (const table of ['turn', 'followUp']) {
    assert.ok(!upgraded.prepare('PRAGMA table_info(' + table + ')').all().some(c => c.name === 'issueSnapshot'))
  }
  upgraded.close()
  request('deleteThread', { threadId })
  checkCopies()
  issue({ action: 'remove', issueId, noteId: answer.id })
  issue(visuals, undefined, false)
})

test('议题升级旧库不改变草稿，授权失效后不泄露共享内容', async t => {
  let enabled = true
  const { request, create, draft, thread, reopen } = fixture(t, () => enabled)
  const threadId = create()
  draft(threadId, '原草稿')
  await reopen('DROP TABLE issueNote; DROP TABLE issueThread; DROP TABLE issue; PRAGMA user_version=26;')
  assert.equal(thread(threadId).draft, '原草稿')
  assert.deepEqual(request('snapshot').state.issues, [])
  const issueId = request('issues', { threadId, input: { action: 'create', title: '样本' } }).data.id
  const rename = { input: { action: 'rename', issueId, title: '新名称' } }
  request('issues', { input: { ...rename.input, title: '\n' } }, false)
  assert.equal(request('issues', rename).data.title, '新名称')
  enabled = false
  assert.equal(request('snapshot').state.issues, undefined)
  request('issues', rename, false)
  assert.equal(thread(threadId).draft, '原草稿')
})

test('议题按编号授权，排队、提前插话和重试均不复制正文，撤销后禁止读取', async t => {
  let enabled = true
  const { request, thread, create, draft, calls, start, finish, complete, reopen } = fixture(t, () => enabled)
  const source = create(), threadId = create()
  const title = '测试要求'
  const { id } = request('issues', { threadId: source, input: { action: 'create', title } }).data
  const ref = encodeDraft('实现方案 B', [], undefined, undefined, { id, title })
  const original = draft(threadId, ref)
  request('startTurn', original, false)
  assert.equal(thread(threadId).draft, ref)
  const shared = '共享内容 <tag> & 测试'
  await complete(source, undefined, call => call.onEvent({ type: 'delta', text: shared }))
  const messageId = thread(source).messages.at(-1).id
  request('issues', { threadId: source, input: { action: 'publish', issueId: id, messageId } })
  enabled = false
  request('startTurn', original, false)
  assert.equal(thread(threadId).draft, ref)
  enabled = true
  const { turnId, state } = request('startTurn', original)
  assert.deepEqual(state.issues.find(row => row.id === id).threadIds, [source])
  await setImmediate()
  const first = calls[1], sent = []
  first.onSteerReady((...args) => sent.push(args))
  assert.equal(first.text, ref)
  assert.ok(!('issueSnapshot' in first))
  const blocks = promptBlocks(ref, 'codex', { ...first, issueTool: true })
  assert.doesNotMatch(JSON.stringify(blocks), /共享内容|测试要求|<tag>/)
  assert.match(blocks[1].text, new RegExp('read ' + id))
  assert.equal(first.readIssue(id).notes[0].text, shared)
  assert.throws(() => first.readIssue(id + 1))
  enabled = false
  assert.throws(() => first.readIssue(id))
  enabled = true
  const later = { ...draft(threadId, ref), mode: 'queue', turnId }
  request('followUp', later)
  const promote = { ...draft(threadId, ref), mode: 'queue', turnId }
  request('followUp', promote)
  request('issues', { input: { action: 'rename', issueId: id, title: '最新标题' } })
  request('followUp', later)
  request('manageFollowUp', { threadId, turnId, inputId: promote.inputId, action: 'promote' })
  assert.deepEqual(sent, [[promote.inputId, ref]])
  first.onEvent({ type: 'steered', id: promote.inputId })
  draft(threadId, ref)
  first.finish()
  await setImmediate()
  await setImmediate()
  assert.throws(() => first.readIssue(id))
  assert.equal(calls[2].readIssue(id).title, '最新标题')
  await finish(calls[2], 'failed')
  const retry = { threadId, turnId: thread(threadId).turnId }
  await reopen()
  enabled = false
  request('retryTurn', retry, false)
  enabled = true
  request('retryTurn', retry)
  await setImmediate()
  assert.equal(calls[3].readIssue(id).notes[0].text, shared)
  assert.equal(thread(threadId).draft, ref)
  await finish(calls[3])
  const { call: plain } = await start(threadId, '普通输入 #24')
  assert.throws(() => plain.readIssue(id))
  plain.onSteerReady(() => {})
  const extra = { ...draft(threadId, ref), mode: 'steer', turnId: thread(threadId).turnId }
  request('followUp', extra)
  assert.equal(plain.readIssue(id).notes[0].text, shared)
  plain.onEvent({ type: 'steerFailed', id: extra.inputId })
  assert.throws(() => plain.readIssue(id))
  request('issues', { input: { action: 'delete', issueId: id } })
  request('followUp', { ...draft(threadId, ref), mode: 'steer', turnId: extra.turnId }, false)
  assert.equal(thread(threadId).draft, ref)
  assert(!JSON.stringify(thread(threadId)).includes(shared))
  plain.finish()
})

test('长回答跨存储片段、议题页面和工具分页均可完整读取，工具只在本轮生效', async t => {
  const { request, thread, create, root, start, finish, complete } = fixture(t, () => true)
  const threadId = create(), title = '长报告'
  const { id } = request('issues', { threadId, input: { action: 'create', title } }).data
  const report = '中'.repeat(DESKTOP.work.issues.toolPageChars - 1) + '🐟'.repeat(DESKTOP.work.maxMessageChars)
  await complete(threadId, undefined, call => {
    call.onEvent({ type: 'visual', text: '<html>看板</html>' })
    call.onEvent({ type: 'delta', text: report })
  })
  const messageId = thread(threadId).messages.find(m => m.role === 'assistant').id
  request('issues', { threadId, input: { action: 'publish', issueId: id, messageId } })
  const read = { action: 'read', issueId: id }
  const page = request('issues', { input: read }).data
  assert.ok(page.next)
  const rest = request('issues', { input: { ...read, cursor: page.next } }).data
  assert.equal(page.notes[0].text + rest.notes[0].text, report)
  assert.equal(rest.next, undefined)
  request('issues', { input: { ...read, cursor: '0:-1' } }, false)

  const target = create()
  const { call: turn } = await start(target, encodeDraft('查报告', [], undefined, undefined, { id, title }))
  const tool = buildWorkIssue(root)
  const bridge = await issueBridge(tool)
  t.after(() => bridge.close())
  bridge.bind(turn)
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [tool, 'read', ...args], { env: bridge.environment })).stdout)
  await assert.rejects(run(String(id + 1)))
  const first = await run(String(id))
  assert.deepEqual(Object.keys(first.notes[0]), ['id', 'text'])
  assert.ok(first.notes[0].text.endsWith('🐟'))
  let body = first.notes[0].text
  let next = await run(String(id), first.next)
  for (;;) {
    body += next.notes[0].text
    if (!next.next) break
    next = turn.readIssue(id, next.next)
  }
  assert.equal(body, report)
  await finish(turn)
  await assert.rejects(run(String(id)))
  bridge.bind(null)
  await assert.rejects(run(String(id)))
})

test('排队议题未送达时不授权，送达后按需获取最新内容，切换执行器不重放共享内容', async t => {
  const { request, thread, create, draft, start, finish, complete } = fixture(t, () => true)
  const source = create(), threadId = create(), title = '独立议题'
  const { id } = request('issues', { threadId: source, input: { action: 'create', title } }).data
  async function publish(text) {
    await complete(source, undefined, call => call.onEvent({ type: 'delta', text }))
    const messageId = thread(source).messages.at(-1).id
    request('issues', { threadId: source, input: { action: 'publish', issueId: id, messageId } })
  }
  await publish('第一条私有内容')
  const { turnId, call: active } = await start(threadId, '当前提问')
  const delivered = []
  active.onSteerReady((inputId, text) => {
    delivered.push(text)
    active.onEvent({ type: 'steered', id: inputId })
  })
  const ref = text => encodeDraft(text, [], undefined, undefined, { id, title })
  const pending = ['取消', '保存'].map(text => {
    const input = draft(threadId, ref(text))
    request('followUp', { ...input, mode: 'queue', turnId })
    return input.inputId
  })
  assert.throws(() => active.readIssue(id))
  await publish('第二条私有内容')
  for (const [i, inputId] of pending.entries()) {
    const change = action => request('manageFollowUp', { threadId, turnId, inputId, action })
    change('edit')
    draft(threadId, ref('更新'))
    change(i ? 'update' : 'discard')
    change('promote')
  }
  assert.deepEqual(delivered, [ref('取消'), ref('更新')])
  assert.deepEqual(active.readIssue(id).notes.map(note => note.text), ['第一条私有内容', '第二条私有内容'])
  await finish(active)
  request('saveDraft', { threadId, draft: '换执行器', provider: 'agy', model: '' })
  const { call: next } = await start(threadId, '换执行器')
  assert.equal(next.provider, 'agy')
  assert.match(next.handoff, /当前提问/)
  assert.doesNotMatch(next.handoff, /私有内容|fish-files:|独立议题/)
  next.finish()
})

test('议题按实际发送预算拒绝过长输入，保留草稿与待发队列', async t => {
  const { request, thread, create, draft, calls, start, finish, complete } = fixture(t, () => true)
  const threadId = create(), title = '样本'
  const { id } = request('issues', { threadId, input: { action: 'create', title } }).data
  await complete(threadId, undefined, call => call.onEvent({ type: 'delta', text: 'x'.repeat(2000) }))
  const input = { action: 'publish', issueId: id, messageId: thread(threadId).messages.at(-1).id }
  request('issues', { threadId, input })
  const { turnId, call } = await start(threadId)
  call.onUsage({ size: 6000, used: 2950 })
  const ref = encodeDraft('检查', [], undefined, undefined, { id, title })
  const pending = draft(threadId, ref)
  assert.match(request('followUp', { ...pending, mode: 'queue', turnId }, false).error, /上下文/)
  assert.deepEqual(thread(threadId).followUps, [])
  await finish(call)
  assert.match(request('startTurn', pending, false).error, /上下文/)
  assert.equal(thread(threadId).draft, ref)
  assert.equal(calls.length, 2)
})

test('选段引用随草稿恢复，区分批注与摘录，在 CLI 输入中仅展开一次并隔离会话', async t => {
  const { request, thread, calls, draft, create, finish, complete, reopen } = fixture(t)
  const threadId = create()
  const text = '引用 </assistant_citations> & <script>'
  await complete(threadId, undefined, call => call.onEvent({ type: 'delta', text: '前文' + text + '后文' }))
  const messageId = thread(threadId).messages.at(-1).id
  const citation = { version: 1, threadId, messageId, text, start: 2, end: 2 + text.length,
    prefix: '前文', suffix: '后文', comment: '请解释' }
  const quoted = c => encodeDraft('看\uFFFC和\uFFFC', [{ path: '/tmp/note', kind: 'file' }], undefined,
    [{ offset: 1, citation: c }, { offset: 3, citation: c }])
  request('saveDraft', { threadId: create(), draft: quoted(citation) }, false)
  for (const invalid of [{ messageId: thread(threadId).messages[0].id }, { text: 'a'.repeat(8001) }, { comment: 'b'.repeat(8001) }]) {
    request('saveDraft', { threadId, draft: quoted({ ...citation, ...invalid }) }, false)
  }
  const saved = draft(threadId, quoted(citation))
  await reopen()
  assert.equal(thread(threadId).draft, saved.draft)
  assert.deepEqual(decodeDraft(saved.draft).citations[1].citation, citation)
  assert.match(draftSummary(saved.draft), /请解释/)
  request('startTurn', saved)
  await setImmediate()
  for (const provider of ['codex', 'agy']) {
    const [block] = promptBlocks(thread(threadId).messages.at(-1).text, provider)
    assert.match(block.text, /^看\[assistant-quote-1\]和\[assistant-quote-1\]/)
    assert.equal(block.text.match(/<\/assistant_citations>/g).length, 1)
    assert.doesNotMatch(block.text, /<script>|fish-files:|\uFFFC/)
    assert.match(block.text, /\/tmp\/note/)
    const json = block.text.split('<assistant_citations>\n')[1].split('\n</assistant_citations>')[0]
    assert.deepEqual(JSON.parse(json.slice(json.indexOf('\n'))), [{ id: 'assistant-quote-1', citation }])
  }
  await finish(calls[1])
})

test('跨 CLI 分叉与回复保留引用，隔离其他会话，允许只发引用和插话', async t => {
  const { request, thread, calls, draft, create, finish, complete, reopen } = fixture(t)
  const source = create()
  await complete(source, '原问题', call => {
    call.onNativeTurn('parent')
    call.onEvent({ type: 'agent', name: '子任务', agentId: 'native-child', status: 'completed' })
    call.onEvent({ type: 'delta', text: '回答正文' + '长'.repeat(500) + '末尾' })
  })
  const messageId = thread(source).messages.at(-1).id
  const reply = { messageId, text: '回答正文', agents: ['子任务'] }
  const quote = encodeDraft('', [], reply)
  request('saveDraft', { threadId: create(), draft: quote }, false)
  const { threadId } = request('forkThread', { threadId: source, messageId })
  request('saveDraft', { threadId, draft: quote, provider: 'agy', model: '' })
  await reopen()
  assert.deepEqual(decodeDraft(thread(threadId).draft).replyTo, reply)
  const { turnId } = request('startTurn', { threadId, draft: quote, inputId: randomUUID() })
  await setImmediate()
  const call = calls[1]
  assert(!call.fork && !call.sessionId)
  assert.match(call.handoff, /原问题/)
  assert(!thread(threadId).messages.some(m => m.forkHandoff))
  call.onHandoff()
  const transfer = { from: { provider: 'codex', model: 'internal-model' }, to: { provider: 'agy', model: 'internal-model' } }
  assert.deepEqual(thread(threadId).messages.at(-1).forkHandoff, transfer)
  assert.match(call.readReply(messageId).text, /末尾$/)
  assert.equal(call.readReply(messageId).agents[0].title, '子任务')
  assert.throws(() => call.readReply(thread(source).messages[0].id))
  const followed = encodeDraft('核对', [{ path: '/tmp/a.png', kind: 'image' }], reply)
  call.onSteerReady((id, text) => {
    assert.equal(text, followed)
    call.onEvent({ type: 'steered', id })
  })
  request('followUp', { ...draft(threadId, followed), mode: 'steer', turnId })
  assert.deepEqual(thread(threadId).messages.slice(-2).map(m => m.text), [quote, followed])
  assert(!thread(threadId).messages.at(-1).forkHandoff)
  await finish(call)
  await reopen()
  assert.deepEqual(thread(threadId).messages.filter(m => m.forkHandoff).map(m => m.forkHandoff), [transfer])
  assert(!thread(source).messages.some(m => m.forkHandoff))
})

test('排队回复在原会话删除后仍引用完整回答，移除项目清理嵌套分叉', async t => {
  const { request, thread, calls, draft, create, start, finish, complete, reopen } = fixture(t)
  const source = create()
  const body = '多'.repeat(DESKTOP.work.maxMessageChars) + '完整末尾'
  await complete(source, '第一轮', call => call.onEvent({ type: 'delta', text: body }))
  const { projectId, messages } = thread(source)
  const messageId = messages[1].id
  const quote = encodeDraft('', [], { messageId, text: '多', agents: [] })
  const fork = threadId => request('forkThread', { threadId, messageId }).threadId
  const child = fork(source)
  fork(child)
  request('deleteThread', { threadId: source })
  const { turnId } = await start(child, '第二轮')
  request('followUp', { ...draft(child, quote), mode: 'queue', turnId })
  calls[1].finish()
  await setImmediate()
  await setImmediate()
  assert.equal(calls[2].text, quote)
  assert.equal(calls[2].readReply(messageId).text, body)
  await finish(calls[2])
  assert.equal(request('historyIndex', { threadId: child, before: 'latest' }).items.at(-1).user, '多')
  fork(child)
  request('removeProject', { projectId })
  await reopen()
  assert.deepEqual(request('snapshot').state.threads, [])
})

test('提问按本轮绑定，拒绝错误答案和重复提交，私密回答不进入会话记录', async t => {
  const { request, create, thread, start, finish } = fixture(t)
  const threadId = create()
  const { turnId, call } = await start(threadId)
  const first = call.ask([{ title:'选一项', type:'choice', required:true, options:[{ label:'甲' }] },
    { title:'填写', type:'text', required:true, secret:true, options:[] }])
  const [item] = thread(threadId).approvals
  const body = { threadId, turnId, approvalId:item.id, answers:[[0], 'private-answer'] }
  for (const patch of [{ turnId:'stale' }, { answers:[[9], '123'] }, { answers:[null, '123'] }, { answers:[[0]] }]) {
    request('answerQuestions', { ...body, ...patch }, false)
  }
  assert.equal(thread(threadId).status, 'waiting')
  request('answerQuestions', body)
  request('answerQuestions', body, false)
  assert.deepEqual(await first, body.answers)
  assert.equal(thread(threadId).status, 'running')
  assert(!JSON.stringify(thread(threadId)).includes('private-answer'))
  const second = call.ask(item.questions)
  request('answerQuestions', { ...body, approvalId:thread(threadId).approvals[0].id, answers:[] })
  assert.deepEqual(await second, [])
  await finish(call)
  assert.equal(thread(threadId).status, 'completed')
})

test('电脑操作在完成时更新原步骤，v25 升级、重新打开及翻页保留应用标识', async t => {
  const { request, create, thread, complete, reopen } = fixture(t)
  const threadId = create()
  await reopen('ALTER TABLE stepInfo DROP COLUMN appId; PRAGMA user_version=25')
  const step = { type:'step', id:'a', kind:'computer', title:'Computer Use', summary:'整理目录' }
  let id
  await complete(threadId, undefined, call => {
    call.onEvent({ ...step, status:'running' })
    id = thread(threadId).messages.at(-1).id
    call.onEvent({ ...step, status:'completed', title:'Finder', appId:'com.apple.finder' })
  })
  await reopen()
  const rows = thread(threadId).messages.filter(m=>m.role==='step')
  assert.equal(rows.length,1)
  assert.equal(rows[0].id,id)
  assert.equal(rows[0].appId,'com.apple.finder')
  assert.equal(rows[0].title,'Finder')
  assert.deepEqual(request('history',{ threadId, before:'latest' }).messages.find(m=>m.id===id),rows[0])
})

test('agy 复用子智能体跨轮次继承角色名并保持运行状态', async t => {
  const childSession = 'ad65c230-198d-4b08-88d0-e89f565823d5'
  const { create, thread, runner, start, finish } = fixture(t)
  runner.background = () => true
  const threadId = create(undefined, 'agy')
  const { call: firstCall } = await start(threadId)
  firstCall.onEvent({
    type: 'agent', agentId: 'a-first', name: 'Frontend Header Coder',
    nativeSessionId: childSession, status: 'running',
    message: { id: 'task', role: 'user', text: 'First task' },
  })
  const first = thread(threadId).messages.filter(m => m.role === 'agent').at(-1)
  assert.equal(first.title, 'Frontend Header Coder')
  assert.equal(first.status, 'running')
  firstCall.onEvent({ type: 'agent', agentId: 'a-first', name: 'Frontend Header Coder', nativeSessionId: childSession, status: 'completed' })
  assert.equal(thread(threadId).messages.find(m => m.id === first.id).status, 'completed')
  await finish(firstCall)

  // Second turn reuses the same subagent via send_message (no Role provided in rawInput).
  const { call: secondCall } = await start(threadId, '继续修抽屉问题')
  secondCall.onEvent({
    type: 'agent', agentId: 'a-reuse', name: '子智能体',
    nativeSessionId: childSession, status: 'running',
    message: { id: 'task', role: 'user', text: 'Fix inline drawer' },
  })
  const reused = thread(threadId).messages.filter(m => m.role === 'agent').at(-1)
  assert.equal(reused.title, 'Frontend Header Coder')
  assert.equal(reused.status, 'running')
  // If the parent turn returns while the subagent is still running, background retains it with the inherited label.
  await finish(secondCall)
  assert.equal(thread(threadId).status, 'background')
  assert.equal(thread(threadId).background.length, 1)
  assert.equal(thread(threadId).background[0].kind, 'subagent')
  assert.equal(thread(threadId).background[0].label, 'Frontend Header Coder')
  assert.equal(thread(threadId).backgroundWaiting, true)
  secondCall.onEvent({ type: 'agent', agentId: 'a-reuse', name: '子智能体', nativeSessionId: childSession, status: 'completed' })
  await setImmediate()
  assert.equal(thread(threadId).messages.find(m => m.id === reused.id).status, 'completed')
})

test('同轮复用同一子智能体携带新 invocationId 时在最新步骤位置生成新卡片行', async t => {
  const { create, start, thread } = fixture(t)
  const threadId = create()
  const { call } = await start(threadId, '分步委派')
  call.onEvent({ type: 'agent', agentId: 'codex-child-1', invocationId: 'codex-child-1#1', name: 'Worker', status: 'running' })
  call.onEvent({ type: 'agent', agentId: 'codex-child-1', invocationId: 'codex-child-1#1', name: 'Worker', status: 'completed' })
  call.onEvent({ type: 'delta', id: 'reply-1', text: '第一阶段完成' })
  call.onEvent({ type: 'agent', agentId: 'codex-child-1', invocationId: 'codex-child-1#2', name: 'Worker', status: 'running' })
  const roles = thread(threadId).messages.map(m => [m.role, m.status, m.text || m.title])
  assert.deepEqual(roles, [
    ['user', '', '分步委派'],
    ['agent', 'completed', 'Worker'],
    ['assistant', 'start', '第一阶段完成'],
    ['agent', 'running', 'Worker'],
  ])
  call.finish()
})

test('用户消息纠错：首条新建草稿，后续消息从前序已完成轮次分叉并回填（含附件、引用与重绑）', async t => {
  const { request, thread, calls, draft, create, start, finish, project } = fixture(t)
  const source = create()
  const file = join(project, 'notes.md')
  writeFileSync(file, 'hello')
  const firstDraft = encodeDraft('第一问写错了 @notes.md', [{ path: file, kind: 'file', mention: '@notes.md' }])
  assert.equal(copyableDraftText(firstDraft), '第一问写错了 @notes.md')
  await start(source, firstDraft)
  calls[0].onEvent({ type: 'delta', text: '第一答内容很完整' })
  const [firstUser, firstAnswer] = thread(source).messages
  // Even while the first turn is still running, correcting it opens a clean draft with the original prompt & files.
  const freshId = request('correctMessage', { threadId: source, messageId: firstUser.id }).threadId
  const fresh = thread(freshId)
  assert.equal(fresh.isDraft, true)
  assert.equal(fresh.turnId, null)
  assert.deepEqual(fresh.messages, [])
  assert.equal(fresh.draft, firstDraft)
  assert.equal(fresh.memoryMode, undefined)
  assert.equal(fresh.forkedFrom, undefined)
  // Reject non-user messages and cross-thread ids.
  request('correctMessage', { threadId: source, messageId: firstAnswer.id }, false)
  request('correctMessage', { threadId: create(), messageId: firstUser.id }, false)

  await finish(calls[0])
  const citation = { version: 1, threadId: source, messageId: firstAnswer.id, text: '内容', prefix: '第一答', suffix: '很完整', start: 3, end: 5, comment: '改这里' }
  const replyTo = { messageId: firstAnswer.id, text: '第一答内容很完整', agents: [] }
  const secondDraft = encodeDraft('看 \uFFFC 再改', [{ path: file, kind: 'file', mention: '@notes.md' }], replyTo, [{ offset: 2, citation }])
  assert.equal(copyableDraftText(secondDraft), '看 内容\n批注：改这里 再改')
  assert.equal(copyableDraftText(encodeDraft('', [], replyTo)), '回复 · 第一答内容很完整')
  await start(source, secondDraft)
  const secondUser = thread(source).messages.filter(m => m.role === 'user').at(-1)
  calls[1].onEvent({ type: 'delta', text: '第二答进行中' })

  // Correcting the second turn forks after the first completed turn and rebinds citation.threadId to the fork.
  const correctedId = request('correctMessage', { threadId: source, messageId: secondUser.id }).threadId
  const corrected = thread(correctedId)
  assert.equal(corrected.isDraft, false)
  assert.equal(corrected.memoryMode, undefined)
  assert.deepEqual(corrected.forkedFrom, { threadId: source, turnId: firstAnswer.turnId })
  assert.deepEqual(corrected.messages.map(m => m.id), [firstUser.id, firstAnswer.id])
  const decoded = decodeDraft(corrected.draft)
  assert.equal(decoded.text, '看 \uFFFC 再改')
  assert.deepEqual(decoded.files, [{ path: file, kind: 'file', mention: '@notes.md' }])
  assert.deepEqual(decoded.replyTo, replyTo)
  assert.equal(decoded.citations[0].citation.threadId, correctedId)
  // Editing and sending the rebound draft must succeed without rejecting citations/replyTo.
  const edited = encodeDraft('看 \uFFFC 改成正确写法', decoded.files, decoded.replyTo, decoded.citations)
  await start(correctedId, edited)
  assert.match(calls[2].handoff, /第一答内容很完整/)
  assert.doesNotMatch(calls[2].handoff, /第二答进行中/)
  calls[1].finish()
  calls[2].finish()
})

test('纠错重发插话时只保留失效选段的用户批注，仍可见的助手选段重绑到分叉', async t => {
  const { request, thread, calls, draft, create, start, finish, complete } = fixture(t)
  const threadId = create()
  await complete(threadId, '给个方案', call => call.onEvent({ type: 'delta', text: '上轮方案' }))
  const earlier = thread(threadId).messages.at(-1)
  const { turnId, call } = await start(threadId, '再给一个')
  call.onEvent({ type: 'delta', text: '本轮建议' })
  const current = thread(threadId).messages.at(-1)
  const quote = ({ id, text }) => ({ version: 1, threadId, messageId: id, text, prefix: '', suffix: '', start: 0, end: text.length })
  const message = encodeDraft('\uFFFC\uFFFC，请对比\uFFFC', [], undefined, [
    { offset: 0, citation: { ...quote(current), comment: '保留日志' } },
    { offset: 1, citation: quote(current) },
    { offset: 6, citation: quote(earlier) },
  ])
  call.onSteerReady(id => call.onEvent({ type: 'steered', id }))
  request('followUp', { ...draft(threadId, message), mode: 'steer', turnId })
  const followUp = thread(threadId).messages.at(-1)
  assert.equal(followUp.text, message)
  await finish(call)

  const fork = request('correctMessage', { threadId, messageId: followUp.id }).threadId
  const corrected = thread(fork).draft
  assert.deepEqual(decodeDraft(corrected), {
    text: '保留日志，请对比\uFFFC', files: [],
    citations: [{ offset: 8, citation: { ...quote(earlier), threadId: fork } }],
  })
  await start(fork, corrected)
  assert.equal(thread(fork).messages.at(-1).text, corrected)
  assert.doesNotMatch(calls[2].text, /本轮建议/)
  calls[2].finish()
})

test('界面语言设置：支持跟随系统与中英文切换、持久化并拒绝非法值', async t => {
  const { request, reopen } = fixture(t)
  const initial = request('snapshot').state
  assert.equal(initial.locale, 'system')
  assert.ok(['zh-CN', 'en'].includes(initial.resolvedLocale))

  const switchedEn = request('setLocale', { locale: 'en' }).state
  assert.equal(switchedEn.locale, 'en')
  assert.equal(switchedEn.resolvedLocale, 'en')

  await reopen()
  const reloadedEn = request('snapshot').state
  assert.equal(reloadedEn.locale, 'en')
  assert.equal(reloadedEn.resolvedLocale, 'en')

  const switchedZh = request('setLocale', { locale: 'zh-CN' }).state
  assert.equal(switchedZh.locale, 'zh-CN')
  assert.equal(switchedZh.resolvedLocale, 'zh-CN')

  const switchedSystem = request('setLocale', { locale: 'system' }).state
  assert.equal(switchedSystem.locale, 'system')
  assert.ok(['zh-CN', 'en'].includes(switchedSystem.resolvedLocale))

  request('setLocale', { locale: 'fr-FR' }, false)
  request('setLocale', { locale: '' }, false)
  request('setLocale', {}, false)
})

test('调用监控按轮次事件分类，重开补跑未到期输入且不重复分析，未授权和压缩输入不登记', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-31T00:00:00.000Z') })
  const { create, complete, reopen, request, start, finish, handle } = fixture(t)
  const seen = []
  const contexts = []
  let installed = false
  let allowed = true
  const quick = {
    status: () => ({ installed, allowed, enabled: installed, phase: installed ? 'ready' : 'absent', running: installed, switching: false }),
    async decideReady(state, _question, choices) {
      const { input, priorTask } = JSON.parse(state)
      seen.push(input)
      contexts.push(priorTask)
      const index = choices.indexOf(priorTask ? 'continue' : 'new')
      return { index, probabilities: choices.map((_, i) => Number(i === index)) }
    },
  }
  const view = () => request('callMonitor').data.taskAnalysis
  const idle = async () => { t.mock.timers.tick(DESKTOP.work.memories.idleDelayMs); await setImmediate() }
  await reopen(null, { quick })
  await complete(create(), '安装前的旧输入')
  assert.equal(view().status, 'not-installed')
  installed = true
  quick.onStateChange()
  const thread = create()
  const first = await complete(thread, '修复导出', call => {
    for (const status of ['running', 'completed']) {
      call.onEvent({ type: 'agent', name: 'private-name', agentId: 'private-child', status })
    }
    call.onContext({ residentChars: 3, memoryToolChars: 2, workbenchChars: 1, otherChars: 0 })
  })
  await complete(thread, '补齐导出测试')
  assert.deepEqual(view(), { status: 'ready', pending: 0, tasks: [] })
  await idle()
  assert.deepEqual(seen, ['修复导出', '补齐导出测试'])
  const result = view()
  assert.deepEqual(result.tasks.map(row => [row.taskId, row.turns, row.relation]), [[first, 2, 'continue']])
  assert.ok(!JSON.stringify(result).includes('导出'))
  // Exercise the wire shape through the same parser used by the independent page.
  const readDashboard = async input => {
    const response = await handle({ type: 'callMonitor', input })
    assert.equal(response.ok, true, response.error)
    return parseCallMonitorData(JSON.parse(JSON.stringify(response.data)))
  }
  const projectId = result.tasks[0].projectId
  const overview = await readDashboard({ days: 7, projectId })
  assert.equal(overview.dashboard.summary.total, 1)
  assert.equal(overview.dashboard.trend.length, 7)
  assert.equal(overview.dashboard.recent[0].taskId, first)
  assert.equal(overview.context.totalInjectedChars, 6)
  const { dashboard } = await readDashboard({ days: 0, projectId, taskId: first })
  assert.equal(dashboard.detail.task.taskId, first)
  assert.equal(dashboard.detail.task.turns, 2)
  assert.equal(dashboard.detail.events.filter(event => event.kind === 'start').length, 2)
  assert.equal(dashboard.detail.events.filter(event => event.kind === 'finish').length, 2)
  assert.equal(dashboard.detail.events.find(event => event.kind === 'context')?.chars, 6)
  assert.equal(dashboard.detail.children, 1)
  assert.equal(dashboard.detail.events.filter(event => event.kind === 'child').length, 1)
  assert.doesNotMatch(JSON.stringify(dashboard), /private-child|private-name|修复导出/)
  const filtered = await readDashboard({ days: 14, status: 'failed' })
  assert.equal(filtered.dashboard.matched, 0)
  assert.equal(filtered.dashboard.summary.total, 1)
  for (const input of [null, { days: 1 }, { days: 7, page: -1 }, { days: 7, projectId: '' }, { days: 7, projectId: 'missing' }]) {
    assert.equal((await handle({ type: 'callMonitor', input })).ok, false)
  }
  // Simulate the previous work database with task ownership but no progress ledger.
  await reopen('DROP TABLE taskAnalysisPending; DROP TABLE taskAnalysisProgress; PRAGMA user_version=63', { quick })
  await idle()
  assert.deepEqual(view(), result)
  assert.equal(seen.length, 2)
  allowed = false
  quick.onStateChange()
  const unauthorizedTurn = await complete(thread, '无授权时不登记')
  assert.equal(view().tasks.some(row => row.taskId === unauthorizedTurn), false)
  allowed = true
  quick.onStateChange()
  await complete(thread, '尚未到期')
  const beforeReopen = view()
  t.mock.timers.tick(120000)
  await reopen(null, { quick })
  t.mock.timers.tick(DESKTOP.work.memories.idleDelayMs - 120001)
  await setImmediate()
  assert.equal(seen.length, 2)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.deepEqual(seen, ['修复导出', '补齐导出测试', '尚未到期'])
  assert.equal(view().tasks.find(row => row.taskId === first)?.turns, 3)
  assert.equal(view().tasks.find(row => row.taskId === first)?.relation, 'continue')
  assert.equal(beforeReopen.tasks.find(row => row.taskId === first)?.turns, 2)
  await reopen(null, { quick })
  await idle()
  assert.deepEqual(seen, ['修复导出', '补齐导出测试', '尚未到期'])
  assert.equal(view().tasks.find(row => row.taskId === first)?.turns, 3)

  const otherSession = create()
  const otherTurn = await complete(otherSession, '另一个会话的新任务')
  await idle()
  assert.equal(seen.at(-1), '另一个会话的新任务')
  assert.equal(contexts.at(-1), '')
  assert.equal(view().tasks.find(row => row.taskId === otherTurn)?.relation, 'new')

  const interruptedTurn = await complete(thread, '中断后恢复的输入', undefined, 'failed')
  await idle()
  assert.equal(seen.at(-1), '中断后恢复的输入')
  const decisionsBeforeRetry = seen.length
  request('retryTurn', { threadId: thread, turnId: interruptedTurn })
  await setImmediate()
  await finish()
  await reopen(null, { quick })
  await idle()
  assert.equal(seen.length, decisionsBeforeRetry)
  assert.equal(view().tasks.find(row => row.taskId === first)?.turns, 5)

  // A failure after linking the input must roll back the task count and leave the input recoverable.
  const pendingTurn = await complete(thread, '提交失败后继续')
  await reopen(`CREATE TRIGGER fail_progress BEFORE UPDATE OF baselineSeq ON taskAnalysisProgress
    BEGIN SELECT RAISE(ABORT,'simulated progress write failure'); END`, { quick })
  await idle()
  assert.equal(seen.at(-1), '提交失败后继续')
  assert.equal(view().tasks.find(row => row.taskId === first)?.turns, 5)
  await reopen(db => {
    assert.ok(db.prepare('SELECT 1 FROM taskAnalysisPending WHERE turnId=? AND processed=0').get(pendingTurn))
    assert.equal(db.prepare('SELECT 1 FROM taskAnalysisInput WHERE turnId=?').get(pendingTurn), undefined)
    db.exec('DROP TRIGGER fail_progress')
  }, { quick })
  t.mock.timers.tick(0)
  await setImmediate()
  assert.equal(view().tasks.find(row => row.taskId === first)?.turns, 6)

  const beforeCompact = seen.length
  await complete(thread, '压缩前已完成')
  const { call } = await start(thread, '/compact')
  call.onEvent({ type: 'step', id: 'compact', kind: 'compaction', title: '压缩', status: 'completed' })
  await setImmediate()
  assert.equal(seen.length, beforeCompact)
  await finish(call)
  await setImmediate()
  assert.deepEqual(seen.slice(beforeCompact), ['压缩前已完成'])
})

test('注入计量按轮持久化，压缩恢复累加，空轮不拉低均值，原生命令不计入', async t => {
  const { request, create, calls, complete, reopen } = fixture(t)
  const threadId = create()
  const record = (residentChars, memoryToolChars, workbenchChars, otherChars) =>
    calls.at(-1).onContext({ residentChars, memoryToolChars, workbenchChars, otherChars })
  for (const text of ['private 首轮', '续跑', '空轮', '/compact']) {
    await complete(threadId, text, () => {
      if (text === '续跑') { record(2, 0, 0, 0); record(4, 5, 0, 0) }
      else if (text === '空轮') record(0, 0, 0, 0)
      else record(6, 5, 4, 3)
    })
  }
  await reopen()
  const data = request('callMonitor').data
  assert(!JSON.stringify(data).includes('private'))
  const c = data.context
  assert.deepEqual([c.turns, c.injectedTurns, c.totalInjectedChars, c.averageInjectedChars, c.maxInjectedChars],
    [3, 2, 29, 14.5, 18])
  assert.deepEqual(c.blocks.map(b => [b.name, b.count, b.totalChars, b.averageChars, b.maxChars]), [
    ['residentMemory', 2, 12, 6, 6], ['memoryTools', 2, 10, 5, 5],
    ['workbenchInstructions', 1, 4, 4, 4], ['otherTools', 1, 3, 3, 3],
  ])
  assert.equal(c.projects.length, 1)
  assert.equal(c.projects[0].projectId, calls[0].project.id)
  assert.equal(c.projects[0].turns, 3)
  assert.equal(c.projects[0].injectedResidentChars, 12)
  const wire = JSON.parse(JSON.stringify(data))
  const ctxView = contextMonitorView(wire, new Map([[calls[0].project.id, '示例项目']]))
  assert.deepEqual([ctxView.turns, ctxView.injectedTurns, ctxView.totalInjectedChars, ctxView.averageInjectedChars, ctxView.maxInjectedChars],
    [3, 2, 29, 14.5, 18])
  assert.equal(ctxView.projects[0].name, '示例项目')
  assert.equal(ctxView.projects[0].turns, 3)
  assert.equal(ctxView.projects[0].injectedResidentChars, 12)
  assert.equal(ctxView.blocks[0].width, '100%')
  for (const key of ['count', 'totalChars', 'averageChars', 'maxChars']) {
    const sorted = contextMonitorView(wire, new Map(), '', key, -1)
    assert.equal(sorted.blocks.length, 4)
    assert.ok(sorted.blocks.every(block => /^\d+(?:\.\d+)?%$/.test(block.width)))
  }
  for (const [label, partial, check] of [
    ['missing-context', { tools: [], skills: [] }, view => assert.deepEqual([view.turns, view.budgetChars, view.averageInjectedChars, view.blocks, view.projects], [0, 4000, null, [], []])],
    ['missing-blocks-projects', { context: { turns: 1, averageInjectedChars: null } }, view => assert.deepEqual([view.turns, view.averageInjectedChars, view.blocks, view.projects], [1, null, [], []])],
    ['missing-project-fields', { context: { projects: [{ projectId: calls[0].project.id }], blocks: [{ name: 'otherTools', count: 1 }] } }, view => {
      assert.equal(view.projects[0].budgetChars, 4000)
      assert.deepEqual(view.projects[0].zones.episodes, { count: 0 })
      assert.equal(view.blocks[0].averageChars, null)
    }],
  ]) {
    check(contextMonitorView(JSON.parse(JSON.stringify(partial)), new Map()), label)
  }
})

test('注入计量固定种子生成跨轮操作，按项目隔离并在重开后保持', async t => {
  const { request, create, complete, reopen, root, calls } = fixture(t)
  const projectB = join(root, 'private-client-b')
  mkdirSync(projectB)
  const threads = [create(), create(projectB)]
  const projectIds = threads.map(id => request('snapshot').state.threads.find(row => row.id === id).projectId)
  const seedStart = 0x51A7E
  let seed = seedStart
  const random = limit => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit)
  const expected = projectIds.map(() => ({ turns: 0, injectedTurns: 0, total: 0, max: 0,
    blocks: [0, 0, 0, 0], blockCounts: [0, 0, 0, 0] }))
  const operations = ['single', 'empty', 'incremental', 'compact-restore', 'native']

  for (let i = 0; i < 20; i++) {
    const kind = operations[i % operations.length]
    const project = random(2)
    const values = kind === 'native' ? [] : kind === 'empty' ? [[0, 0, 0, 0]]
      : kind === 'incremental' || kind === 'compact-restore'
        ? [Array.from({ length: 4 }, () => random(9)), Array.from({ length: 4 }, () => random(9))]
        : [Array.from({ length: 4 }, () => random(9))]
    const text = kind === 'native' ? '/compact' : `generated-${seedStart}-${i}`
    await complete(threads[project], text, call => {
      if (kind === 'compact-restore') call.onEvent({ type: 'step', id: `compact-${i}`, kind: 'compaction', title: '压缩恢复', status: 'completed' })
      if (kind === 'native') call.onContext({ residentChars: 7, memoryToolChars: 5, workbenchChars: 3, otherChars: 2 })
      else for (const [residentChars, memoryToolChars, workbenchChars, otherChars] of values) {
        call.onContext({ residentChars, memoryToolChars, workbenchChars, otherChars })
      }
      if (kind === 'native') return
      const aggregate = expected[project]
      aggregate.turns++
      const perTurn = [0, 0, 0, 0]
      for (const sample of values) sample.forEach((value, index) => { perTurn[index] += value })
      const total = perTurn.reduce((sum, value) => sum + value, 0)
      if (total) aggregate.injectedTurns++
      aggregate.total += total
      aggregate.max = Math.max(aggregate.max, total)
      perTurn.forEach((value, index) => {
        aggregate.blocks[index] += value
        if (value) aggregate.blockCounts[index]++
      })
    })
    // A callback arriving after settlement must not be attached to a later turn.
    calls.at(-1).onContext({ residentChars: 99, memoryToolChars: 99, workbenchChars: 99, otherChars: 99 })
    if (i === 9) await reopen()
  }

  const context = request('callMonitor').data.context
  const expectedTurns = expected.reduce((sum, project) => sum + project.turns, 0)
  const expectedInjectedTurns = expected.reduce((sum, project) => sum + project.injectedTurns, 0)
  const expectedTotal = expected.reduce((sum, project) => sum + project.total, 0)
  assert.deepEqual([context.turns, context.injectedTurns, context.totalInjectedChars,
    context.averageInjectedChars, context.maxInjectedChars],
  [expectedTurns, expectedInjectedTurns, expectedTotal,
    expectedInjectedTurns ? expectedTotal / expectedInjectedTurns : 0,
    Math.max(...expected.map(project => project.max))],
  JSON.stringify({ seedStart, expected, actual: context }, null, 2))
  assert.deepEqual(context.blocks.map(block => [block.count, block.totalChars]),
    [0, 1, 2, 3].map(index => [expected.reduce((count, project) => count + project.blockCounts[index], 0),
      expected.reduce((sum, project) => sum + project.blocks[index], 0)]))
  for (let project = 0; project < expected.length; project++) {
    const row = context.projects.find(item => item.projectId === projectIds[project])
    assert.ok(row, `project ${project} remains in its own scope (seed ${seedStart})`)
    assert.equal(row.turns, expected[project].turns)
    assert.equal(row.injectedResidentChars, expected[project].blocks[0])
  }
})

test('子智能体持久化 roleId 经 store 投影为 agentRole，空角色不透传，并稳定联通工作台角色形象识别', async t => {
  const { resolveAgentPersona } = await import('../../ui/work/algorithms/agent-persona.ts')
  const { thread, create, project, complete, reopen } = fixture(t)
  const threadId = create(project, 'agy')
  await complete(threadId, '并行分派', call => {
    call.onEvent({
      type: 'agent', agentId: 'child-ui', name: '调整卡片视觉', status: 'running',
      instanceId: 'agy', model: 'gemini-2.5-pro', roleId: 'ui',
    })
    call.onEvent({
      type: 'agent', agentId: 'child-coding', name: '实现存储投影', status: 'running',
      instanceId: 'agy', model: 'gemini-2.5-pro', roleId: 'coding',
    })
    call.onEvent({
      type: 'agent', agentId: 'child-review', name: '核对边界条件', status: 'completed',
      instanceId: 'agy', model: 'gemini-2.5-pro', roleId: 'review',
    })
    call.onEvent({
      type: 'agent', agentId: 'child-plain', name: '无角色普通子任务', status: 'completed',
    })
  })
  await reopen()
  const projected = thread(threadId).messages.filter(m => m.role === 'agent')
  assert.equal(projected.length, 4)
  assert.deepEqual(projected.slice(0, 3).map(m => m.agentRole), ['ui', 'coding', 'review'])
  assert.equal(Object.hasOwn(projected[3], 'agentRole'), false)
  assert.deepEqual(projected.map(m => resolveAgentPersona(m).character), ['starfish', 'headphones', 'shark', 'starfish'])
  assert.equal(resolveAgentPersona(projected[3]).role, null)
})

test('startTurn 与 followUp 支持可选 expectedDraft：严格校验、原子比较、兼容旧路径与幂等重放', async t => {
  const { request, thread, create, calls, finish } = fixture(t)
  const threadId = create()

  // 旧请求未带 expectedDraft 时仍须严格匹配已保存正文，禁止放宽旧接口。
  request('startTurn', { threadId, inputId: randomUUID(), draft: '未保存直发' }, false)
  assert.equal(thread(threadId).draft, '')
  assert.equal(calls.length, 0)

  // expectedDraft 严格校验类型、长度、NUL、孤立代理及不允许的命令。
  const invalidValues = [null, 123, true, {}, [], 'x'.repeat(DESKTOP.work.maxDraftChars + 1), 'a\0b', '\ud800']
  for (const expectedDraft of invalidValues) {
    request('startTurn', { threadId, inputId: randomUUID(), draft: '合法正文', expectedDraft }, false)
  }
  request('startTurn', { threadId, inputId: randomUUID(), draft: '合法正文', expectedDraft: '', extra: 'no' }, false)
  assert.equal(calls.length, 0)

  // expectedDraft 空串有效：单次请求接受新正文并清空原草稿。
  const firstInputId = randomUUID()
  const first = request('startTurn', { threadId, inputId: firstInputId, draft: '首条快发', expectedDraft: '' })
  assert.equal(thread(threadId).draft, '')
  assert.equal(thread(threadId).messages.at(-1).text, '首条快发')
  // 幂等重放同 inputId + 同 draft 成功，不重复启动；不同 draft 拒绝；新 inputId + 旧 expectedDraft 拒绝。
  assert.equal(request('startTurn', { threadId, inputId: firstInputId, draft: '首条快发', expectedDraft: '' }).turnId, first.turnId)
  request('startTurn', { threadId, inputId: firstInputId, draft: '改了正文', expectedDraft: '' }, false)
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, '首条快发')

  // 运行中 followUp 支持 expectedDraft（空串 + 非空原稿 + 旧路径拒绝 + 严格校验 + 幂等）。
  const turnId = first.turnId
  request('followUp', { threadId, turnId, inputId: randomUUID(), draft: '旧追问未存', mode: 'steer' }, false)
  for (const expectedDraft of invalidValues) {
    request('followUp', { threadId, turnId, inputId: randomUUID(), draft: '合法追问', mode: 'steer', expectedDraft }, false)
  }
  const steerCalls = []
  calls[0].onSteerReady((...args) => steerCalls.push(args))
  const followId1 = randomUUID()
  request('followUp', { threadId, turnId, inputId: followId1, draft: '快发插话', mode: 'steer', expectedDraft: '' })
  assert.equal(thread(threadId).draft, '')
  assert.equal(steerCalls.length, 1)
  assert.deepEqual(steerCalls[0], [followId1, '快发插话'])
  // 幂等重放（steering 仍在 followUp 表）。
  request('followUp', { threadId, turnId, inputId: followId1, draft: '快发插话', mode: 'steer', expectedDraft: '' })
  request('followUp', { threadId, turnId, inputId: followId1, draft: '不同插话', mode: 'steer', expectedDraft: '' }, false)
  calls[0].onEvent({ type: 'steered', id: followId1 })
  // 幂等重放（已写入 message 表）。
  request('followUp', { threadId, turnId, inputId: followId1, draft: '快发插话', mode: 'steer', expectedDraft: '' })
  assert.equal(thread(threadId).messages.filter(m => m.id === followId1).length, 1)

  // 非空原稿：过期 expectedDraft 拒绝且带 STALE_DRAFT、原稿与 followUp 不变；匹配后受理并清草稿；无效引用原子回滚。
  request('saveDraft', { threadId, draft: '已保存原稿' })
  const staleFollow = request('followUp', { threadId, turnId, inputId: randomUUID(), draft: '新排队', mode: 'queue', expectedDraft: '过期原稿' }, false)
  assert.equal(staleFollow.code, 'STALE_DRAFT')
  assert.equal(thread(threadId).draft, '已保存原稿')
  assert.equal(thread(threadId).followUps.length, 0)
  const badReply = encodeDraft('带坏引用', [], { messageId: randomUUID(), text: '不存在', agents: [] })
  const badFollow = request('followUp', { threadId, turnId, inputId: randomUUID(), draft: badReply, mode: 'queue', expectedDraft: '已保存原稿' }, false)
  assert.equal('code' in badFollow, false)
  assert.equal(thread(threadId).draft, '已保存原稿')
  const followId2 = randomUUID()
  request('followUp', { threadId, turnId, inputId: followId2, draft: '新排队', mode: 'queue', expectedDraft: '已保存原稿' })
  assert.equal(thread(threadId).draft, '')
  assert.deepEqual(thread(threadId).followUps.map(item => [item.id, item.text, item.state]), [[followId2, '新排队', 'queued']])
  request('manageFollowUp', { threadId, turnId, inputId: followId2, action: 'remove' })

  await finish(calls[0])
  // retryTurn 不接受 expectedDraft；失败/完成后非空原稿 startTurn 拒绝过期值并返回 STALE_DRAFT，旧请求与模型不符不返回 code。
  request('retryTurn', { threadId, turnId, expectedDraft: '' }, false)
  request('saveDraft', { threadId, draft: '第二轮原稿' })
  const staleStart = request('startTurn', { threadId, inputId: randomUUID(), draft: '第二轮新稿', expectedDraft: '' }, false)
  assert.equal(staleStart.code, 'STALE_DRAFT')
  const oldStart = request('startTurn', { threadId, inputId: randomUUID(), draft: '第二轮新稿' }, false)
  assert.equal('code' in oldStart, false)
  const modelMismatch = request('startTurn', { threadId, inputId: randomUUID(), draft: '第二轮新稿', expectedDraft: '第二轮原稿', expectedModel: 'other' }, false)
  assert.equal('code' in modelMismatch, false)
  assert.equal(thread(threadId).draft, '第二轮原稿')
  request('startTurn', { threadId, inputId: randomUUID(), draft: '第二轮新稿', expectedDraft: '第二轮原稿' })
  assert.equal(thread(threadId).draft, '')
  await setImmediate()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].text, '第二轮新稿')
  await finish(calls[1])
})

test('agentAvatar 在 background 快照、消息历史、agentThread 明细及重启后一致透传，旧记录/非法值省略且不随角色修改变化，agentRolesFromTurn 不泄露 avatarId', async t => {
  const { request, handle, thread, create, project, draft, runner, calls, close, open } = fixture(t)
  runner.background = () => true
  const threadId = create(project, 'agy')
  request('agentRoles', { input: { action: 'save', role: {
    id: 'ui', title: 'UI 与前端', providerId: '', model: '', effort: '', whenToUse: '界面', avatarId: 'whale',
  } } })
  request('startTurn', draft(threadId, '头像透传测试'))
  await setImmediate()

  // agentRolesFromTurn strips avatarId from CLI-visible role output while preserving it on omitted save.
  const turnRead = calls[0].agentContext.agentRoles({ action: 'read' })
  assert.ok(turnRead.roles.every(r => !Object.hasOwn(r, 'avatarId')))
  const turnSave = calls[0].agentContext.agentRoles({ action: 'save', role: {
    id: 'ui', title: 'UI 新标题', providerId: '', model: '', effort: '', whenToUse: '界面',
  } })
  assert.ok(turnSave.roles.every(r => !Object.hasOwn(r, 'avatarId')))
  assert.equal(request('agentRoles', { input: { action: 'read' } }).data.roles.find(r => r.id === 'ui').avatarId, 'whale')

  calls[0].onEvent({
    type: 'agent', agentId: 'agt_' + 'a'.repeat(32), invocationId: 'inv-1',
    instanceId: 'codex', model: 'gpt-5.4', roleId: 'ui', agentAvatar: 'whale',
    name: '鲸鱼子任务', status: 'running', helper: true, awaited: true,
    message: { id: 'p1', role: 'user', text: 'do work' },
  }, true)
  calls[0].onEvent({
    type: 'agent', agentId: 'agt_' + 'b'.repeat(32), invocationId: 'inv-2',
    instanceId: 'codex', model: 'gpt-5.4', agentAvatar: 'invalid-avatar',
    name: '非法头像任务', status: 'running', helper: true, awaited: true,
    message: { id: 'p2', role: 'user', text: 'bad avatar' },
  }, true)
  calls[0].onEvent({
    type: 'agent', agentId: 'legacy-child', name: '历史无头像', status: 'completed',
    message: { id: 'p3', role: 'user', text: 'legacy' },
  })
  // Finish parent turn so running helper subagents move into the retained background snapshot.
  calls[0].finish()
  await setImmediate()
  const bg = thread(threadId).background
  assert.equal(bg.find(item => item.label === '鲸鱼子任务').agentAvatar, 'whale')
  assert.equal(Object.hasOwn(bg.find(item => item.label === '非法头像任务'), 'agentAvatar'), false)

  // Later events without or with a different agentAvatar must never overwrite the first persisted value.
  calls[0].onEvent({
    type: 'agent', agentId: 'agt_' + 'a'.repeat(32), invocationId: 'inv-1',
    instanceId: 'codex', model: 'gpt-5.4', roleId: 'ui', agentAvatar: 'shark',
    name: '鲸鱼子任务', status: 'completed', helper: true, awaited: true,
    message: { id: 'r1', role: 'assistant', text: 'done' },
  }, true)
  calls[0].onEvent({
    type: 'agent', agentId: 'agt_' + 'b'.repeat(32), invocationId: 'inv-2',
    instanceId: 'codex', model: 'gpt-5.4',
    name: '非法头像任务', status: 'completed', helper: true, awaited: true,
    message: { id: 'r2', role: 'assistant', text: 'done' },
  }, true)
  await setImmediate()

  // Changing role avatarId after dispatch does not mutate old records or details.
  request('agentRoles', { input: { action: 'save', role: {
    id: 'ui', title: 'UI 新标题', providerId: '', model: '', effort: '', whenToUse: '界面', avatarId: 'shark',
  } } })
  await close()
  open()

  const snapAgents = thread(threadId).messages.filter(m => m.role === 'agent')
  const whaleMsg = snapAgents.find(m => m.title === '鲸鱼子任务')
  const badMsg = snapAgents.find(m => m.title === '非法头像任务')
  const legacyMsg = snapAgents.find(m => m.title === '历史无头像')
  assert.equal(whaleMsg.agentAvatar, 'whale')
  assert.equal(Object.hasOwn(badMsg, 'agentAvatar'), false)
  assert.equal(Object.hasOwn(legacyMsg, 'agentAvatar'), false)

  const hist = handle({ type: 'history', threadId, before: 'latest' })
  assert.equal(hist.ok, true)
  assert.equal(hist.messages.find(m => m.id === whaleMsg.id).agentAvatar, 'whale')
  assert.equal(Object.hasOwn(hist.messages.find(m => m.id === badMsg.id), 'agentAvatar'), false)
  assert.equal(Object.hasOwn(hist.messages.find(m => m.id === legacyMsg.id), 'agentAvatar'), false)

  const whaleDetail = await handle({ type: 'agentThread', threadId, messageId: whaleMsg.id })
  assert.equal(whaleDetail.ok, true)
  assert.equal(whaleDetail.agents[0].agentAvatar, 'whale')
  const badDetail = await handle({ type: 'agentThread', threadId, messageId: badMsg.id })
  assert.equal(Object.hasOwn(badDetail.agents[0], 'agentAvatar'), false)
  const legacyDetail = await handle({ type: 'agentThread', threadId, messageId: legacyMsg.id })
  assert.equal(Object.hasOwn(legacyDetail.agents[0], 'agentAvatar'), false)
})

test('/poteto 短命令保留、交接历史保留与四个目标验证', async t => {
  const citation = { version: 1, messageId: 'm1', threadId: 't1', text: '旧方案', prefix: '', suffix: '', start: 0, end: 3, comment: '改快点' }
  const raw = '/poteto 优化检索\n  保留 API\n    - 不改权限'
  const withCitation = encodeDraft('/poteto 请优化 \uFFFC', [{ path: '/tmp/a.txt', kind: 'file' }], undefined, [{ offset: 12, citation }])
  assert.equal(isNativeCommand('/poteto'), false)
  assert.equal(isNativeCommand(raw), false)
  assert.equal(isCompactCommand(raw), false)
  assert.equal(requiresNewTurn(raw), false)
  assert.equal(defersHistory(raw), false)
  assert.equal(supportsTextOnly(decodeDraft(raw)), true)
  assert.equal(supportsTextOnly(decodeDraft('/poteto')), true)
  assert.equal(draftSummary(raw), '/poteto 优化检索\n  保留 API\n    - 不改权限')
  assert.equal(copyableDraftText(raw), raw)
  assert.equal(titleOf(raw), '/poteto 优化检索')
  assert.equal(rebindDraft(raw, 't2', { hasReply: () => true, hasCitation: () => true }, 4096), raw)

  // 引用偏移安全：展开后仍保留 [assistant-quote-1] 与 <assistant_citations>，且引用在命令词之前或紧贴命令词不误触发。
  const citedPrompt = promptText(withCitation)
  assert.equal(citedPrompt.startsWith(potetoPrompt('请优化 [assistant-quote-1]\n\n<assistant_citations>')), true)
  assert.match(citedPrompt, /"comment": "改快点"/)
  assert.match(citedPrompt, /\/tmp\/a\.txt/)
  const badCite1 = encodeDraft('/poteto\uFFFC', [], undefined, [{ offset: 7, citation }])
  const badCite2 = encodeDraft('\uFFFC /poteto', [], undefined, [{ offset: 0, citation }])
  for (const draft of [badCite1, badCite2]) assert.doesNotMatch(promptText(draft), /性能提升 100 倍/)

  // 嵌套 /poteto 仅展开最外层一次（不动点）。
  const nested = promptText('/poteto /poteto foo')
  assert.equal(nested, potetoPrompt('/poteto foo'))
  assert.equal(promptText(nested), nested)
  const prompt = promptText(raw)
  for (const goal of [/性能提升 100 倍/, /保留全部功能.*代码量减少 50%/, /历史 Bug.*属性测试/, /隐式不变量.*形式化证明或反例/]) {
    assert.match(prompt, goal)
  }
  assert.ok(prompt.endsWith('优化检索\n  保留 API\n    - 不改权限'))

  // 交接预算按当前展开后的提示预留；交接历史保留用户原始短命令与要求。
  const expandedLen = Buffer.byteLength(JSON.stringify(promptText(raw)))
  const plainLen = Buffer.byteLength(JSON.stringify(raw))
  assert.equal(handoffBudget(raw, null, { used: 0, size: 20000 }), handoffBudget('x', null, { used: 0, size: 20000 }) + Buffer.byteLength(JSON.stringify('x')) - expandedLen)
  assert.ok(expandedLen > plainLen)
  const history = handoffText([{ provider: 'codex', role: 'user', text: raw, bytes: Buffer.byteLength(raw) }], 4096)
  assert.equal(JSON.parse(history.split('\n')[1]).text, raw)
})

test('/bloodlust 命令识别、短命令保留、交接历史不展开与提示边界验证', async t => {
  const citation = { version: 1, messageId: 'm1', threadId: 't1', text: '已审方案', prefix: '', suffix: '', start: 0, end: 4, comment: '按此执行' }
  const raw = '/bloodlust 仅改检索\n  保留 API\n    - 不改权限'
  const withCitation = encodeDraft('/bloodlust 请执行 \uFFFC', [{ path: '/tmp/a.txt', kind: 'file' }], undefined, [{ offset: 15, citation }])
  const withPathOnly = encodeDraft('普通文本', [{ path: '/tmp/bloodlust', kind: 'file' }])

  for (const ok of ['/bloodlust', '  /bloodlust  \n', '/bloodlust   \n   ', raw, '/bloodlust\r\n约束', '/bloodlust\u2028约束', decodeDraft(withCitation).text]) {
    assert.equal(isBloodlustCommand(ok), true, JSON.stringify(ok))
  }
  for (const bad of ['/bloodlustx', '/bloodlust/path', '/bloodlust-1', '正文 /bloodlust', '第一行\n/bloodlust', '/BLOODLUST', '/bloodlust\uFFFC', '\uFFFC /bloodlust', '', '   ', null, undefined, 123, decodeDraft(withPathOnly).text]) {
    assert.equal(isBloodlustCommand(bad), false, String(bad))
  }

  assert.equal(isNativeCommand('/bloodlust'), false)
  assert.equal(isNativeCommand(raw), false)
  assert.equal(isCompactCommand(raw), false)
  assert.equal(requiresNewTurn(raw), false)
  assert.equal(defersHistory(raw), false)
  assert.equal(supportsTextOnly(decodeDraft(raw)), true)
  assert.equal(supportsTextOnly(decodeDraft('/bloodlust')), true)
  assert.equal(draftSummary(raw), raw)
  assert.equal(copyableDraftText(raw), raw)
  assert.equal(titleOf(raw), '/bloodlust 仅改检索')
  assert.equal(rebindDraft(raw, 't2', { hasReply: () => true, hasCitation: () => true }, 4096), raw)

  // 引用偏移安全：展开后仍保留 [assistant-quote-1] 与 <assistant_citations>，且引用紧贴命令词或在命令词之前不误触发。
  const citedPrompt = promptText(withCitation)
  assert.equal(citedPrompt.startsWith(bloodlustPrompt('请执行 [assistant-quote-1]\n\n<assistant_citations>')), true)
  assert.match(citedPrompt, /"comment": "按此执行"/)
  assert.match(citedPrompt, /\/tmp\/a\.txt/)
  const badCite1 = encodeDraft('/bloodlust\uFFFC', [], undefined, [{ offset: 10, citation }])
  const badCite2 = encodeDraft('\uFFFC /bloodlust', [], undefined, [{ offset: 0, citation }])
  for (const draft of [badCite1, badCite2]) assert.doesNotMatch(promptText(draft), /审核通过当前会话中的明确方案/)

  // 嵌套与交叉命令仅展开最外层一次（不动点）。
  const nested = promptText('/bloodlust /bloodlust foo')
  assert.equal(nested, bloodlustPrompt('/bloodlust foo'))
  assert.equal(promptText(nested), nested)
  assert.equal(promptText('/bloodlust /poteto foo'), bloodlustPrompt('/poteto foo'))
  assert.equal(promptText('/poteto /bloodlust foo'), potetoPrompt('/bloodlust foo'))

  const bare = promptText('/bloodlust   \n   ')
  assert.equal(bare, bloodlustPrompt(''))
  assert.doesNotMatch(bare, /补充要求/)
  const prompt = promptText(raw)
  for (const clause of [
    /审核通过.*明确方案/, /立即按该方案执行/, /遵循下方补充要求/,
    /主智能体负责指挥.*协调.*验收.*排除阻碍/,
    /可用且获准的智能体并行.*独立任务.*依赖顺序.*避免重复.*写入冲突/,
    /没有可用智能体时自主推进/, /授权范围内自主决策.*不[要]?反复.*确认/,
    /实现、测试和验证完成.*如实报告证据和阻塞/,
    /权限边界.*安全边界.*质量标准/, /不视作无限制授权/, /没有明确方案.*先澄清/,
  ]) {
    assert.match(prompt, clause)
  }
  assert.ok(prompt.endsWith('仅改检索\n  保留 API\n    - 不改权限'))
  assert.equal(promptText(raw, undefined, { expandCommands: false }), raw)

  // 交接预算按当前展开后的提示预留；交接历史保留用户原始短命令与约束。
  const expandedLen = Buffer.byteLength(JSON.stringify(promptText(raw)))
  const plainLen = Buffer.byteLength(JSON.stringify(raw))
  assert.equal(handoffBudget(raw, null, { used: 0, size: 20000 }), handoffBudget('x', null, { used: 0, size: 20000 }) + Buffer.byteLength(JSON.stringify('x')) - expandedLen)
  assert.ok(expandedLen > plainLen)
  const history = handoffText([{ provider: 'codex', role: 'user', text: raw, bytes: Buffer.byteLength(raw) }], 4096)
  assert.equal(JSON.parse(history.split('\n')[1]).text, raw)
})

test('工作台 API 模型仅展开当前消息开头的 /poteto 和 /bloodlust 命令', async t => {
  const raw = '/poteto 优化检索\n  保留 API\n    - 不改权限'
  const sentBodies = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    sentBodies.push(JSON.parse(init.body))
    const sse = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  t.after(() => { globalThis.fetch = prevFetch })
  const provider = { id: 'mock', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', model: 'm1', contextWindow: 8192 }
  for (const [text, expected] of [
    ['/poteto', potetoPrompt('')],
    [raw, potetoPrompt('优化检索\n  保留 API\n    - 不改权限')],
    ['/bloodlust', bloodlustPrompt('')],
    ['/bloodlust 仅改检索\n  保留 API', bloodlustPrompt('仅改检索\n  保留 API')],
    ['/bloodlustx', '/bloodlustx'],
    ['/bloodlust/path', '/bloodlust/path'],
    ['正文提及 /bloodlust', '正文提及 /bloodlust'],
    ['/BLOODLUST', '/BLOODLUST'],
    ['/potetox', '/potetox'],
    ['/poteto/path', '/poteto/path'],
    ['正文提及 /poteto', '正文提及 /poteto'],
  ]) {
    const res = await runWorkApi({
      resolve: () => provider, instanceId: 'mock', model: 'm1', generation: 1,
      signal: new AbortController().signal, text, onEvent() {}, onUsage() {}, translate: k => k,
    })
    assert.equal(res.status, 'completed')
    assert.equal(sentBodies.at(-1).messages.at(-1).content, expected, text)
  }
})

test('工作台首条 user 消息投影 message.inputId：区分并发同文、steer 保留 m.id、queue 转 start 生效、排除定时与外部来源', async t => {
  const { request, create, thread, calls, draft, finish, dbFile, reopen } = fixture(t)
  const a = create(), b = create()
  const sameText = '完全相同正文'
  const idA = 'wb-turn-a-' + randomUUID(), idB = 'wb-turn-b-' + randomUUID()
  const turnA = request('startTurn', { ...draft(a, sameText), inputId: idA }).turnId
  request('startTurn', { ...draft(b, sameText), inputId: idB })
  await setImmediate()
  const callA = calls[0], callB = calls[1]
  // steer 仍依据 m.id（无 steeredAt 为 NULL 的条件），不输出 message.inputId；queue 转 start 后输出 inputId。
  const steerId = 'wb-steer-' + randomUUID(), queueId = 'wb-queue-' + randomUUID()
  callA.onSteerReady(id => callA.onEvent({ type: 'steered', id }))
  request('followUp', { ...draft(a, sameText), turnId: turnA, inputId: steerId, mode: 'steer' })
  request('followUp', { ...draft(a, sameText), turnId: turnA, inputId: queueId, mode: 'queue' })
  callA.onEvent({ type: 'delta', text: sameText })
  callA.onEvent({ type: 'step', id: 's1', kind: 'command', title: 'run', status: 'running' })
  callA.onEvent({ type: 'step', id: 's1', kind: 'command', title: 'run', status: 'completed', durationMs: 10 })

  const snapA = thread(a), snapB = thread(b)
  const histA = request('history', { threadId: a, before: 'latest' })
  const firstA = snapA.messages[0], firstB = snapB.messages[0]
  assert.equal(firstA.inputId, idA)
  assert.notEqual(firstA.id, idA)
  assert.equal(firstB.inputId, idB)
  assert.equal(histA.messages[0].inputId, idA)
  const steeredMsg = snapA.messages.find(m => m.id === steerId)
  assert.ok(steeredMsg && steeredMsg.steeredAt && !Object.hasOwn(steeredMsg, 'inputId'))
  for (const m of snapA.messages.filter(m => m.role !== 'user')) assert.equal(Object.hasOwn(m, 'inputId'), false)

  await finish(callA)
  await setImmediate()
  const queuedTurnMsg = thread(a).messages.find(m => m.role === 'user' && m.inputId === queueId)
  assert.ok(queuedTurnMsg && queuedTurnMsg.id !== queueId && !queuedTurnMsg.steeredAt)
  assert.equal(request('history', { threadId: a, before: 'latest' }).messages.find(m => m.id === queuedTurnMsg.id).inputId, queueId)
  await finish(calls[2])
  await finish(callB)

  // 排除定时前缀与 companion/unknown 来源，且无值不输出。
  await reopen(db => {
    const insT = db.prepare('INSERT INTO turn(id,threadId,inputId,provider,status,error,updatedAt,startedAt,source) VALUES(?,?,?,?,?,?,?,?,?)')
    const insM = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
    const ts = new Date().toISOString()
    for (const [src, inp] of [
      ['workbench', DESKTOP.scheduledTasks.workInputPrefix + 'job-1'],
      ['workbench', 'cfh-' + 'a'.repeat(32)], // companion turn taken over by a manual steer
      ['companion', 'comp-1'],
      ['unknown', 'legacy-1'],
      ['workbench', ''],
    ]) {
      const tid = randomUUID()
      insT.run(tid, a, inp, 'codex', 'completed', '', ts, ts, src)
      insM.run(randomUUID(), a, tid, 'user', '', 'ext-' + src + '-' + inp, '')
    }
    // 同一轮若出现第二条未 steer 的 user 行，仅首条投影 inputId。
    const dupTid = randomUUID()
    insT.run(dupTid, a, 'dup-first-id', 'codex', 'completed', '', ts, ts, 'workbench')
    insM.run('dup-m1', a, dupTid, 'user', '', 'first', '')
    insM.run('dup-m2', a, dupTid, 'user', '', 'second', '')
    db.prepare('UPDATE thread SET turnId=? WHERE id=?').run(dupTid, a)
  })
  const rows = thread(a).messages
  for (const text of ['ext-workbench-scheduled:job-1', 'ext-workbench-cfh-' + 'a'.repeat(32), 'ext-companion-comp-1', 'ext-unknown-legacy-1', 'ext-workbench-']) {
    const row = rows.find(m => m.text === text)
    assert.ok(row && !Object.hasOwn(row, 'inputId'), text)
  }
  assert.equal(rows.find(m => m.id === 'dup-m1').inputId, 'dup-first-id')
  assert.equal(Object.hasOwn(rows.find(m => m.id === 'dup-m2'), 'inputId'), false)
  // snapshot 与 history 同口径，且 page 字节数与 JSON.stringify 精确一致（含 inputId）。
  const page = request('history', { threadId: a, before: 'latest' })
  assert.deepEqual(page.messages, rows)
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= DESKTOP.work.historyBytes)
  assert.ok(dbFile)
})

test('快照历史缓存生成式属性测试：预算耗尽、分叉、外部写、回滚、health 变化及返回隔离与无缓存参考实现一致', async t => {
  const { legacyAgent } = await import('../agent-threads.ts')
  const { isFixedAgentAvatarId } = await import('../algorithms/agent-avatars.ts')
  const { request, create, project, runner, dbFile, handle, calls, finish, reopen } = fixture(t)
  const limits = DESKTOP.work
  const sz = v => Buffer.byteLength(JSON.stringify(v))
  let showAgy = true
  runner.inspect = name => ({ available: name === 'codex' || (showAgy && name === 'agy'), model: '', reason: '' })
  // Seed initial threads (normal, forked, empty-with-turnId, large-first-row).
  const ids = [create(project, 'codex'), create(project, 'agy'), create(project, 'codex'), create(project, 'codex')]
  for (const id of ids.slice(0, 3)) {
    const { turnId } = request('startTurn', { ...{ threadId: id, draft: 'seed-' + id.slice(0, 4) }, inputId: 'init-' + id.slice(0, 8), expectedDraft: '' })
    await setImmediate()
    const c = calls.at(-1)
    c.onEvent({ type: 'step', id: 'st', kind: 'command', title: 'cmd', status: 'running' })
    c.onEvent({ type: 'step', id: 'st', kind: 'command', title: 'cmd', status: 'completed', durationMs: 5 })
    c.onEvent({ type: 'agent', agentId: 'ag-' + id.slice(0, 4), name: 'helper', status: 'completed', roleId: 'ui', agentAvatar: 'whale' })
    c.onEvent({ type: 'delta', text: 'reply-' + turnId.slice(0, 6) })
    await finish(c)
  }
  const srcMsg = request('snapshot').state.threads.find(x => x.id === ids[0]).messages.find(m => m.role === 'assistant')
  const forkId = request('forkThread', { threadId: ids[0], messageId: srcMsg.id }).threadId
  ids.push(forkId)
  // Empty turn (turnId non-null, 0 messages) tests hasVisible=false when bytes<3.
  const emptyId = create(project, 'codex')
  ids.push(emptyId)
  await reopen(db => {
    const ts = new Date().toISOString()
    const et = randomUUID()
    db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,error,updatedAt,startedAt,source) VALUES(?,?,?,'codex','completed','',?,?,'workbench')")
      .run(et, emptyId, 'empty-t', ts, ts)
    db.prepare('UPDATE thread SET turnId=?,updatedAt=? WHERE id=?').run(et, ts, emptyId)
    // Add large assistant rows so later threads hit cachedLimit and bytes<3 exhaustion.
    const insM = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
    const baseTurn = db.prepare('SELECT id FROM turn WHERE threadId=? LIMIT 1').get(ids[2]).id
    const big = 'B'.repeat(400_000)
    for (let i = 0; i < 6; i++) insM.run(randomUUID(), ids[2], baseTurn, 'assistant', '', big, 'start')
  })
  runner.inspect = name => ({ available: name === 'codex' || (showAgy && name === 'agy'), model: '', reason: '' })

  function referenceSnapshot(state) {
    const db = new DatabaseSync(dbFile, { readOnly: true })
    try {
      db.exec(`CREATE TEMP VIEW vm AS SELECT m.threadId viewId,m.* FROM message m UNION ALL SELECT h.threadId,m.* FROM forkHistory h JOIN message m ON m.turnId=h.turnId;
        CREATE TEMP VIEW vt AS SELECT t.threadId viewId,t.rowid ordinal,t.* FROM turn t UNION ALL SELECT h.threadId,t.rowid,t.* FROM forkHistory h JOIN turn t ON t.id=h.turnId;`)
      const recent = db.prepare(`SELECT m.id,m.turnId,m.role,m.title,m.status,m.steeredAt,m.phase,t.provider,
        CASE WHEN m.role='user' AND m.steeredAt IS NULL AND t.source='workbench'
          AND NOT EXISTS(SELECT 1 FROM message u WHERE u.turnId=m.turnId AND u.role='user' AND u.steeredAt IS NULL AND u.seq<m.seq)
          THEN t.inputId END AS inputId,
        coalesce(src.instanceId,src.provider) fromProvider,src.selectedModel fromModel,
        coalesce(t.instanceId,t.provider) toProvider,t.selectedModel toModel,
        t.startedAt AS turnStart,CASE WHEN t.status='completed' THEN t.updatedAt END AS turnEnd,
        ${legacyAgent} AS agentHistory,a.revision agentRevision,a.instanceId agentInstanceId,a.model agentModel,a.roleId agentRole,a.avatar agentAvatar,
        CASE WHEN s.kind='agent' THEN '' WHEN m.role='step' AND s.kind!='compaction' AND m.status!='running'
          AND (s.detailZstd IS NOT NULL OR length(m.text)>${limits.inlineStepChars})
          THEN NULL ELSE m.text END AS text,s.kind,s.summary,s.startedAt,s.exitCode,s.durationMs,s.viewedImagePath,s.appId
        FROM message m JOIN turn t ON t.id=m.turnId LEFT JOIN stepInfo s ON s.messageId=m.id
        LEFT JOIN turn src ON src.id=t.forkHandoffFrom AND m.role='user' AND m.steeredAt IS NULL
        LEFT JOIN agentThread a ON a.messageId=m.id
        WHERE m.seq IN (SELECT seq FROM vm WHERE viewId=? ORDER BY seq DESC LIMIT ?) ORDER BY m.seq DESC`)
      const provQ = db.prepare('SELECT coalesce(instanceId,provider) p FROM vt WHERE viewId=? GROUP BY coalesce(instanceId,provider) ORDER BY min(ordinal)')
      const lastQ = db.prepare("SELECT coalesce(instanceId,provider) p FROM vt WHERE viewId=? AND status IN ('completed','background') ORDER BY ordinal DESC LIMIT 1")
      const bare = { ...state, threads: state.threads.map(({ messages, historyTruncated, completedTurns, ...rest }) => rest) }
      let bytes = Math.min(limits.maxTimelineBytes, limits.maxResponseBytes - sz(bare) - limits.maxRequestBytes)
      return state.threads.map(th => {
        const messages = [], completedTurns = {}
        let historyTruncated = false, rem = bytes
        for (const { turnStart, turnEnd, fromProvider, fromModel, toProvider, toModel, ...item } of recent.iterate(th.id, limits.historyRows + 1)) {
          if (fromProvider) item.forkHandoff = { from: { provider: fromProvider, model: fromModel }, to: { provider: toProvider, model: toModel } }
          if (!item.inputId || item.inputId.startsWith(limits.scheduledTasks?.workInputPrefix ?? DESKTOP.scheduledTasks.workInputPrefix)) delete item.inputId
          if (item.agentHistory) { item.agentHistory = true; item.role = 'agent' } else delete item.agentHistory
          if (!item.agentInstanceId) { delete item.agentInstanceId; delete item.agentModel }
          if (!item.agentRole) delete item.agentRole
          if (!isFixedAgentAvatarId(item.agentAvatar)) delete item.agentAvatar
          for (const k of ['kind', 'summary', 'startedAt', 'exitCode', 'durationMs', 'viewedImagePath', 'appId', 'agentRevision', 'steeredAt', 'phase']) if (item[k] === null) delete item[k]
          const timing = turnEnd && !Object.hasOwn(completedTurns, item.turnId) ? { startedAt: turnStart, completedAt: turnEnd } : null
          const len = sz(item) + 1 + (timing ? sz({ [item.turnId]: timing }) : 0)
          if (len > rem || messages.length >= limits.historyRows) { historyTruncated = true; break }
          if (timing) completedTurns[item.turnId] = timing
          messages.push(item)
          rem -= len
        }
        const page = { messages: messages.reverse(), historyTruncated, completedTurns }
        bytes -= sz(page)
        const usedProviders = th.turnId ? provQ.all(th.id).map(r => r.p).filter(id => Object.hasOwn(state.providers, id)) : []
        const lastProvider = th.turnId ? (lastQ.get(th.id)?.p ?? null) : null
        return { id: th.id, page, usedProviders, lastProvider }
      })
    } finally { db.close() }
  }

  // Deterministic LCG PRNG across mutations, external DB writes, rollbacks, forks and budget boundaries.
  let seed = 0xC0FFEE
  const rand = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n)
  const extDb = new DatabaseSync(dbFile)
  t.after(() => extDb.close())
  for (let step = 0; step < 30; step++) {
    const op = rand(8)
    const tid = ids[rand(ids.length)]
    if (op === 0 && tid !== ids[3]) request('setSettled', { threadId: tid, settled: rand(2) === 0 })
    else if (op === 1) request('saveDraft', { threadId: tid, draft: 'd-' + step })
    else if (op === 2 && tid !== emptyId) {
      // External connection write changes PRAGMA data_version (covers avatar/role/step/text/turn handoff model).
      const m = extDb.prepare('SELECT id,turnId,role FROM message WHERE threadId=? ORDER BY seq DESC LIMIT 1').get(tid)
      if (m) extDb.prepare('UPDATE message SET text=? WHERE id=?').run('ext-' + step + '-' + (rand(3) === 0 ? '中'.repeat(1000) : 's'), m.id)
      const ag = extDb.prepare('SELECT messageId FROM agentThread LIMIT 1').get()
      if (ag && rand(2) === 0) extDb.prepare('UPDATE agentThread SET avatar=?,roleId=?,revision=revision+1 WHERE messageId=?').run(rand(2) ? 'shark' : 'bad', rand(2) ? 'review' : '', ag.messageId)
      if (m && rand(3) === 0) extDb.prepare("UPDATE turn SET selectedModel=?,forkHandoffFrom=? WHERE id=?").run('m-' + step, null, m.turnId)
    } else if (op === 3) {
      // Rolled-back request must not pollute cache.
      handle({ type: 'startTurn', threadId: tid, inputId: 'bad-' + step, draft: 'x', expectedDraft: 'never-matches' })
    } else if (op === 4) {
      // Toggle health visibility without changing turnId.
      showAgy = !showAgy
    } else if (op === 5 && tid === ids[1]) {
      // External turn failure exercises lastProvider subquery on non-completed turn.
      const last = extDb.prepare('SELECT id FROM turn WHERE threadId=? ORDER BY rowid DESC LIMIT 1').get(tid)
      if (last) extDb.prepare("UPDATE turn SET status=? WHERE id=?").run(rand(2) ? 'failed' : 'completed', last.id)
    } else if (op === 6 && ids.includes(forkId)) {
      // Delete owned message/step with ON CONFLICT style update on external connection.
      const st = extDb.prepare("SELECT id FROM message WHERE role='step' LIMIT 1").get()
      if (st) extDb.prepare("INSERT INTO stepInfo(messageId,kind,summary,startedAt) VALUES(?, 'command', ?, 1) ON CONFLICT(messageId) DO UPDATE SET summary=excluded.summary").run(st.id, 'sum-' + step)
    } else if (op === 7) {
      // Push a large msg + small msg across threads to hit cachedLimit / bytes<3 boundary.
      const target = extDb.prepare('SELECT id,turnId FROM message WHERE threadId=? ORDER BY seq DESC LIMIT 1').get(ids[2])
      if (target) extDb.prepare('UPDATE message SET text=? WHERE id=?').run(rand(2) ? 'L'.repeat(40000) : 'tiny', target.id)
    }
    const snap = request('snapshot').state
    const ref = referenceSnapshot(snap)
    assert.deepEqual(snap.threads.map(th => ({
      id: th.id,
      page: { messages: th.messages, historyTruncated: th.historyTruncated, completedTurns: th.completedTurns },
      usedProviders: th.usedProviders,
      lastProvider: th.lastProvider,
    })), ref, 'step ' + step + ' op ' + op)
    // Verify mutation isolation: mutating returned objects cannot poison cache.
    const firstMsg = snap.threads.find(th => th.messages.length)?.messages[0]
    if (firstMsg) { firstMsg.text = 'MUTATED'; if (firstMsg.forkHandoff) firstMsg.forkHandoff.from.model = 'MUTATED' }
    const again = request('snapshot').state
    assert.deepEqual(again.threads.find(th => th.messages.length)?.messages[0]?.text === 'MUTATED', false)
  }
  // Parent deletion preserves fork history via retain_fork_history and invalidates cleanly.
  request('deleteThread', { threadId: ids[0] })
  const postDelete = request('snapshot').state
  assert.deepEqual(postDelete.threads.map(th => ({
    id: th.id,
    page: { messages: th.messages, historyTruncated: th.historyTruncated, completedTurns: th.completedTurns },
    usedProviders: th.usedProviders,
    lastProvider: th.lastProvider,
  })), referenceSnapshot(postDelete))
  // Verify paginated history (before !== 'latest') agrees with latest slice tail-to-head.
  const latestFork = postDelete.threads.find(th => th.id === forkId)
  if (latestFork.messages.length > 1) {
    const older = request('history', { threadId: forkId, before: latestFork.messages[1].id })
    assert.deepEqual(older.messages, latestFork.messages.slice(0, 1))
  }
})
