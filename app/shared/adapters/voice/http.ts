import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_VOICE_CONFIG, validateVoiceConfig, type VoiceConfig } from '../../../../core/modules/voice/config.ts'
import { VOICE_LIMITS } from '../../../../core/modules/voice/limits.ts'
import { messageText, parseSpeechReply } from '../../../../core/modules/voice/speech-text.ts'
import {
  codedError,
  hasOnlyKeys,
  hasStrictJsonUtf8ContentType,
  hasValidContentLength,
  isPlainObject,
  readErrorCode,
  readJsonBody,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../../http/json-body.ts'
import { runtimeInfo } from '../../platform/index.ts'
import { createVoiceCredentials, type VoiceCredentialsStore } from '../../storage/voice/credentials.ts'
import { createVoiceRepository, createVoiceWavHeader } from '../../storage/voice/repository.ts'
import {
  createVoiceOperationManager,
  type VoiceOperationManager,
  type VoiceOperationProvider,
} from '../../voice/operations.ts'
import { createVoiceProviders, type VoiceProviderBinding } from '../../voice/providers/index.ts'

const REQUEST_ID_RE = /^[\w-]{1,128}$/
const PROVIDER_CODE_RE = /^[\w.:-]{1,100}$/
const SHA256_RE = /^[0-9a-f]{64}$/i
const DIGITS_RE = /^\d+$/
const JS_EXT_RE = /\.(?:m?js)$/
const LEASE_MS = 15_000
const RENEW_MS = 5_000

const REF_KEYS = ['runtimeId', 'conversationId', 'bindingRevision'] as const
const REF_KEY_SET = new Set<string>(REF_KEYS)
const SETTINGS_KEYS = new Set(['tts'])
const CREDENTIALS_KEYS = new Set(['region', 'apiKey'])
const PREVIEW_BINDING_KEYS = new Set(['providerId', 'modelId', 'region', 'workspaceId', 'credentialRef'])
const PREVIEW_CATALOG_KEYS = new Set(['action', 'binding'])
const PREVIEW_SYNTH_KEYS = new Set(['action', 'binding', 'operationId', 'text', 'voiceId', 'rate', 'emotionTag', 'fresh', 'outputFormat'])
const SOURCE_KEYS = new Set(['action', 'callId', 'ownerId', 'serviceGeneration', 'leaseGeneration', 'conversationRef', 'inputId', 'submissionId', 'text'])
const CALL_ACQUIRE_KEYS = new Set(['action', 'callId', 'ownerId', 'conversationRef'])
const CALL_LEASE_KEYS = new Set(['action', 'callId', 'ownerId', 'conversationRef', 'serviceGeneration', 'leaseGeneration'])
const FOREGROUND_INSPECT_KEYS = new Set(['action', 'callId', 'ownerId', 'conversationRef', 'serviceGeneration', 'leaseGeneration'])
const FOREGROUND_QUERY_KEYS = new Set([...FOREGROUND_INSPECT_KEYS, 'interruptionId'])
const FOREGROUND_INTERRUPT_KEYS = new Set([...FOREGROUND_QUERY_KEYS, 'expected', 'acceptedInputId', 'acceptedSubmissionId'])
const EXPECTED_TURN_KEYS = ['conversationTurnId', 'responseId', 'stepId'] as const
const EXPECTED_TURN_KEY_SET = new Set<string>(EXPECTED_TURN_KEYS)
const SYNTH_KEYS = new Set(['callId', 'ownerId', 'leaseGeneration', 'serviceGeneration', 'operationId', 'conversationRef', 'source', 'voiceId', 'rate'])
const SOURCE_REF_KEYS = new Set(['sessionId', 'seq'])
const CANCEL_KEYS = new Set(['callId', 'ownerId', 'leaseGeneration', 'serviceGeneration', 'operationId'])
const ASSET_NAMES = new Set([
  'silero_vad.onnx',
  'onnxruntime-web.min.js',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
  'vad.worker.js',
  'capture.worklet.js',
])
const WORKER_ASSET_SOURCES = new Map<string, string>([
  ['vad.worker.js', 'vad.worker.ts'],
  ['capture.worklet.js', 'capture.worklet.ts'],
])

const VOICE_ERROR_STATUSES = new Map<string, number>([
  ['VOICE_CREDENTIAL_INVALID', 400],
  ['VOICE_CREDENTIAL_STORE_UNAVAILABLE', 503],
  ['TTS_NETWORK_ERROR', 502],
  ['TTS_INVALID_RESPONSE', 502],
  ['TTS_RATE_LIMITED', 429],
  ['TTS_QUOTA_EXCEEDED', 402],
  ['TTS_ACCESS_DENIED', 403],
  ['TTS_INVALID_REQUEST', 400],
  ['VOICE_MODEL_UNSUPPORTED', 400],
  ['UNAUTHORIZED', 401],
  ['FORBIDDEN', 403],
  ['METHOD_NOT_ALLOWED', 405],
  ['UNSUPPORTED_MEDIA_TYPE', 415],
  ['LIMIT_EXCEEDED', 413],
  ['INVALID_ARGUMENT', 400],
  ['STALE_LEASE', 409],
  ['LEASE_REQUIRED', 409],
  ['VOICE_BUSY', 409],
  ['VOICE_OPERATION_IN_PROGRESS', 409],
  ['VOICE_OPERATION_CONFLICT', 409],
  ['VOICE_OPERATION_ALREADY_COMPLETED', 409],
  ['VOICE_SOURCE_CONFLICT', 409],
  ['VOICE_SOURCE_CAPACITY', 409],
  ['VOICE_SOURCE_UNAVAILABLE', 503],
  ['VOICE_SOURCE_STALE', 409],
  ['VOICE_SOURCE_REJECTED', 409],
  ['VOICE_SCOPE_DENIED', 403],
  ['VOICE_AUDIO_NOT_FOUND', 404],
  ['VOICE_AUDIO_CORRUPT', 404],
  ['VOICE_AUDIO_READ_TIMEOUT', 504],
  ['VOICE_STORE_UNAVAILABLE', 503],
  ['VOICE_PROVIDER_NOT_CONFIGURED', 409],
  ['UNSUPPORTED', 501],
  ['TTS_INVALID_TEXT', 400],
  ['TTS_INVALID_EXPRESSION', 400],
  ['TTS_CANCELLED', 409],
  ['TTS_TIMEOUT', 504],
  ['TTS_LIMIT_EXCEEDED', 413],
  ['TTS_PROVIDER_FAILED', 502],
  ['TTS_INCOMPLETE', 502],
  ['TTS_INVALID_WAV', 502],
  ['TTS_INVALID_AUDIO', 502],
  ['MISSING_CREDENTIAL', 409],
  ['INVALID_CREDENTIAL', 403],
  ['VOICE_BINDING_STALE', 409],
  ['MIGRATION_BUSY', 409],
])

interface ConversationRef {
  readonly runtimeId: string
  readonly conversationId: string
  readonly bindingRevision: string
}

interface ActiveLease {
  readonly callId: string
  readonly ownerId: string
  readonly conversationRef: ConversationRef
  readonly leaseGeneration: string
  expiresAt: number
}

interface ActiveSynthesis {
  readonly callId: string
  readonly ownerId: string
  readonly operationId: string
  readonly controller: AbortController
  cancel?: (reason?: string) => void
}

interface AssetEntry {
  readonly name: string
  readonly file: string
  readonly key: string
  readonly sha256: string
  readonly bytes: number
}

interface LoadedManifest {
  readonly manifest: Record<string, unknown>
  readonly entries: ReadonlyMap<string, AssetEntry>
}

interface StreamEvent {
  readonly type?: string
  readonly data?: Uint8Array
  readonly format?: { readonly codec?: string; readonly sampleRate?: number; readonly channels?: number }
  readonly receipt?: Record<string, unknown>
}

interface ProviderCapability {
  readonly supported?: boolean
  readonly audioOutput?: string
  readonly emotionSupported?: boolean
  readonly emotionTags?: readonly string[]
  readonly credentialConfigured?: boolean
  readonly providerId?: string
  readonly reason?: string | null
}

type ProviderBinding = VoiceProviderBinding

interface VoiceProviderLike {
  readonly id?: string
  inspect(binding: ProviderBinding): ProviderCapability
  listVoices(binding: ProviderBinding): Promise<readonly unknown[]>
  synthesize: VoiceOperationProvider['synthesize']
}

interface VoiceProviderRegistryLike {
  getBinding(): ProviderBinding
  getProvider(): {
    readonly providerId?: string
    readonly modelId?: string | null
    readonly voiceId?: string | null
    readonly binding: ProviderBinding
    readonly credentialConfigured?: boolean
  } | null
  providerFor(binding: ProviderBinding): VoiceProviderLike | null
  inspect(binding: ProviderBinding): ProviderCapability
  close?(): void
}

type RealVoiceRepository = ReturnType<typeof createVoiceRepository>
type VoiceRepositoryPort =
  Pick<RealVoiceRepository, 'getPreview' | 'readPreview' | 'storePreview' | 'listAudio' | 'invalidateSource' | 'readAudio'>
  & Partial<Pick<RealVoiceRepository, 'beginAudio' | 'saveLabelRule' | 'getLabelRule' | 'invalidatePreview' | 'close'>>

type VoiceConfigValue = VoiceConfig | Record<string, unknown>

function parseLabelRuleRequest(value: unknown): { requestId: string; owner: { namespaceId: string; sessionId: string }; rule: unknown } | null {
  if (!isPlainObject(value) || typeof value.requestId !== 'string' || !isPlainObject(value.owner)) return null
  if (typeof value.owner.namespaceId !== 'string' || typeof value.owner.sessionId !== 'string') return null
  return {
    requestId: value.requestId,
    owner: { namespaceId: value.owner.namespaceId, sessionId: value.owner.sessionId },
    rule: value.rule,
  }
}

interface ValidatedLabelRule {
  readonly providerId: string
  readonly modelId: string | null
  readonly voiceId: string | null
  readonly tags: string[]
}

const isList: (value: unknown) => value is readonly unknown[] = Array.isArray

function parseLabelRule(raw: unknown): ValidatedLabelRule | null {
  if (!isPlainObject(raw) || typeof raw.providerId !== 'string' || !isList(raw.tags)) return null
  if (raw.modelId !== undefined && raw.modelId !== null && typeof raw.modelId !== 'string') return null
  if (raw.voiceId !== undefined && raw.voiceId !== null && typeof raw.voiceId !== 'string') return null
  const tags: string[] = []
  for (const tag of raw.tags) {
    if (typeof tag === 'string') tags.push(tag)
  }
  return {
    providerId: raw.providerId,
    modelId: raw.modelId ?? null,
    voiceId: raw.voiceId ?? null,
    tags,
  }
}

type VoiceOperationManagerLike = Pick<VoiceOperationManager, 'setRepository' | 'run' | 'close'>

export interface VoiceRoutesPorts {
  readonly connection: { requestRejection(request: HttpRequestLike): number | undefined }
  readonly webServer: {
    register(route: {
      readonly kind: 'exact'
      readonly path: string
      handler(request: HttpRequestLike, response: HttpResponseLike): Promise<void>
    }): () => void
  }
}

export interface VoiceRoutesResources {
  readonly home?: string
  readonly paths?: {
    readonly voice?: string
    readonly voiceDatabase?: string
    readonly voiceCredentials?: string
  }
  readonly routes: {
    readonly voiceCapabilities: string
    readonly voiceSettings: string
    readonly voiceCredentials?: string
    readonly voiceSources: string
    readonly voicePreview: string
    readonly voiceCalls: string
    readonly voiceForeground: string
    readonly voiceSynthesis: string
    readonly voiceAudio: string
    readonly voiceCancel: string
    readonly voiceAssets: string
  }
  readonly limits: {
    readonly voiceControlBodyBytes: number
    readonly voiceSourceBodyBytes: number
    readonly voiceSourceTextChars: number
    readonly voiceSynthesisBodyBytes: number
    readonly voiceTextChars: number
    readonly voicePreviewTextChars: number
    readonly voiceWavBytes: number
    readonly voiceMaxSavedBytes: number
    readonly voiceMaxSavedFiles: number
    readonly voiceRetentionMs: number
  }
  isMigrationBusy?(): boolean
  getConfig(): { readonly voice?: VoiceConfigValue | null } | null | undefined
  updateConfig(patch: { voice: VoiceConfig }): Promise<{ readonly voice?: VoiceConfigValue | null } | undefined | void>
}

export interface VoiceSessionEvent {
  readonly seq?: number
  readonly type?: string
  readonly surface?: string
  readonly surfaceOp?: string
  readonly data?: {
    readonly turn?: number
    readonly step?: number
    readonly message?: { readonly content?: unknown }
  }
}

export interface ExpectedTurn {
  readonly conversationTurnId: string
  readonly responseId: string
  readonly stepId: string
}

export interface RegisterVoiceRoutesOptions {
  readonly resources: VoiceRoutesResources
  readonly namespaceId?: string
  readonly ready: Promise<unknown>
  readonly isClosed?: () => boolean
  readonly assetRoot: string
  readonly tts?: unknown
  readonly foreground?: {
    inspect(ref: ConversationRef): Promise<unknown> | unknown
    query(input: { conversationRef: ConversationRef; interruptionId: string }): Promise<unknown> | unknown
    interrupt(input: {
      conversationRef: ConversationRef
      interruptionId: string
      expected: ExpectedTurn
      acceptedInputId: string
      acceptedSubmissionId: string
    }): Promise<unknown> | unknown
    dispose?(): void
  } | null
  readonly sourcePolicy?: {
    register?(input: {
      conversationRef: ConversationRef
      inputId: string
      submissionId: string
      text: string
      callRef: { callId: string; ownerId: string }
    }): Promise<{ readonly duplicate?: boolean } | null | undefined> | { readonly duplicate?: boolean } | null | undefined
    release?(input: {
      conversationRef: ConversationRef
      submissionId: string
      callRef: { callId: string; ownerId: string }
    }): Promise<unknown> | unknown
    assertReply?(input: {
      conversationRef: ConversationRef
      source: { sessionId: string; seq: number }
      event: VoiceSessionEvent
    }): boolean
    dispose?(): void
    close?(): void
  } | null
  readonly sessionQuery?: {
    listEvents(sessionId: string): Promise<readonly VoiceSessionEvent[]> | readonly VoiceSessionEvent[]
    readEvent(input: {
      sessionId: string
      seq: number
      before: number
      after: number
    }): Promise<{ readonly target?: VoiceSessionEvent | null; readonly event?: VoiceSessionEvent | null } | null | undefined>
      | { readonly target?: VoiceSessionEvent | null; readonly event?: VoiceSessionEvent | null }
      | null
      | undefined
  } | null
  readonly isVisibleOwnedSession?: (sessionId: string) => Promise<boolean> | boolean
  readonly repository?: VoiceRepositoryPort
  readonly providers?: VoiceProviderRegistryLike
  readonly credentials?: VoiceCredentialsStore
  readonly logger?: { warn?(...args: unknown[]): void }
}

export interface RegisteredVoiceRoutes {
  readonly repository: {
    readonly modelHistoryProjectionVerified: false
    saveLabelRule(value: unknown): boolean
    getLabelRule(value: unknown): unknown
  }
  isConversationActive(sessionId: string): boolean
  close(): void
  inspect(): {
    readonly serviceGeneration: string
    readonly lease: { readonly callId: string; readonly ownerId: string; readonly expiresAt: number } | null
    readonly synthesizing: boolean
  }
}

function publicError(error: unknown): Record<string, string> {
  const code = readErrorCode(error) || 'VOICE_FAILED'
  const out: Record<string, string> = { code }
  if (error !== null && typeof error === 'object') {
    if ('requestId' in error && typeof error.requestId === 'string' && REQUEST_ID_RE.test(error.requestId)) {
      out.requestId = error.requestId
    }
    if ('providerCode' in error && typeof error.providerCode === 'string' && PROVIDER_CODE_RE.test(error.providerCode)) {
      out.providerCode = error.providerCode
    }
  }
  return out
}

function voiceErrorStatus(code: string | undefined): number {
  if (code === undefined) return 500
  return VOICE_ERROR_STATUSES.get(code) ?? 500
}

function sendJson(res: HttpResponseLike, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

async function readJson(req: HttpRequestLike, maxBytes: number): Promise<unknown> {
  if (!hasStrictJsonUtf8ContentType(req.headers, false)) throw codedError('UNSUPPORTED_MEDIA_TYPE')
  if (!hasValidContentLength(req.headers, maxBytes)) throw codedError('LIMIT_EXCEEDED')
  return readJsonBody(req, maxBytes, {
    empty: 'error',
    fatalUtf8: true,
    onLimit: 'stop',
    invalidCode: 'INVALID_ARGUMENT',
    tooLargeCode: 'LIMIT_EXCEEDED',
  })
}

function isPlainId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
}

function parseConversationRef(value: unknown): ConversationRef | null {
  if (!isPlainObject(value) || !hasOnlyKeys(value, REF_KEY_SET)) return null
  const { runtimeId, conversationId, bindingRevision } = value
  if (
    typeof runtimeId !== 'string' || runtimeId.length === 0 || runtimeId.length > 512
    || typeof conversationId !== 'string' || conversationId.length === 0 || conversationId.length > 512
    || typeof bindingRevision !== 'string' || bindingRevision.length === 0 || bindingRevision.length > 512
  ) {
    return null
  }
  return { runtimeId, conversationId, bindingRevision }
}

function equalRef(a: ConversationRef | null | undefined, b: ConversationRef | null | undefined): boolean {
  return Boolean(
    a && b
    && a.runtimeId === b.runtimeId
    && a.conversationId === b.conversationId
    && a.bindingRevision === b.bindingRevision,
  )
}

function parseExpectedTurn(value: unknown): ExpectedTurn | null {
  if (!isPlainObject(value) || !hasOnlyKeys(value, EXPECTED_TURN_KEY_SET)) return null
  const { conversationTurnId, responseId, stepId } = value
  if (!isPlainId(conversationTurnId) || !isPlainId(responseId) || !isPlainId(stepId)) return null
  return { conversationTurnId, responseId, stepId }
}

function parseAssetManifest(text: string): LoadedManifest {
  const manifest: unknown = JSON.parse(text)
  if (!isPlainObject(manifest) || manifest.version !== 1 || !isPlainObject(manifest.files)) {
    throw codedError('ASSET_MANIFEST_INVALID', 'Invalid voice asset manifest')
  }
  const entries = new Map<string, AssetEntry>()
  for (const [name, entry] of Object.entries(manifest.files)) {
    if (
      !isPlainObject(entry)
      || typeof entry.file !== 'string'
      || !ASSET_NAMES.has(entry.file)
      || typeof entry.sha256 !== 'string'
      || !SHA256_RE.test(entry.sha256)
      || typeof entry.bytes !== 'number'
      || !Number.isSafeInteger(entry.bytes)
      || entry.bytes < 1
      || typeof entry.key !== 'string'
      || !entry.key.includes(entry.sha256)
    ) {
      throw codedError('ASSET_MANIFEST_INVALID', `Invalid voice asset entry: ${name}`)
    }
    entries.set(entry.key, {
      name,
      file: entry.file,
      key: entry.key,
      sha256: entry.sha256,
      bytes: entry.bytes,
    })
  }
  return { manifest, entries }
}

/** Host-only system synthesis, call ownership, capabilities, and fixed asset map. */
export function registerVoiceRoutes(
  { connection, webServer }: VoiceRoutesPorts,
  {
    resources,
    namespaceId = resources.home || 'chonkyfish',
    ready,
    isClosed = () => false,
    assetRoot,
    tts,
    foreground,
    sourcePolicy,
    sessionQuery,
    isVisibleOwnedSession,
    repository: suppliedRepository,
    providers: suppliedProviders,
    credentials: suppliedCredentials,
    logger,
  }: RegisterVoiceRoutesOptions,
): RegisteredVoiceRoutes {
  if (typeof connection?.requestRejection !== 'function') {
    throw new Error('Connection request authentication is required for voice routes')
  }
  const serviceGeneration = randomUUID()
  const credentials: VoiceCredentialsStore = suppliedCredentials || createVoiceCredentials({ path: resources.paths?.voiceCredentials })
  const providerRegistry: VoiceProviderRegistryLike = suppliedProviders
    || createVoiceProviders({ getConfig: () => resources.getConfig(), windowsTts: tts, credentials })
  const operations: VoiceOperationManagerLike = createVoiceOperationManager({ repository: null, logger })
  let repository: VoiceRepositoryPort | null = suppliedRepository || null
  let repositoryPromise: Promise<VoiceRepositoryPort | null> | null = null
  const sourcePolicyRepository = Object.freeze({
    modelHistoryProjectionVerified: false as const,
    saveLabelRule(value: unknown): boolean {
      const parsed = parseLabelRuleRequest(value)
      return parsed !== null && repository?.saveLabelRule?.(parsed) === true
    },
    getLabelRule(value: unknown): unknown {
      const parsed = parseLabelRuleRequest(value)
      if (!parsed) return null
      return repository?.getLabelRule?.({ requestId: parsed.requestId, owner: parsed.owner }) || null
    },
  })
  let lease: ActiveLease | null = null
  let activeSynthesis: ActiveSynthesis | null = null
  let closed = false
  let serial: Promise<unknown> = Promise.resolve()
  const serialize = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const result = serial.then(fn)
    serial = result.catch(() => {})
    return result
  }

  const routes = resources.routes
  const assetDirectory = resolve(assetRoot)
  // The model/runtime manifest lives under web/assets, while the small
  // application worker sources live one level above. Keep that mapping fixed
  // by logical filename; never accept manifest-supplied relative paths.
  const parentWebDirectory = resolve(assetDirectory, '..')
  const assetPathFor = (name: string): string => {
    const workerSource = WORKER_ASSET_SOURCES.get(name)
    return workerSource
      ? resolve(parentWebDirectory, workerSource)
      : resolve(assetDirectory, name)
  }
  let assetManifestPromise: Promise<LoadedManifest> | undefined
  const verifiedAssetBytes = new Map<string, Buffer>()
  function loadAssetManifest(): Promise<LoadedManifest> {
    if (!assetManifestPromise) {
      assetManifestPromise = readFile(join(assetDirectory, 'manifest.json'), 'utf8')
        .then(parseAssetManifest)
        .catch((error: unknown) => {
          assetManifestPromise = undefined
          throw error
        })
    }
    return assetManifestPromise
  }

  function auth(req: HttpRequestLike, res: HttpResponseLike): boolean {
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return true
    sendJson(res, rejection, { ok: false, error: { code: rejection === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN' } })
    return false
  }

  function stopSynthesis(): void {
    if (activeSynthesis) {
      activeSynthesis.controller.abort()
      activeSynthesis = null
    }
  }

  function liveLease(callId: string, ownerId: string, generation: string): boolean {
    if (!lease || lease.expiresAt <= Date.now()) {
      lease = null
      stopSynthesis()
      return false
    }
    return lease.callId === callId && lease.ownerId === ownerId && lease.leaseGeneration === generation
  }

  function checkActiveLease(callId: string, ownerId: string, generation: string, ref?: ConversationRef): ActiveLease {
    if (!liveLease(callId, ownerId, generation) || !lease) throw codedError('STALE_LEASE')
    if (ref && !equalRef(lease.conversationRef, ref)) throw codedError('STALE_LEASE')
    return lease
  }

  function unavailable(): boolean {
    return closed || isClosed()
  }

  function register(path: string, handler: (req: HttpRequestLike, res: HttpResponseLike) => Promise<void>): () => void {
    return webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        if (!auth(req, res)) return
        try {
          await ready
          if (unavailable()) {
            sendJson(res, 503, { ok: false, error: { code: 'UNAVAILABLE' } })
            return
          }
          if (resources.isMigrationBusy?.()) {
            sendJson(res, 409, { ok: false, error: { code: 'MIGRATION_BUSY' } })
            return
          }
          await handler(req, res)
        } catch (error) {
          sendJson(res, voiceErrorStatus(readErrorCode(error)), { ok: false, error: publicError(error) })
        }
      },
    })
  }

  const registrations: Array<() => void> = []
  const getRepository = async (): Promise<VoiceRepositoryPort | null> => {
    if (repository) return repository
    const voiceDir = resources.paths?.voice
    const dbPath = resources.paths?.voiceDatabase
    if (!voiceDir || !dbPath) return null
    if (!repositoryPromise) {
      repositoryPromise = import('node:sqlite').then(({ DatabaseSync }) => {
        const created: VoiceRepositoryPort = createVoiceRepository({
          root: voiceDir,
          dbPath,
          DatabaseSync,
          maxBytes: resources.limits.voiceMaxSavedBytes,
          maxFiles: resources.limits.voiceMaxSavedFiles,
          retentionMs: resources.limits.voiceRetentionMs,
        })
        repository = created
        return created
      }).catch((error: unknown) => {
        repositoryPromise = null
        try {
          logger?.warn?.('[chonkyfish/voice] voice archive unavailable', readErrorCode(error) || error)
        } catch {
          /* ignore logger failure */
        }
        return null
      })
    }
    return repositoryPromise
  }

  const ownerFor = (sessionId: string) => ({ namespaceId: String(namespaceId), sessionId })

  async function currentAssistantSeqs(sessionId: string): Promise<Set<number>> {
    if (typeof sessionQuery?.listEvents !== 'function') throw codedError('VOICE_SOURCE_UNAVAILABLE')
    const events = await sessionQuery.listEvents(sessionId)
    const seqs = new Set<number>()
    if (!isList(events)) return seqs
    for (const item of events) {
      if (!isPlainObject(item)) continue
      if (item.type === 'assistant/message' && (!item.surface || item.surface === 'current')) {
        const seq = Number(item.seq)
        if (Number.isSafeInteger(seq)) seqs.add(seq)
      }
    }
    return seqs
  }

  const currentVoice = (): unknown => resources.getConfig()?.voice || null

  function previewBinding(value: unknown): ProviderBinding {
    if (value === undefined) return { ...providerRegistry.getBinding() }
    if (!isPlainObject(value) || !hasOnlyKeys(value, PREVIEW_BINDING_KEYS) || typeof value.providerId !== 'string') {
      throw codedError('INVALID_ARGUMENT')
    }
    try {
      return { ...validateVoiceConfig({ ...DEFAULT_VOICE_CONFIG, tts: { ...DEFAULT_VOICE_CONFIG.tts, ...value } }).tts }
    } catch {
      throw codedError('INVALID_ARGUMENT')
    }
  }

  const publicSettings = (storedVoice: VoiceConfigValue | null = null) => {
    const rawVoice: unknown = storedVoice || currentVoice()
    const voiceObj = isPlainObject(rawVoice) ? rawVoice : null
    const rawTts = voiceObj ? voiceObj.tts : undefined
    const binding: Record<string, unknown> = isPlainObject(rawTts) ? { ...rawTts } : {}
    const provider = providerRegistry.getProvider()
    const providerInfo: ProviderCapability = provider
      ? providerRegistry.inspect(provider.binding)
      : { supported: false, audioOutput: 'unknown', emotionSupported: false, emotionTags: [] }
    const credentialConfigured = provider?.credentialConfigured === true
    return {
      version: voiceObj?.version || 1,
      tts: binding,
      credentialConfigured,
      capabilities: {
        providerId: provider?.providerId || binding.providerId,
        audioOutput: providerInfo.audioOutput || 'unknown',
        emotionSupported: providerInfo.emotionSupported === true,
        emotionTags: providerInfo.emotionTags || [],
        conversationEmotionEnabled: false,
        stream: providerInfo.audioOutput === 'stream',
      },
    }
  }

  const sse = (value: Record<string, unknown>): string => `data: ${JSON.stringify(value)}\n\n`

  async function writeSse(res: HttpResponseLike, value: Record<string, unknown>): Promise<void> {
    if (res.destroyed || res.writableEnded) throw codedError('TTS_CANCELLED', 'Client disconnected')
    const write = res.write?.bind(res)
    if (!write) throw codedError('TTS_CANCELLED', 'Response stream unavailable')
    if (!write(sse(value))) {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        const cleanup = () => {
          res.off?.('drain', onDone)
          res.off?.('close', onError)
          res.off?.('error', onError)
        }
        const onDone = () => {
          cleanup()
          resolveWrite()
        }
        const onError = (error?: unknown) => {
          cleanup()
          rejectWrite(error ?? codedError('TTS_CANCELLED', 'Client disconnected'))
        }
        res.once?.('drain', onDone)
        res.once?.('close', onError)
        res.once?.('error', onError)
      })
    }
  }

  async function streamEvents(
    res: HttpResponseLike,
    iterable: AsyncIterable<StreamEvent>,
    onCancel?: () => void,
  ): Promise<void> {
    if (res.destroyed || res.writableEnded) {
      onCancel?.()
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      connection: 'keep-alive',
    })
    let ended = false
    const onClose = () => {
      if (!ended) onCancel?.()
    }
    res.once?.('close', onClose)
    try {
      for await (const event of iterable) {
        if (event.type === 'audio' && event.data) {
          await writeSse(res, { type: 'audio', data: Buffer.from(event.data).toString('base64'), format: event.format })
        } else if (event.type === 'complete') {
          await writeSse(res, { type: 'complete', receipt: event.receipt || {} })
        }
      }
    } catch (error) {
      if (!res.destroyed && !res.writableEnded) {
        try {
          await writeSse(res, { type: 'error', ...publicError(error) })
        } catch {
          /* ignore write failure after disconnect */
        }
      }
    } finally {
      ended = true
      res.off?.('close', onClose)
      if (!res.writableEnded && !res.destroyed) res.end()
    }
  }

  registrations.push(register(routes.voiceCapabilities, async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const binding = providerRegistry.getBinding()
    const provider = providerRegistry.providerFor(binding)
    const capability: ProviderCapability = provider?.inspect(binding)
      || { supported: false, providerId: binding.providerId, reason: 'VOICE_PROVIDER_UNAVAILABLE' }
    let voices: readonly unknown[] = []
    if (capability.supported && provider) {
      try {
        voices = await provider.listVoices(binding)
      } catch {
        voices = []
      }
    }
    const runtime = runtimeInfo()
    const body = {
      ok: true,
      contractVersion: 1,
      host: { ...runtime, local: runtime.os === 'win32' },
      synthesis: {
        ...capability,
        providerId: binding.providerId,
        modelId: binding.modelId || null,
        voiceId: binding.voiceId || null,
        voices,
      },
      ownership: {
        available: !lease || lease.expiresAt <= Date.now(),
        serviceGeneration,
        leaseMs: LEASE_MS,
        renewMs: RENEW_MS,
      },
      assets: { endpoint: routes.voiceAssets },
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body))
  }))

  registrations.push(register(routes.voiceSettings, async (req, res) => {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, data: publicSettings() })
      return
    }
    if (req.method !== 'PUT') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const data = await readJson(req, resources.limits.voiceControlBodyBytes)
    if (!isPlainObject(data) || !hasOnlyKeys(data, SETTINGS_KEYS)) throw codedError('INVALID_ARGUMENT')
    const rawCurrent = currentVoice()
    const currentObj: Record<string, unknown> = isPlainObject(rawCurrent) ? rawCurrent : {}
    const currentTts: Record<string, unknown> = isPlainObject(currentObj.tts) ? currentObj.tts : {}
    const patchTts = isPlainObject(data.tts) ? data.tts : data.tts === undefined ? {} : null
    if (patchTts === null) throw codedError('INVALID_ARGUMENT')
    let next: VoiceConfig
    try {
      next = validateVoiceConfig({ ...currentObj, tts: { ...currentTts, ...patchTts } })
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error('VOICE_CONFIG_INVALID'), { outcome: 'not_applied' })
    }
    const result = await resources.updateConfig({ voice: next })
    sendJson(res, 200, { ok: true, data: publicSettings(result?.voice || null) })
  }))

  if (routes.voiceCredentials) {
    registrations.push(register(routes.voiceCredentials, async (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          data: {
            regions: {
              'cn-beijing': credentials.inspect('cn-beijing'),
              'ap-southeast-1': credentials.inspect('ap-southeast-1'),
            },
          },
        })
        return
      }
      if (req.method !== 'PUT') {
        sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
        return
      }
      const data = await readJson(req, resources.limits.voiceControlBodyBytes)
      if (!isPlainObject(data) || !hasOnlyKeys(data, CREDENTIALS_KEYS)) throw codedError('INVALID_ARGUMENT')
      if (typeof data.region !== 'string' || typeof data.apiKey !== 'string') throw codedError('VOICE_CREDENTIAL_INVALID')
      sendJson(res, 200, { ok: true, data: credentials.save({ region: data.region, apiKey: data.apiKey }) })
    }))
  }

  registrations.push(register(routes.voiceSources, async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const data = await readJson(req, resources.limits.voiceSourceBodyBytes)
    if (!isPlainObject(data) || !hasOnlyKeys(data, SOURCE_KEYS)) throw codedError('INVALID_ARGUMENT')
    const action = data.action === undefined ? 'register' : data.action
    const conversationRef = parseConversationRef(data.conversationRef)
    if (
      (action !== 'register' && action !== 'release')
      || !isPlainId(data.callId)
      || !isPlainId(data.ownerId)
      || !isPlainId(data.serviceGeneration)
      || !isPlainId(data.leaseGeneration)
      || !conversationRef
      || !isPlainId(data.submissionId)
    ) {
      throw codedError('INVALID_ARGUMENT')
    }
    if (
      action === 'register'
      && (!isPlainId(data.inputId) || typeof data.text !== 'string' || !data.text.trim() || data.text.length > resources.limits.voiceSourceTextChars)
    ) {
      throw codedError('INVALID_ARGUMENT')
    }
    if (data.serviceGeneration !== serviceGeneration) throw codedError('STALE_LEASE')
    checkActiveLease(data.callId, data.ownerId, data.leaseGeneration, conversationRef)
    if (action === 'release') {
      if (!sourcePolicy?.release) throw codedError('VOICE_SOURCE_UNAVAILABLE')
      await sourcePolicy.release({
        conversationRef,
        submissionId: data.submissionId,
        callRef: { callId: data.callId, ownerId: data.ownerId },
      })
      sendJson(res, 200, { ok: true, data: { released: true } })
      return
    }
    if (!sourcePolicy?.register || !isPlainId(data.inputId) || typeof data.text !== 'string') {
      throw Object.assign(codedError('VOICE_SOURCE_UNAVAILABLE'), { outcome: 'not_applied' })
    }
    const result = await sourcePolicy.register({
      conversationRef,
      inputId: data.inputId,
      submissionId: data.submissionId,
      text: data.text,
      callRef: { callId: data.callId, ownerId: data.ownerId },
    })
    if (!result) throw Object.assign(codedError('VOICE_SOURCE_REJECTED'), { outcome: 'not_applied' })
    sendJson(res, 200, { ok: true, data: { registered: true, duplicate: result.duplicate === true } })
  }))

  registrations.push(register(routes.voicePreview, async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const data = await readJson(req, resources.limits.voiceControlBodyBytes)
    if (!isPlainObject(data)) throw codedError('INVALID_ARGUMENT')
    if (data.action === 'catalog') {
      if (!hasOnlyKeys(data, PREVIEW_CATALOG_KEYS)) throw codedError('INVALID_ARGUMENT')
      const binding = previewBinding(data.binding)
      const provider = providerRegistry.providerFor(binding)
      const voices = provider ? await provider.listVoices(binding) : []
      const capability: ProviderCapability = provider?.inspect(binding)
        || { supported: false, audioOutput: 'unknown', emotionSupported: false, emotionTags: [] }
      sendJson(res, 200, {
        ok: true,
        data: {
          providerId: binding.providerId,
          modelId: binding.modelId || null,
          voices,
          audioOutput: capability.audioOutput || 'unknown',
          emotionTags: capability.emotionTags || [],
          credentialConfigured: capability.credentialConfigured === true,
          workspaceConfigured: binding.providerId !== 'aliyun-qwen-tts' || Boolean(binding.workspaceId),
          officialSampleStatus: 'unverified',
        },
      })
      return
    }
    if (data.fresh !== undefined && typeof data.fresh !== 'boolean') throw codedError('INVALID_ARGUMENT')
    if (data.outputFormat !== undefined && data.outputFormat !== 'wav') throw codedError('INVALID_ARGUMENT')
    const outputWav = data.outputFormat === 'wav'
    const rate = data.rate === undefined || data.rate === null ? 0 : data.rate
    if (
      data.action !== 'synthesize'
      || !hasOnlyKeys(data, PREVIEW_SYNTH_KEYS)
      || !isPlainId(data.operationId)
      || typeof data.text !== 'string'
      || !data.text.trim()
      || data.text.length > resources.limits.voicePreviewTextChars
      || typeof data.voiceId !== 'string'
      || data.voiceId.length > 200
      || typeof rate !== 'number'
      || !Number.isInteger(rate)
      || rate < -10
      || rate > 10
      || (data.emotionTag != null && typeof data.emotionTag !== 'string')
    ) {
      throw codedError('INVALID_ARGUMENT')
    }
    const emotionTag = typeof data.emotionTag === 'string' && data.emotionTag ? data.emotionTag : null
    const binding: ProviderBinding = { ...previewBinding(data.binding), voiceId: data.voiceId, rate }
    const provider = providerRegistry.providerFor(binding)
    const capability = provider?.inspect(binding)
    if (!provider || !capability?.supported) throw codedError('UNSUPPORTED')
    if (binding.providerId === 'aliyun-qwen-tts' && (!binding.workspaceId || !binding.credentialRef)) {
      throw codedError('VOICE_PROVIDER_NOT_CONFIGURED')
    }
    if (!capability.credentialConfigured && binding.providerId === 'aliyun-qwen-tts') throw codedError('MISSING_CREDENTIAL')
    if (emotionTag && (!capability.emotionSupported || !capability.emotionTags?.includes(emotionTag))) {
      throw codedError('TTS_INVALID_EXPRESSION')
    }
    const archive = await getRepository()
    if (unavailable()) throw codedError('UNAVAILABLE')
    const cacheKey = createHash('sha256').update(JSON.stringify({
      providerId: binding.providerId,
      modelId: binding.modelId || null,
      region: binding.region || null,
      workspaceId: binding.workspaceId || null,
      voiceId: binding.voiceId,
      rate: binding.rate,
      text: data.text,
      emotionTag,
    })).digest('hex')
    if (archive && data.fresh !== true) {
      try {
        const cached = archive.getPreview({ cacheKey })
        if (cached) {
          const opened = await archive.readPreview({ cacheKey })
          try {
            const bytes = await opened.file.readFile()
            const rawFormat: unknown = opened.format
            const sampleRate = isPlainObject(rawFormat) && typeof rawFormat.sampleRate === 'number' ? rawFormat.sampleRate : null
            const channels = isPlainObject(rawFormat) && typeof rawFormat.channels === 'number' ? rawFormat.channels : null
            if (sampleRate !== null && channels !== null && createHash('sha256').update(bytes).digest('hex') === opened.sha256) {
              await streamEvents(res, (async function* (): AsyncGenerator<StreamEvent, void, unknown> {
                yield {
                  type: 'audio',
                  data: new Uint8Array(bytes),
                  format: { codec: 'wav', sampleRate, channels },
                }
                yield { type: 'complete', receipt: { cached: true, audioId: opened.audioId } }
              })())
              return
            }
            await archive.invalidatePreview?.({ cacheKey })
          } finally {
            await opened.close()
          }
        }
      } catch (error) {
        try {
          await archive.invalidatePreview?.({ cacheKey })
        } catch {
          /* ignore */
        }
        try {
          logger?.warn?.('[chonkyfish/voice] preview cache read failed', readErrorCode(error) || error)
        } catch {
          /* ignore */
        }
      }
    }
    if (unavailable()) throw codedError('UNAVAILABLE')
    const run = operations.run({
      operationId: data.operationId,
      owner: ownerFor(`preview:${data.operationId}`),
      source: { sessionId: `preview:${data.operationId}`, seq: 0 },
      text: data.text,
      voiceId: data.voiceId,
      provider,
      binding,
      save: false,
      expressionTag: emotionTag,
    })
    const events: AsyncGenerator<StreamEvent, void, unknown> = (async function* (): AsyncGenerator<StreamEvent, void, unknown> {
      const chunks: Buffer[] = []
      let format: StreamEvent['format'] | null = null
      let total = 0
      for await (const event of run.events) {
        if (event.type === 'audio' && event.data) {
          format ||= event.format ?? null
          total += event.data.byteLength
          if (outputWav && total > resources.limits.voiceWavBytes) throw codedError('TTS_LIMIT_EXCEEDED')
          if (outputWav && format && event.format && (
            format.codec !== event.format.codec || format.sampleRate !== event.format.sampleRate || format.channels !== event.format.channels
          )) throw codedError('TTS_INVALID_AUDIO')
          if (total <= resources.limits.voiceWavBytes) chunks.push(Buffer.from(event.data))
          if (!outputWav) yield event
        } else if (event.type === 'complete') {
          let wav: Buffer | undefined
          if (outputWav) {
            if (!total || !format || !chunks.length) throw codedError('TTS_INVALID_AUDIO')
            if (format.codec === 'pcm_s16le' && Number.isSafeInteger(format.sampleRate) && Number.isSafeInteger(format.channels)
              && (format.sampleRate as number) > 0 && (format.sampleRate as number) <= 384000 && [1, 2].includes(format.channels as number)) {
              const pcm = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)
              const frameBytes = (format.channels as number) * 2
              if (pcm.length % frameBytes !== 0) throw codedError('TTS_INVALID_AUDIO')
              const header = createVoiceWavHeader(pcm.length, { sampleRate: format.sampleRate as number, channels: format.channels as number })
              if (header.length + pcm.length > resources.limits.voiceWavBytes) throw codedError('TTS_LIMIT_EXCEEDED')
              wav = Buffer.concat([header, pcm])
            } else if (format.codec === 'wav' && chunks.length === 1) {
              wav = chunks[0]
              if (wav.length > resources.limits.voiceWavBytes) throw codedError('TTS_LIMIT_EXCEEDED')
              if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
                throw codedError('TTS_INVALID_AUDIO')
              }
            } else {
              throw codedError('TTS_INVALID_AUDIO')
            }
          }
          if (archive && total > 0 && total <= resources.limits.voiceWavBytes && format) {
            try {
              if (!wav && format.codec === 'pcm_s16le' && typeof format.sampleRate === 'number' && typeof format.channels === 'number') {
                const pcm = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)
                const header = createVoiceWavHeader(pcm.length, { sampleRate: format.sampleRate, channels: format.channels })
                wav = Buffer.concat([header, pcm])
              } else if (!wav && format.codec === 'wav' && chunks.length === 1) {
                wav = chunks[0]
              }
              if (wav && typeof format.sampleRate === 'number' && typeof format.channels === 'number') {
                await archive.storePreview({ cacheKey, bytes: wav, format: { sampleRate: format.sampleRate, channels: format.channels } })
              }
            } catch (error) {
              try {
                logger?.warn?.('[chonkyfish/voice] preview cache write failed', readErrorCode(error) || error)
              } catch {
                /* ignore */
              }
            }
          }
          if (outputWav && wav) {
            yield { type: 'audio', data: new Uint8Array(wav), format: { codec: 'wav', sampleRate: format?.sampleRate, channels: format?.channels } }
          }
          yield event
        }
      }
    })()
    await streamEvents(res, events, () => run.cancel('preview-client-disconnected'))
  }))

  registrations.push(register(routes.voiceCalls, async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const data = await readJson(req, resources.limits.voiceControlBodyBytes)
    if (!isPlainObject(data)) throw codedError('INVALID_ARGUMENT')
    const action = data.action
    const conversationRef = parseConversationRef(data.conversationRef)
    const callKeys = action === 'acquire' ? CALL_ACQUIRE_KEYS : CALL_LEASE_KEYS
    if (
      (action !== 'acquire' && action !== 'renew' && action !== 'release')
      || !hasOnlyKeys(data, callKeys)
      || !isPlainId(data.callId)
      || !isPlainId(data.ownerId)
      || !conversationRef
      || (action !== 'acquire' && (!isPlainId(data.leaseGeneration) || !isPlainId(data.serviceGeneration)))
    ) {
      throw codedError('INVALID_ARGUMENT')
    }
    const callId = data.callId
    const ownerId = data.ownerId
    const result = await serialize(() => {
      if (action === 'acquire') {
        if (lease && lease.expiresAt > Date.now() && (lease.ownerId !== ownerId || lease.callId !== callId)) {
          throw codedError('VOICE_BUSY')
        }
        if (lease && lease.expiresAt > Date.now() && !equalRef(lease.conversationRef, conversationRef)) {
          throw codedError('STALE_LEASE')
        }
        stopSynthesis()
        const nextLease: ActiveLease = {
          callId,
          ownerId,
          conversationRef,
          leaseGeneration: randomUUID(),
          expiresAt: Date.now() + LEASE_MS,
        }
        lease = nextLease
        return { serviceGeneration, leaseGeneration: nextLease.leaseGeneration, expiresInMs: LEASE_MS }
      }
      if (data.serviceGeneration !== serviceGeneration || !isPlainId(data.leaseGeneration)) {
        throw codedError('STALE_LEASE')
      }
      const active = checkActiveLease(callId, ownerId, data.leaseGeneration, conversationRef)
      if (action === 'renew') {
        active.expiresAt = Date.now() + LEASE_MS
        return { serviceGeneration, leaseGeneration: active.leaseGeneration, expiresInMs: LEASE_MS }
      }
      stopSynthesis()
      lease = null
      return { released: true, serviceGeneration }
    })
    sendJson(res, 200, { ok: true, data: result })
  }))

  registrations.push(register(routes.voiceForeground, async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const data = await readJson(req, resources.limits.voiceControlBodyBytes)
    if (!isPlainObject(data)) throw codedError('INVALID_ARGUMENT')
    const action = data.action
    const allowedKeys = action === 'inspect'
      ? FOREGROUND_INSPECT_KEYS
      : action === 'query'
        ? FOREGROUND_QUERY_KEYS
        : FOREGROUND_INTERRUPT_KEYS
    const conversationRef = parseConversationRef(data.conversationRef)
    const leaseFieldCount = Number(data.callId !== undefined) + Number(data.ownerId !== undefined) + Number(data.leaseGeneration !== undefined)
    const hasLease = leaseFieldCount === 3
    if (
      (action !== 'inspect' && action !== 'interrupt' && action !== 'query')
      || !hasOnlyKeys(data, allowedKeys)
      || !conversationRef
      || !isPlainId(data.serviceGeneration)
      || data.serviceGeneration !== serviceGeneration
      || (leaseFieldCount !== 0 && !hasLease)
      || (hasLease && (!isPlainId(data.callId) || !isPlainId(data.ownerId) || !isPlainId(data.leaseGeneration)))
      || (action !== 'inspect' && !isPlainId(data.interruptionId))
    ) {
      throw codedError('INVALID_ARGUMENT')
    }
    let expected: ExpectedTurn | null = null
    if (action === 'interrupt') {
      expected = parseExpectedTurn(data.expected)
      if (!isPlainId(data.acceptedInputId) || !isPlainId(data.acceptedSubmissionId) || !expected) {
        throw codedError('INVALID_ARGUMENT')
      }
    }
    if (hasLease && isPlainId(data.callId) && isPlainId(data.ownerId) && isPlainId(data.leaseGeneration)) {
      checkActiveLease(data.callId, data.ownerId, data.leaseGeneration, conversationRef)
    }
    if (!foreground) {
      sendJson(res, 200, { ok: true, data: { available: false, valid: true, reason: 'unavailable' } })
      return
    }
    const result = action === 'inspect'
      ? await foreground.inspect(conversationRef)
      : action === 'query' && isPlainId(data.interruptionId)
        ? await foreground.query({ conversationRef, interruptionId: data.interruptionId })
        : await foreground.interrupt({
            conversationRef,
            interruptionId: String(data.interruptionId),
            expected: expected ?? { conversationTurnId: '', responseId: '', stepId: '' },
            acceptedInputId: String(data.acceptedInputId),
            acceptedSubmissionId: String(data.acceptedSubmissionId),
          })
    sendJson(res, 200, { ok: true, data: result })
  }))

  registrations.push(register(routes.voiceSynthesis, async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const data = await readJson(req, resources.limits.voiceSynthesisBodyBytes)
    if (!isPlainObject(data) || !hasOnlyKeys(data, SYNTH_KEYS)) throw codedError('INVALID_ARGUMENT')
    const configuredBinding = providerRegistry.getBinding()
    const validVoiceId = configuredBinding.providerId === 'windows-system-speech'
      ? data.voiceId === null || (typeof data.voiceId === 'string' && data.voiceId.length > 0 && data.voiceId.length <= 256)
      : typeof data.voiceId === 'string' && data.voiceId.length > 0 && data.voiceId.length <= 256
    const conversationRef = parseConversationRef(data.conversationRef)
    const source = isPlainObject(data.source) && hasOnlyKeys(data.source, SOURCE_REF_KEYS) ? data.source : null
    if (
      !isPlainId(data.callId)
      || !isPlainId(data.ownerId)
      || !isPlainId(data.leaseGeneration)
      || !isPlainId(data.serviceGeneration)
      || !isPlainId(data.operationId)
      || !conversationRef
      || !source
      || source.sessionId !== conversationRef.conversationId
      || typeof source.seq !== 'number'
      || !Number.isSafeInteger(source.seq)
      || source.seq < 0
      || !validVoiceId
      || typeof data.rate !== 'number'
      || !Number.isInteger(data.rate)
      || data.rate < -10
      || data.rate > 10
    ) {
      throw codedError('INVALID_ARGUMENT')
    }
    const callId = data.callId
    const ownerId = data.ownerId
    const leaseGeneration = data.leaseGeneration
    const operationId = data.operationId
    const sourceRef = { sessionId: conversationRef.conversationId, seq: source.seq }
    const voiceId = data.voiceId === null ? null : String(data.voiceId)
    if (data.serviceGeneration !== serviceGeneration) throw codedError('STALE_LEASE')
    checkActiveLease(callId, ownerId, leaseGeneration, conversationRef)
    if (activeSynthesis) throw codedError('VOICE_BUSY')
    if (configuredBinding.providerId === 'aliyun-qwen-tts' && voiceId !== configuredBinding.voiceId) {
      throw codedError('VOICE_BINDING_STALE')
    }
    const binding: ProviderBinding = { ...configuredBinding, voiceId, rate: data.rate }
    const provider = providerRegistry.providerFor(binding)
    const capability = provider?.inspect(binding)
    if (!provider || !capability?.supported) throw codedError('UNSUPPORTED')
    if (binding.providerId === 'aliyun-qwen-tts' && !capability.credentialConfigured) throw codedError('MISSING_CREDENTIAL')
    if (!sessionQuery || typeof sessionQuery.listEvents !== 'function' || typeof sessionQuery.readEvent !== 'function') {
      throw codedError('VOICE_SOURCE_UNAVAILABLE')
    }
    const eventIndex = await sessionQuery.listEvents(sourceRef.sessionId)
    const meta = isList(eventIndex) ? eventIndex.find(item => Number(item?.seq) === sourceRef.seq) : undefined
    if (!meta || meta.type !== 'assistant/message' || (meta.surface && meta.surface !== 'current')) {
      throw codedError('VOICE_SOURCE_STALE')
    }
    const eventWindow = await sessionQuery.readEvent({ sessionId: sourceRef.sessionId, seq: sourceRef.seq, before: 0, after: 0 })
    const event = eventWindow?.target || eventWindow?.event || null
    if (
      !event
      || event.type !== 'assistant/message'
      || event.seq !== sourceRef.seq
      || (event.surface && event.surface !== 'current')
      || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')
    ) {
      throw codedError('VOICE_SOURCE_STALE')
    }
    const rawText = messageText(event.data?.message?.content)
    if (!rawText.trim() || rawText.length > resources.limits.voiceTextChars) {
      throw codedError(rawText.length ? 'TTS_LIMIT_EXCEEDED' : 'TTS_INVALID_TEXT')
    }
    if (
      typeof sourcePolicy?.assertReply !== 'function'
      || sourcePolicy.assertReply({ conversationRef, source: sourceRef, event }) !== true
    ) {
      throw codedError('VOICE_SOURCE_STALE')
    }
    const archive = await getRepository()
    operations.setRepository(archive)
    // Re-check lease, lifecycle, and concurrency after async lookups to prevent stale synthesis.
    if (unavailable()) throw codedError('UNAVAILABLE')
    checkActiveLease(callId, ownerId, leaseGeneration, conversationRef)
    if (activeSynthesis) throw codedError('VOICE_BUSY')
    let allowedTags: string[] = []
    const turn = event.data?.turn
    const step = event.data?.step
    if (archive && typeof turn === 'number' && Number.isSafeInteger(turn) && typeof step === 'number' && Number.isSafeInteger(step) && capability.emotionSupported) {
      try {
        const rule = parseLabelRule(archive.getLabelRule?.({ requestId: `${sourceRef.sessionId}:${turn}:${step}`, owner: ownerFor(sourceRef.sessionId) }))
        const current = providerRegistry.getProvider()
        const emotionTags = capability.emotionTags
        if (
          rule
          && rule.providerId === binding.providerId
          && rule.modelId === (binding.modelId || null)
          && rule.voiceId === (binding.voiceId || null)
          && current !== null
          && current.providerId === binding.providerId
          && current.modelId === (binding.modelId || null)
          && current.voiceId === (binding.voiceId || null)
          && isList(emotionTags)
        ) {
          const allowedSet = new Set<string>(emotionTags)
          const uniqueTags = new Set<string>()
          for (const tag of rule.tags) {
            if (allowedSet.has(tag)) uniqueTags.add(tag)
          }
          allowedTags = [...uniqueTags]
        }
      } catch {
        allowedTags = []
      }
    }
    const parsed = parseSpeechReply(rawText, { allowedTags, maxChars: VOICE_LIMITS.replyChars })
    if (!parsed.synthesisText.trim()) throw codedError('TTS_INVALID_TEXT')
    if (parsed.overLimit) throw codedError('TTS_LIMIT_EXCEEDED')
    const controller = new AbortController()
    const run: ActiveSynthesis = { callId, ownerId, operationId, controller }
    activeSynthesis = run
    try {
      const operation = operations.run({
        operationId,
        owner: ownerFor(sourceRef.sessionId),
        source: sourceRef,
        text: parsed.synthesisText,
        voiceId: voiceId || 'system-default',
        provider,
        binding,
        signal: controller.signal,
        isCurrent: () =>
          activeSynthesis === run
          && !controller.signal.aborted
          && liveLease(callId, ownerId, leaseGeneration)
          && sourcePolicy.assertReply?.({ conversationRef, source: sourceRef, event }) === true,
      })
      run.cancel = operation.cancel
      await streamEvents(res, operation.events, () => {
        controller.abort()
        operation.cancel('client-disconnected')
      })
    } finally {
      if (activeSynthesis === run) activeSynthesis = null
    }
  }))

  registrations.push(register(routes.voiceAudio, async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const query = new URL(req.url || '/', 'http://localhost').searchParams
    const sessionId = query.get('sessionId')
    const audioId = query.get('audioId')
    if (!isPlainId(sessionId)) throw codedError('INVALID_ARGUMENT')
    if (!isVisibleOwnedSession || !await isVisibleOwnedSession(sessionId)) throw codedError('VOICE_SCOPE_DENIED')
    const archive = await getRepository()
    if (!archive) throw codedError('VOICE_STORE_UNAVAILABLE')
    const owner = ownerFor(sessionId)
    if (!audioId) {
      const rawSeqs = query.get('seqs') || ''
      const seqParts = rawSeqs ? rawSeqs.split(',') : []
      if (seqParts.length > 200) throw codedError('INVALID_ARGUMENT')
      const seqs: number[] = []
      for (const part of seqParts) {
        const numeric = Number(part)
        if (!DIGITS_RE.test(part) || !Number.isSafeInteger(numeric)) throw codedError('INVALID_ARGUMENT')
        seqs.push(numeric)
      }
      const current = await currentAssistantSeqs(sessionId)
      const validSeqs: number[] = []
      for (const seq of seqs) {
        if (current.has(seq)) validSeqs.push(seq)
        else await archive.invalidateSource({ owner, source: { sessionId, seq } })
      }
      const items = archive.listAudio({ owner, sessionId, seqs: validSeqs })
      sendJson(res, 200, { ok: true, data: { items } })
      return
    }
    const opened = await archive.readAudio({ audioId, owner, sessionId })
    let finished = false
    let disconnected = Boolean(res.destroyed)
    const onClose = () => {
      if (!finished) {
        disconnected = true
        opened.cancel?.()
      }
    }
    res.once?.('close', onClose)
    try {
      const current = await currentAssistantSeqs(sessionId)
      if (!current.has(opened.source.seq)) {
        await archive.invalidateSource({ owner, source: opened.source })
        throw codedError('VOICE_AUDIO_NOT_FOUND')
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': opened.bytes,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end()
        return
      }
      if (disconnected) return
      if (opened.signal?.aborted) throw opened.signal.reason || codedError('VOICE_AUDIO_READ_CANCELLED')
      const chunks: Buffer[] = []
      const stream: AsyncIterable<Uint8Array> = opened.file.createReadStream({
        autoClose: false,
        highWaterMark: 64 * 1024,
        ...(opened.signal ? { signal: opened.signal } : {}),
      })
      for await (const chunk of stream) {
        if (opened.signal?.aborted) throw opened.signal.reason || codedError('VOICE_AUDIO_READ_CANCELLED')
        chunks.push(Buffer.from(chunk))
      }
      if (opened.signal?.aborted || disconnected) throw opened.signal?.reason || codedError('VOICE_AUDIO_READ_CANCELLED')
      const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, opened.bytes)
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== opened.sha256) {
        await archive.invalidateSource({ owner, source: opened.source })
        throw codedError('VOICE_AUDIO_CORRUPT')
      }
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': bytes.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      finished = true
      res.end(bytes)
    } catch (error) {
      if (disconnected) return
      if (opened.signal?.aborted && readErrorCode(opened.signal.reason) === 'VOICE_AUDIO_READ_TIMEOUT') {
        throw opened.signal.reason
      }
      throw error
    } finally {
      finished = true
      res.off?.('close', onClose)
      await opened.close()
    }
  }))

  registrations.push(register(routes.voiceCancel, async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const data = await readJson(req, resources.limits.voiceControlBodyBytes)
    if (
      !isPlainObject(data)
      || !hasOnlyKeys(data, CANCEL_KEYS)
      || !isPlainId(data.callId)
      || !isPlainId(data.ownerId)
      || !isPlainId(data.leaseGeneration)
      || !isPlainId(data.serviceGeneration)
      || !isPlainId(data.operationId)
    ) {
      throw codedError('INVALID_ARGUMENT')
    }
    if (data.serviceGeneration !== serviceGeneration) throw codedError('STALE_LEASE')
    checkActiveLease(data.callId, data.ownerId, data.leaseGeneration)
    if (
      activeSynthesis?.callId === data.callId
      && activeSynthesis.ownerId === data.ownerId
      && activeSynthesis.operationId === data.operationId
    ) {
      stopSynthesis()
    }
    sendJson(res, 200, { ok: true, data: { cancelled: true } })
  }))

  registrations.push(register(routes.voiceAssets, async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
      return
    }
    const key = new URL(req.url || '/', 'http://localhost').searchParams.get('key')
    if (!key) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND' } })
      return
    }
    const { manifest, entries } = await loadAssetManifest()
    if (key === 'manifest.json') {
      const bytes = Buffer.from(JSON.stringify(manifest))
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': bytes.length,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      })
      res.end(req.method === 'HEAD' ? undefined : bytes)
      return
    }
    const asset = entries.get(key)
    if (!asset) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND' } })
      return
    }
    const file = assetPathFor(asset.file)
    const isWorker = WORKER_ASSET_SOURCES.has(asset.file)
    const expectedRoot = isWorker ? parentWebDirectory : assetDirectory
    const rel = relative(expectedRoot, file)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND' } })
      return
    }
    let bytes = verifiedAssetBytes.get(key)
    if (!bytes) {
      const raw = await readFile(file)
      if (isWorker) {
        try {
          bytes = Buffer.from(stripTypeScriptTypes(raw.toString('utf8'), { mode: 'strip' }), 'utf8')
        } catch {
          throw codedError('ASSET_INTEGRITY_FAILED', `Voice asset integrity check failed: ${asset.file}`)
        }
      } else {
        bytes = raw
      }
      const hash = createHash('sha256').update(bytes).digest('hex')
      if (bytes.length !== asset.bytes || hash !== asset.sha256.toLowerCase()) {
        throw codedError('ASSET_INTEGRITY_FAILED', `Voice asset integrity check failed: ${asset.file}`)
      }
      // A content-addressed key must never start serving replacement bytes
      // during this Host lifetime. Cache only after the digest is verified.
      verifiedAssetBytes.set(key, bytes)
    }
    const type = asset.file.endsWith('.wasm')
      ? 'application/wasm'
      : JS_EXT_RE.test(asset.file)
        ? 'text/javascript; charset=utf-8'
        : 'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'content-length': bytes.length,
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    })
    res.end(req.method === 'HEAD' ? undefined : bytes)
  }))

  return {
    repository: sourcePolicyRepository,
    isConversationActive(sessionId) {
      return !unavailable() && Boolean(lease && lease.expiresAt > Date.now() && lease.conversationRef.conversationId === sessionId)
    },
    close() {
      closed = true
      stopSynthesis()
      operations.close()
      lease = null
      foreground?.dispose?.()
      try {
        if (typeof sourcePolicy?.dispose === 'function') sourcePolicy.dispose()
        else sourcePolicy?.close?.()
      } catch {
        /* ignore */
      }
      providerRegistry.close?.()
      repository?.close?.()
      for (const dispose of registrations) {
        try {
          dispose()
        } catch {
          /* ignore */
        }
      }
    },
    inspect() {
      return {
        serviceGeneration,
        lease: lease && { callId: lease.callId, ownerId: lease.ownerId, expiresAt: lease.expiresAt },
        synthesizing: Boolean(activeSynthesis),
      }
    },
  }
}
