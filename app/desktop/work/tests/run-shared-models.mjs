import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DESKTOP, ROUTES } from '../../../../core/contracts/spec.js'
import { createResources } from '../../../shared/resources/index.js'
import { desktopDataDirectory } from '../../host-lock.js'
import { createDesktopLlm } from '../../modules/events.js'
import { startPageServer } from '../../page-server.js'
import { companionModels } from '../../providers/companion.js'
import { createWorkspace } from '../../ui/work/workspace.js'
import { openDatabase } from '../database.js'
import { serveWorkspace } from '../host.js'
import { defaults } from '../algorithms/provider-settings.js'
import { encrypt } from '../provider-settings.js'
import { openWorkspace } from '../store.js'

const endpoint = 'https://fixture.invalid/v1'
const apiInput = (op, values = {}) => ({ action: 'textGenerators', op, ...values })
const selection = (row, model) => ({ provider: row.id, model, generation: row.generation, effort: '' })

function isolated(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shared-models-')))
  const homeRoot = join(root, 'home'), project = join(root, 'project')
  mkdirSync(homeRoot, { mode: 0o700 })
  mkdirSync(project)
  const directory = desktopDataDirectory({ homeRoot })
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const modelsFile = createResources({ homeRoot, env: {} }).paths.models
  const dbFile = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  assert.equal(modelsFile, join(homeRoot, 'companion', 'models.json'))
  assert.equal(dbFile, join(homeRoot, 'desktop', 'work', 'workspace.sqlite'))
  const runner = { configure() {}, notices: () => false, inspect: () => ({ available: true, modelsStatus: 'ready', models: [] }),
    run() { throw new Error('unexpected work CLI') } }
  let workspace, server, authorized = true
  const open = () => {
    workspace = openWorkspace({ directory, modelsFile, runner, protectedRoots: [], modelsEnabled: () => authorized })
    return workspace
  }
  const start = async () => { server = await startPageServer({ homeRoot }) }
  const stop = async () => {
    await server?.close()
    server = undefined
    await workspace?.close()
    workspace = undefined
  }
  t.after(async () => { await stop(); rmSync(root, { recursive: true, force: true }) })
  const request = (type, args = {}) => workspace.handle({ type, requestId: randomUUID(), ...args })
  function work(type, args) {
    const result = request(type, args)
    assert.equal(result.ok, true, result.error)
    return result
  }
  const settings = async input => {
    const result = await request('providerSettings', { input })
    assert.equal(result.ok, true, result.error)
    return result.data
  }
  const local = globalThis.fetch
  const http = async (path, body, method = body ? 'POST' : 'GET', status = 200, headers = {}) => {
    const url = 'http://127.0.0.1:' + server.port + path
    const response = await local(url, { method, headers: { 'content-type': 'application/json', ...headers },
      ...(body && { body: JSON.stringify(body) }) })
    const data = path === ROUTES.modelsPage ? await response.text() : await response.json()
    assert.equal(response.status, status, JSON.stringify(data))
    return data
  }
  const thread = id => work('snapshot').state.threads.find(t => t.id === id)
  const companion = (options = {}) => companionModels({ directory, modelsFile, enabled: () => authorized, codex: () => null, ...options })
  return { root, homeRoot, directory, project, dbFile, modelsFile, open, start, stop, request, work, settings, http, thread, companion, runner,
    authorize(value) { authorized = value } }
}

async function until(fn) {
  for (let i = 0; i < 300; i++) {
    const result = await fn()
    if (result) return result
    await delay(10)
  }
  assert.fail('等待隔离宿主完成超时')
}

test('一次添加，两端选择同一实例并通过 Pi 真正发送，草稿、历史、用途和重启恢复各自独立', async t => {
  const f = isolated(t), key = randomUUID(), calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(String(url).startsWith(endpoint + '/'))
    assert.equal(options.redirect, 'error')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + key)
    if (String(url) === endpoint + '/models') return Response.json({ data: [{ id: 'a' }, { id: 'team/b' }, { id: key }] })
    assert.equal(String(url), endpoint + '/chat/completions')
    const request = JSON.parse(options.body)
    calls.push(request)
    return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '回声-' + request.model } }] })
  })
  await f.start()
  const { data } = await f.http(ROUTES.desktopModelSettings, apiInput('connect', { kind: 'compatible', name: '同一连接', endpoint, key }))
  const [row] = data.generators
  assert.equal(row.hasKey, true)
  assert.deepEqual(row.models, ['a', 'team/b'])
  assert.equal(JSON.stringify(data).includes(key), false)
  assert.equal(readFileSync(f.dbFile).includes(key), false)
  const ref = selection(row, 'a')
  assert.deepEqual((await f.http(ROUTES.models, { selection: ref }, 'PUT')).selection, ref)
  f.open()
  const state = f.work('snapshot').state
  assert.equal(state.threads.length, 0)
  assert.equal(state.projects.length, 0)
  assert.deepEqual(state.providers[row.id].models, row.catalog)
  assert.equal(JSON.stringify(state).includes(key), false)
  const { projectId } = f.work('openProject', { path: f.project })
  const threadId = randomUUID(), draft = '工作台专用内容'
  f.work('saveSessionDraft', { threadId, projectId, draft, provider: row.id, model: 'team/b', modelGeneration: row.generation, effort: '' })
  const chat = await f.http(DESKTOP.routes.chat)
  const send = { text: '悄悄话专用内容', executor: 'pi', selection: ref, sessionId: chat.sessionId, epoch: chat.epoch }
  await f.http(DESKTOP.routes.chatSend, send, 'POST', 202)
  const reply = await until(async () => {
    const next = await f.http(DESKTOP.routes.chat)
    return !next.running && next.messages.length && next
  })
  assert.match(JSON.stringify(reply), /回声-a/)
  assert.equal(f.thread(threadId).draft, draft)
  assert.equal(f.thread(threadId).model, 'team/b')
  f.work('startTurn', { threadId, inputId: randomUUID(), draft, expectedProvider: row.id, expectedModel: 'team/b' })
  await until(() => !['starting', 'running'].includes(f.thread(threadId).status))
  const thread = f.thread(threadId)
  assert.equal(thread.status, 'completed', thread.error)
  assert.match(JSON.stringify(thread.messages), /回声-team\/b/)
  assert.deepEqual(calls.map(c => [c.model, c.stream]), [['a', true], ['team/b', true]])
  assert.doesNotMatch(JSON.stringify(calls[0]), /工作台专用内容/)
  assert.doesNotMatch(JSON.stringify(calls[1]), /悄悄话专用内容/)
  assert.equal(calls[1].tools, undefined)
  assert.equal(JSON.stringify(calls).includes(key), false)
  assert.deepEqual((await f.http(ROUTES.models)).selection, ref)
  const purposes = await f.settings(apiInput('select', { name: 'memory', ...ref }))
  assert.equal(purposes.selections.title, null)
  assert.equal(purposes.selections.memory.provider, row.id)
  const renamed = await f.settings(apiInput('connect', { id: row.id, name: '改名', labels: { a: '模型 A' }, keepModels: true }))
  assert.equal(renamed.generators[0].generation, row.generation)
  assert.equal((await f.http(ROUTES.models)).providers[0].models[0].name, '模型 A')
  await f.stop()
  f.open()
  await f.start()
  assert.deepEqual((await f.http(ROUTES.models)).selection, ref)
  assert.equal(f.thread(threadId).model, 'team/b')
  assert.equal((await f.settings(apiInput('read'))).selections.memory.model, 'a')
  assert.equal((await f.settings(apiInput('read'))).generators.length, 1)
  assert.doesNotMatch(JSON.stringify(await f.http(DESKTOP.routes.chat)), /工作台专用内容/)
  const next = '重启后继续'
  f.work('saveDraft', { threadId, draft: next })
  f.work('startTurn', { threadId, inputId: randomUUID(), draft: next })
  await until(() => f.thread(threadId).status === 'completed')
  assert.match(JSON.stringify(calls[2].messages), /工作台专用内容/)
  assert.match(JSON.stringify(calls[2].messages), /回声-team\/b/)
  assert.doesNotMatch(JSON.stringify(calls[2].messages), /悄悄话专用内容/)
  assert.equal(calls[2].messages.filter(m => m.content === next).length, 1)
  assert.equal(readFileSync(f.dbFile).includes(key), false)
})

test('停用保留，启用恢复，改账号拒绝旧选择，删除后没有同名回退，授权与协议按场景过滤', async t => {
  const f = isolated(t), key = randomUUID(), other = randomUUID(), calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), auth: new Headers(options.headers).get('authorization') })
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
  })
  f.open()
  const c = f.companion()
  const connect = input => f.settings(apiInput('connect', input))
  const common = { kind: 'compatible', name: '同名', endpoint, models: ['shared'] }
  const first = (await connect({ ...common, key })).generators[0]
  const second = (await connect({ ...common, key: other })).generators[1]
  const aux = (await connect({ ...common, name: '仅辅助', kind: 'anthropic', key: other })).generators[2]
  const ref = selection(first, 'shared')
  const before = await c.select(ref)
  assert.equal(before.providers.length, 2)
  assert.notEqual(before.providers[0].displayName, before.providers[1].displayName)
  assert.ok(!f.work('snapshot').state.providers[aux.id])
  await assert.rejects(c.select(selection(aux, 'shared')))
  await assert.rejects(c.select({ ...ref, model: 'fake' }))
  await assert.rejects(c.select({ ...ref, effort: 'high' }))
  const { projectId } = f.work('openProject', { path: f.project })
  const threadId = randomUUID(), draft = '停用仍保留'
  const save = { projectId, threadId, provider: first.id, model: 'shared', draft, modelGeneration: first.generation }
  const start = () => f.request('startTurn', { threadId, inputId: randomUUID(), draft })
  f.work('saveSessionDraft', save)
  await f.settings(apiInput('select', { name: 'title', ...ref }))
  await f.settings(apiInput('cleanup', { enabled: true }))
  const speech = () => f.settings(apiInput('speech', { threadId, text: '录音' }))
  assert.equal((await speech()).text, 'OK')
  assert.equal(calls.at(-1).auth, 'Bearer ' + key)
  const edit = change => connect({ id: first.id, keepModels: true, ...change })
  await edit({ hidden: ['shared'] })
  assert.equal(c.lock('pi', ref).provider.apiKey, key)
  await assert.rejects(c.select(ref))
  await edit({ hidden: [], enabled: false })
  assert.equal(start().ok, false)
  assert.equal(f.thread(threadId).draft, draft)
  assert.equal((await speech()).text, undefined)
  assert.equal((await c.menu()).unavailable, true)
  assert.deepEqual((await c.menu()).selection, ref)
  assert.equal((await f.settings(apiInput('read'))).selections.title.provider, first.id)
  assert.throws(() => c.lock('pi', ref))
  assert.equal(calls.length, 1)
  await edit({ enabled: true })
  const locked = c.lock('pi', ref)
  assert.equal((await c.menu()).unavailable, false)
  assert.equal((await speech()).text, 'OK')
  f.authorize(false)
  assert.throws(locked.validateTarget)
  assert.equal(start().ok, false)
  assert.equal((await speech()).text, undefined)
  await assert.rejects(c.menu())
  f.authorize(true)
  const changed = (await edit({ endpoint: 'https://second.invalid/v1' })).generators[0]
  assert.notEqual(changed.generation, first.generation)
  assert.equal(changed.hasKey, false)
  assert.throws(locked.validateTarget)
  assert.equal((await c.menu()).unavailable, true)
  assert.equal(f.thread(threadId).reconfirm, true)
  assert.equal(start().ok, false)
  assert.equal(f.request('saveSessionDraft', save).ok, false)
  const { modelGeneration, ...staleDraft } = save
  assert.equal(f.request('saveSessionDraft', staleDraft).ok, false)
  assert.equal(f.thread(threadId).reconfirm, true)
  assert.equal((await speech()).text, undefined)
  assert.equal(calls.length, 2)
  const next = selection(changed, 'shared')
  await c.select(next)
  await f.settings(apiInput('test', next))
  assert.deepEqual(calls.at(-1), { url: 'https://second.invalid/v1/chat/completions', auth: null })
  f.work('saveSessionDraft', { ...save, modelGeneration: next.generation })
  assert.equal(f.thread(threadId).reconfirm, undefined)
  const removed = await f.settings(apiInput('remove', { id: first.id, revision: changed.revision }))
  assert.equal(removed.selections.title.provider, first.id)
  assert.equal(removed.selections.title.reconfirm, true)
  assert.equal((await c.menu()).unavailable, true)
  assert.equal((await c.menu()).providers[0].id, second.id)
  assert.equal((await speech()).text, undefined)
  assert.equal(start().ok, false)
  assert.equal(f.thread(threadId).provider, first.id)
  assert.equal(calls.length, 3)
})

test('v50 文本生成器和旧厂商同 ID 同名分开导入，失败原子回滚，重复启动保持引用和密钥', async t => {
  const f = isolated(t), key = randomUUID(), original = randomUUID(), id = randomUUID()
  const old = openDatabase(f.directory)
  const secret = encrypt(f.directory, 'generator:' + id, { key: original })
  old.db.prepare('INSERT INTO textGenerator VALUES(?,?,?,?,?,?)').run(id, '同名', 'compatible', endpoint, secret, '["a"]')
  old.db.prepare("INSERT INTO textTask VALUES('title',?,'a')").run(id)
  old.db.exec("INSERT INTO textTask VALUES('cleanup','',''); DROP TABLE modelApi; DROP TABLE modelChoice; DROP TABLE modelReconfirm; PRAGMA user_version=50")
  old.close()
  if (process.getuid) chmodSync(f.dbFile, 0o644)
  mkdirSync(dirname(f.modelsFile), { recursive: true })
  const legacy = { id, name: '同名', model: 'a', models: ['a', 'b'], baseUrl: endpoint, apiKey: key, contextWindow: 16384 }
  const valid = JSON.stringify({ providers: [legacy], activeId: id })
  writeFileSync(f.modelsFile, JSON.stringify({ providers: [legacy, { id: 'broken' }] }))
  await assert.rejects(f.companion().menu(), /已保留原文件/)
  if (process.getuid) assert.equal(statSync(f.dbFile).mode & 0o077, 0)
  const verify = openDatabase(f.directory)
  assert.equal(verify.db.prepare('SELECT count(*) AS n FROM modelApi').get().n, 1)
  assert.equal(verify.db.prepare('SELECT count(*) AS n FROM modelChoice').get().n, 0)
  assert.equal(verify.db.prepare("SELECT provider FROM textTask WHERE task='title'").get().provider, 'api.' + id)
  verify.close()
  writeFileSync(f.modelsFile, valid)
  const keyFile = join(dirname(f.dbFile), DESKTOP.files.workProviderKey)
  assert.equal(keyFile, join(f.homeRoot, 'desktop', 'work', 'provider.key'))
  renameSync(keyFile, keyFile + '.bak')
  await assert.rejects(f.companion().menu(), /恢复同一份备份/)
  assert.equal(existsSync(keyFile), false)
  writeFileSync(keyFile, Buffer.alloc(32), { mode: 0o600 })
  await assert.rejects(f.companion().menu(), /恢复同一份备份/)
  rmSync(keyFile)
  renameSync(keyFile + '.bak', keyFile)
  const menu = await f.companion().menu()
  const imported = menu.selection.provider
  assert.notEqual(imported, 'api.' + id)
  assert.equal(menu.providers.length, 2)
  assert.deepEqual(menu.providers[1].models.map(m => m.id), ['a','b'])
  assert.equal(f.companion().getProvider().contextWindow, 16384)
  assert.equal(f.companion().getProvider().apiKey, key)
  for (let i = 0; i < 2; i++) {
    f.open()
    const data = await f.settings(apiInput('read'))
    assert.equal(data.generators.length, 2)
    assert.equal(data.selections.title.provider, 'api.' + id)
    assert.equal(data.cleanup, true)
    assert.equal(data.generators[1].legacyId, id)
    assert.deepEqual((await f.companion().menu()).selection, menu.selection)
    for (const token of [key, original]) {
      assert.equal(readFileSync(f.dbFile).includes(token), false)
      assert.equal(JSON.stringify(data).includes(token), false)
    }
    assert.equal(readFileSync(f.modelsFile, 'utf8'), valid)
    await f.stop()
  }
  await f.companion().select(selection(menu.providers[0], 'a'))
  assert.equal(f.companion().getProvider().apiKey, original)
  await f.companion().settings(apiInput('remove', { id: imported }))
  assert.equal((await f.companion().menu()).providers.length, 1)
})

test('独立陪伴可管理直连；跨站、无授权和越权的工作操作被拒绝', async t => {
  const f = isolated(t)
  assert.equal(existsSync(f.dbFile), false)
  assert.deepEqual((await f.companion().menu()).providers, [])
  assert.equal(existsSync(f.dbFile), false)
  await f.start()
  const legacy = await f.http(ROUTES.modelsPage)
  assert.match(legacy, /data-open-settings="providers"/)
  assert.doesNotMatch(legacy, /id="active-model-sub"|type="password"/)
  await f.http(ROUTES.desktopModelSettings, apiInput('read'), 'POST', 403, { origin: 'https://untrusted.invalid' })
  for (const action of ['login','save','scope','update']) {
    await f.http(ROUTES.desktopModelSettings, { action, id: 'codex' }, 'POST', 409)
  }
  const { data } = await f.http(ROUTES.desktopModelSettings, apiInput('connect',
    { name: '独立', kind: 'compatible', endpoint, models: ['m'] }))
  const ref = selection(data.generators[0], 'm')
  await f.http(ROUTES.models, { selection: ref }, 'PUT')
  const locked = f.companion().lock('pi', ref)
  f.authorize(false)
  assert.throws(locked.validateTarget)
  await assert.rejects(f.companion().select(ref))
  await f.stop()
  f.authorize(true)
  f.open()
  assert.deepEqual(f.work('snapshot').state.threads, [])
  assert.deepEqual(f.work('snapshot').state.projects, [])
})

test('独立设置和工作台使用同一份中英文模型错误文案，不回显 URL 中的凭据', async t => {
  const f = isolated(t), key = randomUUID()
  await f.start()
  f.open()
  const input = apiInput('connect', { name: 'demo', kind: 'compatible', endpoint: endpoint + '?key=' + key, models: ['mini'] })
  for (const [locale, pattern] of [['en', /Use HTTPS or a loopback URL/], ['zh-CN', /请使用 HTTPS 或本机地址/]]) {
    await f.http(DESKTOP.routes.locale, { locale }, 'PUT')
    const message = (await f.http(ROUTES.desktopModelSettings, input, 'POST', 409)).message
    const { error } = await f.request('providerSettings', { input })
    assert.match(message, pattern)
    assert.equal(message, error)
    assert.equal(message.includes(key), false)
  }
})

test('Pi 错误和跨帧回显不进入会话或工作记录，已锁定的请求在身份改变后拒发', async t => {
  const f = isolated(t), key = randomUUID(), calls = []
  let mode = 'error'
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(String(url))
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + key)
    if (mode === 'error') return Response.json({ error: { message: 'auth: ' + key } }, { status: 401 })
    const sse = ['正常前缀', key.slice(0, 18), key.slice(18)].map(content =>
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\n\n').join('') + 'data: [DONE]\n\n'
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  })
  f.open()
  const { connected, generators: [row] } = await f.settings(apiInput('connect', { kind: 'compatible', name: '回显',
    endpoint, key, models: ['echo'] }))
  const c = f.companion(), ref = selection(row, 'echo')
  await c.select(ref)
  const locked = c.lock('pi', ref)
  await f.start()
  for (mode of ['error', 'stream']) {
    const data = await f.http(DESKTOP.routes.turn, { text: '回显检查', selection: ref })
    assert.equal(data.ok, false)
    for (const item of [data, await f.http(DESKTOP.routes.chat)]) {
      assert.equal(JSON.stringify(item).includes(key.slice(0, 18)), false)
    }
  }
  const { projectId } = f.work('openProject', { path: f.project })
  const threadId = randomUUID(), draft = '工作回显检查'
  f.work('saveSessionDraft', { provider: connected, model: ref.model, projectId, threadId, draft })
  f.work('startTurn', { threadId, inputId: randomUUID(), draft })
  await until(() => f.thread(threadId).status === 'failed')
  assert.equal(JSON.stringify(f.thread(threadId)).includes(key.slice(0, 18)), false)
  await f.settings(apiInput('connect', { id: connected, keepModels: true, key: randomUUID() }))
  assert.throws(locked.validateTarget)
  assert.equal((await f.http(DESKTOP.routes.turn, { text: '旧目标', selection: ref }, 'POST', 409)).ok, false)
  assert.equal(calls.length, 3)
  assert.equal(join(f.directory, DESKTOP.files.session), join(f.homeRoot, 'desktop', 'chat-session.json'))
  for (const file of [f.dbFile, join(f.directory, DESKTOP.files.session)]) {
    assert.equal(readFileSync(file).includes(key.slice(0, 18)), false)
  }
})

test('共用直连的后台生成也拦截凭据回显，正常前缀在流结束时完整交付', async () => {
  const apiKey = randomUUID()
  async function collect(response, deltas) {
    const llm = createDesktopLlm({ getProvider: () => ({ apiKey, baseUrl: endpoint, model: 'mini' }),
      fetchImpl: async () => response })
    for await (const item of llm.stream({ messages: [] })) if (item.type === 'text-delta') deltas.push(item.text)
  }
  const stream = parts => new Response(parts.map(content =>
    'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n').join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } })
  const deltas = []
  await assert.rejects(collect(Response.json({ choices: [{ message: { content: apiKey } }] }), deltas), /凭据/)
  await assert.rejects(collect(stream(['安全', apiKey.slice(0, 10), apiKey.slice(10)]), deltas), /凭据/)
  assert.equal(deltas.join(''), '安全')
  await collect(stream(['正常', apiKey.slice(0, 3)]), deltas)
  assert.equal(deltas.join(''), '安全正常' + apiKey.slice(0, 3))
})

test('工作台按连接的上下文窗口交接历史，服务端截断不会被当作成功', async t => {
  const f = isolated(t)
  f.open()
  let count = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ index: 0,
    finish_reason: ++count === 1 ? 'stop' : 'length', message: { role: 'assistant', content: '文本'.repeat(20) } }] }))
  const { connected } = await f.settings(apiInput('connect', { kind: 'compatible', endpoint, name: '小窗口',
    contextWindow: 32, models: ['mini'] }))
  const { projectId } = f.work('openProject', { path: f.project })
  const threadId = randomUUID()
  f.work('saveSessionDraft', { provider: connected, model: 'mini', projectId, threadId, draft: 'a' })
  f.work('startTurn', { threadId, inputId: randomUUID(), draft: 'a' })
  await until(() => f.thread(threadId).status === 'completed')
  f.work('saveDraft', { threadId, draft: 'b' })
  const blocked = f.request('startTurn', { threadId, inputId: randomUUID(), draft: 'b' })
  assert.match(blocked.error, /上下文/)
  assert.equal(f.thread(threadId).draft, 'b')
  assert.equal(count, 1)
  await f.settings(apiInput('connect', { id: connected, contextWindow: 4096 }))
  f.work('startTurn', { threadId, inputId: randomUUID(), draft: 'b' })
  const failed = await until(() => f.thread(threadId).status === 'failed' && f.thread(threadId))
  assert.match(failed.error, /截断/)
})

test('独立配置仅在工作台未运行、桌宠 Codex 已授权时开放安全字段', async t => {
  const f = isolated(t), id = 'codex.home'
  let granted = true, standalone = true
  const safe = { ...defaults(id), name: '家用', homePath: f.homeRoot, customModels: [{ id: 'model', name: 'M' }] }
  const pool = { adapter: () => ({ available: async () => true }) }
  const c = f.companion({ codex: () => granted && pool, standalone: () => standalone })
  const add = config => c.settings({ action: 'add', id, config })
  await assert.rejects(add({ ...safe, environment: [{ name: 'TEST', value: 'value' }] }))
  await assert.rejects(add({ ...safe, launchArgs: '--extra' }))
  await assert.rejects(c.settings({ action: 'add', id: 'agy.other', config: defaults('agy.other') }))
  await assert.rejects(c.settings({ action: 'login', id: 'codex' }))
  await assert.rejects(c.settings({ action: 'scope', id: 'codex' }))
  const rows = await add(safe)
  const stored = rows.find(r => r.id === id)
  assert.equal(stored.restricted, true)
  assert.equal(stored.models[0].name, 'M')
  assert.deepEqual(stored.overrides, {})
  const ref = selection(stored, 'model')
  await c.select(ref)
  assert.equal(c.lock('codex', ref).target.homePath, f.homeRoot)
  const save = () => c.settings({ action: 'save', id, generation: stored.generation, config: { ...safe, name: '家庭' } })
  standalone = false
  await assert.rejects(save())
  assert.deepEqual(await c.settings({ action: 'read' }), [])
  standalone = true
  granted = false
  await assert.rejects(save())
  assert.equal((await c.menu()).unavailable, true)
  granted = true
  await save()
  assert.equal((await c.menu()).unavailable, false)
  f.open()
  assert.equal(f.work('snapshot').state.providers[id].name, '家庭')
})

test('移除自定义模型后阻止原引用，重启并按相同 ID 恢复，缓存缺失不会被当作主动删除', async t => {
  const f = isolated(t), id = 'codex.extra', model = 'saved'
  const calls = []
  let registry
  Object.assign(f.runner, {
    configure(value) { registry = value },
    inspect(id) { return { available: true, modelsStatus: 'ready', models: registry.entries.get(id).customModels } },
    status: () => ({}), reconfigure() {},
    generateText(input) { calls.push(input.model); return 'OK' },
  })
  f.open()
  const c = f.companion({ codex: () => ({ adapter: () => ({ available: async () => true }) }) })
  const config = { ...defaults(id), customModels: [{ id: model, name: '同名' }, { id: 'second', name: '同名' }] }
  await f.settings({ action: 'add', id, config })
  const row = (await c.menu()).providers.find(r => r.id === id)
  assert.deepEqual(row.models.map(m => m.displayName), ['同名 · saved','同名 · second'])
  const ref = selection(row, model)
  await c.select(ref)
  const projectId = f.work('openProject', { path: f.project }).projectId
  const threadId = randomUUID(), draft = '等待恢复'
  f.work('saveSessionDraft', { provider: id, threadId, projectId, draft, model, modelGeneration: ref.generation })
  const speech = () => f.settings(apiInput('speech', { threadId, text: '文字' }))
  const select = model => f.request('providerSettings', { input: apiInput('select', { name: 'speech', ...ref, model }) })
  await f.settings(apiInput('cleanup', { enabled: true }))
  assert.equal((await select('unknown')).ok, false)
  assert.equal((await select(model)).ok, true)
  const save = customModels => f.settings({ action: 'save', id, generation: row.generation, config: { ...config, customModels } })
  await save(config.customModels.slice(1))
  await f.stop()
  f.open()
  assert.equal((await c.menu()).unavailable, true)
  assert.throws(() => c.lock('codex', ref))
  assert.equal((await f.settings(apiInput('read'))).selections.speech.model, model)
  assert.equal((await speech()).text, undefined)
  assert.equal(f.request('startTurn', { threadId, inputId: randomUUID(), draft }).ok, false)
  assert.equal(f.thread(threadId).draft, draft)
  assert.deepEqual(calls, [])
  await save([{ id: model, name: '名称已变更' }])
  assert.equal(c.lock('codex', ref).target.model, model)
  f.runner.inspect = () => ({ available: true, modelsStatus: 'idle', models: [] })
  assert.equal((await speech()).text, 'OK')
  assert.deepEqual(calls, [model])
})

test('登录期间暂停同一 CODEX_HOME 的别名，重新确认前保留引用，不影响其他账号', async t => {
  const f = isolated(t)
  let registry, finish
  Object.assign(f.runner, {
    configure(value) { registry = value },
    status() { return {} },
    reconfigure() {},
    manageProvider(id) { finish = registry.beginAccountChange(id) },
  })
  f.open()
  const c = f.companion({ codex: () => ({ adapter: () => ({ available: async () => true }) }) })
  const alias = 'codex.lab'
  for (const [id, homePath] of [[alias, ''], ['codex.other', '~/second']]) {
    await f.settings({ action: 'add', id, config: { ...defaults(id), homePath, name: '同名', customModels: [{ id: 'lab', name: '实验' }] } })
  }
  const rows = (await c.menu()).providers
  const ref = selection(rows.find(r => r.id === alias), 'lab')
  const other = rows.find(r => r.id === 'codex.other')
  await c.select(ref)
  const locked = c.lock('codex', ref)
  const projectId = f.work('openProject', { path: f.project }).projectId
  const threadId = randomUUID()
  f.work('saveSessionDraft', { provider: alias, threadId, projectId, draft: '保留草稿', model: 'lab' })
  await f.settings(apiInput('select', { name: 'memory', ...ref }))
  await f.settings({ action: 'login', id: 'codex' })
  assert.throws(locked.validateTarget)
  assert.deepEqual((await c.menu()).providers.map(row => row.id), ['codex.other'])
  assert.equal(f.thread(threadId).reconfirm, true)
  assert.equal(f.thread(threadId).draft, '保留草稿')
  assert.equal((await f.settings(apiInput('read'))).selections.memory.reconfirm, true)
  finish()
  const now = await c.menu()
  assert.equal(now.unavailable, true)
  assert.equal(now.providers.find(r => r.id === other.id).generation, other.generation)
  await assert.rejects(c.select(ref))
  assert.equal((await f.request('providerSettings', { input: apiInput('select', { name: 'memory', ...ref }) })).ok, false)
  const fresh = selection(now.providers.find(r => r.id === alias), 'lab')
  assert.equal((await f.request('providerSettings', { input: { action: 'delete', id: alias, generation: ref.generation } })).ok, false)
  await c.select(fresh)
  assert.equal(f.thread(threadId).reconfirm, true)
  f.work('saveSessionDraft', { provider: alias, threadId, projectId, draft: '保留草稿', model: 'lab', modelGeneration: fresh.generation })
  assert.equal(f.thread(threadId).reconfirm, undefined)
  assert.equal((await f.settings(apiInput('read'))).selections.memory.reconfirm, true)
})

test('大目录按行编辑、同名模型和特殊 ID 均保留稳定引用，旧版本编辑不能覆盖新目录', async t => {
  const f = isolated(t)
  const ids = ['constructor', '__proto__', ...Array.from({ length: 1200 }, (_,i) => 'group/' + 'x'.repeat(220) + '-' + i)]
  assert.ok(Buffer.byteLength(JSON.stringify(ids)) > DESKTOP.work.maxRequestBytes)
  const lookup = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), endpoint + '/models')
    return Response.json({ data: ids.map(id => ({ id })) })
  })
  f.open()
  const c = f.companion()
  const [original] = (await f.settings(apiInput('connect', { name: '目录', kind: 'compatible', endpoint }))).generators
  const id = original.id
  assert.equal(original.catalog.find(m => m.id === 'constructor').name, 'constructor')
  const ref = selection(original, '__proto__')
  await c.select(ref)
  await f.settings(apiInput('select', { name: 'title', ...ref }))
  let revision = original.revision
  const edit = async catalogEdit => {
    const input = apiInput('connect', { id, revision, catalogEdit })
    assert.ok(JSON.stringify(input).length < DESKTOP.work.maxRequestBytes)
    const [row] = (await f.settings(input)).generators
    assert.equal(row.generation, original.generation)
    revision = row.revision
    return row.catalog
  }
  await edit({ action: 'rename', id: ref.model, name: '常用' })
  const rows = await edit({ action: 'rename', id: 'constructor', name: '常用' })
  assert.equal(rows.filter(m => m.name === '常用').length, 2)
  assert.deepEqual(rows.filter(m => m.name === '常用').map(m => m.displayName).sort(), ['常用 · __proto__', '常用 · constructor'])
  assert.equal(c.lock('pi', ref).provider.model, ref.model)
  assert.equal((await c.menu()).providers[0].models.find(m => m.id === ref.model).name, '常用')
  const stale = apiInput('connect', { id, revision: original.revision, catalogEdit: { action: 'remove', id: ref.model } })
  assert.equal((await f.request('providerSettings', { input: stale })).ok, false)
  await edit({ action: 'hideAll' })
  assert.equal((await c.menu()).unavailable, false)
  await assert.rejects(c.select(ref))
  await edit({ action: 'showAll' })
  await edit({ action: 'move', id: ref.model, offset: 1 })
  assert.equal((await edit({ action: 'star', id: ref.model }))[0].id, ref.model)
  await edit({ action: 'remove', id: ref.model })
  assert.equal((await c.menu()).unavailable, true)
  assert.equal((await f.settings(apiInput('read'))).selections.title.model, ref.model)
  await edit({ action: 'add', id: ref.model, name: '恢复后' })
  assert.equal((await c.menu()).unavailable, false)
  assert.equal(lookup.mock.callCount(), 1)
})

test('接近 v50 上限的目录经原生管道返回设置和输入框，保持顺序、同名、隐藏和收藏', async t => {
  const f = isolated(t)
  const db = f.open()
  const ids = Array.from({ length: 1350 }, (_, i) => 'x'.repeat(238) + i)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: ids.map(id => ({ id })) }))
  for (let i = 0; i < 6; i++) {
    await f.settings(apiInput('connect', { kind: 'compatible', name: '账号' + i, endpoint }))
  }
  const [account] = (await f.settings(apiInput('read'))).generators
  assert.deepEqual(account.models, ids.toSorted())
  const { generators } = await f.settings(apiInput('connect', { id: account.id, revision: account.revision,
    favorites: [ids[3]], hidden: [ids[0]], labels: { [ids[0]]: '同名', [ids[3]]: '同名' } }))
  assert.ok(Buffer.byteLength(JSON.stringify(generators)) > DESKTOP.work.maxResponseBytes)
  const input = new PassThrough(), output = new PassThrough()
  const serving = serveWorkspace(input, output, db)
  const ui = createWorkspace({ ...DESKTOP.work, prefix: 'large', changed() {},
    post: request => input.write(JSON.stringify(request) + '\n') })
  createInterface({ input: output }).on('line', line => {
    assert.ok(Buffer.byteLength(line) <= DESKTOP.work.maxResponseBytes)
    ui.receive(JSON.parse(line))
  })
  try {
    ui.action('snapshot')
    await until(() => ui.view().ready)
    const data = await ui.providers(apiInput('read'))
    assert.deepEqual(data.generators, JSON.parse(JSON.stringify(generators)))
    assert.deepEqual(ui.view().state.providers[account.id].models, generators[0].catalog)
    const updated = await ui.providers(apiInput('connect', { id: account.id, revision: generators[0].revision, enabled: false }))
    assert.equal(updated.generators[0].enabled, false)
    assert.deepEqual(updated.generators[0].models, account.models)
  } finally {
    input.end()
    await serving
    output.end()
  }
})

test('旧内网 HTTP 仅保留原地址，不能转移密钥或通过新建和改址绕过 HTTPS', async t => {
  const f = isolated(t)
  const key = randomUUID(), baseUrl = 'http://192.0.2.3:8080/v1'
  mkdirSync(dirname(f.modelsFile), { recursive: true })
  writeFileSync(f.modelsFile, JSON.stringify({ activeId: 'old', providers: [
    { id: 'old', model: 'mini', baseUrl, name: '已有账号', apiKey: key },
  ] }))
  f.open()
  const c = f.companion()
  const [old] = (await f.settings(apiInput('read'))).generators
  assert.equal(old.legacyHttp, true)
  assert.equal(c.getProvider().apiKey, key)
  const send = values => f.request('providerSettings', { input: apiInput('connect', values) })
  assert.equal((await send({ endpoint: baseUrl, kind: 'compatible', name: '新账号', models: ['mini'] })).ok, false)
  assert.equal((await send({ id: old.id, endpoint: baseUrl + '/new' })).ok, false)
  assert.equal((await send({ id: old.id, endpoint: 'https://user:pass@fixture.invalid/v1' })).ok, false)
  assert.equal((await send({ id: old.id, endpoint: endpoint + '?key=' + key })).ok, false)
  assert.equal((await send({ id: old.id, name: '改名' })).ok, true)
  assert.equal(c.getProvider().apiKey, key)
  const [updated] = (await f.settings(apiInput('connect', { id: old.id, endpoint }))).generators
  assert.equal(updated.hasKey, false)
  assert.equal(updated.legacyHttp, false)
  assert.equal(c.getProvider(), null)
  assert.equal((await send({ id: old.id, endpoint: baseUrl })).ok, false)
})

test('工作台执行中，独立连接选择只写配置，不触发工作区恢复或中断本轮', async t => {
  const f = isolated(t)
  f.open()
  const gate = Promise.withResolvers(), delivering = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    delivering.resolve(JSON.parse(options.body))
    await gate.promise
    return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '已完成' } }] })
  })
  const [row] = (await f.settings(apiInput('connect', { name: '并发', kind: 'compatible', endpoint, models: ['one','two'] }))).generators
  const { projectId } = f.work('openProject', { path: f.project })
  const threadId = randomUUID(), draft = '继续运行'
  f.work('saveSessionDraft', { threadId, projectId, draft, provider: row.id, model: 'one' })
  f.work('startTurn', { threadId, draft, inputId: randomUUID() })
  try {
    assert.equal((await delivering.promise).model, 'one')
    const c = f.companion()
    await c.select(selection(row, 'two'))
    assert.equal(f.thread(threadId).status, 'running')
    assert.equal(f.thread(threadId).model, 'one')
    assert.equal(c.getProvider().model, 'two')
  } finally { gate.resolve() }
  await until(() => f.thread(threadId).status === 'completed')
  assert.match(JSON.stringify(f.thread(threadId).messages), /已完成/)
})
