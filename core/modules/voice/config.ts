import { VOICE_LIMITS, type VoiceEndSilenceMs } from './limits.ts'

export type VoiceDuplexPreference = 'headphones' | 'speaker-turn-taking' | 'speaker-duplex'
export type VoiceTtsProviderId = 'windows-system-speech' | 'aliyun-qwen-tts'
export type VoiceTtsRegion = 'cn-beijing' | 'ap-southeast-1'
export type VoiceTtsModelId = 'qwen-audio-3.1-tts-flash' | 'qwen-audio-3.1-tts-plus'
export type VoiceTtsCredentialRef = 'DASHSCOPE_API_KEY' | null

export interface VoiceTtsConfig {
  readonly providerId: VoiceTtsProviderId
  readonly voiceId: string | null
  readonly rate: number
  readonly credentialRef: VoiceTtsCredentialRef
  readonly region: VoiceTtsRegion
  readonly workspaceId: string
  readonly modelId: VoiceTtsModelId
}

export interface VoiceConfig {
  readonly version: 1
  readonly endSilenceMs: VoiceEndSilenceMs
  readonly replyAudioEnabled: boolean
  readonly duplexPreference: VoiceDuplexPreference
  readonly tts: VoiceTtsConfig
}

export interface VoiceCodedError extends TypeError {
  code: 'VOICE_CONFIG_INVALID' | 'VOICE_CONFIG_UNSUPPORTED'
}

export const DEFAULT_VOICE_CONFIG: VoiceConfig = Object.freeze({
  version: 1,
  endSilenceMs: 1200,
  replyAudioEnabled: true,
  duplexPreference: 'speaker-duplex',
  tts: Object.freeze({
    providerId: 'windows-system-speech',
    voiceId: null,
    rate: 0,
    credentialRef: null,
    region: 'cn-beijing',
    workspaceId: '',
    modelId: 'qwen-audio-3.1-tts-flash',
  }),
})

const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const fail = (code: VoiceCodedError['code'], message: string): VoiceCodedError =>
  Object.assign(new TypeError(message), { code })

function isEndSilenceMs(value: unknown): value is VoiceEndSilenceMs {
  const choices = VOICE_LIMITS.silenceChoicesMs
  for (let i = 0; i < choices.length; i++) if (value === choices[i]) return true
  return false
}

function isDuplexPreference(value: unknown): value is VoiceDuplexPreference {
  return value === 'headphones' || value === 'speaker-turn-taking' || value === 'speaker-duplex'
}

function isTtsProviderId(value: unknown): value is VoiceTtsProviderId {
  return value === 'windows-system-speech' || value === 'aliyun-qwen-tts'
}

function isTtsRegion(value: unknown): value is VoiceTtsRegion {
  return value === 'cn-beijing' || value === 'ap-southeast-1'
}

function isTtsModelId(value: unknown): value is VoiceTtsModelId {
  return value === 'qwen-audio-3.1-tts-flash' || value === 'qwen-audio-3.1-tts-plus'
}

export function validateVoiceConfig(value: unknown): VoiceConfig {
  if (!isPlainObject(value)) throw fail('VOICE_CONFIG_INVALID', 'Voice config must be an object')
  if (value.version !== 1) throw fail('VOICE_CONFIG_UNSUPPORTED', `Unsupported voice config version: ${String(value.version)}`)
  const endSilenceMs = value.endSilenceMs ?? DEFAULT_VOICE_CONFIG.endSilenceMs
  if (!isEndSilenceMs(endSilenceMs)) throw fail('VOICE_CONFIG_INVALID', 'endSilenceMs must be 800, 1200, or 1800')
  const replyAudioEnabled = value.replyAudioEnabled ?? true
  if (typeof replyAudioEnabled !== 'boolean') throw fail('VOICE_CONFIG_INVALID', 'replyAudioEnabled must be boolean')
  // A preference is not a device certification. Speaker duplex capture must
  // separately require an enabled AEC track before it acquires call readiness.
  const duplexPreference = value.duplexPreference ?? DEFAULT_VOICE_CONFIG.duplexPreference
  if (!isDuplexPreference(duplexPreference)) throw fail('VOICE_CONFIG_INVALID', 'duplexPreference is invalid')
  const rawTts = value.tts ?? {}
  if (!isPlainObject(rawTts)) throw fail('VOICE_CONFIG_INVALID', 'tts must be an object')
  const providerId = rawTts.providerId ?? DEFAULT_VOICE_CONFIG.tts.providerId
  const voiceId = rawTts.voiceId ?? null
  const rate = rawTts.rate ?? 0
  const credentialRef = rawTts.credentialRef ?? null
  const region = rawTts.region ?? DEFAULT_VOICE_CONFIG.tts.region
  const workspaceId = rawTts.workspaceId ?? ''
  const modelId = rawTts.modelId ?? DEFAULT_VOICE_CONFIG.tts.modelId
  if (!isTtsProviderId(providerId)) throw fail('VOICE_CONFIG_INVALID', 'tts.providerId is unsupported')
  if (voiceId !== null && (typeof voiceId !== 'string' || voiceId.length > 200)) throw fail('VOICE_CONFIG_INVALID', 'tts.voiceId is invalid')
  if (typeof rate !== 'number' || !Number.isInteger(rate) || rate < -10 || rate > 10) throw fail('VOICE_CONFIG_INVALID', 'tts.rate must be an integer from -10 to 10')
  if (credentialRef !== null && credentialRef !== 'DASHSCOPE_API_KEY') throw fail('VOICE_CONFIG_INVALID', 'tts.credentialRef is unsupported')
  if (!isTtsRegion(region)) throw fail('VOICE_CONFIG_INVALID', 'tts.region is unsupported')
  if (typeof workspaceId !== 'string' || workspaceId.length > 128 || (workspaceId && !WORKSPACE_ID_RE.test(workspaceId))) throw fail('VOICE_CONFIG_INVALID', 'tts.workspaceId is invalid')
  if (!isTtsModelId(modelId)) throw fail('VOICE_CONFIG_INVALID', 'tts.modelId is unsupported')
  return {
    version: 1,
    endSilenceMs,
    replyAudioEnabled,
    duplexPreference,
    tts: { providerId, voiceId, rate, credentialRef, region, workspaceId, modelId },
  }
}
