/**
 * 桌面版语音控制器装配根：
 * 复用 core/modules/voice/service.js 与 app/shared/audio 播放/缓存，
 * 识别走桌面原生语音识别桥（Windows System.Speech / macOS SFSpeechRecognizer），
 * 合成、租约、来源校验与前台打断走 /chonkyfish/voice/* 宿主路由。
 */
import { ROUTES } from '../../../core/contracts/spec.js'
import { createVoiceService, DEFAULT_VOICE_CONFIG, validateVoiceConfig } from '../../../core/modules/voice/index.js'
import { createMemoryAudioStore, createWebPlayback } from '../../shared/audio/index.js'
import { createDesktopHostVoice } from './host.js'
import { createNativeVoiceBridge } from './native-bridge.js'
import { createNativeSpeechAdapter } from './native-speech.js'
import { createDesktopConversation } from './conversation.js'

const makeId = kind => `${kind}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
const defaultClock = {
  monoNow: () => globalThis.performance?.now?.() ?? Date.now(),
  schedule: (fn, delay) => globalThis.setTimeout(fn, delay),
  cancel: handle => globalThis.clearTimeout(handle),
}

function defaultRoutes(routes) {
  return { ...ROUTES, ...(routes || {}) }
}

function requestJson(fetcher, endpoint) {
  return fetcher(endpoint, { method: 'GET', credentials: 'same-origin', cache: 'no-store' }).then(async response => {
    const payload = await response.json().catch(() => null)
    if (!response.ok || payload?.ok !== true) {
      throw Object.assign(new Error(payload?.error?.code || `请求失败 (${response.status})`), {
        code: payload?.error?.code || 'VOICE_CONFIG_UNAVAILABLE',
      })
    }
    return payload
  })
}

export function createDesktopVoiceController({
  chat,
  routes: rawRoutes,
  bridge: injectedBridge,
  fetcher = globalThis.fetch?.bind(globalThis),
  playback: injectedPlayback,
  audio: injectedAudio,
  clock = defaultClock,
  ids = { createId: makeId },
} = {}) {
  if (!chat || typeof chat.getSessionId !== 'function' || typeof chat.getEpoch !== 'function'
    || typeof chat.getMessages !== 'function' || typeof chat.isRunning !== 'function'
    || typeof chat.onChange !== 'function' || typeof chat.send !== 'function') {
    throw new TypeError('createDesktopVoiceController requires chat with getSessionId/getEpoch/getMessages/isRunning/onChange/send')
  }
  const routes = defaultRoutes(rawRoutes)
  const audio = injectedAudio || createMemoryAudioStore()
  const playback = injectedPlayback || createWebPlayback({ audioStore: audio })
  const host = createDesktopHostVoice({ routes, fetcher })
  const bridge = createNativeVoiceBridge({ bridge: injectedBridge })
  const listeners = new Set()

  let service = null
  let hostStatus = null
  let voiceSettings = null
  let config = null
  let configRevision = null
  let setupPromise = null
  let startPromise = null
  let startGeneration = 0
  let startupPending = false
  let disposed = false
  let localFailure = null
  let lastSessionKey = `${chat.getSessionId()}\0${String(chat.getEpoch())}`
  let snapshot = {
    call: { status: 'idle', id: null, conversationRef: null },
    capture: { status: 'stopped', muted: false },
    inputs: [],
    playback: { status: 'idle', enabled: true, replyId: null },
    queue: { unresolved: 0, waiting: 0 },
    error: null,
    startupPending: false,
  }

  function currentTarget(serviceGeneration) {
    const sessionId = chat.getSessionId()
    const epoch = chat.getEpoch()
    if (typeof sessionId !== 'string' || !sessionId || epoch === undefined || epoch === null || String(epoch) === '') return null
    return {
      runtimeId: `desktop:${serviceGeneration}`,
      conversationId: sessionId,
      bindingRevision: String(epoch),
    }
  }

  function publish() {
    const base = service ? service.getSnapshot() : {
      call: { status: 'idle', id: null, conversationRef: null },
      capture: { status: 'stopped', muted: false },
      inputs: [],
      playback: { status: 'idle', enabled: config?.replyAudioEnabled !== false, replyId: null },
      queue: { unresolved: 0, waiting: 0 },
      error: null,
    }
    snapshot = { ...base, error: base.error || localFailure, startupPending }
    for (const listener of listeners) {
      try { listener(snapshot) } catch {}
    }
  }

  // 监听会话重置 / 切换：立即挂断旧通话、释放麦克风与播报，丢弃迟到事件。
  const offChatChange = chat.onChange(() => {
    const nextKey = `${chat.getSessionId()}\0${String(chat.getEpoch())}`
    if (nextKey === lastSessionKey) return
    lastSessionKey = nextKey
    ++startGeneration
    startupPending = false
    startPromise = null
    localFailure = null
    const oldService = service
    if (oldService) {
      const status = oldService.getSnapshot?.()?.call?.status
      if (status && !['idle', 'ended', 'failed'].includes(status)) {
        void oldService.hangup({ abandonPending: true }).catch(() => {})
      } else {
        void playback.release?.().catch(() => {})
      }
    } else {
      void playback.release?.().catch(() => {})
    }
    publish()
  })

  function ensureSetup() {
    if (disposed) throw Object.assign(new Error('语音控制器已关闭'), { code: 'VOICE_CONTROLLER_DISPOSED', outcome: 'not_applied' })
    if (service) return Promise.resolve({ hostStatus, voiceSettings, config })
    if (setupPromise) return setupPromise
    let mine
    mine = (async () => {
      const nextHostStatus = await host.capabilities()
      if (disposed || setupPromise !== mine) throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      if (!nextHostStatus?.ownership?.serviceGeneration) {
        throw Object.assign(new Error('桌面语音运行环境不可用'), { code: 'VOICE_HOST_UNSUPPORTED', outcome: 'not_applied' })
      }
      const nextVoiceSettings = await host.readVoiceSettings()
      if (disposed || setupPromise !== mine) throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      let rawVoiceConfig = DEFAULT_VOICE_CONFIG
      let nextConfigRevision = configRevision
      try {
        const cfgPayload = await requestJson(fetcher, routes.config)
        rawVoiceConfig = cfgPayload?.config?.voice || DEFAULT_VOICE_CONFIG
        nextConfigRevision = cfgPayload?.configRevision || null
      } catch {}
      if (disposed || setupPromise !== mine) throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      const nextConfig = validateVoiceConfig({
        ...DEFAULT_VOICE_CONFIG,
        ...rawVoiceConfig,
        tts: nextVoiceSettings?.tts || rawVoiceConfig?.tts || DEFAULT_VOICE_CONFIG.tts,
      })
      const { capture, recognition } = createNativeSpeechAdapter({
        bridge,
        audio,
        endSilenceMs: nextConfig.endSilenceMs,
      })
      const conversation = createDesktopConversation({
        chat,
        foreground: host.foreground,
        registerVoiceSource: host.registerVoiceSource,
        releaseVoiceSource: host.releaseVoiceSource,
      })
      const nextService = createVoiceService({
        capture,
        recognition,
        conversation,
        synthesis: host.synthesis,
        playback,
        ownership: host.ownership,
        audio,
        clock,
        ids,
        config: nextConfig,
      })
      if (disposed || setupPromise !== mine) {
        await nextService.dispose().catch(() => {})
        throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      }
      hostStatus = nextHostStatus
      voiceSettings = nextVoiceSettings
      config = nextConfig
      configRevision = nextConfigRevision
      service = nextService
      service.subscribe(() => publish())
      publish()
      return { hostStatus, voiceSettings, config }
    })().catch(error => {
      if (setupPromise === mine) {
        setupPromise = null
        if (error?.code !== 'VOICE_START_CANCELLED') {
          localFailure = {
            code: error?.code || 'VOICE_SETUP_FAILED',
            stage: 'capabilities',
            message: error?.message || String(error),
            outcome: 'not_applied',
          }
        }
        publish()
      }
      throw error
    })
    setupPromise = mine
    return mine
  }

  function start() {
    if (disposed) return Promise.reject(Object.assign(new Error('语音控制器已关闭'), { code: 'VOICE_CONTROLLER_DISPOSED', outcome: 'not_applied' }))
    if (startPromise) return startPromise
    const generation = ++startGeneration
    // 在用户点击栈内同步解锁播报上下文。
    const unlock = playback.unlock()
    startupPending = true
    localFailure = null
    publish()
    const attempt = (async () => {
      const unlockResult = await unlock
      if (generation !== startGeneration) throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      const ready = await ensureSetup()
      if (generation !== startGeneration) throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      const serviceGeneration = ready.hostStatus?.ownership?.serviceGeneration
      const target = currentTarget(serviceGeneration)
      if (!target) throw Object.assign(new Error('当前桌面会话不可用'), { code: 'VOICE_TARGET_UNAVAILABLE', outcome: 'not_applied' })
      const bridgeStatus = await bridge.inspect()
      if (generation !== startGeneration) throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      if (!bridgeStatus?.available) {
        throw Object.assign(
          new Error(bridgeStatus?.message || '当前系统语音识别不可用，请检查麦克风权限和语音语言包。'),
          { code: bridgeStatus?.reason || 'VOICE_RECOGNITION_UNAVAILABLE', stage: 'recognition', outcome: 'not_applied' },
        )
      }
      const selection = { providerId: `native-${bridgeStatus.backend || bridge.kind}`, language: bridgeStatus.language || 'zh-CN' }
      const started = await service.start(target, { unlockResult, selection })
      if (generation !== startGeneration) {
        await service.hangup({ abandonPending: true })
        throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      }
      return started
    })().catch(async error => {
      if (generation !== startGeneration) {
        throw Object.assign(new Error('语音启动已取消'), { code: 'VOICE_START_CANCELLED', outcome: 'not_applied' })
      }
      if (service?.getSnapshot?.().call?.status !== 'connected') {
        try { await playback.release?.() } catch {}
      }
      localFailure = {
        code: error?.code || 'VOICE_START_FAILED',
        stage: error?.stage || 'start',
        message: error?.message || String(error),
        outcome: error?.outcome || 'not_applied',
      }
      publish()
      throw error
    }).finally(() => {
      if (generation === startGeneration) {
        startupPending = false
        startPromise = null
        publish()
      }
    })
    startPromise = attempt
    return attempt
  }

  return {
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      fn(snapshot)
      return () => listeners.delete(fn)
    },
    getSnapshot() {
      const current = service?.getSnapshot?.()
      return current ? { ...current, error: current.error || localFailure, startupPending } : snapshot
    },
    starting() { return startupPending },
    start,
    async cancelStart() {
      const generation = ++startGeneration
      startupPending = false
      startPromise = null
      if (!service) setupPromise = null
      const status = service?.getSnapshot?.().call?.status
      if (status && !['idle', 'ended', 'failed'].includes(status)) {
        await service.hangup({ abandonPending: true }).catch(() => {})
      }
      if (generation === startGeneration) {
        try { await playback.release?.() } catch {}
        publish()
      }
    },
    hangup: () => service ? service.hangup({ abandonPending: true }) : Promise.resolve(snapshot),
    mute: () => service?.mute(),
    unmute: () => service?.unmute(),
    setOutputEnabled: enabled => service?.setOutputEnabled(enabled),
    canContinueCall() {
      const ref = service?.getSnapshot?.().call?.conversationRef
      const serviceGeneration = hostStatus?.ownership?.serviceGeneration
      if (!ref || typeof serviceGeneration !== 'string') return false
      const current = currentTarget(serviceGeneration)
      return Boolean(current && current.runtimeId === ref.runtimeId && current.conversationId === ref.conversationId && current.bindingRevision === ref.bindingRevision)
    },
    continueCall() {
      const unlock = playback.unlock()
      return unlock.then(unlockResult => {
        if (!this.canContinueCall()) throw Object.assign(new Error('语音通话目标已切换，请开始新通话'), { code: 'VOICE_TARGET_STALE', outcome: 'not_applied' })
        return service?.continueCall({ unlockResult })
      })
    },
    retryInput: id => service?.retryInput(id),
    editInput: (id, text) => service?.editInput(id, text),
    retryUnknown: id => service?.retryUnknown(id),
    submitHeld: id => service?.submitHeld(id),
    discardInput: id => service?.discardInput(id),
    async readVoiceConfig() {
      const result = await requestJson(fetcher, routes.config)
      configRevision = result.configRevision || null
      return { config: validateVoiceConfig(result?.config?.voice || DEFAULT_VOICE_CONFIG), revision: configRevision }
    },
    async readVoiceSettings() {
      try { hostStatus = await host.capabilities() } catch {}
      voiceSettings = await host.readVoiceSettings()
      return voiceSettings
    },
    async updateVoiceSettings(tts) {
      if (service && ['connected', 'connecting', 'starting', 'reconnecting'].includes(service.getSnapshot()?.call?.status)) {
        throw Object.assign(new Error('请先结束语音通话，再更改语音设置'), { code: 'VOICE_CONFIG_CALL_ACTIVE', outcome: 'not_applied' })
      }
      voiceSettings = await host.updateVoiceSettings(tts)
      config = validateVoiceConfig({ ...(config || DEFAULT_VOICE_CONFIG), tts: voiceSettings?.tts || tts })
      if (service) { await service.dispose(); service = null; setupPromise = null }
      publish()
      return voiceSettings
    },
    saveVoiceCredential: value => host.saveVoiceCredential(value),
    getVoicePreviewCatalog: binding => host.getVoicePreviewCatalog(binding),
    listStoredAudio: (sessionId, seqs, options) => host.listStoredAudio(sessionId, seqs, options),
    stopReplyPlayback: () => playback.stop?.(),
    getVoiceVoices: () => hostStatus?.synthesis?.voices || [],
    modelReady: () => bridge.available,
    capabilityText() {
      if (localFailure) return localFailure.message || localFailure.code
      if (!bridge.available) return '当前环境未提供原生语音识别能力'
      if (!hostStatus) return '正在检查本机语音能力…'
      if (!hostStatus.synthesis?.supported) return hostStatus.synthesis?.reason || '本机语音合成不可用'
      return '语音能力就绪'
    },
    async dispose() {
      if (disposed) return
      disposed = true
      ++startGeneration
      startupPending = false
      startPromise = null
      try { offChatChange?.() } catch {}
      try { await service?.dispose() } finally {
        try { await playback.release?.() } catch {}
        bridge.dispose?.()
        host.close?.()
        audio.clear?.()
        listeners.clear()
      }
    },
  }
}
