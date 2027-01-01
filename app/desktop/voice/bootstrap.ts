/**
 * 桌面版语音控制器装配根：
 * 复用 core/modules/voice/service.ts 与 app/shared/audio 播放/缓存，
 * 识别走桌面原生语音识别桥（Windows System.Speech / macOS SFSpeechRecognizer），
 * 合成、租约、来源校验与前台打断走 /chonkyfish/voice/* 宿主路由。
 */
import { ROUTES } from '../../../core/contracts/spec.ts'
import { createVoiceService, DEFAULT_VOICE_CONFIG, validateVoiceConfig } from '../../../core/modules/voice/index.ts'
import type { VoiceConfig, VoicePlaybackPort as CoreVoicePlaybackPort, VoiceService, VoiceSnapshot } from '../../../core/modules/voice/index.ts'
import { createMemoryAudioStore, createWebPlayback } from '../../shared/audio/index.ts'
import { createDesktopHostVoice } from './host.ts'
import type { VoiceCapabilitiesInfo, VoiceHostRoutes, VoiceSettingsPayload } from './host.ts'
import { createNativeVoiceBridge } from './native-bridge.ts'
import type { NativeVoiceBridge } from './native-bridge.ts'
import { createNativeSpeechAdapter, NATIVE_ECHO_CANCELLATION_ENABLED } from './native-speech.ts'
import type { SpeechAudioStore } from './native-speech.ts'
import { createDesktopConversation } from './conversation.ts'
import type { DesktopConversationRef, DesktopVoiceChatPort } from './conversation.ts'

const ACTIVE_CALL_STATUSES: ReadonlySet<string> = new Set(['connected', 'connecting', 'starting', 'reconnecting'])
const TERMINAL_CALL_STATUSES: ReadonlySet<string> = new Set(['idle', 'ended', 'failed'])

export interface VoicePlaybackPort extends CoreVoicePlaybackPort {
  unlock(): Promise<unknown>
  release?(): Promise<unknown>
}

export interface VoiceControllerClock {
  monoNow(): number
  schedule(fn: () => void, delay: number): ReturnType<typeof globalThis.setTimeout>
  cancel(handle: ReturnType<typeof globalThis.setTimeout>): void
}

export interface VoiceControllerAudioStore extends SpeechAudioStore {
  read(ref: unknown): Int16Array
  release(ref: unknown): Promise<unknown> | unknown
  clear?(): void
}

export interface VoiceErrorSummary {
  readonly code: string
  readonly stage: string
  readonly message: string
  readonly outcome: string
}

export interface VoiceControllerSnapshot {
  readonly call: {
    readonly status: string
    readonly id: string | null
    readonly conversationRef: DesktopConversationRef | null
    readonly inputEnabled?: boolean
  }
  readonly capture: {
    readonly status: string
    readonly muted: boolean
  }
  readonly inputs: readonly unknown[]
  readonly playback: {
    readonly status: string
    readonly enabled: boolean
    readonly replyId: string | null
  }
  readonly queue: {
    readonly unresolved: number
    readonly waiting: number
  }
  readonly error: VoiceErrorSummary | null
  readonly startupPending: boolean
}

interface VoiceConfigValue {
  readonly version: number
  readonly endSilenceMs: number
  readonly replyAudioEnabled: boolean
  readonly duplexPreference: string
  readonly tts: NonNullable<VoiceSettingsPayload['tts']>
}

interface ConfigPayload {
  readonly ok?: boolean
  readonly configRevision?: string | null
  readonly config?: {
    readonly voice?: Record<string, unknown>
  }
  readonly error?: {
    readonly code?: string
  }
}

export interface CreateDesktopVoiceControllerOptions {
  readonly chat?: DesktopVoiceChatPort | null
  readonly routes?: Partial<VoiceHostRoutes> | null
  readonly bridge?: NativeVoiceBridge | null
  readonly fetcher?: typeof globalThis.fetch
  readonly playback?: VoicePlaybackPort | null
  readonly audio?: VoiceControllerAudioStore | null
  readonly clock?: VoiceControllerClock
  readonly ids?: { createId(kind: string): string }
}

const makeId = (kind: string): string =>
  `${kind}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
const defaultClock: VoiceControllerClock = {
  monoNow: () => globalThis.performance?.now?.() ?? Date.now(),
  schedule: (fn, delay) => globalThis.setTimeout(fn, delay),
  cancel: handle => globalThis.clearTimeout(handle),
}
const codedError = (message: string, code: string, stage?: string, outcome = 'not_applied'): Error =>
  Object.assign(new Error(message), { code, outcome, ...(stage === undefined ? {} : { stage }) })

function readErrorSummary(error: unknown, fallbackCode: string, fallbackStage: string): VoiceErrorSummary {
  const rec = error && typeof error === 'object' ? error : null
  const code = rec && 'code' in rec && typeof rec.code === 'string' && rec.code ? rec.code : fallbackCode
  const stage = rec && 'stage' in rec && typeof rec.stage === 'string' && rec.stage ? rec.stage : fallbackStage
  const message = error instanceof Error ? error.message : String(error)
  const outcome = rec && 'outcome' in rec && typeof rec.outcome === 'string' && rec.outcome ? rec.outcome : 'not_applied'
  return { code, stage, message, outcome }
}

function defaultRoutes(routes?: Partial<VoiceHostRoutes> | null): VoiceHostRoutes {
  return { ...ROUTES, ...(routes || {}) }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function requestJson(fetcher: typeof globalThis.fetch, endpoint: string): Promise<ConfigPayload> {
  return fetcher(endpoint, { method: 'GET', credentials: 'same-origin', cache: 'no-store' }).then(async response => {
    const raw: unknown = await response.json().catch(() => null)
    const payload = isRecord(raw) ? raw : null
    if (!response.ok || payload?.ok !== true) {
      const errObj = payload && isRecord(payload.error) ? payload.error : null
      const code = typeof errObj?.code === 'string' && errObj.code ? errObj.code : undefined
      throw codedError(code || `请求失败 (${response.status})`, code || 'VOICE_CONFIG_UNAVAILABLE')
    }
    const cfgObj = isRecord(payload.config) ? payload.config : undefined
    const voiceObj = cfgObj && isRecord(cfgObj.voice) ? cfgObj.voice : undefined
    return {
      ok: true,
      configRevision: typeof payload.configRevision === 'string' ? payload.configRevision : null,
      config: voiceObj ? { voice: voiceObj } : undefined,
    }
  })
}

function resolveNativeServiceConfig(nextConfig: VoiceConfigValue): VoiceConfigValue {
  // 原生采集无 AEC 时，仅在运行时将 speaker-duplex 按 speaker-turn-taking 处理，保留持久设置与显式 headphones。
  if (!NATIVE_ECHO_CANCELLATION_ENABLED && nextConfig.duplexPreference === 'speaker-duplex') {
    return { ...nextConfig, duplexPreference: 'speaker-turn-taking' }
  }
  return nextConfig
}

function isCompleteChat(chat: unknown): chat is DesktopVoiceChatPort {
  return chat !== null && typeof chat === 'object'
    && 'getSessionId' in chat && typeof chat.getSessionId === 'function'
    && 'getEpoch' in chat && typeof chat.getEpoch === 'function'
    && 'getMessages' in chat && typeof chat.getMessages === 'function'
    && 'isRunning' in chat && typeof chat.isRunning === 'function'
    && 'onChange' in chat && typeof chat.onChange === 'function'
    && 'send' in chat && typeof chat.send === 'function'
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
}: CreateDesktopVoiceControllerOptions = {}) {
  if (!isCompleteChat(chat)) {
    throw new TypeError('createDesktopVoiceController requires chat with getSessionId/getEpoch/getMessages/isRunning/onChange/send')
  }
  const activeChat = chat
  const routes = defaultRoutes(rawRoutes)
  const audio: VoiceControllerAudioStore = injectedAudio || createMemoryAudioStore()
  const playback: VoicePlaybackPort = injectedPlayback || createWebPlayback({ audioStore: audio })
  const host = createDesktopHostVoice({ routes, fetcher })
  const bridge = createNativeVoiceBridge({ bridge: injectedBridge })
  const listeners = new Set<(snapshot: VoiceControllerSnapshot) => void>()

  let service: VoiceService | null = null
  let hostStatus: VoiceCapabilitiesInfo | null = null
  let voiceSettings: VoiceSettingsPayload | null = null
  let config: VoiceConfigValue | null = null
  let configRevision: string | null = null
  let setupPromise: Promise<{ hostStatus: VoiceCapabilitiesInfo; voiceSettings: VoiceSettingsPayload; config: VoiceConfigValue }> | null = null
  let setupToken: object | null = null
  let startPromise: Promise<VoiceSnapshot> | null = null
  let startGeneration = 0
  let startupPending = false
  let disposed = false
  let localFailure: VoiceErrorSummary | null = null
  let lastSessionKey = `${activeChat.getSessionId()}\0${String(activeChat.getEpoch())}`
  let snapshot: VoiceControllerSnapshot = {
    call: { status: 'idle', id: null, conversationRef: null },
    capture: { status: 'stopped', muted: false },
    inputs: [],
    playback: { status: 'idle', enabled: true, replyId: null },
    queue: { unresolved: 0, waiting: 0 },
    error: null,
    startupPending: false,
  }

  function currentTarget(serviceGeneration: string): DesktopConversationRef | null {
    const sessionId = activeChat.getSessionId()
    const epoch = activeChat.getEpoch()
    if (typeof sessionId !== 'string' || !sessionId || epoch === undefined || epoch === null || String(epoch) === '') return null
    return {
      runtimeId: `desktop:${serviceGeneration}`,
      conversationId: sessionId,
      bindingRevision: String(epoch),
    }
  }

  function canContinueCall(): boolean {
    const ref = service?.getSnapshot?.().call?.conversationRef
    const serviceGeneration = hostStatus?.ownership?.serviceGeneration
    if (!ref || typeof serviceGeneration !== 'string') return false
    const current = currentTarget(serviceGeneration)
    return Boolean(current && current.runtimeId === ref.runtimeId && current.conversationId === ref.conversationId && current.bindingRevision === ref.bindingRevision)
  }

  function publish(): void {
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

  function invalidateCurrentCall(): void {
    ++startGeneration
    startupPending = false
    startPromise = null
    localFailure = null
    const oldService = service
    if (oldService) {
      const status = oldService.getSnapshot?.()?.call?.status
      if (status && !TERMINAL_CALL_STATUSES.has(status)) {
        void oldService.hangup({ abandonPending: true }).catch(() => {})
      } else {
        void playback.release?.().catch(() => {})
      }
    } else {
      void playback.release?.().catch(() => {})
    }
    publish()
  }

  // 会话与主人声纹变化都立即失效旧通话，并丢弃未完成输入。
  const offChatChange = activeChat.onChange(() => {
    const nextKey = `${activeChat.getSessionId()}\0${String(activeChat.getEpoch())}`
    if (nextKey === lastSessionKey) return
    lastSessionKey = nextKey
    invalidateCurrentCall()
  })
  const offSpeakerProfileChange = bridge.subscribe(event => {
    if (event.event === 'speaker-profile-changed') invalidateCurrentCall()
  })

  function ensureSetup(): Promise<{ hostStatus: VoiceCapabilitiesInfo; voiceSettings: VoiceSettingsPayload; config: VoiceConfigValue }> {
    if (disposed) throw codedError('语音控制器已关闭', 'VOICE_CONTROLLER_DISPOSED')
    if (service && hostStatus && voiceSettings && config) return Promise.resolve({ hostStatus, voiceSettings, config })
    if (setupPromise) return setupPromise
    const mine = {}
    setupToken = mine
    const promise = (async () => {
      const nextHostStatus = await host.capabilities()
      if (disposed || setupToken !== mine) throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      if (!nextHostStatus?.ownership?.serviceGeneration) {
        throw codedError('桌面语音运行环境不可用', 'VOICE_HOST_UNSUPPORTED')
      }
      const nextVoiceSettings = await host.readVoiceSettings()
      if (disposed || setupToken !== mine) throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      let rawVoiceConfig: Record<string, unknown> | VoiceConfig = DEFAULT_VOICE_CONFIG
      let nextConfigRevision = configRevision
      try {
        const cfgPayload = await requestJson(fetcher, routes.config)
        rawVoiceConfig = cfgPayload?.config?.voice || DEFAULT_VOICE_CONFIG
        nextConfigRevision = cfgPayload?.configRevision || null
      } catch {}
      if (disposed || setupToken !== mine) throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      const nextConfig: VoiceConfigValue = validateVoiceConfig({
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
        chat: activeChat,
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
        config: resolveNativeServiceConfig(nextConfig),
      })
      if (disposed || setupToken !== mine) {
        await nextService.dispose().catch(() => {})
        throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      }
      hostStatus = nextHostStatus
      voiceSettings = nextVoiceSettings
      config = nextConfig
      configRevision = nextConfigRevision
      service = nextService
      service.subscribe(() => publish())
      publish()
      return { hostStatus, voiceSettings, config }
    })().catch((error: unknown) => {
      if (setupToken === mine) {
        setupPromise = null
        setupToken = null
        const summary = readErrorSummary(error, 'VOICE_SETUP_FAILED', 'capabilities')
        if (summary.code !== 'VOICE_START_CANCELLED') {
          localFailure = summary
        }
        publish()
      }
      throw error
    })
    setupPromise = promise
    return promise
  }

  function start(): Promise<VoiceSnapshot> {
    if (disposed) return Promise.reject(codedError('语音控制器已关闭', 'VOICE_CONTROLLER_DISPOSED'))
    if (startPromise) return startPromise
    const generation = ++startGeneration
    // 在用户点击栈内同步解锁播报上下文。
    const unlock = playback.unlock()
    startupPending = true
    localFailure = null
    publish()
    const attempt = (async () => {
      const unlockResult = await unlock
      if (generation !== startGeneration) throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      const ready = await ensureSetup()
      if (generation !== startGeneration) throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      const serviceGeneration = ready.hostStatus?.ownership?.serviceGeneration
      const target = serviceGeneration ? currentTarget(serviceGeneration) : null
      if (!target) throw codedError('当前桌面会话不可用', 'VOICE_TARGET_UNAVAILABLE')
      const bridgeStatus = await bridge.inspect()
      if (generation !== startGeneration) throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      if (!bridgeStatus?.available) {
        throw codedError(
          bridgeStatus?.message || '当前系统语音识别不可用，请检查麦克风权限和语音语言包。',
          bridgeStatus?.reason || 'VOICE_RECOGNITION_UNAVAILABLE',
          'recognition',
        )
      }
      if (!service) throw codedError('语音服务未就绪', 'VOICE_HOST_UNSUPPORTED')
      const selection = { providerId: `native-${bridgeStatus.backend || bridge.kind}`, language: bridgeStatus.language || 'zh-CN' }
      const started = await service.start(target, { unlockResult, selection })
      if (generation !== startGeneration) {
        await service.hangup({ abandonPending: true })
        throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      }
      return started
    })().catch(async (error: unknown) => {
      if (generation !== startGeneration) {
        throw codedError('语音启动已取消', 'VOICE_START_CANCELLED')
      }
      if (service?.getSnapshot?.().call?.status !== 'connected') {
        try { await playback.release?.() } catch {}
      }
      localFailure = readErrorSummary(error, 'VOICE_START_FAILED', 'start')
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
    subscribe(fn: (snapshot: VoiceControllerSnapshot) => void) {
      if (typeof fn !== 'function') return () => {}
      listeners.add(fn)
      fn(snapshot)
      return () => listeners.delete(fn)
    },
    getSnapshot(): VoiceControllerSnapshot {
      const current = service?.getSnapshot?.()
      return current ? { ...current, error: current.error || localFailure, startupPending } : snapshot
    },
    starting() { return startupPending },
    start,
    async cancelStart() {
      const generation = ++startGeneration
      startupPending = false
      startPromise = null
      if (!service) { setupPromise = null; setupToken = null }
      const status = service?.getSnapshot?.().call?.status
      if (status && !TERMINAL_CALL_STATUSES.has(status)) {
        await service!.hangup({ abandonPending: true }).catch(() => {})
      }
      if (generation === startGeneration) {
        try { await playback.release?.() } catch {}
        publish()
      }
    },
    hangup: () => service ? service.hangup({ abandonPending: true }) : Promise.resolve(snapshot),
    mute: () => service?.mute(),
    unmute: () => service?.unmute(),
    setOutputEnabled: (enabled: boolean) => service?.setOutputEnabled(enabled),
    canContinueCall,
    continueCall() {
      const unlock = playback.unlock()
      return unlock.then(unlockResult => {
        if (!canContinueCall()) throw codedError('语音通话目标已切换，请开始新通话', 'VOICE_TARGET_STALE')
        return service?.continueCall({ unlockResult })
      })
    },
    retryInput: (id: string) => service?.retryInput(id),
    editInput: (id: string, text: string) => service?.editInput(id, text),
    retryUnknown: (id: string) => service?.retryUnknown(id),
    submitHeld: (id: string) => service?.submitHeld(id),
    discardInput: (id: string) => service?.discardInput(id),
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
    async updateVoiceSettings(tts: unknown) {
      if (service && ACTIVE_CALL_STATUSES.has(service.getSnapshot()?.call?.status)) {
        throw codedError('请先结束语音通话，再更改语音设置', 'VOICE_CONFIG_CALL_ACTIVE')
      }
      voiceSettings = await host.updateVoiceSettings(tts)
      config = validateVoiceConfig({ ...(config || DEFAULT_VOICE_CONFIG), tts: voiceSettings?.tts || tts })
      if (service) { await service.dispose(); service = null; setupPromise = null; setupToken = null }
      publish()
      return voiceSettings
    },
    saveVoiceCredential: (value: { readonly region: string; readonly apiKey: string }) => host.saveVoiceCredential(value),
    getVoicePreviewCatalog: (binding?: unknown) => host.getVoicePreviewCatalog(binding),
    listStoredAudio: (sessionId: string, seqs: readonly number[], options?: { readonly signal?: AbortSignal }) =>
      host.listStoredAudio(sessionId, seqs, options),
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
      try { if (typeof offChatChange === 'function') offChatChange() } catch {}
      try { offSpeakerProfileChange() } catch {}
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
