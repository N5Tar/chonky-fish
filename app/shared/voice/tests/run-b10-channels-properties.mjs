import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

import { createDingTalkDriver, DINGTALK_ROBOT_TOPIC, normalizeDingTalkEvent } from '../../channels/social/dingtalk.ts'
import { createOneBotDriver, normalizeEvent } from '../../channels/social/onebot.ts'
import { createSocialDriverFactory } from '../../channels/social/index.ts'
import { createVoiceOperationManager } from '../operations.ts'
import { createAliyunQwenTts } from '../providers/aliyun-qwen-tts.ts'
import { ALIYUN_VOICE_SOURCE, aliyunVoices } from '../providers/aliyun-voices.ts'
import { createVoiceProviders } from '../providers/index.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '../../../..')
const DINGTALK_URL = pathToFileURL(join(ROOT, 'app/shared/channels/social/dingtalk.ts')).href
const SOCIAL_INDEX_URL = pathToFileURL(join(ROOT, 'app/shared/channels/social/index.ts')).href

// Fixed-seed deterministic PRNG (Mulberry32). Re-run with SEED=<n>.
const SEED = Number(process.env.SEED ?? 20261231)
function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rng = makeRng(SEED)
const pick = arr => arr[Math.floor(rng() * arr.length)]
const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1))
const chance = p => rng() < p
const tick = () => new Promise(resolve => setImmediate(resolve))
function deferred() {
  let resolve, reject
  const promise = new Promise((r, j) => { resolve = r; reject = j })
  return { promise, resolve, reject }
}
async function until(predicate, label = 'condition') {
  const deadline = Date.now() + 3000
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timeout waiting for ${label}`)
    await tick()
  }
}
function runChild(script, env = {}) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  })
  assert.equal(res.status, 0, `child failed (status=${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  return res.stdout.trim()
}

let passed = 0
async function prop(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    console.error(`FAIL - ${name} (SEED=${SEED})`)
    throw error
  }
}

// ---------- Property 1: Lazy ws loading (cold-start guarantee) ----------
await prop('P1 dingtalk never eagerly loads ws on import or with injected socketFactory', async () => {
  const script = `
    import assert from 'node:assert/strict'
    import Module, { createRequire } from 'node:module'
    const req = createRequire(import.meta.url)
    const wsLoads = []
    const origLoad = Module._load
    Module._load = function (request, parent, isMain) {
      if (request === 'ws') wsLoads.push(request)
      return origLoad.apply(this, arguments)
    }
    const { createDingTalkDriver, DINGTALK_ROBOT_TOPIC } = await import(${JSON.stringify(DINGTALK_URL)})
    const { createSocialDriverFactory } = await import(${JSON.stringify(SOCIAL_INDEX_URL)})
    assert.equal(wsLoads.length, 0, 'import must not load ws')
    assert.equal(Object.keys(req.cache).some(k => /[\\\\/]node_modules[\\\\/]ws[\\\\/]/.test(k)), false, 'require.cache must not contain ws')

    const sockets = []
    class FakeSocket {
      readyState = 0
      listeners = new Map()
      sent = []
      addEventListener(n, f) { this.listeners.set(n, f) }
      send(v) { this.sent.push(JSON.parse(v)) }
      close() { this.readyState = 3; this.listeners.get('close')?.() }
      open() { this.readyState = 1; this.listeners.get('open')?.() }
      emit(n, d) { this.listeners.get(n)?.(d) }
    }
    const config = { id: 'd1', platform: 'dingtalk', provider: 'dingtalk-stream', clientId: 'cid', robotCode: 'bot' }
    const driver = createDingTalkDriver(config, {
      clientSecret: 'SEC_INJECTED',
      pingIntervalMs: 0,
      reconnectMs: 60000,
      fetchImpl: async () => new Response(JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'TK' })),
      socketFactory: () => { const s = new FakeSocket(); sockets.push(s); return s },
    })
    assert.equal(wsLoads.length, 0, 'createDingTalkDriver must not load ws')
    await driver.start({ onStatus() {}, onMessage: async () => ({ accepted: true }) })
    while (!sockets.length) await new Promise(r => setImmediate(r))
    sockets[0].open()
    sockets[0].emit('message', { data: JSON.stringify({ type: 'CALLBACK', headers: { topic: DINGTALK_ROBOT_TOPIC, messageId: 'm1' }, data: JSON.stringify({ robotCode: 'bot', msgtype: 'text', text: { content: 'hi' }, msgId: 'id1', conversationId: 'c1', conversationType: '1', senderId: 'u1' }) }) })
    while (!sockets[0].sent.length) await new Promise(r => setImmediate(r))
    await driver.stop()
    assert.equal(typeof createSocialDriverFactory(), 'function')
    assert.equal(wsLoads.length, 0, 'injected socketFactory path must never load ws')
    assert.equal(Object.keys(req.cache).some(k => /[\\\\/]node_modules[\\\\/]ws[\\\\/]/.test(k)), false)
    console.log('INJECTED_OK')
  `
  assert.equal(runChild(script), 'INJECTED_OK')
})

await prop('P2 default socketFactory lazily loads ws once on real connect and fails closed on bad exports', async () => {
  const script = `
    import assert from 'node:assert/strict'
    import Module from 'node:module'
    let loads = 0
    let mode = 'ok'
    const constructed = []
    class MockWs {
      readyState = 0
      listeners = new Map()
      constructor(url, options) { constructed.push({ url, options }) }
      addEventListener(n, f) { this.listeners.set(n, f) }
      send() {}
      close() { this.readyState = 3; this.listeners.get('close')?.() }
      terminate() { this.close() }
      open() { this.readyState = 1; this.listeners.get('open')?.() }
    }
    const origLoad = Module._load
    Module._load = function (request, parent, isMain) {
      if (request === 'ws') {
        loads++
        if (mode === 'bad') return { notAConstructor: true }
        if (mode === 'throw') throw new Error('SECRET_WS_LOAD_FAILURE')
        return MockWs
      }
      return origLoad.apply(this, arguments)
    }
    const { createDingTalkDriver } = await import(${JSON.stringify(DINGTALK_URL)})
    const config = { id: 'd2', platform: 'dingtalk', provider: 'dingtalk-stream', clientId: 'cid', robotCode: 'bot' }
    let releaseGateway
    let gatewayCalls = 0
    const statuses = []
    const driver = createDingTalkDriver(config, {
      clientSecret: 'SEC_LAZY',
      pingIntervalMs: 0,
      reconnectMs: 1,
      maxFrameBytes: 4096,
      actionTimeoutMs: 2500,
      fetchImpl: () => {
        gatewayCalls++
        if (gatewayCalls === 1) return new Promise(r => { releaseGateway = r })
        return Promise.resolve(new Response(JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'TK_' + gatewayCalls })))
      },
    })
    assert.equal(loads, 0, 'not loaded at factory creation')
    await driver.start({ onStatus: (s, r) => statuses.push([s, r]), onMessage: async () => ({ accepted: true }) })
    await new Promise(r => setImmediate(r))
    assert.equal(loads, 0, 'not loaded while gateway fetch is pending')
    await driver.stop()
    releaseGateway(new Response(JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'STALE' })))
    await new Promise(r => setImmediate(r))
    assert.equal(loads, 0, 'stop before gateway resolves must not load ws')

    // Bad export fails closed without leaking or caching.
    mode = 'bad'
    await driver.start({ onStatus: (s, r) => statuses.push([s, r]), onMessage: async () => ({ accepted: true }) })
    while (!statuses.some(([, r]) => r === 'SOCIAL_CONNECT_FAILED')) await new Promise(r => setImmediate(r))
    await driver.stop()
    assert.equal(loads, 1)
    assert.equal(constructed.length, 0)

    // Throwing require fails closed without leaking error text or caching.
    mode = 'throw'
    statuses.length = 0
    await driver.start({ onStatus: (s, r) => statuses.push([s, r]), onMessage: async () => ({ accepted: true }) })
    while (!statuses.some(([, r]) => r === 'SOCIAL_CONNECT_FAILED')) await new Promise(r => setImmediate(r))
    await driver.stop()
    assert.equal(loads, 2)
    assert.equal(JSON.stringify(statuses).includes('SECRET_WS_LOAD_FAILURE'), false)

    // Valid export loads once and is reused across reconnects with exact options.
    mode = 'ok'
    statuses.length = 0
    await driver.start({ onStatus: (s, r) => statuses.push([s, r]), onMessage: async () => ({ accepted: true }) })
    while (constructed.length < 1) await new Promise(r => setImmediate(r))
    assert.equal(loads, 3)
    assert.equal(new URL(constructed[0].url).searchParams.get('ticket'), 'TK_' + gatewayCalls)
    assert.deepEqual(constructed[0].options, { maxPayload: 4096, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 2500 })
    // Simulate drop -> reconnect reuses cached constructor without reloading.
    await driver.stop()
    await driver.start({ onStatus: (s, r) => statuses.push([s, r]), onMessage: async () => ({ accepted: true }) })
    while (constructed.length < 2) await new Promise(r => setImmediate(r))
    assert.equal(loads, 3, 'ws constructor must be cached after valid load')
    await driver.stop()
    console.log('LAZY_OK')
  `
  assert.equal(runChild(script), 'LAZY_OK')

  // Verify the real installed ws package matches the required constructor/prototype contract without opening a socket.
  const req = createRequire(import.meta.url)
  const RealWs = req('ws')
  assert.equal(typeof RealWs, 'function')
  for (const method of ['addEventListener', 'send', 'close', 'terminate', 'ping', 'on']) {
    assert.equal(typeof RealWs.prototype[method], 'function', `ws.prototype.${method} missing`)
  }
})

// ---------- Property 3: DingTalk normalizeDingTalkEvent vs independent oracle ----------
await prop('P3 normalizeDingTalkEvent matches oracle over 400 random events', async () => {
  const config = { id: 'dt-1', platform: 'dingtalk', provider: 'dingtalk-stream', robotCode: 'bot-code' }
  const self = { connectionId: 'dt-1', platform: 'dingtalk', provider: 'dingtalk-stream', protocolUserId: 'bot-code', verifiedAt: '2026-01-01T00:00:00.000Z' }
  const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max && v.trim().length > 0
  const oracle = (ev, now, stats) => {
    const bump = (r, incIgnored) => {
      if (!stats) return
      if (incIgnored) stats.ignored = (stats.ignored ?? 0) + 1
      stats.reasons = { ...(stats.reasons ?? {}), [r]: ((stats.reasons ?? {})[r] ?? 0) + 1 }
    }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev) || ev.robotCode !== config.robotCode) {
      bump('identity-mismatch', false)
      return { throws: 'SOCIAL_EVENT_IDENTITY_MISMATCH' }
    }
    if (ev.msgtype !== 'text' || !isText(ev.text?.content, 32000)) { bump('non-text', true); return { value: null } }
    if (ev.conversationType !== '1' && ev.conversationType !== '2') { bump('unsupported-conversation', true); return { value: null } }
    if (ev.conversationType === '2' && ev.isInAtList !== true) { bump('group-not-at', true); return { value: null } }
    if (ev.senderId === ev.chatbotUserId || ev.senderId === config.robotCode || ev.isBot === true) { bump('self-message', true); return { value: null } }
    if (!isText(ev.msgId) || !isText(ev.conversationId) || !isText(ev.senderId)) return { throws: 'SOCIAL_PROTOCOL_ID_INVALID' }
    const sent = Number(ev.createAt)
    const sender = { id: ev.senderId }
    if (isText(ev.senderNick)) sender.name = ev.senderNick
    if (isText(ev.senderStaffId)) sender.staffId = ev.senderStaffId
    if (isText(ev.senderCorpId)) sender.corpId = ev.senderCorpId
    return {
      value: {
        connectionId: config.id,
        platform: config.platform,
        provider: config.provider,
        self: structuredClone(self),
        messageId: ev.msgId,
        conversation: { type: ev.conversationType === '1' ? 'direct' : 'group', id: ev.conversationId },
        sender,
        text: ev.text.content,
        sentAt: Number.isFinite(sent) && sent > 0 ? sent : now,
        mentionsSelf: ev.isInAtList === true,
        replyToSelf: false,
      },
    }
  }
  const msgTypes = ['text', 'image', 'picture', undefined, 123]
  const contents = ['你好', 'hi 🚀', '   ', '', 'a'.repeat(32001), 42, undefined]
  const convTypes = ['1', '2', '3', 1, undefined]
  const ids = ['id-1', ' ', '', 'x'.repeat(257), 123, 'bot-code', 'chatbot']
  for (let i = 0; i < 400; i++) {
    const ev = chance(0.08) ? pick([null, undefined, 'str', [], 42]) : {
      robotCode: chance(0.85) ? 'bot-code' : 'wrong',
      msgtype: pick(msgTypes),
      text: chance(0.9) ? { content: pick(contents) } : null,
      conversationType: pick(convTypes),
      isInAtList: pick([true, false, 'true', undefined]),
      senderId: pick(ids),
      chatbotUserId: 'chatbot',
      isBot: pick([true, false, undefined]),
      msgId: pick(['m-' + i, ' ', 'x'.repeat(257)]),
      conversationId: pick(['c-' + i, '', ' ']),
      senderNick: pick(['Alice', ' ', 'x'.repeat(257), 99, undefined]),
      senderStaffId: pick(['staff-1', '', 'x'.repeat(257), undefined]),
      senderCorpId: pick(['corp-1', ' ', 123, undefined]),
      createAt: pick([1700000000000 + i, 0, -5, 'NaN', undefined, '1700000001234']),
    }
    const now = 1800000000000 + i
    const frozenReasons = Object.freeze({ existing: 1 })
    const s1 = { ignored: 0, reasons: frozenReasons }
    const s2 = { ignored: 0, reasons: frozenReasons }
    const expected = oracle(ev, now, s1)
    if (expected.throws) {
      assert.throws(() => normalizeDingTalkEvent(ev, config, self, now, s2), { code: expected.throws })
    } else {
      assert.deepEqual(normalizeDingTalkEvent(ev, config, self, now, s2), expected.value)
    }
    assert.deepEqual(s2, s1)
    assert.equal(frozenReasons.existing, 1)
  }
})

// ---------- Property 4: DingTalk driver UTF-8 framing, routes, fencing, no-retry, redaction ----------
await prop('P4 dingtalk driver enforces UTF-8 byte cap, webhook eviction, no-retry, redaction and fencing', async () => {
  const config = { id: 'dt-prop', platform: 'dingtalk', provider: 'dingtalk-stream', clientId: 'app-id', robotCode: 'bot-id' }
  const secret = 'TOP_SECRET_CLIENT_VALUE'
  const clock = { value: 1700000000000 }
  const maxWebhooks = 3
  const maxFrameBytes = 1024
  const sockets = []
  const requests = []
  const statuses = []
  const received = []
  let responder = async () => new Response(JSON.stringify({ errcode: 0 }))
  class Sock {
    readyState = 0; listeners = new Map(); sent = []; terminated = false
    addEventListener(n, f) { this.listeners.set(n, f) }
    on(n, f) { this.listeners.set(n, f) }
    send(v) { this.sent.push(JSON.parse(v)) }
    close() { this.readyState = 3; this.listeners.get('close')?.() }
    terminate() { this.terminated = true; this.close() }
    open() { this.readyState = 1; this.listeners.get('open')?.() }
    frame(obj) { this.listeners.get('message')?.({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) }) }
  }
  const driver = createDingTalkDriver(config, {
    clientSecret: secret,
    now: () => clock.value,
    maxWebhooks,
    maxFrameBytes,
    sendIntervalMs: 0,
    ownerSendIntervalMs: 0,
    pingIntervalMs: 0,
    reconnectMs: 60000,
    fetchImpl: async (url, init) => {
      requests.push({ url, init })
      if (url.includes('/connections/open')) {
        return new Response(JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'TICKET_SECRET' }))
      }
      return responder(url, init)
    },
    socketFactory: () => { const s = new Sock(); sockets.push(s); return s },
  })
  await driver.start({
    onStatus: (s, r) => statuses.push([s, r]),
    onMessage: async msg => { received.push(msg); return { accepted: true } },
  })
  await until(() => sockets.length === 1)
  sockets[0].open()
  const ws = sockets[0]

  // Verify LRU-style bounded webhook eviction against oracle Map.
  const oracleHooks = new Map()
  for (let i = 0; i < 40; i++) {
    clock.value += 10
    const cid = 'conv-' + randInt(0, 6)
    const session = `SESSION_${i}_SECRET`
    const url = `https://oapi.dingtalk.com/robot/sendBySession?session=${session}`
    const bad = chance(0.2)
    const webhook = bad ? `https://evil.test/robot/sendBySession?session=${session}` : url
    const expires = clock.value + (chance(0.15) ? -10 : 1000)
    const prevAcks = ws.sent.length
    ws.frame({
      type: 'CALLBACK',
      headers: { topic: DINGTALK_ROBOT_TOPIC, messageId: 'msg-' + i },
      data: JSON.stringify({
        robotCode: 'bot-id',
        msgtype: 'text',
        text: { content: '你好 ' + i + ' 🚀' },
        msgId: 'm-' + i,
        conversationId: cid,
        conversationType: '1',
        senderId: 'u-' + i,
        senderStaffId: 'STAFF_' + i + '_SECRET',
        sessionWebhook: webhook,
        sessionWebhookExpiredTime: expires,
      }),
    })
    await until(() => ws.sent.length === prevAcks + 1)
    if (!bad && expires > clock.value) {
      for (const [k, v] of oracleHooks) if (v.expires <= clock.value) oracleHooks.delete(k)
      oracleHooks.delete(cid)
      oracleHooks.set(cid, { url, expires })
      while (oracleHooks.size > maxWebhooks) oracleHooks.delete(oracleHooks.keys().next().value)
    }
    const probeCid = 'conv-' + randInt(0, 6)
    const prevReqs = requests.length
    const res = await driver.sendText({ conversation: { type: 'direct', id: probeCid }, text: 'reply ' + i })
    const expectedHook = oracleHooks.get(probeCid)
    if (expectedHook && expectedHook.expires > clock.value) {
      assert.equal(res.status, 'accepted')
      assert.equal(requests.length, prevReqs + 1)
      assert.equal(requests.at(-1).url, expectedHook.url)
    } else {
      assert.equal(res.errorCode, 'SOCIAL_WEBHOOK_EXPIRED')
      assert.equal(requests.length, prevReqs)
    }
  }

  // Exact UTF-8 byte boundary (3-byte BMP char '中' and 4-byte surrogate pair '🚀').
  const prefix = JSON.stringify({ type: 'SYSTEM', headers: { topic: 'noop' }, data: '' })
  const padUnit = '中'
  const remain = maxFrameBytes - Buffer.byteLength(prefix)
  const fitCount = Math.floor(remain / 3)
  const fitFrame = JSON.stringify({ type: 'SYSTEM', headers: { topic: 'noop' }, data: padUnit.repeat(fitCount) })
  assert.ok(Buffer.byteLength(fitFrame) <= maxFrameBytes)
  ws.frame(fitFrame)
  await tick()
  assert.equal(ws.terminated, false, 'frame at exact UTF-8 cap must stay open')

  const overFrame = JSON.stringify({ type: 'SYSTEM', headers: { topic: 'noop' }, data: padUnit.repeat(fitCount + 1) })
  assert.ok(Buffer.byteLength(overFrame) > maxFrameBytes)
  assert.ok(overFrame.length < maxFrameBytes, 'tests middle band where length < maxBytes < byteLength')
  ws.frame(overFrame)
  assert.equal(ws.terminated, true, 'frame exceeding UTF-8 byte cap must disconnect')

  const leakedPublic = JSON.stringify([statuses, driver.inspect()])
  for (const needle of [secret, 'TICKET_SECRET', 'SESSION_', 'STAFF_']) {
    assert.equal(leakedPublic.includes(needle), false, `public state leaked ${needle}`)
  }
  const leakedMessage = JSON.stringify(received)
  for (const needle of [secret, 'TICKET_SECRET', 'SESSION_']) {
    assert.equal(leakedMessage.includes(needle), false, `normalized message leaked ${needle}`)
  }
  await driver.stop()
})

// ---------- Property 5: OneBot normalizeEvent & driver state machine ----------
await prop('P5 onebot normalizeEvent and driver enforce identity, reply authorship, UTF-8 cap and no-retry', async () => {
  const config = { id: 'ob-1', platform: 'discord', provider: 'onebots-discord', endpoint: 'ws://127.0.0.1:19999/' }
  const self = { connectionId: 'ob-1', platform: 'discord', provider: 'onebots-discord', protocolUserId: 'self-1', verifiedAt: '2026-01-01T00:00:00.000Z' }
  const known = new Set([JSON.stringify(['group', '', 'g1', 'own-1'])])
  for (let i = 0; i < 250; i++) {
    const kind = pick(['private', 'group', 'channel', 'notice'])
    const groupId = pick(['g1', 'g2', 99])
    const replyId = pick(['own-1', 'other-1', 42])
    const segs = chance(0.1) ? 'raw <@self-1> markup' : [
      { type: 'text', data: { text: pick(['hello ', ' ', '', '🎉']) } },
      ...(chance(0.5) ? [{ type: 'mention', data: { user_id: pick(['self-1', 'other']) } }] : []),
      ...(chance(0.5) ? [{ type: 'reply', data: { message_id: replyId } }] : []),
      null,
      { type: 'bad' },
    ]
    const ev = {
      type: chance(0.9) ? 'message' : 'meta',
      detail_type: kind,
      self: { platform: chance(0.92) ? 'discord' : 'slack', user_id: chance(0.92) ? 'self-1' : 'wrong' },
      user_id: pick(['u1', 123, '']),
      group_id: groupId,
      guild_id: 'guild-1',
      channel_id: 'ch-1',
      message_id: 'm-' + i,
      time: pick([1000 + i, Infinity, undefined]),
      message: segs,
    }
    if (ev.type !== 'message') {
      assert.equal(normalizeEvent(ev, config, self, known), null)
      continue
    }
    if (ev.self.user_id !== 'self-1' || ev.self.platform !== 'discord') {
      assert.throws(() => normalizeEvent(ev, config, self, known), { code: 'SOCIAL_EVENT_IDENTITY_MISMATCH' })
      continue
    }
    if (kind === 'notice') {
      assert.equal(normalizeEvent(ev, config, self, known), null)
      continue
    }
    const expectedText = Array.isArray(segs) ? segs.filter(s => s && s.type === 'text').map(s => s.data.text).join('') : ''
    if ((kind === 'private' && ev.user_id === '') || (expectedText.trim() && ev.user_id === '')) {
      assert.throws(() => normalizeEvent(ev, config, self, known), { code: 'SOCIAL_PROTOCOL_ID_INVALID' })
      continue
    }
    const res = normalizeEvent(ev, config, self, known)
    if (!expectedText.trim()) {
      assert.equal(res, null)
    } else {
      assert.equal(res.text, expectedText)
      const expectReply = kind === 'group' && String(groupId) === 'g1' && Array.isArray(segs) && segs.some(s => s && s.type === 'reply' && String(s.data.message_id) === 'own-1')
      assert.equal(res.replyToSelf, expectReply)
      assert.equal(res.mentionsSelf, Array.isArray(segs) && segs.some(s => s && s.type === 'mention' && String(s.data.user_id) === 'self-1'))
    }
  }

  // Driver test: get_self_info fallback to get_status, replyToMessageId '' is NOT a reply, send unknown never retries, UTF-8 cap.
  const sent = []
  let mode = 'ok'
  class ObSock extends EventTarget {
    readyState = 1
    send(raw) {
      const req = JSON.parse(raw)
      sent.push(req)
      if (req.action === 'get_self_info') {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ echo: req.echo, status: 'ok', retcode: 0, data: { user_id: 777 } }) })))
        return
      }
      if (req.action === 'get_status') {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ echo: req.echo, status: 'ok', retcode: 0, data: { bots: [{ self: { platform: 'discord', user_id: '777' } }] } }) })))
        return
      }
      if (mode === 'throw') throw new Error('WRITE_MAYBE_SENT')
      if (mode === 'timeout') return
      if (mode === 'reject') {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ echo: req.echo, status: 'failed', retcode: 1000 }) })))
        return
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ echo: req.echo, status: 'ok', retcode: 0, data: { message_id: 900 + sent.length } }) })))
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  }
  const sock = new ObSock()
  const statuses = []
  let usedUrl = ''
  const driver = createOneBotDriver(config, {
    token: 'OB_SECRET_TOKEN',
    actionTimeoutMs: 15,
    maxFrameBytes: 256,
    socketFactory: url => { usedUrl = url; return sock },
  })
  let readyResolve
  const ready = new Promise(r => { readyResolve = r })
  await driver.start({ onMessage: async () => {}, onStatus: (s, r) => { statuses.push([s, r]); if (s === 'connected') readyResolve() } })
  sock.dispatchEvent(new Event('open'))
  await ready
  assert.equal(new URL(usedUrl).searchParams.get('access_token'), 'OB_SECRET_TOKEN')
  assert.equal(JSON.stringify(statuses).includes('OB_SECRET_TOKEN'), false)

  const r1 = await driver.sendText({ conversation: { type: 'channel', id: 'c1', guildId: 'g1' }, text: 'hi', replyToMessageId: '' })
  assert.equal(r1.status, 'accepted')
  assert.deepEqual(sent.at(-1).params.message, [{ type: 'text', data: { text: 'hi' } }])

  for (const [m, expStatus, expCode] of [['throw', 'unknown', 'SOCIAL_SEND_UNKNOWN'], ['timeout', 'unknown', 'SOCIAL_SEND_UNKNOWN'], ['reject', 'failed', 'SOCIAL_SEND_FAILED']]) {
    mode = m
    const before = sent.filter(x => x.action === 'send_message').length
    const res = await driver.sendText({ conversation: { type: 'direct', id: 'u1' }, text: 'x' })
    assert.deepEqual(res, { status: expStatus, errorCode: expCode })
    assert.equal(sent.filter(x => x.action === 'send_message').length, before + 1, `${m} must not retry`)
  }
  // Frame exceeding UTF-8 byte cap while JS length < maxFrameBytes closes socket.
  sock.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ text: '中'.repeat(100) }) }))
  assert.equal(sock.readyState, 3)
  await driver.stop()
})

// ---------- Property 6: Aliyun Qwen TTS fragmented UTF-8 SSE & mixed line endings vs oracle ----------
await prop('P6 aliyun SSE parser matches oracle across 120 random fragmented UTF-8 streams', async () => {
  const binding = {
    providerId: 'aliyun-qwen-tts',
    region: 'cn-beijing',
    workspaceId: 'ws_prop_1',
    credentialRef: 'DASHSCOPE_API_KEY',
    modelId: 'qwen-audio-3.1-tts-flash',
    voiceId: 'longanhuan_v3.1',
  }
  const secret = 'sk-prop-do-not-leak'
  const sepChoices = ['\n\n', '\r\n\r\n', '\r\n\n', '\n\r\n']
  for (let i = 0; i < 120; i++) {
    const frameCount = randInt(1, 5)
    const expectedPcm = []
    const wireParts = []
    if (chance(0.4)) wireParts.push(Buffer.from(': keepalive' + pick(sepChoices)))
    let expectedUsage = {}
    let expectedReqId = null
    for (let f = 0; f < frameCount; f++) {
      const pcm = Buffer.alloc(randInt(1, 8) * 2)
      for (let b = 0; b < pcm.length; b++) pcm[b] = randInt(0, 255)
      expectedPcm.push(pcm)
      const isLast = f === frameCount - 1
      const reqId = chance(0.7) ? `req_${i}_${f}` : 'bad req id!'
      if (/^[\w-]{1,128}$/.test(reqId)) expectedReqId = reqId
      const usage = {
        input_tokens: f + 1,
        output_tokens: chance(0.5) ? f + 2 : -1,
        characters: chance(0.5) ? 5.5 : 10 + f,
      }
      if (Number.isSafeInteger(usage.input_tokens) && usage.input_tokens >= 0) expectedUsage.input_tokens = usage.input_tokens
      if (Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0) expectedUsage.output_tokens = usage.output_tokens
      if (Number.isSafeInteger(usage.characters) && usage.characters >= 0) expectedUsage.characters = usage.characters
      const payload = {
        request_id: reqId,
        usage,
        output: {
          type: isLast ? 'sentence-end' : 'sentence-synthesis',
          original_text: '大肥鱼测试🌊🎵',
          finish_reason: isLast ? 'stop' : 'null',
          audio: { data: pcm.toString('base64') },
        },
      }
      const sep = pick(sepChoices)
      const lineBreak = pick(['\n', '\r\n'])
      if (chance(0.3)) {
        wireParts.push(Buffer.from(`event: result${lineBreak}data:   ${JSON.stringify(payload)}${sep}`))
      } else {
        wireParts.push(Buffer.from(`data:${JSON.stringify(payload)}${sep}`))
      }
      if (!isLast && chance(0.25)) wireParts.push(Buffer.from(`data: [DONE]${pick(sepChoices)}`))
    }
    const fullWire = Buffer.concat(wireParts)
    const splitSize = pick([1, 2, 3, 5, 7, 13, 29])
    const provider = createAliyunQwenTts({
      env: { DASHSCOPE_API_KEY: secret },
      fetcher: async () => new Response(new ReadableStream({
        start(controller) {
          for (let off = 0; off < fullWire.length; off += splitSize) {
            controller.enqueue(fullWire.subarray(off, Math.min(fullWire.length, off + splitSize)))
          }
          controller.close()
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }),
    })
    const events = []
    for await (const ev of provider.synthesize({ binding, text: '你好', expressionTag: chance(0.5) ? 'curious' : null })) {
      events.push(ev)
    }
    const gotPcm = Buffer.concat(events.filter(e => e.type === 'audio').map(e => e.data))
    const wantPcm = Buffer.concat(expectedPcm)
    assert.deepEqual(gotPcm, wantPcm)
    const done = events.at(-1)
    assert.equal(done.type, 'complete')
    assert.equal(done.receipt.bytes, wantPcm.length)
    assert.equal(done.receipt.durationMs, Math.round(wantPcm.length / 48))
    assert.equal(done.receipt.requestId, expectedReqId)
    assert.deepEqual(done.receipt.usage, expectedUsage)
  }

  // Invalid UTF-8 byte sequence, odd PCM bytes, and non-multiple-of-4 base64 must reject cleanly.
  const badCases = [
    [Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xff, 0xfe, 0x0a, 0x0a]), 'TTS_INVALID_RESPONSE'],
    [Buffer.from(`data: ${JSON.stringify({ output: { finish_reason: 'stop', audio: { data: Buffer.from([1, 2, 3]).toString('base64') } } })}\n\n`), 'TTS_INVALID_AUDIO'],
    [Buffer.from(`data: ${JSON.stringify({ output: { finish_reason: 'stop', audio: { data: 'abc' } } })}\n\n`), 'TTS_INVALID_AUDIO'],
    [Buffer.from('data: [DONE]'), 'TTS_INVALID_RESPONSE'], // trailing buffer without blank line keeps exact baseline check
  ]
  for (const [wire, code] of badCases) {
    const provider = createAliyunQwenTts({
      env: { DASHSCOPE_API_KEY: secret },
      fetcher: async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }),
    })
    await assert.rejects(async () => {
      for await (const _e of provider.synthesize({ binding, text: 'test' })) {}
    }, err => err.code === code && !err.message.includes(secret))
  }

  // Catalog matrix matches documented rules and returns fresh mutable objects.
  for (const modelId of ['qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-plus']) {
    for (const region of ['cn-beijing', 'ap-southeast-1', 'other']) {
      const a = aliyunVoices({ modelId, region })
      const b = aliyunVoices({ modelId, region })
      assert.equal(a.length, modelId === 'qwen-audio-3.1-tts-flash' && region === 'cn-beijing' ? 10 : 4)
      assert.ok(a.every(v => v.source === ALIYUN_VOICE_SOURCE && v.sample === null && v.verifiedAt === null))
      a[0].name = 'mutated'
      assert.notEqual(b[0].name, 'mutated')
    }
  }
})

// ---------- Property 7: VoiceOperationManager state machine vs independent oracle ----------
await prop('P7 voice operation manager matches oracle across 200 seeded operations and failure modes', async () => {
  const clock = { value: 1000 }
  const warnings = []
  const manager = createVoiceOperationManager({
    now: () => clock.value,
    maxActive: 4,
    operationTtlMs: 100,
    logger: { warn: (...args) => warnings.push(args) },
  })
  const oracleCompleted = new Map()
  const pruneOracle = () => {
    const cutoff = clock.value - 100
    for (const [k, v] of oracleCompleted) if (v.updatedAt < cutoff) oracleCompleted.delete(k)
    while (oracleCompleted.size > 256) oracleCompleted.delete(oracleCompleted.keys().next().value)
  }

  for (let i = 0; i < 200; i++) {
    clock.value += randInt(0, 35)
    pruneOracle()
    const opId = 'op-' + randInt(0, 20)
    const text = 'text-' + randInt(0, 2)
    const source = { sessionId: 's', seq: randInt(0, 2) }
    const failPhase = pick(['none', 'begin', 'append', 'commit', 'stale'])
    let abortedCount = 0, opens = 0, appends = 0
    const failAt = randInt(1, 2)
    const repo = {
      async beginAudio() {
        if (++opens === 1 && failPhase === 'begin') throw Object.assign(new Error('disk'), { code: 'E_BEGIN' })
        return {
          async append() { if (++appends === failAt && failPhase === 'append') throw Object.assign(new Error('disk'), { code: 'E_APPEND' }) },
          async commit() {
            if (failPhase === 'commit') throw Object.assign(new Error('disk'), { code: 'E_COMMIT' })
            return { audio: { id: opId } }
          },
          async abort() { abortedCount++ },
        }
      },
    }
    manager.setRepository(repo)
    const provider = {
      id: 'aliyun-qwen-tts',
      async *synthesize() {
        yield { type: 'audio', data: new Uint8Array([1, 2]), format: { codec: 'pcm_s16le', sampleRate: 24000, channels: 1 } }
        yield { type: 'audio', data: new Uint8Array([3, 4]), format: { codec: 'pcm_s16le', sampleRate: 24000, channels: 1 } }
        yield { type: 'complete', receipt: { ok: true } }
      },
    }
    const existing = oracleCompleted.get(opId)
    if (existing) {
      const same = existing.text === text && JSON.stringify(existing.source) === JSON.stringify(source)
      assert.throws(
        () => manager.run({ operationId: opId, owner: {}, source, text, voiceId: 'v', provider, binding: {} }),
        { code: same ? 'VOICE_OPERATION_ALREADY_COMPLETED' : 'VOICE_OPERATION_CONFLICT' },
      )
      continue
    }
    const handle = manager.run({
      operationId: opId,
      owner: {},
      source,
      text,
      voiceId: 'v',
      provider,
      binding: {},
      isCurrent: () => failPhase !== 'stale',
    })
    assert.equal(manager.activeCount, 1)
    if (failPhase === 'stale') {
      await assert.rejects(async () => { for await (const _e of handle.events) {} }, { code: 'TTS_CANCELLED' })
      assert.equal(abortedCount, 1)
    } else {
      const events = []
      for await (const e of handle.events) events.push(e)
      assert.deepEqual(events.map(e => e.type), ['audio', 'audio', 'complete'])
      assert.equal(events[2].receipt.archived, failPhase === 'none')
      assert.equal(Boolean(events[2].receipt.audio), failPhase === 'none')
      if (failPhase === 'append') assert.equal(abortedCount, 1)
      assert.equal(opens, 1, 'never archive a suffix after losing the beginning')
      if (failPhase === 'commit') assert.equal(abortedCount, 1)
      oracleCompleted.set(opId, { text, source, updatedAt: clock.value })
    }
    assert.equal(manager.activeCount, 0)
  }

  // Attaching the archive after construction must still enforce the provider allowlist.
  for (const id of ['other', '', '__proto__']) {
    const operation = manager.run({
      operationId: 'unsupported-' + id, owner: {}, source: {}, text: 'x', voiceId: 'v',
      provider: { id, async *synthesize() { assert.fail('unapproved provider started') } }, binding: {},
    })
    await assert.rejects(operation.events.next(), { code: 'VOICE_PROVIDER_UNSUPPORTED' })
  }
  for (const when of ['before-run', 'before-first-read', 'handle']) {
    const controller = new AbortController()
    if (when === 'before-run') controller.abort()
    const handle = manager.run({
      operationId: 'abort-' + when, owner: {}, source: {}, text: 'x', voiceId: 'v', binding: {},
      signal: controller.signal, provider: {
        id: 'aliyun-qwen-tts', async *synthesize() { assert.fail('cancelled request reached provider') },
      },
    })
    if (when === 'handle') handle.cancel()
    else if (when === 'before-first-read') controller.abort()
    await assert.rejects(handle.events.next(), { code: 'TTS_CANCELLED' })
    assert.equal(manager.activeCount, 0)
  }
  for (const stopAfter of [1, 2, 5]) {
    let aborted = 0
    manager.setRepository({
      async beginAudio() {
        return { async append() {}, async abort() { aborted++ }, async commit() { assert.fail('partial archive') } }
      },
    })
    const handle = manager.run({
      operationId: 'early-' + stopAfter, owner: {}, source: {}, text: 'x', voiceId: 'v', binding: {},
      provider: {
        id: 'aliyun-qwen-tts',
        async *synthesize() {
          for (let i = 0; i < 6; i++) yield { type: 'audio', data: new Uint8Array([i, 0]), format: { codec: 'pcm_s16le' } }
        },
      },
    })
    let seen = 0
    for await (const event of handle.events) {
      assert.equal(event.type, 'audio')
      if (++seen === stopAfter) break
    }
    assert.equal(aborted, 1)
    assert.equal(manager.activeCount, 0)
  }
  // `this` binding preservation on close(): overriding abortAll on the returned object is honored.
  let overrideCalled = 0
  const customManager = createVoiceOperationManager()
  const origAbortAll = customManager.abortAll
  customManager.abortAll = function (reason) { overrideCalled++; return origAbortAll.call(this, reason) }
  customManager.close()
  assert.equal(overrideCalled, 1)
  assert.throws(() => customManager.run({
    operationId: 'after-close', owner: {}, source: {}, text: 'x', voiceId: 'v',
    provider: { id: 'aliyun-qwen-tts', async *synthesize() {} }, binding: {},
  }), { code: 'VOICE_OPERATION_CLOSED' })
  assert.ok(warnings.length > 0)
})

// ---------- Property 8: createVoiceProviders resolution and gating ----------
await prop('P8 createVoiceProviders defaults to windows, isolates credential failures and gates emotion prompt', async () => {
  let cfg = null
  const registry = createVoiceProviders({
    getConfig: () => cfg,
    credentials: { get: () => { throw new Error('SECRET_KEYCHAIN_ERR') } },
    windowsTts: {
      inspect: () => ({ supported: true, providerId: 'windows-system-speech', reason: null }),
      listVoices: async () => [{ id: 'win-v1' }],
      synthesize: async ({ text, voiceId, rate }) => ({
        wav: Buffer.from(`RIFF:${text}:${voiceId}:${rate}`),
        info: { codec: 'pcm_s16le', channels: 1, sampleRate: 22050, frames: 1, durationMs: 12, bytes: 10 },
      }),
      close() {},
    },
  })
  assert.equal(registry.getProvider, registry.getVoiceProvider)
  assert.equal(registry.getBinding().providerId, 'windows-system-speech')
  assert.equal(registry.getProvider().credentialConfigured, true)
  cfg = { voice: { tts: { providerId: 'aliyun-qwen-tts', modelId: 'qwen-audio-3.1-tts-flash', credentialRef: 'DASHSCOPE_API_KEY' } } }
  const p = registry.getProvider()
  assert.equal(p.credentialConfigured, false)
  assert.equal(registry.getEmotionPrompt(), null)
  cfg = { voice: { tts: { providerId: 'nonexistent' } } }
  assert.equal(registry.getProvider(), null)
  assert.equal(registry.inspect().reason, 'VOICE_PROVIDER_UNAVAILABLE')
  assert.deepEqual(await registry.listVoices(), [])
  registry.close()
})

// ---------- Property 9: Static hygiene checks on the 7 migrated files ----------
await prop('P9 migrated 7 files have no static/dynamic ws import, any, @ts-, double cast, or useEffect', async () => {
  const files = [
    'app/shared/channels/social/dingtalk.ts',
    'app/shared/channels/social/onebot.ts',
    'app/shared/channels/social/index.ts',
    'app/shared/voice/operations.ts',
    'app/shared/voice/providers/aliyun-qwen-tts.ts',
    'app/shared/voice/providers/aliyun-voices.ts',
    'app/shared/voice/providers/index.ts',
  ]
  for (const rel of files) {
    const src = await readFile(join(ROOT, rel), 'utf8')
    assert.equal(/\bimport\s+[^'"]*['"]ws['"]/.test(src), false, `${rel}: static ws import`)
    assert.equal(/\bimport\s*\(\s*['"]ws['"]/.test(src), false, `${rel}: dynamic import('ws')`)
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(src), false, `${rel}: explicit any`)
    assert.equal(/@ts-/.test(src), false, `${rel}: @ts- directive`)
    assert.equal(/\bas\s+unknown\s+as\b/.test(src), false, `${rel}: double cast`)
    assert.equal(/\buseEffect\b/.test(src), false, `${rel}: useEffect`)
  }
})

console.log(`b10-channels-properties: ${passed}/9 passed (SEED=${SEED})`)
