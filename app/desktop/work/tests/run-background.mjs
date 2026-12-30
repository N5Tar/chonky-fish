import { rm } from 'node:fs/promises'
// Exercise the real transport, workspace and worker executable with a local
// JSONL peer. No model, login, network, or user's checkout is involved.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { buildWorkWait } from '../tools/build-work-wait.mjs'
import { buildWorkAgent } from '../tools/build-work-agent.mjs'
import { buildWorkMemory } from '../tools/build-work-tools.mjs'
import { createTurnExecutor } from '../turn-executor.js'
import { workMemories } from '../manifest.js'
import { openWorkspace } from '../store.js'
import { openDatabase } from '../database.js'
import { backgroundGroup, backgroundQueue } from '../background.js'
import {
  evaluateWaitHealth,
  formatSilentHint,
  classifyProgressUpdate,
  monitorRetryDelayMs,
  evaluateBackgroundMonitor,
  monitorPrompt,
} from '../algorithms/background.js'
import { waitBridge } from '../wait-bridge.js'
import { connectTool } from '../tool-socket.js'
import { DESKTOP } from '../../../../core/contracts/spec.js'

async function until(test) {
  for (let n = 0; n < 300; n++) {
    if (test()) return
    await delay(10)
  }
  assert.fail('Timed out: ' + test)
}

const win = process.platform === 'win32'

function createFakeClock(startMs = 1_700_000_000_000) {
  let current = startMs
  let nextId = 1
  const timers = new Map()
  const clock = {
    now: () => current,
    setTimeout(fn, ms = 0) {
      const id = nextId++
      timers.set(id, { id, at: current + Math.max(0, ms), fn })
      return { id, unref() { return this } }
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object') timers.delete(handle.id)
    },
    async advanceBy(ms) {
      const target = current + ms
      for (let guard = 0; guard < 1000; guard++) {
        let earliest = null
        for (const entry of timers.values()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id))) {
            earliest = entry
          }
        }
        if (!earliest) break
        timers.delete(earliest.id)
        current = earliest.at
        earliest.fn()
        await settleAsync()
      }
      current = target
      await settleAsync()
    },
    pendingCount: () => timers.size,
  }
  return clock
}

async function settleAsync(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

function fixture(t, provider = 'codex', enabled = true, memory = false, launchAgent, options = {}) {
  const { clock, monitorLimits, onMonitorEvent, reportEnabled = false, onReportEvent, executorHooks, trackProcesses = false, bindCodingRole = false } = options
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fish-wait-test-')))
  const path = join(root, 'tree'), directory = join(root, 'private')
  mkdirSync(path)
  mkdirSync(directory)
  const tool = buildWorkWait(root)
  if (launchAgent) {
    const prior = process.env.CHONKYFISH_WORK_AGENT
    process.env.CHONKYFISH_WORK_AGENT = buildWorkAgent(root)
    t.after(() => {
      if (prior === undefined) delete process.env.CHONKYFISH_WORK_AGENT
      else process.env.CHONKYFISH_WORK_AGENT = prior
    })
  }
  if (tool) process.env.CHONKYFISH_WORK_WAIT = tool
  if (memory) {
    process.env.CHONKYFISH_WORK_MEMORY = buildWorkMemory(root)
  }
  const codex = provider === 'codex'
  const prompts = [], children = [], requests = [], batches = [], liveItemsByPid = new Map()
  const session = 'provider-session'
  let environment, child
  const command = { id: 'native-command', type: 'commandExecution', processId: 'cli-process', command: 'make check' }
  if (trackProcesses) liveItemsByPid.set(command.processId, command.id)
  function sendTo(index, msg) {
    children[index].stdout.write(JSON.stringify({ ...(!codex && { jsonrpc:'2.0' }), ...msg }) + '\n')
  }
  function send(msg) {
    child.stdout.write(JSON.stringify({ ...(!codex && { jsonrpc:'2.0' }), ...msg }) + '\n')
  }
  function trackProcess(method, params) {
    if (!trackProcesses) return
    if (method === 'item/started' && params?.item?.processId) liveItemsByPid.set(params.item.processId, params.item.id ?? command.id)
    else if (method === 'item/completed' && params?.item?.processId) liveItemsByPid.delete(params.item.processId)
  }
  const eventOn = (index, method, params = {}, turnId = 'turn1') => {
    trackProcess(method, params)
    sendTo(index, { method, params: { threadId: session, turnId, ...params } })
  }
  const event = (method, params = {}, turnId = 'turn1') => {
    trackProcess(method, params)
    send({ method, params: { threadId: session, turnId, ...params } })
  }
  function endOn(index, n = 1) {
    const id = 'turn' + n
    if (codex) eventOn(index, 'turn/completed', { turn: { id, status: 'completed' } }, id)
    else sendTo(index, { id: children[index].peerPrompts[n - 1].id, result: { stopReason: 'end_turn' } })
  }
  function end(n = 1) {
    const id = 'turn' + n
    if (codex) event('turn/completed', { turn: { id, status: 'completed' } }, id)
    else send({ id: prompts[n-1].id, result: { stopReason: 'end_turn' } })
  }
  const executor = createTurnExecutor(plugin => memory && plugin === workMemories, null, (_provider, _cwd, _signal, env, runtime) => {
    if (runtime?.subagent) return launchAgent(env)
    environment = env
    const peerPrompts = []
    child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), pid: process.pid, peerPrompts })
    const peerIndex = children.length
    children.push(child)
    const peer = child
    createInterface({ input: peer.stdin }).on('line', line => {
      const request = JSON.parse(line)
      requests.push(request)
      const { id, method } = request
      const reply = result => sendTo(peerIndex, { id, result })
      if (method === 'initialize') reply(codex ? { userAgent: 'test' } : { protocolVersion: 1, agentCapabilities: {} })
      else if (method === 'thread/start' || method === 'thread/resume') reply({ thread: { id: session }, model: 'm' })
      else if (method === 'session/new') reply({ sessionId: session, models: { currentModelId: 'm' } })
      else if (method === 'thread/backgroundTerminals/list') {
        reply({ data: trackProcesses ? [...liveItemsByPid.keys()].map(processId => ({ processId })) : [{ processId: command.processId }] })
      } else if (method === 'thread/backgroundTerminals/terminate') {
        const pid = request.params?.processId ?? command.processId
        const itemId = liveItemsByPid.get(pid) ?? command.id
        liveItemsByPid.delete(pid)
        reply({ terminated: true })
        eventOn(peerIndex, 'item/completed', { item: { ...command, id: itemId, processId: pid, status: 'failed' } })
      } else if (method === 'turn/start' || method === 'session/prompt') {
        prompts.push(request)
        peerPrompts.push(request)
        if (codex) reply({ turn: { id: 'turn' + (trackProcesses ? peerPrompts.length : prompts.length) } })
      } else if (method === 'turn/interrupt') {
        const id = request.params.turnId
        eventOn(peerIndex, 'turn/completed', { turn: { id, status: 'interrupted' } }, id)
      }
    })
    return { child: peer, async close() { peer.stdout.end(); peer.stdin.end() } }
  }, undefined, undefined, { clock })
  const executorOptions = executorHooks || {}
  const baseRunner = {
    ...executor,
    inspect: () => bindCodingRole
      ? { available: true, enabled: true, overrides: {}, model: 'm', models: [{ id: 'm' }] }
      : { available: true },
    notices: () => true,
    background: () => executorOptions.background ? executorOptions.background() : enabled,
    run(runOptions) {
      if (executorOptions.beforeRun) {
        const override = executorOptions.beforeRun(runOptions)
        if (override !== undefined) return Promise.resolve(override)
      }
      return executor.run(runOptions)
    },
    ...(launchAgent && { agentEnabled: () => true, registerAgentStop: () => () => {}, runtime: () => ({}) }),
    ...((memory || bindCodingRole) && { configure() {}, status: () => ({}),
      inspect: () => bindCodingRole
        ? { available: true, enabled: true, overrides: {}, model: 'm', models: [{ id: 'm' }] }
        : { available: true, models: [] },
      generateText({ memory, prompt }) {
        if (!memory) return '标题'
        batches.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(({ role, text }) => ({ role, text })))
        return '{"events":[]}'
      },
    }),
  }
  const workspace = openWorkspace({ directory, protectedRoots: [], memoriesEnabled: () => memory,
    reportEnabled: () => reportEnabled, handoffEnabled: () => reportEnabled,
    clock, monitorLimits, onMonitorEvent, runner: baseRunner })
  const notices = [], reportEvents = []
  workspace.subscribe(event => {
    if (event.kind) notices.push(event)
    if (event.type === 'companionReportEvent') { reportEvents.push(event); onReportEvent?.(event) }
  })
  t.after(async () => {
    await workspace.close()
    delete process.env.CHONKYFISH_WORK_WAIT
    if (memory) delete process.env.CHONKYFISH_WORK_MEMORY
    await rm(root, { recursive: true, force: true, maxRetries:8 })
  })
  const request = (type, body = {}, ok = true) => {
    const response = workspace.handle({ requestId: randomUUID(), type, ...body })
    assert.equal(response.ok, ok, type + ': ' + response.error)
    return response
  }
  const { projectId } = request('openProject', { path })
  const { threadId } = request('createThread', { projectId, provider })
  const thread = (id = threadId) => request('snapshot').state.threads.find(row => row.id === id)
  const save = (draft, id = threadId) => request('saveDraft', { threadId: id, draft })
  const start = async (draft, id = threadId) => {
    save(draft, id)
    const n = prompts.length
    const { turnId } = request('startTurn', { draft, threadId: id, inputId: randomUUID() })
    await until(() => prompts.length === n + 1)
    return turnId
  }
  const run = async (...args) => JSON.parse((await promisify(execFile)(win ? process.execPath : tool, win ? [tool,...args] : args, {
    cwd: path, windowsHide:true, env: { ...environment, SystemRoot:process.env.SystemRoot, PATH: process.env.PATH }, timeout: 12000,
  })).stdout)
  return { readAgent: messageId => workspace.handle({ requestId: randomUUID(), type: 'agentThread', threadId, messageId }),
    threadId, thread, start, save, event, eventOn, send, sendTo, end, endOn, request, run, command, requests, session,
    prompts, children, notices, reportEvents, batches, workspace, env: () => environment }
}

test('FishAgent send 跨主轮次追加到原 Codex 子轮次，只在子任务完成时自动唤醒一次', async t => {
  const requests = []
  let launches = 0, send
  const f = fixture(t, 'codex', true, false, env => {
    launches++
    assert.equal(env.CHONKYFISH_AGENT_SOCKET, undefined)
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), pid: process.pid })
    send = msg => child.stdout.write(JSON.stringify(msg) + '\n')
    createInterface({ input: child.stdin }).on('line', line => {
      const req = JSON.parse(line)
      requests.push(req)
      const reply = result => send({ id: req.id, result })
      if (req.method === 'initialize') reply({ userAgent: 'test' })
      if (req.method === 'thread/start') reply({ thread: { id: 'child-session' }, model: 'm' })
      if (req.method === 'turn/start') reply({ turn: { id: 'child-turn' } })
      if (req.method === 'turn/steer') reply({ turnId: 'child-turn' })
    })
    return { child, async close() { child.stdin.end(); child.stdout.end() } }
  })
  const call = async (command, payload) => JSON.parse((await promisify(execFile)(process.execPath,
    [f.env().CHONKYFISH_AGENT, command, JSON.stringify(payload)], { env: f.env() })).stdout)
  await f.start('检查')
  const { agentId } = await call('spawn', { provider: 'codex', prompt: '检查指定文件' })
  await until(() => requests.some(r => r.method === 'turn/start'))
  f.end()
  await until(() => f.thread().status === 'background')
  await f.start('让同事收尾')
  const prompt = '不要扩大范围，立即收尾'
  const sent = call('send', { agentId, prompt })
  await until(() => requests.some(r => r.method === 'turn/steer'))
  const { params } = requests.find(r => r.method === 'turn/steer')
  assert.equal(params.threadId, 'child-session')
  assert.equal(params.expectedTurnId, 'child-turn')
  assert.deepEqual(params.input, [{ type: 'text', text: prompt }])
  const event = (method, data) => send({ method, params: { threadId: 'child-session', turnId: 'child-turn', ...data } })
  const item = { type: 'userMessage', clientId: params.clientUserMessageId }
  event('item/started', { item, turnId: 'other' })
  assert.equal((await call('read', { agentId })).messages.at(-1).status, 'running', 'ACK and foreign receipts do not prove delivery')
  event('item/started', { item })
  event('item/completed', { item })
  assert.equal((await sent).status, 'steered')
  const read = await call('read', { agentId })
  assert.equal(read.status, 'running')
  assert.deepEqual(read.messages.filter(m => m.kind === 'steer').map(m => [m.text, m.summary]), [[prompt, '已送达']])
  f.end(2)
  await until(() => f.thread().status === 'completed')
  assert.equal(f.prompts.length, 2)
  event('item/completed', { item: { type: 'agentMessage', id: 'reply', text: '已收尾' } })
  event('turn/completed', { turn: { id: 'child-turn', status: 'completed' } })
  await until(() => f.prompts.length === 3)
  assert.match(f.prompts[2].params.input[0].text, /已收尾/)
  f.end(3)
  await until(() => f.thread().status === 'completed' && !f.thread().background)
  assert.equal(launches, 1)
  assert.deepEqual(requests.filter(r => r.method.startsWith('turn/')).map(r => r.method), ['turn/start', 'turn/steer'])
  assert.equal(f.children.length, 1)
  assert.equal(f.prompts.length, 3)
})

test('Codex 轮次结束后保留命令、继续输出、原会话自动续跑一次，不伪造主人消息或消费新草稿', async t => {
  const f = fixture(t)
  await f.start('编译')
  f.event('item/started', { item: f.command })
  f.end()
  await until(() => f.thread().status === 'background')
  f.request('saveDraft', { threadId: f.threadId, draft: '下一条草稿', model: 'next-model' })
  const [task] = f.thread().background
  assert.equal(task.kind, 'command')
  assert.equal(f.thread().backgroundWaiting, false)
  assert.ok(!JSON.stringify(task).includes('cli-process'))
  f.event('item/commandExecution/outputDelta', { itemId: f.command.id, delta: 'progress' })
  await until(() => f.thread().messages.at(-1).text === 'progress')
  const done = { item: { ...f.command, aggregatedOutput: 'done token=private', exitCode: 0, status: 'completed' } }
  f.event('item/completed', done, 'foreign-turn')
  await delay(15)
  assert.equal(f.prompts.length, 1)
  f.event('item/completed', done)
  f.event('item/completed', done)
  await until(() => f.prompts.length === 2)
  assert.match(f.prompts[1].params.input[0].text, /done token=•••/)
  assert.equal(f.prompts[1].params.threadId, f.session)
  assert.equal(f.children.length, 1)
  f.event('item/completed', { item: { type: 'agentMessage', text: '验证通过', id: 'answer' } }, 'turn2')
  f.end(2)
  await until(() => f.thread().status === 'completed')
  assert.equal(f.thread().draft, '下一条草稿')
  assert.equal(f.thread().model, 'next-model')
  assert.deepEqual(f.thread().messages.map(m => m.role), ['user', 'step', 'assistant'])
  assert.equal(f.thread().messages.at(-1).text, '验证通过')
  assert.equal(f.prompts.length, 2)
})

for (const [before, after] of [[false, false], [false, true], [true, false], [true, true]]) {
  test('Codex 后台命令跨记忆开关复用同一连接并只续跑一次 ' + before + ' → ' + after, async t => {
    const f = fixture(t, 'codex', true, true)
    const setMemory = useMemories => f.request('memories', { input: { action: 'setSettings', useMemories } })
    let memoryInjected = false
    const checkMemory = async enabled => {
      // Initial instructions enter once per CLI session when memory is active;
      // unchanged subsequent turns reuse the session context without resending.
      const expectInject = enabled && !memoryInjected
      assert.equal(Boolean(f.prompts.at(-1).params.additionalContext?.fish_memory), expectInject)
      if (enabled) memoryInjected = true
      const endpoint = f.env().CHONKYFISH_MEMORY_SOCKET
      if (!enabled && !endpoint) return
      assert.ok(endpoint)
      const socket = connectTool(endpoint)
      socket.setEncoding('utf8')
      socket.write(JSON.stringify({ command: 'memory_search', args: { subject: '编译' } }) + '\n')
      let response = ''
      for await (const chunk of socket) response += chunk
      const result = JSON.parse(response)
      assert.equal(result.ok, enabled)
      if (enabled) assert.deepEqual(result.data, [])
    }
    setMemory(before)
    await f.start('启动编译')
    await checkMemory(before)
    f.event('item/started', { item: f.command })
    f.end()
    await until(() => f.thread().status === 'background')
    const [task] = f.thread().background
    setMemory(after)
    await f.start('现在检查文档')
    assert.equal(f.children.length, 1)
    assert.equal(f.thread().background[0].id, task.id)
    await checkMemory(after)
    f.end(2)
    await until(() => f.thread().status === 'completed')
    const done = { item: { ...f.command, aggregatedOutput: '编译结束', exitCode: 0, status: 'completed' } }
    f.event('item/completed', done)
    f.event('item/completed', done)
    await until(() => f.prompts.length === 3)
    assert.match(f.prompts[2].params.input[0].text, /编译结束/)
    await checkMemory(after)
    f.end(3)
    await until(() => f.thread().status === 'completed')
    assert.equal(f.thread().messages.find(m => m.id === task.id).status, 'completed')
    assert.equal(f.thread().background, undefined)
    assert.equal(f.children.length, 1)
    assert.equal(f.prompts.length, 3)
  })
}

test('Codex 后台自动续跑时压缩先整理已完成对话，闲置后只整理本轮最终回复', async t => {
  const f = fixture(t, 'codex', true, true)
  const status = () => f.request('snapshot').state.memoryStatus
  await f.start('编译')
  f.event('item/started', { item: f.command })
  f.end()
  await until(() => f.thread().status === 'background')
  f.event('item/completed', { item: { ...f.command, aggregatedOutput: '自动结果', exitCode: 0, status: 'completed' } })
  await until(() => f.prompts.length === 2)
  f.event('item/completed', { item: { type: 'contextCompaction', id: 'compact' } }, 'turn2')
  f.event('item/completed', { item: { type: 'agentMessage', id: 'progress', phase: 'commentary', text: '正在检查' } }, 'turn2')
  f.event('item/completed', { item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: '编译成功' } }, 'turn2')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.end(2)
  await until(() => f.thread().status === 'completed' && !status().running)
  assert.deepEqual(f.batches, [[{ role: 'user', text: '编译' }]])
  assert.equal(status().hasPending, true)
  t.mock.timers.tick(DESKTOP.work.memories.idleDelayMs)
  t.mock.timers.reset()
  await until(() => !status().running)
  assert.deepEqual(f.batches, [[{ role: 'user', text: '编译' }], [{ role: 'assistant', text: '编译成功' }]])
  assert.equal(status().hasPending, false)
})

test('Codex 后台唤醒后整理原始输入、已送达的用户插话和最终回复，排除自动结果', async t => {
  const f = fixture(t, 'codex', true, true)
  await f.start('编译')
  f.event('item/started', { item: f.command })
  f.end()
  await until(() => f.thread().status === 'background')
  f.event('item/completed', { item: { ...f.command, aggregatedOutput: '自动结果', exitCode: 0, status: 'completed' } })
  await until(() => f.prompts.length === 2)
  assert.match(f.prompts[1].params.input[0].text, /自动结果/)

  const draft = '以后编译时也运行测试', inputId = randomUUID()
  f.save(draft)
  f.request('followUp', { threadId: f.threadId, turnId: f.thread().turnId, inputId, draft, mode: 'steer' })
  await until(() => f.requests.some(r => r.method === 'turn/steer' && r.params.clientUserMessageId === inputId))
  f.event('item/started', { item: { type: 'userMessage', id: 'added', clientId: inputId } }, 'turn2')
  await until(() => f.thread().messages.some(m => m.role === 'user' && m.text === draft))
  f.event('item/completed', { item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: '测试通过' } }, 'turn2')

  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.end(2)
  await until(() => f.thread().status === 'completed')
  t.mock.timers.tick(DESKTOP.work.memories.idleDelayMs)
  t.mock.timers.reset()
  await until(() => f.batches.length && !f.request('snapshot').state.memoryStatus.running)
  assert.deepEqual(f.batches, [[{ role: 'user', text: '编译' }, { role: 'user', text: draft }, { role: 'assistant', text: '测试通过' }]])
  assert.equal(f.request('snapshot').state.memoryStatus.hasPending, false)
})

for (const awaited of [false, true]) test(awaited
  ? '等待后台命令和自动续跑结束后才整理其他会话'
  : '转为常驻后台命令后唤醒其他会话已到期的记忆整理', async t => {
  const f = fixture(t, 'codex', true, true)
  const other = f.request('createThread', { projectId: f.thread().projectId, provider: 'codex' }).threadId
  const status = () => f.request('snapshot').state.memoryStatus
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.start('周报改到周四', other)
  f.end()
  await until(() => f.thread(other).status === 'completed')
  await f.start('启动命令')
  f.event('item/started', { item: f.command }, 'turn2')
  await until(() => f.thread().messages.length === 2)
  if (awaited) await f.run('wait', f.command.processId)
  t.mock.timers.tick(DESKTOP.work.memories.idleDelayMs)
  t.mock.timers.reset()
  assert.equal(status().running, false)
  f.end(2)
  await until(() => f.thread().status === 'background')
  assert.equal(f.thread().backgroundWaiting, awaited)
  if (awaited) {
    assert.equal(status().running, false)
    assert.deepEqual(f.batches, [])
    f.event('item/completed', { item: { ...f.command, status: 'completed' } }, 'turn2')
    await until(() => f.prompts.length === 3)
    assert.equal(status().running, false)
    f.end(3)
  }
  await until(() => f.batches.length && !status().running)
  assert.deepEqual(f.batches, [[{ role: 'user', text: '周报改到周四' }]])
  assert.equal(status().lastError, '')
})

test('后台任务停止只接受当前会话，终止对应的 Codex 进程且不续跑', async t => {
  const f = fixture(t, 'codex', true, true)
  const turnId = await f.start('开始')
  f.event('item/started', { item: f.command })
  f.end()
  await until(() => f.thread().status === 'background')
  assert.equal(f.request('snapshot').state.memoryStatus.hasPending, true)
  f.request('stopBackground', { threadId: f.threadId, turnId: 'stale' }, false)
  f.request('stopBackground', { threadId: f.threadId, turnId })
  await until(() => f.thread().status === 'cancelled')
  assert.equal(f.request('snapshot').state.memoryStatus.hasPending, false)
  assert.deepEqual(f.requests.find(r => r.method.endsWith('/terminate')).params,
    { threadId: f.session, processId: f.command.processId })
  assert.equal(f.prompts.length, 1)
  assert.equal(f.thread().background, undefined)
})

test('Codex 子会话在新一轮执行时返回，保留子对话，延迟唤醒且不重复执行', async t => {
  const f = fixture(t)
  await f.start('审阅')
  const agent = { id: 'launch', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/check' }
  f.event('item/completed', { item: agent })
  const child = { threadId: 'child', turnId: 'child-run' }
  const turn = { id: child.turnId, rootTurnId: 'turn1' }
  f.event('turn/started', { ...child, turn })
  f.end()
  await until(() => f.thread().backgroundWaiting)
  const id = f.thread().background[0].id
  await f.start('并行消息')
  f.event('item/completed', { ...child, item: { type: 'agentMessage', id: 'msg', text: '子会话结果' } })
  await until(() => f.thread().background[0].progress === '子会话结果')
  f.event('turn/completed', { ...child, turn: { ...turn, status: 'completed' } })
  await delay(40)
  assert.equal(f.prompts.length, 2)
  f.end(2)
  await until(() => f.prompts.length === 3)
  assert.match(f.prompts[2].params.input.at(-1).text, /子会话结果/)
  f.end(3)
  await until(() => f.thread().status === 'completed')
  const view = await f.readAgent(id)
  assert.equal(view.agents[0].messages.at(-1).text, '子会话结果')
  assert.ok(f.thread().messages.some(m => m.id === id && m.status === 'completed'))
  assert.equal(f.children.length, 1)
})

test('Codex 跨父轮 repeated interacted 不创建幽灵卡片或后台等待', async t => {
  const f = fixture(t)
  await f.start('父轮 A')
  const activity = (kind, id, turnId) => f.event('item/completed', {
    item: { id, type:'subAgentActivity', kind, agentThreadId:'shared-child', agentPath:'/root/review' },
  }, turnId)
  activity('started', 'launch-a', 'turn1')
  f.event('turn/started', { threadId:'shared-child', turn:{ id:'child-a', rootTurnId:'turn1' } }, 'child-a')
  f.end()
  await until(() => f.thread().backgroundWaiting)
  const retained = f.thread().background.find(task => task.kind === 'subagent')
  assert.ok(retained, '父轮 A 保留自己的子智能体卡片')

  await f.start('父轮 B')
  activity('interacted', 'interaction-b', 'turn2')
  activity('interacted', 'followup-b', 'turn2')
  await delay(30)
  assert.equal(f.thread().background.filter(task => task.kind === 'subagent').length, 1,
    'B 收到 send_message / followup_task interaction 时不能创建额外子智能体卡片')
  assert.equal(f.thread().backgroundWaiting, true, '等待仍归属于 A 的 retained child')
  assert.equal(f.prompts.length, 2, 'B 的父轮已启动，但 interaction 没有挂起新的后台等待')
  f.end(2)
  await until(() => f.thread().status !== 'running')
  f.event('item/completed', { threadId:'shared-child', turnId:'child-a',
    item:{ type:'agentMessage', id:'answer-a', text:'A 已完成' } }, 'child-a')
  f.event('turn/completed', { threadId:'shared-child', turn:{ id:'child-a', rootTurnId:'turn1', status:'completed' } }, 'child-a')
  await until(() => f.prompts.length === 3)
  f.end(3)
  await until(() => f.thread().status === 'completed')
  assert.equal(f.thread().background?.length || 0, 0, 'A 结算后没有遗留后台等待')
  assert.ok(f.thread().messages.some(message => message.id === retained.id && message.status === 'completed'),
    'A 的原卡片在唤醒后显示完成')
  assert.equal(f.prompts.length, 3, 'A 的 retained child 只触发一次自动唤醒')
})

test('ACP 等待工具实际启动命令，退出结果只唤醒原会话，不增加 MCP', async t => {
  const f = fixture(t, 'cursor')
  await f.start('测试')
  assert.ok(f.prompts[0].params.prompt[0].text.includes('CHONKYFISH_WAIT'))
  assert.deepEqual(f.requests.find(r => r.method === 'session/new').params.mcpServers, [])
  const { taskId } = await f.run('run', process.execPath, '-e', 'console.log("phase1"); setTimeout(()=>{console.log("proof");process.exitCode=4},600)')
  assert.ok(taskId)
  f.end()
  await until(() => f.thread().backgroundWaiting)
  assert.ok(f.thread().background[0].awaited)
  await until(() => f.thread().messages.at(-1).text.includes('phase1'))
  await until(() => f.prompts.length === 2)
  assert.match(f.prompts[1].params.prompt.at(-1).text, /proof/)
  assert.match(f.prompts[1].params.prompt.at(-1).text, /"exitCode":4/)
  f.end(2)
  await until(() => f.thread().status === 'completed')
  assert.equal(f.children.length, 1)
})

test('关闭后台任务插件不注入工具，不截留未完成事件', async t => {
  const f = fixture(t, 'codex', false)
  await f.start('普通会话')
  assert.equal(f.env().CHONKYFISH_WAIT, undefined)
  assert.equal(f.prompts[0].params.additionalContext?.fish_wait, undefined)
  assert.equal(f.prompts[0].params.additionalContext?.fish_agents, undefined)
  assert.match(f.prompts[0].params.additionalContext?.fish_instructions?.value ?? '', /ChonkyFish Workbench/)
  f.event('item/started', { item: f.command })
  f.end()
  await until(() => f.thread().status === 'completed')
  assert.equal(f.thread().background, undefined)
})

test('agy 在 end_turn 之后自己唤醒，接收命令、回复和 usage，不追加 prompt 或丢失下一轮', async t => {
  const f = fixture(t, 'agy')
  const update = update => f.send({ method:'session/update', params:{ sessionId:f.session, update } })
  await f.start('测试')
  update({ sessionUpdate:'tool_call', toolCallId:'cmd', kind:'execute', status:'in_progress',
    title:'make', rawInput:{ CommandLine:'make all', WaitMsBeforeAsync:10000 } })
  f.end()
  await until(() => f.thread().backgroundHolding)
  assert.equal(f.thread().background[0].awaited, true)
  update({ sessionUpdate:'tool_call_update', toolCallId:'cmd', status:'completed', rawOutput:{ output:'ok', exit_code:0 } })
  update({ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'构建完成' } })
  update({ sessionUpdate:'usage_update', used:100, size:10000 })
  await until(() => f.thread().messages.at(-1).text === '构建完成')
  assert.equal(f.thread().background, undefined)
  await delay(3000)
  await until(() => f.thread().status === 'completed')
  assert.equal(f.prompts.length, 1)
  await f.start('继续')
  f.end(2)
  await until(() => f.thread().status === 'completed')
  assert.equal(f.children.length, 1)
})

test('agy 在等待原生后台任务挂起期间，外部 helper（子智能体/等待命令）失败或完成立即通知主会话', async t => {
  const f = fixture(t, 'agy')
  const update = update => f.send({ method:'session/update', params:{ sessionId:f.session, update } })
  await f.start('并行任务')
  update({ sessionUpdate:'tool_call', toolCallId:'native-wait', kind:'execute', status:'in_progress',
    title:'long native task', rawInput:{ CommandLine:'sleep 60', WaitMsBeforeAsync:10000 } })
  const { taskId } = await f.run('run', process.execPath, '-e', 'setTimeout(()=>{console.error("helper boom");process.exitCode=2},250)')
  assert.ok(taskId)
  f.end()
  await until(() => f.thread().backgroundHolding)
  // Helper fails while native-wait is still running: agy must receive the failure prompt immediately.
  await until(() => f.prompts.length === 2)
  const wakeText = f.prompts[1].params.prompt.at(-1).text
  assert.match(wakeText, /"status":"failed"/)
  assert.match(wakeText, /helper boom/)
  // After handling the failure, agy resumes holding for the still-running native task.
  f.end(2)
  await until(() => f.thread().backgroundHolding)
  update({ sessionUpdate:'tool_call_update', toolCallId:'native-wait', status:'completed', rawOutput:{ output:'done', exit_code:0 } })
  update({ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'全部完成' } })
  update({ sessionUpdate:'usage_update', used:100, size:10000 })
  await until(() => f.thread().messages.at(-1).text === '全部完成')
  await delay(3000)
  await until(() => f.thread().status === 'completed')
})

test('agy 的原生定时任务可停止，不会等一个不存在的第二次提示响应', async t => {
  const f = fixture(t, 'agy')
  const turnId = await f.start('等待')
  f.send({ method:'session/update', params:{ sessionId:f.session, update:{ sessionUpdate:'tool_call',
    toolCallId:'alarm', kind:'other', title:'Running schedule', status:'in_progress' } } })
  f.end()
  await until(() => f.thread().backgroundHolding)
  assert.equal(f.thread().background[0].kind, 'background_task')
  f.request('cancel', { threadId:f.threadId, turnId })
  await until(() => f.thread().status === 'cancelled')
  assert.equal(f.requests.filter(r => r.method === 'session/cancel').length, 1)
  assert.equal(f.prompts.length, 1)
})

test('非原生 ACP 命令只接收原会话的终态并续跑一次', async t => {
  const f = fixture(t, 'cursor')
  const update = (sessionId, event) => f.send({ method:'session/update', params:{ sessionId, update:{ toolCallId:'c', ...event } } })
  await f.start('任务')
  update(f.session, { sessionUpdate:'tool_call', kind:'execute', status:'in_progress', title:'make check' })
  f.end()
  await until(() => f.thread().status === 'background')
  const done = { sessionUpdate:'tool_call_update', status:'completed', rawOutput:{ exitCode:0, output:'ok' } }
  update('another', done)
  await delay(30)
  assert.equal(f.prompts.length, 1)
  update(f.session, done)
  await until(() => f.prompts.length === 2)
  assert.match(f.prompts[1].params.prompt.at(-1).text, /ok/)
  f.end(2)
  await until(() => f.thread().status === 'completed')
})

test('解除等待保留命令输出，任务退出不再自动唤醒', async t => {
  const f = fixture(t)
  await f.start('保留')
  const { taskId } = await f.run('run', process.execPath, '-e', 'setTimeout(()=>console.log("retained"),1000)')
  assert.deepEqual(await f.run('release', taskId), { matched:[taskId], unmatched:[] })
  f.end()
  await until(() => f.thread().status === 'background')
  assert.equal(f.thread().backgroundWaiting, false)
  await until(() => f.thread().status === 'completed')
  assert.equal(f.thread().messages.at(-1).text.trim(), 'retained')
  assert.equal(f.prompts.length, 1)
})

test('停止实际的 FishWait 子进程，移除等待栏且不触发续跑', async t => {
  const f = fixture(t)
  const turnId = await f.start('取消')
  await f.run('run', process.execPath, '-e', 'console.log("started"); setTimeout(()=>{},15000)')
  f.end()
  await until(() => f.thread().backgroundWaiting && f.thread().messages.at(-1).text.includes('started'))
  f.request('stopBackground', { threadId:f.threadId, turnId })
  await until(() => f.thread().status === 'cancelled')
  assert.equal(f.thread().messages.at(-1).status, 'cancelled')
  assert.equal(f.thread().background, undefined)
  assert.equal(f.prompts.length, 1)
})

test('FishWait 批量标记已有的原生后台命令，未匹配 ID 不会创建任务', async t => {
  const f = fixture(t)
  await f.start('测试')
  const second = { ...f.command, command:'make verify', id:'second-command', processId:'second-process' }
  f.event('item/started', { item:f.command })
  f.event('item/started', { item:second })
  await until(() => f.thread().messages.length === 3)
  assert.deepEqual(await f.run('wait', f.command.processId, second.id, 'unknown'), {
    matched:[f.command.processId, second.id], unmatched:['unknown'],
  })
  assert.deepEqual(await f.run('release', second.id), { matched:[second.id], unmatched:[] })
  f.end()
  await until(() => f.thread().backgroundWaiting && f.thread().background.length === 1)
  assert.equal(f.thread().background.length, 1)
  assert.equal(f.thread().background[0].awaited, true)
  f.event('item/completed', { item:{ ...f.command, aggregatedOutput:'done', status:'completed' } })
  await until(() => f.prompts.length === 2)
  f.end(2)
  await until(() => f.thread().status === 'completed')
})

test('执行器在后台等待时断开，不重启 CLI 或重发初始提示', async t => {
  const f = fixture(t, 'codex', true, true)
  await f.start('任务')
  f.event('item/started', { item:f.command })
  f.end()
  await until(() => f.thread().status === 'background')
  assert.equal(f.request('snapshot').state.memoryStatus.hasPending, true)
  f.children[0].stdout.end()
  await until(() => f.thread().status === 'failed')
  assert.equal(f.request('snapshot').state.memoryStatus.hasPending, false)
  assert.equal(f.thread().background, undefined)
  assert.equal(f.children.length, 1)
  assert.equal(f.prompts.length, 1)
})

test('后台插件关闭时仅拒绝 stopBackground，不影响工具审批 answer 与 details 门控', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'fish-bg-gate-')))
  const directory = join(root, 'store'), repo = join(root, 'repo')
  mkdirSync(directory)
  mkdirSync(repo)
  let resolveApproval
  const runner = {
    inspect: () => ({ available: true }),
    notices: () => false,
    background: () => false,
    run(options) {
      return new Promise(resolve => {
        options.onEvent({ type: 'session', sessionId: 'sess-1' })
        options.approve({
          id: 'appr-1', title: '确认操作', detail: 'demo',
          options: [{ id: 'allow', label: '允许' }],
        }).then(choice => {
          resolveApproval(choice)
          resolve({ status: 'completed' })
        })
      })
    },
  }
  const approvalDone = new Promise(resolve => { resolveApproval = resolve })
  const workspace = openWorkspace({ directory, runner, detailsEnabled: () => false, protectedRoots: [] })
  t.after(async () => { await workspace.close(); await rm(root, { recursive: true, force: true }) })
  const send = (type, body = {}) => workspace.handle({ requestId: randomUUID(), type, ...body })
  const { projectId } = send('openProject', { path: repo })
  const { threadId } = send('createThread', { projectId, provider: 'codex' })
  assert.equal(send('snapshot').state.supportsWorktrees, false)
  assert.equal(send('listWorktrees').ok, false)
  send('saveDraft', { threadId, draft: '需要审批' })
  const { turnId } = send('startTurn', { threadId, inputId: randomUUID(), draft: '需要审批' })
  await until(() => send('snapshot').state.threads[0].approvals.length === 1)
  const approval = send('snapshot').state.threads[0].approvals[0]
  const approvalId = approval.id ?? approval.approvalId
  const stopBlocked = send('stopBackground', { threadId, turnId })
  assert.equal(stopBlocked.ok, false)
  assert.match(stopBlocked.error, /后台任务/)
  const answered = send('answer', { threadId, turnId, approvalId, optionId: approval.options[0].id })
  assert.equal(answered.ok, true, answered.error || JSON.stringify(approval))
  assert.equal(await approvalDone, 'allow')
})

test('后台最后一项无结果结束时只结算原轮一次且不启动 wake', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'fish-bg-zero-result-')))
  const database = openDatabase(root), {db,transaction} = database
  t.after(()=>{database.close(); return rm(root,{recursive:true,force:true})})
  const stat = statSync(root,{bigint:true})
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('project-zero','background test',root,String(stat.dev),String(stat.ino))
  db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('thread-zero','project-zero','codex','',?)").run(new Date().toISOString())
  db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt,startedAt) VALUES('turn-zero','thread-zero','input-zero','codex','background',?,?)")
    .run(new Date().toISOString(),new Date().toISOString())
  db.prepare("UPDATE thread SET turnId='turn-zero' WHERE id='thread-zero'").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('message-zero','thread-zero','turn-zero','assistant','','done','running')").run()
  const live = new Map(), finished = [], wakeStarts = []
  let queue
  const group = backgroundGroup(()=>queue.schedule())
  queue = backgroundQueue({db,transaction,live,runner:{background:()=>false},start:input=>{wakeStarts.push(input);return {afterCommit(){}}},push(){},notice(){},
    setStatus:db.prepare('UPDATE turn SET status=?,error=?,updatedAt=? WHERE id=?'),onFinish:(task,status)=>finished.push([task.turnId,status])})
  const task = {threadId:'thread-zero',turnId:'turn-zero',background:group,projectId:'project-zero'}
  group.observe({type:'step',id:'child-zero',backgroundKind:'task',status:'running'},'message-child',{title:'child'})
  assert.equal(queue.retain(task,{sessionId:'session-zero',provider:'codex',instanceId:'codex'}),true)
  group.observe({type:'step',id:'child-zero',backgroundKind:'task',status:'completed',discard:true},'message-child',{detail:'no model result'})
  await until(()=>finished.length===1)
  queue.schedule()
  await delay(20)
  assert.deepEqual(finished,[['turn-zero','completed']])
  assert.equal(wakeStarts.length,0)
  queue.shutdown()
})

test('wake 无法启动时结算已完成的原轮且不会重复回调', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'fish-bg-wake-fail-')))
  const database = openDatabase(root), {db,transaction} = database
  t.after(()=>{database.close(); return rm(root,{recursive:true,force:true})})
  const stat = statSync(root,{bigint:true})
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('project-wake-fail','background test',root,String(stat.dev),String(stat.ino))
  db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('thread-wake-fail','project-wake-fail','codex','',?)").run(new Date().toISOString())
  db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt,startedAt) VALUES('turn-wake-fail','thread-wake-fail','input-wake-fail','codex','background',?,?)")
    .run(new Date().toISOString(),new Date().toISOString())
  db.prepare("UPDATE thread SET turnId='turn-wake-fail' WHERE id='thread-wake-fail'").run()
  const live = new Map(), finished = [], wakeStarts = []
  let queue
  const group = backgroundGroup(()=>queue.schedule())
  queue = backgroundQueue({db,transaction,live,runner:{background:()=>false},start:input=>{wakeStarts.push(input);return {afterCommit(){}}},push(){},notice(){},
    setStatus:db.prepare('UPDATE turn SET status=?,error=?,updatedAt=? WHERE id=?'),onFinish:(task,status)=>finished.push([task.turnId,status])})
  const task = {threadId:'thread-wake-fail',turnId:'turn-wake-fail',background:group,projectId:'project-wake-fail'}
  group.observe({type:'step',id:'child-wake-fail',backgroundKind:'task',status:'running'},'message-child',{title:'child'})
  queue.retain(task,{sessionId:'session-wake-fail',provider:'codex',instanceId:'codex'})
  group.observe({type:'step',id:'child-wake-fail',backgroundKind:'task',status:'completed'},'message-child',{detail:'result ready'})
  await until(()=>finished.length===1)
  queue.schedule(); await delay(20)
  assert.deepEqual(finished,[['turn-wake-fail','completed']])
  assert.equal(wakeStarts.length,0)
  queue.shutdown()
})

test('wake 成功时原 retained turn 保持不可变并与 wake turn 分别完成', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'fish-bg-wake-success-')))
  const database = openDatabase(root), {db,transaction} = database
  t.after(()=>{database.close(); return rm(root,{recursive:true,force:true})})
  const stat = statSync(root,{bigint:true})
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('project-wake-success','background test',root,String(stat.dev),String(stat.ino))
  db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('thread-wake-success','project-wake-success','codex','',?)").run(new Date().toISOString())
  db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt,startedAt) VALUES('turn-wake-source','thread-wake-success','input-wake-source','codex','background',?,?)")
    .run(new Date().toISOString(),new Date().toISOString())
  db.prepare("UPDATE thread SET turnId='turn-wake-source' WHERE id='thread-wake-success'").run()
  const live = new Map(), finished = [], starts=[]
  let queue
  const group = backgroundGroup(()=>queue.schedule())
  queue = backgroundQueue({db,transaction,live,runner:{background:()=>true},start:input=>{
    starts.push(input)
    db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt,startedAt) VALUES('turn-wake-next','thread-wake-success','input-wake-next','codex','starting',?,?)")
      .run(new Date().toISOString(),new Date().toISOString())
    db.prepare("UPDATE thread SET turnId='turn-wake-next' WHERE id='thread-wake-success'").run()
    return {turnId:'turn-wake-next',afterCommit(){db.prepare("UPDATE turn SET status='completed' WHERE id='turn-wake-next'").run()}}
  },push(){},notice(){},setStatus:db.prepare('UPDATE turn SET status=?,error=?,updatedAt=? WHERE id=?'),
    onFinish:(task,status)=>finished.push([task.turnId,status])})
  const task={threadId:'thread-wake-success',turnId:'turn-wake-source',background:group,projectId:'project-wake-success',plan:{row:{id:null}}}
  group.observe({type:'step',id:'child-wake-success',backgroundKind:'task',status:'running'},'message-child',{title:'child'})
  queue.retain(task,{sessionId:'session-wake-success',provider:'codex',instanceId:'codex'})
  group.observe({type:'step',id:'child-wake-success',backgroundKind:'task',status:'completed'},'message-child',{detail:'ready'})
  await until(()=>db.prepare("SELECT status FROM turn WHERE id='turn-wake-next'").get()?.status==='completed')
  assert.equal(task.turnId,'turn-wake-source','retained task keeps its immutable original turn ID')
  assert.equal(db.prepare("SELECT status FROM turn WHERE id='turn-wake-source'").get().status,'completed')
  assert.equal(db.prepare("SELECT status FROM turn WHERE id='turn-wake-next'").get().status,'completed')
  assert.deepEqual(finished,[],'wake ownership means the source background does not settle the task a second time')
  assert.equal(starts.length,1)
  queue.shutdown()
})

test('evaluateWaitHealth 与 formatSilentHint 准确区分正常、静默告警、退出排空超时和心跳超时', () => {
  const cfg = { postExitDrainMs: 800, heartbeatTimeoutMs: 60000, silentWarnMs: 60000 }
  assert.deepEqual(evaluateWaitHealth({ now: 10000, lastHeartbeatAt: 5000, lastOutputAt: 5000 }, cfg),
    { action: 'ok', reason: null, silent: false, silentMs: 5000 })
  assert.deepEqual(evaluateWaitHealth({ now: 120000, lastHeartbeatAt: 115000, lastOutputAt: 1000 }, cfg),
    { action: 'ok', reason: null, silent: true, silentMs: 119000 })
  assert.equal(formatSilentHint(119000, 60000), '1m 无新输出')
  assert.equal(formatSilentHint(30000, 60000), '')
  assert.equal(evaluateWaitHealth({ now: 2000, lastHeartbeatAt: 1900, lastOutputAt: 1900, exitedAt: 1000 }, cfg).action, 'drain_timeout')
  assert.equal(evaluateWaitHealth({ now: 70000, lastHeartbeatAt: 5000, lastOutputAt: 5000 }, cfg).action, 'timeout')
})

test('FishWait 主进程退出但孙进程仍占着 stdout 管道时，经短排空宽限自动收口不卡死', async t => {
  const f = fixture(t, 'codex', true)
  const started = Date.now()
  let orphanPid = null
  t.after(() => {
    if (orphanPid) {
      try { process.kill(orphanPid, 'SIGKILL') } catch {}
    }
  })
  await f.start('验证退出排空')
  // Spawn a short-lived parent that launches a detached grandchild inheriting stdout (sleeping 15s) and immediately exits 0.
  const script = `
    const { spawn } = require('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      detached: true, windowsHide: true, stdio: ['ignore', process.stdout, process.stderr]
    });
    console.log('ORPHAN_PID=' + holder.pid);
    holder.unref();
    process.exit(0);
  `
  const reply = await f.run('run', process.execPath, '-e', script)
  assert.ok(reply.taskId)
  f.end()
  await until(() => f.prompts.length === 2)
  const elapsed = Date.now() - started
  assert.ok(elapsed < 5000, `expected post-exit drain to finish well under 5s, got ${elapsed}ms`)
  const continuationText = f.prompts[1].params.input[0].text
  const match = continuationText.match(/ORPHAN_PID=(\d+)/)
  if (match) orphanPid = Number(match[1])
  assert.match(continuationText, /"exitCode":0/)
  assert.match(continuationText, /主进程已退出/)
})

test('waitBridge 看门狗：保活心跳触发静默提示，心跳中断自动失败收口', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fish-wait-watchdog-')))
  const tool = buildWorkWait(root)
  const events = []
  const group = backgroundGroup(() => {})
  const bridge = await waitBridge(tool, {
    limits: { heartbeatTimeoutMs: 240, silentWarnMs: 70 },
  })
  t.after(async () => {
    bridge.close()
    await rm(root, { recursive: true, force: true, maxRetries: 6 })
  })
  const controller = new AbortController()
  bridge.bind({
    signal: controller.signal,
    background: group,
    onEvent(event) {
      events.push(event)
      group.observe(event, event.id, event)
    },
  }, [])

  const socket = connectTool(bridge.environment.CHONKYFISH_WAIT_SOCKET)
  t.after(() => socket.destroy())
  let incoming = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => { incoming += chunk })
  await new Promise(resolve => socket.once('connect', resolve))
  socket.write(JSON.stringify({ command: 'slow-build' }) + '\n')
  await until(() => incoming.includes('taskId'))

  // Send heartbeats with no output -> stays alive past heartbeatTimeoutMs and reports silent progress
  for (let i = 0; i < 4; i++) {
    await delay(80)
    socket.write(JSON.stringify({ heartbeat: true }) + '\n')
  }
  assert.ok(events.some(e => e.status === 'running' && typeof e.progress === 'string' && e.progress.includes('无新输出')))
  assert.ok(!events.some(e => e.status === 'failed'), 'heartbeats must keep job alive')

  // Stop sending heartbeats -> watchdog times out and marks job failed
  await until(() => events.some(e => e.status === 'failed'))
  const failed = events.find(e => e.status === 'failed')
  assert.match(failed.detail, /心跳超时/)
})

test('监控算法：进度分类过滤噪声，3/5/10/20 分钟精确计时不漂移，退避封顶且提示词脱敏有界', () => {
  const limits = DESKTOP.work.background.monitor
  assert.equal(classifyProgressUpdate({ kind: 'command', event: { silentHint: true, progress: '2m 无新输出' }, output: 'x', prevOutput: 'x' }).progressed, false)
  assert.equal(classifyProgressUpdate({ kind: 'command', event: { outputSeq: 1 }, output: 'same', prevOutput: 'same', prevOutputSeq: 1 }).progressed, false)
  assert.equal(classifyProgressUpdate({ kind: 'command', event: { outputSeq: 2 }, output: 'same', prevOutput: 'same', prevOutputSeq: 1 }).progressed, true)
  assert.equal(classifyProgressUpdate({ kind: 'command', event: { output: 'line1\nline2\n' }, output: 'line1\nline2\n', prevOutput: 'line1\n' }).summary, 'line2')
  assert.equal(classifyProgressUpdate({ kind: 'subagent', event: { message: { role: 'user', text: 'prompt' } } }).progressed, false)
  assert.equal(classifyProgressUpdate({ kind: 'subagent', event: { message: { role: 'step', kind: 'steer', id: 'st1', status: 'running', summary: '等待送达回执' } } }).progressed, false)
  assert.equal(classifyProgressUpdate({ kind: 'subagent', event: { nativeSessionId: 's1' } }).progressed, false)
  const subStep = classifyProgressUpdate({ kind: 'subagent', event: { message: { role: 'step', id: 's1', status: 'running', title: 'Read', summary: 'a.js' } } })
  assert.equal(subStep.progressed, true)
  assert.equal(classifyProgressUpdate({ kind: 'subagent', event: { message: { role: 'step', id: 's1', status: 'running', title: 'Read', summary: 'a.js' } }, prevSignal: subStep.signal }).progressed, false)
  assert.equal(classifyProgressUpdate({ kind: 'subagent', event: { message: { role: 'step', id: 's1', status: 'completed', title: 'Read', summary: 'a.js' } }, prevSignal: subStep.signal }).progressed, true)

  assert.equal(monitorRetryDelayMs(0, limits), 0)
  assert.equal(monitorRetryDelayMs(1, limits), 15_000)
  assert.equal(monitorRetryDelayMs(2, limits), 30_000)
  assert.equal(monitorRetryDelayMs(3, limits), 60_000)
  assert.equal(monitorRetryDelayMs(4, limits), 120_000)
  assert.equal(monitorRetryDelayMs(5, limits), 180_000)
  assert.equal(monitorRetryDelayMs(9, limits), 180_000)

  const t0 = 1_000_000
  const item = (overrides = {}) => ({
    key: 'w:0:a', id: 'm1', kind: 'subagent', label: 'worker', awaited: true,
    startedAt: t0, lastProgressAt: t0, progressSeq: 0, stallNotifiedSeq: -1,
    agentId: 'agt_' + 'a'.repeat(32), provider: 'codex', model: 'm',
    processId: 'secret-pid', lastRealProgress: 'started', output: 'line-a\n' + 'x'.repeat(2000),
    ...overrides,
  })
  // Non-awaited item ignored
  assert.equal(evaluateBackgroundMonitor({ now: t0 + 600_000, originAt: t0, lastCheckAt: t0, items: [item({ kind: 'command', awaited: false })] }, limits).active, false)
  // At 3m: local check only, next deadline is exact 5m (not 6m)
  const at3m = evaluateBackgroundMonitor({ now: t0 + 180_000, originAt: t0, lastCheckAt: t0, items: [item()] }, limits)
  assert.equal(at3m.localCheckDue, true)
  assert.equal(at3m.wakeDue, false)
  assert.equal(at3m.nextDeadlineAt, t0 + 300_000)
  // At 5m: stall fires once, next deadline is exact 6m (next 3m check after 3m -> 6m)
  const at5m = evaluateBackgroundMonitor({ now: t0 + 300_000, originAt: t0, lastCheckAt: t0 + 180_000, items: [item()] }, limits)
  assert.equal(at5m.wakeDue, true)
  assert.deepEqual(at5m.reasons, ['stalled'])
  assert.deepEqual(at5m.stalledKeys, ['w:0:a'])
  assert.equal(at5m.nextDeadlineAt, t0 + 360_000)
  // After stall notified at same progressSeq, 8m does not repeat stall
  const at8m = evaluateBackgroundMonitor({ now: t0 + 480_000, originAt: t0, lastCheckAt: t0 + 300_000, items: [item({ stallNotifiedSeq: 0 })] }, limits)
  assert.equal(at8m.wakeDue, false)
  assert.equal(at8m.localCheckDue, true)
  assert.equal(at8m.nextDeadlineAt, t0 + 600_000)
  // Same-instant 5m stall + 10m review merges into one wake
  const merged = evaluateBackgroundMonitor({ now: t0 + 600_000, originAt: t0, lastCheckAt: t0 + 480_000, reviewCount: 0, items: [item({ lastProgressAt: t0 + 300_000, progressSeq: 1, stallNotifiedSeq: 0 })] }, limits)
  assert.deepEqual(merged.reasons, ['stalled', 'review'])
  assert.equal(merged.dueReviewCount, 1)
  assert.equal(merged.nextDeadlineAt, t0 + 660_000)
  // Prompt carries non-completion/non-user framing, agentId, bounded output, no processId
  const text = monitorPrompt({ reasons: merged.reasons, elapsedMs: merged.elapsedMs, reviewCount: 1, items: merged.items, limits })
  assert.ok(text.length <= limits.maxPromptChars)
  assert.match(text, /NOT a completion result and NOT user input/)
  assert.match(text, /read\/send\/stop/)
  assert.match(text, /Delegation review #1/)
  assert.match(text, new RegExp('agt_' + 'a'.repeat(32)))
  assert.ok(!text.includes('secret-pid'))
})

test('可控时钟端到端：3m本地检查、5m无进展唤醒不重复骚扰、进展恢复重计时、10m与20m复盘不中断正常任务且不污染用户消息/草稿', async t => {
  const clock = createFakeClock()
  const events = []
  const f = fixture(t, 'codex', true, false, undefined, { clock, trackProcesses: true, onMonitorEvent: e => events.push(e) })
  await f.start('长任务')
  f.event('item/started', { item: f.command })
  await until(() => f.thread().messages.length === 2)
  assert.deepEqual((await f.run('wait', f.command.processId)).unmatched, [])
  f.end()
  await until(() => f.thread().status === 'background' && f.thread().backgroundWaiting)
  f.request('saveDraft', { threadId: f.threadId, draft: '保留草稿', model: 'next-model' })

  // 3m: local check only, zero model wakes
  await clock.advanceBy(3 * 60_000)
  assert.equal(events.filter(e => e.type === 'check').length, 1)
  assert.equal(events.filter(e => e.type === 'wake').length, 0)
  assert.equal(f.prompts.length, 1)

  // 5m (exact, +2m): stall wake fires once
  await clock.advanceBy(2 * 60_000)
  assert.equal(f.prompts.length, 2)
  assert.equal(events.filter(e => e.type === 'wake').length, 1)
  assert.deepEqual(events.find(e => e.type === 'wake').reasons, ['stalled'])
  assert.match(f.prompts[1].params.input[0].text, /Stall check/)
  assert.equal(f.prompts[1].params.threadId, f.session)
  f.end(2)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // 8m (+3m): local check fires, no duplicate stall wake
  await clock.advanceBy(3 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake').length, 1)
  assert.equal(f.prompts.length, 2)

  // 9m (+1m): real progress arrives, re-arming a fresh 5m stall timer (next stall at 14m)
  await clock.advanceBy(1 * 60_000)
  f.event('item/commandExecution/outputDelta', { itemId: f.command.id, delta: 'making progress\n' })
  await until(() => f.thread().messages.at(-1).text.includes('making progress'))

  // 10m (+1m): cumulative delegation review fires even though task is healthy
  await clock.advanceBy(1 * 60_000)
  assert.equal(f.prompts.length, 3)
  assert.deepEqual(events.filter(e => e.type === 'wake').at(-1).reasons, ['review'])
  assert.match(f.prompts[2].params.input[0].text, /Delegation review #1/)
  f.end(3)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // 14m (+4m, 5m after progress at 9m): stall re-arms and fires cleanly
  await clock.advanceBy(4 * 60_000)
  assert.equal(f.prompts.length, 4)
  assert.deepEqual(events.filter(e => e.type === 'wake').at(-1).reasons, ['stalled'])
  f.end(4)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // Keep task progressing to 20m -> review #2 fires at exact 20m without stalling
  await clock.advanceBy(3 * 60_000)
  await delay(DESKTOP.work.pushDelayMs + 20)
  f.event('item/commandExecution/outputDelta', { itemId: f.command.id, delta: 'still healthy\n' })
  await until(() => f.thread().messages.at(-1).text.includes('still healthy'))
  await clock.advanceBy(3 * 60_000)
  assert.equal(f.prompts.length, 5)
  assert.deepEqual(events.filter(e => e.type === 'wake').at(-1).reasons, ['review'])
  assert.match(f.prompts[4].params.input[0].text, /Delegation review #2/)
  assert.equal(f.thread().draft, '保留草稿')
  assert.equal(f.thread().model, 'next-model')
  assert.equal(f.thread().messages.filter(m => m.role === 'user').length, 1)
  assert.equal(f.children.length, 1)
  f.end(5)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // Real completion clears monitor; advancing further emits zero extra wakes
  f.event('item/completed', { item: { ...f.command, aggregatedOutput: 'done', exitCode: 0, status: 'completed' } })
  await until(() => f.prompts.length === 6)
  f.end(6)
  await until(() => f.thread().status === 'completed' && !f.thread().background)
  await clock.advanceBy(15 * 60_000)
  assert.equal(f.prompts.length, 6)
})

test('FishWait 心跳和静默提示不重置进度，5 分钟准时唤醒；同时到达 5m+10m 合并为一次唤醒', async t => {
  const clock = createFakeClock()
  const events = []
  const f = fixture(t, 'codex', true, false, undefined, { clock, trackProcesses: true, onMonitorEvent: e => events.push(e) })
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fish-wait-silent-')))
  const tool = buildWorkWait(root)
  const group = backgroundGroup(() => {}, { clock })
  const bridge = await waitBridge(tool, {
    clock,
    limits: { heartbeatTimeoutMs: 600_000, silentWarnMs: 60_000 },
  })
  t.after(async () => {
    bridge.close()
    await rm(root, { recursive: true, force: true, maxRetries: 6 })
  })
  const controller = new AbortController()
  const emitted = []
  bridge.bind({
    signal: controller.signal,
    background: group,
    onEvent(event) {
      emitted.push(event)
      group.observe(event, event.id, event)
    },
  }, [])
  const socket = connectTool(bridge.environment.CHONKYFISH_WAIT_SOCKET)
  t.after(() => socket.destroy())
  let incoming = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => { incoming += chunk })
  await new Promise(resolve => socket.once('connect', resolve))
  socket.write(JSON.stringify({ command: 'silent-job' }) + '\n')
  await until(() => incoming.includes('taskId'))
  const item = [...group.items.values()][0]
  const initialProgressAt = item.lastProgressAt

  // Simulate heartbeat + silentHint emitted at 1m and 2m
  socket.write(JSON.stringify({ heartbeat: true }) + '\n')
  await delay(20)
  group.observe({ type: 'step', id: item.nativeId, helper: true, awaited: true, backgroundKind: 'command',
    status: 'running', progress: '2m 无新输出', silentHint: true }, item.id, { summary: 'silent-job', detail: '' })
  assert.equal(item.lastProgressAt, initialProgressAt)
  assert.equal(item.progressSeq, 0)

  // Real output increments outputSeq and updates progress
  socket.write(JSON.stringify({ output: 'hello\n' }) + '\n')
  await until(() => emitted.some(e => e.outputSeq === 1))
  assert.equal(item.outputSeq, 1)
  assert.ok(item.progressSeq >= 1)

  // End-to-end 5m + 10m merge check via fixture clock
  await f.start('合并测试')
  f.event('item/started', { item: f.command })
  await until(() => f.thread().messages.length === 2)
  assert.deepEqual((await f.run('wait', f.command.processId)).unmatched, [])
  f.end()
  await until(() => f.thread().backgroundWaiting)
  await clock.advanceBy(4 * 60_000)
  f.event('item/commandExecution/outputDelta', { itemId: f.command.id, delta: 'p1\n' })
  await until(() => f.thread().messages.at(-1).text.includes('p1'))
  await delay(DESKTOP.work.pushDelayMs + 20)
  await clock.advanceBy(1 * 60_000)
  f.event('item/commandExecution/outputDelta', { itemId: f.command.id, delta: 'p2\n' })
  await until(() => f.thread().messages.at(-1).text.includes('p2'))
  // Last progress at 5m -> next stall hits at 10m, exact same moment as 10m review
  await clock.advanceBy(5 * 60_000)
  const wakes = events.filter(e => e.type === 'wake')
  assert.equal(wakes.length, 1)
  assert.deepEqual(wakes[0].reasons, ['stalled', 'review'])
  assert.equal(f.prompts.length, 2)
  f.end(2)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)
})

test('跨轮次累计耗时按任务起点计算 10m/20m，全部完成后新任务重新计时', async t => {
  const clock = createFakeClock()
  const events = []
  const f = fixture(t, 'codex', true, false, undefined, { clock, trackProcesses: true, onMonitorEvent: e => events.push(e) })
  await f.start('任务起点')
  f.event('item/started', { item: { ...f.command, id: 'cmd-a', processId: 'p-a' } })
  await until(() => f.thread().messages.length === 2)
  assert.deepEqual((await f.run('wait', 'p-a')).unmatched, [])
  f.end()
  await until(() => f.thread().backgroundWaiting)

  // At 4m, cmd-a completes and triggers turn 2 which spawns cmd-b
  await clock.advanceBy(4 * 60_000)
  f.event('item/completed', { item: { ...f.command, id: 'cmd-a', processId: 'p-a', status: 'completed', aggregatedOutput: 'A ok' } })
  await until(() => f.prompts.length === 2)
  f.event('item/started', { item: { ...f.command, id: 'cmd-b', processId: 'p-b' } }, 'turn2')
  await until(() => f.thread().messages.length === 3)
  assert.deepEqual((await f.run('wait', 'p-b')).unmatched, [])
  f.end(2)
  await until(() => f.thread().backgroundWaiting)

  // At T0+8m (only 4m into cmd-b), no review yet
  await clock.advanceBy(4 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake').length, 0)

  // At T0+9m (5m into cmd-b), stall fires at 9m
  await clock.advanceBy(1 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake').length, 1)
  assert.deepEqual(events.at(-1).reasons, ['stalled'])
  f.end(3)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // At T0+10m (only 6m into cmd-b), review #1 fires at exact T0+10m!
  await clock.advanceBy(1 * 60_000)
  const wakes = events.filter(e => e.type === 'wake')
  assert.equal(wakes.length, 2)
  assert.deepEqual(wakes[1].reasons, ['review'])
  assert.equal(wakes[1].reviewCount, 1)
  f.end(4)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // Finish cmd-b completely -> episode resets; a new task starts a fresh 10m clock
  f.event('item/completed', { item: { ...f.command, id: 'cmd-b', processId: 'p-b', status: 'completed', aggregatedOutput: 'B ok' } }, 'turn2')
  await until(() => f.prompts.length === 5)
  f.end(5)
  await until(() => f.thread().status === 'completed' && !f.thread().background)

  await f.start('全新任务')
  f.event('item/started', { item: { ...f.command, id: 'cmd-c', processId: 'p-c' } }, 'turn6')
  await until(() => f.thread().messages.length === 5)
  assert.deepEqual((await f.run('wait', 'p-c')).unmatched, [])
  f.end(6)
  await until(() => f.thread().backgroundWaiting)
  await clock.advanceBy(4 * 60_000)
  await delay(DESKTOP.work.pushDelayMs + 20)
  f.event('item/commandExecution/outputDelta', { itemId: 'cmd-c', delta: 'ok\n' }, 'turn6')
  await until(() => f.thread().messages.at(-1).text.includes('ok'))
  await clock.advanceBy(4 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake' && e.reasons.includes('review')).length, 1, 'fresh task must not trigger review early')
  // Stall fires at T_c+9m (5m after ok\n at T_c+4m), complete it so review #2 fires at exact T_c+10m
  await clock.advanceBy(1 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake' && e.reasons.includes('stalled')).length, 2)
  f.end(7)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)
  await clock.advanceBy(1 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake' && e.reasons.includes('review')).length, 2)
  f.end(8)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)
})

test('正在执行的协调者、待发消息或审批期间不抢占不退避，空闲后立即补发；失败退避保留后台任务', async t => {
  const clock = createFakeClock()
  const events = []
  let failWake = false
  let disableBg = false
  const f = fixture(t, 'codex', true, false, undefined, {
    clock,
    onMonitorEvent: e => events.push(e),
    executorHooks: {
      background: () => !disableBg,
      beforeRun(runOptions) {
        if (runOptions.monitorWake && failWake) {
          return { status: 'failed', error: 'transient model error', protocolTurnEnded: true }
        }
      },
    },
  })
  await f.start('前台优先')
  f.event('item/started', { item: f.command })
  await until(() => f.thread().messages.length === 2)
  assert.deepEqual((await f.run('wait', f.command.processId)).unmatched, [])
  f.end()
  await until(() => f.thread().backgroundWaiting)

  // Start a foreground turn at 4m that stays busy through 5m
  await clock.advanceBy(4 * 60_000)
  await f.start('用户正在对话')
  await clock.advanceBy(2 * 60_000)
  assert.equal(f.prompts.length, 2, 'active foreground coordinator must not be preempted')
  assert.equal(events.filter(e => e.type === 'backoff').length, 0)
  // Foreground finishes -> deferred stall wake fires immediately
  f.end(2)
  await until(() => f.prompts.length === 3)
  assert.deepEqual(events.filter(e => e.type === 'wake').at(-1).reasons, ['stalled'])
  f.end(3)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // Test synchronous wake failure backoff (runner.background false at 10m) without hurting active task
  disableBg = true
  await clock.advanceBy(4 * 60_000)
  assert.equal(f.thread().backgroundWaiting, true)
  assert.equal(events.filter(e => e.type === 'backoff').length, 1)
  assert.equal(events.at(-1).nextRetryAt, clock.now() + 15_000)
  // Re-enable before retry -> recovers at +15s; then simulate protocolTurnEnded failure
  disableBg = false
  failWake = true
  await clock.advanceBy(15_000)
  await until(() => events.filter(e => e.type === 'backoff').length === 2)
  assert.equal(f.thread().backgroundWaiting, true, 'transient monitor wake failure must keep background task alive')
  assert.equal(f.children.length, 1, 'parked CLI must remain reusable')
  // Next backoff is 30s
  assert.equal(events.at(-1).nextRetryAt, clock.now() + 30_000)
  failWake = false
  await clock.advanceBy(30_000)
  await until(() => f.prompts.length === 4)
  assert.deepEqual(events.filter(e => e.type === 'wake').at(-1).reasons, ['review'])
  f.end(4)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // Queue a user follow-up while a turn is running -> no monitor preemption
  await f.start('队列优先')
  f.request('saveDraft', { threadId: f.threadId, draft: '等待排队' })
  f.request('followUp', { threadId: f.threadId, turnId: f.thread().turnId, inputId: randomUUID(), draft: '等待排队', mode: 'queue' })
  assert.equal(f.prompts.length, 5)
  f.end(5)
  await until(() => f.prompts.length === 6)
  f.end(6)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)
})

test('agy 原生 holding 支持 3m 本地检查、5m/10m 巡检、回复中/提问中安全延后，取消后彻底清理', async t => {
  const clock = createFakeClock()
  const events = []
  const f = fixture(t, 'agy', true, false, undefined, { clock, onMonitorEvent: e => events.push(e) })
  const update = payload => f.send({ method: 'session/update', params: { sessionId: f.session, update: payload } })
  await f.start('原生定时与命令')
  update({ sessionUpdate: 'tool_call', toolCallId: 'alarm', kind: 'other', title: 'Running schedule', status: 'in_progress' })
  f.end()
  await until(() => f.thread().backgroundHolding)

  // 3m local check only
  await clock.advanceBy(3 * 60_000)
  assert.equal(events.filter(e => e.type === 'check').length, 1)
  assert.equal(f.prompts.length, 1)

  // Simulate active native reply right before 5m -> monitor defers without sending prompt
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在输出' } })
  await settleAsync()
  await clock.advanceBy(2 * 60_000)
  assert.equal(f.prompts.length, 1, 'must not interrupt active native reply in holding')

  // usage_update closes native reply -> deferred 5m stall wake delivers immediately
  update({ sessionUpdate: 'usage_update', used: 50, size: 10000 })
  await until(() => f.prompts.length === 2)
  assert.match(f.prompts[1].params.prompt.at(-1).text, /Stall check/)
  assert.equal(events.filter(e => e.type === 'wake' && e.mode === 'holding').length, 1)
  f.end(2)
  await until(() => f.thread().backgroundHolding)

  // At 9m50s open an elicitation question -> 10m review must defer until answered
  await clock.advanceBy(4 * 60_000 + 50_000)
  f.send({
    jsonrpc: '2.0', id: 901, method: 'elicitation/create',
    params: {
      sessionId: f.session, mode: 'form', message: '确认?',
      requestedSchema: { type: 'object', properties: { ok: { type: 'boolean', title: '继续' } } },
    },
  })
  await until(() => f.thread().approvals.length === 1)
  await clock.advanceBy(20_000)
  assert.equal(f.prompts.length, 2, 'must not inject monitor prompt while waiting for user answer')

  const approval = f.thread().approvals[0]
  f.request('answerQuestions', { threadId: f.threadId, turnId: f.thread().turnId, approvalId: approval.id, answers: [[0]] })
  await until(() => f.prompts.length === 3)
  assert.match(f.prompts[2].params.prompt.at(-1).text, /Delegation review #1/)
  f.end(3)
  await until(() => f.thread().backgroundHolding)

  // Cancel holding -> cleans up timer, zero wakes after advancing 20m
  f.request('cancel', { threadId: f.threadId, turnId: f.thread().turnId })
  await until(() => f.thread().status === 'cancelled')
  await clock.advanceBy(20 * 60_000)
  assert.equal(f.prompts.length, 3)
})

test('多任务并发、多会话隔离、完成竞态、断连与 stopBackground 清理', async t => {
  const clock = createFakeClock()
  const events = []
  let failThreadId = null
  const f = fixture(t, 'codex', true, false, undefined, {
    clock,
    trackProcesses: true,
    reportEnabled: true,
    onMonitorEvent: e => events.push(e),
    executorHooks: {
      beforeRun(runOptions) {
        if (runOptions.monitorWake && runOptions.threadId === failThreadId) {
          return { status: 'failed', error: 'thread1 backoff', protocolTurnEnded: true }
        }
      },
    },
  })
  const thread2 = f.request('createThread', { projectId: f.thread().projectId, provider: 'codex' }).threadId
  await f.start('会话1')
  f.event('item/started', { item: { ...f.command, id: 't1-a', processId: 'p1a' } })
  f.event('item/started', { item: { ...f.command, id: 't1-b', processId: 'p1b' } })
  await until(() => f.thread().messages.length === 3)
  assert.deepEqual((await f.run('wait', 'p1a', 'p1b')).unmatched, [])
  f.end()
  await until(() => f.thread().backgroundWaiting)

  // Put thread1 in backoff at 5m, verify thread2 still wakes on schedule
  failThreadId = f.threadId
  await f.start('会话2', thread2)
  f.eventOn(1, 'item/started', { item: { ...f.command, id: 't2-a', processId: 'p2a' } }, 'turn1')
  await until(() => f.thread(thread2).messages.length === 2)
  assert.deepEqual((await f.run('wait', 'p2a')).unmatched, [])
  f.endOn(1, 1)
  await until(() => f.thread(thread2).backgroundWaiting)

  // Progress t1-b at 3m so only t1-a stalls at 5m on thread1
  await clock.advanceBy(3 * 60_000)
  f.eventOn(0, 'item/commandExecution/outputDelta', { itemId: 't1-b', delta: 'alive\n' })
  await until(() => f.thread().messages.at(-1).text.includes('alive'))

  await clock.advanceBy(2 * 60_000)
  assert.ok(events.some(e => e.type === 'backoff' && e.threadId === f.threadId))
  assert.ok(events.some(e => e.type === 'wake' && e.threadId === thread2))
  assert.equal(f.thread().backgroundWaiting, true)

  // Finish thread2's monitor wake turn before stopping thread2's background task
  f.endOn(1, 2)
  await until(() => f.thread(thread2).status === 'completed' && f.thread(thread2).backgroundWaiting)

  // Clean up thread2 via stopBackground -> clears thread2's background without reopening completed wake turn
  const t2TurnId = f.thread(thread2).turnId
  f.request('stopBackground', { threadId: thread2, turnId: t2TurnId })
  await until(() => !f.thread(thread2).background && !f.thread(thread2).backgroundWaiting)
  assert.equal(f.thread(thread2).messages.find(m => m.role === 'step')?.status, 'cancelled')

  // Disconnect thread1 CLI -> cleans up monitor, zero wakes after 20m
  f.children[0].stdout.end()
  await until(() => !f.thread().background && !f.thread().backgroundWaiting)
  assert.equal(f.thread().status, 'failed')
  const wakesBefore = events.filter(e => e.type === 'wake').length
  await clock.advanceBy(20 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake').length, wakesBefore)
})

test('完成竞态与 FishAgent 子智能体巡检：完成优先不重复唤醒、唤醒中完成延迟投递一次、子智能体携带 agentId', async t => {
  const clock = createFakeClock()
  const events = []
  let childSend
  const f = fixture(t, 'codex', true, false, env => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), pid: process.pid })
    childSend = msg => child.stdout.write(JSON.stringify(msg) + '\n')
    createInterface({ input: child.stdin }).on('line', line => {
      const req = JSON.parse(line)
      const reply = result => childSend({ id: req.id, result })
      if (req.method === 'initialize') reply({ userAgent: 'test' })
      if (req.method === 'thread/start') reply({ thread: { id: 'child-session' }, model: 'm' })
      if (req.method === 'turn/start') reply({ turn: { id: 'child-turn' } })
    })
    return { child, async close() { child.stdin.end(); child.stdout.end() } }
  }, { clock, trackProcesses: true, onMonitorEvent: e => events.push(e) })

  const call = async (command, payload) => JSON.parse((await promisify(execFile)(process.execPath,
    [f.env().CHONKYFISH_AGENT, command, JSON.stringify(payload)], { env: f.env() })).stdout)

  await f.start('子任务检查')
  const { agentId } = await call('spawn', { provider: 'codex', prompt: '慢任务' })
  await until(() => f.thread().messages.some(m => m.role === 'agent'))
  f.event('item/started', { item: { ...f.command, id: 'race-a', processId: 'race-pa' } })
  await until(() => f.thread().messages.some(m => m.role === 'step'))
  assert.deepEqual((await f.run('wait', 'race-pa')).unmatched, [])
  f.end()
  await until(() => f.thread().backgroundWaiting)

  // At 5m, stall wake prompt carries exact agentId for read/send/stop
  await clock.advanceBy(5 * 60_000)
  assert.equal(f.prompts.length, 2)
  assert.match(f.prompts[1].params.input[0].text, new RegExp(agentId))
  assert.equal(events.filter(e => e.type === 'wake').length, 1)

  // Race B: detached subagent completes WHILE monitor wake turn2 is actively running -> held until turn2 finishes, then delivered once
  childSend({ method: 'item/completed', params: { threadId: 'child-session', turnId: 'child-turn', item: { type: 'agentMessage', id: 'c-msg', text: '子任务结果' } } })
  childSend({ method: 'turn/completed', params: { threadId: 'child-session', turn: { id: 'child-turn', status: 'completed' } } })
  await until(() => f.thread().messages.some(m => m.role === 'agent' && m.status === 'completed'))
  await settleAsync()
  assert.equal(f.prompts.length, 2, 'completion during active monitor wake must not preempt turn2')
  f.end(2)
  await until(() => f.prompts.length === 3)
  assert.match(f.prompts[2].params.input[0].text, /Background work finished/)
  assert.match(f.prompts[2].params.input[0].text, /子任务结果/)
  f.end(3)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // Race A: remaining command completes right before next review tick (at 10m) -> completion prompt wins, no duplicate monitor wake
  f.event('item/completed', { item: { ...f.command, id: 'race-a', processId: 'race-pa', status: 'completed', aggregatedOutput: 'race-a ok' } })
  await until(() => f.prompts.length === 4)
  assert.match(f.prompts[3].params.input[0].text, /race-a ok/)
  await clock.advanceBy(10 * 60_000)
  assert.equal(events.filter(e => e.type === 'wake').length, 1)
  f.end(4)
  await until(() => f.thread().status === 'completed' && !f.thread().background)
})

test('监控唤醒期间停止最后一项旧后台任务不重复触发 onFinish 或 companion 汇报，且已收尾会话不被唤醒', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fish-bg-mon-stop-')))
  const database = openDatabase(root), { db, transaction } = database
  t.after(() => { database.close(); return rm(root, { recursive: true, force: true }) })
  const stat = statSync(root, { bigint: true })
  const clock = createFakeClock()
  const ts = new Date(clock.now()).toISOString()
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p-mon', 'mon', root, String(stat.dev), String(stat.ino))
  db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('th-mon','p-mon','codex','',?)").run(ts)
  db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt,startedAt,source) VALUES('turn-orig','th-mon','in-orig','codex','background',?,?,'companion')").run(ts, ts)
  db.prepare("UPDATE thread SET turnId='turn-orig' WHERE id='th-mon'").run()
  const live = new Map(), finished = [], reports = [], wakes = []
  let queue
  const group = backgroundGroup(() => queue.schedule(), { clock })
  queue = backgroundQueue({
    db, transaction, live, clock,
    runner: { background: () => true },
    start(input, isWake, identity) {
      wakes.push({ input, isWake, identity })
      db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt,startedAt,source) VALUES('turn-wake','th-mon',?,'codex','running',?,?,'companion')").run(input.inputId, ts, ts)
      db.prepare("UPDATE thread SET turnId='turn-wake' WHERE id='th-mon'").run()
      return { turnId: 'turn-wake', afterCommit() {} }
    },
    push() {}, notice() {},
    setStatus: db.prepare('UPDATE turn SET status=?,error=?,updatedAt=? WHERE id=?'),
    onFinish: (task, status) => finished.push([task.turnId, status]),
    onReportEvent: event => reports.push(event),
    turnSource: () => 'companion',
  })
  const origTask = { threadId: 'th-mon', turnId: 'turn-orig', background: group, projectId: 'p-mon', source: 'companion', plan: { row: { id: null } } }
  group.observe({ type: 'agent', agentId: 'agt_1', name: 'worker', status: 'running', helper: true, awaited: true }, 'm-agt', {})
  queue.retain(origTask, { sessionId: 'sess-1', provider: 'codex', instanceId: 'codex' })
  await clock.advanceBy(5 * 60_000)
  assert.equal(wakes.length, 1)
  assert.equal(wakes[0].identity.monitor, true)
  // Stop the last item belonging to turn-orig while thread.turnId is now turn-wake
  group.observe({ type: 'agent', agentId: 'agt_1', name: 'worker', status: 'cancelled', helper: true, awaited: true }, 'm-agt', {})
  await settleAsync()
  assert.deepEqual(finished, [], 'stopping old retained item during a newer wake turn must not duplicate onFinish')
  assert.deepEqual(reports, [], 'stopping old retained item during a newer wake turn must not duplicate companion report')

  // Settled thread must never be woken by monitor
  db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt,settledAt) VALUES('th-settled','p-mon','codex','',?,?)").run(ts, ts)
  db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt,startedAt,source) VALUES('turn-settled','th-settled','in-settled','codex','background',?,?,'workbench')").run(ts, ts)
  db.prepare("UPDATE thread SET turnId='turn-settled' WHERE id='th-settled'").run()
  const settledGroup = backgroundGroup(() => queue.schedule(), { clock })
  settledGroup.observe({ type: 'agent', agentId: 'agt_2', name: 'settled-worker', status: 'running', helper: true, awaited: true }, 'm-settled', {})
  queue.retain({ threadId: 'th-settled', turnId: 'turn-settled', background: settledGroup, projectId: 'p-mon', source: 'workbench', plan: { row: { id: null } } },
    { sessionId: 'sess-2', provider: 'codex', instanceId: 'codex' })
  await clock.advanceBy(15 * 60_000)
  assert.equal(wakes.length, 1, 'settled thread must never receive monitor wake')

  queue.shutdown()
  assert.equal(clock.pendingCount(), 0)
})

test('workspace.close 清理全部监控定时器，关闭后推进 20m 不触发任何唤醒', async t => {
  const clock = createFakeClock()
  const events = []
  const f = fixture(t, 'codex', true, false, undefined, { clock, trackProcesses: true, onMonitorEvent: e => events.push(e) })
  await f.start('待关闭')
  f.event('item/started', { item: f.command })
  await until(() => f.thread().messages.length === 2)
  assert.deepEqual((await f.run('wait', f.command.processId)).unmatched, [])
  f.end()
  await until(() => f.thread().backgroundWaiting)
  await f.workspace.close()
  assert.equal(clock.pendingCount(), 0)
  await clock.advanceBy(20 * 60_000)
  assert.equal(f.prompts.length, 1)
  assert.equal(events.filter(e => e.type === 'wake').length, 0)
})

function codingAgents(t, options = {}) {
  const childPeers = []
  const f = fixture(t, 'codex', true, false, env => {
    const idx = childPeers.length
    let sessionId = `coding-session-${idx}`
    const turnId = `coding-turn-${idx}`
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), pid: process.pid })
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n')
    const ev = (method, params = {}) => send({ method, params: { threadId: sessionId, turnId, ...params } })
    const peer = { child, send, ev, sessionId, turnId }
    childPeers.push(peer)
    createInterface({ input: child.stdin }).on('line', line => {
      const req = JSON.parse(line)
      const reply = result => send({ id: req.id, result })
      if (req.method === 'initialize') reply({ userAgent: 'test' })
      if (req.method === 'thread/resume') peer.sessionId = sessionId = req.params.threadId
      if (req.method === 'thread/start' || req.method === 'thread/resume') reply({ thread: { id: sessionId }, model: 'm' })
      if (req.method === 'turn/start') {
        peer.started = true
        reply({ turn: { id: turnId } })
      }
      if (req.method === 'turn/steer') {
        reply({ turnId })
        ev('item/started', { item: { type: 'userMessage', clientId: req.params.clientUserMessageId } })
      }
    })
    return { child, async close() { child.stdin.end(); child.stdout.end() } }
  }, { ...options, bindCodingRole: true })

  const call = async (command, payload) => JSON.parse((await promisify(execFile)(process.execPath,
    [f.env().CHONKYFISH_AGENT, command, JSON.stringify(payload)], { env: f.env() })).stdout)

  const providerId = f.request('snapshot').state.providers ? Object.keys(f.request('snapshot').state.providers)[0] : 'codex'
  const bound = f.request('agentRoles', { input: { action: 'save', role: {
    id: 'coding', title: '编码', providerId: providerId || 'codex', model: '', effort: '', whenToUse: 'coding',
  } } })
  assert.ok(bound.data.roles.some(r => r.id === 'coding' && r.providerId))
  return { f, call, childPeers }
}

test('FishAgent 同轮启动 8 个子任务，调低上限保留运行任务和实时追加，追问须有空位', async t => {
  const { f, call, childPeers } = codingAgents(t)
  const task = { role: 'coding', prompt: '独立任务' }
  const setLimit = maxConcurrent => f.request('agentRoles', { input: { action: 'setMaxConcurrent', maxConcurrent } })
  await f.start('批量任务')
  const { results } = await call('spawn', { tasks: Array(8).fill(task) })
  assert.equal(new Set(results.map(r => r.agentId)).size, 8)
  await until(() => childPeers.length === 8 && childPeers.every(peer => peer.started))
  await assert.rejects(call('spawn', task), /数量已达到上限/)
  assert.equal(setLimit(1).data.maxConcurrent, 1)
  assert.equal((await call('roles', {})).maxConcurrent, 1)
  await assert.rejects(call('spawn', { tasks: [task, task] }), /批量任务数量无效/)
  const send = index => call('send', { agentId: results[index].agentId, prompt: '核对结果' })
  assert.equal((await send(1)).status, 'steered')
  assert.equal(f.thread().messages.filter(m => m.role === 'agent' && m.status === 'running').length, 8)
  const first = childPeers[0]
  first.ev('turn/completed', { turn: { id: first.turnId, status: 'completed' } })
  await until(() => f.thread().messages.some(m => m.role === 'agent' && m.status === 'completed'))
  await assert.rejects(send(0), /数量已达到上限/)
  await assert.rejects(call('spawn', task), /数量已达到上限/)
  assert.equal(childPeers.length, 8)
  setLimit(8)
  assert.equal((await send(0)).status, 'running')
  await until(() => childPeers[8]?.started)
  assert.equal(childPeers[8].sessionId, first.sessionId)
  for (const peer of childPeers.slice(1)) peer.ev('turn/completed', { turn: { id: peer.turnId, status: 'completed' } })
  await until(() => !f.thread().messages.some(m => m.role === 'agent' && m.status === 'running'))
  f.end()
})

test('回归：FishAgent 3 个同角色 coding 子进程在 5m/9m 阈值前 20ms 收到待合并 delta/step 时不误判卡住，不重复输出', async t => {
  const clock = createFakeClock()
  const events = []
  const { f, call, childPeers } = codingAgents(t, { clock, onMonitorEvent: e => events.push(e) })

  await f.start('批量编码')
  const spawned = await call('spawn', { tasks: [
    { role: 'coding', title: 'A', prompt: 'task A' },
    { role: 'coding', title: 'B', prompt: 'task B' },
    { role: 'coding', title: 'C', prompt: 'task C' },
  ] })
  assert.equal(spawned.results.length, 3)
  assert.ok(spawned.results.every(r => r.status === 'running'))
  const [, idB] = spawned.results.map(r => r.agentId)
  await until(() => childPeers.length === 3 && f.thread().messages.filter(m => m.role === 'agent').length === 3)
  const [peerA, peerB, peerC] = childPeers
  f.end(1)
  await until(() => f.thread().backgroundWaiting)

  // 1m: A completes -> triggers completion wake #2; coordinator finishes turn 2
  await clock.advanceBy(60_000)
  peerA.ev('item/completed', { item: { type: 'agentMessage', id: 'a-done', text: 'A finished' } })
  peerA.ev('turn/completed', { turn: { id: peerA.turnId, status: 'completed' } })
  await until(() => f.prompts.length === 2)
  f.end(2)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // 4m: C emits assistant output + starts a running command step (flushed normally past pushDelayMs)
  await clock.advanceBy(3 * 60_000)
  peerC.ev('item/started', { item: { type: 'agentMessage', id: 'c-msg', text: '' } })
  peerC.ev('item/agentMessage/delta', { itemId: 'c-msg', delta: 'C working' })
  peerC.ev('item/started', { item: { type: 'commandExecution', id: 'c-cmd', command: 'npm test' } })
  await delay(DESKTOP.work.pushDelayMs + 30)

  // 299980ms (+59980ms): B emits delta buffered behind agent-bridge's 75ms coalescing timer
  await clock.advanceBy(59_980)
  peerB.ev('item/started', { item: { type: 'agentMessage', id: 'b-msg', text: '' } })
  peerB.ev('item/agentMessage/delta', { itemId: 'b-msg', delta: 'B working at 299980ms' })
  await delay(10)

  // Advance 20ms to exact 5m (300000ms) -> syncProgress must flush B's delta before stall evaluation
  await clock.advanceBy(20)
  assert.equal(f.prompts.length, 2, 'B delta received 20ms before 5m must prevent false stall wakeup')
  assert.equal(events.filter(e => e.type === 'wake').length, 0)

  // Past pushDelayMs, still no wake and B's read output has no duplicated segment
  await delay(DESKTOP.work.pushDelayMs + 30)
  assert.equal(f.prompts.length, 2)
  await f.start('核对B输出')
  const readB = await call('read', { agentId: idB })
  const bAssistant = readB.messages.filter(m => m.role === 'assistant' && m.text.includes('B working at 299980ms'))
  assert.equal(bAssistant.length, 1, 'flushed B delta must not emit duplicate assistant segments')
  f.end(3)
  await until(() => f.thread().status === 'completed' && f.thread().backgroundWaiting)

  // Verify coalesced running step update on C at 539980ms (20ms before C's 9m stall deadline) also prevents false stall
  await clock.advanceBy(4 * 60_000 - 20)
  peerC.ev('item/commandExecution/outputDelta', { itemId: 'c-cmd', delta: 'C step progress' })
  await delay(10)
  await clock.advanceBy(20)
  assert.equal(f.prompts.length, 3, 'C coalesced step update received 20ms before 9m must prevent false stall wakeup')
  assert.equal(events.filter(e => e.type === 'wake').length, 0)
})

test('回归：Codex 原生命令 75ms 节流缓冲的末尾 delta 在监控判定前刷新一次，不误判卡住，完成后不再刷新', async t => {
  const clock = createFakeClock()
  const events = []
  const f = fixture(t, 'codex', true, false, undefined, { clock, trackProcesses: true, onMonitorEvent: e => events.push(e) })
  await f.start('原生命令节流')
  f.event('item/started', { item: { ...f.command, id: 'native-throttle', processId: 'p-throttle' } })
  await until(() => f.thread().messages.length === 2)
  assert.deepEqual((await f.run('wait', 'p-throttle')).unmatched, [])
  f.end()
  await until(() => f.thread().backgroundWaiting)

  // Emit chunk-1 (sent immediately), then advance clock to 299980ms within <75ms wall-clock so chunk-2 is throttled (row.dirty = true)
  f.event('item/commandExecution/outputDelta', { itemId: 'native-throttle', delta: 'chunk-1\n' })
  await until(() => f.thread().messages.at(-1).text.includes('chunk-1'))
  await clock.advanceBy(5 * 60_000 - 20)
  f.event('item/commandExecution/outputDelta', { itemId: 'native-throttle', delta: 'chunk-2\n' })
  await settleAsync()

  // Advance 20ms to 5m -> group.syncLocal flushes chunk-2 before stall check, preventing false wakeup
  await clock.advanceBy(20)
  assert.equal(f.prompts.length, 1, 'throttled chunk-2 must prevent false stall wakeup at 5m')
  assert.equal(events.filter(e => e.type === 'wake').length, 0)
  const textAt5m = f.thread().messages.at(-1).text
  assert.equal(textAt5m.split('chunk-2').length - 1, 1, 'chunk-2 must appear exactly once')

  // Advancing to 8m checks locally without re-emitting chunk-2 or stalling
  await clock.advanceBy(3 * 60_000)
  assert.equal(f.prompts.length, 1)
  assert.equal(f.thread().messages.at(-1).text.split('chunk-2').length - 1, 1)

  // Completing the command stops further flushes cleanly
  f.event('item/completed', { item: { ...f.command, id: 'native-throttle', processId: 'p-throttle', status: 'completed', aggregatedOutput: 'chunk-1\nchunk-2\ndone\n' } })
  await until(() => f.prompts.length === 2)
  f.end(2)
  await until(() => f.thread().status === 'completed' && !f.thread().background)
  await clock.advanceBy(10 * 60_000)
  assert.equal(f.prompts.length, 2)
})

test('回归：移除最后一条阻塞排队 followUp 后立即补发延后的监控唤醒', async t => {
  const clock = createFakeClock()
  const events = []
  const f = fixture(t, 'agy', true, false, undefined, { clock, onMonitorEvent: e => events.push(e) })
  const update = payload => f.send({ method: 'session/update', params: { sessionId: f.session, update: payload } })
  await f.start('排队解除')
  update({ sessionUpdate: 'tool_call', toolCallId: 'alarm', kind: 'other', title: 'Running schedule', status: 'in_progress' })
  f.end()
  await until(() => f.thread().backgroundHolding)

  const id1 = randomUUID(), id2 = randomUUID()
  f.save('排队1')
  f.request('followUp', { threadId: f.threadId, turnId: f.thread().turnId, inputId: id1, draft: '排队1', mode: 'queue' })
  f.save('排队2')
  f.request('followUp', { threadId: f.threadId, turnId: f.thread().turnId, inputId: id2, draft: '排队2', mode: 'queue' })

  await clock.advanceBy(5 * 60_000)
  assert.equal(f.prompts.length, 1, 'monitor wake must defer while follow-ups are queued')

  // Remove first follow-up -> still blocked by second
  f.request('manageFollowUp', { threadId: f.threadId, turnId: f.thread().turnId, inputId: id1, action: 'remove' })
  await settleAsync()
  assert.equal(f.prompts.length, 1)

  // Remove last blocking follow-up -> afterCommit triggers background.schedule() and wakes immediately without advancing clock
  f.request('manageFollowUp', { threadId: f.threadId, turnId: f.thread().turnId, inputId: id2, action: 'remove' })
  await until(() => f.prompts.length === 2)
  assert.deepEqual(events.filter(e => e.type === 'wake').at(-1).reasons, ['stalled'])
  f.end(2)
  await until(() => f.thread().backgroundHolding)
})

test('回归：lastRealProgress 截断前脱敏，monitorPrompt 停滞优先、脱敏且 4096/紧凑预算保留关键 agentId 与合法 JSON', () => {
  const limits = DESKTOP.work.background.monitor
  const group = backgroundGroup(() => {})
  const bearer = 'bearer-super-secret-value-123456'
  const apiKey = 'sk-ant-api03-1234567890abcdefghij'
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0\n-----END PRIVATE KEY-----'
  group.observe({
    type: 'agent', agentId: 'agt_' + 'f'.repeat(32), name: 'sec', status: 'running', helper: true, awaited: true,
    message: { id: 'm1', role: 'assistant', text: `Authorization: Bearer ${bearer} api_key=${apiKey} ${pem} ${'z'.repeat(200)}` },
  }, 'step-sec', {})
  const observed = [...group.items.values()][0]
  assert.ok(observed.lastRealProgress.includes('[REDACTED_SECRET]') || observed.lastRealProgress.includes('•••'))
  assert.ok(!observed.lastRealProgress.includes(bearer))
  assert.ok(!observed.lastRealProgress.includes(apiKey))
  assert.ok(!observed.lastRealProgress.includes('MIIBVQIBADANBgkqhkiG9w0'))

  const t0 = 1_000_000
  const healthyItems = Array.from({ length: 12 }, (_, idx) => ({
    key: `h:${idx}`, id: `mh-${idx}`, kind: 'subagent',
    label: `healthy-task-${idx}-${'L'.repeat(100)}`,
    awaited: true, startedAt: t0, lastProgressAt: t0 + 250_000, progressSeq: 1, stallNotifiedSeq: -1,
    elapsedMs: 300_000, idleMs: 50_000, stalled: false, stallNewlyDue: false,
    agentId: `agt_${String(idx).padStart(32, '0')}`, provider: 'codex', model: 'm',
    latestProgress: `Bearer ${bearer} ` + 'p'.repeat(200),
    output: 'x'.repeat(580) + ` token=${apiKey} ` + 'y'.repeat(10),
  }))
  const stalledA = {
    key: 's:a', id: 'ms-a', kind: 'subagent', label: 'stalled-A',
    awaited: true, startedAt: t0, lastProgressAt: t0, progressSeq: 0, stallNotifiedSeq: -1,
    elapsedMs: 310_000, idleMs: 310_000, stalled: true, stallNewlyDue: true,
    agentId: 'agt_' + 'a'.repeat(32), provider: 'codex', model: 'm',
    latestProgress: `Authorization: Bearer ${bearer}`,
    output: 'stalled-A-tail ' + `api_key=${apiKey}`,
  }
  const stalledB = {
    key: 's:b', id: 'ms-b', kind: 'subagent', label: 'stalled-B',
    awaited: true, startedAt: t0, lastProgressAt: t0, progressSeq: 0, stallNotifiedSeq: -1,
    elapsedMs: 305_000, idleMs: 305_000, stalled: true, stallNewlyDue: true,
    agentId: 'agt_' + 'b'.repeat(32), provider: 'codex', model: 'm',
    latestProgress: `done ${pem}`,
    output: 'stalled-B-tail ' + `Authorization: Bearer ${bearer}`,
  }
  const allItems = [...healthyItems, stalledA, stalledB]

  for (const maxPromptChars of [limits.maxPromptChars, 1300, 1100]) {
    const prompt = monitorPrompt({
      reasons: ['stalled', 'review'], elapsedMs: 600_000, reviewCount: 1,
      items: allItems, limits: { ...limits, maxPromptChars },
    })
    assert.ok(prompt.length <= maxPromptChars, `prompt length ${prompt.length} exceeded ${maxPromptChars}`)
    assert.ok(!prompt.includes(bearer))
    assert.ok(!prompt.includes(apiKey))
    assert.ok(!prompt.includes('MIIBVQIBADANBgkqhkiG9w0'))
    const idxA = prompt.indexOf(stalledA.agentId)
    const idxB = prompt.indexOf(stalledB.agentId)
    const idxH0 = prompt.indexOf(healthyItems[0].agentId)
    assert.ok(idxA > -1, `longest-idle stalled agentId must survive budget ${maxPromptChars}`)
    // Every JSON summary line must parse cleanly (never sliced mid-JSON)
    const jsonLines = prompt.split('\n').filter(line => line.startsWith('{'))
    assert.ok(jsonLines.length >= 2)
    const parsed = jsonLines.map(line => JSON.parse(line))
    if (maxPromptChars === limits.maxPromptChars) {
      assert.ok(idxB > -1 && idxA < idxB && idxB < idxH0, 'stalled targets must appear in order before healthy items')
      for (const item of allItems) {
        assert.ok(prompt.includes(item.agentId), `expected agentId ${item.agentId} intact within ${maxPromptChars}`)
      }
    } else if (maxPromptChars === 1300) {
      assert.ok(idxB > -1 && idxA < idxB, 'both stalled agentIds must survive budget 1300 in idle order')
      const last = parsed.at(-1)
      assert.equal(last.omittedTasks, 12)
      assert.equal(last.omittedStalled, 0)
    } else {
      const last = parsed.at(-1)
      assert.equal(last.omittedTasks, 13)
      assert.equal(last.omittedStalled, 1)
    }
  }

  // Realistic mixed budget: all 6 intact summaries fit with spare budget prioritized for stalled output tails
  const mixItems = [...healthyItems.slice(0, 4), stalledA, stalledB]
  const mixPrompt = monitorPrompt({
    reasons: ['stalled', 'review'], elapsedMs: 600_000, reviewCount: 1,
    items: mixItems, limits: { ...limits, maxPromptChars: 2600 },
  })
  assert.ok(mixPrompt.length <= 2600, `mixPrompt length ${mixPrompt.length} exceeded 2600`)
  assert.ok(!mixPrompt.includes(bearer))
  assert.ok(!mixPrompt.includes(apiKey))
  assert.ok(!mixPrompt.includes('MIIBVQIBADANBgkqhkiG9w0'))
  const mixLines = mixPrompt.split('\n')
  for (const line of mixLines.filter(l => l.startsWith('{'))) JSON.parse(line)
  const mixIdxA = mixPrompt.indexOf(stalledA.agentId)
  const mixIdxB = mixPrompt.indexOf(stalledB.agentId)
  const mixIdxH0 = mixPrompt.indexOf(healthyItems[0].agentId)
  assert.ok(mixIdxA > -1 && mixIdxB > -1 && mixIdxA < mixIdxB && mixIdxB < mixIdxH0)
  for (const item of mixItems) {
    assert.ok(mixPrompt.includes(item.agentId), `expected mix agentId ${item.agentId} intact`)
  }
  const tailALine = mixLines.find(l => l.includes('stalled-A-tail'))
  const tailBLine = mixLines.find(l => l.includes('stalled-B-tail'))
  assert.ok(tailALine, 'stalled-A-tail must be included with prioritized tail budget')
  assert.ok(tailBLine, 'stalled-B-tail must be included with prioritized tail budget')
  assert.ok(tailALine.includes('[REDACTED_SECRET]') || tailALine.includes('•••'))
  assert.ok(tailBLine.includes('[REDACTED_SECRET]') || tailBLine.includes('•••'))
  assert.ok(!mixPrompt.includes('y'.repeat(10)), 'healthy output tails should yield budget to stalled targets')
})
