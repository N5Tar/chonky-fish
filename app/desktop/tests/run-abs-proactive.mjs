/**
 * 桌面版 ABS 行动与主动搭话端到端测试（不触碰真实 ~/.dsh / ~/.chonkyfish，模型用本地假 OpenAI SSE 服务）。
 *
 *   node app/desktop/tests/run-abs-proactive.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { ROUTES } from '../../../core/contracts/spec.ts'
import { sanitizeAbsConfig } from '../../../core/modules/abs/config.ts'
import { createAbsService } from '../../../core/modules/abs/service.ts'
import { createAbsStore } from '../../shared/storage/abs/store.ts'
import { createResources } from '../../shared/resources/index.ts'
import { platform } from '../../shared/platform/index.ts'
import { createAbsActivityRepository } from '../../shared/storage/abs/sqlite.ts'
import { createDesktopAbsHost } from '../abs-host.ts'
import { createFishRuntime } from '../fish-runtime.ts'
import { install as installProactive } from '../modules/proactive.ts'
import { startPageServer } from '../page-server.ts'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

/** 本地假 OpenAI SSE：支持文本回复、tool_calls、以及可选的延迟门控。 */
async function fakeModel(script) {
  const requests = []
  let index = 0
  let gate = null
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      if (gate) await gate()
      const step = script[Math.min(index++, script.length - 1)]
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const delta = step.tool
        ? { tool_calls: [{ index: 0, id: step.tool.id || 'call_1', type: 'function', function: { name: step.tool.name, arguments: JSON.stringify(step.tool.arguments || {}) } }] }
        : { content: step.text }
      res.write(`data: ${JSON.stringify({ choices: [{ delta, ...(step.tool ? { finish_reason: 'tool_calls' } : {}) }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    setGate(fn) { gate = fn },
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timeout')
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

async function withDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const cleanups = []
  try {
    return await fn(dir, stop => cleanups.push(stop))
  } finally {
    for (const stop of cleanups.reverse()) await stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function httpJson(base, path, method = 'GET', body) {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  return { res, body: await res.json() }
}

await test('ABS host: environment() 仅在有 web_search 时报告 search.available=true', () => withDir('cf-abs-env-', async (dir, defer) => {
  const runtime = createFishRuntime({ sessionFile: join(dir, 'chat-session.json'), getProvider: () => null })
  defer(() => runtime.close())
  const host = createDesktopAbsHost({ chat: runtime })
  defer(() => host.close())

  const before = await host.environment()
  assert.equal(before.ownerSession.available, true)
  assert.equal(before.ownerSession.sessionId, runtime.sessionId)
  assert.equal(before.ownerSession.busy, false)
  assert.equal(before.search.available, false)
  assert.equal(before.search.reason, 'search-capability-unavailable')

  const unregister = runtime.tools.register({
    name: 'web_search',
    description: 'search',
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
    execute: async () => ({ sources: [], truncated: false }),
  })
  assert.equal((await host.environment()).search.available, true)
  unregister()
  assert.equal((await host.environment()).search.available, false)
}))

await test('ABS surfaceAction: 作为隐藏旁白投递、回复进入 getMessages()、busy 时拒绝', () => withDir('cf-abs-surface-', async (dir, defer) => {
  const model = await fakeModel([{ text: '鱼鱼去逛完回来啦' }])
  defer(model.close)
  let releaseTurn = null
  const turnHold = new Promise(resolve => { releaseTurn = resolve })
  defer(() => releaseTurn?.())

  const runtime = createFishRuntime({
    sessionFile: join(dir, 'chat-session.json'),
    getProvider: () => ({ baseUrl: model.baseUrl, model: 'm', apiKey: 'k' }),
  })
  defer(() => runtime.close())
  const host = createDesktopAbsHost({ chat: runtime })
  defer(() => host.close())
  const surface = (text, n) => host.surfaceAction({
    text, intent: 'browse', selectionId: `sel-${n}`, reviewId: `rev-${n}`, messageId: `msg-${n}`, expectedSessionId: runtime.sessionId,
  })

  // 1. 正常 surfaceAction 投递为隐藏旁白，且鱼鱼回复出现在 getMessages()
  const accepted = await surface('我想去网上逛逛，看看有没有新鲜的东西。', 1)
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.messageId, 'msg-1')

  await waitUntil(() => !runtime.isRunning() && runtime.getMessages().length === 1)
  assert.equal(runtime.getMessages().length, 1)
  assert.equal(runtime.getMessages()[0].role, 'fish')
  assert.equal(runtime.getMessages()[0].text, '鱼鱼去逛完回来啦')

  const injected = runtime.getEntries().find(entry => entry.role === 'user')
  assert.equal(injected.visible, false)
  assert.equal(injected.source.kind, 'chonkyfish-abs-action')
  assert.equal(injected.source.intent, 'browse')
  assert.equal(injected.source.selectionId, 'sel-1')
  assert.equal(injected.source.reviewId, 'rev-1')
  assert.equal(injected.source.messageId, 'msg-1')

  // 2. runtime 忙时拒绝并给出 agent-busy
  model.setGate(() => turnHold)
  const pendingSend = runtime.send('主人说话了')
  await waitUntil(() => runtime.isRunning())
  assert.equal((await host.environment()).ownerSession.busy, true)
  const rejected = await surface('再逛一次', 2)
  assert.equal(rejected.accepted, false)
  assert.equal(rejected.definitive, true)
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.reason, 'agent-busy')

  releaseTurn()
  await pendingSend
}))

await test('ABS 观测与活动：工具事件产出探索观测，且与 absService / SQLite 闭环', () => withDir('cf-abs-obs-', async (dir, defer) => {
  const resources = createResources({ env: {}, homeRoot: dir })
  await resources.ensureLayout()
  const model = await fakeModel([
    { text: '先看一下待办和日程' },
    { tool: { id: 'call_ws', name: 'web_search', arguments: { q: 'chonkyfish' } } },
    { tool: { id: 'call_bash', name: 'bash', arguments: { command: `python3 ${join(resources.paths.personalProfile, 'tools', 'cdp.py')} ws://127.0.0.1:9333/devtools/page/1 eval "document.title"`, workdir: resources.paths.workspace } } },
    { tool: { id: 'call_write', name: 'write', arguments: { path: join(resources.paths.memory, 'note.md'), content: '记住今天学会的事' } } },
    { tool: { id: 'call_abs_state', name: 'read', arguments: { path: join(resources.paths.abs, 'state.json') } } },
    { text: '看完了，记进笔记啦' },
  ])
  defer(model.close)

  const runtime = createFishRuntime({
    sessionFile: join(dir, 'desktop', 'chat-session.json'),
    getProvider: () => ({ baseUrl: model.baseUrl, model: 'm', apiKey: 'k' }),
  })
  defer(() => runtime.close())
  for (const [name, execute] of [
    ['web_search', async () => ({ sources: [{ url: 'https://example.org/news', title: 'News' }], truncated: false })],
    ['bash', async () => 'Example News Page'],
    ['write', async args => ({ path: args.path, operation: 'create' })],
    ['read', async args => ({ path: args.path, lines: [{ number: 1, text: 'secret abs state' }] })],
  ]) {
    runtime.tools.register({ name, description: name, execute })
  }

  const host = createDesktopAbsHost({ chat: runtime, resources })
  runtime.on('owner/message', () => host.recordOwnerMessage())
  const observations = []
  host.subscribeObservation(obs => observations.push(obs))

  const absStore = await createAbsStore({ directory: resources.paths.abs, syncDirectory: platform.syncDirectory })
  const activityStore = createAbsActivityRepository({ dbPath: resources.paths.absActivityDatabase, DatabaseSync })
  const cfg = sanitizeAbsConfig({
    mode: 'active',
    activationCooldownMinutes: 0,
    reviewMinRealGapMinutes: 0,
    restHours: { enabled: false, start: '23:00', end: '08:00' },
  })
  let clock = Date.now()
  const absService = await createAbsService({
    store: absStore, activityStore, host, getConfig: () => cfg, now: () => clock, logger: { warn() {} },
  })
  defer(() => absService.close())

  // 第一次唤醒：默认先选 review_pending（feedback: false）
  const firstWake = await absService.wake('manual')
  assert.equal(firstWake.delivered, true)
  assert.equal(firstWake.actionSelection.intent, 'review_pending')
  await waitUntil(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === '先看一下待办和日程'))

  // 推进 10 分钟（review_pending 仍在 2 小时免疫期），第二次唤醒选 study，并执行工具调用
  clock += 10 * 60000
  await absService.syncClock()
  const wake = await absService.wake('manual')
  assert.equal(wake.delivered, true)
  assert.equal(wake.actionSelection.intent, 'study')
  await waitUntil(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === '看完了，记进笔记啦'))
  await absService.syncClock()

  const explorations = observations.filter(obs => obs.kind === 'exploration')
  assert.equal(explorations.some(obs => obs.activity === 'web_search' && obs.result === 'explore_content_found' && obs.sources === 1), true)
  assert.equal(explorations.some(obs => obs.activity === 'browse' && obs.result === 'local_content_found' && /^[a-f0-9]{64}$/.test(obs.evidenceKey)), true)
  assert.equal(explorations.some(obs => obs.activity === 'write' && obs.result === 'local_content_found'), true)
  // ABS 自己的 state 目录绝不计为探索观测
  assert.equal(explorations.some(obs => obs.activity === 'read'), false)

  const from = new Date(clock - 86400000).toISOString()
  const to = new Date(clock + 86400000).toISOString()
  const episode = absService.activities({ from, to, limit: 10 }).episodes.find(item => item.reviewId === wake.reviewId)
  assert.ok(episode)
  assert.equal(episode.claimedStatus, 'claimed')
  assert.equal(episode.inputStatus, 'appended')
  assert.equal(episode.turnStatus, 'completed')
  assert.equal(episode.result, 'verified')
  assert.ok(episode.actionSelection?.visibleAt)
  const verifiedEvidence = episode.evidence.filter(item => item.status === 'verified')
  assert.equal(verifiedEvidence.length, 3)
  assert.deepEqual(verifiedEvidence.map(item => item.kind), ['web_search', 'bash', 'write'])

  // 验证 owner/message 事件会产出 owner_message 观测并写入 lastOwnerMessage
  await runtime.send('在吗')
  await absService.syncClock()
  assert.equal(observations.some(obs => obs.kind === 'owner_message' && obs.sessionId === runtime.sessionId), true)
  assert.equal(absService.inspect().lastOwnerMessage?.sessionId, runtime.sessionId)
}))

await test('Proactive 模块：路由投递、未读计数、panelFocused 清零', () => withDir('cf-proactive-page-', async (home, defer) => {
  const model = await fakeModel([
    { text: '主人，刚刚想到一件事' },
    { text: '专注中也要记得喝水呀' },
    { text: '切走之后我又悄悄冒个泡' },
  ])
  defer(model.close)
  const server = await startPageServer({ homeRoot: home, logger: { warn() {} } })
  defer(() => server.close())
  const base = `http://127.0.0.1:${server.port}`
  await httpJson(base, '/chonkyfish/models', 'PUT', {
    activeId: 'p',
    providers: [{ id: 'p', name: 'P', baseUrl: model.baseUrl, model: 'm', apiKey: 'k' }],
  })

  // 启动时已自动注册 desktop 会话到桌面自己的 proactive.json
  const { body: initial } = await httpJson(base, ROUTES.proactive)
  assert.equal(initial.activeSessionId, 'desktop')
  assert.equal(initial.unreadCount, 0)
  assert.equal(initial.panelFocused, false)
  assert.equal(JSON.parse(readFileSync(join(home, 'desktop', 'proactive.json'), 'utf8')).activeSessionId, 'desktop')

  // 未聚焦时主动搭话：投递成功且 unreadCount + 1
  const { body: send1 } = await httpJson(base, ROUTES.proactive, 'POST', { narration: '跟主人打个招呼' })
  assert.equal(send1.ok, true)
  assert.equal(send1.sessionId, 'desktop')
  assert.equal(send1.unreadCount, 1)
  await waitUntil(() => !server.runtime.isRunning() && server.runtime.getMessages().length === 1)
  assert.equal(server.runtime.getMessages()[0].role, 'fish')
  assert.equal(server.runtime.getMessages()[0].text, '主人，刚刚想到一件事')
  const injectedEntry = server.runtime.getEntries().find(entry => entry.id === send1.messageId)
  assert.equal(injectedEntry.visible, false)
  assert.equal(injectedEntry.source.kind, 'chonkyfish-nudge')

  // 显式指定不存在的会话：拒绝且不猜会话、不加未读
  const { res: wrongRes, body: wrongBody } = await httpJson(base, ROUTES.proactive, 'POST', { sessionId: 'other-session', narration: '不应该送出去' })
  assert.equal(wrongRes.status, 409)
  assert.equal(wrongBody.ok, false)
  assert.equal(wrongBody.error, 'no-agent')
  assert.equal((await httpJson(base, ROUTES.proactive)).body.unreadCount, 1)

  // 主聊天聚焦：清零未读；聚焦期间主动搭话不加未读
  const { res: focusRes, body: focusBody } = await httpJson(base, ROUTES.session, 'PUT', { sessionId: 'desktop', panelFocused: true })
  assert.equal(focusRes.status, 200)
  assert.equal(focusBody.unreadCount, 0)
  assert.equal(focusBody.panelFocused, true)

  const { body: send2 } = await httpJson(base, ROUTES.proactive, 'POST', { narration: '聚焦中搭话' })
  assert.equal(send2.ok, true)
  assert.equal(send2.unreadCount, 0)
  await waitUntil(() => !server.runtime.isRunning() && server.runtime.getMessages().length === 2)

  // 离开主聊天再搭话 -> 未读 +1，再通过 unread/clear 路由清零
  await httpJson(base, ROUTES.session, 'PUT', { sessionId: 'desktop', panelFocused: false })
  const { body: send3 } = await httpJson(base, ROUTES.proactive, 'POST', {})
  assert.equal(send3.ok, true)
  assert.equal(send3.unreadCount, 1)
  await waitUntil(() => !server.runtime.isRunning() && server.runtime.getMessages().length === 3)

  const { body: clearRes } = await httpJson(base, ROUTES.proactiveUnreadClear, 'POST')
  assert.equal(clearRes.ok, true)
  assert.equal(clearRes.unreadCount, 0)
  assert.equal(clearRes.panelFocused, true)
}))

await test('Proactive 模块：无活跃会话时拒绝（不猜会话）', () => withDir('cf-proactive-no-session-', async (dir, defer) => {
  const resources = createResources({ env: {}, homeRoot: dir })
  await resources.ensureLayout()
  const runtime = createFishRuntime({ sessionFile: join(dir, 'desktop', 'chat-session.json'), getProvider: () => null })
  defer(() => runtime.close())
  const installed = installProactive(runtime, { resources, desktopResources: resources, autoRegisterActiveSession: false })
  defer(() => installed.close())

  const result = await installed.send({})
  assert.equal(result.ok, false)
  assert.equal(result.error, 'no-panel-session')
  assert.equal(installed.inspect().unreadCount, 0)
}))

await test('主动消息属性：投递完成时的焦点决定未读，面板绑定和未读跨重启保留', () => withDir('cf-nudge-', async (dir, defer) => {
  const resources = createResources({ env: {}, homeRoot: dir })
  await resources.ensureLayout()
  const context = { desktopResources: resources, hostContext: { shell: { requirePanelSession: true } } }
  const calls = []
  let delivery
  const runtime = {
    sessionId: 'panel',
    routes: { register: () => () => {} },
    deliver(id, text, options) {
      calls.push([id, text, options.source.kind])
      return delivery.promise
    },
  }
  let service = installProactive(runtime, context)
  defer(() => service.close())
  let seed = 0x0764e99
  const draw = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n
  let active = null, focused = false, unread = 0
  function focus(value) {
    active = runtime.sessionId
    focused = value
    if (value) unread = 0
    service.registerActiveSession(active, { panelFocused: value })
  }
  for (let i = 0; i < 256; i++) {
    const step = i === 0 ? 7 : draw(8)
    if (step === 0) {
      service.close()
      service = installProactive(runtime, context)
      focused = false
    } else if (step === 1) {
      service.clearUnread()
      focused = true
      unread = 0
    } else if (step < 4) {
      focus(step === 2)
    } else {
      const before = calls.length
      const sessionId = [null, 'panel', 'other'][draw(3)]
      const accepted = active !== null && sessionId !== 'other'
      const success = draw(3) > 0
      delivery = Promise.withResolvers()
      const pending = service.send({ sessionId, narration: String(i) })
      if (accepted && draw(2)) focus(!focused)
      delivery.resolve(success ? { ok: true, sessionId: 'panel', messageId: String(i) } : { ok: false, error: 'offline' })
      const result = await pending
      assert.deepEqual(calls.slice(before), accepted ? [['panel', String(i), 'chonkyfish-nudge']] : [])
      assert.equal(result.ok, accepted && success)
      if (!result.ok) assert.equal(result.error, accepted ? 'offline' : 'no-panel-session')
      if (accepted && success && !focused) unread++
    }
    const state = service.inspect()
    assert.deepEqual([state.activeSessionId, state.panelFocused, state.unreadCount], [active, focused, unread], 'step ' + i)
  }
}))

for (const item of results) {
  if (!item.ok) {
    console.error('FAIL', item.name)
    console.error(item.error)
    process.exitCode = 1
  } else {
    console.log('ok', item.name)
  }
}
if (results.some(item => !item.ok)) process.exit(1)
console.log(`${results.length} passed`)
