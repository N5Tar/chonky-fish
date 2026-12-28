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
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.js'
import { buildVoiceBundle } from '../voice-bundle.js'
import { createNativeVoiceBridge } from '../voice/native-bridge.js'
import { createNativeSpeechAdapter } from '../voice/native-speech.js'
import { createDesktopConversation } from '../voice/conversation.js'
import { createDesktopVoiceController } from '../voice/bootstrap.js'
import { install as installVoiceModule } from '../modules/voice.js'
import { createMemoryAudioStore } from '../../shared/audio/index.js'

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
  let active = null
  let unlocked = false
  let unlockCalls = 0
  let releaseCalls = 0
  let stopCalls = 0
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
        endInput() {
          if (run.stopped) return
          run.ended = true
          // 等外部显式完成或自然结束；测试可通过 finishActive() 或默认自动完成控制。
        },
        finished,
        finishNatural() {
          if (run.stopped) return
          if (active === run) active = null
          events.push({ type: 'ended' })
          run.resolveFinished({ ended: true })
        },
      }
    },
    finishActive() {
      const run = active
      if (!run) return false
      active = null
      events.push({ type: 'ended' })
      run.resolveFinished({ ended: true })
      return true
    },
    stop({ reason } = {}) {
      stopCalls += 1
      events.push({ type: 'stop', reason })
      const run = active
      if (run) {
        active = null
        run.stopped = true
        run.resolveFinished({ stopped: true })
      }
    },
    async release() {
      releaseCalls += 1
      events.push({ type: 'release' })
      const run = active
      if (run) {
        active = null
        run.stopped = true
        run.resolveFinished({ stopped: true })
      }
      unlocked = false
    },
  }
}

function makeMockBridge({ available = true, language = 'zh-CN', backend = 'mock-native' } = {}) {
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
    async start({ callId, endSilenceMs }) {
      calls.push({ op: 'start', callId, endSilenceMs })
      if (!available) {
        throw Object.assign(new Error('未安装语音语言包'), { code: 'VOICE_RECOGNITION_UNAVAILABLE' })
      }
      activeCallId = callId
      return { ok: true, language, backend }
    },
    async stop({ callId }) {
      calls.push({ op: 'stop', callId })
      if (!callId || callId === activeCallId) activeCallId = null
      return { ok: true }
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    emit(event) {
      for (const fn of [...listeners]) fn({ type: 'companion.voice', ...event })
    },
    dispose() {
      activeCallId = null
      listeners.clear()
    },
  }
}

function makeMockChat({ sessionId = DESKTOP.sessionId, epoch = 'epoch-1', initialMessages = [] } = {}) {
  let currentSessionId = sessionId
  let currentEpoch = epoch
  let messages = initialMessages.map(m => ({ ...m }))
  let running = false
  let seq = initialMessages.reduce((m, item) => Math.max(m, (item.sourceRef?.seq ?? -1) + 1), 0)
  const sent = []
  const listeners = new Set()
  const notify = () => { for (const fn of [...listeners]) fn() }
  return {
    sent,
    getSessionId: () => currentSessionId,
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
    streamFish(id, text) {
      running = true
      const idx = messages.findIndex(m => m.id === id)
      const row = { id, role: 'fish', text, time: '12:00', streaming: true }
      if (idx >= 0) messages[idx] = row
      else messages.push(row)
      notify()
    },
    finishFish(id, text, customSourceRef) {
      const idx = messages.findIndex(m => m.id === id)
      const sourceRef = customSourceRef === undefined ? { sessionId: currentSessionId, seq: seq++ } : customSourceRef
      const row = { id, role: 'fish', text, time: '12:00', streaming: false, ...(sourceRef ? { sourceRef } : {}) }
      if (idx >= 0) messages[idx] = row
      else messages.push(row)
      running = false
      notify()
      return sourceRef
    },
    pushTypedUser(id, text) {
      running = true
      messages.push({ id, role: 'user', text, time: '12:01' })
      notify()
    },
    reset(nextEpoch = `epoch-${Date.now()}-${Math.random().toString(16).slice(2)}`) {
      currentEpoch = nextEpoch
      messages = []
      running = false
      notify()
    },
    setRunning(value) {
      running = Boolean(value)
      notify()
    },
  }
}

function makeMockHostFetcher({ serviceGeneration = 'svc-gen-1', fgAvailable = false, onSynth, onInterrupt } = {}) {
  const requests = []
  let leaseGeneration = null
  const synthCalls = []
  const sources = new Map()
  const wavBytes = makeFakeWav()
  const wavBase64 = Buffer.from(wavBytes).toString('base64')

  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  })

  const sseRes = events => {
    const encoder = new TextEncoder()
    const payload = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')
    let sent = false
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream; charset=utf-8' },
      body: {
        getReader() {
          return {
            async read() {
              if (sent) return { done: true, value: undefined }
              sent = true
              return { done: false, value: encoder.encode(payload) }
            },
            async cancel() {},
            releaseLock() {},
          }
        },
      },
    }
  }

  const fetcher = async (url, options = {}) => {
    const method = options.method || 'GET'
    const body = options.body ? JSON.parse(options.body) : null
    requests.push({ url, method, body })

    if (url === ROUTES.voiceCapabilities) {
      return jsonRes(200, {
        ok: true,
        contractVersion: 1,
        host: { os: 'win32', arch: 'x64', local: true },
        synthesis: { supported: true, providerId: 'windows-system-speech', modelId: null, voiceId: null, voices: [] },
        ownership: { available: !leaseGeneration, serviceGeneration, leaseMs: 15000, renewMs: 5000 },
        assets: { endpoint: ROUTES.voiceAssets },
      })
    }
    if (url === ROUTES.voiceSettings && method === 'GET') {
      return jsonRes(200, {
        ok: true,
        data: {
          version: 1,
          tts: { providerId: 'windows-system-speech', voiceId: null, rate: 0, credentialRef: null, region: 'cn-beijing', workspaceId: '', modelId: 'qwen-audio-3.1-tts-flash' },
          credentialConfigured: true,
          capabilities: { providerId: 'windows-system-speech', audioOutput: 'complete', emotionSupported: false, emotionTags: [], stream: false },
        },
      })
    }
    if (url === ROUTES.config && method === 'GET') {
      return jsonRes(200, {
        ok: true,
        configRevision: 'a'.repeat(64),
        config: {
          voice: {
            version: 1,
            endSilenceMs: 1200,
            replyAudioEnabled: true,
            duplexPreference: 'speaker-duplex',
            tts: { providerId: 'windows-system-speech', voiceId: null, rate: 0, credentialRef: null, region: 'cn-beijing', workspaceId: '', modelId: 'qwen-audio-3.1-tts-flash' },
          },
        },
      })
    }
    if (url === ROUTES.voiceCalls) {
      if (body.action === 'acquire') {
        leaseGeneration = `lease-${requests.length}`
        return jsonRes(200, { ok: true, data: { serviceGeneration, leaseGeneration, expiresInMs: 15000 } })
      }
      if (body.action === 'renew') {
        return jsonRes(200, { ok: true, data: { serviceGeneration, leaseGeneration, expiresInMs: 15000 } })
      }
      if (body.action === 'release') {
        leaseGeneration = null
        return jsonRes(200, { ok: true, data: { released: true, serviceGeneration } })
      }
    }
    if (url === ROUTES.voiceSources) {
      if (body.action === 'release') {
        sources.delete(body.submissionId)
        return jsonRes(200, { ok: true, data: { released: true } })
      }
      sources.set(body.submissionId, body)
      return jsonRes(200, { ok: true, data: { registered: true } })
    }
    if (url === ROUTES.voiceForeground) {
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
    }
    if (url === ROUTES.voiceSynthesis) {
      synthCalls.push(body)
      onSynth?.(body)
      return sseRes([
        { type: 'audio', data: wavBase64, format: { codec: 'wav', sampleRate: 16000, channels: 1 } },
        { type: 'complete', receipt: { bytes: wavBytes.byteLength, durationMs: 10 } },
      ])
    }
    if (url === ROUTES.voiceCancel) {
      return jsonRes(200, { ok: true, data: { cancelled: true } })
    }
    return jsonRes(404, { ok: false, error: { code: 'NOT_FOUND' } })
  }

  return { fetcher, requests, synthCalls, sources, get leaseActive() { return Boolean(leaseGeneration) } }
}

await test('buildVoiceBundle 生成 ChonkyFishVoiceBundle 且包含两个导出并可在隔离 VM 加载', async () => {
  const code = buildVoiceBundle({ refresh: true })
  assert.equal(code.includes('ChonkyFishVoiceBundle'), true)
  assert.equal(code.includes('createVoiceComposerControl'), true)
  assert.equal(code.includes('createDesktopVoiceController'), true)

  const sandbox = {
    console, setTimeout, clearTimeout, URL, URLSearchParams, Promise, Error, Set, Map, Array, Object, JSON, Math, Date, RegExp, Number, String, Boolean,
    AbortController, TextEncoder, TextDecoder,
    location: { href: 'http://127.0.0.1:12345/page?view=chat' },
    fetch: () => Promise.resolve({ ok: true, json: async () => ({ ok: true }) }),
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'voice-bundle.js' })
  assert.equal(typeof sandbox.ChonkyFishVoiceBundle?.createVoiceComposerControl, 'function')
  assert.equal(typeof sandbox.ChonkyFishVoiceBundle?.createDesktopVoiceController, 'function')
})

await test('native-bridge 支持 WebView2、WebKit、无桥回退与销毁', async () => {
  // 无原生桥
  const none = createNativeVoiceBridge({ windowRef: {} })
  assert.equal(none.available, false)
  assert.equal(none.kind, 'none')
  assert.equal((await none.inspect()).available, false)
  await assert.rejects(() => none.start({ callId: 'c1' }), err => err.code === 'VOICE_RECOGNITION_UNAVAILABLE')

  // WebView2 模拟
  const wvListeners = new Set()
  const wvPosted = []
  const wvWin = {
    chrome: {
      webview: {
        postMessage(msg) {
          wvPosted.push(msg)
          const reply = msg.action === 'inspect'
            ? { type: 'companion.voice', event: 'status', requestId: msg.requestId, available: true, language: 'zh-CN', backend: 'windows-system-speech' }
            : msg.action === 'start'
              ? { type: 'companion.voice', event: 'started', requestId: msg.requestId, callId: msg.callId, ok: true, language: 'zh-CN' }
              : { type: 'companion.voice', event: 'stopped', requestId: msg.requestId, callId: msg.callId, ok: true }
          queueMicrotask(() => { for (const fn of wvListeners) fn({ data: reply }) })
        },
        addEventListener(type, fn) { if (type === 'message') wvListeners.add(fn) },
        removeEventListener(type, fn) { if (type === 'message') wvListeners.delete(fn) },
      },
    },
  }
  const wvBridge = createNativeVoiceBridge({ windowRef: wvWin })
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
  wvBridge.dispose()
  assert.equal(wvListeners.size, 0)

  // WebKit 模拟
  const wkPosted = []
  const wkWin = {
    webkit: {
      messageHandlers: {
        companionVoice: {
          postMessage(msg) {
            wkPosted.push(msg)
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

await test('普通文字聊天不开麦也不自动播报，历史消息不回放', async () => {
  const chat = makeMockChat({
    initialMessages: [{ id: 'hist-1', role: 'fish', text: '历史回复', time: '11:00', sourceRef: { sessionId: DESKTOP.sessionId, seq: 0 } }],
  })
  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  const host = makeMockHostFetcher()
  const ctrl = createDesktopVoiceController({ chat, routes: ROUTES, bridge, fetcher: host.fetcher, playback })
  try {
    await chat.send('普通文字')
    chat.finishFish('f-text-1', '普通文字回复')
    assert.equal(bridge.calls.length, 0)
    assert.equal(host.synthCalls.length, 0)
    assert.equal(playback.unlockCalls, 0)

    await ctrl.start()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(host.synthCalls.length, 0, '通话开始后不得回放历史回复')
  } finally {
    await ctrl.dispose()
  }
})

await test('持续两轮通话、流式过滤、重复与缺 sourceRef 过滤、近端打断与挂断释放', async () => {
  const chat = makeMockChat()
  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  const host = makeMockHostFetcher()
  const ctrl = createDesktopVoiceController({ chat, routes: ROUTES, bridge, fetcher: host.fetcher, playback })
  try {
    const started = await ctrl.start()
    assert.equal(started.call.status, 'connected')
    assert.equal(host.leaseActive, true)
    assert.equal(bridge.activeCallId, started.call.id)

    // 第 1 轮：用户开口 -> 定稿 -> 鱼鱼流式草稿（不播）-> 缺 sourceRef 回复（不播）-> 正式回复（播报）
    bridge.emit({ event: 'speech-start', callId: started.call.id })
    bridge.emit({ event: 'utterance', callId: started.call.id, text: '你好鱼鱼' })
    await waitFor(() => chat.sent.length === 1)
    assert.equal(chat.sent[0], '你好鱼鱼')

    chat.streamFish('f-1', '嗯嗯我')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(host.synthCalls.length, 0, '流式草稿不得触发合成')

    chat.finishFish('f-no-ref', '没有 sourceRef 的回复', null)
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(host.synthCalls.length, 0, '缺少 sourceRef 的回复不得触发合成')

    chat.finishFish('f-wrong-session', '错会话回复', { sessionId: 'other-session', seq: 99 })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(host.synthCalls.length, 0, '非当前会话的 sourceRef 不得触发合成')

    const ref1 = chat.finishFish('f-1', '嗯嗯我在呢')
    await waitFor(() => host.synthCalls.length === 1 && playback.playing)
    assert.deepEqual(host.synthCalls[0].source, ref1)

    // 重复推送同一条消息不得重复合成
    chat.setRunning(false)
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(host.synthCalls.length, 1)

    // 近端打断：鱼鱼播报时用户再次开口，应立即停止当前播报并继续听取第 2 轮
    const stopsBefore = playback.stopCalls
    bridge.emit({ event: 'speech-start', callId: started.call.id })
    await waitFor(() => playback.stopCalls > stopsBefore && !playback.playing)

    bridge.emit({ event: 'utterance', callId: started.call.id, text: '换个话题吧' })
    await waitFor(() => chat.sent.length === 2)
    assert.equal(chat.sent[1], '换个话题吧')

    const ref2 = chat.finishFish('f-2', '好呀你说')
    await waitFor(() => host.synthCalls.length === 2 && playback.playing)
    assert.deepEqual(host.synthCalls[1].source, ref2)
    playback.finishActive()

    // 空/被拒识别不发送
    bridge.emit({ event: 'speech-start', callId: started.call.id })
    bridge.emit({ event: 'speech-end', callId: started.call.id })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(chat.sent.length, 2)

    // 通话中打字也自动播报新回复
    chat.pushTypedUser('u-typed-1', '我打字问一句')
    const ref3 = chat.finishFish('f-3', '打字也能听到')
    await waitFor(() => host.synthCalls.length === 3)
    assert.deepEqual(host.synthCalls[2].source, ref3)
    playback.finishActive()

    // 挂断释放麦克风与租约
    await ctrl.hangup()
    assert.equal(ctrl.getSnapshot().call.status, 'ended')
    assert.equal(bridge.activeCallId, null)
    assert.equal(host.leaseActive, false)
  } finally {
    await ctrl.dispose()
  }
})

await test('会话重置（epoch 变化）立即挂断释放，旧通话迟到识别不进入新会话', async () => {
  const chat = makeMockChat({ epoch: 'epoch-a' })
  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  const host = makeMockHostFetcher()
  const ctrl = createDesktopVoiceController({ chat, routes: ROUTES, bridge, fetcher: host.fetcher, playback })
  try {
    const started = await ctrl.start()
    const oldCallId = started.call.id
    assert.equal(bridge.activeCallId, oldCallId)

    chat.reset('epoch-b')
    await waitFor(() => ctrl.getSnapshot().call.status === 'ended' && bridge.activeCallId === null && !host.leaseActive)

    bridge.emit({ event: 'utterance', callId: oldCallId, text: '旧通话迟到的话' })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(chat.sent.length, 0, '旧通话迟到识别不得进入新会话')
  } finally {
    await ctrl.dispose()
  }
})

await test('原生识别桥不可用时显式失败，不假装成功', async () => {
  const chat = makeMockChat()
  const bridge = makeMockBridge({ available: false })
  const playback = makeMockPlayback()
  const host = makeMockHostFetcher()
  const ctrl = createDesktopVoiceController({ chat, routes: ROUTES, bridge, fetcher: host.fetcher, playback })
  try {
    await assert.rejects(() => ctrl.start(), err => err.code === 'VOICE_RECOGNITION_UNAVAILABLE')
    assert.equal(ctrl.getSnapshot().call.status, 'idle')
    assert.equal(host.leaseActive, false)
    assert.equal(ctrl.getSnapshot().error?.code, 'VOICE_RECOGNITION_UNAVAILABLE')
  } finally {
    await ctrl.dispose()
  }
})

await test('createVoiceComposerControl 与 createDesktopVoiceController 状态联动', async () => {
  const code = buildVoiceBundle({ refresh: false })
  const sandbox = {
    console, setTimeout, clearTimeout, URL, URLSearchParams, Promise, Error, Set, Map, Array, Object, JSON, Math, Date, RegExp, Number, String, Boolean,
    AbortController, TextEncoder, TextDecoder,
    location: { href: 'http://127.0.0.1:12345/page?view=chat' },
    fetch: () => Promise.resolve({ ok: true, json: async () => ({ ok: true }) }),
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'voice-bundle.js' })
  const { createVoiceComposerControl, createDesktopVoiceController: createCtrl } = sandbox.ChonkyFishVoiceBundle

  const attrs = {}
  const listeners = new Map()
  const button = {
    disabled: true,
    innerHTML: '',
    setAttribute: (k, v) => { attrs[k] = String(v) },
    getAttribute: k => attrs[k],
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: t => listeners.delete(t),
  }
  const chat = makeMockChat()
  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  const host = makeMockHostFetcher()
  const ctrl = createCtrl({ chat, routes: ROUTES, bridge, fetcher: host.fetcher, playback })
  const toasts = []
  const control = createVoiceComposerControl({
    button,
    chat: {
      onVoiceController(fn) { fn(ctrl); return () => {} },
    },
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
    await ctrl.dispose()
  }
})

await test('生成中插话触发 foreground.interrupt 仅停止当前轮次', async () => {
  const interrupted = []
  const chat = makeMockChat()
  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  const host = makeMockHostFetcher({ fgAvailable: true, onInterrupt: body => interrupted.push(body) })
  const ctrl = createDesktopVoiceController({ chat, routes: ROUTES, bridge, fetcher: host.fetcher, playback })
  try {
    const started = await ctrl.start()
    chat.setRunning(true)
    bridge.emit({ event: 'speech-start', callId: started.call.id })
    bridge.emit({ event: 'utterance', callId: started.call.id, text: '先停一下，听我说' })
    await waitFor(() => chat.sent.length === 1)
    assert.equal(interrupted.length, 1)
    assert.equal(interrupted[0].expected.conversationTurnId, 't1')
  } finally {
    await ctrl.dispose()
  }
})

await test('桌面语音宿主模块 reset 时清理来源登记且 close 释放监听器', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-voice-mod-'))
  const registeredRoutes = new Map()
  const eventListeners = new Map()
  let entries = []
  const runtime = {
    sessionId: DESKTOP.sessionId,
    readOnly: false,
    routes: {
      register({ path, handler }) {
        registeredRoutes.set(path, handler)
        return () => registeredRoutes.delete(path)
      },
    },
    isRunning: () => false,
    stop: () => {},
    getEntries: () => entries,
    on(event, fn) {
      if (!eventListeners.has(event)) eventListeners.set(event, new Set())
      eventListeners.get(event).add(fn)
      return () => eventListeners.get(event)?.delete(fn)
    },
  }
  const resources = {
    home: dir,
    routes: ROUTES,
    paths: {},
    limits: { voiceControlBodyBytes: 65536, voiceSynthesisBodyBytes: 65536, voiceTextChars: 4000, voicePreviewTextChars: 400 },
    getConfig: () => ({ voice: null }),
    updateConfig: async patch => patch,
  }
  const ctx = { connection: { requestRejection: () => undefined }, webServer: runtime.routes, logger: console }
  const mod = installVoiceModule(runtime, { resources, ctx, ready: Promise.resolve() })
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
        interrupt: async () => {
          await interruptGate
          return { status: 'applied', interruptionId: 'i1' }
        },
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
      inputId: 'inp-1',
      submissionId,
      conversationRef: ref,
      text: '延迟发送的话',
      scopeId: 'sc-1',
      operation: { signal: opController.signal },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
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
    available: true,
    kind: 'mock',
    inspect: async () => ({ available: true, language: 'zh-CN', backend: 'mock' }),
    start({ callId }) {
      bridgeCalls.push({ op: 'start', callId })
      if (callId === 'call-A') return new Promise(resolve => { resolveStartA = resolve })
      return Promise.resolve({ ok: true, language: 'zh-CN', backend: 'mock' })
    },
    stop({ callId }) {
      bridgeCalls.push({ op: 'stop', callId })
      return Promise.resolve({ ok: true })
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const adapter = createNativeSpeechAdapter({ bridge: slowBridge, audio: createMemoryAudioStore() })
  const eventsB = []
  const startA = adapter.capture.start({ callRef: { callId: 'call-A' }, onEvent: () => {} })
  await new Promise(resolve => setTimeout(resolve, 10))
  await adapter.capture.stop('call-A')
  await adapter.capture.start({ callRef: { callId: 'call-B' }, onEvent: e => eventsB.push(e) })
  resolveStartA({ ok: true, language: 'zh-CN', backend: 'mock' })
  await assert.rejects(() => startA, err => err.code === 'VOICE_START_CANCELLED')
  assert.equal(bridgeCalls.some(c => c.op === 'stop' && c.callId === 'call-A'), true)
  // B 仍可接收识别事件
  for (const fn of listeners) fn({ event: 'speech-start', callId: 'call-B' })
  assert.equal(eventsB.some(e => e.type === 'speech-start'), true)
  await adapter.capture.stop()

  // 2. bootstrap: 通话 A 启动挂起，取消后立即启动通话 B，A 迟到失败不得调用 playback.release()
  const chat = makeMockChat()
  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  let rejectCapsA
  let capsCall = 0
  const host = makeMockHostFetcher()
  const racingFetcher = (url, opts) => {
    if (url === ROUTES.voiceCapabilities) {
      capsCall += 1
      if (capsCall === 1) return new Promise((_, reject) => { rejectCapsA = reject })
    }
    return host.fetcher(url, opts)
  }
  const ctrl = createDesktopVoiceController({ chat, routes: ROUTES, bridge, fetcher: racingFetcher, playback })
  try {
    const first = ctrl.start()
    await new Promise(resolve => setTimeout(resolve, 10))
    const releasesBefore = playback.releaseCalls
    await ctrl.cancelStart()
    // 取消 A 后再发起 B，此时让 A 迟到 reject
    const second = ctrl.start()
    await second
    const releasesAfterB = playback.releaseCalls
    rejectCapsA(new Error('late A failure'))
    await assert.rejects(() => first, err => err.code === 'VOICE_START_CANCELLED')
    assert.equal(playback.releaseCalls, releasesAfterB, 'A 迟到失败不得释放 B 的播报上下文')
    assert.equal(ctrl.getSnapshot().call.status, 'connected', 'B 应保持 connected')
    assert.ok(releasesAfterB >= releasesBefore)
  } finally {
    await ctrl.dispose()
  }
})

await test('真实桌面语音 HTTP 路由隔离集成（capabilities/lease/sources/foreground/synthesis/sourceRef/容量释放）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-voice-http-'))
  const registeredRoutes = new Map()
  const eventListeners = new Map()
  const entries = []
  let running = false
  let stopCalls = 0
  const wavBytes = makeFakeWav(320, 16000)

  const emitRuntime = (event, ...args) => {
    for (const fn of eventListeners.get(event) || []) fn(...args)
  }
  const runtime = {
    sessionId: DESKTOP.sessionId,
    readOnly: false,
    routes: {
      register({ path, handler }) {
        registeredRoutes.set(path, handler)
        return () => registeredRoutes.delete(path)
      },
    },
    isRunning: () => running,
    stop() {
      stopCalls += 1
      running = false
      emitRuntime('turn/end')
    },
    getEntries: () => entries,
    on(event, fn) {
      if (!eventListeners.has(event)) eventListeners.set(event, new Set())
      eventListeners.get(event).add(fn)
      return () => eventListeners.get(event)?.delete(fn)
    },
  }
  const resources = {
    home: dir,
    routes: ROUTES,
    paths: {},
    limits: {
      voiceControlBodyBytes: 65536,
      voiceSynthesisBodyBytes: 65536,
      voiceTextChars: 4000,
      voicePreviewTextChars: 400,
      voiceMaxSavedBytes: 1024 * 1024,
      voiceMaxSavedFiles: 10,
      voiceRetentionMs: 60000,
    },
    getConfig: () => ({ voice: null }),
    updateConfig: async patch => patch,
    configRevision: () => 'b'.repeat(64),
  }
  const stubTts = {
    inspect: () => ({ supported: true, providerId: 'windows-system-speech', voices: [] }),
    listVoices: async () => [],
    synthesize: async () => ({
      wav: Buffer.from(wavBytes),
      info: { sampleRate: 16000, channels: 1, durationMs: 20 },
    }),
    close() {},
  }
  const ctx = { connection: { requestRejection: () => undefined }, webServer: runtime.routes, logger: { warn() {}, error() {}, info() {} } }
  const mod = installVoiceModule(runtime, { resources, ctx, ready: Promise.resolve(), tts: stubTts })
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (pathname === ROUTES.config && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, config: resources.getConfig(), configRevision: resources.configRevision() }))
      return
    }
    const handler = registeredRoutes.get(pathname)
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

  let chatListeners = new Set()
  let chatEpoch = 'http-ep-1'
  let messages = []
  const chat = {
    sent: [],
    getSessionId: () => DESKTOP.sessionId,
    getEpoch: () => chatEpoch,
    getMessages: () => messages.slice(),
    isRunning: () => running,
    onChange(fn) { chatListeners.add(fn); return () => chatListeners.delete(fn) },
    async send(text) {
      chat.sent.push(text)
      running = true
      emitRuntime('turn/start')
      entries.push({ role: 'user', visible: true, content: text })
      messages.push({ id: `u-${chat.sent.length}`, role: 'user', text, time: '12:00' })
      for (const fn of [...chatListeners]) fn()
    },
    replyVisible(text) {
      const seq = entries.length
      entries.push({ role: 'assistant', visible: true, content: text })
      messages.push({ id: `f-${seq}`, role: 'fish', text, time: '12:00', streaming: false, sourceRef: { sessionId: DESKTOP.sessionId, seq } })
      running = false
      emitRuntime('turn/end')
      for (const fn of [...chatListeners]) fn()
      return { sessionId: DESKTOP.sessionId, seq }
    },
  }

  const bridge = makeMockBridge()
  const playback = makeMockPlayback()
  const ctrl = createDesktopVoiceController({ chat, routes: httpRoutes, bridge, playback })
  try {
    // 1. 启动并完成第 1 轮：真实 capabilities -> lease acquire -> source register/release -> synthesis SSE
    const started = await ctrl.start()
    assert.equal(started.call.status, 'connected')
    assert.equal(mod.isConversationActive(DESKTOP.sessionId), true)

    bridge.emit({ event: 'speech-start', callId: started.call.id })
    bridge.emit({ event: 'utterance', callId: started.call.id, text: '第一句测试' })
    await waitFor(() => chat.sent.length === 1 && running)

    // 2. 第 2 句在运行中插话：应走真实 foreground inspect + interrupt 调到 runtime.stop()
    bridge.emit({ event: 'speech-start', callId: started.call.id })
    bridge.emit({ event: 'utterance', callId: started.call.id, text: '打断并说第二句' })
    await waitFor(() => chat.sent.length === 2)
    assert.equal(stopCalls, 1, '真实 foreground.interrupt 应触发 runtime.stop()')

    // 3. 正式回复经真实 sessionQuery + sourcePolicy.assertReply 校验并流式返回 WAV
    chat.replyVisible('收到啦，这是真实路由合成')
    await waitFor(() => playback.playing)
    assert.equal(playback.events.some(e => e.type === 'append' && e.bytes === wavBytes.byteLength), true)
    playback.finishActive()

    // 4. 连续提交 520 条语音来源验证已受理后自动释放，不触发 512 上限（VOICE_SOURCE_CAPACITY）
    const capsRes = await (await fetch(httpRoutes.voiceCapabilities)).json()
    const svcGen = capsRes.ownership.serviceGeneration
    const ref = { runtimeId: `desktop:${svcGen}`, conversationId: DESKTOP.sessionId, bindingRevision: chatEpoch }
    const acq = await (await fetch(httpRoutes.voiceCalls, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'acquire', callId: 'cap-call', ownerId: 'cap-owner', conversationRef: ref }),
    })).json()
    assert.equal(acq.ok, false, '原通话仍持有租约时应拒绝第二方抢占')

    await ctrl.hangup()
    assert.equal(mod.isConversationActive(DESKTOP.sessionId), false)

    const acq2 = await (await fetch(httpRoutes.voiceCalls, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'acquire', callId: 'cap-call', ownerId: 'cap-owner', conversationRef: ref }),
    })).json()
    assert.equal(acq2.ok, true)
    const conv = createDesktopConversation({
      chat,
      foreground: { inspect: async () => ({ available: false }), interrupt: async () => ({ status: 'unavailable' }) },
      registerVoiceSource: async ({ conversationRef, inputId, submissionId, text }) => {
        const res = await fetch(httpRoutes.voiceSources, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            callId: 'cap-call', ownerId: 'cap-owner',
            serviceGeneration: acq2.data.serviceGeneration, leaseGeneration: acq2.data.leaseGeneration,
            conversationRef, inputId, submissionId, text,
          }),
        })
        const json = await res.json()
        if (!res.ok) throw Object.assign(new Error(json?.error?.code), { code: json?.error?.code })
        return json.data
      },
      releaseVoiceSource: async ({ conversationRef, submissionId }) => {
        const res = await fetch(httpRoutes.voiceSources, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'release', callId: 'cap-call', ownerId: 'cap-owner',
            serviceGeneration: acq2.data.serviceGeneration, leaseGeneration: acq2.data.leaseGeneration,
            conversationRef, submissionId,
          }),
        })
        return (await res.json()).data
      },
    })
    await conv.retain(ref, { scopeId: 'cap-scope' })
    const stopCapFollow = await conv.follow(ref, { scopeId: 'cap-scope', onBatch: () => {} })
    for (let i = 0; i < 520; i += 1) {
      const { submissionId } = await conv.prepareSubmission({ inputId: `cap-inp-${i}`, conversationRef: ref, text: `第${i}句`, scopeId: 'cap-scope' })
      const submitted = await conv.submit({ inputId: `cap-inp-${i}`, submissionId, conversationRef: ref, text: `第${i}句`, scopeId: 'cap-scope' })
      assert.equal(submitted.accepted, true)
    }
    stopCapFollow()
    await conv.dispose()

    const rel = await (await fetch(httpRoutes.voiceCalls, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'release', callId: 'cap-call', ownerId: 'cap-owner',
        serviceGeneration: acq2.data.serviceGeneration, leaseGeneration: acq2.data.leaseGeneration,
        conversationRef: ref,
      }),
    })).json()
    assert.equal(rel.data.released, true)
  } finally {
    await ctrl.dispose()
    mod.close()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

const failed = results.filter(r => !r.ok)
if (failed.length) {
  console.error(`\n${failed.length} failed, ${results.length - failed.length} passed`)
  process.exit(1)
}
console.log(`\n${results.length} desktop voice tests passed`)
