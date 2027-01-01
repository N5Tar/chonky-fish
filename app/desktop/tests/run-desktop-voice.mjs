/**
 * 桌面版阶段二独立语音测试（离线、无真实麦克风、无安装版启动）：
 *   node app/desktop/tests/run-desktop-voice.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { DEFAULT_VOICE_CONFIG, VOICE_LIMITS } from '../../../core/modules/voice/index.ts'
import { buildVoiceBundle } from '../voice-bundle.ts'
import { createNativeVoiceBridge } from '../voice/native-bridge.ts'
import { createNativeSpeechAdapter } from '../voice/native-speech.ts'
import { createDesktopConversation } from '../voice/conversation.ts'
import { createDesktopVoiceController } from '../voice/bootstrap.ts'
import { install as installVoiceModule } from '../modules/voice.ts'
import { createMemoryAudioStore } from '../../shared/audio/index.ts'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log('ok', name)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.error('FAIL', name)
    console.error(error)
  }
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error('waitFor timed out')
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeFakeClock() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  const flush = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve()
  }
  return {
    get now() { return now },
    pendingCount: () => timers.size,
    monoNow: () => now,
    schedule(fn, delay = 0) {
      const id = nextId++
      timers.set(id, { id, at: now + Math.max(0, Number(delay) || 0), fn })
      return id
    },
    cancel(id) { timers.delete(id) },
    async advance(ms) {
      const target = now + ms
      while (true) {
        let next = null
        for (const entry of timers.values()) {
          if (entry.at <= target && (!next || entry.at < next.at || (entry.at === next.at && entry.id < next.id))) {
            next = entry
          }
        }
        if (!next) break
        timers.delete(next.id)
        now = next.at
        next.fn()
        await flush()
      }
      now = target
      await flush()
    },
  }
}

function loadVoiceBundle(refresh) {
  const code = buildVoiceBundle({ refresh })
  const sandbox = {
    console, setTimeout, clearTimeout, URL, URLSearchParams, Promise, Error, Set, Map, Array, Object, JSON, Math, Date, RegExp, Number, String, Boolean,
    AbortController, TextEncoder, TextDecoder,
    location: { href: 'http://127.0.0.1:12345/page?view=chat' },
    fetch: () => Promise.resolve({ ok: true, json: async () => ({ ok: true }) }),
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'voice-bundle.js' })
  return { code, bundle: sandbox.ChonkyFishVoiceBundle }
}

function makeFakeWav(durationSamples = 160, sampleRate = 16000) {
  const dataBytes = durationSamples * 2
  const buf = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buf)
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i)) }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, dataBytes, true)
  return new Uint8Array(buf)
}

function makeMockPlayback() {
  const events = []
  let active = null, unlocked = false, unlockCalls = 0, releaseCalls = 0, stopCalls = 0
  const settleActive = (type, stopped) => {
    const run = active
    if (!run || run.stopped) return false
    active = null
    if (stopped) run.stopped = true
    if (type) events.push({ type })
    run.resolveFinished(stopped ? { stopped: true } : { ended: true })
    return true
  }
  return {
    events,
    get unlocked() { return unlocked },
    get unlockCalls() { return unlockCalls },
    get releaseCalls() { return releaseCalls },
    get stopCalls() { return stopCalls },
    get playing() { return Boolean(active) },
    inspect: () => ({ available: true, unlocked, playing: Boolean(active), sampleRate: 16000 }),
    async unlock() {
      unlockCalls += 1
      unlocked = true
      events.push({ type: 'unlock' })
      return { ready: true, sampleRate: 16000 }
    },
    openStream({ format, onStarted }) {
      let resolveFinished
      const finished = new Promise(resolve => { resolveFinished = resolve })
      const run = { format, chunks: [], ended: false, stopped: false, resolveFinished, onStarted }
      active = run
      events.push({ type: 'open', format })
      return {
        async append(data) {
          if (run.stopped) return
          run.chunks.push(data)
          events.push({ type: 'append', bytes: data.byteLength })
          try { onStarted?.() } catch {}
        },
        endInput() { if (!run.stopped) run.ended = true },
        finished,
        finishNatural() { if (active === run) settleActive('ended', false) },
      }
    },
    finishActive: () => settleActive('ended', false),
    stop({ reason } = {}) { stopCalls += 1; events.push({ type: 'stop', reason }); settleActive(null, true) },
    async release() { releaseCalls += 1; events.push({ type: 'release' }); settleActive(null, true); unlocked = false },
  }
}

function makeMockBridge({ available = true, language = 'zh-CN', backend = 'mock-native', speakerProtected, onStart, onStop } = {}) {
  const listeners = new Set()
  const calls = []
  let activeCallId = null
  return {
    available,
    kind: backend,
    calls,
    get activeCallId() { return activeCallId },
    async inspect() {
      calls.push({ op: 'inspect' })
      return available
        ? { available: true, language, backend }
        : { available: false, reason: 'VOICE_RECOGNITION_UNAVAILABLE', backend, message: '未安装语音语言包' }
    },
    async start({ callId, endSilenceMs, requireSpeaker }) {
      calls.push({ op: 'start', callId, endSilenceMs, ...(requireSpeaker === true ? { requireSpeaker } : {}) })
      if (onStart) {
        const res = await onStart({ callId, endSilenceMs, requireSpeaker })
        activeCallId = callId
        return { ok: true, language, backend, ...(speakerProtected === undefined ? {} : { speakerProtected }), ...res }
      }
      if (!available) throw Object.assign(new Error('未安装语音语言包'), { code: 'VOICE_RECOGNITION_UNAVAILABLE' })
      activeCallId = callId
      return { ok: true, language, backend, ...(speakerProtected === undefined ? {} : { speakerProtected }) }
    },
    async stop({ callId }) {
      calls.push({ op: 'stop', callId })
      if (onStop) await onStop({ callId })
      if (!callId || callId === activeCallId) activeCallId = null
      return { ok: true }
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(event) { for (const fn of [...listeners]) fn({ type: 'companion.voice', ...event }) },
    dispose() { activeCallId = null; listeners.clear() },
  }
}

function makeMockChat({ sessionId = DESKTOP.sessionId, epoch = 'epoch-1', initialMessages = [] } = {}) {
  let currentEpoch = epoch
  let messages = initialMessages.map(m => ({ ...m }))
  let running = false
  let seq = initialMessages.reduce((m, item) => Math.max(m, (item.sourceRef?.seq ?? -1) + 1), 0)
  const sent = []
  const listeners = new Set()
  const notify = () => { for (const fn of [...listeners]) fn() }
  const upsertFish = (row, nextRunning) => {
    const idx = messages.findIndex(m => m.id === row.id)
    if (idx >= 0) messages[idx] = row
    else messages.push(row)
    running = nextRunning
    notify()
  }
  return {
    sent,
    getSessionId: () => sessionId,
    getEpoch: () => currentEpoch,
    getMessages: () => messages.slice(),
    isRunning: () => running,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async send(text) {
      sent.push(text)
      running = true
      messages.push({ id: `u-${sent.length}`, role: 'user', text, time: '12:00' })
      notify()
    },
    streamFish(id, text) { upsertFish({ id, role: 'fish', text, time: '12:00', streaming: true }, true) },
    finishFish(id, text, customSourceRef) {
      const sourceRef = customSourceRef === undefined ? { sessionId, seq: seq++ } : customSourceRef
      upsertFish({ id, role: 'fish', text, time: '12:00', streaming: false, ...(sourceRef ? { sourceRef } : {}) }, false)
      return sourceRef
    },
    pushTypedUser(id, text) { running = true; messages.push({ id, role: 'user', text, time: '12:01' }); notify() },
    reset(nextEpoch = `epoch-${Date.now()}-${Math.random().toString(16).slice(2)}`) {
      currentEpoch = nextEpoch; messages = []; running = false; notify()
    },
    setRunning(value) { running = Boolean(value); notify() },
  }
}

function makeMockHostFetcher({ serviceGeneration = 'svc-gen-1', duplexPreference = 'speaker-duplex', fgAvailable = false, onSynth, onInterrupt } = {}) {
  const requests = [], synthCalls = [], sources = new Map()
  let leaseGeneration = null
  const wavBytes = makeFakeWav()
  const wavBase64 = Buffer.from(wavBytes).toString('base64')
  const tts = { providerId: 'windows-system-speech', voiceId: null, rate: 0, credentialRef: null, region: 'cn-beijing', workspaceId: '', modelId: 'qwen-audio-3.1-tts-flash' }
  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  const sseRes = events => {
    const payload = new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''))
    let sent = false
    return {
      ok: true, status: 200,
      headers: { get: () => 'text/event-stream; charset=utf-8' },
      body: {
        getReader: () => ({
          async read() { return sent ? { done: true, value: undefined } : (sent = true, { done: false, value: payload }) },
          async cancel() {},
          releaseLock() {},
        }),
      },
    }
  }
  const routes = {
    [ROUTES.voiceCapabilities]: () => jsonRes(200, {
      ok: true, contractVersion: 1, host: { os: 'win32', arch: 'x64', local: true },
      synthesis: { supported: true, providerId: 'windows-system-speech', modelId: null, voiceId: null, voices: [] },
      ownership: { available: !leaseGeneration, serviceGeneration, leaseMs: 15000, renewMs: 5000 },
      assets: { endpoint: ROUTES.voiceAssets },
    }),
    [ROUTES.voiceSettings]: () => jsonRes(200, {
      ok: true,
      data: {
        version: 1, tts, credentialConfigured: true,
        capabilities: { providerId: 'windows-system-speech', audioOutput: 'complete', emotionSupported: false, emotionTags: [], stream: false },
      },
    }),
    [ROUTES.config]: () => jsonRes(200, {
      ok: true, configRevision: 'a'.repeat(64),
      config: { voice: { version: 1, endSilenceMs: 1200, replyAudioEnabled: true, duplexPreference, tts } },
    }),
    [ROUTES.voiceCalls]: body => {
      if (body.action === 'release') { leaseGeneration = null; return jsonRes(200, { ok: true, data: { released: true, serviceGeneration } }) }
      if (body.action === 'acquire') leaseGeneration = `lease-${requests.length}`
      return jsonRes(200, { ok: true, data: { serviceGeneration, leaseGeneration, expiresInMs: 15000 } })
    },
    [ROUTES.voiceSources]: body => {
      if (body.action === 'release') { sources.delete(body.submissionId); return jsonRes(200, { ok: true, data: { released: true } }) }
      sources.set(body.submissionId, body)
      return jsonRes(200, { ok: true, data: { registered: true } })
    },
    [ROUTES.voiceForeground]: body => {
      if (body.action === 'inspect') {
        return jsonRes(200, {
          ok: true,
          data: fgAvailable
            ? { available: true, valid: true, running: true, expected: { conversationTurnId: 't1', responseId: 'r1', stepId: '1:1' } }
            : { available: false, valid: true, reason: 'unavailable', running: false },
        })
      }
      if (body.action === 'interrupt') {
        onInterrupt?.(body)
        return jsonRes(200, { ok: true, data: { status: 'applied', interruptionId: body.interruptionId } })
      }
      return jsonRes(200, { ok: true, data: { status: 'unavailable' } })
    },
    [ROUTES.voiceSynthesis]: body => {
      synthCalls.push(body); onSynth?.(body)
      return sseRes([
        { type: 'audio', data: wavBase64, format: { codec: 'wav', sampleRate: 16000, channels: 1 } },
        { type: 'complete', receipt: { bytes: wavBytes.byteLength, durationMs: 10 } },
      ])
    },
    [ROUTES.voiceCancel]: () => jsonRes(200, { ok: true, data: { cancelled: true } }),
  }
  const fetcher = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null
    requests.push({ url, method: options.method || 'GET', body })
    return routes[url] ? routes[url](body) : jsonRes(404, { ok: false, error: { code: 'NOT_FOUND' } })
  }
  return { fetcher, requests, synthCalls, sources, get leaseActive() { return Boolean(leaseGeneration) } }
}

async function withVoiceCtrl({ chatOpts, bridgeOpts, hostOpts, clock, wrapFetcher, createCtrl = createDesktopVoiceController } = {}, fn) {
  const chat = makeMockChat(chatOpts)
  const bridge = makeMockBridge(bridgeOpts)
  const playback = makeMockPlayback()
  const host = makeMockHostFetcher(hostOpts)
  const fetcher = wrapFetcher ? wrapFetcher(host.fetcher) : host.fetcher
  const ctrl = createCtrl({ chat, routes: ROUTES, bridge, fetcher, playback, ...(clock ? { clock } : {}) })
  try { return await fn({ chat, bridge, playback, host, ctrl }) } finally { await ctrl.dispose() }
}

function makeVoiceHostFixture(dir, { tts, limits = {}, logger = console } = {}) {
  const registeredRoutes = new Map()
  const eventListeners = new Map()
  const entries = []
  let running = false, stopCalls = 0
  const emitRuntime = (event, ...args) => { for (const fn of eventListeners.get(event) || []) fn(...args) }
  const runtime = {
    sessionId: DESKTOP.sessionId,
    routes: {
      register({ path, handler }) { registeredRoutes.set(path, handler); return () => registeredRoutes.delete(path) },
    },
    isRunning: () => running,
    stop() { stopCalls += 1; running = false; emitRuntime('turn/end') },
    getEntries: () => entries,
    on(event, fn) {
      if (!eventListeners.has(event)) eventListeners.set(event, new Set())
      eventListeners.get(event).add(fn)
      return () => eventListeners.get(event)?.delete(fn)
    },
  }
  const resources = {
    home: dir, routes: ROUTES, paths: {},
    limits: { voiceSourceBodyBytes: 65536, voiceSourceTextChars: 4000, voiceControlBodyBytes: 65536, voiceSynthesisBodyBytes: 65536, voiceTextChars: 4000, voicePreviewTextChars: 400, ...limits },
    getConfig: () => ({ voice: null }),
    updateConfig: async patch => patch,
    configRevision: () => 'b'.repeat(64),
  }
  const ctx = { connection: { requestRejection: () => undefined }, webServer: runtime.routes, logger }
  const mod = installVoiceModule(runtime, { resources, ctx, ready: Promise.resolve(), ...(tts ? { tts } : {}) })
  return {
    registeredRoutes, eventListeners, entries, runtime, resources, mod, emitRuntime,
    isRunning: () => running,
    setRunning: value => { running = value },
    getStopCalls: () => stopCalls,
  }
}

const postJson = async (url, body) => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { res, json: await res.json() }
}

await test('buildVoiceBundle 生成 ChonkyFishVoiceBundle 且包含两个导出并可在隔离 VM 加载', () => {
  const { code, bundle } = loadVoiceBundle(true)
  for (const name of ['ChonkyFishVoiceBundle', 'createVoiceComposerControl', 'createDesktopVoiceController']) {
    assert.equal(code.includes(name), true)
  }
  assert.equal(typeof bundle?.createVoiceComposerControl, 'function')
  assert.equal(typeof bundle?.createDesktopVoiceController, 'function')
})

await test('native-bridge 支持 WebView2、WebKit、无桥回退与销毁', async () => {
  const none = createNativeVoiceBridge({ windowRef: {} })
  assert.equal(none.available, false)
  assert.equal(none.kind, 'none')
  assert.equal((await none.inspect()).available, false)
  await assert.rejects(() => none.start({ callId: 'c1' }), err => err.code === 'VOICE_RECOGNITION_UNAVAILABLE')

  // WebView2 模拟
  const wvListeners = new Set()
  const wvBridge = createNativeVoiceBridge({
    windowRef: {
      chrome: {
        webview: {
          postMessage(msg) {
            const reply = msg.action === 'inspect'
              ? { type: 'companion.voice', event: 'status', requestId: msg.requestId, available: true, language: 'zh-CN', backend: 'windows-system-speech' }
              : { type: 'companion.voice', event: msg.action === 'start' ? 'started' : 'stopped', requestId: msg.requestId, callId: msg.callId, ok: true, ...(msg.action === 'start' ? { language: 'zh-CN' } : {}) }
            queueMicrotask(() => { for (const fn of wvListeners) fn({ data: reply }) })
          },
          addEventListener(type, fn) { if (type === 'message') wvListeners.add(fn) },
          removeEventListener(type, fn) { if (type === 'message') wvListeners.delete(fn) },
        },
      },
    },
  })
  assert.equal(wvBridge.available, true)
  assert.equal(wvBridge.kind, 'webview2')
  const received = []
  wvBridge.subscribe(e => received.push(e))
  assert.equal((await wvBridge.inspect()).available, true)
  await wvBridge.start({ callId: 'wv-call-1', endSilenceMs: 1200 })
  for (const fn of wvListeners) fn({ data: { type: 'companion.voice', event: 'utterance', callId: 'wv-call-1', text: '测试' } })
  assert.equal(received.length, 1)
  assert.equal(received[0].text, '测试')
  await wvBridge.stop({ callId: 'wv-call-1' })
  assert.equal(received.length, 1, 'stop 请求的 stopped ack 不得重复广播')
  for (const fn of wvListeners) fn({ data: { type: 'companion.voice', event: 'stopped', callId: 'wv-call-1' } })
  assert.equal(received.length, 2, '无 requestId 的异步 stopped 事件仍应广播')
  wvBridge.dispose()
  assert.equal(wvListeners.size, 0)

  // WebKit 模拟
  const wkWin = {
    webkit: {
      messageHandlers: {
        companionVoice: {
          postMessage(msg) {
            queueMicrotask(() => wkWin.__chonkyfishNativeVoiceEvent?.({
              type: 'companion.voice', event: 'status', requestId: msg.requestId, available: true, language: 'zh-CN', backend: 'macos-sf-speech',
            }))
          },
        },
      },
    },
  }
  const wkBridge = createNativeVoiceBridge({ windowRef: wkWin })
  assert.equal(wkBridge.available, true)
  assert.equal(wkBridge.kind, 'webkit')
  assert.equal((await wkBridge.inspect()).backend, 'macos-sf-speech')
  wkBridge.dispose()
  assert.equal(wkWin.__chonkyfishNativeVoiceEvent, undefined)
})

await test('普通文字聊天不开麦也不自动播报，历史消息不回放', () => withVoiceCtrl({
  chatOpts: { initialMessages: [{ id: 'hist-1', role: 'fish', text: '历史回复', time: '11:00', sourceRef: { sessionId: DESKTOP.sessionId, seq: 0 } }] },
}, async ({ chat, bridge, playback, host, ctrl }) => {
  await chat.send('普通文字')
  chat.finishFish('f-text-1', '普通文字回复')
  assert.equal(bridge.calls.length, 0)
  assert.equal(host.synthCalls.length, 0)
  assert.equal(playback.unlockCalls, 0)
  await ctrl.start()
  await pause(30)
  assert.equal(host.synthCalls.length, 0, '通话开始后不得回放历史回复')
}))

await test('显式 headphones 保留近端打断、流式与 sourceRef 过滤及挂断释放', () => withVoiceCtrl({
  hostOpts: { duplexPreference: 'headphones' },
}, async ({ chat, bridge, playback, host, ctrl }) => {
  const started = await ctrl.start()
  const callId = started.call.id
  const nativeCallId = bridge.activeCallId
  assert.equal(started.call.status, 'connected')
  assert.equal(host.leaseActive, true)
  assert.ok(nativeCallId && nativeCallId !== callId && nativeCallId.startsWith(`${callId}:`))
  assert.equal((await ctrl.readVoiceConfig()).config.duplexPreference, 'headphones')

  // 第 1 轮：用户开口 -> 定稿 -> 鱼鱼流式草稿（不播）-> 缺/错 sourceRef（不播）-> 正式回复（播报）
  bridge.emit({ event: 'speech-start', callId: nativeCallId })
  bridge.emit({ event: 'utterance', callId: nativeCallId, text: '你好鱼鱼' })
  await waitFor(() => chat.sent.length === 1)
  assert.equal(chat.sent[0], '你好鱼鱼')

  chat.streamFish('f-1', '嗯嗯我')
  await pause(25)
  assert.equal(host.synthCalls.length, 0, '流式草稿不得触发合成')

  chat.finishFish('f-no-ref', '没有 sourceRef 的回复', null)
  await pause(25)
  assert.equal(host.synthCalls.length, 0, '缺少 sourceRef 的回复不得触发合成')

  chat.finishFish('f-wrong-session', '错会话回复', { sessionId: 'other-session', seq: 99 })
  await pause(25)
  assert.equal(host.synthCalls.length, 0, '非当前会话的 sourceRef 不得触发合成')

  const ref1 = chat.finishFish('f-1', '嗯嗯我在呢')
  await waitFor(() => host.synthCalls.length === 1 && playback.playing)
  assert.deepEqual(host.synthCalls[0].source, ref1)

  chat.setRunning(false)
  await pause(25)
  assert.equal(host.synthCalls.length, 1)

  // 近端打断：显式 headphones 下鱼鱼播报时用户再次开口，应立即停止当前播报并继续听取第 2 轮
  const stopsBefore = playback.stopCalls
  bridge.emit({ event: 'speech-start', callId: nativeCallId })
  await waitFor(() => playback.stopCalls > stopsBefore && !playback.playing)

  bridge.emit({ event: 'utterance', callId: nativeCallId, text: '换个话题吧' })
  await waitFor(() => chat.sent.length === 2)
  assert.equal(chat.sent[1], '换个话题吧')

  const ref2 = chat.finishFish('f-2', '好呀你说')
  await waitFor(() => host.synthCalls.length === 2 && playback.playing)
  assert.deepEqual(host.synthCalls[1].source, ref2)
  playback.finishActive()

  // 空/被拒识别不发送
  bridge.emit({ event: 'speech-start', callId: nativeCallId })
  bridge.emit({ event: 'speech-end', callId: nativeCallId })
  await pause(30)
  assert.equal(chat.sent.length, 2)

  // 通话中打字也自动播报新回复
  chat.pushTypedUser('u-typed-1', '我打字问一句')
  const ref3 = chat.finishFish('f-3', '打字也能听到')
  await waitFor(() => host.synthCalls.length === 3)
  assert.deepEqual(host.synthCalls[2].source, ref3)
  playback.finishActive()

  await ctrl.hangup()
  assert.equal(ctrl.getSnapshot().call.status, 'ended')
  assert.equal(bridge.activeCallId, null)
  assert.equal(host.leaseActive, false)
}))

await test('默认外放（speaker-duplex 无 AEC）隔离识别段、拦截播放与尾音迟到、400ms 后换新段恢复真人', async () => {
  const clock = makeFakeClock()
  assert.equal(DEFAULT_VOICE_CONFIG.duplexPreference, 'speaker-duplex')
  await withVoiceCtrl({ clock }, async ({ chat, bridge, playback, host, ctrl }) => {
    const started = await ctrl.start()
    const callId = started.call.id
    const seg1 = bridge.activeCallId
    assert.equal(started.call.status, 'connected')
    assert.ok(seg1 && seg1 !== callId && seg1.startsWith(`${callId}:`))
    assert.equal((await ctrl.readVoiceConfig()).config.duplexPreference, 'speaker-duplex', '持久配置必须保持 speaker-duplex')

    // 真人第 1 轮发言
    bridge.emit({ event: 'speech-start', callId: seg1 })
    bridge.emit({ event: 'utterance', callId: seg1, text: '你好大肥鱼' })
    await waitFor(() => chat.sent.length === 1)

    // 鱼鱼回复触发 TTS：应先 gate 并停止 seg1
    chat.finishFish('f-echo-1', '我在这里呀，今天天气真不错')
    await waitFor(() => playback.playing && ctrl.getSnapshot().capture.status === 'gated' && bridge.activeCallId === null)
    assert.equal(bridge.calls.filter(c => c.op === 'stop' && c.callId === seg1).length, 1)

    // 播放期间复录（无论文本是否与 TTS 相似）以及旧段 stopped/error 均不得入消息或中断通话
    const stopsBefore = playback.stopCalls
    bridge.emit({ event: 'speech-start', callId: seg1 })
    bridge.emit({ event: 'partial', callId: seg1, text: '我在这里呀' })
    bridge.emit({ event: 'utterance', callId: seg1, text: '完全不同的复录内容' })
    bridge.emit({ event: 'speech-end', callId: seg1 })
    bridge.emit({ event: 'stopped', callId: seg1 })
    bridge.emit({ event: 'error', callId: seg1, code: 'VOICE_MIC_DISCONNECTED' })
    await pause(25)
    assert.equal(chat.sent.length, 1)
    assert.equal(playback.stopCalls, stopsBefore)
    assert.equal(ctrl.getSnapshot().call.status, 'connected')

    // 播放结束进入 400ms 尾音：仍保持 gated，旧段迟到 final 仍被拦截
    playback.finishActive()
    await waitFor(() => !playback.playing)
    assert.equal(ctrl.getSnapshot().capture.status, 'gated')
    assert.equal(bridge.activeCallId, null)
    bridge.emit({ event: 'utterance', callId: seg1, text: '尾音期间的迟到结果' })
    await clock.advance(VOICE_LIMITS.speakerGateTailMs - 1)
    assert.equal(ctrl.getSnapshot().capture.status, 'gated')
    assert.equal(bridge.activeCallId, null)
    assert.equal(chat.sent.length, 1)

    // 满 400ms 后以全新原生识别段 ID 恢复收音，逻辑通话 ID 保持不变
    await clock.advance(1)
    await waitFor(() => ctrl.getSnapshot().capture.status === 'listening' && bridge.activeCallId !== null)
    const seg2 = bridge.activeCallId
    assert.equal(ctrl.getSnapshot().call.id, callId)
    assert.notEqual(seg2, seg1)
    assert.notEqual(seg2, callId)
    assert.ok(seg2.length <= 128)
    assert.equal(bridge.calls.filter(c => c.op === 'start').length, 2)

    // 恢复后旧段 seg1、裸逻辑 callId、缺 callId 的迟到事件仍全部丢弃
    bridge.emit({ event: 'partial', callId: seg1, text: '迟到 partial' })
    bridge.emit({ event: 'utterance', callId: seg1, text: '迟到 final' })
    bridge.emit({ event: 'stopped', callId: seg1 })
    bridge.emit({ event: 'error', callId: seg1, code: 'VOICE_MIC_DISCONNECTED' })
    bridge.emit({ event: 'utterance', callId, text: '裸逻辑 ID 迟到' })
    bridge.emit({ event: 'utterance', text: '缺 ID 迟到' })
    await pause(25)
    assert.equal(chat.sent.length, 1)
    assert.equal(ctrl.getSnapshot().call.status, 'connected')

    // 新段 seg2 正常接收真人第 2 轮输入
    bridge.emit({ event: 'speech-start', callId: seg2 })
    bridge.emit({ event: 'utterance', callId: seg2, text: '现在是真人说话' })
    await waitFor(() => chat.sent.length === 2)
    assert.equal(chat.sent[1], '现在是真人说话')
    assert.equal(host.synthCalls.length, 1)
  })
})

await test('外放 gate 期间挂断、静音、切会话均不重启收音，恢复失败显式结束通话', async () => {
  for (const action of ['hangup', 'mute', 'reset']) {
    const clock = makeFakeClock()
    await withVoiceCtrl({ clock }, async ({ chat, bridge, playback, ctrl }) => {
      const started = await ctrl.start()
      const seg1 = bridge.activeCallId
      bridge.emit({ event: 'speech-start', callId: seg1 })
      bridge.emit({ event: 'utterance', callId: seg1, text: '触发回复' })
      await waitFor(() => chat.sent.length === 1)
      chat.finishFish(`f-${action}`, '回复内容')
      await waitFor(() => playback.playing && ctrl.getSnapshot().capture.status === 'gated')
      playback.finishActive()
      await waitFor(() => !playback.playing)

      if (action === 'hangup') await ctrl.hangup()
      else if (action === 'mute') await ctrl.mute()
      else chat.reset('epoch-switched')

      await waitFor(() => action === 'mute' ? ctrl.getSnapshot().capture.muted : ctrl.getSnapshot().call.status === 'ended')
      await clock.advance(VOICE_LIMITS.speakerGateTailMs + 500)
      await pause(20)
      assert.equal(bridge.calls.filter(c => c.op === 'start').length, 1, `${action}: 尾音到期后不得重启原生识别`)
      assert.equal(bridge.activeCallId, null, `${action}: 原生识别应保持关闭`)
      assert.equal(ctrl.getSnapshot().call.id, started.call.id)
    })
  }

  // 恢复收音时 bridge.start 失败：显式结束通话并上报错误，不得卡死在 gated
  const clock = makeFakeClock()
  let startCount = 0
  await withVoiceCtrl({
    clock,
    bridgeOpts: {
      async onStart() {
        startCount += 1
        if (startCount === 2) throw Object.assign(new Error('麦克风不可用'), { code: 'VOICE_MIC_UNAVAILABLE' })
      },
    },
  }, async ({ chat, bridge, playback, host, ctrl }) => {
    await ctrl.start()
    const seg1 = bridge.activeCallId
    bridge.emit({ event: 'speech-start', callId: seg1 })
    bridge.emit({ event: 'utterance', callId: seg1, text: '触发回复后恢复失败' })
    await waitFor(() => chat.sent.length === 1)
    chat.finishFish('f-fail', '说完尝试恢复')
    await waitFor(() => playback.playing && ctrl.getSnapshot().capture.status === 'gated')
    playback.finishActive()
    await waitFor(() => !playback.playing)
    await clock.advance(VOICE_LIMITS.speakerGateTailMs)
    await waitFor(() => ctrl.getSnapshot().call.status === 'ended' && !host.leaseActive)
    assert.equal(startCount, 2)
    assert.equal(ctrl.getSnapshot().error?.code, 'VOICE_MIC_UNAVAILABLE')
    assert.equal(bridge.activeCallId, null)
  })
})

await test('会话重置（epoch 变化）立即挂断释放，旧通话迟到识别不进入新会话', () => withVoiceCtrl({ chatOpts: { epoch: 'epoch-a' } }, async ({ chat, bridge, host, ctrl }) => {
  const oldCallId = (await ctrl.start()).call.id
  const oldNativeId = bridge.activeCallId
  assert.ok(oldNativeId && oldNativeId !== oldCallId)
  chat.reset('epoch-b')
  await waitFor(() => ctrl.getSnapshot().call.status === 'ended' && bridge.activeCallId === null && !host.leaseActive)
  bridge.emit({ event: 'utterance', callId: oldNativeId, text: '旧通话迟到的话' })
  await pause(30)
  assert.equal(chat.sent.length, 0, '旧通话迟到识别不得进入新会话')
}))

await test('原生识别桥不可用时显式失败，不假装成功', () => withVoiceCtrl({ bridgeOpts: { available: false } }, async ({ host, ctrl }) => {
  await assert.rejects(() => ctrl.start(), err => err.code === 'VOICE_RECOGNITION_UNAVAILABLE')
  assert.equal(ctrl.getSnapshot().call.status, 'idle')
  assert.equal(host.leaseActive, false)
  assert.equal(ctrl.getSnapshot().error?.code, 'VOICE_RECOGNITION_UNAVAILABLE')
}))

await test('createVoiceComposerControl 与 createDesktopVoiceController 状态联动', async () => {
  const { createVoiceComposerControl, createDesktopVoiceController: createCtrl } = loadVoiceBundle(false).bundle
  const attrs = {}
  const listeners = new Map()
  const button = {
    disabled: true, innerHTML: '',
    setAttribute: (k, v) => { attrs[k] = String(v) },
    getAttribute: k => attrs[k],
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: t => listeners.delete(t),
  }
  await withVoiceCtrl({ createCtrl }, async ({ ctrl }) => {
    const toasts = []
    const control = createVoiceComposerControl({
      button,
      chat: { onVoiceController(fn) { fn(ctrl); return () => {} } },
      toast: msg => toasts.push(msg),
    })
    try {
      assert.equal(button.disabled, false)
      assert.equal(attrs['aria-pressed'], 'false')
      await listeners.get('click')()
      assert.deepEqual(toasts, [])
      assert.equal(ctrl.getSnapshot().call.status, 'connected')
      assert.equal(attrs['aria-pressed'], 'true')
      await listeners.get('click')()
      assert.equal(ctrl.getSnapshot().call.status, 'ended')
      assert.equal(attrs['aria-pressed'], 'false')
      assert.deepEqual(toasts, [])
    } finally {
      control.dispose()
    }
  })
})

await test('生成中插话触发 foreground.interrupt 仅停止当前轮次', async () => {
  const interrupted = []
  await withVoiceCtrl({ hostOpts: { fgAvailable: true, onInterrupt: body => interrupted.push(body) } }, async ({ chat, bridge, ctrl }) => {
    await ctrl.start()
    const nativeCallId = bridge.activeCallId
    chat.setRunning(true)
    bridge.emit({ event: 'speech-start', callId: nativeCallId })
    bridge.emit({ event: 'utterance', callId: nativeCallId, text: '先停一下，听我说' })
    await waitFor(() => chat.sent.length === 1)
    assert.equal(interrupted.length, 1)
    assert.equal(interrupted[0].expected.conversationTurnId, 't1')
  })
})

await test('桌面语音宿主模块 reset 时清理来源登记且 close 释放监听器', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-voice-mod-'))
  const { eventListeners, mod } = makeVoiceHostFixture(dir)
  try {
    assert.equal(eventListeners.get('reset')?.size, 2)
    for (const fn of eventListeners.get('reset') || []) fn()
    assert.equal(typeof mod.close, 'function')
  } finally {
    mod.close()
    assert.equal(eventListeners.get('reset')?.size || 0, 0)
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('submit 等待 interruptIfRunning 期间挂断/重置/取消均不得调用 chat.send 并释放来源', async () => {
  for (const scenario of ['reset', 'release', 'abort']) {
    const chat = makeMockChat({ epoch: 'ep-1' })
    chat.setRunning(true)
    const released = []
    let releaseInterrupt
    const interruptGate = new Promise(resolve => { releaseInterrupt = resolve })
    const conversation = createDesktopConversation({
      chat,
      foreground: {
        inspect: async () => ({ available: true, valid: true, running: true, expected: { conversationTurnId: 't1', responseId: 'r1', stepId: '1:1' } }),
        interrupt: async () => { await interruptGate; return { status: 'applied', interruptionId: 'i1' } },
      },
      registerVoiceSource: async () => ({ registered: true }),
      releaseVoiceSource: async payload => { released.push(payload.submissionId); return { released: true } },
    })
    const ref = { runtimeId: 'desktop:svc-1', conversationId: DESKTOP.sessionId, bindingRevision: 'ep-1' }
    await conversation.retain(ref, { scopeId: 'sc-1' })
    const stopFollow = await conversation.follow(ref, { scopeId: 'sc-1', onBatch: () => {} })
    const { submissionId } = await conversation.prepareSubmission({ inputId: 'inp-1', conversationRef: ref, text: '延迟发送的话', scopeId: 'sc-1' })
    const opController = new AbortController()
    const submitting = conversation.submit({
      inputId: 'inp-1', submissionId, conversationRef: ref, text: '延迟发送的话', scopeId: 'sc-1',
      operation: { signal: opController.signal },
    })
    await pause(15)
    if (scenario === 'reset') chat.reset('ep-2')
    else if (scenario === 'release') await conversation.release(ref, { scopeId: 'sc-1' })
    else opController.abort('cancelled')
    releaseInterrupt()
    const result = await submitting
    assert.equal(result.accepted, false, `${scenario}: 应拒绝发送`)
    assert.equal(result.rejected, true, `${scenario}: 应标记为 rejected`)
    assert.equal(result.outcome, 'not_applied', `${scenario}: outcome 应为 not_applied`)
    assert.equal(chat.sent.length, 0, `${scenario}: 不得把旧语音发到会话`)
    assert.equal(released.includes(submissionId), true, `${scenario}: 应释放来源登记`)
    stopFollow()
    await conversation.dispose()
  }
})

await test('跨通话启动与停止回执不得关闭新通话或释放新通话播放上下文', async () => {
  // 1. native-speech: 通话 A 的 start 挂起，被停止后通话 B 启动，A 迟到 resolve 不得影响 B
  let resolveStartA
  const bridgeCalls = []
  const listeners = new Set()
  const slowBridge = {
    available: true, kind: 'mock',
    inspect: async () => ({ available: true, language: 'zh-CN', backend: 'mock' }),
    start({ callId }) {
      bridgeCalls.push({ op: 'start', callId })
      return callId.startsWith('call-A:')
        ? new Promise(resolve => { resolveStartA = resolve })
        : Promise.resolve({ ok: true, language: 'zh-CN', backend: 'mock' })
    },
    stop({ callId }) { bridgeCalls.push({ op: 'stop', callId }); return Promise.resolve({ ok: true }) },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const adapter = createNativeSpeechAdapter({ bridge: slowBridge, audio: createMemoryAudioStore() })
  const eventsB = []
  const startA = adapter.capture.start({ callRef: { callId: 'call-A' }, onEvent: () => {} })
  await pause(10)
  const nativeA = bridgeCalls.find(c => c.op === 'start' && c.callId.startsWith('call-A:'))?.callId
  assert.ok(nativeA && nativeA !== 'call-A')
  await adapter.capture.stop('call-A')
  await adapter.capture.start({ callRef: { callId: 'call-B' }, onEvent: e => eventsB.push(e) })
  const nativeB = bridgeCalls.find(c => c.op === 'start' && c.callId.startsWith('call-B:'))?.callId
  assert.ok(nativeB && nativeB !== 'call-B' && nativeB !== nativeA)
  resolveStartA({ ok: true, language: 'zh-CN', backend: 'mock' })
  await assert.rejects(() => startA, err => err.code === 'VOICE_START_CANCELLED')
  assert.equal(bridgeCalls.some(c => c.op === 'stop' && c.callId === nativeA), true)
  for (const fn of listeners) fn({ event: 'speech-start', callId: nativeB })
  assert.equal(eventsB.some(e => e.type === 'speech-start'), true)
  await adapter.capture.stop()

  // 2. bootstrap: 通话 A 启动挂起，取消后立即启动通话 B，A 迟到失败不得调用 playback.release()
  let rejectCapsA, capsCall = 0
  await withVoiceCtrl({
    wrapFetcher: base => (url, opts) => (
      url === ROUTES.voiceCapabilities && ++capsCall === 1 ? new Promise((_, reject) => { rejectCapsA = reject }) : base(url, opts)
    ),
  }, async ({ playback, ctrl }) => {
    const first = ctrl.start()
    await pause(10)
    const releasesBefore = playback.releaseCalls
    await ctrl.cancelStart()
    await ctrl.start()
    const releasesAfterB = playback.releaseCalls
    rejectCapsA(new Error('late A failure'))
    await assert.rejects(() => first, err => err.code === 'VOICE_START_CANCELLED')
    assert.equal(playback.releaseCalls, releasesAfterB, 'A 迟到失败不得释放 B 的播报上下文')
    assert.equal(ctrl.getSnapshot().call.status, 'connected', 'B 应保持 connected')
    assert.ok(releasesAfterB >= releasesBefore)
  })
})

await test('真实桌面语音 HTTP 路由隔离集成（capabilities/lease/sources/foreground/synthesis/sourceRef/容量释放）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-voice-http-'))
  const wavBytes = makeFakeWav(320, 16000)
  const fixture = makeVoiceHostFixture(dir, {
    limits: { voiceMaxSavedBytes: 1024 * 1024, voiceMaxSavedFiles: 10, voiceRetentionMs: 60000 },
    logger: { warn() {}, error() {}, info() {} },
    tts: {
      inspect: () => ({ supported: true, providerId: 'windows-system-speech', voices: [] }),
      listVoices: async () => [],
      synthesize: async () => ({ wav: Buffer.from(wavBytes), info: { sampleRate: 16000, channels: 1, durationMs: 20 } }),
      close() {},
    },
  })
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (pathname === ROUTES.config && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, config: fixture.resources.getConfig(), configRevision: fixture.resources.configRevision() }))
      return
    }
    const handler = fixture.registeredRoutes.get(pathname)
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }))
      return
    }
    await handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const httpRoutes = Object.fromEntries(Object.entries(ROUTES).map(([k, v]) => [k, `${base}${v}`]))

  const chatListeners = new Set()
  const chatEpoch = 'http-ep-1'
  const messages = []
  const notifyChat = () => { for (const fn of [...chatListeners]) fn() }
  const chat = {
    sent: [],
    getSessionId: () => DESKTOP.sessionId,
    getEpoch: () => chatEpoch,
    getMessages: () => messages.slice(),
    isRunning: fixture.isRunning,
    onChange(fn) { chatListeners.add(fn); return () => chatListeners.delete(fn) },
    async send(text) {
      chat.sent.push(text)
      fixture.setRunning(true)
      fixture.emitRuntime('turn/start')
      fixture.entries.push({ role: 'user', visible: true, content: text })
      messages.push({ id: `u-${chat.sent.length}`, role: 'user', text, time: '12:00' })
      notifyChat()
    },
    replyVisible(text) {
      const seq = fixture.entries.length
      fixture.entries.push({ role: 'assistant', visible: true, content: text })
      messages.push({ id: `f-${seq}`, role: 'fish', text, time: '12:00', streaming: false, sourceRef: { sessionId: DESKTOP.sessionId, seq } })
      fixture.setRunning(false)
      fixture.emitRuntime('turn/end')
      notifyChat()
    },
  }

  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  const ctrl = createDesktopVoiceController({ chat, routes: httpRoutes, bridge, playback })
  try {
    const started = await ctrl.start()
    const nativeCallId = bridge.activeCallId
    assert.equal(started.call.status, 'connected')
    assert.equal(fixture.mod.isConversationActive(DESKTOP.sessionId), true)

    bridge.emit({ event: 'speech-start', callId: nativeCallId })
    bridge.emit({ event: 'utterance', callId: nativeCallId, text: '第一句测试' })
    await waitFor(() => chat.sent.length === 1 && fixture.isRunning())

    bridge.emit({ event: 'speech-start', callId: nativeCallId })
    bridge.emit({ event: 'utterance', callId: nativeCallId, text: '打断并说第二句' })
    await waitFor(() => chat.sent.length === 2)
    assert.equal(fixture.getStopCalls(), 1, '真实 foreground.interrupt 应触发 runtime.stop()')

    chat.replyVisible('收到啦，这是真实路由合成')
    await waitFor(() => playback.playing)
    assert.equal(playback.events.some(e => e.type === 'append' && e.bytes === wavBytes.byteLength), true)
    playback.finishActive()

    const capsRes = await (await fetch(httpRoutes.voiceCapabilities)).json()
    const ref = { runtimeId: `desktop:${capsRes.ownership.serviceGeneration}`, conversationId: DESKTOP.sessionId, bindingRevision: chatEpoch }
    const callLease = (action, extra = {}) => postJson(httpRoutes.voiceCalls, { action, callId: 'cap-call', ownerId: 'cap-owner', conversationRef: ref, ...extra })
    assert.equal((await callLease('acquire')).json.ok, false, '原通话仍持有租约时应拒绝第二方抢占')

    await ctrl.hangup()
    assert.equal(fixture.mod.isConversationActive(DESKTOP.sessionId), false)

    const { json: acq2 } = await callLease('acquire')
    assert.equal(acq2.ok, true)
    const lease = { callId: 'cap-call', ownerId: 'cap-owner', serviceGeneration: acq2.data.serviceGeneration, leaseGeneration: acq2.data.leaseGeneration }
    const sourceCall = async payload => {
      const { res, json } = await postJson(httpRoutes.voiceSources, { ...lease, ...payload })
      if (!res.ok) throw Object.assign(new Error(json?.error?.code), { code: json?.error?.code })
      return json.data
    }
    const conv = createDesktopConversation({
      chat,
      foreground: { inspect: async () => ({ available: false }), interrupt: async () => ({ status: 'unavailable' }) },
      registerVoiceSource: sourceCall,
      releaseVoiceSource: payload => sourceCall({ action: 'release', ...payload }),
    })
    await conv.retain(ref, { scopeId: 'cap-scope' })
    const stopCapFollow = await conv.follow(ref, { scopeId: 'cap-scope', onBatch: () => {} })
    for (let i = 0; i < 520; i += 1) {
      const { submissionId } = await conv.prepareSubmission({ inputId: `cap-inp-${i}`, conversationRef: ref, text: `第${i}句`, scopeId: 'cap-scope' })
      assert.equal((await conv.submit({ inputId: `cap-inp-${i}`, submissionId, conversationRef: ref, text: `第${i}句`, scopeId: 'cap-scope' })).accepted, true)
    }
    stopCapFollow()
    await conv.dispose()
    assert.equal((await callLease('release', lease)).json.data.released, true)
  } finally {
    await ctrl.dispose()
    fixture.mod.close()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('主人声纹删除在外放门控期间使受保护通话失效并丢弃迟到结果', () => withVoiceCtrl({
  bridgeOpts: { speakerProtected: true },
}, async ({ chat, bridge, playback, host, ctrl }) => {
  const started = await ctrl.start()
  assert.equal(started.call.duplex.speakerProtected, true, '真实受保护状态必须从 capture.start 进入通话快照')
  const nativeId = bridge.activeCallId
  bridge.emit({ event: 'utterance', callId: nativeId, utteranceSeq: 1, speakerVerified: true, text: 'synthetic verified input' })
  await waitFor(() => chat.sent.length === 1)
  chat.finishFish('speaker-profile-reply', 'synthetic reply')
  await waitFor(() => playback.playing && ctrl.getSnapshot().capture.status === 'gated' && bridge.activeCallId === null)

  bridge.emit({ event: 'speaker-profile-changed' })
  await waitFor(() => ctrl.getSnapshot().call.status === 'ended' && !host.leaseActive && !playback.playing)
  bridge.emit({ event: 'utterance', callId: nativeId, utteranceSeq: 2, speakerVerified: true, text: 'late verified input' })
  await pause(25)
  assert.equal(chat.sent.length, 1, 'profile deletion must abandon the old pending call and ignore late utterances')
  assert.equal(bridge.calls.filter(call => call.op === 'start').length, 1, 'profile deletion during gate must prevent segment restoration')
}))

await test('主人声纹删除在原生启动回执迟到时仍取消并二次停止原生段', async () => {
  let resolveStarted
  await withVoiceCtrl({ bridgeOpts: { onStart: () => new Promise(resolve => { resolveStarted = resolve }) } }, async ({ bridge, host, ctrl }) => {
    const starting = ctrl.start()
    await waitFor(() => bridge.calls.some(call => call.op === 'start'))
    bridge.emit({ event: 'speaker-profile-changed' })
    await waitFor(() => bridge.calls.filter(call => call.op === 'stop').length >= 1)
    resolveStarted({ speakerProtected: true })
    await assert.rejects(starting, error => error.code === 'VOICE_START_CANCELLED' || error.code === 'VOICE_CANCELLED')
    await waitFor(() => ctrl.getSnapshot().call.status === 'ended' && bridge.activeCallId === null && !host.leaseActive)
    assert.equal(bridge.calls.filter(call => call.op === 'stop').length, 2, 'late successful start must be stopped after its pre-ack cancellation')
  })
})

await test('主人声纹删除在静音期间也会挂断旧逻辑通话', () => withVoiceCtrl({
  bridgeOpts: { speakerProtected: true },
}, async ({ bridge, host, ctrl }) => {
  await ctrl.start()
  await ctrl.mute()
  assert.equal(ctrl.getSnapshot().capture.muted, true)
  bridge.emit({ event: 'speaker-profile-changed' })
  await waitFor(() => ctrl.getSnapshot().call.status === 'ended' && !host.leaseActive)
  assert.equal(bridge.calls.filter(call => call.op === 'start').length, 1, 'profile deletion while muted must not restart capture')
}))

const failed = results.filter(r => !r.ok)
if (failed.length) {
  console.error(`\n${failed.length} failed, ${results.length - failed.length} passed`)
  process.exit(1)
}
console.log(`\n${results.length} desktop voice tests passed`)
