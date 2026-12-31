import type { VoiceConfig } from '../../../../core/modules/voice/config.ts'
import type { WindowsTtsService, WindowsTtsSynthesizeInput, WindowsTtsSynthesizeResult } from '../../platform/voice/windows-tts.ts'
import {
  createAliyunQwenTts,
  type AliyunQwenTtsProvider,
  type AliyunTtsFetcher,
  type VoiceProviderBinding,
  type VoiceProviderCapabilities,
  type VoiceProviderEvent,
  type VoiceSynthesizeInput,
} from './aliyun-qwen-tts.ts'

export interface VoiceProviderAdapter {
  readonly id: string
  inspect(binding?: VoiceProviderBinding | null): VoiceProviderCapabilities
  listVoices(binding?: VoiceProviderBinding | null): Promise<readonly unknown[]>
  synthesize(input: VoiceSynthesizeInput): AsyncGenerator<VoiceProviderEvent, void, unknown>
}

export interface ResolvedVoiceProvider {
  providerId: string
  modelId: string | null
  voiceId: string | null
  audioOutput: string
  emotion: {
    supported: boolean
    tags: string[]
  }
  capabilities: VoiceProviderCapabilities
  binding: VoiceProviderBinding
  credentialConfigured: boolean
}

export interface VoiceProviderConfigSnapshot {
  readonly voice?: VoiceConfig | Record<string, unknown> | null
}

export interface CreateVoiceProvidersOptions {
  readonly getConfig: () => VoiceProviderConfigSnapshot | null | undefined
  readonly windowsTts?: unknown
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetcher?: AliyunTtsFetcher
  readonly credentials?: { get(region: string): string | null }
}

export interface VoiceProviderRegistry {
  getProvider(): ResolvedVoiceProvider | null
  getVoiceProvider(): ResolvedVoiceProvider | null
  getBinding(): VoiceProviderBinding
  providerFor(binding?: VoiceProviderBinding): VoiceProviderAdapter | null
  getEmotionPrompt(binding?: VoiceProviderBinding): null
  inspect(binding?: VoiceProviderBinding): VoiceProviderCapabilities
  listVoices(binding?: VoiceProviderBinding): Promise<readonly unknown[]>
  close(): void
}

const DEFAULT_EMOTION_PREVIEW_TAGS = ['sad', 'excited', 'empathetic', 'serious'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isWindowsTtsLike(value: unknown): value is Partial<WindowsTtsService> {
  return value === null || value === undefined || isRecord(value)
}

function asWindowsSynthesize(
  tts: Partial<WindowsTtsService> | null | undefined,
): ((input: WindowsTtsSynthesizeInput) => Promise<WindowsTtsSynthesizeResult>) | undefined {
  return tts && typeof tts.synthesize === 'function' ? tts.synthesize.bind(tts) : undefined
}

function createWindowsAdapter(rawTts: unknown): VoiceProviderAdapter {
  const tts = isWindowsTtsLike(rawTts) ? rawTts : null
  return {
    id: 'windows-system-speech',
    inspect() {
      const base = tts && typeof tts.inspect === 'function' ? tts.inspect() : {}
      return {
        ...base,
        providerId: 'windows-system-speech',
        audioOutput: 'complete',
        emotionSupported: false,
        emotionTags: [],
      }
    },
    listVoices() {
      return tts && typeof tts.listVoices === 'function' ? tts.listVoices() : Promise.resolve([])
    },
    async *synthesize({ binding, text, signal }) {
      const synthesize = asWindowsSynthesize(tts)
      if (!synthesize) throw new TypeError('Windows TTS is unavailable')
      const result = await synthesize({
        text,
        voiceId: typeof binding.voiceId === 'string' && binding.voiceId ? binding.voiceId : null,
        rate: typeof binding.rate === 'number' && binding.rate ? binding.rate : 0,
        signal,
      })
      yield {
        type: 'audio',
        data: new Uint8Array(result.wav),
        format: { codec: 'wav', sampleRate: result.info.sampleRate, channels: result.info.channels },
      }
      yield {
        type: 'complete',
        receipt: { bytes: result.wav.length, durationMs: result.info.durationMs },
      }
    },
  }
}

/** Single-provider binding resolver. Windows remains the legacy unconfigured default. */
export function createVoiceProviders({
  getConfig,
  windowsTts,
  env = process.env,
  fetcher,
  credentials,
}: CreateVoiceProvidersOptions): VoiceProviderRegistry {
  if (typeof getConfig !== 'function') throw new TypeError('getConfig is required')
  const aliyun: AliyunQwenTtsProvider = createAliyunQwenTts({
    env,
    ...(credentials ? { getCredential: (region: string) => credentials.get(region) } : {}),
    ...(fetcher ? { fetcher } : {}),
  })
  const windows = createWindowsAdapter(windowsTts)
  function getBinding(): VoiceProviderBinding {
    const voice = getConfig()?.voice
    const rawTts = isRecord(voice) && isRecord(voice.tts) ? voice.tts : {}
    const providerId = typeof rawTts.providerId === 'string' && rawTts.providerId
      ? rawTts.providerId
      : 'windows-system-speech'
    return { ...rawTts, providerId }
  }
  function providerFor(binding: VoiceProviderBinding = getBinding()): VoiceProviderAdapter | null {
    return binding.providerId === 'aliyun-qwen-tts'
      ? aliyun
      : binding.providerId === 'windows-system-speech'
        ? windows
        : null
  }
  function getProvider(): ResolvedVoiceProvider | null {
    const binding = getBinding()
    const provider = providerFor(binding)
    if (!provider) return null
    const capabilities = provider.inspect(binding)
    return {
      providerId: provider.id,
      modelId: typeof binding.modelId === 'string' && binding.modelId ? binding.modelId : null,
      voiceId: typeof binding.voiceId === 'string' && binding.voiceId ? binding.voiceId : null,
      audioOutput: capabilities.audioOutput || 'complete',
      emotion: {
        supported: capabilities.emotionSupported === true,
        tags: capabilities.emotionSupported ? [...DEFAULT_EMOTION_PREVIEW_TAGS] : [],
      },
      capabilities,
      binding,
      credentialConfigured: capabilities.credentialConfigured !== false,
    }
  }
  function getEmotionPrompt(binding: VoiceProviderBinding = getBinding()): null {
    const capabilities = providerFor(binding)?.inspect(binding)
    if (!capabilities?.emotionSupported) return null
    // Capability discovery is informational. Conversation prompting remains
    // gated until Host event/source projection has been runtime verified.
    return null
  }
  return {
    getProvider,
    getVoiceProvider: getProvider,
    getBinding,
    providerFor,
    getEmotionPrompt,
    inspect(binding = getBinding()) {
      return providerFor(binding)?.inspect(binding) || {
        supported: false,
        providerId: binding.providerId,
        audioOutput: 'unknown',
        emotionSupported: false,
        reason: 'VOICE_PROVIDER_UNAVAILABLE',
      }
    },
    async listVoices(binding = getBinding()) {
      const provider = providerFor(binding)
      return provider ? provider.listVoices(binding) : []
    },
    close() {
      if (isRecord(windowsTts) && typeof windowsTts.close === 'function') windowsTts.close()
    },
  }
}

export { createAliyunQwenTts }
export type {
  AliyunQwenTtsProvider,
  AliyunTtsFetcher,
  VoiceProviderBinding,
  VoiceProviderCapabilities,
  VoiceProviderEvent,
  VoiceSynthesizeInput,
}
