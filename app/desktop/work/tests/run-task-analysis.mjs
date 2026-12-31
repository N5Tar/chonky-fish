import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { encodeDraft } from '../algorithms/composer.ts'
import { createAnalysisScheduler } from '../analysis/scheduler.ts'
import { createTaskAnalysis } from '../analysis/task-analysis.ts'
import { openDatabase } from '../database.ts'

const settle = () => new Promise(resolve => setImmediate(resolve))

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'chonkyfish-task-analysis-'))
  const database = openDatabase(directory)
  const { db, transaction } = database
  for (const [index, id] of ['project-a', 'project-b'].entries()) {
    db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(id, id, join(directory, id), 'device-' + index, 'inode-' + index)
  }
  const threads = new Map()
  function thread(id, projectId = 'project-a') {
    if (!threads.has(id)) {
      db.prepare('INSERT INTO thread(id,projectId,provider,updatedAt) VALUES(?,?,?,?)').run(id, projectId, 'codex', new Date().toISOString())
      threads.set(id, projectId)
    }
  }
  function input(threadId, text, { projectId = threads.get(threadId) ?? 'project-a', turnId, inputId, status = 'completed' } = {}) {
    thread(threadId, projectId)
    turnId ??= 'turn-' + Math.random().toString(36).slice(2)
    inputId ??= 'input-' + turnId
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO turn(id,threadId,inputId,status,error,updatedAt,startedAt,source)
      VALUES(?,?,?,?,?,?,?, 'workbench')`).run(turnId, threadId, inputId, status, '', now, now)
    db.prepare(`INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,'user','','','')`)
      .run('message-' + turnId, threadId, turnId)
    db.prepare('UPDATE message SET text=? WHERE turnId=?').run(text, turnId)
    return { threadId, projectId, turnId, inputId }
  }
  const made = []
  const f = {
    db, transaction, directory, input,
    manager(overrides = {}) {
      let phase = 'ready', installed = true, allowed = true, enabled = true, calls = 0, acquires = 0, releases = 0
      const states = []
      const manager = {
        status() { return { installed, enabled, allowed, phase, running: phase === 'ready', switching: phase === 'switching' } },
        async decideReady(state, _question, choices, signal) {
          calls++
          states.push(state)
          await overrides.wait?.(calls)
          signal?.throwIfAborted()
          const value = overrides.next?.(choices, calls) ?? 'new'
          overrides.after?.(manager)
          return { index: choices.indexOf(value), probabilities: value === 'unknown' ? [0, 0, 0, 0, 0, 0, 0.4] : choices.map(item => item === value ? 0.95 : 0.01) }
        },
        get calls() { return calls },
        get acquires() { return acquires },
        get releases() { return releases },
        states,
        set phase(value) { phase = value },
        set allowed(value) { allowed = value },
        set enabled(value) { enabled = value },
        set installed(value) { installed = value },
      }
      if (overrides.acquire) manager.acquire = async () => {
        acquires++
        const lease = await overrides.acquire(manager, acquires)
        if (!lease) return undefined
        return { ...lease, release() { releases++; lease.release?.() } }
      }
      return manager
    },
    start(manager) {
      const scheduler = createAnalysisScheduler({ db })
      const service = createTaskAnalysis({ db, transaction, scheduler, quick: manager })
      made.push(service)
      if (manager) manager.onStateChange = () => service.stateChanged()
      return service
    },
    startInput(service, item, sessionId = null, retryOfTurnId) {
      service.observe({ kind: 'started', ...item, sessionId, ...(retryOfTurnId ? { retryOfTurnId } : {}) })
    },
    settleInput(service, item, status = 'completed', sessionId = null, waitStartedAt) {
      service.observe({ kind: 'settled', threadId: item.threadId, projectId: item.projectId, turnId: item.turnId, status, sessionId,
        ...(waitStartedAt ? { waitStartedAt } : {}) })
    },
    async fire() {
      t.mock.timers.tick(300000)
      for (let pass = 0; pass < 6; pass++) {
        await settle()
        for (const service of made) await service.idle()
        t.mock.timers.tick(0)
      }
    },
  }
  t.after(async () => {
    for (const service of made) await service.close()
    database.close()
    rmSync(directory, { recursive: true, force: true, maxRetries: 4 })
  })
  return f
}

test('闲置分析原始用户输入，实际结算 session 覆盖首轮 null，并脱敏附件', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager({ next: (_choices, call) => call === 1 ? 'new' : 'continue' })
  const tasks = f.start(quick)
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='taskAnalysisCandidate'").get().n, 0)
  const first = f.input('thread-a', encodeDraft('实现小功能 Authorization: Bearer abcdefghijklmnopqrstuvwxyz1234', [{ path: '/private/attachment-secret.txt', kind: 'file' }]))
  f.startInput(tasks, first)
  const waitStartedAt = '2026-12-30T12:00:00.000Z'
  f.settleInput(tasks, first, 'completed', 'session-a', waitStartedAt)
  const second = f.input('thread-a', '继续完善同一功能')
  f.startInput(tasks, second, null)
  f.settleInput(tasks, second, 'completed', 'session-a')
  const other = f.input('thread-b', '给另一会话创建独立任务', { projectId: 'project-b' })
  f.startInput(tasks, other, 'session-b')
  f.settleInput(tasks, other, 'completed', 'session-b')
  const switched = f.input('thread-a', '换过执行会话后的独立任务')
  f.startInput(tasks, switched, 'session-c')
  f.settleInput(tasks, switched, 'completed', 'session-c')
  await f.fire()
  assert.equal(quick.calls, 4)
  const rows = f.db.prepare('SELECT taskId,projectId,threadId,turns,relation,sessionId FROM taskAnalysis ORDER BY threadId').all()
  assert.equal(rows.length, 3)
  assert.equal(rows.filter(row => row.threadId === 'thread-a').length, 2)
  assert.equal(rows.find(row => row.threadId === 'thread-a' && row.turns === 2).sessionId, 'session-a')
  assert.equal(rows.find(row => row.threadId === 'thread-b').projectId, 'project-b')
  assert.equal(f.db.prepare('SELECT waitStartedAt FROM taskAnalysisInput WHERE turnId=?').get(first.turnId).waitStartedAt, waitStartedAt)
  assert.equal(f.db.prepare('SELECT waitStartedAt FROM taskAnalysisInput WHERE turnId=?').get(second.turnId).waitStartedAt, null)
  assert.doesNotMatch(JSON.stringify(rows) + quick.states.join('\n'), /attachment-secret|abcdefghijklmnopqrstuvwxyz1234/)
  const ledger = ['taskAnalysis', 'taskAnalysisInput'].map(table => JSON.stringify(f.db.prepare(`SELECT * FROM ${table}`).all())).join('\n')
  assert.doesNotMatch(ledger, /实现小功能|继续完善同一功能|另一会话创建独立任务/)
  f.db.prepare('DELETE FROM turn WHERE id=?').run(other.turnId)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysis WHERE taskId=?').get(other.turnId).n, 0)
  f.db.prepare("UPDATE thread SET projectId='project-b' WHERE id='thread-a'")
  const crossProject = f.input('thread-a', '项目已切换，不能串线', { projectId: 'project-b' })
  f.startInput(tasks, crossProject, 'session-a')
  f.settleInput(tasks, crossProject, 'completed', 'session-a')
  await f.fire()
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysis WHERE taskId=?').get(crossProject.turnId).n, 0)
})

test('低置信 unknown 可见且计入待确认，不作为后续合并锚点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager({ next: (_choices, call) => call === 1 ? 'unknown' : 'continue' })
  const tasks = f.start(quick)
  const first = f.input('unknown-thread', '无法确认的内容')
  f.startInput(tasks, first, 'session-a')
  f.settleInput(tasks, first, 'completed', 'session-a')
  await f.fire()
  assert.equal(tasks.data().pending, 1)
  assert.equal(tasks.data().tasks[0].relation, 'unknown')
  const next = f.input('unknown-thread', '明确的新工作')
  f.startInput(tasks, next, 'session-a')
  f.settleInput(tasks, next, 'completed', 'session-a')
  await f.fire()
  assert.equal(quick.calls, 2)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysis WHERE relation=\'new\'').get().n, 1)
})

test('五分钟空闲后按需唤醒；失败保留输入并在重开后恢复', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let failWake = true
  const f = fixture(t), quick = f.manager({
    acquire: async manager => {
      if (failWake) throw new Error('wake failed')
      manager.phase = 'ready'
      return { signal: new AbortController().signal, release() {} }
    },
  })
  quick.phase = 'sleeping'
  const tasks = f.start(quick)
  const item = f.input('sleep-thread', '休眠时提交的明确任务')
  f.startInput(tasks, item, 'session-sleep')
  f.settleInput(tasks, item, 'completed', 'session-sleep')
  await settle()
  assert.equal(quick.acquires, 0)
  t.mock.timers.tick(299999)
  await settle()
  assert.equal(quick.acquires, 0)
  t.mock.timers.tick(1)
  await settle()
  await tasks.idle()
  assert.equal(quick.acquires, 1)
  assert.equal(quick.calls, 0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput').get().n, 0)
  failWake = false
  await tasks.close()
  const reopened = f.start(quick)
  t.mock.timers.tick(0)
  await settle()
  await reopened.idle()
  assert.equal(quick.calls, 1)
  assert.equal(quick.acquires, 2)
  assert.equal(quick.releases, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput').get().n, 1)
})

test('重开分别恢复压缩到期水位和普通空闲延迟', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager()
  let tasks = f.start(quick)
  const due = f.input('waterline-thread', '压缩前已结算')
  f.startInput(tasks, due, 'session-a')
  f.settleInput(tasks, due, 'completed', 'session-a')
  tasks.observe({ kind: 'compacted', threadId: due.threadId, projectId: due.projectId, turnId: 'compact-without-input' })
  const ordinary = f.input('waterline-thread', '普通空闲待办')
  f.startInput(tasks, ordinary, 'session-a')
  f.settleInput(tasks, ordinary, 'completed', 'session-a')
  t.mock.timers.tick(100000)
  await tasks.close()
  tasks = f.start(quick)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 1)
  assert.equal(JSON.parse(quick.states[0]).input, '压缩前已结算')
  t.mock.timers.tick(199999)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 1)
  t.mock.timers.tick(1)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 2)
  assert.equal(JSON.parse(quick.states[1]).input, '普通空闲待办')
})

test('ignore 结果在重开后不会重复推理', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager({ next: () => 'ignore' })
  let tasks = f.start(quick)
  const ignored = f.input('ignored-thread', '不是任务的普通闲聊')
  f.startInput(tasks, ignored)
  f.settleInput(tasks, ignored)
  await f.fire()
  assert.equal(quick.calls, 1)
  await tasks.close()
  tasks = f.start(quick)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput').get().n, 0)
})

test('无需推理的重试在休眠时不获取 lease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager({ acquire: async () => { throw new Error('should not wake') } })
  const tasks = f.start(quick)
  const initial = f.input('retry-sleep-thread', '新任务')
  f.startInput(tasks, initial, 'session-a')
  f.settleInput(tasks, initial, 'completed', 'session-a')
  await f.fire()
  const retry = f.input('retry-sleep-thread', '再次执行', { turnId: 'sleep-retry', inputId: 'sleep-retry-input' })
  quick.phase = 'sleeping'
  f.startInput(tasks, retry, null, initial.turnId)
  f.settleInput(tasks, retry, 'completed', 'session-a')
  await f.fire()
  assert.equal(quick.acquires, 0)
  assert.equal(quick.calls, 1)
  assert.equal(f.db.prepare('SELECT turns FROM taskAnalysis WHERE taskId=?').get(initial.turnId).turns, 2)
})

test('唤醒等待被前台抢占后释放 lease，并保留候选供就绪后重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let finishWake
  const wake = new Promise(resolve => { finishWake = resolve })
  const f = fixture(t), quick = f.manager({
    acquire: async manager => {
      await wake
      manager.phase = 'ready'
      return { signal: new AbortController().signal, release() {} }
    },
  })
  quick.phase = 'sleeping'
  const tasks = f.start(quick)
  const first = f.input('wake-interrupt-thread', '待分析任务')
  f.startInput(tasks, first, 'session-a')
  f.settleInput(tasks, first, 'completed', 'session-a')
  t.mock.timers.tick(300000)
  await settle()
  assert.equal(quick.acquires, 1)
  const foreground = f.input('wake-interrupt-thread', '前台新输入', { turnId: 'wake-interrupt-current', status: 'running' })
  f.startInput(tasks, foreground, 'session-a')
  finishWake()
  await settle()
  await tasks.idle()
  assert.equal(quick.releases, 1)
  assert.equal(quick.calls, 0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisPending WHERE inputId=? AND processed=0').get(first.inputId).n, 1)
  f.db.prepare("UPDATE turn SET status='completed' WHERE id=?").run(foreground.turnId)
  f.settleInput(tasks, foreground, 'completed', 'session-a')
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput WHERE inputId=?').get(first.inputId).n, 1)
  t.mock.timers.tick(299999)
  await settle()
  assert.equal(quick.calls, 1)
  t.mock.timers.tick(1)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 2)
})

test('压缩当前运行轮提前推进更早 settled，当前轮仍完整等待闲置', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager({ next: (_choices, call) => call === 1 ? 'new' : 'continue' })
  const tasks = f.start(quick)
  const first = f.input('compact-thread', '先完成的输入')
  f.startInput(tasks, first)
  f.settleInput(tasks, first, 'completed', 'session-a')
  const current = f.input('compact-thread', '仍在运行的压缩轮', { turnId: 'compact-current', inputId: 'compact-current-input', status: 'running' })
  f.startInput(tasks, current, 'session-a')
  tasks.observe({ kind: 'compacted', threadId: current.threadId, projectId: current.projectId, turnId: current.turnId })
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 0)
  f.db.prepare("UPDATE turn SET status='completed' WHERE id=?").run(current.turnId)
  f.settleInput(tasks, current, 'completed', 'session-a')
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 1)
  t.mock.timers.tick(299999)
  await settle()
  assert.equal(quick.calls, 1)
  t.mock.timers.tick(1)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 2)
})

test('失败输入、无 inputId 压缩和前台中断都保留更早已结算输入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager()
  const tasks = f.start(quick)
  const first = f.input('preserve-thread', '已结算输入')
  f.startInput(tasks, first, 'session-a')
  f.settleInput(tasks, first, 'completed', 'session-a')
  const failed = f.input('preserve-thread', '失败的当前轮', { turnId: 'failed-current', inputId: 'failed-current-input', status: 'running' })
  f.startInput(tasks, failed, 'session-a')
  tasks.observe({ kind: 'compacted', threadId: failed.threadId, projectId: failed.projectId, turnId: failed.turnId })
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 0)
  f.db.prepare("UPDATE turn SET status='failed' WHERE id=?").run(failed.turnId)
  f.settleInput(tasks, failed, 'failed', 'session-a')
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput WHERE inputId=?').get(first.inputId).n, 1)

  const second = f.input('preserve-thread', '另一条已结算输入')
  f.startInput(tasks, second, 'session-a')
  f.settleInput(tasks, second, 'completed', 'session-a')
  tasks.observe({ kind: 'started', threadId: second.threadId, projectId: second.projectId, turnId: 'compact-command' })
  tasks.observe({ kind: 'compacted', threadId: second.threadId, projectId: second.projectId, turnId: 'compact-command' })
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 3)
  assert.equal(f.db.prepare('SELECT isRetry FROM taskAnalysisInput WHERE turnId=?').get(failed.turnId).isRetry, 0)
})

test('重启恢复持久化待办；显式重试继承结果且不调用模型', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager()
  let tasks = f.start(quick)
  const initial = f.input('retry-thread', '构建一项明确任务')
  f.startInput(tasks, initial, 'session-a')
  f.settleInput(tasks, initial, 'completed', 'session-a')
  await f.fire()
  const retry = f.input('retry-thread', '重新执行明确任务', { turnId: 'retry-turn', inputId: 'retry-input' })
  f.startInput(tasks, retry, null, initial.turnId)
  f.settleInput(tasks, retry, 'completed', 'session-a')
  await f.fire()
  assert.equal(quick.calls, 1)
  assert.equal(f.db.prepare('SELECT turns FROM taskAnalysis WHERE taskId=?').get(initial.turnId).turns, 2)
  assert.equal(f.db.prepare('SELECT isRetry FROM taskAnalysisInput WHERE turnId=?').get(retry.turnId).isRetry, 1)
  const abandoned = f.input('retry-thread', '重启前的未处理内容')
  f.startInput(tasks, abandoned, 'session-a')
  f.settleInput(tasks, abandoned, 'completed', 'session-a')
  await tasks.close()
  tasks = f.start(quick)
  t.mock.timers.tick(300000)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 2)
  assert.equal(tasks.data().tasks.some(task => task.taskId === abandoned.turnId), true)
})

test('JEV 状态变化保留未处理输入；回复前切换状态不提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t)
  const quick = f.manager({ after: manager => { if (manager.calls === 1) { manager.phase = 'switching'; manager.onStateChange?.() } } })
  const tasks = f.start(quick)
  const candidate = f.input('switch-thread', '明确工作任务')
  f.startInput(tasks, candidate, 'session-a')
  f.settleInput(tasks, candidate, 'completed', 'session-a')
  await f.fire()
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysis').get().n, 0)
  quick.phase = 'ready'
  quick.onStateChange?.()
  await f.fire()
  assert.equal(quick.calls, 2)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysis').get().n, 1)
})

test('未安装 JEV 不暂存输入，稍后启用与重启都不补跑', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager()
  quick.installed = false
  let tasks = f.start(quick)
  const input = f.input('not-installed-thread', '不应补跑')
  f.startInput(tasks, input, 'session-a')
  f.settleInput(tasks, input, 'completed', 'session-a')
  quick.installed = true
  quick.onStateChange?.()
  await f.fire()
  await tasks.close()
  tasks = f.start(quick)
  t.mock.timers.tick(300000)
  await settle()
  assert.equal(quick.calls, 0)
  assert.equal(tasks.data().pending, 0)
})

test('生成式回归：启用期间跨休眠与切换保留已结算输入并在空闲时分析一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager({ acquire: async manager => {
    manager.phase = 'ready'
    manager.onStateChange?.()
    return { signal: new AbortController().signal, release() {} }
  } }), tasks = f.start(quick)
  const expected = [], waiting = []
  let seed = 0x51a7e, phase = 'ready'
  for (let i = 0; i < 96; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const action = i === 95 ? 3 : (seed >>> 16) % 8
    if (action < 3) {
      phase = ['sleeping', 'switching', 'ready'][action]
      quick.phase = phase
      quick.onStateChange()
    } else if (action === 3) {
      await f.fire()
      expected.push(...waiting.splice(0))
      assert.deepEqual(quick.states.map(state => JSON.parse(state).input), expected, 'step ' + i)
    } else {
      const text = '输入 ' + i
      const status = action === 4 ? 'failed' : action === 5 ? 'cancelled' : 'completed'
      const item = f.input('sequence', text, { status, turnId: 'seq-' + i })
      f.startInput(tasks, item)
      f.settleInput(tasks, item, status)
      waiting.push(text)
    }
  }
  assert.ok(expected.length > 0)
})

test('撤权会取消在途结果并防止迟到写入；恢复授权后重新推理', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let releaseFirst
  const firstResult = new Promise(resolve => { releaseFirst = resolve })
  const f = fixture(t), quick = f.manager({ wait: call => call === 1 ? firstResult : undefined })
  const tasks = f.start(quick)
  const candidate = f.input('revoked-thread', '撤权期间不能提交')
  f.startInput(tasks, candidate, 'session-a')
  f.settleInput(tasks, candidate, 'completed', 'session-a')
  t.mock.timers.tick(300000)
  await settle()
  assert.equal(quick.calls, 1)
  quick.allowed = false
  quick.onStateChange?.()
  releaseFirst()
  await settle()
  await tasks.idle()
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysis').get().n, 0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisPending WHERE inputId=? AND processed=0').get(candidate.inputId).n, 1)
  quick.allowed = true
  quick.onStateChange?.()
  t.mock.timers.tick(0)
  await settle()
  await tasks.idle()
  assert.equal(quick.calls, 2)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput').get().n, 1)
})

test('批次之外仍会处理，steered 用户消息不会成为源输入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const f = fixture(t), quick = f.manager()
  const tasks = f.start(quick)
  for (let index = 0; index < 45; index++) {
    const input = f.input('many-thread', '独立任务 ' + index, { turnId: 'many-turn-' + index, inputId: 'many-input-' + index })
    f.startInput(tasks, input, 'session-a')
    f.settleInput(tasks, input, 'completed', 'session-a')
  }
  const steered = f.input('many-thread', '追加 steer 内容', { turnId: 'steered-turn', inputId: 'steered-input' })
  f.db.prepare("UPDATE message SET steeredAt='now' WHERE turnId=?").run(steered.turnId)
  f.startInput(tasks, steered, 'session-a')
  f.settleInput(tasks, steered, 'completed', 'session-a')
  await f.fire()
  assert.equal(quick.calls, 45)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput').get().n, 45)
  assert.equal(f.db.prepare('SELECT count(*) n FROM taskAnalysisInput WHERE inputId=?').get(steered.inputId).n, 0)
})
