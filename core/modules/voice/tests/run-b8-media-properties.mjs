import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import vm from 'node:vm'
import { buildSync } from 'esbuild'
import { createAvatarPlayer } from '../../avatar/algorithms/player.ts'
import { cuaRegistry, classifyCuaTool, DEFAULT_CUA_CONFIG, CUA_TOOL_GROUPS } from '../../cua/registry.ts'
import { issueTitle, publicationError, canAppendNote, validIssueSelection } from '../../issues/index.ts'
import { DESKTOP } from '../../../contracts/spec.ts'
import {
  createVoiceService,
  DEFAULT_VOICE_CONFIG,
  validateVoiceConfig,
  VOICE_LIMITS,
  parseSpeechReply,
  createTurnState,
} from '../index.ts'
import { messageText } from '../speech-text.ts'
import { createMemoryAudioStore } from '../../../../app/shared/audio/clips.ts'

function createRng(seed = 0xB80EED26) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const AVATAR_ASSET = JSON.parse(await readFile(join(ROOT, 'assets/avatar/random/manifest.json'), 'utf8'))

const ALL_WS_CHARS = [
  '\t', '\n', '\v', '\f', '\r', ' ',
  '\u00a0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005',
  '\u2006', '\u2007', '\u2008', '\u2009', '\u200a', '\u2028', '\u2029', '\u202f',
  '\u205f', '\u3000', '\ufeff',
]

// ---------- Independent Oracles ----------

function oracleAvatarPlayer(asset, random) {
  let phase = 'paused', frame = asset.idleFrame, dueAt = null, prev = null, action = null, pos = 0, loops = 0
  const int = (min, max) => min + Math.floor(random() * (max - min + 1))
  const dur = i => asset.frames[i].durationMs / asset.playbackRate
  const snap = () => ({ phase, frame, dueAt })
  const rest = now => { phase = 'resting'; frame = asset.idleFrame; action = null; dueAt = now + int(asset.waitMinMs, asset.waitMaxMs); return snap() }
  const startAct = (next, now, holding) => {
    action = next; prev = next.name; pos = 0
    loops = holding ? 0 : int(next.minLoops, next.maxLoops)
    phase = holding ? 'holding' : 'playing'
    frame = next.frames[0]; dueAt = now + dur(frame); return snap()
  }
  const choose = () => {
    const others = asset.actions.filter(a => a.name !== prev)
    const pool = others.length ? others : asset.actions
    const sum = pool.reduce((s, a) => s + a.weight, 0)
    let p = random() * sum
    for (const a of pool) { p -= a.weight; if (p < 0) return a }
    return pool[pool.length - 1]
  }
  return {
    resume: now => rest(now),
    pause: () => { phase = 'paused'; frame = asset.idleFrame; dueAt = null; action = null; return snap() },
    tick(now) {
      if (phase === 'paused' || dueAt == null || now < dueAt) return snap()
      if (phase === 'resting') return startAct(choose(), now, false)
      if (pos + 1 < action.frames.length) { pos++; frame = action.frames[pos]; dueAt = now + dur(frame); return snap() }
      if (phase === 'holding' || loops > 1) { if (phase === 'playing') loops--; pos = 0; frame = action.frames[0]; dueAt = now + dur(frame); return snap() }
      return rest(now)
    },
    hold(name, now) {
      const next = asset.actions.find(a => a.name === name)
      if (!next) throw new TypeError('Unknown avatar action')
      return startAct(next, now, true)
    },
    release: now => (phase === 'resting' || phase === 'paused') ? snap() : rest(now),
  }
}

function oracleParseSpeech(input, { allowedTags = [], maxChars = Infinity } = {}) {
  if (typeof input !== 'string' || !input.trim()) return { plainText: '', synthesisText: '', controls: [], overLimit: false }
  const hidden = input.replace(/<think\b[^>]*>[\s\S]*?<\/think>|<\|(?:think|analysis|tool|hidden)[^|]*\|>[\s\S]*?<\|end[^|]*\|>/gi, ' ')
  const allowed = new Set(Array.isArray(allowedTags) ? allowedTags.filter(t => typeof t === 'string') : [])
  const lines = []
  let off = 0, fenced = false
  for (const line of hidden.match(/[^\n]*(?:\n|$)/gu) || []) {
    if (!line) continue
    const body = line.replace(/\n$/u, '')
    if (/^\s{0,3}(```+|~~~+)/u.test(body)) fenced = !fenced
    lines.push({ start: off, end: off + body.length, fenced, quoted: /^\s*>/.test(body) })
    off += line.length
  }
  const inInline = idx => {
    let active = false
    for (let i = 0; i < idx; i++) {
      if (hidden[i] !== '`') continue
      let c = 1; while (hidden[i + c] === '`') c++
      active = !active; i += c - 1
    }
    return active
  }
  const inLink = idx => {
    for (const m of hidden.matchAll(/!?\[([^\]\n]+)\]\([^)]*\)/gu)) {
      const s = m.index + (m[0].startsWith('!') ? 1 : 0)
      if (idx >= s && idx < s + m[1].length + 2) return true
    }
    return false
  }
  const controls = []
  let display = '', synthesis = '', cur = 0
  const re = /\[([a-z][a-z0-9_-]{0,31})\]/giu
  for (let m; (m = re.exec(hidden));) {
    display += hidden.slice(cur, m.index)
    synthesis += hidden.slice(cur, m.index)
    const tag = m[1], lit = `[${tag}]`
    const line = lines.find(r => m.index >= r.start && m.index <= r.end)
    if (inLink(m.index)) { display += lit; synthesis += lit }
    else if (allowed.has(tag) && !(line?.fenced || line?.quoted || inInline(m.index))) {
      controls.push({ tag, start: synthesis.length, end: synthesis.length + lit.length })
      synthesis += lit
    } else { display += lit; synthesis += `方括号 ${tag}` }
    cur = m.index + m[0].length
  }
  display += hidden.slice(cur); synthesis += hidden.slice(cur)
  const plainText = display.replace(/[ \t]{2,}/gu, ' ').replace(/\s+$/u, '')
  const synthesisText = synthesis
    .replace(/```[^\n]*\n[\s\S]*?```/gu, '代码内容请看文字。')
    .replace(/~~~[^\n]*\n[\s\S]*?~~~/gu, '代码内容请看文字。')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gmu, '')
    .replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/^\s*\d+[.)]\s+/gmu, '')
    .replace(/!?\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, '链接请看文字')
    .replace(/^\s*>\s?/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/\*([^*]+)\*/gu, '$1')
    .replace(/_([^_]+)_/gu, '$1')
    .replace(/\|/gu, '，')
    .replace(/\s{2,}/gu, ' ')
    .replace(/\n{2,}/gu, '。 ')
    .replace(/\n/gu, '， ')
    .trim()
  return { plainText, synthesisText, controls, overLimit: Number.isFinite(maxChars) && synthesisText.length > maxChars }
}

function oracleBase64Bytes(data) {
  if (typeof data !== 'string' || !data) return 0
  const cleaned = data.replace(/\s+/g, '')
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - pad)
}

function oracleTurnState({ sampleRate = 16000, endSilenceMs = 1200, maxClipSeconds = VOICE_LIMITS.clipSeconds, maxTurnSeconds = VOICE_LIMITS.utteranceSeconds } = {}) {
  let speaking = false, start = null, uStart = null, last = null, cutAt = null, lastAdv = -1
  const silS = Math.ceil(sampleRate * endSilenceMs / 1000)
  const clipS = Math.ceil(sampleRate * maxClipSeconds)
  const turnS = Math.ceil(sampleRate * maxTurnSeconds)
  return {
    start(s, seg = s) {
      if (!Number.isSafeInteger(s) || s < 0) throw new TypeError('bad sample')
      if (!speaking) { speaking = true; if (start === null) { start = seg; uStart = s; cutAt = seg } }
      last = s
    },
    end(s) {
      if (!Number.isSafeInteger(s) || s < 0) throw new TypeError('bad sample')
      if (speaking) { speaking = false; last = s }
    },
    advance(s) {
      if (!Number.isSafeInteger(s) || s < 0 || start === null || s < lastAdv) return []
      lastAdv = s
      const acts = [], cur = cutAt ?? start, elapsed = s - uStart
      const silent = !speaking && last !== null && s - last >= silS
      if (elapsed >= turnS) {
        let b = cur; const hard = uStart + turnS
        while (b + clipS < hard) { acts.push({ type: 'cut', startSample: b, endSample: b + clipS, reason: 'max-clip' }); b += clipS }
        acts.push({ type: 'seal', startSample: b, endSample: hard, reason: 'max-turn' })
        acts.push({ type: 'new-turn', startSample: hard })
        start = uStart = cutAt = last = null; speaking = false; return acts
      }
      if (elapsed >= clipS) {
        while (cutAt + clipS <= s) { acts.push({ type: 'cut', startSample: cutAt, endSample: cutAt + clipS, reason: 'max-clip' }); cutAt += clipS }
      }
      if (silent) {
        acts.push({ type: 'seal', startSample: cur, endSample: Math.max(cur, last), reason: 'silence' })
        start = uStart = cutAt = last = null
      }
      return acts
    },
    reset() { speaking = false; start = uStart = cutAt = last = null; lastAdv = -1 },
    snapshot: () => ({ speaking, startSample: start, lastSpeechSample: last, cutAt }),
  }
}

// ---------- 1. Avatar Player + IIFE Bundle ----------

test('b8 avatar player matches oracle across randomized sequences and invariants', () => {
  const rng = createRng(0xA7A70001)
  const singleAsset = {
    idleFrame: 0, waitMinMs: 500, waitMaxMs: 500, playbackRate: 1,
    frames: [{ durationMs: 100 }, { durationMs: 200 }],
    actions: [{ name: 'solo', frames: [0, 1], weight: 1, minLoops: 1, maxLoops: 3 }],
  }
  for (const asset of [AVATAR_ASSET, singleAsset]) {
    let seedA = Math.floor(rng() * 1e9)
    const rngA = createRng(seedA), rngB = createRng(seedA)
    const actual = createAvatarPlayer({ asset, random: rngA })
    const oracle = oracleAvatarPlayer(asset, rngB)
    let now = 0
    let prevAction = null
    for (let step = 0; step < 600; step++) {
      now += pick(rng, [0, 1, 50, 200, 1000, 5000, 50000])
      const op = pick(rng, ['tick', 'tick', 'tick', 'resume', 'pause', 'hold', 'release'])
      const name = op === 'hold' ? pick(rng, [...asset.actions.map(a => a.name), 'nonexistent']) : null
      let got, exp, gotErr = null, expErr = null
      const call = target => {
        if (op === 'tick') return target.tick(now)
        if (op === 'resume') return target.resume(now)
        if (op === 'pause') return target.pause()
        if (op === 'hold') return target.hold(name, now)
        return target.release(now)
      }
      try { got = call(actual) } catch (e) { gotErr = e }
      try { exp = call(oracle) } catch (e) { expErr = e }
      if (gotErr || expErr) {
        assert.ok(gotErr instanceof TypeError && expErr instanceof TypeError)
        continue
      }
      assert.deepEqual(got, exp, `step ${step} op=${op} now=${now}`)
      // Invariants: transitions set dueAt >= now; release() while resting is a no-op keeping existing dueAt
      if (got.phase === 'paused') assert.equal(got.dueAt, null)
      else if (op === 'release' && prevAction?.phase === 'resting') assert.equal(typeof got.dueAt, 'number')
      else assert.ok(typeof got.dueAt === 'number' && got.dueAt >= now)
      if (op === 'tick' && got.phase === 'playing' && prevAction && asset.actions.length > 1) {
        const currentAct = asset.actions.find(a => a.frames.includes(got.frame))
        if (prevAction.phase === 'resting' && currentAct) {
          assert.notEqual(currentAct.name, prevAction.lastName, 'never repeats immediately after rest')
        }
      }
      prevAction = {
        phase: got.phase,
        lastName: got.phase === 'playing' || got.phase === 'holding'
          ? asset.actions.find(a => a.frames.includes(got.frame))?.name ?? prevAction?.lastName
          : prevAction?.lastName,
      }
    }
  }
})

test('b8 avatar player bundles cleanly to pure JS IIFE for JavaScriptCore', () => {
  const bundled = buildSync({
    entryPoints: [join(ROOT, 'core/modules/avatar/algorithms/player.ts')],
    bundle: true, format: 'iife', globalName: 'ChonkyFishAvatar', platform: 'neutral', legalComments: 'none', write: false,
  }).outputFiles[0].text
  assert.ok(bundled.includes('ChonkyFishAvatar'))
  assert.doesNotMatch(bundled, /\binterface\b|\breadonly\b|:\s*AvatarPhase\b/)
  const ctx = vm.createContext({})
  vm.runInContext(bundled, ctx)
  const p = ctx.ChonkyFishAvatar.createAvatarPlayer({ asset: AVATAR_ASSET, random: () => 0 })
  const r = p.resume(10)
  assert.deepEqual({ ...r }, { phase: 'resting', frame: AVATAR_ASSET.idleFrame, dueAt: 2010 })
  assert.deepEqual({ ...p.tick(2009) }, { ...r })
  const next = p.tick(2010)
  assert.equal(next.phase, 'playing')
  assert.equal(next.frame, AVATAR_ASSET.actions[0].frames[0])
})

// ---------- 2. CUA Policy, Registry & Projection ----------

test('b8 cua policy matches oracle across randomized configs, filters, delivery modes, and base64 outputs', () => {
  const rng = createRng(0xC0A00002)
  const rawValues = [null, undefined, [], 42, 'bad', {}, { backend: 'driver' }, { backend: 'sandbox' }, { backend: 'evil' }]
  for (let i = 0; i < 300; i++) {
    const raw = i < rawValues.length ? rawValues[i] : {
      backend: pick(rng, ['driver', 'sandbox', 'other', 123, null]),
      binaryPath: pick(rng, ['', '  /usr/local/bin/cua-driver  ', '/bad\npath', '/bad\0path', '/bad\rpath', 'a'.repeat(1025), 'a'.repeat(1024), 42]),
      deliveryMode: pick(rng, ['background', 'foreground', 'invalid', undefined]),
      codexPolicy: pick(rng, ['auto', 'prefer_cua', 'bogus', null]),
      scopes: pick(rng, [undefined, null, 'bad', {
        work: { enabled: pick(rng, [true, false, 'yes', undefined]), disabledTools: ['click', ' click ', 'click', 'bad tool!', 7, ...Array.from({ length: 135 }, (_, k) => `tool_${k}`)] },
        pet: { enabled: pick(rng, [true, false, undefined]), disabledTools: pick(rng, [null, 'bad', ['kill_app', 'drag', 'a'.repeat(129)]]) },
      }]),
    }
    const cfg = cuaRegistry.normalizeConfig(raw)
    assert.equal(cfg.schema, DEFAULT_CUA_CONFIG.schema)
    assert.ok(['driver', 'sandbox'].includes(cfg.backend))
    assert.ok(['background', 'foreground'].includes(cfg.deliveryMode))
    assert.ok(['auto', 'prefer_cua'].includes(cfg.codexPolicy))
    assert.ok(cfg.binaryPath.length <= DESKTOP.cua.maxBinaryPathChars && !/[\r\n\0]/.test(cfg.binaryPath))
    for (const scope of ['work', 'pet']) {
      const list = cfg.scopes[scope].disabledTools
      assert.ok(list.length <= DESKTOP.cua.maxDisabledTools)
      assert.equal(new Set(list).size, list.length)
      for (const name of list) assert.match(name, /^[a-zA-Z0-9_.:-]{1,128}$/)
    }
    // Idempotence: normalize(normalize(x)) === normalize(x)
    assert.deepEqual(cuaRegistry.normalizeConfig(cfg), cfg)

    // Tool filtering & classify
    const tools = [{ name: 'list_apps' }, { name: 'click' }, { name: 'kill_app' }, { name: 9 }, null]
    for (const scope of ['work', 'pet']) {
      const filtered = cuaRegistry.filterTools(tools, cfg, scope)
      for (const t of filtered) {
        assert.equal(cuaRegistry.isToolEnabled(t.name, cfg, scope), true)
      }
      assert.equal(cuaRegistry.isToolEnabled('   ', cfg, scope), false)
      assert.equal(cuaRegistry.isToolEnabled(null, cfg, scope), false)
    }

    // Delivery mode immutability & rules
    const origArgs = { x: 1, ...(rng() < 0.3 ? { delivery_mode: 'foreground' } : rng() < 0.5 ? { delivery_mode: '   ' } : {}) }
    const snapshotArgs = { ...origArgs }
    const tool = pick(rng, ['click', 'list_apps', 'hotkey', 'unknown', null])
    const mode = pick(rng, ['background', 'foreground', 'other'])
    const applied = cuaRegistry.applyDeliveryMode(tool, origArgs, mode)
    assert.deepEqual(origArgs, snapshotArgs, 'applyDeliveryMode must not mutate input')
    const expectInject = mode === 'background' && typeof tool === 'string' && cuaRegistry.deliveryModeTools.has(tool) &&
      !(typeof origArgs.delivery_mode === 'string' && origArgs.delivery_mode.trim())
    assert.equal(applied.delivery_mode, expectInject ? 'background' : origArgs.delivery_mode)

    // Work attachment precedence
    const provider = pick(rng, ['codex', 'agy', 'claude'])
    const binaryAvailable = rng() < 0.5
    const nativeInventory = rng() < 0.5 ? [{ computer: true, enabled: true }] : [{ computer: true, enabled: false }]
    const decision = cuaRegistry.resolveWorkAttachment({ config: cfg, provider, nativeInventory, binaryAvailable })
    if (!cfg.scopes.work.enabled) assert.deepEqual(decision, { attach: false, reason: 'work_scope_disabled' })
    else if (cfg.backend !== 'driver') assert.deepEqual(decision, { attach: false, reason: 'backend_unsupported' })
    else if (!binaryAvailable) assert.deepEqual(decision, { attach: false, reason: 'binary_unavailable' })
    else if (provider === 'codex' && cfg.codexPolicy === 'auto' && nativeInventory.some(x => x.computer && x.enabled)) {
      assert.deepEqual(decision, { attach: false, reason: 'codex_native_computer' })
    } else assert.deepEqual(decision, { attach: true, reason: 'ready' })
  }

  for (const group of CUA_TOOL_GROUPS) {
    for (const tool of group.tools) assert.equal(classifyCuaTool(tool), group.id)
  }
  assert.equal(classifyCuaTool('some_custom_tool'), 'interaction')

  // Base64 byte estimation with all Unicode whitespace + padding edges + circular object protection
  const base64Samples = [
    '', '=', '==', 'A=', 'A==', 'AB=', 'AB==', '   ', ' = = ', 'A==\n\t ', '\u00a0ABCD\ufeff==',
    'A'.repeat(1024), 'A'.repeat(1024 * 690), Array.from({ length: 200 }, () => 'ABCD').join('\r\n'),
    Array.from({ length: 50 }, (_, k) => (k % 2 ? '\u3000' : '\n') + 'ABCD').join('') + '=',
  ]
  for (const data of base64Samples) {
    const out = cuaRegistry.formatOutput({ content: [{ type: 'image', mimeType: 'image/jpeg', data }] })
    const expectedBytes = oracleBase64Bytes(data)
    const kb = Math.max(1, Math.round(expectedBytes / 1024))
    const expectOmit = expectedBytes > DESKTOP.cua.maxImageBytes
    assert.ok(out.includes(`约 ${kb} KB，image/jpeg`), `data len=${data.length} got=${out}`)
    assert.equal(out.includes('已省略超大桌面截图'), expectOmit)
    if (data.length > 20) assert.ok(!out.includes('ABCDABCD'))
  }
  const circular = { type: 'custom' }
  circular.self = circular
  assert.equal(cuaRegistry.formatOutput({ content: [circular] }), '')
  assert.equal(cuaRegistry.formatOutput({ content: [{ type: 'resource', resource: { text: 'res-ok' } }] }), 'res-ok')
  assert.equal(cuaRegistry.formatOutput({ isError: true, content: [{ type: 'text', text: 'boom' }] }), '桌面操控工具返回错误：\nboom')
  assert.equal(cuaRegistry.formatOutput({ structuredContent: { a: 1 } }), '{\n  "a": 1\n}')
  assert.equal(cuaRegistry.formatOutput('x'.repeat(20), { maxOutputChars: 10 }), 'xxxxxxxxxx\n…（输出过长已截断）')
  assert.equal(cuaRegistry.formatOutput(null), '')
})

test('b8 cua projection handles server prefixes, appId validation, label clipping, and history inheritance', () => {
  const rng = createRng(0xC0A00003)
  const servers = ['chonkyfish_cua', 'cua-driver', 'cua_driver', 'CHONKYFISH_CUA', 'other_mcp']
  for (let i = 0; i < 300; i++) {
    const server = pick(rng, ['', ...servers])
    const toolName = pick(rng, ['click', 'hotkey', 'press_key', 'launch_app', 'custom_op', ''])
    const form = pick(rng, ['plain', 'dunder', 'dot', 'mcp_dunder'])
    const tool = form === 'dunder' ? `${server}__${toolName}`
      : form === 'dot' ? `${server}.${toolName}`
      : form === 'mcp_dunder' ? `mcp__${server}__${toolName}`
      : toolName
    const appIdRaw = pick(rng, ['', 'com.apple.finder', 'no_dot', 'bad space.app', 'a'.repeat(129), 'org.test.app'])
    const labelRaw = pick(rng, ['', '确定', 'a'.repeat(28), 'a'.repeat(29), '汉'.repeat(35)])
    const prev = pick(rng, [undefined, null, { kind: 'web', title: 'Browser', appId: 'com.web' }, { kind: 'computer', title: 'Prev', appId: 'com.prev.app' }])
    const args = {
      ...(rng() < 0.5 ? { bundle_id: appIdRaw } : {}),
      ...(rng() < 0.5 ? { app_name: pick(rng, ['', 'Safari', '  ']) } : {}),
      ...(toolName === 'hotkey' ? { keys: pick(rng, [['cmd', ' ', 'c'], 'ctrl+s', null]) } : { key: 'Enter', label: labelRaw }),
    }
    const res = cuaRegistry.projectCall({ server: form === 'plain' ? server : '', tool, arguments: args }, prev)
    const serverCandidate = (form === 'plain' ? server : tool.replace(/^mcp__/, '').split(form === 'dot' ? '.' : '__')[0]).trim().toLowerCase()
    const isCua = ['chonkyfish_cua', 'cua-driver', 'cua_driver'].includes(serverCandidate)
    if (!isCua) {
      assert.equal(res, undefined)
      continue
    }
    assert.equal(res.kind, 'computer')
    if (res.appId !== undefined) {
      assert.ok(res.appId.includes('.') && res.appId.length <= DESKTOP.work.maxAppIdentifierChars)
      assert.match(res.appId, /^[A-Za-z0-9._-]+$/)
    }
    if (toolName === 'click' && labelRaw.length > 28) assert.ok(res.summary.includes('…」'))
    if (prev?.kind === 'web' && !args.app_name?.trim()) assert.equal(res.title, '桌面操控')
  }
  assert.equal(cuaRegistry.isCuaServer('  CUA-DRIVER  '), true)
  assert.equal(cuaRegistry.isCuaServer(''), false)
  assert.equal(cuaRegistry.isCuaServer(null), false)
})

// ---------- 3. Issues Core ----------

test('b8 issues validators match spec including astral code points, surrogates, controls, and Unicode whitespace', () => {
  const rng = createRng(0x1550E004)
  const maxT = DESKTOP.work.maxTitleChars
  assert.equal(issueTitle('😀'.repeat(maxT)), '😀'.repeat(maxT), 'astral emoji counts as 1 code point')
  assert.equal(issueTitle('😀'.repeat(maxT + 1)), null)
  assert.equal(issueTitle('a'.repeat(maxT * 2 + 1)), null)
  assert.equal(issueTitle('  标题  '), '标题')
  assert.equal(issueTitle('   '), null)
  assert.equal(issueTitle('\ud800bad'), null, 'lone surrogate rejected')
  for (const ch of ['\x00', '\x07', '\x1f', '\x7f', '\x80', '\x9f', '\u2028', '\u2029']) {
    assert.equal(issueTitle(`a${ch}b`), null)
  }
  assert.equal(issueTitle(123), null)

  assert.equal(publicationError({ linkedId: 1, issueId: 1, completed: true }), undefined)
  assert.equal(publicationError({ linkedId: 1, issueId: 1, completed: { 1: 1 } }), undefined)
  assert.ok(publicationError({ linkedId: 0, issueId: 0, completed: true }), 'falsy linkedId rejected')
  assert.ok(publicationError({ linkedId: 1, issueId: 2, completed: true }))
  assert.ok(publicationError({ linkedId: 1, issueId: 1, completed: false }))

  assert.equal(canAppendNote(DESKTOP.work.issues.maxNotes - 1), true)
  assert.equal(canAppendNote(DESKTOP.work.issues.maxNotes), false)

  for (let i = 0; i < 400; i++) {
    const len = randInt(rng, 0, 20)
    let txt = ''
    for (let j = 0; j < len; j++) {
      txt += rng() < 0.35 ? pick(rng, ALL_WS_CHARS) : pick(rng, ['a', '鱼', '😀', '1', '\0'])
    }
    if (rng() < 0.08) txt += '\ud800'
    const start = pick(rng, [-1, 0, 5, 1.5, NaN, Number.MAX_SAFE_INTEGER])
    const foldedLen = txt.replace(/\s+/g, ' ').length
    const end = rng() < 0.7 ? start + foldedLen : start + foldedLen + pick(rng, [-1, 1])
    const prefix = rng() < 0.1 ? 'p'.repeat(DESKTOP.work.composer.citationContextChars + 1) : 'p'
    const suffix = rng() < 0.1 ? 's\0' : 's'
    const sel = { text: txt, start, end, prefix, suffix }
    const expected = [txt, prefix, suffix].every(v => typeof v === 'string' && v.isWellFormed() && !v.includes('\0')) &&
      Boolean(txt.trim()) && txt.length <= DESKTOP.work.composer.citationTextChars &&
      prefix.length <= DESKTOP.work.composer.citationContextChars &&
      suffix.length <= DESKTOP.work.composer.citationContextChars &&
      Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) &&
      end - start === foldedLen
    assert.equal(validIssueSelection(sel), expected, `i=${i} sel=${JSON.stringify(sel)}`)
  }
  assert.equal(validIssueSelection(null), false)
  assert.equal(validIssueSelection({}), false)
})

// ---------- 4. Voice Config, Turns & Speech-Text ----------

test('b8 voice config matches rules across randomized valid and invalid payloads', () => {
  const rng = createRng(0xC09F0005)
  assert.throws(() => validateVoiceConfig(null), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig([]), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig({ version: 2 }), { code: 'VOICE_CONFIG_UNSUPPORTED' })
  assert.throws(() => validateVoiceConfig({ version: 1, tts: [] }), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig({ version: 1, replyAudioEnabled: 'true' }), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig({ version: 1, tts: { voiceId: 'x'.repeat(201) } }), { code: 'VOICE_CONFIG_INVALID' })
  assert.equal(validateVoiceConfig({ version: 1, tts: { voiceId: 'x'.repeat(200) } }).tts.voiceId.length, 200)
  assert.throws(() => validateVoiceConfig({ version: 1, tts: { rate: 1.5 } }), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig({ version: 1, tts: { rate: -11 } }), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig({ version: 1, tts: { rate: 11 } }), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig({ version: 1, tts: { credentialRef: 'OTHER' } }), { code: 'VOICE_CONFIG_INVALID' })
  assert.throws(() => validateVoiceConfig({ version: 1, tts: { workspaceId: 'ab' } }), { code: 'VOICE_CONFIG_INVALID' })
  assert.equal(validateVoiceConfig({ version: 1, tts: { workspaceId: 'a_b' } }).tts.workspaceId, 'a_b')

  for (let i = 0; i < 200; i++) {
    const endSilenceMs = pick(rng, [...VOICE_LIMITS.silenceChoicesMs, 500, '800', undefined])
    const duplexPreference = pick(rng, ['headphones', 'speaker-turn-taking', 'speaker-duplex', 'bad', undefined])
    const providerId = pick(rng, ['windows-system-speech', 'aliyun-qwen-tts', 'bad', undefined])
    const region = pick(rng, ['cn-beijing', 'ap-southeast-1', 'us-east-1', undefined])
    const modelId = pick(rng, ['qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-plus', 'bad', undefined])
    const rate = pick(rng, [-10, 0, 10, 1.2, 12, '0', undefined])
    const payload = { version: 1, endSilenceMs, duplexPreference, tts: { providerId, region, modelId, rate } }
    const ok = (endSilenceMs === undefined || VOICE_LIMITS.silenceChoicesMs.includes(endSilenceMs)) &&
      (duplexPreference === undefined || ['headphones', 'speaker-turn-taking', 'speaker-duplex'].includes(duplexPreference)) &&
      (providerId === undefined || ['windows-system-speech', 'aliyun-qwen-tts'].includes(providerId)) &&
      (region === undefined || ['cn-beijing', 'ap-southeast-1'].includes(region)) &&
      (modelId === undefined || ['qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-plus'].includes(modelId)) &&
      (rate === undefined || (Number.isInteger(rate) && rate >= -10 && rate <= 10))
    if (ok) {
      const normalized = validateVoiceConfig(payload)
      assert.deepEqual(validateVoiceConfig(normalized), normalized)
    } else {
      assert.throws(() => validateVoiceConfig(payload), { code: 'VOICE_CONFIG_INVALID' })
    }
  }
  assert.equal(validateVoiceConfig({ version: 1 }).endSilenceMs, DEFAULT_VOICE_CONFIG.endSilenceMs)
})

test('b8 turn splitter matches oracle and enforces clip/turn caps and monotonicity', () => {
  const rng = createRng(0x70940006)
  assert.throws(() => createTurnState({ sampleRate: 0 }), TypeError)
  assert.throws(() => createTurnState({ endSilenceMs: 999 }), RangeError)
  assert.throws(() => createTurnState({ maxClipSeconds: 0 }), RangeError)
  for (let trial = 0; trial < 40; trial++) {
    const opts = {
      sampleRate: pick(rng, [8000, 16000, 24000]),
      endSilenceMs: pick(rng, [800, 1200, 1800]),
      maxClipSeconds: pick(rng, [1, 2, 15]),
      maxTurnSeconds: pick(rng, [5, 10, 90]),
    }
    const maxClipSamples = Math.ceil(opts.sampleRate * opts.maxClipSeconds)
    const actual = createTurnState(opts)
    const oracle = oracleTurnState(opts)
    let cursor = 0
    for (let step = 0; step < 120; step++) {
      const op = pick(rng, ['start', 'end', 'advance', 'advance', 'advance', 'reset'])
      const delta = pick(rng, [-500, 0, 1, Math.ceil(opts.sampleRate * 0.8), maxClipSamples, maxClipSamples * 3])
      const sample = Math.max(0, cursor + delta)
      if (op !== 'reset' && delta > 0) cursor = sample
      const seg = op === 'start' ? Math.max(0, sample - pick(rng, [0, 400, 4800])) : 0
      const run = t => {
        if (op === 'start') return t.start(sample, seg)
        if (op === 'end') return t.end(sample)
        if (op === 'advance') return t.advance(sample)
        t.reset(); cursor = 0; return undefined
      }
      const got = run(actual), exp = run(oracle)
      assert.deepEqual(got, exp, `trial=${trial} step=${step} op=${op} s=${sample}`)
      assert.deepEqual(actual.snapshot(), oracle.snapshot())
      if (Array.isArray(got)) {
        for (const a of got) {
          if (a.type === 'cut') assert.ok(a.endSample - a.startSample <= maxClipSamples && a.endSample > a.startSample)
          if (a.type === 'seal') assert.ok(a.endSample >= a.startSample)
        }
        const cuts = got.filter(a => a.type === 'cut')
        for (let k = 1; k < cuts.length; k++) assert.equal(cuts[k].startSample, cuts[k - 1].endSample)
      }
    }
  }
})

test('b8 speech-text matches naive oracle char-for-char across randomized markdown, tags, fences, quotes, links, and hidden blocks', () => {
  const rng = createRng(0x59EEC007)
  const tokens = [
    '你好', '世界', ' ', '  ', '\n', '\n\n', '```js\n', '```\n', '~~~\n', '`', '``',
    '> ', '# ', '- ', '1. ', '[happy]', '[sad]', '[unknown]', '[HAPPY]', '[a-1_b]',
    '[link](https://example.com)', '![happy](https://img.example/a.png)',
    '<think>secret [happy]</think>', '<|analysis|>hidden<|end|>',
    '**粗体**', '__下划线__', '*斜*', '_斜_', '|', 'https://example.com/a',
  ]
  const tagChoices = [[], ['happy'], ['happy', 'sad', 'a-1_b'], ['HAPPY']]
  for (let i = 0; i < 400; i++) {
    const n = randInt(rng, 0, 22)
    let input = ''
    for (let j = 0; j < n; j++) input += pick(rng, tokens)
    const allowedTags = pick(rng, tagChoices)
    const maxChars = pick(rng, [Infinity, 0, 10, 50, 800])
    assert.deepEqual(
      parseSpeechReply(input, { allowedTags, maxChars }),
      oracleParseSpeech(input, { allowedTags, maxChars }),
      `i=${i} allowed=${JSON.stringify(allowedTags)} input=${JSON.stringify(input)}`,
    )
  }
  assert.equal(messageText('  hi  '), '  hi  ')
  assert.equal(messageText([{ type: 'text', text: 'a' }, { type: 'image', text: 'no' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(messageText(null), '')
  assert.equal(messageText({ type: 'text', text: 'not-array' }), '')
})

// ---------- 5. Voice Service Historical Counterexamples & Properties ----------

function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}
const delay = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
async function settle(n = 12) { for (let i = 0; i < n; i++) { await Promise.resolve(); await delay(0) } }

function makeVoiceFixture(overrides = {}) {
  let id = 0, now = 0, seq = 0, follow, onCapture, submitted = [], abandoned = []
  let played = 0, stopCount = 0, captureStarts = 0, releasedConv = 0
  const timers = new Map()
  const audio = createMemoryAudioStore()
  const capture = {
    inspect: async () => ({ available: true }),
    start: async args => { captureStarts++; onCapture = args.onEvent },
    cut: ({ startSample, endSample }) => audio.putClip(new Int16Array(endSample - startSample)),
    setTurnActive: async () => {},
    gate: async v => { capture.gated = Boolean(v) },
    stop: async () => { stopCount++ },
    release: async () => {},
    ...overrides.capture,
  }
  const recognition = {
    inspect: async () => ({ available: true, selection: { providerId: 'f', language: 'zh' } }),
    transcribe: async () => ({ text: `msg-${++seq}` }),
    ...overrides.recognition,
  }
  const conversation = {
    inspect: async () => ({ available: true, valid: true }),
    retain: async () => {},
    release: async () => { releasedConv++ },
    prepareSubmission: async ({ inputId }) => ({ submissionId: `sub-${++id}-${inputId}` }),
    abandonSubmission: async payload => { abandoned.push(payload); return true },
    submit: async payload => { submitted.push(payload); return { accepted: true, evidence: 'ok' } },
    inspectAdmission: async () => ({ status: 'unknown' }),
    follow: async (_ref, opts) => { follow = opts.onBatch; return () => {} },
    ...overrides.conversation,
  }
  const synthesis = {
    inspect: async () => ({ available: true }),
    async *synthesizeReply() {
      yield { type: 'audio', data: new Uint8Array(64), format: { codec: 'pcm_s16le', sampleRate: 24000, channels: 1 } }
      yield { type: 'complete' }
    },
    ...overrides.synthesis,
  }
  const playback = {
    inspect: async () => ({ available: true }),
    openStream: opts => {
      let res, rej
      const finished = new Promise((a, b) => { res = a; rej = b })
      return {
        append: async () => {},
        endInput() { played++; opts.onStarted?.(); res({ ended: true }) },
        finished,
      }
    },
    stop: async () => {},
    release: async () => {},
    ...overrides.playback,
  }
  const ownership = {
    acquire: async () => ({ valid: true, leaseMs: 15000 }),
    renew: async () => ({ valid: true, leaseMs: 15000 }),
    release: async () => {},
    ...overrides.ownership,
  }
  const clock = {
    monoNow: () => now,
    schedule(fn, ms) { const h = { fn, ms, cancelled: false }; timers.set(h, h); return h },
    cancel(h) { if (h) h.cancelled = true },
  }
  const service = createVoiceService({
    capture, recognition, conversation, synthesis, playback, ownership, audio, clock,
    ids: { createId: kind => `${kind}-${++id}` },
    config: overrides.config,
  })
  let sOff = 0
  const speak = async () => {
    const st = sOff + 10000, en = st + 1200
    onCapture({ type: 'speech-start', sampleIndex: st })
    onCapture({ type: 'speech-end', sampleIndex: en })
    onCapture({ type: 'samples', sampleIndex: en + 19200 })
    sOff += 30000
    await settle()
  }
  const advance = async ms => {
    now += ms
    for (const h of [...timers.keys()]) {
      if (!h.cancelled && h.ms <= ms) { timers.delete(h); await h.fn() }
    }
    await settle()
  }
  return {
    service, audio, capture, timers, submitted, abandoned, speak, advance,
    emit: events => follow({ streamGeneration: 1, cursor: `c-${seq++}`, reset: false, events }),
    get played() { return played },
    get stopCount() { return stopCount },
    get captureStarts() { return captureStarts },
    get releasedConv() { return releasedConv },
  }
}

const REF = Object.freeze({ runtimeId: 'rt', conversationId: 'chat-1', bindingRevision: 'b1' })

test('b8 voice service historical counterexamples: late prepare/submit, snapshot isolation, owned-task provenance, bad reply events', async () => {
  // H1 & H2: late prepare abandoned after timeout; snapshot mutation cannot corrupt service state
  const prepGate = deferred()
  const f = makeVoiceFixture({
    conversation: {
      prepareSubmission: () => prepGate.promise,
      abandonSubmission: async payload => { f.abandoned.push(payload); return true },
    },
    config: { version: 1, duplexPreference: 'headphones' },
  })
  await f.service.start(REF, { unlockResult: { ready: true } })
  const snap = f.service.getSnapshot()
  snap.call.status = 'corrupted'
  snap.inputs.push({ inputId: 'fake' })
  assert.equal(f.service.getSnapshot().call.status, 'connected', 'snapshot mutation must not leak into internal state')
  assert.equal(f.service.getSnapshot().inputs.length, 0)
  await f.speak()
  await f.advance(30000)
  prepGate.resolve({ submissionId: 'late-prep-id' })
  await settle()
  assert.equal(f.submitted.length, 0)
  assert.equal(f.abandoned[0]?.submissionId, 'late-prep-id')

  // Malformed reply.message events (bad seq, wrong sessionId, interrupted) and invalid owned-task events are ignored
  f.emit([
    { type: 'input.consumed', submissionId: 'chonkyfish-task-notice:bad', conversationTurnId: 't-bad', taskId: 'k', taskVersion: 0, sourceInputId: 'i', origin: 'owned-task' },
    { type: 'reply.message', replyId: 'r-bad-seq', conversationTurnId: 't1', text: 'no', origin: 'local', source: { sessionId: REF.conversationId, seq: -1 }, surfaceRevision: '1' },
    { type: 'reply.message', replyId: 'r-bad-sess', conversationTurnId: 't1', text: 'no', origin: 'local', source: { sessionId: 'other', seq: 1 }, surfaceRevision: '1' },
    { type: 'reply.message', replyId: 'r-int', conversationTurnId: 't1', text: 'no', origin: 'local', interrupted: true, source: { sessionId: REF.conversationId, seq: 1 }, surfaceRevision: '1' },
    { type: 'reply.message', replyId: 'r-bad-task', conversationTurnId: 't-bad', text: 'no', origin: 'owned-task', submissionIds: ['chonkyfish-task-notice:bad'], source: { sessionId: REF.conversationId, seq: 2 }, surfaceRevision: '1' },
  ])
  await settle()
  assert.equal(f.played, 0)
  await f.service.dispose()
})

test('b8 voice service randomized sequence preserves unresolved <= 8, no duplicate submit on unknown, and clean dispose', async () => {
  const rng = createRng(0x5EEDB808)
  const submitIds = new Set()
  let duplicateSubmit = false
  const f = makeVoiceFixture({
    conversation: {
      submit: async payload => {
        if (submitIds.has(payload.inputId)) duplicateSubmit = true
        submitIds.add(payload.inputId)
        f.submitted.push(payload)
        const r = rng()
        if (r < 0.35) return { accepted: true, evidence: 'ok' }
        if (r < 0.7) return { accepted: false, outcome: 'unknown', code: 'NET' }
        return { accepted: false, rejected: true, outcome: 'not_applied', code: 'REJ' }
      },
    },
    config: { version: 1, duplexPreference: 'speaker-duplex' },
  })
  await f.service.start(REF, { unlockResult: { ready: true } })
  for (let step = 0; step < 60; step++) {
    const s = f.service.getSnapshot()
    assert.ok(s.queue.unresolved <= VOICE_LIMITS.unresolvedInputs)
    const op = pick(rng, ['speak', 'speak', 'retryUnknown', 'discard', 'mute', 'unmute', 'restart'])
    if (op === 'speak') {
      if (s.call.status !== 'connected') await f.service.start({ ...REF, bindingRevision: `b-${step}` }, { unlockResult: { ready: true } })
      else await f.speak()
    } else if (op === 'retryUnknown') {
      const u = s.inputs.find(x => x.admission === 'unknown')
      if (u) await f.service.retryUnknown(u.inputId)
    } else if (op === 'discard') {
      const d = s.inputs.find(x => x.localDisposition !== 'abandoned' && !['accepted', 'discarded'].includes(x.admission))
      if (d) await f.service.discardInput(d.inputId)
    } else if (op === 'mute') {
      await f.service.mute()
    } else if (op === 'unmute') {
      await f.service.unmute()
    } else {
      await f.service.hangup({ abandonPending: true })
      await f.service.start({ ...REF, bindingRevision: `r-${step}` }, { unlockResult: { ready: true } })
    }
  }
  assert.equal(duplicateSubmit, false, 'same inputId must never be submitted twice')
  await f.service.dispose()
})
