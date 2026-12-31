import type { VoiceTtsModelId, VoiceTtsRegion } from '../../../../core/modules/voice/config.ts'
import { isPlainObject, readErrorCode } from '../../http/json-body.ts'
import { aliyunVoices, type AliyunVoiceEntry } from './aliyun-voices.ts'

const ENDPOINT_BUILDERS: Readonly<Record<VoiceTtsRegion, (workspace: string) => string>> = Object.freeze({
  'cn-beijing': workspace => `https://${workspace}.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer`,
  'ap-southeast-1': workspace => `https://${workspace}.ap-southeast-1.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer`,
})

const MODEL_IDS: ReadonlySet<string> = new Set(['qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-plus'])
const EMOTION_TAGS = Object.freeze([
  'sad', 'amazed', 'angry', 'excited', 'sarcastic', 'curious', 'bored', 'tired',
  'scornful', 'shouting', 'panicked', 'mischievously', 'empathetic', 'whispers',
  'reluctantly', 'crying', 'serious',
] as const)
const EMOTION_TAG_SET: ReadonlySet<string> = new Set(EMOTION_TAGS)
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'total_tokens', 'characters'] as const
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/
const REQUEST_ID_RE = /^[\w-]{1,128}$/
const PROVIDER_CODE_RE = /^[\w.:-]{1,100}$/
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024
const MAX_SSE_PENDING_CHARS = 4 * 1024 * 1024
const MAX_ERROR_BODY_BYTES = 65536

export type AliyunEmotionTag = (typeof EMOTION_TAGS)[number]

export interface VoiceProviderError extends Error {
  code: string
  requestId?: string
  providerCode?: string
}

export interface VoiceAudioFormat {
  codec: string
  sampleRate: number
  channels: number
}

export interface VoiceAudioEvent {
  type: 'audio'
  data: Uint8Array
  format: VoiceAudioFormat
  firstAudioAt?: number
}

export interface VoiceCompleteEvent {
  type: 'complete'
  receipt: Record<string, unknown>
}

export type VoiceProviderEvent = VoiceAudioEvent | VoiceCompleteEvent

export interface VoiceProviderBinding extends Record<string, unknown> {
  readonly providerId?: string
  readonly modelId?: string | null
  readonly region?: string | null
  readonly workspaceId?: string | null
  readonly voiceId?: string | null
  readonly rate?: number
  readonly credentialRef?: string | null
}

export interface VoiceProviderCapabilities {
  supported?: boolean
  providerId?: string
  configured?: boolean
  credentialConfigured?: boolean
  connectionVerified?: boolean
  audioOutput: string
  emotionSupported: boolean
  emotionTags?: string[]
  reason?: string | null
}

export interface VoiceSynthesizeInput {
  readonly binding: VoiceProviderBinding
  readonly text: string
  readonly expressionTag?: string | null
  readonly operationId?: string
  readonly signal?: AbortSignal
  readonly format?: string
}

export interface AliyunTtsResponseLike {
  readonly ok: boolean
  readonly status?: number
  readonly headers?: { get?(name: string): string | null } | null
  readonly body?: AsyncIterable<Uint8Array> | null
}

export type AliyunTtsFetcher = (
  url: string,
  init: RequestInit,
) => Promise<AliyunTtsResponseLike>

export interface CreateAliyunQwenTtsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly getCredential?: (region: string) => string | null | undefined
  readonly fetcher?: AliyunTtsFetcher
  readonly timeoutMs?: number
  readonly maxAudioBytes?: number
}

export interface AliyunQwenTtsProvider {
  readonly id: 'aliyun-qwen-tts'
  inspect(binding?: VoiceProviderBinding | null): VoiceProviderCapabilities
  listVoices(binding?: VoiceProviderBinding | null): Promise<AliyunVoiceEntry[]>
  synthesize(input: VoiceSynthesizeInput): AsyncGenerator<VoiceProviderEvent, void, unknown>
}

function failure(
  code: string,
  message = code,
  extra: { requestId?: string; providerCode?: string } = {},
): VoiceProviderError {
  return Object.assign(new Error(message), { code, ...extra })
}

function isRegion(value: unknown): value is VoiceTtsRegion {
  return value === 'cn-beijing' || value === 'ap-southeast-1'
}

function isModelId(value: unknown): value is VoiceTtsModelId {
  return typeof value === 'string' && MODEL_IDS.has(value)
}

function providerFailure(value: unknown, status = 200): VoiceProviderError {
  const record = isPlainObject(value) ? value : null
  const code = record && typeof record.code === 'string' ? record.code : ''
  const message = record && typeof record.message === 'string' ? record.message : ''
  const requestId = record && typeof record.request_id === 'string' ? record.request_id : ''
  const diagnostic = `${code} ${message}`.toLowerCase()
  const mapped = /invalidapikey|invalid_api_key|invalid api.key|authentication/.test(diagnostic) || status === 401 ? 'INVALID_CREDENTIAL'
    : /insufficient|arrearage|quota|balance/.test(diagnostic) ? 'TTS_QUOTA_EXCEEDED'
    : /throttl|ratelimit|rate.limit/.test(diagnostic) || status === 429 ? 'TTS_RATE_LIMITED'
    : /modelnotfound|model.*not.*(exist|support|found)/.test(diagnostic) ? 'VOICE_MODEL_UNSUPPORTED'
    : /invalidparameter|invalid.parameter|badrequest/.test(diagnostic) || status === 400 ? 'TTS_INVALID_REQUEST'
    : /workspace|accessdenied|forbidden/.test(diagnostic) || status === 403 ? 'TTS_ACCESS_DENIED'
    : 'TTS_PROVIDER_FAILED'
  return failure(mapped, mapped, {
    ...(REQUEST_ID_RE.test(requestId) ? { requestId } : {}),
    ...(code && PROVIDER_CODE_RE.test(code) ? { providerCode: code } : {}),
  })
}

async function responseError(response: AliyunTtsResponseLike): Promise<VoiceProviderError> {
  let bytes = 0
  let body = ''
  const decoder = new TextDecoder('utf-8', { fatal: false })
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength
      if (bytes > MAX_ERROR_BODY_BYTES) break
      body += decoder.decode(chunk, { stream: true })
    }
  }
  body += decoder.decode()
  try {
    return providerFailure(JSON.parse(body), response.status)
  } catch {
    return providerFailure(null, response.status)
  }
}

function validateBinding(binding: VoiceProviderBinding | null | undefined): asserts binding is VoiceProviderBinding & {
  region: VoiceTtsRegion
  workspaceId: string
  modelId: VoiceTtsModelId
  voiceId: string
} {
  if (!binding || binding.providerId !== 'aliyun-qwen-tts') throw failure('VOICE_PROVIDER_UNAVAILABLE')
  if (!isRegion(binding.region) || typeof binding.workspaceId !== 'string' || !WORKSPACE_ID_RE.test(binding.workspaceId)) {
    throw failure('VOICE_PROVIDER_NOT_CONFIGURED')
  }
  if (!isModelId(binding.modelId)) throw failure('VOICE_MODEL_UNSUPPORTED')
  if (typeof binding.voiceId !== 'string' || !binding.voiceId.trim() || binding.voiceId.length > 200) {
    throw failure('VOICE_NOT_CONFIGURED')
  }
}

function findSseBoundary(text: string, start: number): { frameEnd: number; nextStart: number } | null {
  let pos = start
  while (pos < text.length) {
    const lf = text.indexOf('\n', pos)
    if (lf < 0) return null
    const frameEnd = lf > start && text.charCodeAt(lf - 1) === 13 ? lf - 1 : lf
    const next = text.charCodeAt(lf + 1)
    if (next === 10) return { frameEnd, nextStart: lf + 2 }
    if (next === 13 && text.charCodeAt(lf + 2) === 10) return { frameEnd, nextStart: lf + 3 }
    pos = lf + 1
  }
  return null
}

function extractSseData(frame: string): string {
  const lines = frame.split(/\r?\n/)
  let data = ''
  let hasData = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('data:')) continue
    if (hasData) data += '\n'
    data += line.slice(5).trimStart()
    hasData = true
  }
  return data
}

async function* parseSse(body: AsyncIterable<Uint8Array>, signal: AbortSignal | undefined): AsyncGenerator<unknown, void, unknown> {
  let pending = ''
  let received = 0
  let scanFrom = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const chunk of body) {
    if (signal?.aborted) throw failure('TTS_CANCELLED')
    received += chunk.byteLength
    if (received > MAX_RESPONSE_BYTES * 2) throw failure('TTS_LIMIT_EXCEEDED')
    try {
      pending += decoder.decode(chunk, { stream: true })
    } catch {
      throw failure('TTS_INVALID_RESPONSE')
    }
    if (pending.length > MAX_SSE_PENDING_CHARS) throw failure('TTS_INVALID_RESPONSE')
    let start = 0
    let searchAt = scanFrom
    while (true) {
      const boundary = findSseBoundary(pending, searchAt)
      if (!boundary) break
      const frame = pending.slice(start, boundary.frameEnd)
      start = boundary.nextStart
      searchAt = start
      const data = extractSseData(frame)
      if (!data || data === '[DONE]') continue
      let value: unknown
      try {
        value = JSON.parse(data)
      } catch {
        throw failure('TTS_INVALID_RESPONSE')
      }
      yield value
    }
    if (start > 0) pending = pending.slice(start)
    scanFrom = Math.max(0, pending.length - 3)
  }
  try {
    pending += decoder.decode()
  } catch {
    throw failure('TTS_INVALID_RESPONSE')
  }
  if (pending.trim()) {
    const data = extractSseData(pending)
    if (data) {
      let value: unknown
      try {
        value = JSON.parse(data)
      } catch {
        throw failure('TTS_INVALID_RESPONSE')
      }
      yield value
    }
  }
}

function normalizedFormat(format: string): VoiceAudioFormat {
  if (format === 'pcm') return { codec: 'pcm_s16le', sampleRate: 24000, channels: 1 }
  throw failure('TTS_FORMAT_UNSUPPORTED')
}

function normalizedRate(value: unknown = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -10 || value > 10) {
    throw failure('TTS_INVALID_RATE')
  }
  return value < 0 ? 1 + value * 0.05 : 1 + value * 0.1
}

/** One full-text Qwen TTS request. SSE audio frames are transport chunks only. */
export function createAliyunQwenTts({
  env = process.env,
  getCredential,
  fetcher = globalThis.fetch,
  timeoutMs = 60000,
  maxAudioBytes = MAX_RESPONSE_BYTES,
}: CreateAliyunQwenTtsOptions = {}): AliyunQwenTtsProvider {
  if (typeof fetcher !== 'function') throw new TypeError('fetch is required')
  function credentialFor(binding: VoiceProviderBinding | null | undefined): string | null | undefined {
    if (binding?.credentialRef !== 'DASHSCOPE_API_KEY') return null
    const region = typeof binding.region === 'string' ? binding.region : ''
    return getCredential ? getCredential(region) : env.DASHSCOPE_API_KEY
  }
  function inspect(binding?: VoiceProviderBinding | null): VoiceProviderCapabilities {
    const configured = binding?.providerId === 'aliyun-qwen-tts'
    let apiKey: string | null | undefined = null
    try {
      apiKey = credentialFor(binding)
    } catch {
      apiKey = null
    }
    const emotionSupported = isModelId(binding?.modelId)
    return {
      supported: true,
      providerId: 'aliyun-qwen-tts',
      configured,
      credentialConfigured: typeof apiKey === 'string' && apiKey.trim().length > 0,
      connectionVerified: false,
      audioOutput: 'stream',
      emotionSupported,
      emotionTags: emotionSupported ? [...EMOTION_TAGS] : [],
    }
  }
  return {
    id: 'aliyun-qwen-tts',
    inspect,
    async listVoices(binding) {
      if (binding?.providerId !== 'aliyun-qwen-tts' || !isModelId(binding.modelId)) {
        throw failure('VOICE_MODEL_UNSUPPORTED')
      }
      return aliyunVoices(binding)
    },
    synthesize({ binding, text, expressionTag = null, signal, format = 'pcm' }) {
      validateBinding(binding)
      if (typeof text !== 'string' || !text.trim() || text.length > 12000) throw failure('TTS_INVALID_TEXT')
      if (expressionTag !== null && !EMOTION_TAG_SET.has(expressionTag)) throw failure('TTS_INVALID_EXPRESSION')
      const credential = credentialFor(binding)
      if (typeof credential !== 'string' || !credential.trim()) throw failure('MISSING_CREDENTIAL')
      const audioFormat = normalizedFormat(format)
      const url = ENDPOINT_BUILDERS[binding.region](binding.workspaceId)
      const synthesisText = expressionTag ? `[${expressionTag}]${text}` : text
      return (async function* (): AsyncGenerator<VoiceProviderEvent, void, unknown> {
        if (signal?.aborted) throw failure('TTS_CANCELLED')
        const controller = new AbortController()
        const abort = () => controller.abort(failure('TTS_CANCELLED'))
        signal?.addEventListener('abort', abort, { once: true })
        const startedAt = Date.now()
        const timer = setTimeout(() => controller.abort(failure('TTS_TIMEOUT')), timeoutMs)
        let total = 0
        let completed = false
        let firstAudioAt: number | null = null
        let requestId: string | null = null
        const usage: Record<string, number> = {}
        try {
          const response = await fetcher(url, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${credential.trim()}`,
              'content-type': 'application/json',
              'X-DashScope-SSE': 'enable',
              accept: 'text/event-stream',
            },
            body: JSON.stringify({
              model: binding.modelId,
              input: {
                text: synthesisText,
                voice: binding.voiceId,
                format,
                sample_rate: 24000,
                rate: normalizedRate(binding.rate),
              },
            }),
            signal: controller.signal,
            redirect: 'error',
          })
          if (!response.ok) throw await responseError(response)
          if (!response.body) throw failure('TTS_INVALID_RESPONSE')
          const contentType = response.headers?.get?.('content-type') || ''
          if (/application\/json/i.test(contentType)) throw await responseError(response)
          if (contentType && !/^text\/event-stream(?:;|$)/i.test(contentType)) throw failure('TTS_INVALID_RESPONSE')
          for await (const item of parseSse(response.body, controller.signal)) {
            if (!isPlainObject(item)) throw failure('TTS_INVALID_RESPONSE')
            if (item.code) throw providerFailure(item)
            const output = item.output
            if (!isPlainObject(output)) throw failure('TTS_INVALID_RESPONSE')
            if (typeof item.request_id === 'string' && REQUEST_ID_RE.test(item.request_id)) requestId = item.request_id
            if (isPlainObject(item.usage)) {
              for (let i = 0; i < USAGE_KEYS.length; i++) {
                const key = USAGE_KEYS[i]
                const count = item.usage[key]
                if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) usage[key] = count
              }
            }
            if (output.finish_reason && output.finish_reason !== 'null' && output.finish_reason !== 'stop') {
              throw failure('TTS_PROVIDER_FAILED')
            }
            const audio = isPlainObject(output.audio) ? output.audio : null
            const data = audio?.data
            if (data) {
              if (typeof data !== 'string' || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
                throw failure('TTS_INVALID_AUDIO')
              }
              const bytes = Buffer.from(data, 'base64')
              if (!bytes.length || bytes.length > maxAudioBytes || total + bytes.length > maxAudioBytes) {
                throw failure('TTS_LIMIT_EXCEEDED')
              }
              total += bytes.length
              const chunkTime: number = firstAudioAt ?? Date.now()
              firstAudioAt = chunkTime
              yield { type: 'audio', data: new Uint8Array(bytes), format: audioFormat, firstAudioAt: chunkTime }
            }
            if (output.finish_reason === 'stop') {
              if (!total) throw failure('TTS_EMPTY_AUDIO')
              if (total % 2) throw failure('TTS_INVALID_AUDIO')
              completed = true
              const audioStart = firstAudioAt ?? startedAt
              yield {
                type: 'complete',
                receipt: {
                  requestId,
                  bytes: total,
                  firstAudioMs: audioStart - startedAt,
                  elapsedMs: Date.now() - startedAt,
                  durationMs: Math.round(total / 48),
                  usage,
                },
              }
              return
            }
          }
          if (!completed) throw failure('TTS_INCOMPLETE')
        } catch (error) {
          if (controller.signal.aborted) {
            const reason: unknown = controller.signal.reason
            if (readErrorCode(reason)) throw reason
            throw failure(signal?.aborted ? 'TTS_CANCELLED' : 'TTS_TIMEOUT')
          }
          const code = readErrorCode(error)
          if (code && code !== 'ECONNRESET' && code !== 'ETIMEDOUT') throw error
          throw failure('TTS_NETWORK_ERROR')
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          if (!completed) controller.abort()
        }
      })()
    },
  }
}
