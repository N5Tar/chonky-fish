/**
 * 桌宠主聊天多执行器（Pi 直连 + Codex CLI）生产接线与 HTTP 契约验收。
 * 使用真实 fish-runtime / chat-http / 插件登记 + 离线假模型与假 Codex 适配器，
 * 不发真实 API、不依赖本机 CLI 安装。
 *
 *   node app/desktop/tests/run-chat-executors.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { createFishRuntime, visibleAssistantText } from '../fish-runtime.js'
import { registerChatRoutes } from '../chat-http.js'
import { desktopPlugins } from '../modules/index.js'
import { makeTempDir, sendSse, sendToolCall, startFakeOpenAi, waitFor } from './test-helpers.mjs'

async function startHttpHost(runtime, { onOwnerText } = {}) {
  const dispose = registerChatRoutes(runtime, { onOwnerText, routes: runtime.routes })
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const handler = runtime.routes.match(pathname)
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'not-found' }))
      return
    }
    Promise.resolve(handler(req, res)).catch(error => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    get: path => fetch(base + path),
    getJson: async path => (await fetch(base + path)).json(),
    post: (path, body) => fetch(base + path, {
      method: 'POST',
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }),
    close: async () => {
      dispose()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('生产插件登记：companion.codex 独立默认关闭且在 chat 之前，companion.chat 去掉旧 companion.pi 依赖且无 full-access', () => {
  const codexIdx = desktopPlugins.findIndex(p => p.id === 'companion.codex')
  const chatIdx = desktopPlugins.findIndex(p => p.id === 'companion.chat')
  assert.ok(codexIdx >= 0, '必须登记 companion.codex')
  assert.ok(codexIdx < chatIdx, 'companion.codex 必须位于 companion.chat 之前')
  const codex = desktopPlugins[codexIdx]
  const chat = desktopPlugins[chatIdx]
  assert.equal(codex.title, '桌宠 Codex CLI')
  assert.deepEqual([...codex.permissions].sort(), ['models.use', 'network', 'process'])
  assert.deepEqual(codex.requires, ['connections.models'])
  assert.equal(codex.defaultEnabled, false)
  assert.equal(codex.permissions.includes('full-access'), false)

  assert.equal(chat.permissions.includes('full-access'), false)
  assert.deepEqual([...chat.permissions].sort(), ['models.use', 'routes', 'session.write'])
  assert.equal(chat.optional.includes('companion.pi'), false, '主聊天不再依赖旧全权限 companion.pi')
  assert.equal(chat.optional.includes('companion.codex'), true)

  // 独立辅助服务（记忆）仍保留自己的可选依赖
  const memory = desktopPlugins.find(p => p.id === 'companion.memory')
  assert.equal(memory.optional.includes('companion.pi'), true)
})

test('同会话切换 Pi → Codex → Pi：历史连续、原话不重复、隐藏工具/旁白不跨端、sourceRef 始终对齐', async () => {
  const dir = makeTempDir('cf-executors-')
  const model = await startFakeOpenAi((body, res) => {
    const lastUser = [...(body.messages || [])].reverse().find(m => m.role === 'user')?.content || ''
    if (String(lastUser).includes('HIDDEN_INTERNAL_NOTE_456')) return sendSse(res, '旁白响应')
    if (String(lastUser).includes('第一句给Pi') && !body.messages.some(m => m.role === 'tool')) {
      return sendToolCall(res, { id: 'tc_pi_1', name: 'pi_tool', args: { v: 1 } })
    }
    if (String(lastUser).includes('第一句给Pi')) return sendSse(res, 'Pi首轮答复')
    return sendSse(res, 'Pi切回答复')
  })
  const codexRuns = []
  let codexProbes = 0
  const codex = {
    async available() { codexProbes += 1; return true },
    async run(turn) {
      codexRuns.push(turn)
      turn.onDelta('Codex答复', 'Codex答复')
      turn.onMessage({ role: 'assistant', content: 'Codex答复' })
      return { text: 'Codex答复', steps: 1 }
    },
  }
  const runtime = createFishRuntime({
    sessionFile: join(dir, 's.json'),
    systemPrompt: () => '你是大肥鱼人格_PERSONA',
    getProvider: () => ({ id: 'vendor-a', baseUrl: model.baseUrl + '/v1', apiKey: 'k', model: 'm-a' }),
    getCodex: () => codex,
  })
  runtime.tools.register({
    name: 'pi_tool',
    description: 'tool',
    execute: async () => 'SECRET_TOOL_RESULT_123',
  })
  const http = await startHttpHost(runtime)
  try {
    await runtime.ensureExecutor('codex')
    assert.equal(codexProbes, 1)
    const snap0 = await http.getJson(DESKTOP.routes.chat)
    assert.deepEqual(snap0.executors, ['pi', 'codex'])
    const send = (text, executor) => http.post(DESKTOP.routes.chatSend, {
      text, sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor,
    })

    // 1) Hidden internal deliver (旁白) — must NOT leak to Codex
    await runtime.deliver(runtime.sessionId, 'HIDDEN_INTERNAL_NOTE_456', { source: { kind: 'schedule' }, wait: true })
    // 2) Turn 1 via Pi (uses tool)
    const beforeR1 = model.requests.length
    assert.equal((await send('第一句给Pi', 'pi')).status, 202)
    await waitFor(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === 'Pi首轮答复'))
    assert.equal(model.requests.length - beforeR1, 2)
    assert.equal(model.requests[beforeR1].body.messages.filter(m => String(m.content).includes('第一句给Pi')).length, 1)

    // 3) Turn 2 via Codex (same sessionId & epoch!)
    const r2 = await send('第二句给Codex', 'codex')
    assert.equal(r2.status, 202)
    const r2Body = await r2.json()
    assert.equal(r2Body.executor, 'codex')
    assert.ok(r2Body.messageId)
    await waitFor(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === 'Codex答复'))
    assert.equal(codexRuns.length, 1)
    const codexMsgs = codexRuns[0].messages
    // Persona present
    assert.match(codexMsgs[0].content, /大肥鱼人格_PERSONA/)
    // Visible history preserved (Pi reply included)
    assert.equal(codexMsgs.some(m => m.role === 'user' && m.content === '第一句给Pi'), true)
    assert.equal(codexMsgs.some(m => m.role === 'assistant' && m.content === 'Pi首轮答复'), true)
    // Current input submitted exactly once
    assert.equal(codexMsgs.filter(m => m.role === 'user' && m.content === '第二句给Codex').length, 1)
    // Hidden tool results / tool calls / internal notifications MUST NOT cross to Codex
    assert.equal(JSON.stringify(codexMsgs).includes('SECRET_TOOL_RESULT_123'), false)
    assert.equal(JSON.stringify(codexMsgs).includes('HIDDEN_INTERNAL_NOTE_456'), false)
    assert.equal(codexMsgs.some(m => m.role === 'tool' || m.tool_calls?.length), false)

    // 4) Turn 3 back to Pi
    assert.equal((await send('第三句回Pi', 'pi')).status, 202)
    await waitFor(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === 'Pi切回答复'))
    const piMsgs3 = model.requests.at(-1).body.messages
    assert.equal(piMsgs3.some(m => m.role === 'assistant' && String(m.content).includes('Codex答复')), true)
    assert.equal(piMsgs3.filter(m => m.role === 'user' && String(m.content).includes('第三句回Pi')).length, 1)

    // Same sessionId & epoch throughout; every visible fish reply carries valid sourceRef
    const snapEnd = await http.getJson(DESKTOP.routes.chat)
    assert.equal(snapEnd.sessionId, snap0.sessionId)
    assert.equal(snapEnd.epoch, snap0.epoch)
    const entries = runtime.getEntries()
    for (const msg of snapEnd.messages) {
      if (msg.role === 'fish') {
        assert.equal(msg.sourceRef?.sessionId, snap0.sessionId)
        assert.equal(entries[msg.sourceRef.seq]?.id, msg.id)
        assert.equal(visibleAssistantText(entries[msg.sourceRef.seq]), msg.text)
      }
    }
  } finally {
    await http.close()
    await runtime.close()
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('未配置模型厂商时 Pi 拒绝且无旁路兜底，但 Codex CLI 可独立对话', async () => {
  const dir = makeTempDir('cf-executors-')
  const ownerTexts = []
  let codexCalled = 0
  const codexAdapter = {
    available: async () => true,
    run: async turn => {
      codexCalled += 1
      turn.onMessage({ role: 'assistant', content: '无厂商Codex回复' })
      return { text: '无厂商Codex回复', steps: 1 }
    },
  }
  const runtime = createFishRuntime({
    sessionFile: join(dir, 's.json'),
    getProvider: () => null,
    getCodex: () => codexAdapter,
  })
  const http = await startHttpHost(runtime, { onOwnerText: t => ownerTexts.push(t) })
  try {
    await runtime.ensureExecutor('codex')
    const snap = await http.getJson(DESKTOP.routes.chat)
    assert.deepEqual(snap.executors, ['pi', 'codex'])
    const send = (text, executor) => http.post(DESKTOP.routes.chatSend, {
      text, sessionId: snap.sessionId, epoch: String(snap.epoch), executor,
    })

    // Pi without provider -> rejected before onOwnerText & without writing session
    const piRes = await send('走Pi', 'pi')
    assert.equal(piRes.status, 409)
    const piErr = await piRes.json()
    assert.equal(piErr.ok, false)
    assert.equal(piErr.code, 'MODEL_NOT_CONFIGURED')
    assert.deepEqual(ownerTexts, [])
    assert.equal(runtime.getEntries().length, 0)

    // Codex without provider -> succeeds!
    assert.equal((await send('走Codex', 'codex')).status, 202)
    await waitFor(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === '无厂商Codex回复'))
    assert.equal(codexCalled, 1)
    assert.deepEqual(ownerTexts, ['走Codex'])
  } finally {
    await http.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('受理前拒绝过期 sessionId/epoch、未知执行器、停用/撤权/不可用 Codex，且不触发 onOwnerText', async () => {
  const dir = makeTempDir('cf-executors-')
  const ownerTexts = []
  let codexEnabled = true
  let codexReady = true
  let probeCount = 0
  const codexAdapter = {
    available: async () => { probeCount += 1; return codexReady },
    run: async turn => { turn.onMessage({ role: 'assistant', content: 'ok' }); return { text: 'ok' } },
  }
  const runtime = createFishRuntime({
    sessionFile: join(dir, 's.json'),
    getProvider: () => ({ id: 'v', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }),
    getCodex: () => (codexEnabled ? codexAdapter : null),
  })
  const http = await startHttpHost(runtime, { onOwnerText: t => ownerTexts.push(t) })
  try {
    const snap = await http.getJson(DESKTOP.routes.chat)
    const baseBody = { text: 'hi', sessionId: snap.sessionId, epoch: String(snap.epoch), executor: 'pi' }
    const expectReject = async (path, body, status, code) => {
      const res = await http.post(path, body)
      assert.equal(res.status, status)
      if (code) assert.equal((await res.json()).code, code)
    }

    // Stale session / epoch / unknown executor
    await expectReject(DESKTOP.routes.chatSend, { ...baseBody, sessionId: 'other' }, 409, 'STALE_SESSION')
    await expectReject(DESKTOP.routes.chatSend, { ...baseBody, epoch: 'old-epoch' }, 409, 'STALE_EPOCH')
    await expectReject(DESKTOP.routes.chatSend, { ...baseBody, executor: 'mystery' }, 400, 'UNKNOWN_EXECUTOR')

    // Stale stop/reset must NOT affect live session
    await expectReject(DESKTOP.routes.chatStop, { sessionId: snap.sessionId, epoch: 'old' }, 409)
    await expectReject(DESKTOP.routes.chatReset, { sessionId: 'other', epoch: String(snap.epoch) }, 409)
    assert.equal(runtime.epoch, snap.epoch)

    // Codex disabled/revoked -> 409 CODEX_DISABLED, does not probe
    codexEnabled = false
    const beforeProbe = probeCount
    await expectReject(DESKTOP.routes.chatSend, { ...baseBody, executor: 'codex' }, 409, 'CODEX_DISABLED')
    assert.equal(probeCount, beforeProbe)
    assert.deepEqual(runtime.getExecutors(), ['pi'])

    // Codex enabled but unavailable -> 409 CODEX_UNAVAILABLE
    codexEnabled = true
    codexReady = false
    await expectReject(DESKTOP.routes.chatSend, { ...baseBody, executor: 'codex' }, 409, 'CODEX_UNAVAILABLE')
    assert.deepEqual(runtime.getExecutors(), ['pi'])

    // None of the rejected sends fired onOwnerText or wrote entries
    assert.deepEqual(ownerTexts, [])
    assert.equal(runtime.getEntries().length, 0)

    // Legacy empty stop/reset compatibility + live epoch getter (not frozen!)
    assert.equal((await http.post(DESKTOP.routes.chatStop)).status, 200)
    const oldEpoch = runtime.epoch
    const rReset = await http.post(DESKTOP.routes.chatReset)
    assert.equal(rReset.status, 200)
    assert.notEqual((await rReset.json()).epoch, oldEpoch)
    // Sending old epoch after reset MUST be rejected by live getter
    await expectReject(DESKTOP.routes.chatSend, { ...baseBody, text: 'late', epoch: oldEpoch }, 409, 'STALE_EPOCH')
  } finally {
    await http.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('异步模型失败不自动回退另一执行器，snapshot.status.error.messageId 与受理返回的 messageId 对应', async () => {
  const dir = makeTempDir('cf-executors-')
  const model = await startFakeOpenAi((_body, res) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'provider boom' } }))
  })
  let activeProvider = { id: 'v1', baseUrl: model.baseUrl + '/v1', apiKey: 'k', model: 'model-1' }
  let codexCalled = 0
  let codexEnabled = true
  const codex = {
    available: async () => true,
    run: async () => {
      codexCalled += 1
      throw new Error('codex boom')
    },
  }
  const runtime = createFishRuntime({
    sessionFile: join(dir, 's.json'),
    getProvider: () => activeProvider,
    getCodex: () => (codexEnabled ? codex : null),
  })
  const http = await startHttpHost(runtime)
  try {
    await runtime.ensureExecutor('codex')
    const snap0 = await http.getJson(DESKTOP.routes.chat)

    // Each executor failure stays locked to that executor and matches the 202 messageId
    for (const [executor, text, pattern] of [
      ['pi', 'Pi失败', /provider boom/],
      ['codex', 'Codex失败', /codex boom/],
    ]) {
      const reqBefore = model.requests.length
      const accepted = await (await http.post(DESKTOP.routes.chatSend, {
        text, sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor,
      })).json()
      assert.equal(accepted.ok, true)
      assert.ok(accepted.messageId)
      await waitFor(() => !runtime.isRunning() && runtime.getStatus().error?.messageId === accepted.messageId)
      const snapAfter = await http.getJson(DESKTOP.routes.chat)
      assert.equal(snapAfter.status.error.messageId, accepted.messageId)
      assert.equal(snapAfter.status.error.executor, executor)
      assert.match(snapAfter.status.error.message, pattern)
      if (executor === 'pi') assert.equal(codexCalled, 0, 'Pi 失败不得自动回退 Codex')
      else assert.equal(model.requests.length, reqBefore, 'Codex 失败不得自动回退 Pi')
    }

    // Locked provider snapshot: switching active provider while a Pi request is queued does not alter the queued job
    let releaseFirst
    const slowModel = await startFakeOpenAi((_body, res, step) => {
      if (step === 1) {
        releaseFirst = () => sendSse(res, '第一条')
        return
      }
      return sendSse(res, '第二条')
    })
    const rt2 = createFishRuntime({
      sessionFile: join(dir, 'lock.json'),
      getProvider: () => activeProvider,
    })
    try {
      activeProvider = { id: 'p1', baseUrl: slowModel.baseUrl + '/v1', apiKey: 'k1', model: 'model-1' }
      const p1 = rt2.send('第一', { executor: 'pi' })
      activeProvider = { id: 'p2', baseUrl: slowModel.baseUrl + '/v1', apiKey: 'k2', model: 'model-2' }
      const p2 = rt2.send('第二', { executor: 'pi' })
      await waitFor(() => Boolean(releaseFirst))
      releaseFirst()
      await Promise.all([p1, p2])
      assert.equal(slowModel.requests[0].body.model, 'model-1')
      assert.equal(slowModel.requests[1].body.model, 'model-2')
    } finally {
      await rt2.close()
      await slowModel.close()
    }

    // Revoking Codex while runtime is running immediately removes it from getExecutors()
    codexEnabled = false
    assert.deepEqual(runtime.getExecutors(), ['pi'])
  } finally {
    await http.close()
    await runtime.close()
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chatSend clientMessageId 仅作内存关联：queued/running/结束或停止准确同步，不落盘，非法值忽略', async () => {
  const dir = makeTempDir('cf-client-msg-')
  const sessionFile = join(dir, 's.json')
  let releaseTurn = null
  let step = 0
  const runtime = createFishRuntime({
    sessionFile,
    sendTurn: async (text, { signal }) => {
      step += 1
      await new Promise((resolve, reject) => {
        const timer = { done: false }
        const onAbort = () => { if (!timer.done) { timer.done = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) } }
        signal.addEventListener('abort', onAbort, { once: true })
        releaseTurn = () => { if (!timer.done) { timer.done = true; signal.removeEventListener('abort', onAbort); resolve() } }
        if (text === '旁白' && step === 1) return
      })
      return { text: `回复:${text}` }
    },
  })
  const http = await startHttpHost(runtime)
  try {
    const snap0 = await http.getJson(DESKTOP.routes.chat)
    const send = (text, clientMessageId) => http.post(DESKTOP.routes.chatSend, {
      text, sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor: 'pi',
      ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    })

    // 1. Start hidden deliver() first so the user send stays queued without mislabeling deliver() as running.
    const deliverPromise = runtime.deliver(snap0.sessionId, '旁白', { source: { kind: 'schedule' }, wait: true })
    await waitFor(() => runtime.isRunning() && Boolean(releaseTurn))
    const rawUuid = '12345678-1234-4234-8234-1234567890AB'
    const normalizedUuid = rawUuid.toLowerCase()
    const accepted1 = await (await send('你好', rawUuid)).json()
    assert.equal(accepted1.ok, true)
    assert.notEqual(accepted1.messageId, normalizedUuid, 'server id stays authoritative')

    const snapQueued = await http.getJson(DESKTOP.routes.chat)
    const queuedRow = snapQueued.messages.find(m => m.id === accepted1.messageId)
    assert.equal(queuedRow?.clientMessageId, normalizedUuid)
    assert.equal(queuedRow?.sendState, 'queued')

    // Finish deliver() -> queued user turn pumps to running.
    const finishDeliver = releaseTurn
    releaseTurn = null
    finishDeliver()
    await deliverPromise
    await waitFor(() => runtime.isRunning() && Boolean(releaseTurn))
    const snapRunning = await http.getJson(DESKTOP.routes.chat)
    const runningRow = snapRunning.messages.find(m => m.id === accepted1.messageId)
    assert.equal(runningRow?.clientMessageId, normalizedUuid)
    assert.equal(runningRow?.sendState, 'running')

    // Finish turn 1 -> sendState cleared, clientMessageId retained on visible row, turnMessageId matches server id.
    const finishTurn1 = releaseTurn
    releaseTurn = null
    finishTurn1()
    await waitFor(() => !runtime.isRunning())
    const snapDone = await http.getJson(DESKTOP.routes.chat)
    const doneRow = snapDone.messages.find(m => m.id === accepted1.messageId)
    assert.equal(doneRow?.clientMessageId, normalizedUuid)
    assert.equal(doneRow?.sendState, undefined)
    assert.equal(snapDone.messages.find(m => m.text === '回复:你好')?.turnMessageId, accepted1.messageId)

    // 2. Stopped turn also clears sendState while keeping clientMessageId correlation.
    const uuid2 = 'abcdefab-1234-4567-89ab-abcdefabcdef'
    const accepted2 = await (await send('打断我', uuid2)).json()
    await waitFor(() => runtime.isRunning() && Boolean(releaseTurn))
    assert.equal(runtime.getMessages().find(m => m.id === accepted2.messageId)?.sendState, 'running')
    await http.post(DESKTOP.routes.chatStop, { sessionId: snap0.sessionId, epoch: String(snap0.epoch) })
    await waitFor(() => !runtime.isRunning())
    const stoppedRow = (await http.getJson(DESKTOP.routes.chat)).messages.find(m => m.id === accepted2.messageId)
    assert.equal(stoppedRow?.clientMessageId, uuid2)
    assert.equal(stoppedRow?.sendState, undefined)

    // 3. Invalid clientMessageId is ignored cleanly; neither field is written to disk.
    releaseTurn = null
    const accepted3 = await (await send('非法标识', 'not-a-uuid')).json()
    await waitFor(() => Boolean(releaseTurn))
    const invalidRow = (await http.getJson(DESKTOP.routes.chat)).messages.find(m => m.id === accepted3.messageId)
    assert.equal(invalidRow?.clientMessageId, undefined)
    assert.equal(invalidRow?.sendState, 'running')
    releaseTurn()
    await waitFor(() => !runtime.isRunning())

    const persisted = readFileSync(sessionFile, 'utf8')
    assert.equal(persisted.includes(normalizedUuid), false, 'clientMessageId must not be persisted')
    assert.equal(persisted.includes(uuid2), false)
    assert.equal(persisted.includes('"sendState"'), false, 'sendState must not be persisted')
  } finally {
    await http.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
