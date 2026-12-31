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
import { createFishRuntime, visibleAssistantText } from '../fish-runtime.ts'
import { loadPiSdk, runPiCompletion, runPiDirectTurn } from '../pi-direct.ts'
import { workHandoffToolDefs } from '../chat-work.ts'
import { runWorkApi } from '../providers/work-api.ts'
import { windowsPlugins } from '../../windows/host/plugins.ts'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

async function withTemp(fn, prefix = 'cf-pi-direct-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function withEnv(overrides, fn) {
  const saved = Object.entries(overrides).map(([k, v]) => {
    const prev = process.env[k]
    process.env[k] = v
    return [k, prev]
  })
  try { return await fn() } finally {
    for (const [k, prev] of saved) {
      if (prev === undefined) delete process.env[k]
      else process.env[k] = prev
    }
  }
}

function sendJson(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function sendSse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`)
  res.end('data: [DONE]\n\n')
}

const sendSseText = (res, text, { finishReason = 'stop', usage } = {}) => sendSse(res, [
  { choices: [{ index: 0, delta: { content: text } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: finishReason }], ...(usage ? { usage } : {}) },
])

const sendSseToolCall = (res, { id = 'call_1', name, args = {} }) => sendSse(res, [{
  choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    finish_reason: 'tool_calls',
  }],
}])

async function withModel(handler, fn) {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const record = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : {} }
      requests.push(record)
      Promise.resolve(handler(record, res, requests.length)).catch(error => {
        if (!res.headersSent) sendJson(res, { error: { message: String(error?.message || error) } }, 500)
      })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const model = {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }),
  }
  try { return await fn(model) } finally { await model.close() }
}

async function withRuntime(dir, opts, fn) {
  const runtime = createFishRuntime({ sessionFile: join(dir, 's.json'), ...opts })
  try { return await fn(runtime) } finally { await runtime.close() }
}

const modelProvider = (model, extra = {}) => () => ({ id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm', ...extra })

for (const [baseUrl, id, field] of [
  ['https://api.openai.com/v1', 'api.custom', 'max_completion_tokens'],
  ['https://API.OpenAI.com:443/v1/', 'api.custom', 'max_completion_tokens'],
  ['https://compatible.example/v1', 'openai', 'max_tokens'],
  ['https://api.openai.com.example/v1', 'openai', 'max_tokens'],
  ['https://proxy.example/api.openai.com/v1', 'openai', 'max_tokens'],
  ['http://api.openai.com/v1', 'openai', 'max_tokens'],
  ['https://api.openai.com:8443/v1', 'openai', 'max_tokens'],
]) {
  await test(`悄悄话和工作台 Pi 请求仅发送 ${field}：${baseUrl}`, () => withTemp(async dir => {
    const provider = { id, baseUrl, apiKey: 'mock-key', model: 'gpt-5' }
    const requests = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) })
      return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    }
    try {
      await withRuntime(dir, { lockSelection: () => ({ executor: 'pi', provider, validateTarget() {} }) }, async runtime => {
        const turn = await runtime.send('悄悄话')
        assert.equal(turn.ok, true, turn.error)
        assert.equal(requests.length, 1)
      })
      const work = await runWorkApi({
        resolve: () => provider, instanceId: id, model: provider.model, text: '工作台',
        signal: new AbortController().signal, onEvent() {}, translate: key => key,
      })
      assert.equal(work.status, 'completed', work.error)
      assert.equal(requests.length, 2)
      const other = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
      for (const { url, body } of requests) {
        assert.equal(url, new URL(baseUrl).href.replace(/\/$/, '') + '/chat/completions')
        assert.equal(body[field], 4096)
        assert.equal(Object.hasOwn(body, other), false)
      }
    } finally {
      globalThis.fetch = originalFetch
    }
  }))
}

await test('真实 Pi SDK 使用所选厂商 baseUrl/apiKey/model，不读本机 ~/.pi，当前输入仅提交一次且仅暴露授权工具', () => withTemp(async dir => {
  const decoyHome = join(dir, 'fake-home')
  mkdirSync(join(decoyHome, '.pi'), { recursive: true })
  writeFileSync(join(decoyHome, '.pi', 'models.json'), JSON.stringify({
    providers: { decoy: { baseUrl: 'http://127.0.0.1:1/never', apiKey: 'decoy-key', models: [{ id: 'decoy-model' }] } },
  }))
  await withEnv({ HOME: decoyHome, USERPROFILE: decoyHome, PI_CODING_AGENT_DIR: join(decoyHome, '.pi') }, () =>
    withModel(
      (_req, res, step) => step === 1
        ? sendSseToolCall(res, { id: 'tc_1', name: 'allowed_ping', args: { msg: 'hi' } })
        : sendSseText(res, '收到 ping：hi'),
      model => withRuntime(dir, {
        getProvider: () => ({ id: 'custom-vendor', baseUrl: model.baseUrl, apiKey: 'sk-selected-123', model: 'fish-custom-v1' }),
      }, async runtime => {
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
        assert.deepEqual((model.requests[0].body.tools || []).map(t => t.function.name), ['allowed_ping'])
        // Current input submitted exactly once
        assert.equal(model.requests[0].body.messages.filter(m => m.role === 'user' && String(m.content).includes('唯一输入句子-XYZ')).length, 1)
        // Tool result returned to Pi and final reply visible
        assert.equal(model.requests[1].body.messages.find(m => m.role === 'tool')?.content, 'pong:hi')
        assert.equal(runtime.getMessages().at(-1)?.text, '收到 ping：hi')
      }),
    ))
}))

await test('无 apiKey 本地兼容端点不发伪造 Authorization；支持非流式 JSON 文本与工具响应', () => withTemp(dir =>
  withModel((_req, res, step) => step === 1
    ? sendJson(res, {
      id: 'cmpl-1', model: 'local-m',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'j_1', type: 'function', function: { name: 'sum', arguments: '{"a":2,"b":3}' } }] },
        finish_reason: 'tool_calls',
      }],
    })
    : sendJson(res, {
      id: 'cmpl-2', model: 'local-m',
      choices: [{ index: 0, message: { role: 'assistant', content: '非流式答案是 5' }, finish_reason: 'stop' }],
    }),
  model => withRuntime(dir, {
    getProvider: () => ({ id: 'local', baseUrl: model.baseUrl, apiKey: '', model: 'local-m' }),
  }, async runtime => {
    runtime.tools.register({
      name: 'sum',
      description: 'add two numbers',
      parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      execute: async ({ a, b }) => String(a + b),
    })
    assert.equal((await runtime.send('算一下 2+3')).ok, true)
    assert.equal(model.requests[0].headers.authorization, undefined)
    assert.equal(runtime.getMessages().at(-1)?.text, '非流式答案是 5')
  }))))

await test('Pi SDK 流式可见更新不带 sourceRef，中止后不落盘错误且后续轮次正常', () => withTemp(dir => {
  let abortRelease
  return withModel((_req, res, step) => {
    if (step === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '流式前段' } }] })}\n\n`)
      abortRelease = () => { try { res.end() } catch {} }
      return
    }
    return sendSseText(res, '恢复正常')
  }, model => withRuntime(dir, { getProvider: modelProvider(model) }, async runtime => {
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

    assert.equal((await runtime.send('再说一句')).ok, true)
    assert.equal(runtime.getMessages().at(-1)?.text, '恢复正常')
  }))
}))

await test('Pi SDK 不可用时绝不旁路自写 API loop（主对话与 deliverReport 均为 0 请求）', () => withTemp(dir =>
  withModel((_req, res) => sendSseText(res, '不应被调用'), model => withRuntime(dir, {
    getProvider: modelProvider(model),
    loadPiSdk: async () => { throw new Error('Pi SDK missing') },
  }, async runtime => {
    const sendRes = await runtime.send('你好')
    assert.equal(sendRes.ok, false)
    assert.match(sendRes.error, /Pi SDK missing/)
    assert.equal(model.requests.length, 0)

    const reportRes = await runtime.deliverReport(runtime.sessionId, { promptText: '汇报素材', fallbackText: '兜底文本' })
    assert.equal(reportRes.ok, true)
    assert.equal(reportRes.fallbackUsed, true)
    assert.equal(model.requests.length, 0)
  }))))

await test('保留 sendTurn 测试注入，并提供清晰 executeTurn 单轮执行接点供后续 CLI 复用', () => withTemp(async dir => {
  const localProvider = () => ({ id: 'p', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'm' })
  let seenSendTurn = ''
  const seenUpdates = []
  await withRuntime(dir, {
    sessionFile: join(dir, 'send-turn.json'),
    getProvider: localProvider,
    sendTurn: async text => {
      seenSendTurn = text
      if (text === '缺驱动') throw Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' })
      return { text: '来自 sendTurn' }
    },
  }, async rtSend => {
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
  })

  let capturedTurn = null
  await withRuntime(dir, {
    sessionFile: join(dir, 'exec-turn.json'),
    getProvider: localProvider,
    executeTurn: async turn => {
      capturedTurn = turn
      const toolOut = await turn.executeTool({ id: 'c1', name: 'hello', arguments: '{}' })
      turn.onDelta('cli-', 'cli-')
      turn.onMessage({ role: 'assistant', content: `cli-${toolOut}` })
      return { text: `cli-${toolOut}`, steps: 1 }
    },
  }, async rtExec => {
    rtExec.tools.register({ name: 'hello', description: 'hi', execute: async () => 'ok' })
    assert.equal((await rtExec.send('走执行接点')).ok, true)
    assert.equal(capturedTurn?.sessionId, rtExec.sessionId)
    assert.equal(capturedTurn?.epoch, rtExec.epoch)
    assert.equal(capturedTurn?.tools.map(t => t.function.name).join(','), 'hello')
    assert.equal(rtExec.getMessages().at(-1)?.text, 'cli-ok')
  })
}))

await test('deliverReport 经 Pi SDK 且不传工具、不污染会话原文；HTTP 400 toolsUnsupported 在 Pi 内重试成功', () => withTemp(dir =>
  withModel((_req, res, step) => {
    if (step === 1) return sendJson(res, { error: { message: 'tools are not supported by this model' } }, 400)
    return sendSseText(res, step === 2 ? '无工具回答' : '工作台任务已完成啦')
  }, model => withRuntime(dir, { getProvider: modelProvider(model) }, async runtime => {
    runtime.tools.register({ name: 'probe', description: 'p', execute: async () => 'x' })
    assert.equal((await runtime.send('普通问题')).ok, true)
    assert.equal(model.requests.length, 2)
    assert.equal((model.requests[0].body.tools || []).length, 1)
    assert.equal(model.requests[1].body.tools, undefined)
    assert.equal(runtime.getMessages().at(-1)?.text, '无工具回答')

    const report = await runtime.deliverReport(runtime.sessionId, {
      systemPrompt: '你是报告助手', promptText: '脱敏任务完成摘要', fallbackText: '兜底', reportKeys: ['job-1'],
    })
    assert.equal(report.ok, true)
    assert.equal(report.fallbackUsed, false)
    assert.equal(model.requests.length, 3)
    assert.equal(model.requests[2].body.tools, undefined)
    assert.equal(runtime.getMessages().at(-1)?.text, '工作台任务已完成啦')
    assert.equal(runtime.getEntries().some(e => String(e.content).includes('脱敏任务完成摘要')), false)
  }))))

await test('context overflow (400) 经 Pi SDK 二分摘要恢复且不重放已执行工具', () => withTemp(dir => {
  let overflowSent = false
  return withModel((req, res) => {
    if ((req.body.messages?.[0]?.content || '').startsWith('压缩历史')) return sendSseText(res, '已压缩的摘要')
    if (!overflowSent && req.body.messages.some(m => String(m.content).includes('第二轮触发溢出'))) {
      overflowSent = true
      return sendJson(res, { error: { message: 'This model maximum context length is 4096 tokens (context_length_exceeded)' } }, 400)
    }
    return sendSseText(res, overflowSent ? '溢出压缩后回复' : '第一轮回复')
  }, model => withRuntime(dir, { getProvider: modelProvider(model, { contextWindow: 8192 }) }, async runtime => {
    const compactions = []
    runtime.on('context/compaction', e => compactions.push(e.reason))
    assert.equal((await runtime.send('第一轮历史')).ok, true)
    assert.equal((await runtime.send('第二轮触发溢出')).ok, true)
    assert.deepEqual(compactions, ['overflow'])
    assert.equal(runtime.getMessages().at(-1)?.text, '溢出压缩后回复')
    assert.equal(model.requests.at(-1).body.messages.some(m => String(m.content).includes('已压缩的摘要')), true)
  }))
}))

await test('sourceRef:{sessionId,seq} 与 session.entries 真实索引及 voice.js sessionQuery 对齐，且仅附于已完成可见回复', () => withTemp(dir =>
  withModel((_req, res, step) => {
    if (step === 1) return sendSseText(res, '旁白触发的回复')
    if (step === 2) return sendSseToolCall(res, { id: 'tc_v1', name: 'echo_v', args: {} })
    if (step === 3) return sendSseText(res, '工具后的正式回复')
    if (step === 4) return sendSseText(res, '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="x"></｜｜DSML｜｜ calls>')
    return sendJson(res, { error: { message: 'boom' } }, 500)
  }, model => withRuntime(dir, { getProvider: modelProvider(model) }, async runtime => {
    runtime.tools.register({ name: 'echo_v', description: 'e', execute: async () => 'val' })

    // Hidden internal deliver -> visible fish reply (entry[0] hidden user, entry[1] fish reply)
    await runtime.deliver(runtime.sessionId, '内部提醒', { source: { kind: 'schedule' }, wait: true })
    await runtime.send('请调用工具')
    await runtime.send('空回复')
    await runtime.send('触发错误')

    const entries = runtime.getEntries()
    const messages = runtime.getMessages()
    assert.deepEqual(runtime.snapshot().messages, messages)

    for (const msg of messages) {
      if (msg.role === 'user') assert.equal(Object.hasOwn(msg, 'sourceRef'), false)
      if (msg.text.includes('没连上大脑')) assert.equal(Object.hasOwn(msg, 'sourceRef'), false)
    }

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
  }))))

const sendSseToolCalls = (res, calls) => sendSse(res, [{
  choices: [{
    index: 0,
    delta: {
      tool_calls: calls.map((c, index) => ({
        index, id: c.id, type: 'function',
        function: { name: c.name, arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {}) },
      })),
    },
    finish_reason: 'tool_calls',
  }],
}])

await test('真实 Pi SDK 无 12 步硬上限：分页、变化轮询与 work_session_settle_preview 超过 12 步仍正常调用', () => withTemp(dir =>
  withModel((_req, res, step) => {
    if (step <= 10) return sendSseToolCall(res, { id: `p_${step}`, name: 'work_session_list', args: { cursor: step === 1 ? '' : `c_${step - 1}` } })
    if (step <= 13) return sendSseToolCall(res, { id: `poll_${step}`, name: 'poll_status', args: { id: 'job-1' } })
    if (step <= 15) return sendSseToolCall(res, { id: `settle_${step}`, name: 'work_session_settle_preview', args: { sessionRefs: [`s_${String(step).padStart(16, '0')}`] } })
    return sendSseText(res, '全部 15 步完成')
  }, model => withRuntime(dir, {
    getProvider: modelProvider(model),
    workHandoff: () => ({
      owns: name => name === 'work_session_list' || name === 'work_session_settle_preview',
      definitions: workHandoffToolDefs.filter(d => ['work_session_list', 'work_session_settle_preview'].includes(d.function.name)),
      instructions: '## 工作台会话工具指引（仅本轮可用）\n- 测试指引',
      execute: async (name, args) => {
        if (name === 'work_session_list') return { ok: true, data: { items: [args.cursor || 'start'], nextCursor: `c_${args.cursor || '0'}` } }
        return { ok: true, data: { previewId: 'sp_' + 'a'.repeat(24), sessionRefs: args.sessionRefs } }
      },
      persistent: msg => msg,
    }),
  }, async runtime => {
    let pollCount = 0
    runtime.tools.register({
      name: 'poll_status',
      description: 'poll changing progress',
      parameters: { type: 'object', properties: { id: { type: 'string' } } },
      execute: async () => JSON.stringify({ ok: true, progress: ++pollCount }),
    })
    const out = await runtime.send('拉完分页再预览收尾')
    assert.equal(out.ok, true, out.error)
    assert.equal(model.requests.length, 16)
    assert.ok(model.requests[14].body.tools?.some(t => t.function.name === 'work_session_settle_preview'))
    assert.equal(runtime.getMessages().at(-1)?.text, '全部 15 步完成')
  }))))

await test('真实 Pi SDK 防空转仅阻止同名同参重复操作：改参/他工具/同批独立操作可继续，顽固重复有限结束，新消息重置且不泄露敏感参数', () => withTemp(async dir => {
  const sysWithTools = '人格正文\n可用工具：echo、fail_op、work_session_settle_preview。需要时直接调用，不要假装调用过。\n\n## 工作台会话工具指引（仅本轮可用）\n- 工作台指引'
  const toolDefs = [
    { type: 'function', function: { name: 'echo', description: 'e', parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } } } } },
    { type: 'function', function: { name: 'fail_op', description: 'f', parameters: { type: 'object', properties: { id: { type: 'string' } } } } },
    { type: 'function', function: { name: 'work_session_settle_preview', description: 's', parameters: { type: 'object', properties: { sessionRefs: { type: 'array' } } } } },
  ]
  const secret = 'sk-sensitive-arg-do-not-leak'

  // 1) User repro: 3 identical invalid work_session_settle_preview calls block only that signature;
  // other tools, same-batch independent calls, and corrected args keep working; stubborn retries stop finitely.
  const executed = []
  await withModel((_req, res, step) => {
    if (step <= 3) return sendSseToolCall(res, { id: `sp_${step}`, name: 'work_session_settle_preview', args: { sessionRefs: ['bad-ref'] } })
    if (step === 4) {
      return sendSseToolCalls(res, [
        { id: 'sp_4_blocked', name: 'work_session_settle_preview', args: { sessionRefs: ['bad-ref'] } },
        { id: 'echo_4_ok', name: 'echo', args: { a: 42 } },
      ])
    }
    if (step === 5) return sendSseToolCall(res, { id: 'sp_5_fixed', name: 'work_session_settle_preview', args: { sessionRefs: ['s_0000000000000001'] } })
    if (step <= 7) return sendSseToolCall(res, { id: `sp_${step}_blocked`, name: 'work_session_settle_preview', args: { sessionRefs: ['bad-ref'] } })
    return sendSseText(res, '仅重复操作停止')
  }, async model => {
    const res = await runPiDirectTurn({
      provider: { id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' },
      messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '收尾预览' }],
      tools: toolDefs,
      executeTool: async call => {
        executed.push([call.name, call.arguments])
        if (call.name === 'echo') return JSON.stringify({ ok: true, value: 42 })
        const { sessionRefs } = JSON.parse(call.arguments)
        return sessionRefs[0] === 'bad-ref'
          ? JSON.stringify({ ok: false, error: { code: 'INVALID_ARGUMENTS', message: 'bad ref' } })
          : JSON.stringify({ ok: true, previewId: 'sp_' + 'b'.repeat(24) })
      },
      signal: new AbortController().signal,
    })
    assert.deepEqual(executed.map(([n]) => n), [
      'work_session_settle_preview',
      'work_session_settle_preview',
      'work_session_settle_preview',
      'echo',
      'work_session_settle_preview',
    ])
    assert.equal(model.requests[3].body.tools?.length, 3, '阻止重复操作后不能撤掉全部工具')
    assert.match(model.requests[3].body.messages.findLast(m => m.role === 'tool').content, /已阻止再次执行完全相同的调用/)
    assert.equal(model.requests[4].body.tools?.length, 3, '同批独立工具可继续执行')
    assert.equal(model.requests[5].body.tools?.length, 3, '改参后可继续执行')
    assert.equal(model.requests[7].body.tools, undefined, '顽固只重复被拦操作须有限结束')
    const finalSys = model.requests[7].body.messages[0].content
    assert.equal(finalSys.includes('可用工具：'), false)
    assert.equal(finalSys.includes('当前没有可用工具'), false)
    assert.equal(finalSys.includes('工作台会话工具指引'), false)
    assert.match(finalSys, /重复操作/)
    assert.match(finalSys, /并非所有工具或用户权限被禁用|不代表所有工具或用户权限被禁用/)
    assert.equal(res.text, '仅重复操作停止')
  })

  // 2) no_progress with reordered JSON keys + secret argument stops finitely after blocked retries and resets on new user message
  await withModel((req, res) => {
    const userText = String(req.body.messages.findLast(m => m.role === 'user')?.content || '')
    if (userText === '新消息') {
      const idx = req.body.messages.findLastIndex(m => m.role === 'user')
      return req.body.messages.slice(idx + 1).some(m => m.role === 'tool')
        ? sendSseText(res, '新消息已重置')
        : sendSseToolCall(res, { id: 'np_reset', name: 'echo', args: { a: 1, b: secret } })
    }
    const toolCount = req.body.messages.filter(m => m.role === 'tool').length
    if (toolCount < 5) {
      return sendSseToolCall(res, { id: `np_${toolCount + 1}`, name: 'echo', args: toolCount === 1 ? { b: secret, a: 1 } : { a: 1, b: secret } })
    }
    return sendSseText(res, '无进展重复已停')
  }, model => withRuntime(dir, { getProvider: modelProvider(model) }, async runtime => {
    let echoRuns = 0
    runtime.tools.register({
      name: 'echo',
      description: 'e',
      parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } } },
      execute: async () => { echoRuns += 1; return '{"ok":true,"same":1}' },
    })
    assert.equal((await runtime.send('第一轮重复')).ok, true)
    assert.equal(echoRuns, 3)
    const finalReq = model.requests[5].body
    assert.equal(finalReq.tools, undefined)
    assert.equal(finalReq.messages[0].content.includes(secret), false)
    assert.equal(finalReq.messages[0].content.includes('当前没有可用工具'), false)
    assert.match(finalReq.messages[0].content, /不代表所有工具或用户权限被禁用/)
    assert.equal(runtime.getMessages().at(-1)?.text, '无进展重复已停')

    // Next message resets the guard so the exact same call can execute again
    assert.equal((await runtime.send('新消息')).ok, true)
    assert.equal(echoRuns, 4)
    assert.equal(model.requests[6].body.tools?.length, 1)
    assert.equal(runtime.getMessages().at(-1)?.text, '新消息已重置')
  }))

  // 3) Same-batch [echo(7) x3, fail_op(ok)] runs 3 echo + 1 fail_op without disabling tools
  const batchExecuted = []
  await withModel((_req, res, step) => {
    if (step === 1) {
      return sendSseToolCalls(res, [
        ...[1, 2, 3].map(i => ({ id: `b_${i}`, name: 'echo', args: { a: 7 } })),
        { id: 'b_indep', name: 'fail_op', args: { id: 'independent' } },
      ])
    }
    return sendSseText(res, '同批独立操作完成')
  }, async model => {
    const res = await runPiDirectTurn({
      provider: { id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' },
      messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '批处理' }],
      tools: toolDefs,
      executeTool: async call => { batchExecuted.push(call.name); return 'same' },
      signal: new AbortController().signal,
    })
    assert.deepEqual(batchExecuted, ['echo', 'echo', 'echo', 'fail_op'])
    assert.equal(model.requests[1].body.tools?.length, 3)
    assert.equal(res.text, '同批独立操作完成')
  })

  // 4) failures with different args do NOT falsely stop
  let diffFailRuns = 0
  await withModel((_req, res, step) => {
    if (step <= 4) return sendSseToolCall(res, { id: `df_${step}`, name: 'fail_op', args: { id: `item-${step}` } })
    return sendSseText(res, '第4项成功')
  }, async model => {
    const res = await runPiDirectTurn({
      provider: { id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' },
      messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '逐项查' }],
      tools: toolDefs,
      executeTool: async call => {
        diffFailRuns += 1
        const { id } = JSON.parse(call.arguments)
        return id === 'item-4' ? JSON.stringify({ ok: true, id }) : JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } })
      },
      signal: new AbortController().signal,
    })
    assert.equal(diffFailRuns, 4)
    assert.equal(model.requests[4].body.tools?.length, 3)
    assert.equal(res.text, '第4项成功')
  })
}))

await test('真实 Pi SDK 动态撤权（部分与全部）、toolsUnsupported 提示清理与 12 步后明确取消', async () => {
  const sysWithTools = '人格正文\n可用工具：keep_tool、temp_tool。需要时直接调用，不要假装调用过。\n\n## 工作台会话工具指引（仅本轮可用）\n- 工作台指引'
  let allowKeep = true
  let allowTemp = true
  const defs = () => [
    ...(allowKeep ? [{ type: 'function', function: { name: 'keep_tool', description: 'k', parameters: { type: 'object', properties: { n: { type: 'number' } } } } }] : []),
    ...(allowTemp ? [{ type: 'function', function: { name: 'temp_tool', description: 't', parameters: { type: 'object', properties: {} } } }] : []),
  ]
  const executed = []
  await withModel((_req, res, step) => {
    if (step === 1) return sendSseToolCall(res, { id: 'rev_1', name: 'temp_tool', args: {} })
    if (step === 2) { allowKeep = false; return sendSseToolCall(res, { id: 'rev_2', name: 'keep_tool', args: { n: 1 } }) }
    return sendSseText(res, '工具撤回后照常回复')
  }, async model => {
    const res = await runPiDirectTurn({
      provider: { id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' },
      messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '撤权' }],
      tools: defs(),
      refreshTools: defs,
      executeTool: async call => {
        executed.push(call.name)
        allowTemp = false
        return 'ok'
      },
      signal: new AbortController().signal,
    })
    assert.deepEqual(executed, ['temp_tool'])
    assert.equal(model.requests[2].body.tools, undefined)
    const sysAfterRevoke = model.requests[2].body.messages[0].content
    assert.equal(sysAfterRevoke.includes('可用工具：'), false)
    assert.equal(sysAfterRevoke.includes('工作台会话工具指引'), false)
    assert.match(sysAfterRevoke, /工具已不可用或已撤回/)
    assert.equal(res.text, '工具撤回后照常回复')
  })

  // toolsUnsupported strips tool availability hints and limits wording to this request only
  for (const errBody of [
    { error: { message: 'tools are not supported' } },
    { error: { code: 'unsupported_parameter', param: 'tools', message: "Unsupported parameter: 'tools'" } },
  ]) {
    await withModel((_req, res, step) => {
      if (step === 1) return sendJson(res, errBody, 400)
      return sendSseText(res, '降级纯聊')
    }, async model => {
      const res = await runPiDirectTurn({
        provider: { id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' },
        messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '你好' }],
        tools: [{ type: 'function', function: { name: 'keep_tool', description: 'k', parameters: { type: 'object', properties: {} } } }],
        executeTool: async () => 'no',
        signal: new AbortController().signal,
      })
      assert.equal(model.requests.length, 2)
      assert.equal(model.requests[1].body.tools, undefined)
      const degradedSys = model.requests[1].body.messages[0].content
      assert.equal(degradedSys.includes('可用工具：'), false)
      assert.equal(degradedSys.includes('当前没有可用工具'), false)
      assert.equal(degradedSys.includes('工作台会话工具指引'), false)
      assert.match(degradedSys, /仅本次模型接口未接受工具调用参数/)
      assert.match(degradedSys, /不能据此判断插件、工具或用户权限已被关闭/)
      assert.match(degradedSys, /不要从历史回复推断当前权限/)
      assert.equal(res.text, '降级纯聊')
    })
  }

  // Non-capability 400/422 errors (schema/params/pairing/history/user's exact Astra error) MUST NOT downgrade or retry without tools
  for (const [status, errBody] of [
    [400, { error: { message: "On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings." } }],
    [400, { error: { code: 'invalid_function_parameters', param: 'tools[0].function.parameters', message: "Invalid schema for function 'work_session_settle_preview': bad schema sk-err-secret" } }],
    [400, { error: { message: "Invalid schema for function 'work_session_settle_preview': missing properties" } }],
    [400, { error: { param: 'messages[2].tool_call_id', message: "An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'" } }],
    [400, { error: { param: 'tool_choice', message: 'tool_choice is not supported' } }],
    [422, { error: { message: "Tool 'keep_tool' is not supported" } }],
    [400, { error: { code: 'invalid_parameter', param: 'tools', message: 'tools must be a valid array' } }],
    [400, { error: { code: 'unsupported_parameter', param: 'tools[0].function.strict', message: 'Unsupported parameter: tools[0].function.strict' } }],
    [400, { error: { message: 'Function arguments must be valid JSON' } }],
  ]) {
    await withModel((_req, res) => sendJson(res, errBody, status), async model => {
      await assert.rejects(
        runPiDirectTurn({
          provider: { id: 'p', baseUrl: model.baseUrl, apiKey: 'sk-err-secret', model: 'm' },
          messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '你好' }],
          tools: [{ type: 'function', function: { name: 'keep_tool', description: 'k', parameters: { type: 'object', properties: {} } } }],
          executeTool: async () => 'no',
          signal: new AbortController().signal,
        }),
        err => {
          assert.equal(err.status, status)
          assert.equal(String(err.message).includes('sk-err-secret'), false)
          assert.equal(String(err.detail || '').includes('sk-err-secret'), false)
          return true
        },
      )
      assert.equal(model.requests.length, 1, `must not downgrade on ${JSON.stringify(errBody)}`)
    })
  }

  // explicit abort past step 12 stops immediately without extra request
  const ac = new AbortController()
  await withModel((_req, res, step) => sendSseToolCall(res, { id: `ab_${step}`, name: 'page', args: { p: step } }), async model => {
    let calls = 0
    await assert.rejects(
      runPiDirectTurn({
        provider: { id: 'p', baseUrl: model.baseUrl, apiKey: 'k', model: 'm' },
        messages: [{ role: 'user', content: '翻页直到取消' }],
        tools: [{ type: 'function', function: { name: 'page', description: 'p', parameters: { type: 'object', properties: { p: { type: 'number' } } } } }],
        executeTool: async () => {
          calls += 1
          if (calls === 14) ac.abort(Object.assign(new Error('owner stop'), { name: 'AbortError' }))
          return JSON.stringify({ ok: true, page: calls })
        },
        signal: ac.signal,
      }),
      { name: 'AbortError' },
    )
    assert.equal(calls, 14)
    assert.equal(model.requests.length, 14)
  })
})

function responsesSse(events) {
  const body = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

function responsesToolEvents({ id, callId, itemId, name, args, reasoningId, encrypted, summary }) {
  const argsJson = JSON.stringify(args)
  const reasoningItem = {
    id: reasoningId,
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: summary }],
    encrypted_content: encrypted,
  }
  const callItem = { id: itemId, type: 'function_call', call_id: callId, name, arguments: argsJson, status: 'completed' }
  return [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: reasoningId, type: 'reasoning', summary: [] } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: summary },
    { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
    { type: 'response.output_item.added', output_index: 1, item: { id: itemId, type: 'function_call', call_id: callId, name, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: argsJson },
    { type: 'response.function_call_arguments.done', output_index: 1, arguments: argsJson },
    { type: 'response.output_item.done', output_index: 1, item: callItem },
    {
      type: 'response.completed',
      response: { id, status: 'completed', output: [reasoningItem, callItem], usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 } },
    },
  ]
}

function responsesTextEvents({ id, msgId, text }) {
  const item = { id: msgId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
  return [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: msgId, type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: { id, status: 'completed', output: [item], usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } },
    },
  ]
}

await test('官方 OpenAI GPT-6 有工具轮次直走 /v1/responses：无默认 none、保留加密推理上下文不落盘不展示、支持非严格可选 schema、动态撤权/中止/防空转/脱敏', () => withTemp(async dir => {
  const apiKey = 'sk-openai-astra-secret-999'
  const cot1 = 'INTERNAL_COT_STEP_1'
  const cot2 = 'INTERNAL_COT_STEP_2'
  const enc1 = 'ENC_REASONING_BLOB_1'
  const enc2 = 'ENC_REASONING_BLOB_2'
  const requests = []
  const executed = []
  const deltas = []
  let allowRevokable = true
  let validateHits = 0

  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url: String(url), auth: new Headers(init.headers).get('authorization'), body })
    if (requests.length === 1) {
      return responsesSse(responsesToolEvents({
        id: 'resp_1', callId: 'call_a1', itemId: 'fc_a1', name: 'settle_preview',
        args: { sessionRefs: ['s_0000000000000001'] },
        reasoningId: 'rs_1', encrypted: enc1, summary: cot1,
      }))
    }
    if (requests.length === 2) {
      allowRevokable = false
      return responsesSse(responsesToolEvents({
        id: 'resp_2', callId: 'call_a2', itemId: 'fc_a2', name: 'settle_preview',
        args: { sessionRefs: ['s_0000000000000002'], inactiveDays: 30 },
        reasoningId: 'rs_2', encrypted: enc2, summary: cot2,
      }))
    }
    return responsesSse(responsesTextEvents({ id: 'resp_3', msgId: 'msg_final', text: 'Responses 最终答复' }))
  }

  await withRuntime(dir, {
    fetchImpl,
    lockSelection: () => ({
      executor: 'pi',
      provider: { id: 'api.custom', baseUrl: 'https://api.openai.com/v1', apiKey, model: 'gpt-6.3-astra' },
      validateTarget: () => { validateHits += 1 },
    }),
  }, async runtime => {
    runtime.tools.register({
      name: 'settle_preview',
      description: 'preview with optional field',
      parameters: {
        type: 'object',
        properties: { sessionRefs: { type: 'array', items: { type: 'string' } }, inactiveDays: { type: 'integer' } },
        required: ['sessionRefs'],
      },
      execute: async args => {
        executed.push(args)
        return JSON.stringify({ ok: true, count: executed.length })
      },
    })
    runtime.tools.register({
      name: 'temp_tool',
      description: 'revocable',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'should-not-run',
    }, { when: () => allowRevokable })
    runtime.subscribe(() => {
      const last = runtime.getMessages().at(-1)
      if (last?.streaming) deltas.push(last.text)
    })

    const out = await runtime.send('帮我预览收尾')
    assert.equal(out.ok, true, out.error)
    assert.equal(requests.length, 3)
    assert.ok(validateHits >= 3)
    assert.equal(executed.length, 2)
    assert.deepEqual(executed[0], { sessionRefs: ['s_0000000000000001'] })
    assert.deepEqual(executed[1], { sessionRefs: ['s_0000000000000002'], inactiveDays: 30 })

    // Every request stays on /v1/responses with store:false, encrypted reasoning include, no default effort:'none', non-strict tools
    for (const req of requests) {
      assert.equal(req.url, 'https://api.openai.com/v1/responses')
      assert.equal(req.auth, `Bearer ${apiKey}`)
      assert.equal(req.body.model, 'gpt-6.3-astra')
      assert.equal(req.body.store, false)
      assert.equal(req.body.reasoning, undefined)
      assert.ok(Array.isArray(req.body.include) && req.body.include.includes('reasoning.encrypted_content'))
      assert.equal(req.body.max_output_tokens, 4096)
    }
    // Step 1 exposes both tools with explicit strict:false and preserves optional inactiveDays
    assert.deepEqual(requests[0].body.tools.map(t => t.name), ['settle_preview', 'temp_tool'])
    for (const tool of requests[0].body.tools) {
      assert.equal(tool.type, 'function')
      assert.equal(tool.strict, false)
    }
    assert.deepEqual(requests[0].body.tools[0].parameters.required, ['sessionRefs'])
    assert.ok(Object.hasOwn(requests[0].body.tools[0].parameters.properties, 'inactiveDays'))

    // Step 2 replays reasoning.encrypted_content + function_call (fc_a1/call_a1) + function_call_output (call_a1)
    const r2Input = requests[1].body.input
    assert.ok(r2Input.some(i => i.type === 'reasoning' && i.id === 'rs_1' && i.encrypted_content === enc1))
    assert.ok(r2Input.some(i => i.type === 'function_call' && i.id === 'fc_a1' && i.call_id === 'call_a1' && i.status === 'completed'))
    assert.ok(r2Input.some(i => i.type === 'function_call_output' && i.call_id === 'call_a1' && i.output === '{"ok":true,"count":1}'))

    // Step 3 keeps both reasoning items, exact call_ids, explicit strict:false, and reflects dynamic revocation of temp_tool
    assert.deepEqual(requests[2].body.tools.map(t => t.name), ['settle_preview'])
    assert.equal(requests[2].body.tools[0].strict, false)
    const r3Input = requests[2].body.input
    assert.ok(r3Input.some(i => i.type === 'reasoning' && i.id === 'rs_2' && i.encrypted_content === enc2))
    assert.ok(r3Input.some(i => i.type === 'function_call' && i.id === 'fc_a2' && i.call_id === 'call_a2'))
    assert.ok(r3Input.some(i => i.type === 'function_call_output' && i.call_id === 'call_a2' && i.output === '{"ok":true,"count":2}'))

    // Reasoning summary & encrypted_content NEVER leak to streaming deltas, messages, entries, or disk file
    assert.equal(runtime.getMessages().at(-1)?.text, 'Responses 最终答复')
    const persisted = JSON.stringify(runtime.getEntries())
    assert.equal(persisted.includes(cot1) || persisted.includes(cot2), false)
    assert.equal(persisted.includes(enc1) || persisted.includes(enc2), false)
    assert.equal(deltas.join('').includes(cot1) || deltas.join('').includes(cot2), false)
  })

  // Full revocation, anti-spin, abort, credential redaction on /v1/responses + no downgrade on user's exact error
  const fullRevokeReqs = []
  let keepTool = true
  const revRes = await runPiDirectTurn({
    provider: { id: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey, model: 'gpt-6.3-astra' },
    messages: [{ role: 'system', content: '可用工具：t1。需要时直接调用，不要假装调用过。' }, { role: 'user', content: '撤' }],
    tools: [{ type: 'function', function: { name: 't1', description: 'd', parameters: { type: 'object', properties: {} } } }],
    refreshTools: () => (keepTool ? [{ type: 'function', function: { name: 't1', description: 'd', parameters: { type: 'object', properties: {} } } }] : []),
    executeTool: async () => { keepTool = false; return 'ok' },
    signal: new AbortController().signal,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      fullRevokeReqs.push({ url: String(url), body })
      return fullRevokeReqs.length === 1
        ? responsesSse(responsesToolEvents({ id: 'rv1', callId: 'call_rv', itemId: 'fc_rv', name: 't1', args: {}, reasoningId: 'rs_rv', encrypted: enc1, summary: cot1 }))
        : responsesSse(responsesTextEvents({ id: 'rv2', msgId: 'msg_rv', text: '全撤后仍同协议' }))
    },
  })
  assert.equal(revRes.text, '全撤后仍同协议')
  assert.equal(fullRevokeReqs[1].url, 'https://api.openai.com/v1/responses')
  assert.equal(fullRevokeReqs[1].body.tools, undefined)
  assert.equal(JSON.stringify(fullRevokeReqs[1].body.input[0]).includes('可用工具：'), false)

  const errReqs = []
  await assert.rejects(
    runPiDirectTurn({
      provider: { id: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey, model: 'gpt-6.3-astra' },
      messages: [{ role: 'user', content: '错' }],
      tools: [{ type: 'function', function: { name: 't1', description: 'd', parameters: { type: 'object', properties: {} } } }],
      executeTool: async () => 'x',
      signal: new AbortController().signal,
      fetchImpl: async (url, init) => {
        errReqs.push({ url: String(url), body: JSON.parse(init.body) })
        return Response.json({
          error: { message: `On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. key=${apiKey}` },
        }, { status: 400 })
      },
    }),
    err => err.status === 400 && !String(err.message).includes(apiKey) && !String(err.detail || '').includes(apiKey),
  )
  assert.equal(errReqs.length, 1)
  assert.equal(errReqs[0].url, 'https://api.openai.com/v1/responses')

  const spinExec = []
  const spinReqs = []
  const spinRes = await runPiDirectTurn({
    provider: { id: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey, model: 'gpt-6.3-astra' },
    messages: [{ role: 'user', content: '空转' }],
    tools: [
      { type: 'function', function: { name: 't1', description: 'd', parameters: { type: 'object', properties: { x: { type: 'number' } } } } },
      { type: 'function', function: { name: 't2', description: 'd', parameters: { type: 'object', properties: {} } } },
    ],
    executeTool: async call => {
      spinExec.push(call.name)
      return call.name === 't1' ? '{"ok":false,"error":{"code":"BAD"}}' : '{"ok":true}'
    },
    signal: new AbortController().signal,
    fetchImpl: async (_url, init) => {
      spinReqs.push(JSON.parse(init.body))
      const n = spinReqs.length
      if (n <= 3) return responsesSse(responsesToolEvents({ id: `rs${n}`, callId: `c${n}`, itemId: `fc_${n}`, name: 't1', args: { x: 1 }, reasoningId: `r${n}`, encrypted: enc1, summary: cot1 }))
      if (n === 4) return responsesSse(responsesToolEvents({ id: 'rs4', callId: 'c4', itemId: 'fc_4', name: 't2', args: {}, reasoningId: 'r4', encrypted: enc2, summary: cot2 }))
      return responsesSse(responsesTextEvents({ id: 'rs5', msgId: 'm5', text: 'Responses 防空转自救完成' }))
    },
  })
  assert.equal(spinRes.text, 'Responses 防空转自救完成')
  assert.deepEqual(spinExec, ['t1', 't1', 't1', 't2'])
  assert.equal(spinReqs[3].tools.length, 2)

  const ac = new AbortController()
  let abReqs = 0
  await assert.rejects(
    runPiDirectTurn({
      provider: { id: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey, model: 'gpt-6.3-astra' },
      messages: [{ role: 'user', content: '取消' }],
      tools: [{ type: 'function', function: { name: 't1', description: 'd', parameters: { type: 'object', properties: {} } } }],
      executeTool: async () => { ac.abort(Object.assign(new Error('stop'), { name: 'AbortError' })); return 'ok' },
      signal: ac.signal,
      fetchImpl: async () => {
        abReqs += 1
        return responsesSse(responsesToolEvents({ id: 'ab1', callId: 'cab1', itemId: 'fc_ab1', name: 't1', args: {}, reasoningId: 'rab1', encrypted: enc1, summary: cot1 }))
      },
    }),
    { name: 'AbortError' },
  )
  assert.equal(abReqs, 1)
}))

await test('Pi SDK 协议路由边界：仅精确 HTTPS api.openai.com + GPT-6 + 有工具走 /v1/responses，runPiCompletion 同步适配，DeepSeek/无工具/gpt-60/第三方不变', async () => {
  const sampleTool = [{ type: 'function', function: { name: 'ping', description: 'p', parameters: { type: 'object', properties: { a: { type: 'string' } } } } }]
  const cases = [
    ['https://api.openai.com/v1', 'gpt-6.3-astra', sampleTool, '/v1/responses'],
    ['https://API.OpenAI.com:443/v1/', 'gpt-6.3-astra-2026-12-01', sampleTool, '/v1/responses'],
    ['https://api.openai.com/v1', 'gpt-6', sampleTool, '/v1/responses'],
    ['https://api.openai.com/v1', 'GPT-6-luna', sampleTool, '/v1/responses'],
    ['https://api.openai.com/v1', 'gpt-6.3-astra', [], '/v1/chat/completions'],
    ['https://api.openai.com/v1', 'gpt-60', sampleTool, '/v1/chat/completions'],
    ['https://api.openai.com/v1', 'gpt-60-astra', sampleTool, '/v1/chat/completions'],
    ['https://api.openai.com/v1', 'gpt-5', sampleTool, '/v1/chat/completions'],
    ['http://api.openai.com/v1', 'gpt-6.3-astra', sampleTool, '/v1/chat/completions'],
    ['https://api.openai.com:8443/v1', 'gpt-6.3-astra', sampleTool, '/v1/chat/completions'],
    ['https://api.openai.com.example/v1', 'gpt-6.3-astra', sampleTool, '/v1/chat/completions'],
    ['https://proxy.example/api.openai.com/v1', 'gpt-6.3-astra', sampleTool, '/v1/chat/completions'],
    ['https://api.deepseek.com/v1', 'deepseek-chat', sampleTool, '/v1/chat/completions'],
  ]
  for (const [baseUrl, model, tools, expectedSuffix] of cases) {
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) })
      return expectedSuffix === '/v1/responses'
        ? responsesSse(responsesTextEvents({ id: 'r1', msgId: 'm1', text: 'ok' }))
        : Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    }
    const res = await runPiDirectTurn({
      provider: { id: 'p', baseUrl, apiKey: 'sk-test-key', model },
      messages: [{ role: 'user', content: 'hi' }],
      tools,
      executeTool: async () => 'x',
      signal: new AbortController().signal,
      fetchImpl,
    })
    assert.equal(res.text, 'ok')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, new URL(baseUrl).href.replace(/\/$/, '') + expectedSuffix.replace('/v1', ''), `${baseUrl} ${model}`)
    if (expectedSuffix === '/v1/chat/completions' && baseUrl === 'https://api.deepseek.com/v1') {
      assert.equal(seen[0].body.max_tokens, 4096)
    }
  }

  // runPiCompletion adapts when tools are present on official GPT-6, stays on chat/completions without tools
  const compWithTools = []
  const compOut = await runPiCompletion({
    provider: { id: 'api.custom', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-comp-key', model: 'gpt-6.3-astra' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: sampleTool,
    fetchImpl: async (url, init) => {
      compWithTools.push({ url: String(url), body: JSON.parse(init.body) })
      return responsesSse(responsesToolEvents({
        id: 'rc1', callId: 'call_c1', itemId: 'fc_c1', name: 'ping', args: { a: 'v' },
        reasoningId: 'rs_c1', encrypted: 'ENC_COMP', summary: 'COT_COMP',
      }))
    },
  })
  assert.equal(compWithTools[0].url, 'https://api.openai.com/v1/responses')
  assert.equal(compWithTools[0].body.store, false)
  assert.equal(compWithTools[0].body.reasoning, undefined)
  assert.ok(compWithTools[0].body.include.includes('reasoning.encrypted_content'))
  assert.equal(compWithTools[0].body.tools[0].strict, false)
  assert.equal(JSON.stringify(compOut).includes('ENC_COMP') || JSON.stringify(compOut).includes('COT_COMP'), false)
  assert.equal(compOut.toolCalls[0].function.name, 'ping')

  const compNoTools = []
  await runPiCompletion({
    provider: { id: 'api.custom', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-comp-key', model: 'gpt-6.3-astra' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    fetchImpl: async (url, init) => {
      compNoTools.push({ url: String(url), body: JSON.parse(init.body) })
      return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'plain' }, finish_reason: 'stop' }] })
    },
  })
  assert.equal(compNoTools[0].url, 'https://api.openai.com/v1/chat/completions')

  // Guard: default loadPiSdk exports streamResponsesSimple
  const sdk = await loadPiSdk()
  assert.equal(typeof sdk.streamResponsesSimple, 'function')
})

await test('build-pi.mjs 独立单文件打包产物在无 node_modules 的隔离目录中可真实运行 Pi SDK', () => withTemp(async dir => {
  const built = buildPiSdk(join(dir, 'companion'))
  assert.ok(built.bytes > 100_000 && built.bytes < 2_000_000, `unexpected bundle size: ${built.bytes}`)

  await withModel((_req, res) => sendSseText(res, '打包产物直连成功'), async model => {
    const script = join(dir, 'probe.mjs')
    writeFileSync(script, `
import { runAgentLoop, streamSimple, streamResponsesSimple } from ${JSON.stringify(pathToFileURL(built.outfile).href)}
import assert from 'node:assert/strict'
const model = {
  id: 'bundle-m', name: 'bundle-m', api: 'openai-completions', provider: 'custom',
  baseUrl: ${JSON.stringify(model.baseUrl)}, reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
  compat: { supportsDeveloperRole: false, supportsStore: false, supportsFinishReason: false, supportsMidConvoSystemMessages: false },
}
let text = '', errorMessage = ''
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

// Verify bundled streamResponsesSimple multi-turn SSE tool round-trip with zero node_modules
const respReqs = []
const respModel = {
  id: 'gpt-6.3-astra', name: 'gpt-6.3-astra', api: 'openai-responses', provider: 'openai',
  baseUrl: 'https://api.openai.com/v1', reasoning: true, thinkingLevelMap: { off: null },
  input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
  compat: {
    supportsDeveloperRole: true, supportsMidConvoSystemMessages: false, supportsStrictMode: true,
    supportsOpenAIGrammarTools: false, supportsAdditionalTools: false, supportsToolSearch: false, supportsMaxOutputTokens: true,
  },
}
const sse = events => new Response(events.map(e => 'event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n').join(''), {
  status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' },
})
const respFetch = async (url, init) => {
  respReqs.push({ url: String(url), body: JSON.parse(init.body) })
  if (respReqs.length === 1) {
    const r = { id: 'rs_b1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'COT_B' }], encrypted_content: 'ENC_B' }
    const c = { id: 'fc_b1', type: 'function_call', call_id: 'call_b1', name: 'ping', arguments: '{"x":1}', status: 'completed' }
    return sse([
      { type: 'response.created', response: { id: 'rb1', status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', output_index: 0, item: r },
      { type: 'response.output_item.done', output_index: 1, item: c },
      { type: 'response.completed', response: { id: 'rb1', status: 'completed', output: [r, c], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
    ])
  }
  const m = { id: 'msg_b2', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'BUNDLE_RESPONSES_OK', annotations: [] }] }
  return sse([
    { type: 'response.created', response: { id: 'rb2', status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item: m },
    { type: 'response.completed', response: { id: 'rb2', status: 'completed', output: [m], usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 } } },
  ])
}
let respText = '', respErr = '', toolRuns = 0
await runAgentLoop(
  [{ role: 'user', content: 'run tool', timestamp: Date.now() }],
  {
    messages: [],
    tools: [{
      name: 'ping', label: 'ping', description: 'p', schema: { type: 'object', properties: { x: { type: 'number' } } }, parameters: { type: 'object' },
      execute: async () => { toolRuns += 1; return { content: [{ type: 'text', text: 'pong' }], details: {} } },
    }],
  },
  { model: respModel, apiKey: 'sk-bundle-key', convertToLlm: m => m },
  event => {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (event.message.stopReason === 'error') respErr = event.message.errorMessage || 'error'
      respText = event.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
    }
  },
  AbortSignal.timeout(10_000),
  (m, ctx, opts) => streamResponsesSimple(m, ctx, {
    ...opts, fetch: respFetch, maxRetries: 0,
    onPayload: p => ({ ...p, include: [...new Set([...(Array.isArray(p.include) ? p.include : []), 'reasoning.encrypted_content'])] }),
  }),
)
assert.equal(respErr, '')
assert.equal(respText, 'BUNDLE_RESPONSES_OK')
assert.equal(toolRuns, 1)
assert.equal(respReqs.length, 2)
assert.equal(respReqs[0].url, 'https://api.openai.com/v1/responses')
assert.equal(respReqs[0].body.store, false)
assert.equal(respReqs[0].body.reasoning, undefined)
assert.ok(respReqs[0].body.include.includes('reasoning.encrypted_content'))
assert.equal(respReqs[0].body.tools[0].strict, false)
assert.equal(respReqs[0].body.tools[0].parameters.required, undefined)
assert.ok(respReqs[1].body.input.some(i => i.type === 'reasoning' && i.encrypted_content === 'ENC_B'))
assert.ok(respReqs[1].body.input.some(i => i.type === 'function_call' && i.id === 'fc_b1' && i.call_id === 'call_b1'))
assert.ok(respReqs[1].body.input.some(i => i.type === 'function_call_output' && i.call_id === 'call_b1' && i.output === 'pong'))
console.log('ISOLATED_PI_BUNDLE_OK')
`)
    const child = spawn(process.execPath, [script], {
      cwd: dir,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = '', err = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
    const [code] = await once(child, 'exit')
    assert.equal(code, 0, err || out)
    assert.match(out, /ISOLATED_PI_BUNDLE_OK/)
    assert.equal(model.requests.length, 1)
    assert.equal(model.requests[0].headers.authorization, 'Bearer bundle-key')
    assert.equal(model.requests[0].body.model, 'bundle-m')
  })
}, 'cf-pi-bundle-'))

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
