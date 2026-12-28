/**
 * 桌宠主聊天多执行器（Pi 直连 + Codex CLI）生产接线与 HTTP 契约验收。
 * 使用真实 fish-runtime / chat-http / 插件登记 + 离线假模型与假 Codex 适配器，
 * 不发真实 API、不依赖本机 CLI 安装。
 *
 *   node app/desktop/tests/run-chat-executors.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { createFishRuntime, visibleAssistantText } from '../fish-runtime.js'
import { registerChatRoutes } from '../chat-http.js'
import { desktopPlugins } from '../modules/index.js'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

function makeTempDir(prefix = 'cf-executors-') {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

async function startFakeOpenAi(handler) {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      requests.push({ headers: req.headers, body })
      Promise.resolve(handler(body, res, requests.length)).catch(error => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(error?.message || error) } }))
      })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

function sendSse(res, text, { finishReason = 'stop' } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function sendToolCall(res, { id = 'tc_1', name, args = {} }) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({
    choices: [{
      index: 0,
      delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
      finish_reason: 'tool_calls',
    }],
  })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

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

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('Timed out waiting for condition')
}

await test('生产插件登记：companion.codex 独立默认关闭且在 chat 之前，companion.chat 去掉旧 companion.pi 依赖且无 full-access', () => {
  const codexIdx = desktopPlugins.findIndex(p => p.id === 'companion.codex')
  const chatIdx = desktopPlugins.findIndex(p => p.id === 'companion.chat')
  assert.ok(codexIdx >= 0, '必须登记 companion.codex')
  assert.ok(codexIdx < chatIdx, 'companion.codex 必须位于 companion.chat 之前')
  const codex = desktopPlugins[codexIdx]
  const chat = desktopPlugins[chatIdx]
  assert.equal(codex.title, '桌宠 Codex CLI')
  assert.deepEqual([...codex.permissions].sort(), ['models.use', 'network', 'process'])
  assert.deepEqual(codex.requires, ['connections.models'])
  assert.equal(codex.writeOnly, true)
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

await test('同会话切换 Pi → Codex → Pi：历史连续、原话不重复、隐藏工具/旁白不跨端、sourceRef 始终对齐', async () => {
  const dir = makeTempDir()
  const model = await startFakeOpenAi((body, res, step) => {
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
    getProvider: () => ({ id: 'vendor-a', baseUrl: model.baseUrl, apiKey: 'k', model: 'm-a' }),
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
    const snap0 = await (await http.get(DESKTOP.routes.chat)).json()
    assert.deepEqual(snap0.executors, ['pi', 'codex'])

    // 1) Hidden internal deliver (旁白) — must NOT leak to Codex
    await runtime.deliver(runtime.sessionId, 'HIDDEN_INTERNAL_NOTE_456', { source: { kind: 'schedule' }, wait: true })
    // 2) Turn 1 via Pi (uses tool)
    const beforeR1 = model.requests.length
    const r1 = await http.post(DESKTOP.routes.chatSend, {
      text: '第一句给Pi', sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor: 'pi',
    })
    assert.equal(r1.status, 202)
    await waitFor(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === 'Pi首轮答复'))
    assert.equal(model.requests.length - beforeR1, 2)
    assert.equal(model.requests[beforeR1].body.messages.filter(m => String(m.content).includes('第一句给Pi')).length, 1)

    // 3) Turn 2 via Codex (same sessionId & epoch!)
    const r2 = await http.post(DESKTOP.routes.chatSend, {
      text: '第二句给Codex', sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor: 'codex',
    })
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
    const r3 = await http.post(DESKTOP.routes.chatSend, {
      text: '第三句回Pi', sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor: 'pi',
    })
    assert.equal(r3.status, 202)
    await waitFor(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === 'Pi切回答复'))
    const piMsgs3 = model.requests.at(-1).body.messages
    assert.equal(piMsgs3.some(m => m.role === 'assistant' && String(m.content).includes('Codex答复')), true)
    assert.equal(piMsgs3.filter(m => m.role === 'user' && String(m.content).includes('第三句回Pi')).length, 1)

    // Same sessionId & epoch throughout; every visible fish reply carries valid sourceRef
    const snapEnd = await (await http.get(DESKTOP.routes.chat)).json()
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

await test('未配置模型厂商时 Pi 拒绝且无旁路兜底，但 Codex CLI 可独立对话', async () => {
  const dir = makeTempDir()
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
    const snap = await (await http.get(DESKTOP.routes.chat)).json()
    assert.deepEqual(snap.executors, ['pi', 'codex'])

    // Pi without provider -> rejected before onOwnerText & without writing session
    const piRes = await http.post(DESKTOP.routes.chatSend, {
      text: '走Pi', sessionId: snap.sessionId, epoch: String(snap.epoch), executor: 'pi',
    })
    assert.equal(piRes.status, 409)
    const piErr = await piRes.json()
    assert.equal(piErr.ok, false)
    assert.equal(piErr.code, 'MODEL_NOT_CONFIGURED')
    assert.deepEqual(ownerTexts, [])
    assert.equal(runtime.getEntries().length, 0)

    // Codex without provider -> succeeds!
    const codexRes = await http.post(DESKTOP.routes.chatSend, {
      text: '走Codex', sessionId: snap.sessionId, epoch: String(snap.epoch), executor: 'codex',
    })
    assert.equal(codexRes.status, 202)
    await waitFor(() => !runtime.isRunning() && runtime.getMessages().some(m => m.text === '无厂商Codex回复'))
    assert.equal(codexCalled, 1)
    assert.deepEqual(ownerTexts, ['走Codex'])
  } finally {
    await http.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('受理前拒绝过期 sessionId/epoch、未知执行器、停用/撤权/不可用 Codex，且不触发 onOwnerText', async () => {
  const dir = makeTempDir()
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
    const snap = await (await http.get(DESKTOP.routes.chat)).json()

    // Stale session / epoch
    const rBadSession = await http.post(DESKTOP.routes.chatSend, {
      text: 'hi', sessionId: 'other', epoch: String(snap.epoch), executor: 'pi',
    })
    assert.equal(rBadSession.status, 409)
    assert.equal((await rBadSession.json()).code, 'STALE_SESSION')

    const rBadEpoch = await http.post(DESKTOP.routes.chatSend, {
      text: 'hi', sessionId: snap.sessionId, epoch: 'old-epoch', executor: 'pi',
    })
    assert.equal(rBadEpoch.status, 409)
    assert.equal((await rBadEpoch.json()).code, 'STALE_EPOCH')

    // Unknown executor
    const rUnknown = await http.post(DESKTOP.routes.chatSend, {
      text: 'hi', sessionId: snap.sessionId, epoch: String(snap.epoch), executor: 'mystery',
    })
    assert.equal(rUnknown.status, 400)
    assert.equal((await rUnknown.json()).code, 'UNKNOWN_EXECUTOR')

    // Stale stop/reset must NOT affect live session
    assert.equal((await http.post(DESKTOP.routes.chatStop, { sessionId: snap.sessionId, epoch: 'old' })).status, 409)
    assert.equal((await http.post(DESKTOP.routes.chatReset, { sessionId: 'other', epoch: String(snap.epoch) })).status, 409)
    assert.equal(runtime.epoch, snap.epoch)

    // Codex disabled/revoked -> 409 CODEX_DISABLED, does not probe
    codexEnabled = false
    const beforeProbe = probeCount
    const rDisabled = await http.post(DESKTOP.routes.chatSend, {
      text: 'hi', sessionId: snap.sessionId, epoch: String(snap.epoch), executor: 'codex',
    })
    assert.equal(rDisabled.status, 409)
    assert.equal((await rDisabled.json()).code, 'CODEX_DISABLED')
    assert.equal(probeCount, beforeProbe)
    assert.deepEqual(runtime.getExecutors(), ['pi'])

    // Codex enabled but unavailable -> 409 CODEX_UNAVAILABLE
    codexEnabled = true
    codexReady = false
    const rUnavail = await http.post(DESKTOP.routes.chatSend, {
      text: 'hi', sessionId: snap.sessionId, epoch: String(snap.epoch), executor: 'codex',
    })
    assert.equal(rUnavail.status, 409)
    assert.equal((await rUnavail.json()).code, 'CODEX_UNAVAILABLE')
    assert.deepEqual(runtime.getExecutors(), ['pi'])

    // None of the rejected sends fired onOwnerText or wrote entries
    assert.deepEqual(ownerTexts, [])
    assert.equal(runtime.getEntries().length, 0)

    // Legacy empty stop/reset compatibility + live epoch getter (not frozen!)
    assert.equal((await http.post(DESKTOP.routes.chatStop)).status, 200)
    const oldEpoch = runtime.epoch
    const rReset = await http.post(DESKTOP.routes.chatReset)
    assert.equal(rReset.status, 200)
    const resetSnap = await rReset.json()
    assert.notEqual(resetSnap.epoch, oldEpoch)
    // Sending old epoch after reset MUST be rejected by live getter
    const rOldAfterReset = await http.post(DESKTOP.routes.chatSend, {
      text: 'late', sessionId: snap.sessionId, epoch: oldEpoch, executor: 'pi',
    })
    assert.equal(rOldAfterReset.status, 409)
    assert.equal((await rOldAfterReset.json()).code, 'STALE_EPOCH')
  } finally {
    await http.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('异步模型失败不自动回退另一执行器，snapshot.status.error.messageId 与受理返回的 messageId 对应', async () => {
  const dir = makeTempDir()
  const model = await startFakeOpenAi((_body, res) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'provider boom' } }))
  })
  let activeProvider = { id: 'v1', baseUrl: model.baseUrl, apiKey: 'k', model: 'model-1' }
  let codexCalled = 0
  let codexRuns = []
  let codexEnabled = true
  const codex = {
    available: async () => true,
    run: async turn => {
      codexCalled += 1
      codexRuns.push(turn)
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
    const snap0 = await (await http.get(DESKTOP.routes.chat)).json()

    // Pi async failure -> locked to Pi, NEVER falls back to Codex, status.error.messageId matches 202 response
    const piAccepted = await (await http.post(DESKTOP.routes.chatSend, {
      text: 'Pi失败', sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor: 'pi',
    })).json()
    assert.equal(piAccepted.ok, true)
    assert.ok(piAccepted.messageId)
    await waitFor(() => !runtime.isRunning() && runtime.getStatus().error?.messageId === piAccepted.messageId)
    const snapAfterPi = await (await http.get(DESKTOP.routes.chat)).json()
    assert.equal(snapAfterPi.status.error.messageId, piAccepted.messageId)
    assert.equal(snapAfterPi.status.error.executor, 'pi')
    assert.match(snapAfterPi.status.error.message, /provider boom/)
    assert.equal(codexCalled, 0, 'Pi 失败不得自动回退 Codex')

    // Codex async failure -> locked to Codex, NEVER falls back to Pi
    const reqBefore = model.requests.length
    const codexAccepted = await (await http.post(DESKTOP.routes.chatSend, {
      text: 'Codex失败', sessionId: snap0.sessionId, epoch: String(snap0.epoch), executor: 'codex',
    })).json()
    assert.equal(codexAccepted.ok, true)
    assert.ok(codexAccepted.messageId)
    await waitFor(() => !runtime.isRunning() && runtime.getStatus().error?.messageId === codexAccepted.messageId)
    const snapAfterCodex = await (await http.get(DESKTOP.routes.chat)).json()
    assert.equal(snapAfterCodex.status.error.messageId, codexAccepted.messageId)
    assert.equal(snapAfterCodex.status.error.executor, 'codex')
    assert.match(snapAfterCodex.status.error.message, /codex boom/)
    assert.equal(model.requests.length, reqBefore, 'Codex 失败不得自动回退 Pi')

    // Locked provider snapshot: switching active provider while a Pi request is queued does not alter the queued job
    let releaseFirst
    const slowModel = await startFakeOpenAi((body, res, step) => {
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
      activeProvider = { id: 'p1', baseUrl: slowModel.baseUrl, apiKey: 'k1', model: 'model-1' }
      const p1 = rt2.send('第一', { executor: 'pi' })
      activeProvider = { id: 'p2', baseUrl: slowModel.baseUrl, apiKey: 'k2', model: 'model-2' }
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

await test('只读模式下不探测 Codex CLI、executors 仅含 pi、拒绝写入', async () => {
  const dir = makeTempDir()
  let probes = 0
  const runtime = createFishRuntime({
    sessionFile: join(dir, 'ro.json'),
    readOnly: true,
    getProvider: () => null,
    getCodex: () => ({ available: async () => { probes += 1; return true }, run: async () => ({ text: 'no' }) }),
  })
  try {
    assert.equal(await runtime.ensureExecutor('codex'), false)
    assert.deepEqual(runtime.getExecutors(), ['pi'])
    assert.equal(probes, 0)
    assert.deepEqual(runtime.snapshot().executors, ['pi'])
    assert.equal((await runtime.send('hi', { executor: 'codex' })).ok, false)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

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
