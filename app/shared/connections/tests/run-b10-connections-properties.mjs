/**
 * 第十批 connections 组（connections + mcp，含 algorithms）固定种子属性与不变量测试。
 * 覆盖历史缺陷与隐式不变量，使用独立 oracle 生成输入与操作序列，无 .ai/ 依赖。
 *
 *   node --test app/shared/connections/tests/run-b10-connections-properties.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP, ROUTES } from '../../../../core/contracts/spec.ts'
import { createConnectionHandler } from '../http.ts'
import { GOOGLE_MCP, GOOGLE_MCP_BY_ID, GOOGLE_MCP_SUMMARIES, MODEL_SHORTCUTS } from '../presets.ts'
import {
  endpoint,
  petIdentity,
  serverKey,
  workDeclarations,
  workIdentity,
} from '../../mcp/algorithms/identity.ts'
import { resolveServerWithAuth } from '../../mcp/auth.ts'
import { callMcpTool, createHttpSession, listMcpTools } from '../../mcp/client.ts'
import {
  authorizationUrl,
  beginGoogleLogin,
  exchangeCode,
  refreshAccess,
  revokeToken,
} from '../../mcp/google-oauth.ts'
import { changeServers, scopedServer } from '../../mcp/management.ts'
import {
  cleanServer,
  deleteSession,
  listServers,
  publicServer,
  readGoogleClient,
  readMcpSnapshot,
  readSession,
  saveGoogleClient,
  saveServers,
  saveSession,
  serverEnabled,
  signedInIds,
  toolEnabled,
  writeGoogleClient,
} from '../../mcp/store.ts'

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))
const pick = (rng, list) => list[Math.floor(rng() * list.length)]

function withTempDir(t, prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return fn(dir)
}

function sha256Json(input) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

function oracleVariables(value, http) {
  if (value == null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) return null
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string' || v.includes('\0')) return null
    if (http) {
      if (!/^[a-zA-Z0-9_-]+$/.test(k) || /[\r\n]/.test(v)) return null
      if (/^(host|content-length|transfer-encoding|connection|mcp-session-id)$/i.test(k)) return null
    } else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) {
      return null
    }
  }
  return value
}

function oracleCleanServer(row) {
  if (!row || typeof row !== 'object') return null
  const name = typeof row.name === 'string' ? row.name.trim() : ''
  const transport = row.transport === 'stdio' ? 'stdio' : row.transport === 'http' ? 'http' : ''
  if (!name || !transport) return null
  const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : 'GENERATED'
  const common = { id, name, transport }
  if (row.enabled === false) common.enabled = false
  if (row.workEnabled === true) common.workEnabled = true
  for (const key of ['disabledTools', 'workDisabledTools']) {
    if (Array.isArray(row[key]) && row[key].length) {
      common[key] = [...new Set(row[key].filter(x => typeof x === 'string'))]
    }
  }
  const google = GOOGLE_MCP.find(item => item.id === id)
  if (google && (transport !== 'http' || row.url !== google.url)) return null
  if (transport === 'http') {
    const url = typeof row.url === 'string' ? row.url.trim() : ''
    let parsed
    try { parsed = new URL(url) } catch { return null }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const headers = oracleVariables(row.headers, true)
    if (headers === null || parsed.username || parsed.password) return null
    return { ...common, url, ...(headers && !google ? { headers } : {}) }
  }
  const command = typeof row.command === 'string' ? row.command.trim() : ''
  if (!command) return null
  const args = Array.isArray(row.args) ? row.args.filter(x => typeof x === 'string') : []
  const env = oracleVariables(row.env, false)
  if (env === null || command.includes('\0') || args.some(a => a.includes('\0'))) return null
  return { ...common, command, args, ...(env ? { env } : {}) }
}

function sendMockRequest(handler, path, method, body, { onData } = {}) {
  const req = Object.assign(new EventEmitter(), { url: path, method })
  const state = { status: 0, headers: {}, raw: '', body: undefined }
  const res = {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers = {}) {
      this.headersSent = true
      state.status = status
      state.headers = headers
    },
    end(payload = '') {
      state.raw = typeof payload === 'string' ? payload : String(payload)
      const contentType = state.headers['content-type'] || ''
      if (contentType.includes('json')) {
        try { state.body = JSON.parse(state.raw) } catch { state.body = state.raw }
      } else {
        state.body = state.raw
      }
    },
  }
  const promise = handler(req, res)
  if (body !== undefined) {
    req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
  }
  if (onData) onData(req)
  else req.emit('end')
  return promise.then(() => state)
}

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  let index = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        const piece = chunks[index++]
        controller.enqueue(typeof piece === 'string' ? encoder.encode(piece) : piece)
      } else {
        controller.close()
      }
    },
  })
  return {
    ok: true,
    status: 200,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : '') },
    body: stream,
    text: async () => '',
  }
}

test('B10-P1 presets 深度冻结、映射双射与 URL 边界', () => {
  assert.equal(Object.isFrozen(MODEL_SHORTCUTS), true)
  for (const item of MODEL_SHORTCUTS) {
    assert.equal(Object.isFrozen(item), true)
    assert.equal(Object.isFrozen(item.models), true)
    assert.equal(new URL(item.baseUrl).protocol, 'https:')
    assert.equal(item.models.includes(item.model), true)
  }
  assert.equal(Object.isFrozen(GOOGLE_MCP), true)
  assert.equal(GOOGLE_MCP_BY_ID.size, GOOGLE_MCP.length)
  assert.ok(Object.isFrozen(GOOGLE_MCP_BY_ID))
  for (const action of ['set', 'delete', 'clear']) assert.equal(GOOGLE_MCP_BY_ID[action], undefined)
  assert.equal(Reflect.set(GOOGLE_MCP_BY_ID, 'get', () => GOOGLE_MCP[0]), false)
  assert.equal(Object.isFrozen(GOOGLE_MCP_SUMMARIES), true)
  assert.deepEqual(
    GOOGLE_MCP_SUMMARIES,
    GOOGLE_MCP.map(({ id, name }) => ({ id, name })),
  )
  for (const preset of GOOGLE_MCP) {
    assert.equal(Object.isFrozen(preset), true)
    assert.equal(Object.isFrozen(preset.scopes), true)
    assert.equal(GOOGLE_MCP_BY_ID.get(preset.id), preset)
    const parsed = new URL(preset.url)
    assert.equal(parsed.protocol, 'https:')
    assert.equal(parsed.username, '')
    assert.equal(parsed.password, '')
  }
  for (const key of ['__proto__', 'constructor', 'toString', 'unknown']) {
    assert.equal(GOOGLE_MCP_BY_ID.get(key), undefined)
  }
})

test('B10-P2 store cleanServer / publicServer / prototype 隔离与原子写盘', t => {
  withTempDir(t, 'b10-store-', dir => {
    const rng = mulberry32(0xb10002)
    const ids = ['  ', '', 'srv-1', 'google-gmail', 'google-maps', '__proto__', 'constructor', undefined]
    const names = ['', '  ', 'demo', ' 演示 ', 123, null]
    const transports = ['http', 'stdio', 'ws', undefined]
    const urls = [
      'https://example.invalid/mcp',
      'http://127.0.0.1:8080/mcp',
      'https://gmailmcp.googleapis.com/mcp/v1',
      ' https://gmailmcp.googleapis.com/mcp/v1 ',
      'https://user:pass@example.invalid/mcp',
      'ftp://example.invalid/mcp',
      'javascript:alert(1)',
      'not a url',
      undefined,
    ]
    const commands = ['', '  ', 'node', 'bad\0cmd', '/bin/echo', undefined]
    const argsPool = [undefined, [], ['a', 1, 'b'], ['ok', 'bad\0arg'], 'not-array']
    const headerPool = [
      undefined,
      null,
      {},
      [],
      { Authorization: 'Bearer tok' },
      { Host: 'evil.invalid' },
      { 'MCP-Session-Id': 'inject' },
      { 'Content-Length': '5' },
      { 'Transfer-Encoding': 'chunked' },
      { Connection: 'close' },
      { 'Bad Name': 'v' },
      { 'X-Test': 'a\r\nb' },
      { 'X-Null': 'a\0b' },
      { 'X-Num': 123 },
    ]
    const envPool = [
      undefined,
      null,
      {},
      [],
      { TOKEN: 'abc' },
      { _A1: 'v' },
      { '1BAD': 'v' },
      { 'BAD-KEY': 'v' },
      { NULL_VAL: 'a\0b' },
      { NUM: 42 },
      Object.defineProperty({}, '__proto__', { value: 'safe-own', enumerable: true, configurable: true }),
    ]
    const disabledPool = [undefined, [], [123], ['a', 'a', 9, 'b']]

    for (let i = 0; i < 600; i += 1) {
      const candidate = {
        id: pick(rng, ids),
        name: pick(rng, names),
        transport: pick(rng, transports),
        enabled: pick(rng, [undefined, true, false, 0, 'false']),
        workEnabled: pick(rng, [undefined, true, false, 1, 'true']),
        url: pick(rng, urls),
        headers: pick(rng, headerPool),
        command: pick(rng, commands),
        args: pick(rng, argsPool),
        env: pick(rng, envPool),
        disabledTools: pick(rng, disabledPool),
        workDisabledTools: pick(rng, disabledPool),
      }
      const actual = cleanServer(candidate)
      const expected = oracleCleanServer(candidate)
      if (expected === null) {
        assert.equal(actual, null, `trial ${i}: ${JSON.stringify(candidate)}`)
      } else {
        assert.ok(actual !== null, `trial ${i}: expected valid for ${JSON.stringify(candidate)}`)
        const normalized = expected.id === 'GENERATED' ? { ...actual, id: 'GENERATED' } : actual
        assert.deepEqual(normalized, expected, `trial ${i}`)
        assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false)
        const pub = publicServer(actual)
        assert.equal('env' in pub, false)
        assert.equal('headers' in pub, false)
        const secrets = actual.env ?? actual.headers
        const expectedKeys = secrets ? Object.keys(secrets) : []
        assert.deepEqual(pub.secretKeys ?? [], expectedKeys)
        assert.equal(serverEnabled(actual, 'pet'), actual.enabled !== false)
        assert.equal(serverEnabled(actual, 'work'), actual.workEnabled === true)
        assert.equal(toolEnabled(actual, 'a', 'pet'), !(actual.disabledTools ?? []).includes('a'))
        assert.equal(toolEnabled(actual, 'a', 'work'), !(actual.workDisabledTools ?? []).includes('a'))
        assert.equal(toolEnabled(actual, 123, 'pet'), true)
        assert.equal(toolEnabled(null, 'a', 'pet'), false)
      }
    }

    // Prototype pollution check on __proto__ env key
    const protoEnv = Object.defineProperty({}, '__proto__', { value: 'val', enumerable: true, configurable: true })
    const cleanedProto = cleanServer({ id: 'p', name: 'p', transport: 'stdio', command: 'echo', env: protoEnv })
    assert.ok(cleanedProto && cleanedProto.env)
    assert.equal(Object.hasOwn(cleanedProto.env, '__proto__'), true)
    assert.equal(Object.getPrototypeOf(cleanedProto.env), Object.prototype)

    // Missing / corrupt / array JSON resilience and session semantics
    const file = join(dir, 'mcp.json')
    assert.deepEqual(readMcpSnapshot(file), { servers: [], google: { clientId: '', clientSecret: '' }, signedIn: [] })
    writeFileSync(file, '{broken')
    assert.deepEqual(listServers(file), [])
    writeFileSync(file, JSON.stringify({ servers: 'bad', google: [], sessions: [{ refreshToken: 'idx0' }] }))
    assert.deepEqual(readMcpSnapshot(file), { servers: [], google: { clientId: '', clientSecret: '' }, signedIn: [] })
    assert.equal(readSession(file, '0'), null)
    assert.equal(readSession(file, 'toString'), null)
    assert.equal(readSession(file, 'constructor'), null)

    assert.strictEqual(saveGoogleClient(file, { clientId: ' cid ', clientSecret: ' sec ' }), undefined)
    assert.deepEqual(readGoogleClient(file), { clientId: 'cid', clientSecret: 'sec' })
    assert.strictEqual(saveGoogleClient(file, { clientId: 'cid2', clientSecret: '   ' }), undefined)
    assert.deepEqual(readGoogleClient(file), { clientId: 'cid2', clientSecret: 'sec' })
    const summary1 = writeGoogleClient(file, { clientId: ' cid3 ', clientSecret: ' new-secret-plain ' })
    assert.deepEqual(summary1, { clientId: 'cid3', hasSecret: true })
    assert.equal('clientSecret' in summary1, false)
    assert.equal(JSON.stringify(summary1).includes('new-secret-plain'), false)
    const summary2 = writeGoogleClient(file, { clientId: 'cid4', clientSecret: '' })
    assert.deepEqual(summary2, { clientId: 'cid4', hasSecret: true })
    assert.equal('clientSecret' in summary2, false)
    assert.equal(JSON.stringify(summary2).includes('new-secret-plain'), false)
    assert.deepEqual(readGoogleClient(file), { clientId: 'cid4', clientSecret: 'new-secret-plain' })

    saveSession(file, 'google-gmail', { refreshToken: '', accessToken: 'a', expiresAt: 10 })
    assert.equal(readSession(file, 'google-gmail')?.refreshToken, '')
    assert.deepEqual(signedInIds(file), [])
    saveSession(file, 'google-drive', { refreshToken: 'r', accessToken: 'b', expiresAt: 20 })
    assert.deepEqual(signedInIds(file), ['google-drive'])
    assert.equal(deleteSession(file, 'toString'), false)
    assert.equal(deleteSession(file, 'google-gmail'), true)
    assert.equal(deleteSession(file, 'google-gmail'), false)

    saveServers(file, [{ id: 's1', name: 'one', transport: 'http', url: 'https://example.invalid/mcp' }])
    assert.deepEqual(readdirSync(dir), ['mcp.json'])
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600)
    }
  })
})

test('B10-P3 identity 哈希独立 oracle、作用域隔离与原生碰撞规则', () => {
  const rng = mulberry32(0xb10003)
  for (let i = 0; i < 200; i += 1) {
    const base = {
      id: `id-${i}-${randInt(rng, 0, 999)}`,
      name: pick(rng, ['GitHub API', '中文服务', 'a___b---c', '___', 'Very Long Service Name 123456']),
      transport: pick(rng, ['http', 'stdio']),
      command: 'node',
      args: ['--flag', String(i)],
      env: { B: '2', A: '1' },
      url: `https://example.invalid/${i}`,
      headers: { 'X-B': '2', 'X-A': '1' },
      enabled: pick(rng, [undefined, true, false]),
      workEnabled: pick(rng, [undefined, true, false]),
      disabledTools: ['t1'],
      workDisabledTools: ['t2'],
    }
    const petFlipped = { ...base, workEnabled: !base.workEnabled, workDisabledTools: ['changed'] }
    assert.equal(workIdentity(base), sha256Json([
      base.id, base.name, base.command, base.args, base.env, base.url, base.headers, base.workDisabledTools,
    ]))
    assert.equal(
      workIdentity(base),
      workIdentity({ ...base, enabled: base.enabled === false ? true : false, disabledTools: ['other'] }),
    )
    assert.equal(petIdentity([base]), petIdentity([petFlipped]))
    if (base.enabled === false) {
      assert.equal(petIdentity([base]), sha256Json([]))
    }
    const key = serverKey(base)
    const slug = base.name.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 16)
    assert.equal(key, 'fish_' + (slug || 'mcp') + '_' + sha256Json(base.id).slice(0, 10))
  }

  // endpoint key-order invariance & url/serverUrl equivalence
  const ep1 = endpoint({ url: 'https://example.invalid/mcp', headers: { B: '2', A: '1' }, env_http_headers: { Z: '9', Y: '8' } })
  const ep2 = endpoint({ serverUrl: 'https://example.invalid/mcp', http_headers: { A: '1', B: '2' }, env_http_headers: { Y: '8', Z: '9' } })
  assert.equal(ep1, ep2)
  assert.equal(endpoint({ url: 'not-a-url' }), null)
  assert.equal(endpoint(null), null)
  assert.equal(endpoint({}), null)

  // workDeclarations: native name/endpoint collision, cua-driver suppression, and dual null-endpoint quirk
  const valid = { id: 'a', name: 'Alpha', transport: 'http', url: 'https://a.invalid/mcp' }
  const cua = { id: 'c', name: 'Cua', transport: 'stdio', command: '/opt/bin/cua-driver', args: ['mcp'] }
  const bad1 = { id: 'b1', name: 'Bad One' }
  const bad2 = { id: 'b2', name: 'Bad Two' }
  const decls = workDeclarations(
    [valid, { ...valid, id: 'a2' }, cua, bad1, bad2],
    [{ name: 'existing', endpoint: endpoint(valid), computer: true, enabled: true }],
  )
  // valid & a2 collide on endpoint; cua suppressed by native computer; only first null-endpoint passes (used.add(null))
  assert.deepEqual(decls.map(d => d.key), [serverKey(bad1)])
})

test('B10-P4 management 随机操作序列与独立模型 oracle 等价', t => {
  withTempDir(t, 'b10-mgmt-', dir => {
    const file = join(dir, 'mcp.json')
    const rng = mulberry32(0xb10004)
    const model = new Map()
    // Seed one Google server + unrelated session to ensure changeServers never clobbers sessions
    const gmail = GOOGLE_MCP_BY_ID.get('google-gmail')
    saveGoogleClient(file, { clientId: 'cid', clientSecret: 'csec' })
    saveSession(file, 'google-gmail', { refreshToken: 'keep-me', accessToken: 'acc', expiresAt: 999999 })
    saveServers(file, [{ id: gmail.id, name: gmail.name, transport: 'http', url: gmail.url, enabled: true }])
    model.set(gmail.id, {
      id: gmail.id, name: gmail.name, transport: 'http', url: gmail.url,
      enabled: true, workEnabled: false, disabledTools: [], workDisabledTools: [], headers: undefined, env: undefined,
    })

    const nextName = idx => `svc_${idx}`
    let counter = 1
    for (let step = 0; step < 120; step += 1) {
      const scope = pick(rng, ['pet', 'work'])
      const otherScope = scope === 'work' ? 'pet' : 'work'
      const action = pick(rng, ['save-new', 'save-edit', 'import', 'toggle', 'tool', 'remove'])
      const ids = [...model.keys()]
      const existingById = id => model.get(id)

      if (action === 'save-new') {
        const name = nextName(counter++)
        const isHttp = rng() < 0.5
        const server = isHttp
          ? { name, url: `https://svc${counter}.invalid/mcp`, headers: { Authorization: `tok-${counter}` } }
          : { name, command: 'node', args: [`s${counter}.js`], env: { SECRET: `env-${counter}` } }
        changeServers(file, scope, { action: 'save', server })
        const stored = listServers(file).find(s => s.name === name)
        assert.ok(stored)
        model.set(stored.id, {
          ...stored,
          enabled: stored.enabled !== false,
          workEnabled: stored.workEnabled === true,
          disabledTools: stored.disabledTools ?? [],
          workDisabledTools: stored.workDisabledTools ?? [],
        })
      } else if (action === 'save-edit' && ids.length) {
        const target = existingById(pick(rng, ids))
        const keepDest = rng() < 0.6
        const server = target.transport === 'http'
          ? { name: target.name, url: keepDest ? target.url : `https://moved${counter++}.invalid/mcp` }
          : { name: target.name, command: target.command, args: keepDest ? target.args : [`moved-${counter++}.js`] }
        if (target.id === gmail.id) {
          assert.throws(() => changeServers(file, scope, { action: 'save', id: target.id, server }), /Google/)
        } else {
          changeServers(file, scope, { action: 'save', id: target.id, server })
          const expectedSecret = keepDest
            ? (target.transport === 'http' ? target.headers : target.env)
            : undefined
          const stored = listServers(file).find(s => s.id === target.id)
          assert.deepEqual(target.transport === 'http' ? stored.headers : stored.env, expectedSecret)
          model.set(target.id, {
            ...target,
            url: server.url,
            command: server.command,
            args: server.args,
            headers: target.transport === 'http' ? expectedSecret : undefined,
            env: target.transport === 'stdio' ? expectedSecret : undefined,
          })
        }
      } else if (action === 'import') {
        const nameA = nextName(counter++)
        const dupName = rng() < 0.4 && ids.length ? existingById(pick(rng, ids)).name : nextName(counter++)
        const config = {
          [rng() < 0.5 ? 'mcpServers' : 'mcp_servers']: {
            [nameA]: { url: `https://imp${counter}.invalid/mcp` },
            [dupName]: { url: `https://impdup${counter}.invalid/mcp` },
          },
        }
        const before = readFileSync(file, 'utf8')
        if ([...model.values()].some(m => m.name === dupName)) {
          assert.throws(() => changeServers(file, scope, { action: 'import', config }), /同名/)
          assert.equal(readFileSync(file, 'utf8'), before)
        } else {
          changeServers(file, scope, { action: 'import', config })
          for (const nm of [nameA, dupName]) {
            const stored = listServers(file).find(s => s.name === nm)
            assert.ok(stored)
            model.set(stored.id, {
              ...stored,
              enabled: stored.enabled !== false,
              workEnabled: stored.workEnabled === true,
              disabledTools: stored.disabledTools ?? [],
              workDisabledTools: stored.workDisabledTools ?? [],
            })
          }
        }
      } else if (action === 'toggle' && ids.length) {
        const target = existingById(pick(rng, ids))
        const enabled = rng() < 0.5
        changeServers(file, scope, { action: 'toggle', id: target.id, enabled })
        target[scope === 'work' ? 'workEnabled' : 'enabled'] = enabled
      } else if (action === 'tool' && ids.length) {
        const target = existingById(pick(rng, ids))
        const toolName = pick(rng, ['read', 'write', 'delete'])
        const enabled = rng() < 0.5
        changeServers(file, scope, { action: 'tool', id: target.id, name: toolName, enabled })
        const field = scope === 'work' ? 'workDisabledTools' : 'disabledTools'
        const set = new Set(target[field])
        if (enabled) set.delete(toolName)
        else set.add(toolName)
        target[field] = [...set]
      } else if (action === 'remove' && ids.length) {
        const target = existingById(pick(rng, ids))
        const otherActive = otherScope === 'work' ? target.workEnabled : target.enabled
        if (otherActive) {
          assert.throws(() => changeServers(file, scope, { action: 'remove', id: target.id }), /另一端/)
        } else if (target.id === gmail.id) {
          assert.throws(() => changeServers(file, scope, { action: 'remove', id: target.id }), /Google/)
        } else {
          changeServers(file, scope, { action: 'remove', id: target.id })
          model.delete(target.id)
        }
      }

      // Verify state matches model and secrets never leak through scopedServer
      const snapshot = readMcpSnapshot(file)
      assert.equal(snapshot.servers.length, model.size)
      assert.deepEqual(snapshot.google, { clientId: 'cid', clientSecret: 'csec' })
      assert.equal(readSession(file, 'google-gmail')?.refreshToken, 'keep-me')
      for (const row of snapshot.servers) {
        const expected = model.get(row.id)
        assert.ok(expected)
        const view = scopedServer(row, scope)
        assert.equal('env' in view, false)
        assert.equal('headers' in view, false)
        assert.equal('workEnabled' in view, false)
        assert.equal('workDisabledTools' in view, false)
        assert.equal(view.enabled, scope === 'work' ? expected.workEnabled : expected.enabled)
        assert.equal(view.shared, scope === 'work' ? expected.enabled : expected.workEnabled)
        assert.deepEqual(view.disabledTools, scope === 'work' ? expected.workDisabledTools : expected.disabledTools)
      }
    }
  })
})

test('B10-P5 google-oauth 与 auth：PKCE、回调校验、并发刷新保护与取消边界', async t => {
  const url = new URL(authorizationUrl({
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1234/callback',
    scopes: ['s1', 's2'],
    state: 'st-1',
    codeChallenge: 'ch-1',
  }))
  assert.equal(url.searchParams.get('scope'), 's1 s2')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.get('prompt'), 'consent')

  await assert.rejects(
    exchangeCode({
      clientId: 'c', clientSecret: 's', code: 'k', redirectUri: 'http://127.0.0.1/cb', codeVerifier: 'v',
      fetchImpl: async () => ({ ok: false, json: async () => ({ error_description: 'desc', error: 'err' }) }),
    }),
    /desc/,
  )
  await assert.rejects(
    refreshAccess({
      clientId: 'c', clientSecret: 's', refreshToken: 'r',
      fetchImpl: async () => ({ ok: false, json: async () => 'not-an-object' }),
    }),
    /Google 登录已失效/,
  )
  assert.equal(await revokeToken({ token: '', fetchImpl: async () => { throw new Error('must not call') } }), false)
  assert.equal(await revokeToken({ token: 't', fetchImpl: async () => { throw new Error('net') } }), false)
  const abortCtrl = new AbortController()
  await assert.rejects(
    revokeToken({
      token: 't',
      signal: abortCtrl.signal,
      fetchImpl: async () => { abortCtrl.abort(new Error('STOP')); throw new Error('net') },
    }),
    /STOP/,
  )

  // beginGoogleLogin: 404 path ignored, state mismatch, missing code, oauth error, timeout
  for (const mode of ['state', 'missing-code', 'error', 'valid']) {
    let authUrl = ''
    const login = await beginGoogleLogin({
      clientId: 'cid', clientSecret: 'csec', scopes: ['s'], timeoutMs: 2000,
      openImpl(opened) { authUrl = opened },
      fetchImpl: async (_u, opts) => {
        assert.equal(opts.body.get('code'), 'good-code')
        return { ok: true, json: async () => ({ refresh_token: 'ref', access_token: 'acc', expires_in: '1800' }) }
      },
    })
    const state = new URL(authUrl).searchParams.get('state')
    const wrongPath = new URL(login.redirectUri)
    wrongPath.pathname = '/other'
    assert.equal((await fetch(wrongPath)).status, 404)

    const cb = new URL(login.redirectUri)
    if (mode === 'state') cb.searchParams.set('state', 'bad')
    else cb.searchParams.set('state', state)
    if (mode === 'error') {
      cb.searchParams.set('error', 'access_denied')
      cb.searchParams.set('error_description', '用户拒绝')
    } else if (mode === 'valid') {
      cb.searchParams.set('code', 'good-code')
    }
    // Attach expectation handler before firing the callback so immediate rejections never trigger unhandledRejection.
    const doneExpectation = mode === 'state'
      ? assert.rejects(login.done, /状态不一致/)
      : mode === 'missing-code'
        ? assert.rejects(login.done, /缺少授权码/)
        : mode === 'error'
          ? assert.rejects(login.done, /用户拒绝/)
          : login.done.then(token => assert.deepEqual(token, { refresh_token: 'ref', access_token: 'acc', expires_in: '1800' }))
    const resp = await fetch(cb)
    assert.equal(resp.status, 200)
    await doneExpectation
    await assert.rejects(fetch(login.redirectUri), err => err.cause?.code === 'ECONNREFUSED')
  }

  // Timeout closes listener
  const timed = await beginGoogleLogin({
    clientId: 'cid', clientSecret: 'csec', scopes: ['s'], timeoutMs: 30, openImpl() {},
  })
  const timedExpectation = assert.rejects(timed.done, /超时/)
  await timedExpectation
  await assert.rejects(fetch(timed.redirectUri), err => err.cause?.code === 'ECONNREFUSED')

  // resolveServerWithAuth: refresh boundary & concurrent logout/re-login protection
  await withTempDir(t, 'b10-auth-', async dir => {
    const mcpFile = join(dir, 'mcp.json')
    const gmail = { id: 'google-gmail', name: 'Gmail', transport: 'http', url: GOOGLE_MCP_BY_ID.get('google-gmail').url }
    const baseNow = 1_000_000
    saveGoogleClient(mcpFile, { clientId: 'cid', clientSecret: 'csec' })

    // Fresh token (> now + refreshBeforeMs) skips refresh
    saveSession(mcpFile, gmail.id, {
      refreshToken: 'r1', accessToken: 'cached', expiresAt: baseNow + DESKTOP.mcp.refreshBeforeMs + 1,
    })
    const cached = await resolveServerWithAuth(gmail, {
      mcpFile, now: () => baseNow, fetchImpl: async () => { throw new Error('must not refresh') },
    })
    assert.equal(cached.ok && cached.server.accessToken, 'cached')

    // Exact boundary (=== now + refreshBeforeMs) triggers refresh
    saveSession(mcpFile, gmail.id, {
      refreshToken: 'r1', accessToken: 'old', expiresAt: baseNow + DESKTOP.mcp.refreshBeforeMs,
    })
    let refreshed = 0
    const bound = await resolveServerWithAuth(gmail, {
      mcpFile, now: () => baseNow, persist: false,
      fetchImpl: async () => { refreshed += 1; return { ok: true, json: async () => ({ access_token: 'new1', expires_in: 600 }) } },
    })
    assert.equal(refreshed, 1)
    assert.equal(bound.ok && bound.server.accessToken, 'new1')
    assert.equal(readSession(mcpFile, gmail.id)?.accessToken, 'old')

    // Concurrent logout during refresh must NOT resurrect session
    await resolveServerWithAuth(gmail, {
      mcpFile, now: () => baseNow,
      fetchImpl: async () => {
        deleteSession(mcpFile, gmail.id)
        return { ok: true, json: async () => ({ access_token: 'zombie', refresh_token: 'r-zombie' }) }
      },
    })
    assert.equal(readSession(mcpFile, gmail.id), null)

    // Concurrent re-login during refresh must NOT be overwritten by stale refresh
    saveSession(mcpFile, gmail.id, { refreshToken: 'r-old', accessToken: 'a-old', expiresAt: 0 })
    await resolveServerWithAuth(gmail, {
      mcpFile, now: () => baseNow,
      fetchImpl: async () => {
        saveSession(mcpFile, gmail.id, { refreshToken: 'r-new-login', accessToken: 'a-new-login', expiresAt: baseNow + 999999 })
        return { ok: true, json: async () => ({ access_token: 'a-stale', refresh_token: 'r-stale' }) }
      },
    })
    assert.deepEqual(readSession(mcpFile, gmail.id), {
      refreshToken: 'r-new-login', accessToken: 'a-new-login', expiresAt: baseNow + 999999,
    })
  })
})

test('B10-P6 client HTTP SSE/JSON 分块、分页环检测、redirect:error 与 stdio 帧解析', async () => {
  const rng = mulberry32(0xb10006)
  // Chunked SSE with multi-byte UTF-8, CRLF separators, notifications, and multi-line data
  const seenRequests = []
  const tools = await listMcpTools({ transport: 'http', url: 'https://mcp.invalid/mcp', accessToken: 'tok' }, {
    fetchImpl: async (_url, opts) => {
      assert.equal(opts.redirect, 'error')
      const body = JSON.parse(opts.body)
      seenRequests.push({ body, headers: opts.headers })
      if (body.method === 'notifications/initialized') {
        return { ok: true, status: 202, headers: { get: () => '' }, body: { cancel: async () => {} } }
      }
      const result = body.method === 'initialize'
        ? { protocolVersion: '2025-03-26' }
        : body.params?.cursor === 'p2'
          ? { tools: [{ name: 't2', description: '鱼🐟' }, { name: '' }, null] }
          : { tools: [{ name: 't1', description: '一', inputSchema: { type: 'object' } }], nextCursor: 'p2' }
      const fullSse = 'data: {"method":"notifications/progress"}\r\n\r\ndata: ' +
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) + '\r\n\r\n'
      const bytes = new TextEncoder().encode(fullSse)
      const slices = []
      for (let pos = 0; pos < bytes.length;) {
        const step = randInt(rng, 1, 7)
        slices.push(bytes.slice(pos, pos + step))
        pos += step
      }
      const resp = sseResponse(slices)
      resp.headers = { get: n => (n === 'content-type' ? 'text/event-stream' : n === 'mcp-session-id' ? 'sid-1' : '') }
      return resp
    },
  })
  assert.deepEqual(tools, [
    { name: 't1', description: '一', inputSchema: { type: 'object' } },
    { name: 't2', description: '鱼🐟' },
  ])
  assert.equal(seenRequests[2].headers['mcp-session-id'], 'sid-1')
  assert.equal(seenRequests[2].headers['mcp-protocol-version'], '2025-03-26')
  assert.equal(seenRequests[2].headers.authorization, 'Bearer tok')

  // Duplicate cursor rejected
  await assert.rejects(
    listMcpTools({ transport: 'http', url: 'https://mcp.invalid/mcp' }, {
      fetchImpl: async (_u, opts) => {
        const body = JSON.parse(opts.body)
        if (body.method === 'notifications/initialized') return { ok: true, status: 202, headers: { get: () => '' } }
        const result = body.method === 'tools/list' ? { tools: [], nextCursor: 'loop' } : { protocolVersion: '2024-11-05' }
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
        }
      },
    }),
    /分页重复/,
  )

  // Non-streaming SSE fallback
  const session = createHttpSession({ transport: 'http', url: 'https://mcp.invalid/mcp' }, async (_u, opts) => {
    const body = JSON.parse(opts.body)
    return {
      ok: true,
      headers: { get: () => 'text/event-stream' },
      text: async () => `:comment\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } })}\r\n\r\n`,
    }
  })
  assert.deepEqual(await session.request('ping'), { ok: true })

  // callMcpTool rejects blank name and normalizes non-object args
  await assert.rejects(callMcpTool({ transport: 'http', url: 'https://mcp.invalid' }, '  '), TypeError)
  let capturedArgs
  await callMcpTool({ transport: 'http', url: 'https://mcp.invalid' }, 'fn', ['not-object'], {
    fetchImpl: async (_u, opts) => {
      const body = JSON.parse(opts.body)
      if (body.method === 'tools/call') capturedArgs = body.params.arguments
      if (body.method === 'notifications/initialized') return { ok: true, status: 202, headers: { get: () => '' } }
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }),
      }
    },
  })
  assert.deepEqual(capturedArgs, {})

  // Stdio framing: CRLF, noise lines, multi-line single chunk, 1-byte chunks, out-of-order, error & sync throw
  let killed = 0
  const stdout = new EventEmitter()
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stdin: {
      write(payload) {
        const msg = JSON.parse(payload)
        if (msg.id == null) return
        if (msg.method === 'tools/list') {
          const batch = [
            'not-json-at-all',
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/ignored' }),
            JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'local-1' }] } }),
          ].join('\r\n') + '\r\n'
          for (let i = 0; i < batch.length; i += 3) stdout.emit('data', Buffer.from(batch.slice(i, i + 3)))
        } else {
          stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
        }
      },
    },
    kill() { killed += 1 },
  })
  const stdioTools = await listMcpTools({ transport: 'stdio', command: 'fake' }, { spawnImpl: () => child })
  assert.deepEqual(stdioTools, [{ name: 'local-1', description: '' }])
  assert.equal(killed, 1)

  // Synchronous stdin.write throw cleans waiting entry so subsequent exit doesn't mask error
  let failWrite = true
  const errChild = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stdin: { write() { if (failWrite) throw new Error('BROKEN_PIPE') } },
    kill() {},
  })
  await assert.rejects(listMcpTools({ transport: 'stdio', command: 'fake' }, { spawnImpl: () => errChild }), /BROKEN_PIPE/)
  failWrite = false
  errChild.emit('exit', 1)
})

test('B10-P7 http 处理器：作用域门禁、旧版 PUT 隔离、Google 原子增删与脱敏', async t => {
  await withTempDir(t, 'b10-http-', async dir => {
    const mcpFile = join(dir, 'mcp.json')
    let workActive = false
    let changedCalls = 0
    const handler = createConnectionHandler({
      mcpFile,
      desktopMcp: {
        workActive: () => workActive,
        changed() { changedCalls += 1 },
        native: async () => [{ name: 'native-1', enabled: true, provider: 'Codex' }],
      },
    })

    // workActive=false blocks scope=work with 403 even on GET
    assert.equal((await sendMockRequest(handler, `${ROUTES.mcp}?scope=work`, 'GET')).status, 403)
    workActive = true

    // PUT google client rejects non-object JSON
    for (const bad of ['null', '[]', '"str"', '123']) {
      assert.equal((await sendMockRequest(handler, ROUTES.mcpGoogleClient, 'PUT', bad)).status, 400)
    }
    const clientPut = await sendMockRequest(handler, ROUTES.mcpGoogleClient, 'PUT', { clientId: 'cid', clientSecret: 'TOPSECRET' })
    assert.deepEqual(clientPut.body, { ok: true, google: { clientId: 'cid', hasSecret: true } })
    assert.equal(clientPut.raw.includes('TOPSECRET'), false)
    const clientKeep = await sendMockRequest(handler, ROUTES.mcpGoogleClient, 'PUT', { clientId: 'cid-kept', clientSecret: '   ' })
    assert.deepEqual(clientKeep.body, { ok: true, google: { clientId: 'cid-kept', hasSecret: true } })
    assert.equal(clientKeep.raw.includes('TOPSECRET'), false)
    assert.equal('clientSecret' in clientKeep.body.google, false)

    // Create work-enabled server + pet-only server with secrets
    saveServers(mcpFile, [
      { id: 'w1', name: 'WorkSrv', transport: 'http', url: 'https://work.invalid/mcp', enabled: false, workEnabled: true, headers: { Authorization: 'WSECRET' }, workDisabledTools: ['del'] },
      { id: 'p1', name: 'PetSrv', transport: 'stdio', command: 'node', args: ['a.js'], enabled: true, env: { KEY: 'PSECRET' } },
    ])

    // GET never leaks secrets
    const getWork = await sendMockRequest(handler, `${ROUTES.mcp}?scope=work`, 'GET')
    assert.equal(getWork.status, 200)
    assert.doesNotMatch(getWork.raw, /TOPSECRET|WSECRET|PSECRET/)
    assert.deepEqual(getWork.body.presets, GOOGLE_MCP_SUMMARIES)
    assert.equal(getWork.body.native.length, 1)

    // Legacy PUT cannot grant workEnabled, cannot drop workEnabled server, preserves secrets iff destination unchanged
    const legacyPut = await sendMockRequest(handler, ROUTES.mcp, 'PUT', {
      servers: [
        null,
        { id: 'p1', name: 'PetSrv', transport: 'stdio', command: 'node', args: ['a.js'], workEnabled: true, workDisabledTools: ['x'] },
        { id: 'new-evil', name: 'Evil', transport: 'http', url: 'https://evil.invalid/mcp', workEnabled: true },
      ],
    })
    assert.equal(legacyPut.status, 200)
    assert.doesNotMatch(legacyPut.raw, /WSECRET|PSECRET/)
    const afterLegacy = listServers(mcpFile)
    const w1 = afterLegacy.find(s => s.id === 'w1')
    const p1 = afterLegacy.find(s => s.id === 'p1')
    const evil = afterLegacy.find(s => s.id === 'new-evil')
    assert.equal(w1?.workEnabled, true)
    assert.equal(w1?.enabled, false)
    assert.deepEqual(w1?.workDisabledTools, ['del'])
    assert.deepEqual(w1?.headers, { Authorization: 'WSECRET' })
    assert.equal(p1?.workEnabled, undefined)
    assert.deepEqual(p1?.env, { KEY: 'PSECRET' })
    assert.equal(evil?.workEnabled, undefined)

    // Legacy PUT changing command drops old env
    await sendMockRequest(handler, ROUTES.mcp, 'PUT', {
      servers: [{ id: 'p1', name: 'PetSrv', transport: 'stdio', command: 'node', args: ['b.js'] }],
    })
    assert.equal(listServers(mcpFile).find(s => s.id === 'p1')?.env, undefined)

    // Google auth DELETE refuses 409 when other scope still uses it, supports ?id= query
    saveSession(mcpFile, 'google-gmail', { refreshToken: 'r-g', accessToken: 'a-g', expiresAt: 0 })
    saveServers(mcpFile, [
      ...listServers(mcpFile),
      { id: 'google-gmail', name: 'Gmail', transport: 'http', url: GOOGLE_MCP_BY_ID.get('google-gmail').url, enabled: true, workEnabled: true },
    ])
    assert.equal((await sendMockRequest(handler, `${ROUTES.mcpGoogleAuth}?scope=work&id=google-gmail`, 'DELETE', {})).status, 409)
    changeServers(mcpFile, 'pet', { id: 'google-gmail', action: 'toggle', enabled: false })
    const delHandler = createConnectionHandler({
      mcpFile,
      desktopMcp: { workActive: () => true, changed() { changedCalls += 1 }, native: async () => [] },
      fetchImpl: async () => ({ ok: true, text: async () => '' }),
    })
    const delOk = await sendMockRequest(delHandler, `${ROUTES.mcpGoogleAuth}?scope=work&id=google-gmail`, 'DELETE', {})
    assert.deepEqual(delOk.body, { ok: true, id: 'google-gmail', revoked: true })
    assert.equal(readSession(mcpFile, 'google-gmail'), null)
    assert.equal(listServers(mcpFile).some(s => s.id === 'google-gmail'), false)
    assert.ok(changedCalls >= 2)
  })
})
