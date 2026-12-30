/**
 * 桌面直连 Pi SDK 集成测试（真实官方 @earendil-works/pi-agent-core + @earendil-works/pi-ai +
 * 隔离本地合成 OpenAI 兼容服务 + 打包产物零依赖独立运行验证）。
 *
 *   node app/desktop/tests/run-pi-direct.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildPiSdk } from '../companion/build-pi.mjs'
import { createFishRuntime, visibleAssistantText } from '../fish-runtime.js'
import { runWorkApi } from '../providers/work-api.js'
import { windowsPlugins } from '../../windows/host/plugins.js'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

function makeTempDir(prefix = 'cf-pi-direct-') {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

async function startSyntheticOpenAi(handler) {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      const record = { method: req.method, url: req.url, headers: req.headers, body }
      requests.push(record)
      Promise.resolve(handler(record, res, requests.length)).catch(error => {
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

function sendSseText(res, text, { finishReason = 'stop', usage } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`)
  const last = { choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }
  if (usage) last.usage = usage
  res.write(`data: ${JSON.stringify(last)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function sendSseToolCall(res, { id = 'call_1', name, args = {} }) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
      finish_reason: 'tool_calls',
    }],
  })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

for (const [baseUrl, id, field] of [
  ['https://api.openai.com/v1', 'api.custom', 'max_completion_tokens'],
  ['https://API.OpenAI.com:443/v1/', 'api.custom', 'max_completion_tokens'],
  ['https://compatible.example/v1', 'openai', 'max_tokens'],
  ['https://api.openai.com.example/v1', 'openai', 'max_tokens'],
  ['https://proxy.example/api.openai.com/v1', 'openai', 'max_tokens'],
  ['http://api.openai.com/v1', 'openai', 'max_tokens'],
  ['https://api.openai.com:8443/v1', 'openai', 'max_tokens'],
]) {
  await test(`悄悄话和工作台 Pi 请求仅发送 ${field}：${baseUrl}`, async () => {
    const dir = makeTempDir()
    const provider = { id, baseUrl, apiKey: 'mock-key', model: 'gpt-5' }
    const requests = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) })
      return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    }
    try {
      const runtime = createFishRuntime({
        sessionFile: join(dir, 'session.json'),
        lockSelection: () => ({ executor: 'pi', provider, validateTarget() {} }),
      })
      try {
        const turn = await runtime.send('悄悄话')
        assert.equal(turn.ok, true, turn.error)
        assert.equal(requests.length, 1)
      } finally {
        await runtime.close()
      }
      const work = await runWorkApi({
        resolve: () => provider, instanceId: id, model: provider.model, text: '工作台',
        signal: new AbortController().signal, onEvent() {}, translate: key => key,
      })
      assert.equal(work.status, 'completed', work.error)
      assert.equal(requests.length, 2)
      for (const { url, body } of requests) {
        assert.equal(url, new URL(baseUrl).href.replace(/\/$/, '') + '/chat/completions')
        assert.equal(body[field], 4096)
        const other = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
        assert.equal(Object.hasOwn(body, other), false)
      }
    } finally {
      globalThis.fetch = originalFetch
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

await test('真实 Pi SDK 使用所选厂商 baseUrl/apiKey/model，不读本机 ~/.pi，当前输入仅提交一次且仅暴露授权工具', async () => {
  const dir = makeTempDir()
  const decoyHome = join(dir, 'fake-home')
  mkdirSync(join(decoyHome, '.pi'), { recursive: true })
  writeFileSync(join(decoyHome, '.pi', 'models.json'), JSON.stringify({
    providers: { decoy: { baseUrl: 'http://127.0.0.1:1/never', apiKey: 'decoy-key', models: [{ id: 'decoy-model' }] } },
  }))
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevPiDir = process.env.PI_CODING_AGENT_DIR
  process.env.HOME = decoyHome
  process.env.USERPROFILE = decoyHome
  process.env.PI_CODING_AGENT_DIR = join(decoyHome, '.pi')

  const model = await startSyntheticOpenAi((_req, res, step) => {
    if (step === 1) return sendSseToolCall(res, { id: 'tc_1', name: 'allowed_ping', args: { msg: 'hi' } })
    return sendSseText(res, '收到 ping：hi')
  })

  try {
    const runtime = createFishRuntime({
      sessionFile: join(dir, 'session.json'),
      getProvider: () => ({ id: 'custom-vendor', baseUrl: model.baseUrl, apiKey: 'sk-selected-123', model: 'fish-custom-v1' }),
    })
    runtime.tools.register({
      name: 'allowed_ping',
      description: 'Authorized test tool',
      parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
      execute: async args => `pong:${args.msg}`,
    })
    runtime.tools.register({ name: 'disabled_tool', description: 'hidden', execute: async () => 'no' }, { when: () => false })

    const res = await runtime.send('唯一输入句子-XYZ')
    assert.equal(res.ok, true)
    assert.equal(model.requests.length, 2)
    assert.equal(model.requests[0].url, '/v1/chat/completions')
    assert.equal(model.requests[0].headers.authorization, 'Bearer sk-selected-123')
    assert.equal(model.requests[0].body.model, 'fish-custom-v1')

    // Only authorized tool exposed; no built-in coding tools (bash/read/write/edit)
    const toolNames = (model.requests[0].body.tools || []).map(t => t.function.name)
    assert.deepEqual(toolNames, ['allowed_ping'])

    // Current input submitted exactly once
    const occurrences = model.requests[0].body.messages
      .filter(m => m.role === 'user' && String(m.content).includes('唯一输入句子-XYZ'))
    assert.equal(occurrences.length, 1)

    // Tool result returned to Pi and final reply visible
    const toolMsg = model.requests[1].body.messages.find(m => m.role === 'tool')
    assert.equal(toolMsg?.content, 'pong:hi')
    assert.equal(runtime.getMessages().at(-1)?.text, '收到 ping：hi')
    await runtime.close()
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevPiDir
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('无 apiKey 本地兼容端点不发伪造 Authorization；支持非流式 JSON 文本与工具响应', async () => {
  const dir = makeTempDir()
  const model = await startSyntheticOpenAi((_req, res, step) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    if (step === 1) {
      res.end(JSON.stringify({
        id: 'cmpl-1',
        model: 'local-m',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'j_1', type: 'function', function: { name: 'sum', arguments: '{"a":2,"b":3}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }))
      return
    }
    res.end(JSON.stringify({
      id: 'cmpl-2',
      model: 'local-m',
      choices: [{ index: 0, message: { role: 'assistant', content: '非流式答案是 5' }, finish_reason: 'stop' }],
    }))
  })
  try {
    const runtime = createFishRuntime({
      sessionFile: join(dir, 's.json'),
      getProvider: () => ({ id: 'local', baseUrl: model.baseUrl, apiKey: '', model: 'local-m' }),
    })
    runtime.tools.register({
      name: 'sum',
      description: 'add two numbers',
      parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      execute: async ({ a, b }) => String(a + b),
    })
    const res = await runtime.send('算一下 2+3')
    assert.equal(res.ok, true)
    assert.equal(model.requests[0].headers.authorization, undefined)
    assert.equal(runtime.getMessages().at(-1)?.text, '非流式答案是 5')
    await runtime.close()
  } finally {
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Pi SDK 流式可见更新不带 sourceRef，中止后不落盘错误且后续轮次正常', async () => {
  const dir = makeTempDir()
  let abortRelease
  const model = await startSyntheticOpenAi((_req, res, step) => {
    if (step === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '流式前段' } }] })}\n\n`)
      abortRelease = () => { try { res.end() } catch {} }
      return
    }
    return sendSseText(res, '恢复正常')
  })
  try {
    const runtime = createFishRuntime({
      sessionFile: join(dir, 's.json'),
      getProvider: () => ({ id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' }),
    })
    let sawStreaming = false
    let streamingHasSourceRef = false
    const unsubscribe = runtime.subscribe(() => {
      const last = runtime.getMessages().at(-1)
      if (last?.streaming && last.text.includes('流式前段')) {
        sawStreaming = true
        streamingHasSourceRef = Object.hasOwn(last, 'sourceRef')
        runtime.stop()
      }
    })
    const first = await runtime.send('慢一点')
    unsubscribe()
    abortRelease?.()
    assert.equal(sawStreaming, true)
    assert.equal(streamingHasSourceRef, false)
    assert.equal(first.ok, false)
    assert.deepEqual(runtime.getMessages().map(m => [m.role, m.text]), [['user', '慢一点']])

    const second = await runtime.send('再说一句')
    assert.equal(second.ok, true)
    assert.equal(runtime.getMessages().at(-1)?.text, '恢复正常')
    await runtime.close()
  } finally {
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Pi SDK 不可用时绝不旁路自写 API loop（主对话与 deliverReport 均为 0 请求）', async () => {
  const dir = makeTempDir()
  const model = await startSyntheticOpenAi((_req, res) => sendSseText(res, '不应被调用'))
  try {
    const runtime = createFishRuntime({
      sessionFile: join(dir, 's.json'),
      getProvider: () => ({ id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' }),
      loadPiSdk: async () => { throw new Error('Pi SDK missing') },
    })
    const sendRes = await runtime.send('你好')
    assert.equal(sendRes.ok, false)
    assert.match(sendRes.error, /Pi SDK missing/)
    assert.equal(model.requests.length, 0)

    const reportRes = await runtime.deliverReport(runtime.sessionId, {
      promptText: '汇报素材',
      fallbackText: '兜底文本',
    })
    assert.equal(reportRes.ok, true)
    assert.equal(reportRes.fallbackUsed, true)
    assert.equal(model.requests.length, 0)
    await runtime.close()
  } finally {
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('保留 sendTurn 测试注入，并提供清晰 executeTurn 单轮执行接点供后续 CLI 复用', async () => {
  const dir = makeTempDir()
  try {
    let seenSendTurn = ''
    const seenUpdates = []
    const rtSend = createFishRuntime({
      sessionFile: join(dir, 'send-turn.json'),
      getProvider: () => ({ id: 'p', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'm' }),
      sendTurn: async text => {
        seenSendTurn = text
        if (text === '缺驱动') throw Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' })
        return { text: '来自 sendTurn' }
      },
    })
    rtSend.subscribe(() => seenUpdates.push(rtSend.getMessages().map(m => m.text).join('|')))
    assert.equal(rtSend.getStatus().phase, 'ready')
    assert.equal(rtSend.isRunning(), false)
    assert.equal((await rtSend.send('测注入')).ok, true)
    assert.equal(rtSend.isRunning(), false)
    assert.equal(seenSendTurn, '测注入')
    assert.deepEqual(rtSend.getMessages().map(m => m.role), ['user', 'fish'])
    assert.equal(rtSend.getMessages().at(-1)?.text, '来自 sendTurn')
    assert.equal(seenUpdates.at(-1)?.includes('来自 sendTurn'), true)
    rtSend.reset()
    assert.equal(rtSend.getMessages().length, 0)
    const missing = await rtSend.send('缺驱动')
    assert.equal(missing.ok, false)
    assert.equal(rtSend.isRunning(), false)
    assert.equal(rtSend.getStatus().phase, 'ready')
    assert.equal(rtSend.getStatus().error?.code, 'ENOENT')
    assert.equal(rtSend.getStatus().error?.message, 'spawn pi ENOENT')
    assert.equal(rtSend.getMessages().at(-1)?.role, 'fish')
    assert.equal(rtSend.getMessages().at(-1)?.text, '（没连上大脑：spawn pi ENOENT）')
    await rtSend.close()

    let capturedTurn = null
    const rtExec = createFishRuntime({
      sessionFile: join(dir, 'exec-turn.json'),
      getProvider: () => ({ id: 'p', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'm' }),
      executeTurn: async turn => {
        capturedTurn = turn
        const toolOut = await turn.executeTool({ id: 'c1', name: 'hello', arguments: '{}' })
        turn.onDelta('cli-', 'cli-')
        turn.onMessage({ role: 'assistant', content: `cli-${toolOut}` })
        return { text: `cli-${toolOut}`, steps: 1 }
      },
    })
    rtExec.tools.register({ name: 'hello', description: 'hi', execute: async () => 'ok' })
    assert.equal((await rtExec.send('走执行接点')).ok, true)
    assert.equal(capturedTurn?.sessionId, rtExec.sessionId)
    assert.equal(capturedTurn?.epoch, rtExec.epoch)
    assert.equal(capturedTurn?.tools.map(t => t.function.name).join(','), 'hello')
    assert.equal(rtExec.getMessages().at(-1)?.text, 'cli-ok')
    await rtExec.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('deliverReport 经 Pi SDK 且不传工具、不污染会话原文；HTTP 400 toolsUnsupported 在 Pi 内重试成功', async () => {
  const dir = makeTempDir()
  const model = await startSyntheticOpenAi((req, res, step) => {
    if (step === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'tools are not supported by this model' } }))
      return
    }
    if (step === 2) return sendSseText(res, '无工具回答')
    return sendSseText(res, '工作台任务已完成啦')
  })
  try {
    const runtime = createFishRuntime({
      sessionFile: join(dir, 's.json'),
      getProvider: () => ({ id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' }),
    })
    runtime.tools.register({ name: 'probe', description: 'p', execute: async () => 'x' })
    const turn = await runtime.send('普通问题')
    assert.equal(turn.ok, true)
    assert.equal(model.requests.length, 2)
    assert.equal((model.requests[0].body.tools || []).length, 1)
    assert.equal(model.requests[1].body.tools, undefined)
    assert.equal(runtime.getMessages().at(-1)?.text, '无工具回答')

    const report = await runtime.deliverReport(runtime.sessionId, {
      systemPrompt: '你是报告助手',
      promptText: '脱敏任务完成摘要',
      fallbackText: '兜底',
      reportKeys: ['job-1'],
    })
    assert.equal(report.ok, true)
    assert.equal(report.fallbackUsed, false)
    assert.equal(model.requests.length, 3)
    assert.equal(model.requests[2].body.tools, undefined)
    assert.equal(runtime.getMessages().at(-1)?.text, '工作台任务已完成啦')
    assert.equal(runtime.getEntries().some(e => String(e.content).includes('脱敏任务完成摘要')), false)
    await runtime.close()
  } finally {
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('context overflow (400) 经 Pi SDK 二分摘要恢复且不重放已执行工具', async () => {
  const dir = makeTempDir()
  let overflowSent = false
  const model = await startSyntheticOpenAi((req, res) => {
    const sys = req.body.messages?.[0]?.content || ''
    if (sys.startsWith('压缩历史')) return sendSseText(res, '已压缩的摘要')
    if (!overflowSent && req.body.messages.some(m => String(m.content).includes('第二轮触发溢出'))) {
      overflowSent = true
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'This model maximum context length is 4096 tokens (context_length_exceeded)' } }))
      return
    }
    return sendSseText(res, overflowSent ? '溢出压缩后回复' : '第一轮回复')
  })
  try {
    const runtime = createFishRuntime({
      sessionFile: join(dir, 's.json'),
      getProvider: () => ({ id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm', contextWindow: 8192 }),
    })
    const compactions = []
    runtime.on('context/compaction', e => compactions.push(e.reason))
    assert.equal((await runtime.send('第一轮历史')).ok, true)
    assert.equal((await runtime.send('第二轮触发溢出')).ok, true)
    assert.deepEqual(compactions, ['overflow'])
    assert.equal(runtime.getMessages().at(-1)?.text, '溢出压缩后回复')
    const lastMsgs = model.requests.at(-1).body.messages
    assert.equal(lastMsgs.some(m => String(m.content).includes('已压缩的摘要')), true)
    await runtime.close()
  } finally {
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('sourceRef:{sessionId,seq} 与 session.entries 真实索引及 voice.js sessionQuery 对齐，且仅附于已完成可见回复', async () => {
  const dir = makeTempDir()
  const model = await startSyntheticOpenAi((_req, res, step) => {
    if (step === 1) return sendSseText(res, '旁白触发的回复')
    if (step === 2) return sendSseToolCall(res, { id: 'tc_v1', name: 'echo_v', args: {} })
    if (step === 3) return sendSseText(res, '工具后的正式回复')
    if (step === 4) return sendSseText(res, '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="x"></｜｜DSML｜｜ calls>')
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'boom' } }))
  })
  try {
    const runtime = createFishRuntime({
      sessionFile: join(dir, 's.json'),
      getProvider: () => ({ id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' }),
    })
    runtime.tools.register({ name: 'echo_v', description: 'e', execute: async () => 'val' })

    // Hidden internal deliver -> visible fish reply (entry[0] hidden user, entry[1] fish reply)
    await runtime.deliver(runtime.sessionId, '内部提醒', { source: { kind: 'schedule' }, wait: true })
    // Owner turn with tool call -> user + hidden assistant tool_calls + hidden tool + visible fish reply
    await runtime.send('请调用工具')
    // DSML-only reply (hidden)
    await runtime.send('空回复')
    // Error reply (visible error bubble, NO sourceRef)
    await runtime.send('触发错误')

    const entries = runtime.getEntries()
    const messages = runtime.getMessages()
    const snapMessages = runtime.snapshot().messages
    assert.deepEqual(snapMessages, messages)

    // User messages and error bubbles must NOT have sourceRef
    for (const msg of messages) {
      if (msg.role === 'user') assert.equal(Object.hasOwn(msg, 'sourceRef'), false)
      if (msg.text.includes('没连上大脑')) assert.equal(Object.hasOwn(msg, 'sourceRef'), false)
    }

    // Completed visible fish replies must match exact session.entries index and visibleAssistantText
    const voiced = messages.filter(m => m.sourceRef)
    assert.deepEqual(voiced.map(m => m.text), ['旁白触发的回复', '工具后的正式回复'])
    for (const msg of voiced) {
      assert.equal(msg.sourceRef.sessionId, runtime.sessionId)
      const entry = entries[msg.sourceRef.seq]
      assert.ok(entry)
      assert.equal(entry.id, msg.id)
      assert.equal(visibleAssistantText(entry), msg.text)
    }

    // Also verify Windows plugin manifest does NOT force-enable legacy full-access companion.pi
    assert.equal(windowsPlugins.find(p => p.id === 'companion.pi'), undefined)
    assert.ok(windowsPlugins.find(p => p.id === 'companion.chat'))
    await runtime.close()
  } finally {
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('build-pi.mjs 独立单文件打包产物在无 node_modules 的隔离目录中可真实运行 Pi SDK', async () => {
  const dir = makeTempDir('cf-pi-bundle-')
  const bundleDir = join(dir, 'companion')
  const built = buildPiSdk(bundleDir)
  assert.ok(built.bytes > 100_000 && built.bytes < 2_000_000, `unexpected bundle size: ${built.bytes}`)

  const model = await startSyntheticOpenAi((_req, res) => sendSseText(res, '打包产物直连成功'))
  try {
    const script = join(dir, 'probe.mjs')
    writeFileSync(script, `
import { runAgentLoop, streamSimple } from ${JSON.stringify(pathToFileURL(built.outfile).href)}
import assert from 'node:assert/strict'
const model = {
  id: 'bundle-m', name: 'bundle-m', api: 'openai-completions', provider: 'custom',
  baseUrl: ${JSON.stringify(model.baseUrl)}, reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
  compat: { supportsDeveloperRole: false, supportsStore: false, supportsFinishReason: false, supportsMidConvoSystemMessages: false },
}
let text = ''
let errorMessage = ''
await runAgentLoop(
  [{ role: 'user', content: 'hi', timestamp: Date.now() }],
  { messages: [], tools: [] },
  { model, apiKey: 'bundle-key', convertToLlm: m => m },
  event => {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (event.message.stopReason === 'error') errorMessage = event.message.errorMessage || 'error'
      text = event.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
    }
  },
  AbortSignal.timeout(10_000),
  (m, ctx, opts) => streamSimple(m, ctx, { ...opts, maxRetries: 0 }),
)
assert.equal(errorMessage, '')
assert.equal(text, '打包产物直连成功')
console.log('ISOLATED_PI_BUNDLE_OK')
`)
    const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir }
    const child = spawn(process.execPath, [script], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    const [code] = await once(child, 'exit')
    assert.equal(code, 0, err || out)
    assert.match(out, /ISOLATED_PI_BUNDLE_OK/)
    assert.equal(model.requests.length, 1)
    assert.equal(model.requests[0].headers.authorization, 'Bearer bundle-key')
    assert.equal(model.requests[0].body.model, 'bundle-m')
  } finally {
    await model.close()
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
