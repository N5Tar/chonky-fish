import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { ROUTES, LIMITS } from '../../../../../core/contracts/spec.ts'
import { encodePcm16Wav } from '../../../audio/wav.ts'
import { createVoiceRepository } from '../../../storage/voice/repository.ts'
import { createVoiceCredentials } from '../../../storage/voice/credentials.ts'
import { createVoiceProviders } from '../../../voice/providers/index.ts'
import { DEFAULT_VOICE_CONFIG, validateVoiceConfig } from '../../../../../core/modules/voice/config.ts'
import { registerVoiceRoutes } from '../http.ts'

const handlers = new Map()
let replacedSeq10 = false
const sessionQuery = {
  async listEvents(sessionId) { return sessionId === 'session-1' ? [10, 11, 12, 13].filter(seq => !(replacedSeq10 && seq === 10)).map(seq => ({ seq, type: 'assistant/message', surface: 'current' })) : [] },
  async readEvent({ sessionId, seq }) { return sessionId === 'session-1' && [10, 11, 12, 13].includes(seq) ? { target: { seq, type: 'assistant/message', surface: 'current', surfaceOp: 'append', data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: seq === 10 ? '[sad] **Bold** `code` [read more](https://example.com)' : seq === 11 ? 'cancel' : seq === 12 ? '好'.repeat(801) : 'system default reply' }] } } } } : { target: null } },
}
const sourcePolicy = {
  register() { return { registered: true } }, release() { return true }, assertReply() { return true },
  close() {},
}
const ctx = {
  connection: { requestRejection: request => request.headers?.authorization === 'voice-test' ? undefined : 401 },
  webServer: { register({ path, handler }) { handlers.set(path, handler); return () => handlers.delete(path) } },
}
let storedVoice = JSON.parse(JSON.stringify(DEFAULT_VOICE_CONFIG))
const storageRoot = await mkdtemp(join(tmpdir(), 'chonkyfish-voice-http-store-'))
const resources = {
  routes: ROUTES, limits: LIMITS, home: storageRoot, paths: {}, isMigrationBusy: () => false,
  getConfig: () => ({ voice: storedVoice }), async updateConfig(patch) { storedVoice = validateVoiceConfig({ ...storedVoice, ...patch.voice, tts: { ...storedVoice.tts, ...patch.voice.tts } }); return { voice: storedVoice } },
}
const foregroundCalls = []
const foreground = {
  inspect(ref) { foregroundCalls.push(['inspect', ref]); return { available: true, valid: true, expected: { conversationTurnId: 'test:host:session-1:turn:3', responseId: 'response-3', stepId: '3:1' } } },
  interrupt(request) { foregroundCalls.push(['interrupt', request]); return { status: 'applied', interruptionId: request.interruptionId } },
  query(request) { foregroundCalls.push(['query', request]); return { status: 'applied', interruptionId: request.interruptionId } },
}
const assetRoot = fileURLToPath(new URL('../../../audio/web/assets/', import.meta.url))
let synthStarted, resolveSynth, synthSignal
const credentials = createVoiceCredentials({ path: join(storageRoot, 'credentials.json'), env: { DASHSCOPE_API_KEY: 'test-key' } })
const archive = createVoiceRepository({ root: join(storageRoot, 'voice'), DatabaseSync })
let ttsCalls = 0
const windowsInputs = []
const aliyunRequests = []
const windowsTts = {
  inspect: () => ({ supported: true, providerId: 'windows-system-speech', reason: null }),
  listVoices: async () => [{ id: 'Microsoft Huihui Desktop', culture: 'zh-CN' }],
  synthesize: async ({ text, signal }) => {
    ttsCalls++
    windowsInputs.push(text)
    if (text === 'cancel') {
      synthStarted?.()
      synthSignal = signal
      return new Promise((resolve, reject) => { resolveSynth = resolve; signal.addEventListener('abort', () => reject(Object.assign(new Error(), { code: 'TTS_CANCELLED' })), { once: true }) })
    }
    const wav = Buffer.from(encodePcm16Wav(new Int16Array(512), { sampleRate: 22050 }))
    return { wav, info: { codec: 'pcm_s16le', channels: 1, sampleRate: 22050, frames: 512, durationMs: 24, bytes: wav.length } }
  },
  close() {},
}
const providers = createVoiceProviders({
  getConfig: () => resources.getConfig(), windowsTts, credentials,
  fetcher: async (_url, options) => {
    const request = JSON.parse(options.body)
    aliyunRequests.push(request)
    if (request.input.text === 'fresh-wav-multi' || request.input.text === 'fresh-wav-over-limit') {
      const chunks = request.input.text === 'fresh-wav-multi' ? [[1, 0, 2, 0], [3, 0, 4, 0]] : [[1, 0, 2, 0]]
      const frames = chunks.map((bytes, index) => ({
        request_id: 'mock-request', output: { audio: { data: Buffer.from(bytes).toString('base64') }, finish_reason: index === chunks.length - 1 ? 'stop' : 'null' },
      }))
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (request.input.text === 'fresh-wav-empty') {
      return new Response(`data: ${JSON.stringify({ request_id: 'mock-request', output: { finish_reason: 'stop' } })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const data = Buffer.from([1, 0, 2, 0]).toString('base64')
    return new Response(`data: ${JSON.stringify({ request_id: 'mock-request', output: { audio: { data }, finish_reason: 'stop' } })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  },
})
const voice = registerVoiceRoutes(ctx, {
  resources, ready: Promise.resolve(), assetRoot, sourcePolicy, sessionQuery, repository: archive, providers, credentials,
  foreground, isVisibleOwnedSession: sessionId => sessionId === 'session-1', logger: { warn() {} },
})

async function call(path, { method = 'GET', body, authorized = true, disconnectOnClose = false } = {}, targetHandlers = handlers) {
  let output = Buffer.alloc(0), status = null, headers = null
  const req = {
    method, url: path, headers: { authorization: authorized ? 'voice-test' : 'wrong', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *iterator() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) },
  }
  const listeners = new Map()
  const res = { destroyed: false, writableEnded: false, writeHead(code, value) { status = code; headers = value }, write(value) { output = Buffer.concat([output, Buffer.from(String(value))]); return true }, end(value) { if (value !== undefined) output = Buffer.concat([output, Buffer.isBuffer(value) ? value : Buffer.from(String(value))]); this.writableEnded = true }, once(event, fn) { listeners.set(event, fn); if (disconnectOnClose && event === 'close') queueMicrotask(fn); return this }, off(event, fn) { if (listeners.get(event) === fn) listeners.delete(event); return this } }
  await targetHandlers.get(path.split('?')[0])(req, res)
  let parsed = null
  if (output.length) { try { parsed = JSON.parse(output.toString('utf8')) } catch {} }
  return { status, headers, bytes: output, json: parsed }
}

const denied = await call(ROUTES.voiceCapabilities, { authorized: false })
assert.equal(denied.status, 401)
const keyBody = { region: 'cn-beijing', apiKey: 'sk-local-http-test-key' }
assert.equal((await call(ROUTES.voiceCredentials, { method: 'PUT', body: keyBody, authorized: false })).status, 401)
assert.equal((await call(ROUTES.voiceCredentials, { method: 'PUT', body: { ...keyBody, region: 'bad-region' } })).status, 400)
const savedKey = await call(ROUTES.voiceCredentials, { method: 'PUT', body: keyBody })
assert.deepEqual(savedKey.json.data, { configured: true, source: 'local' })
const credentialStatus = await call(ROUTES.voiceCredentials)
assert.equal(credentialStatus.json.data.regions['cn-beijing'].source, 'local')
assert.equal(credentialStatus.json.data.regions['ap-southeast-1'].source, 'environment')
assert(!savedKey.bytes.includes(Buffer.from(keyBody.apiKey)))
assert(!credentialStatus.bytes.includes(Buffer.from(keyBody.apiKey)))
assert(!JSON.stringify(resources.getConfig()).includes(keyBody.apiKey), 'credentials never enter general configuration')
const caps = await call(ROUTES.voiceCapabilities)
assert.equal(caps.status, 200)
assert.equal(caps.json.synthesis.voices[0].id, 'Microsoft Huihui Desktop')
const settings = await call(ROUTES.voiceSettings)
assert.equal(settings.json.data.capabilities.emotionSupported, false)
const aliSettings = await call(ROUTES.voiceSettings, { method: 'PUT', body: { tts: { providerId: 'aliyun-qwen-tts', credentialRef: 'DASHSCOPE_API_KEY', workspaceId: 'workspace_123', voiceId: 'longanhuan_v3.1' } } })
assert.equal(aliSettings.json.data.tts.credentialRef, 'DASHSCOPE_API_KEY')
assert.equal('credentialConfigured' in aliSettings.json.data.tts, false)
assert.equal(aliSettings.json.data.credentialConfigured, true)
const aliCaps = await call(ROUTES.voiceCapabilities)
assert.equal(aliCaps.json.synthesis.providerId, 'aliyun-qwen-tts')
assert.equal(aliCaps.json.synthesis.supported, true, 'configured Aliyun provider is reported on every host OS')
assert.equal(aliCaps.json.synthesis.credentialConfigured, true, 'capability reports the injected Host credential state')
const aliCatalog = await call(ROUTES.voicePreview, { method: 'POST', body: { action: 'catalog' } })
assert.equal(aliCatalog.json.data.officialSampleStatus, 'unverified')
assert.equal(aliCatalog.json.data.voices[0].sample, null)
assert.equal(aliCatalog.json.data.voices[0].source, 'https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list')
assert.ok(aliCatalog.json.data.emotionTags.includes('sarcastic'))
const explicitTagPreview = await call(ROUTES.voicePreview, { method: 'POST', body: { action: 'synthesize', operationId: 'preview-tag', text: '试听', voiceId: 'longanhuan_v3.1', rate: 5, emotionTag: 'sarcastic' } })
assert.equal(explicitTagPreview.status, 200)
assert.equal(aliyunRequests.at(-1).input.text, '[sarcastic]试听', 'preview accepts any official provider emotion tag')
assert.equal(aliyunRequests.at(-1).input.rate, 1.5, 'preview speed slider maps to the provider rate')
await call(ROUTES.voiceSettings, { method: 'PUT', body: { tts: { providerId: 'windows-system-speech', credentialRef: null } } })
const draftBinding = { providerId: 'aliyun-qwen-tts', modelId: 'qwen-audio-3.1-tts-flash', region: 'cn-beijing', workspaceId: '', credentialRef: null }
const draftCatalog = await call(ROUTES.voicePreview, { method: 'POST', body: { action: 'catalog', binding: draftBinding } })
assert.equal(draftCatalog.status, 200, 'an unsaved Aliyun draft can browse the static catalog without workspace or credentials')
assert.equal(draftCatalog.json.data.credentialConfigured, false)
assert.equal(draftCatalog.json.data.workspaceConfigured, false)
assert.equal((await call(ROUTES.voicePreview, { method: 'POST', body: { action: 'catalog', binding: { ...draftBinding, endpoint: 'https://example.invalid' } } })).status, 400, 'draft binding cannot supply provider URLs')
const incompleteDraftPreview = await call(ROUTES.voicePreview, { method: 'POST', body: { action: 'synthesize', binding: draftBinding, operationId: 'draft-missing-workspace', text: '草稿试听', voiceId: 'longanhuan_v3.1', rate: 0 } })
assert.equal(incompleteDraftPreview.status, 409)
assert.equal(incompleteDraftPreview.json.error.code, 'VOICE_PROVIDER_NOT_CONFIGURED')
const completeDraftBinding = { ...draftBinding, workspaceId: 'workspace_123', credentialRef: 'DASHSCOPE_API_KEY' }
const draftPreview = await call(ROUTES.voicePreview, { method: 'POST', body: { action: 'synthesize', binding: completeDraftBinding, operationId: 'draft-preview', text: '草稿试听', voiceId: 'longanhuan_v3.1', rate: -10 } })
assert.equal(draftPreview.status, 200, 'a fully configured draft can be auditioned before saving')
assert.equal(aliyunRequests.at(-1).input.rate, 0.5)
assert.equal((await call(ROUTES.voiceSettings)).json.data.tts.providerId, 'windows-system-speech', 'previewing a draft does not save or change the conversation provider')
const ref = { runtimeId: 'test:host', conversationId: 'session-1', bindingRevision: 'bind-1' }
const acquired = await call(ROUTES.voiceCalls, { method: 'POST', body: { action: 'acquire', callId: 'call-1', ownerId: 'owner-1', conversationRef: ref } })
assert.equal(acquired.status, 200)
assert.equal(voice.isConversationActive('session-1'), true)
assert.equal(voice.isConversationActive('other-session'), false)
const lease = acquired.json.data
const busy = await call(ROUTES.voiceCalls, { method: 'POST', body: { action: 'acquire', callId: 'call-2', ownerId: 'owner-2', conversationRef: ref } })
assert.equal(busy.status, 409)
const renewBody = { action: 'renew', callId: 'call-1', ownerId: 'owner-1', conversationRef: ref, serviceGeneration: lease.serviceGeneration, leaseGeneration: lease.leaseGeneration }
assert.equal((await call(ROUTES.voiceCalls, { method: 'POST', body: renewBody })).status, 200)
const foregroundLease = { callId: 'call-1', ownerId: 'owner-1', conversationRef: ref, serviceGeneration: lease.serviceGeneration, leaseGeneration: lease.leaseGeneration }
const foregroundState = await call(ROUTES.voiceForeground, { method: 'POST', body: { ...foregroundLease, action: 'inspect' } })
assert.equal(foregroundState.status, 200)
assert.equal(foregroundState.json.data.expected.responseId, 'response-3')
const unleasedForeground = await call(ROUTES.voiceForeground, { method: 'POST', body: { action: 'inspect', conversationRef: ref, serviceGeneration: lease.serviceGeneration } })
assert.equal(unleasedForeground.status, 200, 'authenticated composer text can inspect the current fish session without a voice lease')
assert.equal(unleasedForeground.json.data.available, true)
const interruptionBody = { ...foregroundLease, action: 'interrupt', interruptionId: 'interrupt-1', expected: foregroundState.json.data.expected, acceptedInputId: 'input-1', acceptedSubmissionId: 'request-1' }
assert.equal((await call(ROUTES.voiceForeground, { method: 'POST', body: interruptionBody })).json.data.status, 'applied')
assert.equal((await call(ROUTES.voiceForeground, { method: 'POST', body: { ...foregroundLease, action: 'query', interruptionId: 'interrupt-1' } })).json.data.status, 'applied')
assert.equal((await call(ROUTES.voiceForeground, { method: 'POST', body: interruptionBody, authorized: false })).status, 401)
assert.equal(foregroundCalls.map(row => row[0]).join(','), 'inspect,inspect,interrupt,query', 'unauthenticated foreground requests cannot inspect, cancel or query')

const sourceBody = { callId: 'call-1', ownerId: 'owner-1', conversationRef: ref, serviceGeneration: lease.serviceGeneration, leaseGeneration: lease.leaseGeneration, inputId: 'input-1', submissionId: 'submission-1', text: '主人说的话' }
const registered = await call(ROUTES.voiceSources, { method: 'POST', body: sourceBody })
assert.deepEqual(registered.json.data, { registered: true, duplicate: false })
for (const length of [4001, 12001, 16001, LIMITS.voiceSourceTextChars, LIMITS.voiceSourceTextChars + 1]) {
  const text = '甲'.repeat(length)
  const response = await call(ROUTES.voiceSources, { method: 'POST', body: { ...sourceBody, text } })
  assert.equal(response.json.data?.registered === true, length <= LIMITS.voiceSourceTextChars)
}
const synthBody = { callId: 'call-1', ownerId: 'owner-1', conversationRef: ref, serviceGeneration: lease.serviceGeneration, leaseGeneration: lease.leaseGeneration, operationId: 'op-1', source: { sessionId: 'session-1', seq: 10 }, voiceId: 'Microsoft Huihui Desktop', rate: 0 }
const synthesized = await call(ROUTES.voiceSynthesis, { method: 'POST', body: synthBody })
assert.equal(synthesized.status, 200)
assert.match(synthesized.headers['content-type'], /text\/event-stream/)
const frames = synthesized.bytes.toString('utf8').trim().split('\n\n').map(frame => JSON.parse(frame.replace(/^data: /, '')))
assert.deepEqual(frames.map(frame => frame.type), ['audio', 'complete'])
assert.equal(frames[0].format.codec, 'wav')
assert.ok(Buffer.from(frames[0].data, 'base64').length > 44)
assert.equal(windowsInputs[0], '方括号 sad Bold code read more', 'Windows receives markdown-cleaned text and treats an unapproved provider tag literally')
const defaultVoiceReply = await call(ROUTES.voiceSynthesis, { method: 'POST', body: { ...synthBody, operationId: 'op-win-default', source: { sessionId: 'session-1', seq: 13 }, voiceId: null } })
assert.equal(defaultVoiceReply.status, 200, JSON.stringify(defaultVoiceReply.json || defaultVoiceReply.bytes.toString('utf8')))
assert.equal(windowsInputs.at(-1), 'system default reply')
const defaultAudioList = await call(`${ROUTES.voiceAudio}?sessionId=session-1&seqs=13`)
assert.equal(defaultAudioList.json.data.items[0].voiceId, 'system-default')
const disconnectedAudio = await call(`${ROUTES.voiceAudio}?sessionId=session-1&audioId=${defaultAudioList.json.data.items[0].audioId}`, { disconnectOnClose: true })
assert.equal(disconnectedAudio.status, null, 'a disconnected reader is cancelled without trying to write a response')
assert.equal((await call(`${ROUTES.voiceAudio}?sessionId=session-1&audioId=${defaultAudioList.json.data.items[0].audioId}`)).status, 200, 'the file handle is closed after cancellation')
const audioList = await call(`${ROUTES.voiceAudio}?sessionId=session-1&seqs=10`)
assert.equal(audioList.status, 200, 'archived audio remains available without the active call lease')
assert.equal(audioList.json.data.items.length, 1)
const archivedAudio = await call(`${ROUTES.voiceAudio}?sessionId=session-1&audioId=${audioList.json.data.items[0].audioId}`)
assert.equal(archivedAudio.status, 200)
assert.equal(archivedAudio.headers['content-type'], 'audio/wav')
assert.equal(archivedAudio.bytes.toString('ascii', 0, 4), 'RIFF')

const previewBody = { action: 'synthesize', operationId: 'preview-1', text: '试听内容', voiceId: 'Microsoft Huihui Desktop', rate: 0 }
const previewFirst = await call(ROUTES.voicePreview, { method: 'POST', body: previewBody })
assert.equal(previewFirst.status, 200)
const callsAfterPreview = ttsCalls
const previewSecond = await call(ROUTES.voicePreview, { method: 'POST', body: { ...previewBody, operationId: 'preview-2' } })
assert.equal(previewSecond.status, 200)
assert.equal(ttsCalls, callsAfterPreview, 'identical preview uses the bounded host cache instead of a second provider request')
const previewFrames = previewSecond.bytes.toString('utf8').trim().split('\n\n').map(frame => JSON.parse(frame.replace(/^data: /, '')))
assert.deepEqual(previewFrames.map(frame => frame.type), ['audio', 'complete'])
assert.equal(previewFrames[0].format.codec, 'wav')
const freshPreview = await call(ROUTES.voicePreview, { method: 'POST', body: { ...previewBody, operationId: 'preview-fresh', fresh: true } })
assert.equal(freshPreview.status, 200)
assert.equal(ttsCalls, callsAfterPreview + 1, 'connection tests bypass cached audio and always call the provider')
assert.equal((await call(ROUTES.voicePreview, { method: 'POST', body: { ...previewBody, operationId: 'preview-default-still-cached' } })).status, 200)
assert.equal(ttsCalls, callsAfterPreview + 1, 'the default response still uses the existing preview cache')

const multiWavBody = { action: 'synthesize', binding: completeDraftBinding, operationId: 'preview-wav-multi', text: 'fresh-wav-multi', voiceId: 'longanhuan_v3.1', rate: 0, fresh: true, outputFormat: 'wav' }
const multiWav = await call(ROUTES.voicePreview, { method: 'POST', body: multiWavBody })
assert.equal(multiWav.status, 200)
const multiWavFrames = multiWav.bytes.toString('utf8').trim().split('\n\n').map(frame => JSON.parse(frame.replace(/^data: /, '')))
assert.deepEqual(multiWavFrames.map(frame => frame.type), ['audio', 'complete'], 'opt-in WAV preview emits one completed audio event')
assert.equal(multiWavFrames[0].format.codec, 'wav')
const packedWav = Buffer.from(multiWavFrames[0].data, 'base64')
assert.equal(packedWav.toString('ascii', 0, 4), 'RIFF')
assert.equal(packedWav.readUInt32LE(4), packedWav.length - 8)
assert.equal(packedWav.toString('ascii', 8, 12), 'WAVE')
assert.equal(packedWav.toString('ascii', 36, 40), 'data')
assert.equal(packedWav.readUInt32LE(40), 8)
assert.deepEqual(packedWav.subarray(44), Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]), 'fresh Aliyun PCM frames are concatenated in order')
assert.equal(packedWav.readUInt32LE(24), 24000)
assert.equal(packedWav.readUInt16LE(22), 1)
const multiWavCached = await call(ROUTES.voicePreview, { method: 'POST', body: { ...multiWavBody, operationId: 'preview-wav-cache', fresh: false } })
assert.equal(multiWavCached.status, 200)
assert.equal(aliyunRequests.filter(request => request.input.text === 'fresh-wav-multi').length, 1, 'the WAV was stored in and served from the shared preview cache')

const invalidOutputFormat = await call(ROUTES.voicePreview, { method: 'POST', body: { ...multiWavBody, operationId: 'preview-wav-invalid', outputFormat: 'mp3' } })
assert.equal(invalidOutputFormat.status, 400)
assert.equal(invalidOutputFormat.json.error.code, 'INVALID_ARGUMENT')

const wavLimitHandlers = new Map()
const wavLimitResources = { ...resources, limits: { ...LIMITS, voiceWavBytes: 47 } }
const wavLimitVoice = registerVoiceRoutes({
  connection: ctx.connection,
  webServer: { register({ path, handler }) { wavLimitHandlers.set(path, handler); return () => wavLimitHandlers.delete(path) } },
}, { resources: wavLimitResources, ready: Promise.resolve(), assetRoot, sourcePolicy, sessionQuery, providers, credentials })
const limitedWav = await call(ROUTES.voicePreview, { method: 'POST', body: { ...multiWavBody, operationId: 'preview-wav-over-limit', text: 'fresh-wav-over-limit' } }, wavLimitHandlers)
assert.equal(limitedWav.status, 200, 'stream errors are reported through the already-open SSE response')
const limitedWavFrames = limitedWav.bytes.toString('utf8').trim().split('\n\n').map(frame => JSON.parse(frame.replace(/^data: /, '')))
assert.equal(limitedWavFrames.at(-1).type, 'error')
assert.equal(limitedWavFrames.at(-1).code, 'TTS_LIMIT_EXCEEDED')
assert.equal(limitedWavFrames.some(frame => frame.type === 'complete'), false, 'an over-limit preview never reports success')

const noArchiveHandlers = new Map()
const noArchiveVoice = registerVoiceRoutes({
  connection: ctx.connection,
  webServer: { register({ path, handler }) { noArchiveHandlers.set(path, handler); return () => noArchiveHandlers.delete(path) } },
}, { resources, ready: Promise.resolve(), assetRoot, sourcePolicy, sessionQuery, providers, credentials })
const noArchiveWav = await call(ROUTES.voicePreview, { method: 'POST', body: { ...multiWavBody, operationId: 'preview-wav-no-archive' } }, noArchiveHandlers)
assert.equal(noArchiveWav.status, 200)
assert.equal(JSON.parse(noArchiveWav.bytes.toString('utf8').trim().split('\n\n')[0].replace(/^data: /, '')).format.codec, 'wav', 'missing optional archive does not block audition')

const failedArchiveHandlers = new Map()
const failedArchiveVoice = registerVoiceRoutes({
  connection: ctx.connection,
  webServer: { register({ path, handler }) { failedArchiveHandlers.set(path, handler); return () => failedArchiveHandlers.delete(path) } },
}, {
  resources, ready: Promise.resolve(), assetRoot, sourcePolicy, sessionQuery, providers, credentials,
  repository: { async storePreview() { throw new Error('simulated archive write failure') } },
})
const writeFailedWav = await call(ROUTES.voicePreview, { method: 'POST', body: { ...multiWavBody, operationId: 'preview-wav-write-failed' } }, failedArchiveHandlers)
assert.equal(writeFailedWav.status, 200)
assert.deepEqual(writeFailedWav.bytes.toString('utf8').trim().split('\n\n').map(frame => JSON.parse(frame.replace(/^data: /, '')).type), ['audio', 'complete'], 'archive write failure does not fail audition')

const emptyWav = await call(ROUTES.voicePreview, { method: 'POST', body: { ...multiWavBody, operationId: 'preview-wav-empty', text: 'fresh-wav-empty' } })
assert.equal(emptyWav.status, 200)
const emptyWavFrames = emptyWav.bytes.toString('utf8').trim().split('\n\n').map(frame => JSON.parse(frame.replace(/^data: /, '')))
assert.equal(emptyWavFrames.at(-1).type, 'error')
assert.equal(emptyWavFrames.at(-1).code, 'TTS_EMPTY_AUDIO')
assert.equal(emptyWavFrames.some(frame => frame.type === 'complete'), false, 'empty synthesis cannot report success')
let startedResolve
synthStarted = () => startedResolve?.()
const started = new Promise(resolve => { startedResolve = resolve })
const pendingSynthesis = call(ROUTES.voiceSynthesis, { method: 'POST', body: { ...synthBody, operationId: 'op-cancel', source: { sessionId: 'session-1', seq: 11 } } })
await started
assert.equal(synthSignal.aborted, false)
const canceled = await call(ROUTES.voiceCancel, { method: 'POST', body: { callId: 'call-1', ownerId: 'owner-1', serviceGeneration: lease.serviceGeneration, leaseGeneration: lease.leaseGeneration, operationId: 'op-cancel' } })
assert.equal(canceled.status, 200)
assert.equal(synthSignal.aborted, true)
const canceledStream = await pendingSynthesis
assert.equal(canceledStream.status, 200)
assert.equal(JSON.parse(canceledStream.bytes.toString('utf8').trim().split('\n\n').at(-1).replace(/^data: /, '')).code, 'TTS_CANCELLED')

await call(ROUTES.voiceSettings, { method: 'PUT', body: { tts: { providerId: 'aliyun-qwen-tts', credentialRef: 'DASHSCOPE_API_KEY', workspaceId: 'workspace_123', modelId: 'qwen-audio-3.1-tts-flash', voiceId: 'longanhuan_v3.1' } } })
const aliSynthesis = { ...synthBody, operationId: 'op-ali-no-rule', voiceId: 'longanhuan_v3.1' }
const aliWithoutRule = await call(ROUTES.voiceSynthesis, { method: 'POST', body: aliSynthesis })
assert.equal(aliWithoutRule.status, 200)
assert.equal(aliyunRequests.at(-1).input.text, '方括号 sad Bold code read more', 'Aliyun also receives clean text and no unapproved native tag')
archive.saveLabelRule({ requestId: 'session-1:3:1', owner: { namespaceId: String(resources.home), sessionId: 'session-1' }, rule: { providerId: 'aliyun-qwen-tts', modelId: 'qwen-audio-3.1-tts-flash', voiceId: 'longanhuan_v3.1', tags: ['sad'] } })
const aliWithRule = await call(ROUTES.voiceSynthesis, { method: 'POST', body: { ...aliSynthesis, operationId: 'op-ali-rule' } })
assert.equal(aliWithRule.status, 200)
assert.equal(aliyunRequests.at(-1).input.text, '[sad] Bold code read more', 'a persisted matching rule permits only its provider-native tag')
const beforeOverLimit = aliyunRequests.length
const tooLongReply = await call(ROUTES.voiceSynthesis, { method: 'POST', body: { ...aliSynthesis, operationId: 'op-ali-long', source: { sessionId: 'session-1', seq: 12 } } })
assert.equal(tooLongReply.status, 413)
assert.equal(tooLongReply.json.error.code, 'TTS_LIMIT_EXCEEDED')
assert.equal(aliyunRequests.length, beforeOverLimit, 'over-budget cleaned replies never reach a provider')
replacedSeq10 = true
const replacedList = await call(`${ROUTES.voiceAudio}?sessionId=session-1&seqs=10`)
assert.deepEqual(replacedList.json.data.items, [], 'audio for a replaced source message is evicted from the current projection')
assert.equal((await call(`${ROUTES.voiceAudio}?sessionId=session-1&audioId=${audioList.json.data.items[0].audioId}`)).status, 404)

const manifest = JSON.parse(await readFile(join(assetRoot, 'manifest.json'), 'utf8'))
const jsAsset = manifest.files.runtime
const asset = await call(`${ROUTES.voiceAssets}?key=${encodeURIComponent(jsAsset.key)}`)
assert.equal(asset.status, 200)
assert.match(asset.headers['content-type'], /javascript/)
assert.match(asset.headers['cache-control'], /immutable/)
for (const logicalName of ['vadWorker', 'captureWorklet']) {
  const entry = manifest.files[logicalName]
  const response = await call(`${ROUTES.voiceAssets}?key=${encodeURIComponent(entry.key)}`)
  assert.equal(response.status, 200, `${logicalName} asset should resolve from its fixed parent web directory`)
  assert.match(response.headers['content-type'], /javascript/)
  assert.equal(response.bytes.length, entry.bytes)
  assert.equal(createHash('sha256').update(response.bytes).digest('hex'), entry.sha256)
  const text = response.bytes.toString('utf8')
  assert.ok(!text.includes('sourceURL'), `${logicalName} delivered JS must not include sourceURL`)
  assert.ok(!/\b(?:import|export)\b/.test(text), `${logicalName} delivered JS must be a classic script without module syntax`)
  const head = await call(`${ROUTES.voiceAssets}?key=${encodeURIComponent(entry.key)}`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers['content-length'], entry.bytes)
  assert.equal(head.bytes.length, 0)
}
const manifestResponse = await call(`${ROUTES.voiceAssets}?key=manifest.json`)
assert.match(manifestResponse.headers['cache-control'], /no-cache/)
const staleAsset = await call(`${ROUTES.voiceAssets}?key=unknown`)
assert.equal(staleAsset.status, 404)

const tempRoot = await mkdtemp(join(tmpdir(), 'chonkyfish-voice-assets-'))
const tempWebRoot = join(tempRoot, 'web')
const tempAssetRoot = join(tempWebRoot, 'assets')
await mkdir(tempWebRoot)
await mkdir(tempAssetRoot)
await copyFile(join(assetRoot, 'manifest.json'), join(tempAssetRoot, 'manifest.json'))
await copyFile(fileURLToPath(new URL('../../../audio/web/vad.worker.ts', import.meta.url)), join(tempWebRoot, 'vad.worker.ts'))
await copyFile(fileURLToPath(new URL('../../../audio/web/capture.worklet.ts', import.meta.url)), join(tempWebRoot, 'capture.worklet.ts'))
const isolatedHandlers = new Map()
const isolatedVoice = registerVoiceRoutes({
  connection: ctx.connection,
  webServer: { register({ path, handler }) { isolatedHandlers.set(path, handler); return () => isolatedHandlers.delete(path) } },
}, {
  resources, ready: Promise.resolve(), assetRoot: tempAssetRoot, sourcePolicy, sessionQuery,
  tts: { inspect: () => ({ supported: false }), async listVoices() { return [] }, async synthesize() { throw new Error('unused') }, close() {} },
})
async function isolatedAsset(key, method = 'GET') {
  let status, headers, bytes = Buffer.alloc(0)
  const req = { method, url: `${ROUTES.voiceAssets}?key=${encodeURIComponent(key)}`, headers: { authorization: 'voice-test' }, async *iterator() {} }
  const res = { writeHead(code, value) { status = code; headers = value }, end(value) { bytes = value === undefined ? Buffer.alloc(0) : Buffer.from(value) } }
  await isolatedHandlers.get(ROUTES.voiceAssets)(req, res)
  return { status, headers, bytes }
}
try {
  const workletEntry = manifest.files.captureWorklet
  await writeFile(join(tempWebRoot, 'capture.worklet.ts'), 'export const tampered: number = 1')
  const rejected = await isolatedAsset(workletEntry.key)
  assert.equal(rejected.status, 500)
  assert.equal(JSON.parse(rejected.bytes.toString('utf8')).error.code, 'ASSET_INTEGRITY_FAILED', 'tampered uncached worker TS must fail integrity check')
  const workerEntry = manifest.files.vadWorker
  const verified = await isolatedAsset(workerEntry.key)
  assert.equal(verified.status, 200)
  assert.equal((await isolatedAsset(workerEntry.key, 'HEAD')).bytes.length, 0)
  await writeFile(join(tempWebRoot, 'vad.worker.ts'), 'replacement bytes must not inherit the old content hash')
  const afterReplacement = await isolatedAsset(workerEntry.key)
  assert.equal(afterReplacement.status, 200)
  assert.deepEqual(afterReplacement.bytes, verified.bytes, 'a verified immutable key keeps serving its verified bytes for the Host lifetime')
} finally {
  isolatedVoice.close()
  await rm(tempRoot, { recursive: true, force: true })
}

const released = await call(ROUTES.voiceCalls, { method: 'POST', body: { ...renewBody, action: 'release' } })
assert.equal(released.status, 200)
assert.equal(voice.isConversationActive('session-1'), false)
const fenced = await call(ROUTES.voiceCalls, { method: 'POST', body: renewBody })
assert.equal(fenced.status, 409)
voice.close()
wavLimitVoice.close()
noArchiveVoice.close()
failedArchiveVoice.close()
await rm(storageRoot, { recursive: true, force: true })
console.log('voice Host HTTP adapter: lease, settings, source registration, SSE and asset routes passed')
