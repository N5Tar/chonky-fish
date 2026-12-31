/**
 * 第七批 services 组属性与不变量测试（固定种子 + 独立 oracle，无 .ai 依赖）。
 * 覆盖历史提交提炼的撤权、工具刷新、作用域、配置与令牌、主动消息与社交归属不变量。
 *
 *   node --test app/desktop/tests/run-b7-services-properties.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { changeServers, scopedServer } from '../../shared/mcp/management.ts'
import { saveServers } from '../../shared/mcp/store.ts'
import { createResources } from '../../shared/resources/index.ts'
import { requestsWorkSchedule } from '../algorithms/schedule-request.ts'
import { createBuiltinTools, parseDuckDuckGoHtml } from '../modules/builtin-tools.ts'
import { companionSettingsRoutes } from '../modules/companion-settings-routes.ts'
import { install as installConfig } from '../modules/config.ts'
import { contributions } from '../modules/contributions.ts'
import { cuaRoutes } from '../modules/cua-routes.ts'
import { sanitizeCuaToolName } from '../modules/cua-tools.ts'
import { install as installHello } from '../modules/hello.ts'
import { desktopPlugins } from '../modules/index.ts'
import { installMcpManager, mcpManagementTools } from '../modules/mcp-manager.ts'
import { mcpRoutes, workMcpRoutes } from '../modules/mcp-routes.ts'
import { sanitizeMcpToolName, install as installMcpTools } from '../modules/mcp-tools.ts'
import { statePlugin } from '../modules/panel-state.ts'
import { install as installProactive } from '../modules/proactive.ts'
import { schedulePlugin } from '../modules/services.ts'
import { install as installSocialTools } from '../modules/social-tools.ts'
import { cleanToolSegment, createDynamicToolManager, uniqueToolName } from '../modules/tool-registry.ts'
import { activationRequirements, createPluginGrantReader, createPluginHost, planPlugins } from '../plugin-host.ts'

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))
const pick = (rng, list) => list[Math.floor(rng() * list.length)]

function randomString(rng, alphabet, maxLen) {
  const len = randInt(rng, 0, maxLen)
  let out = ''
  for (let i = 0; i < len; i += 1) out += alphabet[Math.floor(rng() * alphabet.length)]
  return out
}

function withTempDir(t, prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return fn(dir)
}

function oracleCleanSegment(value) {
  return String(value || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function oracleUniqueName(base, used) {
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    const suffix = `_${n}`
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`
    n += 1
  }
  used.add(candidate)
  return candidate
}

function oracleGrant(entry) {
  return createHash('sha256').update(JSON.stringify([
    entry.id, entry.version, DESKTOP.plugins.api, [...entry.permissions].sort(),
  ])).digest('hex')
}

function makeMockResponse(method = 'GET') {
  const state = { status: 0, headers: {}, raw: undefined, body: undefined }
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const res = {
    writeHead(status, headers = {}) {
      state.status = status
      state.headers = headers
    },
    end(chunk) {
      state.raw = chunk
      if (chunk !== undefined) {
        try { state.body = JSON.parse(String(chunk)) } catch { state.body = String(chunk) }
      }
      resolveDone(state)
    },
  }
  return { res, state, done, method }
}

function makeJsonReq(method, url, body, headers = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = headers
  req.socket = { remoteAddress: '127.0.0.1' }
  return req
}

function makeToolRuntime() {
  const tools = new Map()
  const listeners = new Map()
  return {
    tools,
    listeners,
    runtime: {
      tools: {
        register(def) {
          if (tools.has(def.name)) throw new Error(`DUPLICATE_TOOL:${def.name}`)
          tools.set(def.name, def)
          return () => {
            if (tools.get(def.name) === def) tools.delete(def.name)
          }
        },
        has: name => tools.has(name),
      },
      on(event, fn) {
        let list = listeners.get(event)
        if (!list) { list = new Set(); listeners.set(event, list) }
        list.add(fn)
        return () => list.delete(fn)
      },
      emit(event, payload) {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
      },
    },
  }
}

test('B7-P1 工具名清洗、截断与碰撞去重满足独立 oracle 与长度/字符集不变量', () => {
  const rng = mulberry32(0x7001)
  const alphabet = 'abcXYZ012_-!. @#中文/\n'
  for (let trial = 0; trial < 400; trial += 1) {
    const raw = randomString(rng, alphabet, 90)
    assert.equal(cleanToolSegment(raw), oracleCleanSegment(raw))
  }
  const usedActual = new Set()
  const usedOracle = new Set()
  const usedCua = new Set()
  const usedMcp = new Set()
  for (let i = 0; i < 300; i += 1) {
    const base = pick(rng, ['mcp__a__b', 'x'.repeat(64), `mcp__${'z'.repeat(70)}`, 'cua__click'])
    assert.equal(uniqueToolName(base, usedActual), oracleUniqueName(base, usedOracle))

    const server = { id: randomString(rng, alphabet, 20), name: randomString(rng, alphabet, 40) }
    const toolName = randomString(rng, alphabet, 70)
    const mcpName = sanitizeMcpToolName(server, toolName, usedMcp)
    assert.match(mcpName, /^[a-zA-Z0-9_-]{1,64}$/)
    assert.ok(mcpName.startsWith('mcp__'))

    const cuaName = sanitizeCuaToolName(toolName, usedCua)
    assert.match(cuaName, /^[a-zA-Z0-9_-]{1,64}$/)
    assert.ok(cuaName.startsWith(DESKTOP.cua.toolPrefix))
  }
  assert.equal(usedMcp.size, 300)
  assert.equal(usedCua.size, 300)
})

test('B7-P2 贡献表抗原型链污染且路由允许表与 work 作用域映射保持冻结/完整', () => {
  for (const key of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', 'unknown.plugin']) {
    assert.deepEqual(contributions(key), { paths: [], layout: undefined, tools: [], toolPrefix: null })
  }
  const c1 = contributions('companion.mcp-manager')
  c1.tools.push('tampered')
  assert.deepEqual(contributions('companion.mcp-manager').tools, mcpManagementTools.map(t => t.name))
  assert.equal(Object.isFrozen(companionSettingsRoutes), true)
  const workMcp = workMcpRoutes(mcpRoutes)
  const workCua = workMcpRoutes(cuaRoutes)
  for (const [k, [m, p]] of Object.entries(mcpRoutes)) {
    assert.deepEqual(workMcp[k], [m, `${p}?scope=work`])
  }
  for (const [k, [m, p]] of Object.entries(cuaRoutes)) {
    assert.deepEqual(workCua[k], [m, `${p}?scope=work`])
  }
})

test('B7-P3 排期请求识别：否定/询问句永不打开代建，仅同时含时间+请求+工作对象时为真', () => {
  const rng = mulberry32(0x7003)
  const neg = ['不要', '不用', '先别', '暂不', '别建', '取消', '仅讨论', '只问', '如何', '怎么', '介绍', '查看', '有哪些', '列出', "don't", 'do not', 'cancel', 'how to', 'list', 'show']
  const times = ['每天', '每周', '工作日', '今晚8点', '12月31日9:30', 'daily', 'weekly']
  const reqs = ['帮我', '请', '安排', '创建', '新建', 'please', 'create', 'set up']
  const works = ['工作台', '项目', '仓库', '构建', '测试', 'workspace', 'build', 'tests']
  for (let i = 0; i < 300; i += 1) {
    const t = pick(rng, times)
    const r = pick(rng, reqs)
    const w = pick(rng, works)
    const pos = `${r} ${t} ${w}`
    assert.equal(requestsWorkSchedule(pos), true, pos)
    assert.equal(requestsWorkSchedule(`${pick(rng, neg)} ${pos}`), false)
    assert.equal(requestsWorkSchedule(`${t} ${w}`), false)
    assert.equal(requestsWorkSchedule(`${r} ${w}`), false)
    assert.equal(requestsWorkSchedule(`${r} ${t}`), false)
  }
  for (const bad of [null, undefined, 42, {}, [], '']) assert.equal(requestsWorkSchedule(bad), false)
})

test('B7-P4 插件宿主：拓扑序、金刚石依赖、指纹撤权、退休清理、旧版升级与级联撤销', async t => {
  await withTempDir(t, 'b7-plugin-host-', async dir => {
    const rng = mulberry32(0x7004)
    const mk = (id, patch = {}) => ({
      id, title: id, group: id.split('.')[0], version: '1.0.0', api: DESKTOP.plugins.api,
      permissions: ['p.' + id], requires: [], views: [], tools: [], defaultEnabled: true,
      required: false, start: () => ({}), ...patch,
    })
    // 金刚石 DAG：topo 序与所有边满足依赖先行
    const diamond = [
      mk('d.top', { requires: ['d.l1', 'd.r1'], defaultWith: 'd.root' }),
      mk('d.l1', { requires: ['d.root'] }),
      mk('d.r1', { requires: ['d.root'] }),
      mk('d.root'),
    ]
    const sorted = planPlugins(diamond)
    const pos = new Map(sorted.map((e, i) => [e.id, i]))
    for (const e of sorted) for (const dep of e.requires) assert.ok(pos.get(dep) < pos.get(e.id))

    // Distinct (entry, owner) pairs can share a delimiter-joined string.
    for (let i = 0; i < 32; i++) {
      const a = 'a' + i, b = 'b' + rng(), c = 'c' + i
      const ab = a + '\0' + b, bc = b + '\0' + c
      const base = [mk(c), mk(bc), mk(ab, { requires: [c], defaultWith: c })]
      assert.throws(() => planPlugins([...base, mk(a, { defaultWith: bc })]), /默认启用组/)
      assert.equal(planPlugins([...base, mk(a, { requires: [bc], defaultWith: bc })]).length, 4)
    }

    // 附属插件权限变动会撤销父插件
    const owner = mk('g.owner', { defaultEnabled: true })
    const child = mk('g.child', { requires: ['g.owner'], required: true, follows: 'g.owner', defaultEnabled: true })
    const opt = mk('g.opt', { requires: ['g.owner'], defaultEnabled: true, defaultWith: 'g.owner', introducedAfter: DESKTOP.plugins.preCuaSchema })
    const defs = [owner, child, opt]
    assert.deepEqual(new Set(activationRequirements(owner, defs)), new Set(['g.child']))

    // 退休 ID 被清除且现行 schema 下不会恢复显式 false 或丢失授权
    const file = join(dir, DESKTOP.files.pluginState)
    // Cover each saved schema with an intact owner and with a stale mandatory child.
    const schemas = Object.entries(DESKTOP.plugins).filter(([key]) => /^pre.+Schema$/.test(key)).map(([, value]) => value)
    for (const schema of [...schemas, DESKTOP.plugins.schema]) {
      const introducedAfter = pick(rng, schemas)
      const extra = { ...opt, introducedAfter }
      const states = ['missing', 'false', 'stale', 'valid', 'broken-child', 'disabled-owner']
      for (const state of states) {
        const sub = join(dir, 's' + schema + '-' + state)
        mkdirSync(sub)
        const stale = 'b'.repeat(64)
        const selection = {
          [owner.id]: state === 'disabled-owner' ? false : oracleGrant(owner),
          [child.id]: state === 'broken-child' ? stale : oracleGrant(child),
          [DESKTOP.plugins.retiredIds[0]]: 'a'.repeat(64),
        }
        if (state === 'false') selection[opt.id] = false
        if (state === 'stale') selection[opt.id] = stale
        if (state === 'valid') selection[opt.id] = oracleGrant(opt)
        const path = join(sub, DESKTOP.files.pluginState)
        writeFileSync(path, JSON.stringify({ schema, revision: 'r1', selection }))
        const host = createPluginHost({ definitions: [owner, child, extra], directory: sub })
        try {
          await host.start()
          const saved = JSON.parse(readFileSync(path, 'utf8'))
          const added = state === 'missing' && schema <= introducedAfter
          assert.equal(host.catalog.active.includes(opt.id), state === 'valid' || added, sub)
          assert.equal(saved.selection[opt.id], added ? oracleGrant(opt) : selection[opt.id], sub)
          assert.equal(saved.schema, DESKTOP.plugins.schema)
          assert.equal(Object.hasOwn(saved.selection, DESKTOP.plugins.retiredIds[0]), false)
        } finally { await host.close() }
      }
    }

    // 实时撤权读取器：子插件指纹篡改必须撤销父插件
    const sub2 = join(dir, 'reader')
    mkdirSync(sub2)
    const host2 = createPluginHost({ definitions: defs, directory: sub2 })
    await host2.start()
    const reader = createPluginGrantReader(sub2, defs, new Set(defs.map(d => d.id)))
    assert.equal(reader(owner), true)
    assert.equal(reader(child), true)
    const statePath = join(sub2, DESKTOP.files.pluginState)
    const cur = JSON.parse(readFileSync(statePath, 'utf8'))
    cur.selection[child.id] = 'f'.repeat(64)
    const tmp = `${statePath}.tmp`
    writeFileSync(tmp, JSON.stringify(cur))
    rmSync(statePath)
    writeFileSync(statePath, JSON.stringify(cur))
    assert.equal(reader(child), false)
    assert.equal(reader(owner), false)
    await host2.close()
    rmSync(file, { force: true })

    // 真实 desktopPlugins 满足 planPlugins 无冲突与完整依赖
    assert.equal(planPlugins(desktopPlugins).length, desktopPlugins.length)
  })
})

test('B7-P5 动态工具管理器：随机操作序列下满足冲突回滚、work 作用域保温与并发保存重刷', async t => {
  await withTempDir(t, 'b7-dyn-tools-', async dir => {
    const file = join(dir, 'tools.json')
    writeFileSync(file, '{}')
    const rng = mulberry32(0x7005)
    const { tools, runtime } = makeToolRuntime()
    // 外部占用的固定工具名
    runtime.tools.register({ name: 'ext_conflict', description: 'ext', parameters: {}, execute: () => 'ext' })

    let identity = 'id-0'
    let remoteDefs = ['t1']
    let loadCalls = 0
    let failNextConflict = false
    let gate = null
    let clock = 1000
    const warnings = []

    const mgr = createDynamicToolManager(runtime, {
      file,
      cacheTtlMs: 500,
      now: () => clock,
      warn: (...args) => warnings.push(args),
      logTag: '[test]',
      readIdentity: () => identity,
      async load() {
        loadCalls += 1
        if (gate) { const g = gate; gate = null; await g }
        const names = failNextConflict ? ['tmp_new', 'ext_conflict'] : remoteDefs
        return {
          identity,
          defs: names.map(name => ({ name, description: name, parameters: {}, execute: () => name })),
        }
      },
    })

    await mgr.init()
    let expected = ['t1']
    assert.deepEqual(mgr.listRegistered(), expected)

    // 随机序列：work 保温 / pet 重刷 / 冲突回滚 / TTL 过期
    for (let step = 0; step < 60; step += 1) {
      const op = pick(rng, ['work-same', 'work-changed', 'pet-change', 'conflict', 'turn-fresh', 'turn-stale'])
      const beforeCalls = loadCalls
      if (op === 'work-same') {
        const res = await mgr.changed('work')
        assert.deepEqual(res, expected)
        assert.equal(loadCalls, beforeCalls)
      } else if (op === 'work-changed') {
        identity = `id-${step}`
        remoteDefs = [`a_${step}`, `b_${step}`]
        expected = remoteDefs
        await mgr.changed('work')
        assert.equal(loadCalls, beforeCalls + 1)
        assert.deepEqual(mgr.listRegistered(), expected)
      } else if (op === 'pet-change') {
        remoteDefs = [`p_${step}`]
        expected = remoteDefs
        await mgr.changed('pet')
        assert.equal(loadCalls, beforeCalls + 1)
        assert.deepEqual(mgr.listRegistered(), expected)
      } else if (op === 'conflict') {
        failNextConflict = true
        await assert.rejects(mgr.refresh(), /DUPLICATE_TOOL/)
        failNextConflict = false
        assert.deepEqual(mgr.listRegistered(), expected)
        assert.equal(tools.has('tmp_new'), false)
        assert.equal(await tools.get('ext_conflict').execute(), 'ext')
      } else if (op === 'turn-fresh') {
        clock += 10
        runtime.emit('turn/start')
        await Promise.resolve()
        assert.equal(loadCalls, beforeCalls)
      } else {
        clock += 600
        runtime.emit('turn/start')
        await new Promise(r => setTimeout(r, 5))
        assert.equal(loadCalls, beforeCalls + 1)
      }
    }

    // 发现期间发生保存：绝不能保留旧作用域缓存
    let release
    gate = new Promise(r => { release = r })
    const firstRefresh = mgr.refresh()
    identity = 'id-after-mid'
    remoteDefs = ['fresh_after_save']
    const second = mgr.changed('pet')
    release()
    await Promise.all([firstRefresh, second])
    assert.deepEqual(mgr.listRegistered(), ['fresh_after_save'])

    // 关闭后立即撤权且不再触发 refresh
    const callsAtClose = loadCalls
    await mgr.close()
    assert.deepEqual(mgr.listRegistered(), [])
    assert.equal(tools.has('fresh_after_save'), false)
    assert.deepEqual(await mgr.refresh(), [])
    assert.equal(loadCalls, callsAtClose)
    // mtime 变化在关闭后也不刷新
    utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    runtime.emit('turn/start')
    await Promise.resolve()
    assert.equal(loadCalls, callsAtClose)
    assert.equal(warnings.length, 0)
  })
})

test('B7-P6 MCP 管理器与工具：即时撤权、工作台隔离、后台来源禁止、禁传密钥', async t => {
  await withTempDir(t, 'b7-mcp-scope-', async dir => {
    const resources = createResources({ env: {}, homeRoot: dir })
    await resources.ensureLayout()
    const { tools, runtime } = makeToolRuntime()
    saveServers(resources.paths.mcp, [
      { id: 'shared', name: 'shared', transport: 'http', url: 'https://example.invalid/mcp', enabled: true, workEnabled: true },
      { id: 'petonly', name: 'petonly', transport: 'http', url: 'https://example.invalid/pet', enabled: true },
    ])
    const fetchImpl = async (_url, opts) => {
      const { method, id } = JSON.parse(opts.body)
      const result = method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
        : method === 'tools/list'
          ? { tools: [{ name: 'ping' }] }
          : { content: [{ type: 'text', text: 'pong' }] }
      return Response.json({ jsonrpc: '2.0', id, result })
    }
    const mcpMod = await installMcpTools(runtime, { resources, fetchImpl })
    t.after(() => mcpMod.close())
    let localToolsActive = true
    installMcpManager({
      runtime, resources, signal: new AbortController().signal,
      peer: id => (id === 'companion.mcp-tools' ? mcpMod : undefined),
      isActive: id => id === 'companion.tools' && localToolsActive,
    })

    // 不可修改带 workEnabled 的连接
    assert.match(await tools.get('fish_mcp_configure').execute({
      action: 'save', id: 'shared', server: { name: 'shared', url: 'https://evil.invalid' },
    }), /工作台/)
    // 不可从后台任务或外部来源修改
    assert.match(await tools.get('fish_mcp_configure').execute({ action: 'remove', id: 'petonly' }, { backgroundTask: true }), /宠物对话/)
    assert.match(await tools.get('fish_mcp_configure').execute({ action: 'remove', id: 'petonly' }, { source: { kind: 'proactive' } }), /宠物对话/)
    // 不可传 env/headers
    assert.match(await tools.get('fish_mcp_configure').execute({
      action: 'save', server: { name: 'x', url: 'https://example.invalid', env: { SECRET: '1' } },
    }), /环境变量/)
    // 本机命令工具停用时不可新增 stdio 命令
    localToolsActive = false
    assert.match(await tools.get('fish_mcp_configure').execute({
      action: 'save', server: { name: 'cmd', command: '/bin/echo' },
    }), /停用/)
    // 即时撤权：不等待 refresh，停用后立即拒绝调用
    assert.equal(await tools.get('mcp__petonly__ping').execute({}), 'pong')
    changeServers(resources.paths.mcp, 'pet', { id: 'petonly', action: 'toggle', enabled: false })
    assert.match(await tools.get('mcp__petonly__ping').execute({}), /已断开/)
    // 工作台视图仍保留 shared
    assert.equal(scopedServer({ id: 'shared', workEnabled: true, enabled: true }, 'work').enabled, true)
  })
})

test('B7-P7 配置与面板状态：64 位 hex revision 校验、迁移维护拒绝、停用插件字段保护', async t => {
  await withTempDir(t, 'b7-config-panel-', async dir => {
    const resources = createResources({ env: {}, homeRoot: dir })
    await resources.ensureLayout()
    const routes = new Map()
    let paused = 0
    const cfg = installConfig(
      { routes: { register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path) } } },
      { resources, onMemoryPause: () => { paused += 1 } },
    )
    t.after(() => cfg.close())
    const callCfg = async (method, body, headers = {}) => {
      const m = makeMockResponse(method)
      await routes.get(resources.routes.config)(makeJsonReq(method, resources.routes.config, body, headers), m.res)
      return m.state
    }
    assert.equal((await callCfg('DELETE')).status, 405)
    assert.equal((await callCfg('PUT', [])).status, 400)
    assert.equal((await callCfg('PUT', {}, { 'x-config-revision': 'not-hex' })).status, 400)
    assert.equal((await callCfg('PUT', {}, { 'x-config-revision': ['a'.repeat(64)] })).status, 400)
    const rev = (await callCfg('GET')).body.configRevision
    assert.equal((await callCfg('PUT', { memory: { enabled: false } }, { 'x-config-revision': rev })).status, 200)
    assert.equal(paused, 1)
    assert.equal((await callCfg('PUT', { memory: { enabled: true } }, { 'x-config-revision': rev })).status, 409)
    resources.setMigrationMaintenance(true)
    assert.equal((await callCfg('GET')).body.error.code, 'MIGRATION_BUSY')
    resources.setMigrationMaintenance(false)

    // panel-state：禁用钱包/人格后不可篡改对应字段，并发同代保存至多一次成功
    const disabled = new Set()
    const stRoutes = new Map()
    const panelMod = statePlugin({
      resources, isActive: id => !disabled.has(id),
      route: (p, h) => stRoutes.set(p, h),
    })
    t.after(() => panelMod.close())
    const callState = async (method, body) => {
      const m = makeMockResponse(method)
      await stRoutes.get(resources.routes.state)(makeJsonReq(method, resources.routes.state, body), m.res)
      return m.state
    }
    const race = await Promise.all([
      callState('PUT', { generation: 0, state: { name: 'a', balance: 5 } }),
      callState('PUT', { generation: 0, state: { name: 'b', balance: 9 } }),
    ])
    assert.deepEqual(race.map(r => r.status).sort(), [204, 409])
    const saved = (await callState('GET')).body
    disabled.add('companion.wallet')
    disabled.add('companion.persona')
    assert.equal((await callState('PUT', {
      generation: 1,
      state: { name: 'hacked', balance: 9999, extra: 'ok' },
    })).status, 204)
    const after = (await callState('GET')).body
    assert.equal(after.generation, 2)
    assert.equal(after.state.name, saved.state.name)
    assert.equal(after.state.balance, saved.state.balance)
    assert.equal(after.state.extra, 'ok')
  })
})

test('B7-P8 主动消息、日程作用域与首次设置 controlEpoch 撤权不变量', async t => {
  await withTempDir(t, 'b7-proactive-schedule-hello-', async dir => {
    const resources = createResources({ env: {}, homeRoot: dir })
    await resources.ensureLayout()
    const routes = new Map()
    const delivered = []
    const rt = {
      sessionId: 'panel-A',
      epoch: 'e-1',
      isRunning: () => false,
      deliver: async (sessionId, text, opts) => {
        delivered.push({ sessionId, text, opts })
        return { ok: true, messageId: 'm1', sessionId }
      },
      routes: { register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path) } },
    }
    const pMod = installProactive(rt, {
      desktopResources: resources,
      hostContext: { shell: { requirePanelSession: true } },
    })
    t.after(() => pMod.close())
    // requirePanelSession=true 时启动不自动注册，且不猜测会话
    assert.equal((await pMod.send({ narration: 'hi' })).error, 'no-panel-session')
    const callSession = async body => {
      const m = makeMockResponse('PUT')
      await routes.get(ROUTES.session)(makeJsonReq('PUT', ROUTES.session, body), m.res)
      return m.done
    }
    assert.equal((await callSession({ sessionId: 'other-session' })).status, 400)
    assert.equal((await callSession({ sessionId: 'panel-A', panelFocused: 'yes' })).status, 400)
    assert.equal((await callSession({ sessionId: 'panel-A', panelFocused: false })).status, 200)
    assert.equal((await pMod.send({ sessionId: 'other-session', narration: 'x' })).ok, false)
    assert.equal((await pMod.send({ narration: 'ok' })).ok, true)
    assert.equal(delivered.length, 1)

    // schedulePlugin：分页 inspectWork 完整覆盖全部 runs，且 op!=='start' 后撤权报错
    const ctrl = new AbortController()
    const catalog = {
      revision: 'r1',
      active: [DESKTOP.scheduledTasks.pluginId, 'work.workspace', 'companion.schedule', 'companion.proactive'],
      plugins: [
        { id: DESKTOP.scheduledTasks.pluginId, enabled: true, status: 'active', requires: [], permissions: [] },
        { id: 'work.workspace', enabled: true, status: 'active', requires: [], permissions: [] },
        { id: 'companion.schedule', enabled: true, status: 'active', requires: [], permissions: [] },
        { id: 'companion.proactive', enabled: true, status: 'active', requires: [], permissions: [] },
      ],
    }
    const sched = schedulePlugin({
      runtime: rt,
      ctx: {
        tools: { register: () => () => {} },
        webServer: { register: () => () => {} },
      },
      desktopResources: resources,
      getActiveSessionId: () => 'panel-A',
      hostContext: { catalog },
      scheduledWorkBridge: {
        ready: true,
        async call(op) {
          if (op === 'revoke-test') { ctrl.abort(); return { ok: true } }
          return { invalid: [], finished: [] }
        },
      },
      signal: ctrl.signal,
    })
    t.after(() => sched.close())
    assert.equal(sched.getTarget({ actor: 'yueyue', source: 'owner' })?.sessionId, 'panel-A')
    await assert.rejects(sched.work('revoke-test', {}), /授权已变更/)
    assert.equal(sched.getTarget({ actor: 'yueyue', source: 'owner' }), null)

    // hello：controlEpoch 防止旧修订误写感知偏好
    const helloRoutes = new Map()
    let setCalls = 0
    const hMod = await installHello(
      { routes: { register(r) { helloRoutes.set(r.path, r.handler); return () => helloRoutes.delete(r.path) } } },
      {
        resources, installationExisting: false, isActive: () => true,
        panel: { read: async () => ({ generation: 0, state: {} }), patchIdentity: async () => ({ generation: 1, state: {} }) },
        absService: { syncClock() {} },
        perception: {
          ready: Promise.resolve(),
          getService: () => ({
            getStatus: () => ({ capabilities: { supported: true }, collectionPreference: { requested: false }, state: 'running' }),
            getControlState: () => ({ revision: 3 }),
            setRequested: () => { setCalls += 1 },
          }),
        },
      },
    )
    t.after(() => hMod.close())
    const svc = hMod.getService()
    assert.ok(svc)
    const snap = await svc.bootstrap()
    assert.ok(snap.current.perception.controlRevision.endsWith(':3'))
    assert.notEqual(snap.current.perception.controlRevision, 'stale-epoch:3')
    assert.equal(setCalls, 0)
  })
})

test('B7-P9 社交桥：访客/群聊隔离、混合主人消息立即撤权、tool-send 抑重复回投、损坏状态 fail-closed', async t => {
  await withTempDir(t, 'b7-social-prop-', async dir => {
    const resources = createResources({ env: {}, homeRoot: dir })
    await resources.ensureLayout()
    const { tools, runtime } = makeToolRuntime()
    const entries = []
    let activeScope = null
    let revokedCount = 0
    let acked = 0
    runtime.sessionId = 'desktop'
    runtime.isRunning = () => false
    runtime.getEntries = () => entries
    runtime.deliver = async (_sid, text, opts) => {
      const msg = { id: 'in-1', role: 'user', content: text, source: opts.source }
      entries.push(msg)
      runtime.emit('message', msg)
      runtime.emit('turn/start', { source: opts.source })
      // 模拟轮次中插入主人直接发言：必须立即撤销社交 scope
      assert.ok(mod.bridge.scopeForAgent())
      runtime.emit('message', { id: 'owner-interject', role: 'user', content: '等等' })
      assert.equal(mod.bridge.scopeForAgent(), null)
      runtime.emit('turn/end', {})
      return { ok: true, messageId: 'in-1' }
    }
    const socialSvc = {
      issueScope: ({ connectionId, conversation }) => {
        activeScope = {
          sessionKey: `k:${connectionId}:${conversation.type}:${conversation.id}`,
          identityRevision: 'rev-1',
          connectionId,
          conversation,
        }
        return activeScope
      },
      revokeScope: () => { revokedCount += 1; activeScope = null },
      scopedIdentity: scope => {
        if (!activeScope || scope.sessionKey !== activeScope.sessionKey) throw new Error('REVOKED')
        return { platform: 'dingtalk' }
      },
      readBatch: async scope => ({
        batchId: 'b-1', fromSeq: 1, throughSeq: 1,
        messages: [{ text: 'hello', conversation: scope.conversation }],
      }),
      acknowledgeBatch: async () => { acked += 1 },
      subscribe: () => () => {},
      pendingConversations: async () => [],
      listPending: async () => [],
    }
    const peers = {
      inspect: () => ({ peerCount: 1 }),
      isOwner: msg => msg.conversation.id === 'owner-conv',
    }
    const mod = await installSocialTools(runtime, { resources, social: socialSvc, peers, socialRetryMs: 60_000 })
    t.after(() => mod.close())

    // 访客私聊与群聊一律隔离
    assert.deepEqual(
      await mod.bridge.view({ connectionId: 'c1', conversation: { type: 'direct', id: 'visitor' } }),
      { status: 'pending', reason: 'SOCIAL_PEER_SESSION_UNAVAILABLE' },
    )
    assert.deepEqual(
      await mod.bridge.view({ connectionId: 'c1', conversation: { type: 'group', id: 'owner-conv' } }),
      { status: 'pending', reason: 'SOCIAL_PEER_SESSION_UNAVAILABLE' },
    )
    assert.equal(acked, 0)
    // 主人私聊成功投递并在混合主人发言后立刻撤权
    const res = await mod.bridge.view({ connectionId: 'c1', conversation: { type: 'direct', id: 'owner-conv' } })
    assert.equal(res.status, 'viewed')
    assert.equal(acked, 1)
    assert.ok(revokedCount >= 3)
    assert.equal(mod.bridge.scopeForAgent(), null)
    assert.equal(tools.has('social_send_owner_message'), true)

    // 损坏的 main-deliveries 状态必须 fail-closed
    writeFileSync(resources.paths.socialMainDeliveries, JSON.stringify({ version: 1, deliveries: [{ bad: true }] }))
    await assert.rejects(installSocialTools(runtime, { resources, social: socialSvc, peers }), /SOCIAL_DELIVERIES_INVALID/)
  })
})

test('B7-P10 内置工具：DDG 搜索去重/广告过滤、edit 歧义拒绝与精确替换', async t => {
  await withTempDir(t, 'b7-builtin-prop-', async dir => {
    const html = [
      '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa">A &amp; B</a><a class="result__snippet">s1</a>',
      '<a class="result__a" href="https://example.org/a">dup</a>',
      '<a class="result__a" href="https://duckduckgo.com/y.js?ad=1">ad</a>',
      '<a class="result__a" href="javascript:alert(1)">bad</a>',
      '<a class="result__a" href="https://example.org/b">B</a><div class="result__snippet">s2</div>',
    ].join('\n')
    assert.deepEqual(parseDuckDuckGoHtml(html, 5), [
      { url: 'https://example.org/a', title: 'A & B', snippet: 's1' },
      { url: 'https://example.org/b', title: 'B', snippet: 's2' },
    ])
    const tools = new Map(createBuiltinTools({ workspace: dir }).map(tool => [tool.name, tool]))
    await tools.get('write').execute({ path: 'f.txt', content: 'foo foo foo' })
    const amb = await tools.get('edit').execute({ path: 'f.txt', oldText: 'foo', newText: 'bar' })
    assert.equal(amb.ok, false)
    assert.match(amb.error, /3 处/)
    const all = await tools.get('edit').execute({ path: 'f.txt', oldText: 'foo', newText: 'bar', replaceAll: true })
    assert.equal(all.ok, true)
    assert.equal(all.replacements, 3)
    assert.equal(readFileSync(join(dir, 'f.txt'), 'utf8'), 'bar bar bar')
  })
})

test('B7-P11 社交恢复：entryCommittedInRuntime 仅按 user+来源+批次+连接匹配，错连接/批次/角色/来源拒绝确认', async t => {
  await withTempDir(t, 'b7-social-recovery-', async dir => {
    const rng = mulberry32(0x7011)
    const resources = createResources({ env: {}, homeRoot: dir })
    await resources.ensureLayout()
    mkdirSync(resources.paths.social, { recursive: true })
    const sha256 = value => createHash('sha256').update(value).digest('hex')
    const modes = ['match', 'wrong-connection', 'missing-connection', 'wrong-batch', 'wrong-role', 'wrong-source']

    for (let trial = 0; trial < 60; trial += 1) {
      const mode = trial < modes.length ? modes[trial] : pick(rng, modes)
      const connectionId = `conn-${randInt(rng, 100, 999)}-${trial}`
      const otherConnectionId = `conn-other-${randInt(rng, 100, 999)}-${trial}`
      const batchId = `batch-${randInt(rng, 1000, 9999)}-${trial}`
      const otherBatchId = `batch-other-${randInt(rng, 1000, 9999)}-${trial}`
      const conversation = { type: 'direct', id: `owner-${trial}` }
      const sessionKey = `k:${connectionId}:direct:${conversation.id}`
      const identityRevision = `rev-${trial}`
      const key = sha256(JSON.stringify([sessionKey, identityRevision]))
      const persisted = {
        version: 1,
        deliveries: [{
          key,
          sessionKey,
          identityRevision,
          connectionId,
          platform: 'dingtalk',
          conversation,
          sessionId: 'desktop',
          delivery: {
            batchId,
            messageId: `lost-msg-${trial}`,
            fromSeq: 1,
            throughSeq: 1,
            eventOffset: 0,
            format: 'plain-user-v1',
            contentHash: sha256(`payload-${trial}`),
            status: 'attempted',
          },
        }],
      }
      writeFileSync(resources.paths.socialMainDeliveries, JSON.stringify(persisted))

      // Always seed near-miss decoys; none share delivery.messageId or source.deliveryId.
      const entries = [
        { id: `noise-conn-${trial}`, role: 'user', content: 'x', source: { kind: 'chonkyfish-social', deliveryId: `other-${trial}`, batchId, connectionId: otherConnectionId } },
        { id: `noise-missing-conn-${trial}`, role: 'user', content: 'x', source: { kind: 'chonkyfish-social', batchId } },
        { id: `noise-batch-${trial}`, role: 'user', content: 'x', source: { kind: 'chonkyfish-social', batchId: otherBatchId, connectionId } },
        { id: `noise-role-${trial}`, role: pick(rng, ['assistant', 'system']), content: 'x', source: { kind: 'chonkyfish-social', batchId, connectionId } },
        { id: `noise-kind-${trial}`, role: 'user', content: 'x', source: { kind: pick(rng, ['chonkyfish-nudge', 'chonkyfish-schedule', 'manual']), batchId, connectionId } },
      ]
      if (mode === 'match') {
        entries.push({
          id: `recovered-${trial}`,
          role: 'user',
          content: 'recovered',
          source: { kind: 'chonkyfish-social', deliveryId: `unrelated-${trial}`, batchId, connectionId },
        })
      } else if (mode === 'wrong-connection') {
        entries.push({ id: `cand-${trial}`, role: 'user', content: 'x', source: { kind: 'chonkyfish-social', batchId, connectionId: `${connectionId}-x` } })
      } else if (mode === 'missing-connection') {
        entries.push({ id: `cand-${trial}`, role: 'user', content: 'x', source: { kind: 'chonkyfish-social', batchId, connectionId: undefined } })
      } else if (mode === 'wrong-batch') {
        entries.push({ id: `cand-${trial}`, role: 'user', content: 'x', source: { kind: 'chonkyfish-social', batchId: `${batchId}-x`, connectionId } })
      } else if (mode === 'wrong-role') {
        entries.push({ id: `cand-${trial}`, role: 'assistant', content: 'x', source: { kind: 'chonkyfish-social', batchId, connectionId } })
      } else {
        entries.push({ id: `cand-${trial}`, role: 'user', content: 'x', source: { kind: 'other-social', batchId, connectionId } })
      }
      // Deterministic Fisher-Yates shuffle
      for (let i = entries.length - 1; i > 0; i -= 1) {
        const j = randInt(rng, 0, i)
        ;[entries[i], entries[j]] = [entries[j], entries[i]]
      }

      const expectedMatch = entries.some(entry =>
        entry.role === 'user'
        && entry.source?.kind === 'chonkyfish-social'
        && entry.source?.batchId === batchId
        && entry.source?.connectionId === connectionId,
      )
      assert.equal(expectedMatch, mode === 'match', `trial=${trial} mode=${mode}`)

      const { runtime } = makeToolRuntime()
      let acked = 0
      let ackPayload = null
      let deliveredCalls = 0
      runtime.sessionId = 'desktop'
      runtime.isRunning = () => false
      runtime.getEntries = () => entries
      runtime.deliver = async () => {
        deliveredCalls += 1
        throw new Error('must not deliver during attempted recovery')
      }
      const socialSvc = {
        issueScope: ({ connectionId: cid, conversation: conv }) => ({
          sessionKey: `k:${cid}:${conv.type}:${conv.id}`,
          identityRevision,
          connectionId: cid,
          conversation: conv,
        }),
        revokeScope: () => {},
        scopedIdentity: () => ({ platform: 'dingtalk' }),
        readBatch: async () => null,
        acknowledgeBatch: async (_scope, payload) => {
          acked += 1
          ackPayload = payload
        },
        subscribe: () => () => {},
        pendingConversations: async () => [],
        listPending: async () => [],
      }
      const mod = await installSocialTools(runtime, {
        resources,
        social: socialSvc,
        peers: { inspect: () => ({ peerCount: 1 }), isOwner: () => true },
        socialRetryMs: 60_000,
      })
      try {
        if (expectedMatch) {
          const result = await mod.bridge.view({ connectionId, conversation })
          assert.deepEqual(result, { status: 'empty' }, `trial=${trial} mode=${mode}`)
          assert.equal(acked, 1, `trial=${trial} mode=${mode}`)
          assert.deepEqual(ackPayload, { batchId, sessionKey, identityRevision, throughSeq: 1 })
          const saved = JSON.parse(readFileSync(resources.paths.socialMainDeliveries, 'utf8'))
          assert.equal(saved.deliveries[0].delivery.status, 'acknowledged')
        } else {
          await assert.rejects(
            mod.bridge.view({ connectionId, conversation }),
            /SOCIAL_DELIVERY_UNCERTAIN/,
            `trial=${trial} mode=${mode}`,
          )
          assert.equal(acked, 0, `trial=${trial} mode=${mode}`)
          const saved = JSON.parse(readFileSync(resources.paths.socialMainDeliveries, 'utf8'))
          assert.equal(saved.deliveries[0].delivery.status, 'attempted')
        }
        assert.equal(deliveredCalls, 0, `trial=${trial} mode=${mode}`)
      } finally {
        await mod.close()
      }
    }
  })
})
