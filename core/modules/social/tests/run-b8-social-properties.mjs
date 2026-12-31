import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { createChannelReply } from '../channel-reply.ts'
import { createConfigStore, EMPTY_CONFIG, mergeConfigSecrets, publicConfig, validateConfig } from '../config.ts'
import { conversation, digest, isNonNegativeSafeInt, isPositiveSafeInt, jsonBytes, keys, plain, publicError, serial, sessionKey, text } from '../core.ts'
import { createDingTalkRouteStore, mergeDingTalkRoutes, retainDingTalkRoute, validateDingTalkRoute, validateDingTalkWebhook } from '../dingtalk-routes.ts'
import { createIdentityStore } from '../identity-store.ts'
import { createInboxStore, createSessionKey, DEFAULT_INBOX_LIMITS } from '../inbox-store.ts'
import { createMainDeliveryPump } from '../main-delivery-pump.ts'
import { createPeerBindings } from '../peer-bindings.ts'
import { socialPrompt } from '../persona.ts'
import { acceptMessage, createScopeAuthority, isConversationalUserMessage, SOCIAL_TOOL_NAMES } from '../policy.ts'
import { providerFor, PROVIDERS } from '../providers.ts'
import { createReplyOutbox, replyEvidence } from '../reply-outbox.ts'
import { createSocialService } from '../service.ts'

// Fixed-seed deterministic PRNG (Mulberry32). Re-run any counterexample with SEED=<n>.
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
const clone = v => structuredClone(v)

function makeMemoryJsonStorage() {
  const files = new Map()
  const hooks = { failNextWrite: false, beforeWrite: null, writes: 0 }
  return {
    files,
    hooks,
    storage: {
      async readJson(file, missing) {
        if (!files.has(file)) return clone(missing)
        return JSON.parse(files.get(file))
      },
      async writeJson(file, data) {
        if (hooks.beforeWrite) await hooks.beforeWrite(file, data)
        if (hooks.failNextWrite) {
          hooks.failNextWrite = false
          throw new Error('INJECTED_PRIVATE_DISK_PATH_ERROR')
        }
        hooks.writes++
        files.set(file, JSON.stringify(data))
      },
    },
  }
}

function makeMemoryInboxStorage() {
  const snapshots = new Map()
  const opened = new Set()
  const hooks = { failNextWrite: false, writes: 0 }
  return {
    snapshots,
    opened,
    hooks,
    storage: {
      async openInbox(directory) {
        if (opened.has(directory)) throw Object.assign(new Error('INBOX_ALREADY_OPEN'), { code: 'INBOX_ALREADY_OPEN' })
        opened.add(directory)
        return {
          async read(maxBytes) {
            if (!snapshots.has(directory)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            const raw = snapshots.get(directory)
            if (Buffer.byteLength(raw) > maxBytes) throw Object.assign(new Error('INBOX_CORRUPT'), { code: 'INBOX_CORRUPT' })
            return raw
          },
          async write(encoded) {
            if (hooks.failNextWrite) {
              hooks.failNextWrite = false
              throw new Error('PRIVATE_INBOX_WRITE_ERROR')
            }
            hooks.writes++
            snapshots.set(directory, encoded)
          },
          close() { opened.delete(directory) },
        }
      },
    },
  }
}

let passed = 0
async function prop(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    console.error(`FAIL (${name}, SEED=${SEED}):`, error)
    throw error
  }
}

// Rule R1 (2f66d58: remove QQ support; config secrecy, retired provider retention, corrupt recovery)
await prop('R1 providers & config reject QQ/retired/forged/insecure inputs and preserve retired rows', async () => {
  assert.deepEqual(Object.keys(PROVIDERS).sort(), ['dingtalk-stream', 'onebots-discord'])
  for (const badProvider of ['qq', 'onebots-qq', 'qq-official', 'retired-provider', '__proto__', 'constructor', 'toString', '', null, 42]) {
    assert.throws(() => providerFor({ provider: badProvider, platform: 'qq' }), { code: 'SOCIAL_UNSUPPORTED_PROVIDER' })
  }
  assert.throws(() => providerFor({ provider: 'dingtalk-stream', platform: 'discord' }), { code: 'SOCIAL_PLATFORM_MISMATCH' })
  assert.throws(() => providerFor({ provider: 'onebots-discord', platform: 'dingtalk' }), { code: 'SOCIAL_PLATFORM_MISMATCH' })

  const validDing = i => ({ id: `ding-${i}`, platform: 'dingtalk', provider: 'dingtalk-stream', clientId: `app_${i}`, robotCode: `bot_${i}`, clientSecret: `sec-${i}` })
  const validBot = i => ({ id: `bot-${i}`, platform: 'discord', provider: 'onebots-discord', endpoint: 'ws://127.0.0.1:3001/' })

  for (let t = 0; t < 150; t++) {
    const d = validDing(t)
    const b = validBot(t)
    const merged = mergeConfigSecrets({ version: 1, connections: [{ id: d.id, platform: d.platform, provider: d.provider, clientId: d.clientId, robotCode: d.robotCode, clientSecret: '', clientSecretSet: true }, b] }, { version: 1, connections: [d] })
    const validated = validateConfig(merged)
    assert.equal(validated.connections[0].clientSecret, d.clientSecret)
    const pub = publicConfig(validated)
    assert.equal(JSON.stringify(pub).includes(d.clientSecret), false)
    assert.equal(pub.connections[0].clientSecretSet, true)
    assert.equal(pub.connections[0].clientSecretEnv, undefined)

    // Whitespace-only secret must NOT fall back to previous secret.
    assert.throws(() => validateConfig(mergeConfigSecrets({ version: 1, connections: [{ ...d, clientSecret: '   ' }] }, { version: 1, connections: [d] })), { code: 'SOCIAL_DINGTALK_SECRET_INVALID' })
    // Changing id/clientId/robotCode with omitted secret must fail closed.
    const mutateField = pick(['id', 'clientId', 'robotCode'])
    assert.throws(() => mergeConfigSecrets({ version: 1, connections: [{ id: d.id, platform: d.platform, provider: d.provider, clientId: d.clientId, robotCode: d.robotCode, [mutateField]: `other-${t}` }] }, { version: 1, connections: [d] }), { code: 'SOCIAL_DINGTALK_SECRET_MISSING' })
  }

  // Legacy clientSecretEnv remains readable but never echoed by publicConfig.
  const legacyEnv = { version: 1, connections: [{ id: 'old', platform: 'dingtalk', provider: 'dingtalk-stream', clientId: 'app', robotCode: 'bot', clientSecretEnv: 'OLD_SECRET' }] }
  const validatedLegacy = validateConfig(legacyEnv)
  assert.deepEqual(publicConfig(validatedLegacy).connections[0], { id: 'old', platform: 'dingtalk', provider: 'dingtalk-stream', clientId: 'app', robotCode: 'bot', clientSecretSet: false })
  assert.throws(() => validateConfig({ version: 1, connections: [{ ...legacyEnv.connections[0], clientSecret: 'val' }] }), { code: 'SOCIAL_DINGTALK_SECRET_INVALID' })

  // Insecure / credential-in-URL OneBot endpoints rejected.
  for (const endpoint of ['http://127.0.0.1/', 'ws://example.com/', 'ws://user:pass@localhost/', 'wss://example.com/?access_token=s', 'wss://example.com/#h', 'not-a-url']) {
    assert.throws(() => validateConfig({ version: 1, connections: [{ id: 'bad', platform: 'discord', provider: 'onebots-discord', endpoint, tokenEnv: 'TOK' }] }))
  }
  assert.throws(() => validateConfig({ version: 1, connections: [{ id: 'bad', platform: 'discord', provider: 'onebots-discord', endpoint: 'wss://example.com/' }] }), { code: 'SOCIAL_TOKEN_REQUIRED' })
  assert.throws(() => validateConfig(JSON.parse('{"version":1,"connections":[],"__proto__":{"polluted":true}}')), { code: 'SOCIAL_INVALID_INPUT' })

  // Retired QQ rows stay untouched on disk and never activate.
  const mem = makeMemoryJsonStorage()
  const qqRow = { id: 'qq-old', platform: 'qq', provider: 'onebots-qq', endpoint: 'ws://127.0.0.1:3009/' }
  mem.files.set('/cfg.json', JSON.stringify({ version: 1, connections: [validBot(1), qqRow] }))
  const store = createConfigStore('/cfg.json', { storage: mem.storage })
  assert.deepEqual(await store.read(), { version: 1, connections: [validBot(1)] })
  await store.write({ version: 1, connections: [validDing(2)] })
  assert.deepEqual(JSON.parse(mem.files.get('/cfg.json')).connections, [validDing(2), qqRow])
  assert.deepEqual(await store.read(), { version: 1, connections: [validDing(2)] })

  // Corrupt config file refuses overwrite.
  mem.files.set('/broken.json', '{broken')
  await assert.rejects(createConfigStore('/broken.json', { storage: mem.storage }).write(EMPTY_CONFIG), { code: 'SOCIAL_CONFIG_RECOVERY_REQUIRED' })
  assert.equal(mem.files.get('/broken.json'), '{broken')
})

// Rule R2 (255ca0b / f0f89ff: core validators, collision-free sessionKey, scope capabilities, persona privacy)
await prop('R2 core validators, sessionKey injectivity, scope capabilities, and persona booleans', async () => {
  assert.equal(text('x'.repeat(256), 256), true)
  assert.equal(text('x'.repeat(257), 256), false)
  assert.equal(text('   \t\n  ', 256), false)
  assert.equal(text('x'.repeat(5000), 100), false)
  assert.equal(plain(Object.create(null)), true)
  assert.equal(plain([]), false)
  assert.equal(plain(null), false)
  assert.equal(isNonNegativeSafeInt(0), true)
  assert.equal(isNonNegativeSafeInt(-1), false)
  assert.equal(isNonNegativeSafeInt(Number.MAX_SAFE_INTEGER + 1), false)
  assert.equal(isPositiveSafeInt(0), false)
  assert.equal(isPositiveSafeInt(1), true)
  assert.equal(publicError({ code: 'SOCIAL_CUSTOM_OK' }), 'SOCIAL_CUSTOM_OK')
  assert.equal(publicError({ code: 'INBOX_CORRUPT' }), 'INBOX_CORRUPT')
  assert.equal(publicError({ code: 'SECRET_PATH_LEAK' }), 'SOCIAL_OPERATION_FAILED')
  assert.equal(publicError(new Error('SOCIAL_LOOKALIKE')), 'SOCIAL_OPERATION_FAILED')
  assert.throws(() => keys(JSON.parse('{"a":1,"__proto__":2}'), ['a']), { code: 'SOCIAL_INVALID_INPUT' })
  assert.throws(() => conversation({ type: 'direct', id: '1', guildId: 'bad' }), { code: 'SOCIAL_INVALID_INPUT' })
  assert.throws(() => conversation({ type: 'channel', id: '1' }), { code: 'SOCIAL_INVALID_TARGET' })

  // Collision resistance across delimiters and guild boundaries.
  const seenKeys = new Map()
  const parts = ['a', 'b', 'a,b', 'a|b', 'a"b', 'a\0b', '']
  for (let i = 0; i < 300; i++) {
    const platform = pick(['dingtalk', 'discord', 'a,b'])
    const conn = pick(['c1', 'c,1', 'c"1', 'c\0d'])
    const type = pick(['direct', 'group', 'channel'])
    const id = pick(parts.filter(Boolean))
    const guildId = type === 'channel' ? pick(parts.filter(Boolean)) : undefined
    const target = type === 'channel' ? { type, id, guildId } : { type, id }
    const sk = sessionKey(platform, conn, target)
    const tuple = JSON.stringify([platform, conn, type, guildId ?? '', id])
    if (seenKeys.has(sk)) assert.equal(seenKeys.get(sk), tuple)
    else seenKeys.set(sk, tuple)
  }

  // Scope authority rejects forged JSON copies and revoked scopes.
  const authority = createScopeAuthority()
  const issued = authority.issue({ sessionId: 's1', platform: 'dingtalk', connectionId: 'd1', conversation: { type: 'direct', id: 'u1' }, identityRevision: 'r1' })
  assert.equal(authority.check(issued), issued)
  assert.throws(() => authority.check(JSON.parse(JSON.stringify(issued))), { code: 'SOCIAL_TARGET_UNBOUND' })
  assert.throws(() => authority.check({ ...issued }), { code: 'SOCIAL_TARGET_UNBOUND' })
  authority.revoke(issued)
  assert.throws(() => authority.check(issued), { code: 'SOCIAL_TARGET_UNBOUND' })
  assert.deepEqual([...SOCIAL_TOOL_NAMES], ['social_list_identities', 'social_list_inbox', 'social_read_messages', 'social_send_message'])

  // acceptMessage source/identity/echo/bot checks.
  const cfg = { id: 'c1', platform: 'discord', provider: 'onebots-discord' }
  const id = { protocolUserId: 'bot-self' }
  const baseMsg = { connectionId: 'c1', platform: 'discord', provider: 'onebots-discord', self: { protocolUserId: 'bot-self' }, messageId: 'm1', sender: { id: 'user-1' }, text: 'hi', conversation: { type: 'direct', id: 'd1' } }
  assert.equal(acceptMessage(cfg, id, baseMsg), true)
  assert.throws(() => acceptMessage(cfg, id, { ...baseMsg, connectionId: 'wrong' }), { code: 'SOCIAL_MESSAGE_SOURCE_MISMATCH' })
  assert.throws(() => acceptMessage(cfg, id, { ...baseMsg, self: { protocolUserId: 'wrong' } }), { code: 'SOCIAL_EVENT_IDENTITY_MISMATCH' })
  assert.equal(acceptMessage(cfg, id, { ...baseMsg, sender: { id: 'bot-self' } }), false)
  assert.equal(acceptMessage(cfg, id, { ...baseMsg, sender: { id: 'user-1', isBot: true } }), false)
  assert.equal(acceptMessage(cfg, id, { ...baseMsg, text: '   ' }), false)
  assert.equal(acceptMessage(cfg, id, { ...baseMsg, text: 'x'.repeat(11) }, 10), false)

  // isConversationalUserMessage only exempts runtime-context and time-context.
  assert.equal(isConversationalUserMessage({ role: 'user', source: { kind: 'runtime-context' } }), false)
  assert.equal(isConversationalUserMessage({ role: 'user', source: { kind: 'time-context' } }), false)
  assert.equal(isConversationalUserMessage({ role: 'user', source: { kind: 'user-rpc' } }), true)
  assert.equal(isConversationalUserMessage({ role: 'user', source: null }), true)
  assert.equal(isConversationalUserMessage({ role: 'user' }), true)
  assert.equal(isConversationalUserMessage({ role: 'assistant' }), false)

  // Persona prompt never leaks injected credentials/ids.
  assert.equal(socialPrompt.render(null), '')
  assert.equal(socialPrompt.render({ dingtalk: { connected: false, ownerBound: true, secret: 'LEAK' } }), '')
  const unbound = socialPrompt.render({ dingtalk: { connected: true, ownerBound: false, secret: 'LEAK' } })
  assert.ok(unbound.includes('绑定码') && !unbound.includes('LEAK'))
  const bound = socialPrompt.render({ dingtalk: { connected: true, ownerBound: true, secret: 'LEAK', ownerId: 'PRIVATE_ID' } })
  assert.ok(bound.includes('social_send_owner_message') && !bound.includes('LEAK') && !bound.includes('PRIVATE_ID'))

  // Serial queue enforces backpressure.
  const q = serial(1)
  let release
  const p1 = q(() => new Promise(r => { release = r }))
  await assert.rejects(q(async () => 'overflow'), { code: 'SOCIAL_QUEUE_FULL' })
  const pShutdown = q(async () => 'drained', true)
  release('first')
  assert.equal(await p1, 'first')
  assert.equal(await pShutdown, 'drained')
})

// Rule R3 (Identity store: revision rotation, pending stickiness, native id drift, corrupt fail-closed)
await prop('R3 identity store randomized state machine matches independent oracle', async () => {
  const mem = makeMemoryJsonStorage()
  const store = createIdentityStore('/ids.json', { storage: mem.storage })
  const oracle = new Map() // connId -> { identity, identityRevision, pending }
  const conns = ['c1', 'c2', 'c3']
  const protocols = ['p1', 'p2', 'p3']
  const natives = [undefined, 'n1', 'n2']

  for (let step = 0; step < 250; step++) {
    const connId = pick(conns)
    if (chance(0.75)) {
      const next = {
        connectionId: connId,
        platform: 'dingtalk',
        provider: 'dingtalk-stream',
        protocolUserId: pick(protocols),
        ...(pick(natives) ? { platformUserId: pick(natives) } : {}),
        ...(chance(0.4) ? { displayName: pick(['Alice', '   ', 'Bob']) } : {}),
      }
      const res = await store.verify(next)
      const prev = oracle.get(connId)
      if (!prev) {
        assert.equal(res.status, 'connected')
        oracle.set(connId, { identity: { ...next }, identityRevision: res.identityRevision, pending: undefined })
      } else {
        const sameProvider = prev.identity.provider === next.provider && prev.identity.platform === next.platform && prev.identity.protocolUserId === next.protocolUserId
        const sameNative = prev.identity.platform === next.platform && !!prev.identity.platformUserId && prev.identity.platformUserId === next.platformUserId
        const nativeChanged = !!prev.identity.platformUserId && !!next.platformUserId && prev.identity.platformUserId !== next.platformUserId
        if (nativeChanged || (!sameProvider && !sameNative) || prev.pending) {
          assert.equal(res.status, 'identity_changed')
          assert.equal(res.identityRevision, prev.identityRevision)
          prev.pending = { ...next }
        } else {
          assert.equal(res.status, 'connected')
          assert.equal(res.identityRevision, prev.identityRevision)
          prev.identity = { ...next }
        }
      }
    } else {
      const expectedProtocolUserId = pick(protocols)
      const prev = oracle.get(connId)
      if (!prev?.pending || prev.pending.protocolUserId !== expectedProtocolUserId) {
        await assert.rejects(store.confirm({ connectionId: connId, expectedProtocolUserId }), { code: 'SOCIAL_CONFIRMATION_STALE' })
      } else {
        const confirmed = await store.confirm({ connectionId: connId, expectedProtocolUserId })
        assert.notEqual(confirmed.identityRevision, prev.identityRevision)
        assert.equal(confirmed.pending, undefined)
        oracle.set(connId, { identity: prev.pending, identityRevision: confirmed.identityRevision, pending: undefined })
      }
    }
    const list = await store.list()
    assert.equal(list.length, oracle.size)
    for (const row of list) {
      const o = oracle.get(row.identity.connectionId)
      assert.equal(row.identityRevision, o.identityRevision)
      assert.equal(row.identity.protocolUserId, o.identity.protocolUserId)
      assert.equal(row.pending?.protocolUserId, o.pending?.protocolUserId)
    }
  }
  await assert.rejects(store.confirm(null), { code: 'SOCIAL_CONFIRMATION_STALE' })
  mem.files.set('/bad-ids.json', JSON.stringify({ version: 1, identities: [null] }))
  await assert.rejects(createIdentityStore('/bad-ids.json', { storage: mem.storage }).list(), { code: 'SOCIAL_IDENTITY_STORAGE_INVALID' })
})

// Rule R4 (DingTalk routes: webhook SSRF, merge rules, retention when remember is expired, per-conn & global caps)
await prop('R4 dingtalk route store matches independent oracle across random bindings/merges/caps', async () => {
  for (const badUrl of [
    'http://oapi.dingtalk.com/robot/sendBySession?session=abc',
    'https://evil.example/robot/sendBySession?session=abc',
    'https://oapi.dingtalk.com.evil.example/robot/sendBySession?session=abc',
    'https://oapi.dingtalk.com:8443/robot/sendBySession?session=abc',
    'https://u@oapi.dingtalk.com/robot/sendBySession?session=abc',
    'https://oapi.dingtalk.com/robot/sendBySession?session=a&session=b',
    'https://oapi.dingtalk.com/robot/sendBySession?session=a&x=1',
    'https://oapi.dingtalk.com/robot/sendBySession?session=',
    'https://oapi.dingtalk.com/robot/sendBySession?session=a#frag',
    'https://oapi.dingtalk.com/robot/send?session=a',
  ]) {
    assert.throws(() => validateDingTalkWebhook(badUrl), { code: 'SOCIAL_DINGTALK_ROUTES_INVALID' })
  }

  let clock = 1000
  const mem = makeMemoryJsonStorage()
  const store = createDingTalkRouteStore('/routes.json', { now: () => clock, storage: mem.storage })
  let oracle = []
  const bKey = b => JSON.stringify([b.connectionId, b.clientId, b.robotCode])
  const tKey = c => JSON.stringify([c.type, c.id])
  const configs = [
    { id: 'c1', clientId: 'a1', robotCode: 'r1' },
    { id: 'c1', clientId: 'a2', robotCode: 'r1' },
    { id: 'c2', clientId: 'a1', robotCode: 'r2' },
  ]
  const hook = n => `https://oapi.dingtalk.com/robot/sendBySession?session=s${n}`

  for (let i = 0; i < 400; i++) {
    clock += randInt(0, 50)
    const cfg = pick(configs)
    const owner = { connectionId: cfg.id, clientId: cfg.clientId, robotCode: cfg.robotCode }
    if (chance(0.75)) {
      const isDirect = chance(0.6)
      const conv = { type: isDirect ? 'direct' : 'group', id: `t${randInt(1, 5)}` }
      const expires = clock + randInt(-60, 120)
      const hasStaff = isDirect && chance(0.5)
      const hasUpdated = chance(0.5)
      const input = {
        conversation: conv,
        url: hook(i),
        expires,
        ...(hasStaff ? { staffId: `staff-${i}` } : {}),
        ...(hasUpdated ? { updatedAt: Math.max(0, clock + randInt(-40, 40)) } : {}),
      }
      if (expires <= 0) {
        await assert.rejects(store.remember(cfg, input), { code: 'SOCIAL_DINGTALK_ROUTES_INVALID' })
        continue
      }
      await store.remember(cfg, input)
      const validated = validateDingTalkRoute(input)
      oracle = oracle.filter(r => retainDingTalkRoute(r, clock))
      if (retainDingTalkRoute(validated, clock)) {
        const prev = oracle.find(r => bKey(r.binding) === bKey(owner) && tKey(r.conversation) === tKey(conv))
        oracle = oracle.filter(r => !(bKey(r.binding) === bKey(owner) && tKey(r.conversation) === tKey(conv)))
        oracle.push({ binding: owner, ...mergeDingTalkRoutes(prev, validated) })
      }
    } else {
      oracle = oracle.filter(r => retainDingTalkRoute(r, clock))
      const actual = await store.load(cfg)
      const expected = oracle.filter(r => bKey(r.binding) === bKey(owner)).map(({ binding: _, ...r }) => r)
      assert.deepEqual(actual, expected)
    }
  }
  // Ensure unretained expired input does NOT evict an existing retained route.
  const cfg0 = configs[0]
  const liveDirect = { conversation: { type: 'direct', id: 'sticky' }, url: hook(9991), expires: clock + 500, staffId: 'KEEP', updatedAt: clock }
  await store.remember(cfg0, liveDirect)
  await store.remember(cfg0, { conversation: { type: 'direct', id: 'sticky' }, url: hook(9992), expires: Math.max(1, clock - 10) })
  const loaded = (await store.load(cfg0)).find(r => r.conversation.id === 'sticky')
  assert.deepEqual(loaded, liveDirect)

  // Group routes reject staffId.
  await assert.rejects(store.remember(cfg0, { conversation: { type: 'group', id: 'g' }, url: hook(1), expires: clock + 100, staffId: 'NO' }), { code: 'SOCIAL_DINGTALK_ROUTES_INVALID' })
})

// Rule R5 (Peer bindings: single-use, secrecy, rate limits, owner/visitor isolation, durability barrier)
await prop('R5 peer bindings enforce secrecy, rate limits, owner isolation, and durability barriers', async () => {
  let clock = 1_700_000_000_000
  const mem = makeMemoryJsonStorage()
  const store = await createPeerBindings({ file: '/peers.json', now: () => clock, storage: mem.storage })
  const bind = { connectionId: 'ding', identityRevision: 'rev1' }
  const makeMsg = (patch = {}) => ({
    connectionId: 'ding',
    platform: 'dingtalk',
    sender: { id: 'u1', corpId: 'corp1', staffId: 'STF', name: 'N' },
    conversation: { type: 'direct', id: 'd1' },
    text: 'hi',
    ...patch,
  })

  // Random fuzz of non-reserved text never consumes or binds.
  for (let i = 0; i < 30; i++) {
    const r = await store.consumeCode(makeMsg({ text: `hello-${i}` }), 'rev1')
    assert.deepEqual(r, { handled: false, bound: false })
  }
  // Durability barrier: new owner is invisible until storage.writeJson resolves.
  const { code } = await store.issueCode(bind)
  assert.equal(mem.files.get('/peers.json').includes(code), false)
  let releaseWrite
  let enteredWrite
  mem.hooks.beforeWrite = async () => {
    enteredWrite()
    await new Promise(r => { releaseWrite = r })
  }
  const entered = new Promise(r => { enteredWrite = r })
  const pendingClaim = store.consumeCode(makeMsg({ text: code }), 'rev1')
  await entered
  assert.equal(store.isOwner(makeMsg(), 'rev1'), false)
  assert.equal(store.owner('ding', 'rev1'), null)
  mem.hooks.beforeWrite = null
  releaseWrite()
  assert.deepEqual(await pendingClaim, { handled: true, bound: true })
  assert.equal(store.isOwner(makeMsg(), 'rev1'), true)
  // Re-using consumed code fails closed and consumes message.
  assert.deepEqual(await store.consumeCode(makeMsg({ text: code }), 'rev1'), { handled: true, bound: false })
  // Conflicting senderCorpId fails owner match.
  assert.equal(store.isOwner(makeMsg({ senderCorpId: 'other-corp' }), 'rev1'), false)
  // Misshapen sender/conversation/binding boundaries must match original messageIdentity semantics.
  const ownerCases = [
    [makeMsg({ platform: 'discord' }), 'rev1', false],
    [makeMsg({ sender: null }), 'rev1', false],
    [makeMsg({ sender: [] }), 'rev1', false],
    [makeMsg({ sender: { id: '   ', corpId: 'corp1' } }), 'rev1', false],
    [makeMsg({ sender: { id: 123, corpId: 'corp1' } }), 'rev1', false],
    [makeMsg({ sender: { id: 'x'.repeat(257), corpId: 'corp1' } }), 'rev1', false],
    [makeMsg({ sender: { id: 'u1', corpId: null }, senderCorpId: 'corp1' }), 'rev1', false],
    [makeMsg({ sender: { id: 'u1', corpId: 'corp1' }, senderCorpId: 'corp2' }), 'rev1', false],
    [makeMsg({ sender: { id: 'u1', corpId: '' } }), 'rev1', false],
    [makeMsg({ sender: { id: 'u1', corpId: '   ' } }), 'rev1', false],
    [makeMsg({ sender: { id: 'u1', corpId: 'x'.repeat(257) } }), 'rev1', false],
    [makeMsg({ sender: { id: 'u1' }, senderCorpId: 123 }), 'rev1', false],
    [makeMsg({ sender: { id: 'u1' }, senderCorpId: 'corp1' }), 'rev1', true],
    [makeMsg({ sender: { id: 'u1', corpId: 'corp1', staffId: 123, name: 456 } }), 'rev1', true],
    [makeMsg({ connectionId: 'x'.repeat(81) }), 'rev1', false],
    [makeMsg({ connectionId: '   ' }), 'rev1', false],
    [makeMsg({}), '   ', false],
    [makeMsg({}), 'x'.repeat(257), false],
    [makeMsg({ conversation: null }), 'rev1', false],
    [makeMsg({ conversation: { type: 'direct', id: '   ' } }), 'rev1', false],
    [makeMsg({ conversation: { type: 'direct', id: 'd1', guildId: 'g1' } }), 'rev1', false],
    [makeMsg({ conversation: { type: 'direct', id: 'd1', extra: 1 } }), 'rev1', false],
    [makeMsg({ conversation: { type: 'channel', id: 'c1' } }), 'rev1', false],
    [makeMsg({ conversation: { type: 'channel', id: 'c1', guildId: 'g1' } }), 'rev1', true],
    [null, 'rev1', false],
  ]
  for (const [msg, rev, expected] of ownerCases) {
    assert.equal(store.isOwner(msg, rev), expected, `isOwner case failed: ${JSON.stringify([msg, rev])}`)
  }
  // No-corpId owner accepts sender.corpId=null when senderCorpId is omitted, rejects non-empty corpId.
  const noCorpMem = makeMemoryJsonStorage()
  const noCorpStore = await createPeerBindings({ file: '/nocorp.json', now: () => clock, storage: noCorpMem.storage })
  const ncCode = (await noCorpStore.issueCode(bind)).code
  const ncMsg = makeMsg({ sender: { id: 'nc-owner' }, text: ncCode })
  assert.deepEqual(await noCorpStore.consumeCode(ncMsg, 'rev1'), { handled: true, bound: true })
  assert.equal(noCorpStore.isOwner(makeMsg({ sender: { id: 'nc-owner', corpId: null } }), 'rev1'), true)
  assert.equal(noCorpStore.isOwner(makeMsg({ sender: { id: 'nc-owner', corpId: null }, senderCorpId: 'corp1' }), 'rev1'), false)
  assert.equal(noCorpStore.isOwner(makeMsg({ sender: { id: 'nc-owner' }, senderCorpId: 'corp1' }), 'rev1'), false)
  await noCorpStore.close()
  // Persisted base-format SHA-256 binding rate-limit key must remain enforced across restarts.
  const rateMem = makeMemoryJsonStorage()
  const baseBindingRateKey = digest(JSON.stringify(['binding', digest(JSON.stringify(['ding', 'rev1']))]))
  rateMem.files.set('/rate.json', JSON.stringify({
    version: 1,
    owners: [],
    codes: [],
    peers: [],
    guesses: [{ key: baseBindingRateKey, windowStart: clock, count: 30 }],
  }))
  const rateStore = await createPeerBindings({ file: '/rate.json', now: () => clock, storage: rateMem.storage })
  const rateCode = (await rateStore.issueCode(bind)).code
  assert.deepEqual(await rateStore.consumeCode(makeMsg({ text: rateCode }), 'rev1'), { handled: true, bound: false })
  await rateStore.close()
  // Owner DM cannot create visitor session; owner group CAN.
  await assert.rejects(store.ensurePeerSession(makeMsg(), 'rev1', async ({ sessionId }) => ({ sessionId })), { code: 'SOCIAL_PEER_IS_OWNER' })
  const groupSid = await store.ensurePeerSession(makeMsg({ conversation: { type: 'group', id: 'g1' } }), 'rev1', async ({ sessionId }) => ({ sessionId }))
  assert.match(groupSid, /^social-peer-[a-f0-9-]{36}$/)

  // Failed create keeps exact reservation id for retry.
  const visitor = makeMsg({ sender: { id: 'v1', corpId: 'corp1' } })
  let reservedId
  await assert.rejects(store.ensurePeerSession(visitor, 'rev1', async ({ sessionId }) => { reservedId = sessionId; throw new Error('boom') }), { code: 'SOCIAL_PEER_CREATE_FAILED' })
  assert.equal(store.hasPeerSession(reservedId), true)
  const retryId = await store.ensurePeerSession(visitor, 'rev1', async ({ sessionId }) => { assert.equal(sessionId, reservedId); return { sessionId } })
  assert.equal(retryId, reservedId)
  assert.equal(store.hasPeerSession(reservedId), true)

  // Rate limit: 5 per sender blocks even a valid code until window passes.
  const next = await store.issueCode(bind)
  const attacker = makeMsg({ sender: { id: 'att', corpId: 'corp1' } })
  clock += 60_000
  for (let i = 0; i < 5; i++) assert.deepEqual(await store.consumeCode({ ...attacker, text: 'FISH-PAIR-bad' }, 'rev1'), { handled: true, bound: false })
  assert.deepEqual(await store.consumeCode({ ...attacker, text: next.code }, 'rev1'), { handled: true, bound: false })
  clock += 60_000
  assert.deepEqual(await store.consumeCode({ ...attacker, text: next.code }, 'rev1'), { handled: true, bound: true })
  assert.equal(store.isOwner(makeMsg(), 'rev1'), false)
  assert.equal(store.isOwner(attacker, 'rev1'), true)

  // Failed write poisons store and suppresses owner/peer authorization.
  mem.hooks.failNextWrite = true
  await assert.rejects(store.issueCode(bind), { code: 'SOCIAL_PEER_STORAGE_UNCERTAIN' })
  assert.equal(store.owner('ding', 'rev1'), null)
  assert.equal(store.isOwner(attacker, 'rev1'), false)
  assert.equal(store.hasPeerSession(reservedId), false)
  await store.close()
})

// Rule R6 (Inbox store: full stateful differential test against an independent naive oracle!)
await prop('R6 inbox store matches independent naive oracle across 600 seeded ops + restarts + clock drift', async () => {
  const limits = {
    maxSessions: 5,
    maxMessagesPerSession: 4,
    maxBytesPerSession: 1800,
    maxMessages: 10,
    maxBytes: 4000,
    maxMessageBytes: 600,
    ttlMs: 100,
    maxBatchMessages: 3,
    maxBatchChars: 60,
    maxBatches: 3,
    maxRetainedBatchBytes: 2500,
    batchTtlMs: 50,
    maxDedupEntriesPerSession: 5,
    maxAcknowledgedBatches: 4,
    maxStateBytes: 12000,
    maxPendingOperations: 8,
  }
  // Independent naive reference model mirroring the original contract directly.
  const makeOracle = cfg => {
    let state = { version: 1, sessions: [], acknowledged: [] }
    const b = v => Buffer.byteLength(JSON.stringify(v))
    const pKey = (sk, rev) => JSON.stringify([sk, rev])
    const sameRef = (x, y) => x.batchId === y.batchId && x.sessionKey === y.sessionKey && x.identityRevision === y.identityRevision && x.throughSeq === y.throughSeq
    const remove = (s, idx) => {
      const [m] = s.messages.splice(idx, 1)
      s.droppedCount++
      s.gapThroughSeq = Math.max(s.gapThroughSeq, m.seq)
      s.revision++
    }
    const prune = (draft, at) => {
      for (const s of draft.sessions) {
        for (let i = s.messages.length - 1; i >= 0; i--) {
          if (at - s.messages[i].receivedAt >= cfg.ttlMs) remove(s, i)
        }
        while (s.messages.length > cfg.maxMessagesPerSession || b(s.messages) > cfg.maxBytesPerSession) {
          if (!s.messages.length) break
          remove(s, 0)
        }
        s.dedup = s.dedup.filter(d => at - d.at < cfg.ttlMs).slice(-cfg.maxDedupEntriesPerSession)
        if (s.batch && at - s.batch.createdAt >= cfg.batchTtlMs) s.batch = null
      }
      let count = draft.sessions.reduce((n, s) => n + s.messages.length, 0)
      let total = draft.sessions.reduce((n, s) => n + s.messages.reduce((k, m) => k + b(m), 0), 0)
      while (count > cfg.maxMessages || total > cfg.maxBytes) {
        const oldest = draft.sessions.filter(s => s.messages.length).sort((x, y) => x.messages[0].receivedAt - y.messages[0].receivedAt)[0]
        if (!oldest) break
        total -= b(oldest.messages[0]); count--
        remove(oldest, 0)
      }
      draft.acknowledged = draft.acknowledged.slice(-cfg.maxAcknowledgedBatches)
    }
    const checkSize = draft => {
      const payload = JSON.stringify(draft)
      const encoded = JSON.stringify({ sha256: digest(payload), payload })
      return Buffer.byteLength(encoded) <= cfg.maxStateBytes
    }
    const commit = draft => {
      if (JSON.stringify(draft) !== JSON.stringify(state)) {
        if (!checkSize(draft)) throw { code: 'INBOX_CAPACITY' }
        state = draft
      }
    }
    return {
      snapshot: () => state,
      setBatchId(sessionKey, rev, batchId) {
        const s = state.sessions.find(x => pKey(x.sessionKey, x.identityRevision) === pKey(sessionKey, rev))
        if (s?.batch) s.batch.batchId = batchId
      },
      append(msg, rev, at) {
        const input = JSON.parse(JSON.stringify(msg))
        if (b(input) > cfg.maxMessageBytes || input.text.length > cfg.maxBatchChars) throw { code: 'INBOX_MESSAGE_TOO_LARGE' }
        const draft = clone(state)
        prune(draft, at)
        const sk = createSessionKey(input)
        let s = draft.sessions.find(x => x.sessionKey === sk && x.identityRevision === rev)
        if (!s) {
          if (draft.sessions.length >= cfg.maxSessions) throw { code: 'INBOX_CAPACITY' }
          s = { sessionKey: sk, identityRevision: rev, platform: input.platform, connectionId: input.connectionId, conversation: input.conversation, nextSeq: 1, cursor: 0, revision: 0, droppedCount: 0, gapThroughSeq: 0, messages: [], dedup: [], batch: null }
          draft.sessions.push(s)
        }
        const dup = s.dedup.find(d => d.messageId === input.messageId)
        if (dup) { commit(draft); return { accepted: false, duplicate: true, sessionKey: sk, seq: dup.seq } }
        const seq = s.nextSeq++
        s.messages.push({ ...input, seq, receivedAt: at })
        s.dedup.push({ messageId: input.messageId, seq, at })
        s.revision++
        prune(draft, at)
        const res = { accepted: true, duplicate: false, sessionKey: sk, seq, retained: s.messages.some(m => m.seq === seq) }
        commit(draft)
        return res
      },
      listNotices(at) {
        const draft = clone(state)
        prune(draft, at)
        const res = draft.sessions.map(s => ({
          kind: 'social.inbox_changed', sessionKey: s.sessionKey, platform: s.platform, connectionId: s.connectionId,
          conversation: s.conversation, identityRevision: s.identityRevision, revision: s.revision, unreadCount: s.messages.length,
          mentionsSelf: s.messages.some(m => m.mentionsSelf === true || m.replyToSelf === true),
          ...(s.messages.length ? { firstUnreadAt: s.messages[0].receivedAt, lastMessageAt: s.messages.at(-1).receivedAt } : {}),
          hasGap: s.gapThroughSeq > s.cursor, droppedCount: s.droppedCount,
        }))
        commit(draft)
        return res
      },
      readBatch(ref, at) {
        const draft = clone(state)
        prune(draft, at)
        const maxM = ref.maxMessages ?? cfg.maxBatchMessages
        const maxC = ref.maxChars ?? cfg.maxBatchChars
        const s = draft.sessions.find(x => x.sessionKey === ref.sessionKey && x.identityRevision === ref.identityRevision)
        if (!s) { commit(draft); return null }
        if (s.batch) {
          if (s.batch.messages.length > maxM || s.batch.messages.reduce((n, m) => n + m.text.length, 0) > maxC) throw { code: 'INBOX_BATCH_LIMIT' }
          const { createdAt, ...pub } = s.batch
          commit(draft)
          return clone(pub)
        }
        if (!s.messages.length) { commit(draft); return null }
        const messages = []
        let chars = 0
        for (const m of s.messages) {
          if (messages.length >= Math.min(maxM, cfg.maxBatchMessages) || chars + m.text.length > Math.min(maxC, cfg.maxBatchChars)) break
          messages.push(clone(m)); chars += m.text.length
        }
        if (!messages.length) throw { code: 'INBOX_MESSAGE_TOO_LARGE' }
        const batch = { batchId: 'oracle', sessionKey: s.sessionKey, identityRevision: s.identityRevision, fromSeq: messages[0].seq, throughSeq: messages.at(-1).seq, messages, hasMore: messages.length < s.messages.length, hasGap: s.gapThroughSeq > s.cursor, createdAt: at }
        const batches = draft.sessions.flatMap(x => x.batch ? [x.batch] : [])
        if (batches.length >= cfg.maxBatches || batches.reduce((n, x) => n + b(x), b(batch)) > cfg.maxRetainedBatchBytes) throw { code: 'INBOX_CAPACITY' }
        s.batch = batch
        const { createdAt, ...pub } = batch
        commit(draft)
        return clone(pub)
      },
      acknowledgeBatch(ref, at) {
        const draft = clone(state)
        prune(draft, at)
        if (draft.acknowledged.some(a => sameRef(a, ref))) { commit(draft); return { acknowledged: true, throughSeq: ref.throughSeq } }
        const s = draft.sessions.find(x => x.sessionKey === ref.sessionKey && x.identityRevision === ref.identityRevision)
        if (!s?.batch || !sameRef(s.batch, ref)) throw { code: 'INBOX_BATCH_MISMATCH' }
        s.cursor = s.batch.throughSeq
        s.messages = s.messages.filter(m => m.seq > s.cursor)
        s.batch = null
        s.revision++
        draft.acknowledged.push({ batchId: ref.batchId, sessionKey: ref.sessionKey, identityRevision: ref.identityRevision, throughSeq: ref.throughSeq })
        draft.acknowledged = draft.acknowledged.slice(-cfg.maxAcknowledgedBatches)
        commit(draft)
        return { acknowledged: true, throughSeq: s.cursor }
      },
    }
  }

  const mem = makeMemoryInboxStorage()
  let clock = 1000
  let store = await createInboxStore({ directory: '/inbox', limits, now: () => clock, storage: mem.storage })
  const oracle = makeOracle(limits)
  const revs = ['r1', 'r2']
  const targets = [
    { platform: 'dingtalk', connectionId: 'd1', conversation: { type: 'direct', id: 'u1' } },
    { platform: 'dingtalk', connectionId: 'd1', conversation: { type: 'direct', id: 'u2' } },
    { platform: 'discord', connectionId: 'o1', conversation: { type: 'channel', id: 'ch', guildId: 'g1' } },
    { platform: 'discord', connectionId: 'o1', conversation: { type: 'channel', id: 'ch', guildId: 'g2' } },
  ]
  const seenBatches = []

  const runBoth = async (actualFn, oracleFn) => {
    let oErr, oVal
    try { oVal = oracleFn() } catch (e) { oErr = e }
    let aErr, aVal
    try { aVal = await actualFn() } catch (e) { aErr = e }
    if (oErr) {
      assert.ok(aErr, `expected error ${oErr.code}, got ${JSON.stringify(aVal)}`)
      assert.equal(aErr.code, oErr.code)
      return undefined
    }
    assert.ifError(aErr)
    return { aVal, oVal }
  }

  for (let step = 0; step < 600; step++) {
    // Include occasional backward clock drift to verify non-monotonic fallback!
    if (chance(0.08)) clock += randInt(-30, -1)
    else clock += randInt(0, 25)

    const op = rng()
    if (op < 0.45) {
      const t = pick(targets)
      const rev = pick(revs)
      const msg = {
        ...t,
        provider: t.platform === 'dingtalk' ? 'dingtalk-stream' : 'onebots-discord',
        messageId: `m${randInt(1, 14)}`,
        sender: { id: 'sender-1' },
        text: chance(0.05) ? 'x'.repeat(70) : 'a'.repeat(randInt(1, 22)),
        sentAt: clock,
        ...(chance(0.25) ? { mentionsSelf: true } : {}),
        ...(chance(0.15) ? { replyToSelf: true } : {}),
      }
      const res = await runBoth(() => store.append(msg, { identityRevision: rev }), () => oracle.append(msg, rev, clock))
      if (res) assert.deepEqual(res.aVal, res.oVal)
    } else if (op < 0.6) {
      const res = await runBoth(() => store.listNotices(), () => oracle.listNotices(clock))
      if (res) assert.deepEqual(res.aVal, res.oVal)
    } else if (op < 0.78) {
      const t = pick(targets)
      const rev = pick(revs)
      const ref = {
        sessionKey: createSessionKey(t),
        identityRevision: rev,
        ...(chance(0.35) ? { maxMessages: randInt(1, 4) } : {}),
        ...(chance(0.35) ? { maxChars: randInt(5, 65) } : {}),
      }
      const res = await runBoth(() => store.readBatch(ref), () => oracle.readBatch(ref, clock))
      if (res) {
        if (res.oVal === null) assert.equal(res.aVal, null)
        else {
          oracle.setBatchId(ref.sessionKey, rev, res.aVal.batchId)
          res.oVal.batchId = res.aVal.batchId
          assert.deepEqual(res.aVal, res.oVal)
          seenBatches.push(clone(res.aVal))
        }
      }
    } else if (op < 0.94 && seenBatches.length > 0) {
      const batch = pick(seenBatches)
      const ref = {
        batchId: chance(0.1) ? 'wrong-id' : batch.batchId,
        sessionKey: chance(0.08) ? 'wrong-sk' : batch.sessionKey,
        identityRevision: chance(0.08) ? 'wrong-rev' : batch.identityRevision,
        throughSeq: chance(0.1) ? batch.throughSeq + 1 : batch.throughSeq,
      }
      const res = await runBoth(() => store.acknowledgeBatch(ref), () => oracle.acknowledgeBatch(ref, clock))
      if (res) assert.deepEqual(res.aVal, res.oVal)
    } else if (op >= 0.94) {
      await store.close()
      store = await createInboxStore({ directory: '/inbox', limits, now: () => clock, storage: mem.storage })
    }

    // Verify exact persisted snapshot equivalence against oracle whenever a snapshot exists.
    if (mem.snapshots.has('/inbox')) {
      const envelope = JSON.parse(mem.snapshots.get('/inbox'))
      assert.equal(digest(envelope.payload), envelope.sha256)
      assert.deepEqual(JSON.parse(envelope.payload), oracle.snapshot())
    }
  }
  await store.close()
})

// Rule R7 (Reply outbox & replyEvidence fuzzing against independent reference oracle)
await prop('R7 replyEvidence matches reference oracle over 500 random event streams + outbox lifecycle', async () => {
  const inboundId = 'social-' + 'b'.repeat(64)
  const content = [{ type: 'text', text: 'ping' }]
  const route = { sessionId: 'main', inboundMessageId: inboundId, connectionId: 'ding', conversation: { type: 'direct', id: 'u1' }, identityRevision: 'r1', sessionKey: 'sk1', contentHash: digest(JSON.stringify(content)), eventOffset: 0 }

  // Independent simple oracle using array slicing/filtering directly.
  const oracleEvidence = (events, rt) => {
    const occ = events.filter(e => e?.type === 'user/message' && e?.data?.id === rt.inboundMessageId)
    if (!occ.length) return { status: 'waiting', errorCode: 'SOCIAL_REPLY_EVIDENCE_MISSING' }
    if (occ.length !== 1) return { status: 'failed', errorCode: 'SOCIAL_REPLY_AMBIGUOUS' }
    const inc = occ[0]
    if ((inc.surfaceOp !== undefined && inc.surfaceOp !== 'append') || inc.data?.source?.kind !== 'user' || inc.data?.role !== 'user' || digest(JSON.stringify(inc.data?.content ?? null)) !== rt.contentHash) {
      return { status: 'failed', errorCode: 'SOCIAL_REPLY_EVIDENCE_MISMATCH' }
    }
    const idx = events.indexOf(inc)
    let s = -1, e = -1
    for (let i = idx - 1; i >= 0; i--) { if (events[i]?.type === 'turn/end') break; if (events[i]?.type === 'turn/start') { s = i; break } }
    if (s < 0 || !isNonNegativeSafeInt(events[s].data?.turn)) return { status: 'failed', errorCode: 'SOCIAL_REPLY_TURN_INVALID' }
    const turn = events[s].data.turn
    if (rt.turn !== undefined && rt.turn !== turn) return { status: 'failed', errorCode: 'SOCIAL_REPLY_TURN_MISMATCH' }
    for (let i = idx + 1; i < events.length; i++) { if (events[i]?.type === 'turn/start') return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_TURN_INTERRUPTED' }; if (events[i]?.type === 'turn/end') { e = i; break } }
    const body = events.slice(s + 1, e < 0 ? events.length : e)
    if (body.filter(ev => ev?.type === 'user/message' && isConversationalUserMessage(ev.data)).length !== 1) return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_MIXED_TURN' }
    if (e < 0) return { status: 'waiting', turn }
    if (events[e].data?.turn !== turn || events[e].data?.reason?.kind !== 'completed') return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_TURN_INTERRUPTED' }
    const last = body.filter(ev => ev?.type === 'assistant/message').at(-1)
    const msg = last?.data?.message
    if (!last || (last.surfaceOp !== undefined && last.surfaceOp !== 'append') || last.data?.turn !== turn || last.data?.interrupted || msg?.role !== 'assistant' || !text(msg.id) || !Array.isArray(msg.content) || msg.content.some(b => b?.type === 'tool-call')) {
      return { status: 'canceled', turn, errorCode: 'SOCIAL_REPLY_FINAL_MISSING' }
    }
    const finalText = msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
    if (!text(finalText, 8000)) return { status: 'canceled', turn, errorCode: finalText.length > 8000 ? 'SOCIAL_REPLY_TOO_LARGE' : 'SOCIAL_REPLY_EMPTY' }
    return { status: 'ready', turn, assistantMessageId: msg.id, text: finalText }
  }

  for (let i = 0; i < 500; i++) {
    const events = []
    const len = randInt(0, 10)
    const baseTurn = randInt(1, 3)
    for (let j = 0; j < len; j++) {
      const k = pick(['start', 'inbound', 'context', 'owner', 'assistant', 'tool', 'end', 'junk'])
      if (k === 'start') events.push({ type: 'turn/start', data: { turn: chance(0.2) ? -1 : baseTurn } })
      else if (k === 'inbound') events.push({ type: 'user/message', ...(chance(0.15) ? { surfaceOp: 'replace' } : {}), data: { id: inboundId, role: 'user', source: { kind: chance(0.15) ? 'user-rpc' : 'user' }, content: chance(0.15) ? [{ type: 'text', text: 'tampered' }] : content } })
      else if (k === 'context') events.push({ type: 'user/message', data: { id: `ctx-${j}`, role: 'user', source: { kind: pick(['runtime-context', 'time-context']) }, content } })
      else if (k === 'owner') events.push({ type: 'user/message', data: { id: `own-${j}`, role: 'user', source: { kind: pick(['user', 'user-rpc', 'unknown']) }, content } })
      else if (k === 'assistant') events.push({ type: 'assistant/message', ...(chance(0.15) ? { surfaceOp: 'replace' } : {}), data: { turn: chance(0.2) ? baseTurn + 1 : baseTurn, ...(chance(0.15) ? { interrupted: true } : {}), message: { id: chance(0.1) ? '' : `a-${j}`, role: 'assistant', content: chance(0.15) ? [{ type: 'text', text: '   ' }] : chance(0.1) ? [{ type: 'text', text: 'x'.repeat(8001) }] : [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: `reply-${j}` }] } } })
      else if (k === 'tool') events.push({ type: 'assistant/message', data: { turn: baseTurn, message: { id: `t-${j}`, role: 'assistant', content: [{ type: 'text', text: 'call' }, { type: 'tool-call', id: 'c' }] } } })
      else if (k === 'end') events.push({ type: 'turn/end', data: { turn: chance(0.2) ? baseTurn + 1 : baseTurn, reason: { kind: pick(['completed', 'interrupted', 'error']) } } })
      else events.push(null)
    }
    const rt = chance(0.3) ? { ...route, turn: baseTurn } : route
    assert.deepEqual(replyEvidence(events, rt), oracleEvidence(events, rt))
  }

  // Invalid conversation on existing route reports SOCIAL_REPLY_ROUTE_MISMATCH (exact equivalence).
  const mem = makeMemoryJsonStorage()
  const outbox = await createReplyOutbox({
    file: '/outbox.json',
    storage: mem.storage,
    readEvidence: async () => [],
    service: { issueScope: () => { throw new Error('unused') }, scopedIdentity() {}, revokeScope() {}, send: async () => ({ status: 'accepted' }) },
  })
  await outbox.register(route)
  await assert.rejects(outbox.register({ ...route, conversation: { type: 'direct' } }), { code: 'SOCIAL_REPLY_ROUTE_MISMATCH' })
  await outbox.close()
})

// Rule R8 (Channel reply: live routing, replay immunity, snapshot isolation, mixed-turn privacy, restart)
await prop('R8 channel-reply enforces replay immunity, snapshot isolation, mixed-turn privacy, and 100-route inspect consistency', async () => {
  const mem = makeMemoryJsonStorage()
  const sends = []
  const revokes = []
  const ctl = { identityRevision: 'r1', mode: 'accepted' }
  const service = {
    issueScope({ sessionId, connectionId, conversation: conv }) {
      if (ctl.mode === 'offline') throw Object.assign(new Error('offline'), { code: 'SOCIAL_NOT_CONNECTED' })
      return { sessionId, connectionId, conversation: conv, identityRevision: ctl.identityRevision, sessionKey: JSON.stringify([connectionId, conv]) }
    },
    scopedIdentity() { return {} },
    revokeScope(scope) { revokes.push(scope) },
    async send(scope, input) {
      sends.push({ scope, ...clone(input) })
      if (ctl.mode === 'rate') throw Object.assign(new Error('rate'), { code: 'SOCIAL_RATE_LIMITED' })
      if (ctl.mode === 'throw') throw new Error('PRIVATE_ERR')
      if (ctl.mode === 'failed') return { status: 'failed', errorCode: 'SOCIAL_WEBHOOK_EXPIRED' }
      if (ctl.mode === 'unknown') return { status: 'unknown' }
      return { status: 'accepted' }
    },
  }
  const cr = await createChannelReply({ file: '/cr.json', service, storage: mem.storage })
  const makeRoute = (id, sess = 'main', conv = { type: 'direct', id: 'p1' }) => ({
    sessionId: sess,
    inboundMessageId: 'social-' + digest(id),
    connectionId: 'ding',
    conversation: conv,
    identityRevision: 'r1',
    sessionKey: JSON.stringify(['ding', conv]),
  })

  // 40 consecutive turns with replay of previous turn inside next turn + mutation after onEvent.
  let expectedSends = 0
  let prevEvents = []
  for (let turn = 1; turn <= 40; turn++) {
    const rt = makeRoute(`turn-${turn}`)
    await cr.register(rt)
    const msg = { type: 'assistant/message', data: { turn, message: { id: `asst-${turn}`, role: 'assistant', content: [{ type: 'text', text: `ok-${turn}` }] } } }
    const evs = [
      { type: 'turn/start', data: { turn } },
      { type: 'user/message', data: { id: rt.inboundMessageId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `in-${turn}` }] } },
      ...prevEvents,
      msg,
      { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
    ]
    for (const ev of evs) {
      cr.onEvent(rt.sessionId, ev)
      if (ev === msg) ev.data.message.content[0].text = 'MUTATED_AFTER_ONEVENT'
    }
    expectedSends++
    prevEvents = evs.slice(1, 2)
    await cr.process()
    assert.equal(sends.length, expectedSends)
    assert.equal(sends.at(-1).text, `ok-${turn}`)
  }

  // Mixed local owner message cancels external reply.
  const mixedRt = makeRoute('mixed')
  await cr.register(mixedRt)
  for (const ev of [
    { type: 'turn/start', data: { turn: 99 } },
    { type: 'user/message', data: { id: mixedRt.inboundMessageId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ext' }] } },
    { type: 'user/message', data: { id: 'local-owner', role: 'user', source: { kind: 'user-rpc' }, content: [{ type: 'text', text: 'secret' }] } },
    { type: 'assistant/message', data: { turn: 99, message: { id: 'mix-a', role: 'assistant', content: [{ type: 'text', text: 'SECRET_MIX' }] } } },
    { type: 'turn/end', data: { turn: 99, reason: { kind: 'completed' } } },
  ]) cr.onEvent('main', ev)
  await cr.process()
  assert.equal(sends.length, expectedSends)
  assert.equal(cr.inspect().find(r => r.inboundMessageId === mixedRt.inboundMessageId).errorCode, 'SOCIAL_REPLY_MIXED_TURN')
  // Local turn after external turns never allocates a turn row.
  const turnsBefore = JSON.parse(mem.files.get('/cr.json')).turns.length
  for (const ev of [
    { type: 'turn/start', data: { turn: 100 } },
    { type: 'user/message', data: { id: 'loc-100', role: 'user', source: { kind: 'user-rpc' }, content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant/message', data: { turn: 100, message: { id: 'loc-a-100', role: 'assistant', content: [{ type: 'text', text: 'local' }] } } },
    { type: 'turn/end', data: { turn: 100, reason: { kind: 'completed' } } },
  ]) cr.onEvent('main', ev)
  await cr.process()
  assert.equal(JSON.parse(mem.files.get('/cr.json')).turns.length, turnsBefore)

  // Storage failure poisons without sending.
  const poisonRt = makeRoute('poison')
  await cr.register(poisonRt)
  mem.hooks.failNextWrite = true
  cr.onEvent('main', { type: 'turn/start', data: { turn: 101 } })
  await cr.process()
  assert.equal(sends.length, expectedSends)
  assert.ok(cr.inspect().every(r => r.status === 'failed' && r.errorCode === 'SOCIAL_REPLY_STORAGE_UNCERTAIN'))
  assert.equal(JSON.stringify(cr.inspect()).includes('INJECTED_PRIVATE'), false)
  await cr.close()
})

// Rule R9 (Service wrong-connection, stale handshake, operation rollback, re-pair replay block, pump fairness)
await prop('R9 social service & delivery pump enforce connection/owner isolation, replay safety, and bounded fairness', async () => {
  const jsonMem = makeMemoryJsonStorage()
  const inboxMem = makeMemoryInboxStorage()
  const storage = { ...jsonMem.storage, ...inboxMem.storage }
  const paths = { socialConfig: '/s/cfg.json', socialWebhooks: '/s/hooks.json', socialIdentities: '/s/ids.json', socialInbox: '/s/inbox', socialOperations: '/s/ops.json' }
  let clock = 10_000
  const limits = { maxOperations: 5, notificationMs: 5, sendIntervalMs: 100, maxSendChars: 8000, inbox: DEFAULT_INBOX_LIMITS }
  jsonMem.files.set(paths.socialConfig, JSON.stringify({
    version: 1,
    connections: [{ id: 'ding', platform: 'dingtalk', provider: 'dingtalk-stream', clientId: 'app', robotCode: 'bot', clientSecret: 'sec' }],
  }))
  const peers = await createPeerBindings({ file: '/s/peers.json', now: () => clock, storage: jsonMem.storage })
  let callbacks, resolveSelf, ownerCalls = 0, sendCalls = 0
  let holdSelf = false
  const driver = {
    async start(cb) { callbacks = cb; cb.onStatus('connected') },
    async stop() {},
    getSelfIdentity() {
      if (holdSelf) return new Promise(r => { resolveSelf = r })
      return Promise.resolve({ connectionId: 'ding', platform: 'dingtalk', provider: 'dingtalk-stream', protocolUserId: 'bot', verifiedAt: new Date(clock).toISOString() })
    },
    async sendText() { sendCalls++; return { status: 'accepted', messageId: `m${sendCalls}` } },
    async sendOwner() { ownerCalls++; return { status: 'accepted' } },
  }
  const svc = await createSocialService({ paths, limits, env: {}, driverFactory: () => driver, now: () => clock, peers, storage })
  const target = { type: 'direct', id: 'u1' }

  // Pair owner A, sendOwner once, replay same opId -> 1 transport call.
  const c1 = await svc.issuePairingCode({ connectionId: 'ding' })
  assert.deepEqual(await callbacks.onMessage({ connectionId: 'ding', platform: 'dingtalk', provider: 'dingtalk-stream', self: { protocolUserId: 'bot' }, messageId: 'p1', conversation: target, sender: { id: 'ownerA' }, text: c1.code, sentAt: clock }), { accepted: true, control: true })
  assert.equal((await svc.sendOwner({ operationId: 'op-own', text: 'hi' })).status, 'accepted')
  assert.equal((await svc.sendOwner({ operationId: 'op-own', text: 'hi' })).status, 'accepted')
  assert.equal(ownerCalls, 1)

  // Re-pair to owner B blocks replaying op-own toward the new owner!
  const c2 = await svc.issuePairingCode({ connectionId: 'ding' })
  await callbacks.onMessage({ connectionId: 'ding', platform: 'dingtalk', provider: 'dingtalk-stream', self: { protocolUserId: 'bot' }, messageId: 'p2', conversation: { type: 'direct', id: 'u2' }, sender: { id: 'ownerB' }, text: c2.code, sentAt: clock })
  await assert.rejects(svc.sendOwner({ operationId: 'op-own', text: 'hi' }), { code: 'SOCIAL_OPERATION_CONFLICT' })
  assert.equal(ownerCalls, 1)

  // Storage failure on persistOperation rolls back operationById so subsequent retry succeeds.
  const scope = svc.issueScope({ sessionId: 'main', connectionId: 'ding', conversation: target })
  jsonMem.hooks.failNextWrite = true
  await assert.rejects(svc.send(scope, { operationId: 'op-retry', connectionId: 'ding', conversation: target, text: 'hello' }), { code: 'SOCIAL_STORAGE_FAILED' })
  assert.equal(sendCalls, 0)
  assert.equal((await svc.send(scope, { operationId: 'op-retry', connectionId: 'ding', conversation: target, text: 'hello' })).status, 'accepted')
  assert.equal(sendCalls, 1)

  // Rate limit precedes persistence so retrying the same operationId works once interval passes.
  await assert.rejects(svc.send(scope, { operationId: 'op-rate', connectionId: 'ding', conversation: target, text: 'second' }), { code: 'SOCIAL_RATE_LIMITED' })
  clock += 100
  assert.equal((await svc.send(scope, { operationId: 'op-rate', connectionId: 'ding', conversation: target, text: 'second' })).status, 'accepted')
  assert.equal(sendCalls, 2)

  // Wrong connection/target is rejected.
  await assert.rejects(svc.send(scope, { operationId: 'op-wrong', connectionId: 'other', conversation: target, text: 'no' }), { code: 'SOCIAL_TARGET_FORBIDDEN' })
  await assert.rejects(svc.send(scope, { operationId: 'op-wrong', connectionId: 'ding', conversation: { type: 'direct', id: 'other' }, text: 'no' }), { code: 'SOCIAL_TARGET_FORBIDDEN' })

  // Stale handshake after disconnect cannot re-authorize connection.
  holdSelf = true
  callbacks.onStatus('connected')
  callbacks.onStatus('disconnected')
  resolveSelf({ connectionId: 'ding', platform: 'dingtalk', provider: 'dingtalk-stream', protocolUserId: 'bot' })
  await new Promise(r => setImmediate(r))
  assert.throws(() => svc.issueScope({ sessionId: 'x', connectionId: 'ding', conversation: target }), { code: 'SOCIAL_NOT_CONNECTED' })
  await svc.close()
  await peers.close()

  // Main delivery pump round-robin fairness over 40 unread conversations (cap 32 per run).
  const viewed = []
  const notices = Array.from({ length: 40 }, (_, i) => ({ unreadCount: 1, connectionId: 'ding', conversation: { type: 'direct', id: `c${i}` } }))
  let nextId = 0
  const timers = new Map()
  const pump = createMainDeliveryPump({
    service: { async listNotices() { return notices }, subscribe() { return () => {} } },
    bridge: { async view(input) { viewed.push(input.conversation.id); return { status: 'busy' } } },
    retryMs: 2000,
    setTimer(fn) { const id = ++nextId; timers.set(id, fn); return id },
    clearTimer(id) { timers.delete(id) },
  })
  await pump.run()
  assert.equal(viewed.length, 32)
  await pump.run()
  assert.equal(viewed.length, 64)
  assert.equal(new Set(viewed).size, 40, 'second bounded pass reaches starved conversations 32..39')
  await pump.close()
  assert.equal(timers.size, 0)
})

// Rule R10 (f0f89ff: strict static layer & TS discipline checks across the 14 migrated modules)
await prop('R10 migrated social core modules have no app/forbidden Node imports, useEffect, any, @ts-, or casts', async () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..')
  const entries = (await readdir(dir)).filter(f => f.endsWith('.ts')).sort()
  assert.equal(entries.length, 14)
  for (const name of entries) {
    const src = await readFile(join(dir, name), 'utf8')
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    assert.equal(/\bfrom\s+['"][^'"]*app\//.test(codeOnly), false, `${name}: app/ import`)
    assert.equal(/\bfrom\s+['"](?:node:)?(?:fs|http|https|http2|net|tls|dgram|child_process|sqlite|ws)(?:\/|['"])/.test(codeOnly), false, `${name}: forbidden module`)
    assert.equal(/\buseEffect\b/.test(codeOnly), false, `${name}: useEffect`)
    assert.equal(/@ts-/.test(src), false, `${name}: @ts- directive`)
    assert.equal(/:\s*any\b/.test(codeOnly), false, `${name}: explicit any`)
    assert.equal(/\bas\s+(?!const\b)[A-Za-z_]/.test(codeOnly), false, `${name}: type assertion`)
    assert.equal(/process\.platform/.test(codeOnly), false, `${name}: process.platform`)
  }
})

console.log(`\nb8-social-properties: ${passed}/${passed} passed (SEED=${SEED})`)
