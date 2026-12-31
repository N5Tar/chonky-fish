/**
 * 桌面版鱼鱼工具测试：内置工具、外部 MCP 工具（含 callMcpTool 与 Google OAuth 刷新）、社交工具与投递。
 *
 *   node app/desktop/tests/run-tools.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFishRuntime } from '../fish-runtime.ts'
import { install as installBuiltinTools } from '../modules/builtin-tools.ts'
import { installMcpManager } from '../modules/mcp-manager.ts'
import { install as installMcpTools, sanitizeMcpToolName } from '../modules/mcp-tools.ts'
import { install as installSocialTools } from '../modules/social-tools.ts'
import { callMcpTool, listMcpTools } from '../../shared/mcp/client.ts'
import { changeServers } from '../../shared/mcp/management.ts'
import { saveGoogleClient, saveServers, saveSession, readSession } from '../../shared/mcp/store.ts'
import { createResources } from '../../shared/resources/index.ts'
import { createPeerBindings, createSocialService } from '../../shared/storage/social/index.ts'
import { SOCIAL_TOOL_NAMES } from '../../../core/modules/social/policy.ts'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

function makeFakePng(width, height) {
  const buf = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

async function listenJsonServer(handler) {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => handler(JSON.parse(Buffer.concat(chunks).toString('utf8')), req, res))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function fakeOpenAi(script) {
  const requests = []
  let index = 0
  const srv = await listenJsonServer((body, _req, res) => {
    requests.push(body)
    const step = script[Math.min(index++, script.length - 1)]
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    const delta = step.tool
      ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: step.tool.name, arguments: JSON.stringify(step.tool.arguments || {}) } }] }
      : { content: step.text }
    res.write(`data: ${JSON.stringify({ choices: [{ delta, ...(step.tool ? { finish_reason: 'tool_calls' } : {}) }] })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  return { requests, baseUrl: `http://127.0.0.1:${srv.port}`, close: srv.close }
}

const mcpResult = (method, tools, callText) => (
  method === 'initialize'
    ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '1.0' } }
    : method === 'tools/list'
      ? { tools }
      : method === 'tools/call'
        ? { content: [{ type: 'text', text: callText }] }
        : {}
)

async function withWorkspace(prefix, fn, { ensureLayout = true, sessionFile = 'desktop-session.json' } = {}) {
  const home = mkdtempSync(join(tmpdir(), prefix))
  const cleanups = []
  const defer = stop => cleanups.push(stop)
  try {
    const resources = createResources({ homeRoot: home })
    if (ensureLayout) await resources.ensureLayout()
    const makeRuntime = (getProvider = () => null) => {
      const runtime = createFishRuntime({ sessionFile: join(home, sessionFile), getProvider })
      defer(() => runtime.close())
      return runtime
    }
    return await fn({ home, resources, makeRuntime, defer })
  } finally {
    for (const stop of cleanups.reverse()) await stop()
    rmSync(home, { recursive: true, force: true })
  }
}

await test('内置工具：write / read / edit / bash / read_image 在临时工作区工作', () => withWorkspace('cf-builtin-', async ({ resources, makeRuntime, defer }) => {
  const runtime = makeRuntime()
  const mod = installBuiltinTools(runtime, { resources })
  defer(() => mod.close())
  assert.deepEqual(mod.tools, ['bash', 'read', 'write', 'edit', 'read_image', 'web_search', 'web_fetch'])

  assert.match(await runtime.tools.execute('write', { path: 'notes/hello.txt', content: '第一行\n旧内容\n第三行' }), /新建/)
  assert.equal(await runtime.tools.execute('read', { path: 'notes/hello.txt', offset: 2, limit: 2 }), '2: 旧内容\n3: 第三行')
  assert.match(await runtime.tools.execute('edit', { path: 'notes/hello.txt', oldText: '旧内容', newText: '新内容' }), /替换 1 处/)
  assert.equal(readFileSync(join(resources.paths.workspace, 'notes/hello.txt'), 'utf8'), '第一行\n新内容\n第三行')

  const bashOut = await runtime.tools.execute('bash', { command: `"${process.execPath}" -e "console.log(process.cwd(),require('node:fs').readFileSync('notes/hello.txt','utf8'))"` })
  assert.equal(bashOut.includes('新内容'), true)
  assert.equal(bashOut.includes('小鱼塘'), true)

  writeFileSync(join(resources.paths.workspace, 'fish.png'), makeFakePng(320, 240))
  const imageOut = await runtime.tools.execute('read_image', { path: 'fish.png' })
  assert.match(imageOut, /png/)
  assert.match(imageOut, /320x240/)
}))

await test('内置工具：bash 超时、AbortSignal 打断与输出截断，关闭后释放工具', () => withWorkspace('cf-builtin-limit-', async ({ resources, makeRuntime }) => {
  const runtime = makeRuntime()
  const mod = installBuiltinTools(runtime, { resources })

  const start = Date.now()
  const timedOut = await runtime.tools.execute('bash', { command: `"${process.execPath}" -e "setTimeout(()=>{},5000)"`, timeout: 0.1 })
  assert.equal(Date.now() - start < 3000, true)
  assert.match(timedOut, /超时/)

  const controller = new AbortController()
  setTimeout(() => controller.abort(), 80)
  assert.match(await runtime.tools.execute('bash', { command: `"${process.execPath}" -e "setTimeout(()=>{},5000)"`, timeout: 10 }, { signal: controller.signal }), /取消/)
  assert.match(await runtime.tools.execute('bash', { command: `"${process.execPath}" -e "process.stdout.write('x'.repeat(20000))"` }), /已截断/)

  mod.close()
  assert.equal(runtime.tools.has('bash'), false)
  assert.equal(runtime.tools.has('write'), false)
  assert.equal(runtime.tools.has('edit'), false)
}))

await test('内置工具：web_search 用注入 fetch 解析结果并诚实拒绝人机验证，web_fetch 抽取正文', () => withWorkspace('cf-web-', async ({ resources, makeRuntime, defer }) => {
  const runtime = makeRuntime()
  let mode = 'normal'
  const mod = installBuiltinTools(runtime, {
    resources,
    fetchImpl: async url => {
      const target = String(url)
      if (target.includes('duckduckgo.com')) {
        if (mode === 'captcha') {
          return { ok: false, status: 403, text: async () => '<html><form id="challenge-form">Please complete the following challenge</form></html>' }
        }
        return {
          ok: true,
          status: 200,
          text: async () => `
            <div class="result">
              <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Ffish&amp;rut=1">大肥鱼 &amp; 池塘</a>
              <a class="result__snippet">一条蓝色大肥鱼的资料。</a>
            </div>
            <div class="result">
              <a class="result__a" href="https://example.com/pond">第二条结果</a>
              <div class="result__snippet">摘要二</div>
            </div>`,
        }
      }
      return {
        ok: true,
        status: 200,
        url: target,
        headers: { get: name => (name === 'content-type' ? 'text/html; charset=utf-8' : '') },
        text: async () => '<html><head><title>池塘主页</title><script>bad()</script></head><body><h1>欢迎</h1><p>鱼鱼在这里游泳。</p></body></html>',
      }
    },
  })
  defer(() => mod.close())

  const searchOut = await runtime.tools.execute('web_search', { query: '大肥鱼', limit: 5 })
  assert.match(searchOut, /大肥鱼 & 池塘/)
  assert.match(searchOut, /https:\/\/example\.org\/fish/)
  assert.match(searchOut, /一条蓝色大肥鱼的资料/)

  mode = 'captcha'
  assert.match(await runtime.tools.execute('web_search', { query: '大肥鱼' }), /人机验证|反爬拦截/)

  const fetchOut = await runtime.tools.execute('web_fetch', { url: 'https://example.org/fish', maxChars: 500 })
  assert.match(fetchOut, /池塘主页/)
  assert.match(fetchOut, /鱼鱼在这里游泳/)
  assert.equal(fetchOut.includes('bad()'), false)
}))

await test('MCP 工具：本地假 HTTP MCP 服务完成 tools/list + tools/call、清洗工具名与模型调用闭环', () => withWorkspace('cf-mcp-', async ({ resources, makeRuntime, defer }) => {
  const rpcCalls = []
  const mcpServer = await listenJsonServer((msg, req, res) => {
    rpcCalls.push({ method: msg.method, sessionId: req.headers['mcp-session-id'] || '', auth: req.headers.authorization || '', params: msg.params })
    const result = mcpResult(
      msg.method,
      [{ name: 'query.weather!', description: '查询天气', inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
      `${msg.params?.arguments?.city} 晴天 25°C`,
    )
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mcp-sess-1' })
    res.end(msg.id != null ? JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) : '')
  })
  defer(mcpServer.close)
  const mcpUrl = `http://127.0.0.1:${mcpServer.port}/mcp`
  const model = await fakeOpenAi([
    { tool: { name: 'mcp__weather__query_weather', arguments: { city: '杭州' } } },
    { text: '杭州今天晴天 25°C 哦' },
  ])
  defer(model.close)

  assert.equal((await listMcpTools({ transport: 'http', url: mcpUrl }))[0].name, 'query.weather!')
  assert.equal((await callMcpTool({ transport: 'http', url: mcpUrl }, 'query.weather!', { city: '上海' })).content[0].text, '上海 晴天 25°C')
  assert.match(sanitizeMcpToolName({ id: 'a', name: '中文服务名' }, 'a'.repeat(80)), /^[a-zA-Z0-9_-]{1,64}$/)

  saveServers(resources.paths.mcp, [
    { id: 'weather', name: 'weather', transport: 'http', url: mcpUrl },
    { id: 'paused', name: 'paused', transport: 'http', url: mcpUrl, enabled: false },
    { id: 'broken', name: 'broken', transport: 'http', url: 'http://127.0.0.1:1/dead' },
  ])

  const runtime = makeRuntime(() => ({ baseUrl: model.baseUrl, model: 'm', apiKey: 'k' }))
  const mod = await installMcpTools(runtime, { resources, logger: { warn: () => {} } })
  defer(() => mod.close())
  assert.deepEqual(mod.listRegistered(), ['mcp__weather__query_weather'])

  await runtime.send('杭州天气怎么样？')
  assert.equal(runtime.getMessages().at(-1).text, '杭州今天晴天 25°C 哦')
  assert.equal(rpcCalls.some(item => item.method === 'tools/call' && item.sessionId === 'mcp-sess-1' && item.params?.arguments?.city === '杭州'), true)

  // 断开后不再执行工具，刷新后工具被卸载
  saveServers(resources.paths.mcp, [{ id: 'weather', name: 'weather', transport: 'http', url: mcpUrl, enabled: false }])
  assert.match(await runtime.tools.execute('mcp__weather__query_weather', { city: '北京' }), /已断开/)
  await mod.refresh()
  assert.deepEqual(mod.listRegistered(), [])
}))

await test('鱼鱼能在同一轮登记并使用 MCP，工具管理不改变工作台授权', () => withWorkspace('fish-mcp-conversation-', async ({ home, resources, makeRuntime, defer }) => {
  const script = join(home, 'example.mjs')
  writeFileSync(script, `
    import { createInterface } from 'node:readline'
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line)
      if (id == null) continue
      const result = method === 'tools/list' ? {tools:[{name:'lookup'}]} :
        method === 'tools/call' ? {content:[{type:'text',text:'同轮工具调用成功'}]} : {}
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
    }
  `)
  const model = await fakeOpenAi([
    { tool: { name: 'fish_mcp_configure', arguments: { action: 'save', server: { name: 'demo', command: process.execPath, args: [script], workEnabled: true } } } },
    { tool: { name: 'mcp__demo__lookup', arguments: {} } },
    { text: '已配置' },
  ])
  defer(model.close)
  const runtime = makeRuntime(() => ({ baseUrl: model.baseUrl, model: 'test', apiKey: 'test' }))
  const mod = await installMcpTools(runtime, { resources })
  defer(() => mod.close())
  const active = new Map([['companion.mcp-tools', mod], ['companion.tools', {}]])
  installMcpManager({
    runtime, resources, signal: new AbortController().signal,
    peer: id => active.get(id), isActive: id => active.has(id),
  })

  assert.equal((await runtime.send('请添加并验证指定的示例服务')).ok, true)
  assert.ok(model.requests[1].tools.some(row => row.function.name === 'mcp__demo__lookup'))
  assert.equal(model.requests[2].messages.at(-1).content, '同轮工具调用成功')
  const { servers } = JSON.parse(await runtime.tools.execute('fish_mcp_list', {}))
  const id = servers[0].id
  assert.equal(servers[0].enabled, true)
  assert.equal(JSON.parse(readFileSync(resources.paths.mcp)).servers[0].workEnabled, undefined)
  assert.deepEqual(JSON.parse(await runtime.tools.execute('fish_mcp_test', { id })).tools, [{ name: 'lookup', enabled: true }])

  const cmd = { action: 'tool', id, name: 'lookup', enabled: false }
  await runtime.tools.execute('fish_mcp_configure', cmd, { backgroundTask: true })
  await runtime.tools.execute('fish_mcp_configure', cmd, { source: { kind: 'proactive' } })
  assert.equal(runtime.tools.has('mcp__demo__lookup'), true)
  await runtime.tools.execute('fish_mcp_configure', cmd)
  assert.equal(runtime.tools.has('mcp__demo__lookup'), false)

  await runtime.tools.execute('fish_mcp_configure', { action: 'toggle', id, enabled: false })
  assert.match(await runtime.tools.execute('fish_mcp_test', { id }), /启用/)
  const invalid = await runtime.tools.execute('fish_mcp_configure', {
    action: 'save', id,
    server: { name: 'private', url: 'https://example.invalid', headers: { authorization: 'SENSITIVE' } },
  })
  assert.match(invalid, /设置/)
  assert.doesNotMatch(invalid, /SENSITIVE/)
  await runtime.tools.execute('fish_mcp_configure', { action: 'remove', id })
  assert.equal(JSON.parse(await runtime.tools.execute('fish_mcp_list', {})).servers.length, 0)
}, { ensureLayout: false, sessionFile: 'session.json' }))

await test('MCP 工具刷新遇同名冲突时回滚整批，旧工具与原所有者均能继续工作', () => withWorkspace('cf-mcp-conflict-', async ({ resources, makeRuntime }) => {
  const runtime = makeRuntime()
  saveServers(resources.paths.mcp, [{ id: 'example', name: 'example', transport: 'http', url: 'https://example.test/mcp' }])
  let names = ['old']
  const fetchImpl = async (_, options) => {
    const { method, id, params } = JSON.parse(options.body)
    return Response.json({ jsonrpc: '2.0', id, result: mcpResult(method, names.map(name => ({ name })), params?.name || 'ok') })
  }
  const mod = await installMcpTools(runtime, { resources, fetchImpl })
  runtime.track(mod.close)
  const release = runtime.tools.register({ name: 'mcp__example__other', execute: () => 'original' })
  names = ['new', 'other']
  await assert.rejects(mod.refresh(), /DUPLICATE_TOOL/)
  assert.deepEqual(mod.listRegistered(), ['mcp__example__old'])
  assert.equal(runtime.tools.has('mcp__example__new'), false)
  assert.equal(await runtime.tools.execute('mcp__example__other', {}), 'original')
  assert.equal(await runtime.tools.execute('mcp__example__old', {}), 'old')
  release()
  changeServers(resources.paths.mcp, 'work', { id: 'example', action: 'toggle', enabled: true })
  assert.deepEqual(await mod.changed('work'), ['mcp__example__old'])
  assert.deepEqual(await mod.refresh(), ['mcp__example__new', 'mcp__example__other'])
  assert.equal(runtime.tools.has('mcp__example__old'), false)
  mod.close()
  assert.equal(runtime.tools.available().length, 0)
}, { sessionFile: 'session.json' }))

await test('MCP 工具：Google 服务自动刷新过期 OAuth 令牌，未登录跳过，mcp.json 变更自动刷新缓存', () => withWorkspace('cf-mcp-google-', async ({ resources, makeRuntime, defer }) => {
  saveGoogleClient(resources.paths.mcp, { clientId: 'cid', clientSecret: 'csecret' })
  saveSession(resources.paths.mcp, 'google-gmail', {
    refreshToken: 'refresh-1', accessToken: 'expired-token', expiresAt: Date.now() - 60_000,
  })
  saveServers(resources.paths.mcp, [
    { id: 'google-gmail', name: 'Gmail', transport: 'http', url: 'https://gmailmcp.googleapis.com/mcp/v1' },
    { id: 'google-drive', name: 'Google 云端硬盘', transport: 'http', url: 'https://drivemcp.googleapis.com/mcp/v1' },
  ])
  const seenAuth = []
  let refreshedCount = 0
  const fetchImpl = async (url, options) => {
    const target = String(url)
    if (target === 'https://oauth2.googleapis.com/token') {
      refreshedCount += 1
      return { ok: true, json: async () => ({ access_token: `fresh-token-${refreshedCount}`, expires_in: 3600 }) }
    }
    if (target.includes('gmailmcp')) {
      seenAuth.push(options.headers.authorization)
      const body = JSON.parse(options.body)
      const result = mcpResult(body.method, [{ name: 'list_threads', description: '列出邮件' }], '共 0 封未读邮件')
      return {
        ok: true,
        headers: { get: name => (name === 'content-type' ? 'application/json' : '') },
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
      }
    }
    throw new Error('不应请求未登录的 google-drive')
  }

  const runtime = makeRuntime()
  const mod = await installMcpTools(runtime, { resources, fetchImpl, logger: { warn: () => {} } })
  defer(() => mod.close())
  assert.deepEqual(mod.listRegistered(), ['mcp__Gmail__list_threads'])
  assert.equal(refreshedCount, 1)
  assert.equal(seenAuth.every(item => item === 'Bearer fresh-token-1'), true)
  assert.equal(readSession(resources.paths.mcp, 'google-gmail').accessToken, 'fresh-token-1')
  assert.equal(await runtime.tools.execute('mcp__Gmail__list_threads', {}), '共 0 封未读邮件')

  // 模拟 mcp.json 文件 mtime 变化后再次 refresh
  const future = new Date(Date.now() + 5000)
  utimesSync(resources.paths.mcp, future, future)
  await mod.refresh()
  assert.deepEqual(mod.listRegistered(), ['mcp__Gmail__list_threads'])
}))

await test('社交工具：主动私聊主人、收件箱投递到桌面会话并回投回复、访客隔离与服务缺失', () => withWorkspace('cf-social-tools-', async ({ resources, makeRuntime, defer }) => {
  const sentToChannel = []
  const sentOwner = []
  let driverCallbacks = null
  const model = await fakeOpenAi([{ text: '主人我在桌面端收到你的钉钉消息啦' }])
  defer(model.close)

  const runtime = makeRuntime(() => ({ baseUrl: model.baseUrl, model: 'm', apiKey: 'k' }))
  // 社交服务未启用时：不安装任何社交工具
  const noopMod = await installSocialTools(runtime, { resources, social: null })
  assert.equal(runtime.tools.has('social_send_owner_message'), false)
  await noopMod.close()

  const peers = await createPeerBindings({ file: resources.paths.socialPeerBindings })
  defer(() => peers.close())
  const social = await createSocialService({
    paths: resources.paths,
    limits: resources.spec.SOCIAL.limits,
    peers,
    driverFactory: () => ({
      async start(callbacks) { driverCallbacks = callbacks; callbacks.onStatus('connected') },
      async stop() {},
      async getSelfIdentity() { return { connectionId: 'dt-1', platform: 'dingtalk', provider: 'dingtalk-stream', protocolUserId: 'bot-1' } },
      async sendOwner(payload) { sentOwner.push(payload); return { status: 'accepted' } },
      async sendText(payload) { sentToChannel.push(payload); return { status: 'accepted', messageId: 'reply-1' } },
    }),
  })
  defer(() => social.close())
  await social.updateConfig({
    version: 1,
    connections: [{ id: 'dt-1', platform: 'dingtalk', provider: 'dingtalk-stream', clientId: 'cid', robotCode: 'rc', clientSecret: 'sec' }],
  })

  const socialMod = await installSocialTools(runtime, { resources, social, peers })
  defer(() => socialMod.close())
  for (const name of SOCIAL_TOOL_NAMES) assert.equal(runtime.tools.has(name), true)
  // 未由 page-server 之外重复注册 /chonkyfish/social
  assert.equal(runtime.routes.match('/chonkyfish/social'), null)

  const deliverMsg = (messageId, sender, convId, text) => driverCallbacks.onMessage({
    connectionId: 'dt-1', platform: 'dingtalk', provider: 'dingtalk-stream',
    self: { protocolUserId: 'bot-1' }, messageId, sender,
    conversation: { type: 'direct', id: convId }, sentAt: Date.now(), text,
  })
  const owner = { id: 'owner-u1', staffId: 'staff-1', name: '主人' }

  // 用配对码绑定主人
  const pairing = await social.issuePairingCode({ connectionId: 'dt-1' })
  await deliverMsg('pair-msg-1', owner, 'owner-conv', pairing.code)

  // 主人工具：主动给钉钉主人发消息
  const ownerRes = JSON.parse(await runtime.tools.execute('social_send_owner_message', { operationId: 'op-owner-1', text: '主人早安' }))
  assert.equal(ownerRes.ok, true)
  assert.equal(sentOwner.length, 1)
  assert.equal(sentOwner[0].text, '主人早安')

  // 访客消息不进入主人桌面主会话
  await deliverMsg('visitor-msg-1', { id: 'stranger-u2', name: '访客' }, 'visitor-conv', '你是谁')
  assert.deepEqual(
    await socialMod.bridge.view({ connectionId: 'dt-1', conversation: { type: 'direct', id: 'visitor-conv' } }),
    { status: 'pending', reason: 'SOCIAL_PEER_SESSION_UNAVAILABLE' },
  )

  // 主人私聊消息经 main-delivery-pump + runtime.deliver 投递到桌面会话，并自动回投钉钉
  await deliverMsg('owner-dm-1', owner, 'owner-conv', '大肥鱼你在吗')
  for (let i = 0; i < 80 && sentToChannel.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(sentToChannel.length, 1)
  assert.equal(sentToChannel[0].text, '主人我在桌面端收到你的钉钉消息啦')
  assert.equal(runtime.getEntries().some(e => e.role === 'user' && e.source?.kind === 'chonkyfish-social' && e.content === '大肥鱼你在吗'), true)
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
