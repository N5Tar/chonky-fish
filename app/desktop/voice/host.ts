/**
 * 桌面语音宿主 HTTP 适配器：
 * 对接 app/desktop/modules/voice.ts 暴露的 /chonkyfish/voice/* 路由（合成、租约、来源登记、设置、前台打断、试听、归档音频）。
 */
import type { DesktopConversationRef, ForegroundExpectedTurn, ForegroundInspectResult, ForegroundInterruptResult, VoiceSourceOperation } from './conversation.ts'

const PREVIEW_BINDING_KEYS = ['providerId', 'modelId', 'region', 'workspaceId', 'credentialRef'] as const
const SSE_BOUNDARY_RE = /\r?\n\r?\n/
const CARRIAGE_RETURN_RE = /\r/g

export interface VoiceHostRoutes {
  readonly voiceCapabilities: string
  readonly voiceSettings: string
  readonly voiceCredentials: string
  readonly voiceSources: string
  readonly voiceCancel: string
  readonly voiceSynthesis: string
  readonly voiceCalls: string
  readonly voiceForeground: string
  readonly voicePreview: string
  readonly voiceAudio: string
  readonly [key: string]: string
}

export interface VoiceAudioFormat {
  readonly codec: 'pcm_s16le' | 'wav'
  readonly sampleRate: number
  readonly channels: 1 | 2
}

export type VoiceSynthesisEvent =
  | { readonly type: 'audio'; readonly data: Uint8Array; readonly format: VoiceAudioFormat }
  | { readonly type: 'complete'; readonly receipt: unknown }

export interface VoiceCapabilitiesInfo {
  readonly ownership?: {
    readonly serviceGeneration?: string
    readonly leaseMs?: number
  }
  readonly synthesis?: {
    readonly supported?: boolean
    readonly reason?: string
    readonly voices?: readonly unknown[]
  }
}

export interface VoiceSettingsPayload {
  readonly tts?: {
    readonly providerId?: string
    readonly voiceId?: string | null
    readonly rate?: number
    readonly credentialRef?: string | null
    readonly region?: string
    readonly workspaceId?: string
    readonly modelId?: string
  }
  readonly credentialConfigured?: boolean
  readonly capabilities?: Record<string, unknown>
}

export interface VoiceCallRef {
  readonly callId?: string | null
  readonly conversation?: DesktopConversationRef | null
}

interface ActiveLease {
  readonly callId: string
  readonly conversationRef: DesktopConversationRef
  readonly serviceGeneration: string
  readonly leaseGeneration: string
}

interface ActiveSynthesis {
  readonly operationId: string
  readonly callId: string
}

export interface CreateDesktopHostVoiceOptions {
  readonly routes?: VoiceHostRoutes | null
  readonly fetcher?: typeof globalThis.fetch
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const makeId = (): string => globalThis.crypto?.randomUUID?.() || `voice-${Date.now()}-${Math.random().toString(16).slice(2)}`
const sameRef = (a: DesktopConversationRef | null | undefined, b: DesktopConversationRef | null | undefined): boolean =>
  Boolean(a && b && a.runtimeId === b.runtimeId && a.conversationId === b.conversationId && a.bindingRevision === b.bindingRevision)
const hostError = (message: string, code: string, extra?: Record<string, unknown>): Error =>
  Object.assign(new Error(message), { code, ...extra })

function errorStatus(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
    ? error.status
    : undefined
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function decodeBase64(value: unknown): Uint8Array {
  if (typeof value !== 'string') throw hostError('Host audio frame is missing base64 data', 'VOICE_AUDIO_FRAME')
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function queryUrl(endpoint: string, values: Record<string, string | number | undefined | null>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null) params.set(key, String(value))
  }
  return `${endpoint}${endpoint.includes('?') ? '&' : '?'}${params.toString()}`
}

function parseSseData(frame: string): string {
  if (!frame.includes('\n')) {
    return frame.startsWith('data:') ? frame.slice(5).trimStart() : ''
  }
  let data = ''
  let start = 0
  while (start <= frame.length) {
    const nl = frame.indexOf('\n', start)
    const end = nl === -1 ? frame.length : nl
    const line = frame.slice(start, end)
    if (line.startsWith('data:')) {
      const piece = line.slice(5).trimStart()
      data = data ? `${data}\n${piece}` : piece
    }
    if (nl === -1) break
    start = nl + 1
  }
  return data
}

function parseAudioFormat(raw: unknown): VoiceAudioFormat | null {
  if (!isRecord(raw)) return null
  const { codec, sampleRate, channels } = raw
  if ((codec !== 'pcm_s16le' && codec !== 'wav') || typeof sampleRate !== 'number' || !Number.isInteger(sampleRate) || (channels !== 1 && channels !== 2)) {
    return null
  }
  return { codec, sampleRate, channels }
}

async function readSse(
  endpoint: string,
  body: Record<string, unknown>,
  fetcher: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<AsyncGenerator<VoiceSynthesisEvent, void, void>> {
  const response = await fetcher(endpoint, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) {
    let payload: unknown = null
    try { payload = await response.json() } catch {}
    const payloadErr = isRecord(payload) && isRecord(payload.error) ? payload.error : null
    const code = typeof payloadErr?.code === 'string' && payloadErr.code ? payloadErr.code : `VOICE_HOST_REQUEST_${response.status}`
    const outcome = typeof payloadErr?.outcome === 'string' && payloadErr.outcome ? payloadErr.outcome : 'not_applied'
    throw hostError(code, code, { status: response.status, outcome })
  }
  if (!response.body?.getReader) {
    throw hostError('Host did not return a readable event stream', 'VOICE_STREAM_UNAVAILABLE', { outcome: 'unknown' })
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let completed = false
  let cancelled = false
  async function* events(): AsyncGenerator<VoiceSynthesisEvent, void, void> {
    try {
      while (true) {
        const { value, done } = await reader.read()
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done })
        let boundary: RegExpExecArray | null
        while ((boundary = SSE_BOUNDARY_RE.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index).replace(CARRIAGE_RETURN_RE, '')
          buffer = buffer.slice(boundary.index + boundary[0].length)
          const data = parseSseData(frame)
          if (!data) continue
          let parsed: unknown
          try { parsed = JSON.parse(data) } catch {
            throw hostError('Host returned an invalid audio event', 'VOICE_STREAM_EVENT_INVALID', { outcome: 'unknown' })
          }
          if (!isRecord(parsed)) {
            throw hostError('Host returned an unknown audio event', 'VOICE_STREAM_EVENT_INVALID', { outcome: 'unknown' })
          }
          if (parsed.type === 'error') {
            const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : 'VOICE_SYNTHESIS_FAILED'
            throw hostError(code, code, { outcome: 'unknown' })
          }
          if (parsed.type === 'audio') {
            const format = parseAudioFormat(parsed.format)
            if (!format) {
              throw hostError('Host returned an unsupported audio format', 'VOICE_AUDIO_FORMAT', { outcome: 'unknown' })
            }
            yield { type: 'audio', data: decodeBase64(parsed.data), format }
          } else if (parsed.type === 'complete') {
            completed = true
            yield { type: 'complete', receipt: parsed.receipt }
            return
          } else {
            throw hostError('Host returned an unknown audio event', 'VOICE_STREAM_EVENT_INVALID', { outcome: 'unknown' })
          }
        }
        if (done) break
      }
    } catch (error: unknown) {
      if ((error instanceof Error && error.name === 'AbortError') || signal?.aborted) cancelled = true
      throw error
    } finally {
      if (!completed) {
        try { await reader.cancel() } catch {}
      }
      try { reader.releaseLock() } catch {}
    }
    if (!completed && !cancelled) {
      throw hostError('Synthesis stream ended before completion', 'VOICE_SYNTHESIS_INCOMPLETE', { outcome: 'unknown' })
    }
  }
  return events()
}

function asObjectRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asCapabilities(value: unknown): VoiceCapabilitiesInfo {
  if (!isRecord(value)) return {}
  const ownership = isRecord(value.ownership)
    ? {
      serviceGeneration: typeof value.ownership.serviceGeneration === 'string' ? value.ownership.serviceGeneration : undefined,
      leaseMs: typeof value.ownership.leaseMs === 'number' ? value.ownership.leaseMs : undefined,
    }
    : undefined
  const synthesis = isRecord(value.synthesis)
    ? {
      supported: typeof value.synthesis.supported === 'boolean' ? value.synthesis.supported : undefined,
      reason: typeof value.synthesis.reason === 'string' ? value.synthesis.reason : undefined,
      voices: Array.isArray(value.synthesis.voices) ? value.synthesis.voices : undefined,
    }
    : undefined
  return { ...value, ownership, synthesis }
}

function asVoiceSettings(value: unknown): VoiceSettingsPayload {
  if (!isRecord(value)) return {}
  const tts = isRecord(value.tts)
    ? {
      providerId: typeof value.tts.providerId === 'string' ? value.tts.providerId : undefined,
      voiceId: typeof value.tts.voiceId === 'string' || value.tts.voiceId === null ? value.tts.voiceId : undefined,
      rate: typeof value.tts.rate === 'number' ? value.tts.rate : undefined,
      credentialRef: typeof value.tts.credentialRef === 'string' || value.tts.credentialRef === null ? value.tts.credentialRef : undefined,
      region: typeof value.tts.region === 'string' ? value.tts.region : undefined,
      workspaceId: typeof value.tts.workspaceId === 'string' ? value.tts.workspaceId : undefined,
      modelId: typeof value.tts.modelId === 'string' ? value.tts.modelId : undefined,
    }
    : undefined
  const capabilities = isRecord(value.capabilities) ? value.capabilities : undefined
  return {
    ...value,
    tts,
    credentialConfigured: typeof value.credentialConfigured === 'boolean' ? value.credentialConfigured : undefined,
    capabilities,
  }
}

function asLeaseResponse(value: unknown): { serviceGeneration?: string; leaseGeneration?: string; expiresInMs?: number } {
  if (!isRecord(value)) return {}
  return {
    serviceGeneration: typeof value.serviceGeneration === 'string' ? value.serviceGeneration : undefined,
    leaseGeneration: typeof value.leaseGeneration === 'string' ? value.leaseGeneration : undefined,
    expiresInMs: typeof value.expiresInMs === 'number' ? value.expiresInMs : undefined,
  }
}

function asExpectedTurn(value: unknown): ForegroundExpectedTurn | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.conversationTurnId !== 'string' || typeof value.responseId !== 'string' || typeof value.stepId !== 'string') {
    return undefined
  }
  return {
    conversationTurnId: value.conversationTurnId,
    responseId: value.responseId,
    stepId: value.stepId,
  }
}

export function createDesktopHostVoice({
  routes,
  fetcher = globalThis.fetch?.bind(globalThis),
}: CreateDesktopHostVoiceOptions = {}) {
  if (!routes || typeof fetcher !== 'function') throw new TypeError('routes and fetch are required')
  const activeRoutes = routes
  const activeFetcher = fetcher
  let hostInfo: VoiceCapabilitiesInfo | null = null
  let voiceSettings: VoiceSettingsPayload | null = null
  let lease: ActiveLease | null = null
  let active: ActiveSynthesis | null = null
  let closed = false
  const ownerId = makeId()

  async function request(
    endpoint: string,
    method: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (closed) throw hostError('Voice Host adapter is closed', 'VOICE_HOST_UNAVAILABLE')
    const response = await activeFetcher(endpoint, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    })
    let payload: unknown = null
    try { payload = await response.json() } catch {}
    if (!response.ok || !isRecord(payload) || payload.ok !== true) {
      const payloadErr = isRecord(payload) && isRecord(payload.error) ? payload.error : null
      const code = typeof payloadErr?.code === 'string' && payloadErr.code ? payloadErr.code : ''
      throw hostError(
        code || `Voice Host request failed (${response.status})`,
        code || 'VOICE_HOST_REQUEST_FAILED',
        { status: response.status },
      )
    }
    return payload.data === undefined ? payload : payload.data
  }

  function callData(callRef: VoiceCallRef | null | undefined) {
    if (!lease || lease.callId !== callRef?.callId || !sameRef(lease.conversationRef, callRef?.conversation)) {
      throw hostError('Voice Host lease is stale', 'STALE_LEASE', { outcome: 'not_applied' })
    }
    return {
      callId: lease.callId,
      ownerId,
      conversationRef: lease.conversationRef,
      serviceGeneration: lease.serviceGeneration,
      leaseGeneration: lease.leaseGeneration,
    }
  }

  function operationId(operation?: VoiceSourceOperation): string {
    return typeof operation?.operationId === 'string' && operation.operationId ? operation.operationId : makeId()
  }

  function previewBinding(binding: unknown): Record<string, unknown> | undefined {
    if (binding === undefined) return undefined
    if (!isRecord(binding)) {
      throw Object.assign(new TypeError('Voice preview binding is invalid'), { code: 'VOICE_PREVIEW_BINDING_INVALID', outcome: 'not_applied' })
    }
    const value: Record<string, unknown> = {}
    for (const key of PREVIEW_BINDING_KEYS) {
      if (Object.hasOwn(binding, key) && binding[key] !== undefined) value[key] = binding[key]
    }
    return value
  }

  async function capabilities(): Promise<VoiceCapabilitiesInfo> {
    hostInfo = asCapabilities(await request(activeRoutes.voiceCapabilities, 'GET'))
    return hostInfo
  }

  async function readVoiceSettings(): Promise<VoiceSettingsPayload> {
    voiceSettings = asVoiceSettings(await request(activeRoutes.voiceSettings, 'GET'))
    return voiceSettings
  }

  async function updateVoiceSettings(tts: unknown): Promise<VoiceSettingsPayload> {
    voiceSettings = asVoiceSettings(await request(activeRoutes.voiceSettings, 'PUT', { tts }))
    return voiceSettings
  }

  async function saveVoiceCredential({ region, apiKey }: { readonly region: string; readonly apiKey: string }) {
    return request(activeRoutes.voiceCredentials, 'PUT', { region, apiKey })
  }

  async function registerVoiceSource({ conversationRef, inputId, submissionId, text, operation }: {
    readonly conversationRef?: DesktopConversationRef
    readonly inputId?: string
    readonly submissionId?: string
    readonly text?: string
    readonly operation?: VoiceSourceOperation
  } = {}): Promise<{ registered?: boolean }> {
    const current = callData({ callId: lease?.callId, conversation: conversationRef })
    const result = asObjectRecord(await request(activeRoutes.voiceSources, 'POST', { ...current, inputId, submissionId, text }, operation?.signal))
    return { ...result, registered: typeof result.registered === 'boolean' ? result.registered : undefined }
  }

  async function releaseVoiceSource({ conversationRef, submissionId, operation }: {
    readonly conversationRef?: DesktopConversationRef
    readonly submissionId?: string
    readonly operation?: VoiceSourceOperation
  } = {}) {
    if (!lease || !sameRef(lease.conversationRef, conversationRef)) return { released: false }
    const current = callData({ callId: lease.callId, conversation: conversationRef })
    if (typeof submissionId !== 'string' || !submissionId) return { released: false }
    return request(activeRoutes.voiceSources, 'POST', { action: 'release', ...current, submissionId }, operation?.signal)
  }

  async function* synthesizeReply(
    { source, voice = {} }: {
      readonly source?: { readonly sessionId?: string; readonly seq?: number }
      readonly voice?: { readonly voiceId?: string | null; readonly rate?: number }
    } = {},
    { operation }: { readonly operation?: VoiceSourceOperation } = {},
  ): AsyncGenerator<VoiceSynthesisEvent, void, void> {
    const current = callData({ callId: lease?.callId, conversation: lease?.conversationRef })
    if (typeof source?.sessionId !== 'string' || !source.sessionId || typeof source.seq !== 'number' || !Number.isSafeInteger(source.seq) || source.seq < 0) {
      throw Object.assign(new TypeError('Voice reply source is invalid'), { code: 'VOICE_SOURCE_INVALID', outcome: 'not_applied' })
    }
    const opId = operationId(operation)
    const signal = operation?.signal
    const run: ActiveSynthesis = { operationId: opId, callId: current.callId }
    active = run
    const cancel = () => {
      const { conversationRef: _ignored, ...cancelLease } = current
      void request(activeRoutes.voiceCancel, 'POST', { ...cancelLease, operationId: opId }).catch(() => {})
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const stream = await readSse(
        activeRoutes.voiceSynthesis,
        { ...current, operationId: opId, source, voiceId: voice?.voiceId ?? null, rate: voice?.rate ?? 0 },
        activeFetcher,
        signal,
      )
      for await (const event of stream) {
        if (active !== run || signal?.aborted) {
          throw hostError('Synthesis was cancelled', 'TTS_CANCELLED', { outcome: 'unknown' })
        }
        yield event
      }
    } finally {
      signal?.removeEventListener('abort', cancel)
      if (active === run) active = null
    }
  }

  const ownership = {
    async acquire({ callRef, conversationRef }: { readonly callRef: { readonly callId: string }; readonly conversationRef: DesktopConversationRef }) {
      const caps = hostInfo || await capabilities()
      const result = asLeaseResponse(await request(
        activeRoutes.voiceCalls,
        'POST',
        { action: 'acquire', callId: callRef.callId, ownerId, conversationRef },
      ))
      const serviceGeneration = result.serviceGeneration || caps.ownership?.serviceGeneration || hostInfo?.ownership?.serviceGeneration
      const leaseGeneration = result.leaseGeneration
      if (!serviceGeneration || !leaseGeneration) {
        lease = null
        throw hostError('Host returned an incomplete voice lease', 'VOICE_LEASE_INVALID')
      }
      lease = { callId: callRef.callId, conversationRef, serviceGeneration, leaseGeneration }
      return { valid: true, scopeId: `${serviceGeneration}:${leaseGeneration}`, leaseMs: result.expiresInMs || caps.ownership?.leaseMs || 15000 }
    },
    async renew({ callRef }: { readonly callRef: VoiceCallRef }) {
      const current = callData(callRef)
      try {
        const result = asLeaseResponse(await request(
          activeRoutes.voiceCalls,
          'POST',
          { action: 'renew', ...current },
        ))
        return { valid: true, scopeId: `${result.serviceGeneration}:${result.leaseGeneration}`, leaseMs: result.expiresInMs || 15000 }
      } catch (error: unknown) {
        if (errorStatus(error) === 409) {
          lease = null
          return { valid: false, reason: errorCode(error) }
        }
        throw error
      }
    },
    async release({ callRef }: { readonly callRef: VoiceCallRef }) {
      if (!lease) return { released: true }
      const current = callData(callRef)
      try { await request(activeRoutes.voiceCalls, 'POST', { action: 'release', ...current }) }
      finally { if (lease?.callId === callRef.callId) lease = null }
      return { released: true }
    },
  }

  const synthesis = {
    async inspect() {
      const settings = voiceSettings || await readVoiceSettings()
      const providerId = settings?.tts?.providerId || 'windows-system-speech'
      const available = providerId === 'aliyun-qwen-tts'
        ? settings?.credentialConfigured === true
        : hostInfo?.synthesis?.supported === true
      return {
        available,
        providerId,
        voices: providerId === 'windows-system-speech' ? hostInfo?.synthesis?.voices || [] : [],
        capabilities: settings?.capabilities || {},
      }
    },
    synthesizeReply,
  }

  async function foregroundRequest(
    action: string,
    conversationRef: DesktopConversationRef,
    fields: Record<string, unknown> = {},
    { includeLease = true }: { readonly includeLease?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    if (!hostInfo) {
      try { await capabilities() } catch { return { status: 'unavailable', reason: 'host-capabilities-unavailable' } }
    }
    const leaseFields = includeLease && lease && sameRef(lease.conversationRef, conversationRef)
      ? (({ conversationRef: _ignored, ...current }) => current)(callData({ callId: lease.callId, conversation: conversationRef }))
      : { serviceGeneration: hostInfo?.ownership?.serviceGeneration }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const run = request(activeRoutes.voiceForeground, 'POST', { ...leaseFields, action, conversationRef, ...fields }, controller?.signal)
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller?.abort()
          reject(hostError('foreground request timed out', 'FOREGROUND_TIMEOUT'))
        }, 1200)
      })
      return asObjectRecord(await Promise.race([run, timeout]))
    } catch (error: unknown) {
      return { status: errorStatus(error) === 409 ? 'stale' : 'unavailable', reason: errorCode(error) || 'host-unavailable' }
    } finally {
      clearTimeout(timer)
    }
  }

  const foreground = {
    async inspect(conversationRef: DesktopConversationRef): Promise<ForegroundInspectResult> {
      const result = await foregroundRequest('inspect', conversationRef)
      const expected = asExpectedTurn(result.expected)
      if (result.available === true && expected) {
        return {
          available: true,
          valid: result.valid !== false,
          running: typeof result.running === 'boolean' ? result.running : undefined,
          expected,
        }
      }
      return {
        available: false,
        valid: result.valid !== false,
        reason: (typeof result.reason === 'string' ? result.reason : undefined)
          || (typeof result.status === 'string' ? result.status : undefined)
          || 'unavailable',
      }
    },
    async interrupt({ conversationRef, interruptionId, expected, acceptedInputId, acceptedSubmissionId }: {
      readonly conversationRef: DesktopConversationRef
      readonly interruptionId: string
      readonly expected: ForegroundExpectedTurn
      readonly acceptedInputId: string
      readonly acceptedSubmissionId: string
    }): Promise<ForegroundInterruptResult> {
      const result = await foregroundRequest(
        'interrupt',
        conversationRef,
        { interruptionId, expected, acceptedInputId, acceptedSubmissionId },
      )
      if (result.status === 'applied' || result.status === 'stale') {
        return {
          status: result.status,
          reason: typeof result.reason === 'string' ? result.reason : undefined,
          interruptionId: typeof result.interruptionId === 'string' ? result.interruptionId : undefined,
        }
      }
      return foreground.query({ conversationRef, interruptionId })
    },
    async query({ conversationRef, interruptionId }: {
      readonly conversationRef: DesktopConversationRef
      readonly interruptionId: string
    }): Promise<ForegroundInterruptResult> {
      const result = await foregroundRequest(
        'query',
        conversationRef,
        { interruptionId },
        { includeLease: false },
      )
      return {
        status: typeof result.status === 'string' ? result.status : undefined,
        reason: typeof result.reason === 'string' ? result.reason : undefined,
        interruptionId: typeof result.interruptionId === 'string' ? result.interruptionId : undefined,
      }
    },
  }

  return {
    capabilities,
    ownership,
    synthesis,
    foreground,
    readVoiceSettings,
    updateVoiceSettings,
    saveVoiceCredential,
    registerVoiceSource,
    releaseVoiceSource,
    synthesizeReply,
    getVoicePreviewCatalog(binding?: unknown) {
      const selected = previewBinding(binding)
      return request(activeRoutes.voicePreview, 'POST', { action: 'catalog', ...(selected === undefined ? {} : { binding: selected }) })
    },
    async *synthesizeVoicePreview(
      { operationId: suppliedOperationId, text, voiceId, rate = 0, emotionTag, binding }: {
        readonly operationId?: string
        readonly text?: string
        readonly voiceId?: string | null
        readonly rate?: number
        readonly emotionTag?: string | null
        readonly binding?: unknown
      } = {},
      { operation }: { readonly operation?: VoiceSourceOperation } = {},
    ): AsyncGenerator<VoiceSynthesisEvent, void, void> {
      const opId = suppliedOperationId || operationId(operation)
      const selected = previewBinding(binding)
      const body: Record<string, unknown> = {
        action: 'synthesize',
        operationId: opId,
        text,
        voiceId,
        rate,
        fresh: true,
        ...(emotionTag ? { emotionTag } : {}),
        ...(selected === undefined ? {} : { binding: selected }),
      }
      const stream = await readSse(activeRoutes.voicePreview, body, activeFetcher, operation?.signal)
      yield* stream
    },
    listStoredAudio(sessionId: string, seqs: readonly number[], { signal }: { readonly signal?: AbortSignal } = {}) {
      return request(queryUrl(activeRoutes.voiceAudio, { sessionId, seqs: seqs.join(',') }), 'GET', undefined, signal)
    },
    async getStoredAudio(audioId: string, sessionId: string, { signal }: { readonly signal?: AbortSignal } = {}) {
      const response = await activeFetcher(queryUrl(activeRoutes.voiceAudio, { audioId, sessionId }), {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      })
      if (!response.ok) {
        let payload: unknown = null
        try { payload = await response.json() } catch {}
        const payloadErr = isRecord(payload) && isRecord(payload.error) ? payload.error : null
        const code = typeof payloadErr?.code === 'string' && payloadErr.code ? payloadErr.code : `VOICE_AUDIO_${response.status}`
        throw hostError(code, code, { status: response.status })
      }
      const mimeType = response.headers?.get?.('content-type')?.split(';')[0]?.trim().toLowerCase() || 'audio/wav'
      if (mimeType !== 'audio/wav') throw hostError('Stored audio format is not supported', 'VOICE_AUDIO_FORMAT')
      return { data: new Uint8Array(await response.arrayBuffer()), format: { codec: 'wav' as const, mimeType } }
    },
    close() {
      if (active && lease) {
        try {
          const { conversationRef: _ignored, ...cancelLease } = callData({ callId: lease.callId, conversation: lease.conversationRef })
          void request(activeRoutes.voiceCancel, 'POST', { ...cancelLease, operationId: active.operationId }).catch(() => {})
        } catch {}
      }
      active = null
      closed = true
      lease = null
      hostInfo = null
      voiceSettings = null
    },
  }
}
