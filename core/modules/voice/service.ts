import { LIMITS } from '../../contracts/spec.ts'
import { validateVoiceConfig, DEFAULT_VOICE_CONFIG, type VoiceConfig } from './config.ts'
import { VOICE_LIMITS } from './limits.ts'
import { createTurnState } from './turns.ts'

export interface ConversationRef {
  readonly runtimeId: string
  readonly conversationId: string
  readonly bindingRevision: string
}

export interface VoiceOperation {
  readonly operationId: string
  readonly generation: number
  readonly signal: AbortSignal
  cancel(reason?: unknown): void
}

export interface VoiceInputErrorView {
  readonly code: string
  readonly stage: string
  readonly message?: string
  readonly retryable: boolean
  readonly outcome: string
}

export interface VoiceErrorView extends VoiceInputErrorView {
  readonly message: string
}

export interface VoiceReplySource {
  readonly sessionId: string
  readonly seq: number
  readonly [key: string]: unknown
}

export interface VoiceCallSnapshot {
  readonly status: string
  readonly id: string | null
  readonly conversationRef: ConversationRef | null
  readonly inputEnabled?: boolean
  readonly selection?: unknown
  readonly duplex?: unknown
}

export interface VoiceCaptureSnapshot {
  readonly status: string
  readonly muted: boolean
}

export interface VoicePlaybackSnapshot {
  readonly status: string
  readonly enabled: boolean
  readonly replyId: string | null
}

export interface VoiceSupersedes {
  readonly inputId: string
  readonly submissionId: string | null
}

export interface VoiceInputSnapshot {
  readonly inputId: string
  readonly order: number
  readonly status: string
  readonly transcript: string | null
  readonly admission: string
  readonly clips: number
  readonly error: VoiceInputErrorView | null
  readonly supersedes: VoiceSupersedes | null
  readonly duplicateRisk: boolean
  readonly localDisposition: string | null
}

export interface VoiceReplySnapshot {
  readonly replyId: string
  readonly conversationTurnId: unknown
  readonly status: string
  readonly origin: unknown
  readonly source: unknown
}

export interface VoiceQueueSnapshot {
  readonly unresolved: number
  readonly waiting: number
}

export interface VoiceSnapshot {
  readonly call: VoiceCallSnapshot
  readonly capture: VoiceCaptureSnapshot
  readonly inputs: VoiceInputSnapshot[]
  readonly replies: VoiceReplySnapshot[]
  readonly playback: VoicePlaybackSnapshot
  readonly queue: VoiceQueueSnapshot
  readonly error: VoiceErrorView | null
}

export interface VoiceCallRef {
  readonly callId: string
  readonly conversation: ConversationRef
  readonly generation: number
}

export interface VoiceCaptureEvent {
  readonly type: string
  readonly sampleIndex?: number
  readonly error?: unknown
}

export interface VoiceCapturePort {
  inspect(): Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined
  start(options: {
    callRef: VoiceCallRef
    selection: unknown
    onEvent: (event: VoiceCaptureEvent) => void
    operation: VoiceOperation
  }): Promise<{ duplex?: unknown } | null | undefined | void> | { duplex?: unknown } | null | undefined | void
  cut(options: { startSample: number; endSample: number; operation: VoiceOperation }): Promise<unknown> | unknown
  setTurnActive?(active: boolean): Promise<unknown> | unknown
  gate(gated: boolean): Promise<unknown> | unknown
  pause?(): Promise<unknown> | unknown
  stop(): Promise<unknown> | unknown
  release?(): Promise<unknown> | unknown
}

export interface VoiceRecognitionPort {
  inspect(): Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined
  transcribe(clipRef: unknown, options: { selection: unknown; operation: VoiceOperation }): Promise<string | { text?: unknown } | null | undefined> | string | { text?: unknown } | null | undefined
}

export interface VoiceBatchEvent {
  readonly type?: string
  readonly submissionId?: unknown
  readonly evidence?: unknown
  readonly origin?: unknown
  readonly conversationTurnId?: unknown
  readonly taskId?: unknown
  readonly taskVersion?: unknown
  readonly sourceInputId?: unknown
  readonly replyId?: unknown
  readonly text?: unknown
  readonly surfaceRevision?: unknown
  readonly interrupted?: unknown
  readonly source?: { readonly sessionId?: unknown; readonly seq?: unknown } | null
  readonly inputIds?: readonly string[]
  readonly submissionIds?: readonly string[]
  readonly outcome?: unknown
  readonly error?: unknown
  readonly [key: string]: unknown
}

export interface VoiceEventBatch {
  readonly cursor?: unknown
  readonly reset?: boolean
  readonly events?: readonly VoiceBatchEvent[]
}

export interface VoiceConversationPort {
  inspect(ref: ConversationRef, options: { scopeId: string }): Promise<{ available?: boolean; valid?: boolean } | null | undefined> | { available?: boolean; valid?: boolean } | null | undefined
  retain?(ref: ConversationRef, options: { scopeId: string }): Promise<unknown> | unknown
  release?(ref: ConversationRef, options: { scopeId: string }): Promise<unknown> | unknown
  prepareSubmission(payload: {
    inputId: string
    conversationRef: ConversationRef | undefined
    scopeId: string | undefined
    text: string | undefined
    operation: VoiceOperation
  }): Promise<{ submissionId?: unknown } | null | undefined> | { submissionId?: unknown } | null | undefined
  submit(payload: {
    inputId: string
    submissionId: string | undefined
    conversationRef: ConversationRef | undefined
    scopeId: string | undefined
    text: string | undefined
    operation: VoiceOperation
  }): Promise<unknown> | unknown
  inspectAdmission(payload: {
    inputId: string
    submissionId: string
    conversationRef: ConversationRef | undefined
    scopeId: string | undefined
  }): Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined
  abandonSubmission?(payload: {
    inputId: string
    submissionId: string
    conversationRef: ConversationRef | undefined
    scopeId: string | undefined
    text?: string | null
    operation?: VoiceOperation
  }): Promise<boolean | unknown> | boolean | unknown
  follow(ref: ConversationRef, options: {
    scopeId: string
    cursor: undefined
    signal: AbortSignal
    onBatch: (batch: VoiceEventBatch) => void
  }): Promise<(() => void) | { unsubscribe?: () => void } | null | undefined> | (() => void) | { unsubscribe?: () => void } | null | undefined
}

export interface VoiceSynthesisEvent {
  readonly type?: string
  readonly data?: unknown
  readonly format?: unknown
}

export interface VoiceSynthesisPort {
  inspect?(): Promise<{ available?: boolean } | null | undefined> | { available?: boolean } | null | undefined
  synthesizeReply(
    request: { source: VoiceReplySource; voice: VoiceConfig['tts'] },
    options: { operation: VoiceOperation },
  ): AsyncIterable<VoiceSynthesisEvent>
}

export interface VoicePlaybackStream {
  append(data: Uint8Array): Promise<unknown> | unknown
  endInput(): void
  finished: Promise<{ stopped?: boolean } | null | undefined>
}

export interface VoicePlaybackPort {
  inspect(): Promise<{ available?: boolean } | null | undefined> | { available?: boolean } | null | undefined
  openStream(options: { format: unknown; operation: VoiceOperation; onStarted: () => void }): VoicePlaybackStream
  stop(options?: { reason?: unknown }): Promise<unknown> | unknown
  release?(): Promise<unknown> | unknown
}

export interface VoiceOwnershipPort {
  acquire(request: { callRef: VoiceCallRef; conversationRef: ConversationRef }): Promise<{ valid?: boolean; leaseMs?: number } | null | undefined> | { valid?: boolean; leaseMs?: number } | null | undefined
  renew(request: { callRef: VoiceCallRef }): Promise<{ valid?: boolean; leaseMs?: number } | null | undefined> | { valid?: boolean; leaseMs?: number } | null | undefined
  release(request: { callRef: VoiceCallRef }): Promise<unknown> | unknown
}

export interface VoiceAudioPort {
  release(ref: unknown): Promise<unknown> | unknown
}

export interface VoiceClockPort<TTimer = unknown> {
  monoNow(): number
  schedule(fn: () => void | Promise<void>, delayMs: number): TTimer
  cancel(handle: TTimer): void
}

export interface VoiceIdsPort {
  createId(kind: string): string
}

export interface VoiceServiceDeps<TTimer = unknown> {
  readonly capture: VoiceCapturePort
  readonly recognition: VoiceRecognitionPort
  readonly conversation: VoiceConversationPort
  readonly synthesis: VoiceSynthesisPort
  readonly playback: VoicePlaybackPort
  readonly ownership: VoiceOwnershipPort
  readonly audio: VoiceAudioPort
  readonly clock: VoiceClockPort<TTimer>
  readonly ids: VoiceIdsPort
  readonly config?: unknown
}

export interface VoiceStartOptions {
  readonly unlockResult?: { readonly ready?: boolean; readonly unlocked?: boolean } | null | unknown
  readonly selection?: unknown
  readonly inputEnabled?: boolean
}

export interface VoiceHangupOptions {
  readonly abandonPending?: boolean
  readonly preservePlayback?: boolean
}

export interface VoicePlayStoredAudioOptions {
  readonly format?: unknown
  readonly data?: unknown
  readonly operation?: VoiceOperation
}

export interface VoiceService {
  start(ref: unknown, options?: VoiceStartOptions): Promise<VoiceSnapshot>
  mute(): Promise<void>
  unmute(): Promise<void>
  setOutputEnabled(enabled: boolean): Promise<void>
  hangup(options?: VoiceHangupOptions): Promise<VoiceSnapshot>
  continueCall(options?: VoiceStartOptions): Promise<VoiceSnapshot>
  retryInput(id: string): Promise<void>
  editInput(id: string, text: string): Promise<string>
  submitHeld(id: string): Promise<string>
  discardInput(id: string): Promise<void>
  retryUnknown(id: string): Promise<VoiceSnapshot>
  playStoredAudio(options?: VoicePlayStoredAudioOptions): Promise<boolean>
  getSnapshot(): VoiceSnapshot
  subscribe(fn: (snapshot: VoiceSnapshot) => void): () => boolean
  dispose(): Promise<void>
}

interface VoiceClipRecord {
  readonly ref: unknown
  readonly startSample: number
  readonly endSample: number
  transcript: string | null
}

interface ConsumedSubmissionProof {
  readonly epoch: number
  readonly turnKey: string
  readonly origin?: string
  invalidatedByInput?: boolean
}

interface VoiceCallState {
  status: string
  id: string | null
  conversationRef: ConversationRef | null
  inputEnabled?: boolean
  selection?: unknown
  duplex?: unknown
}

interface VoiceRun<TTimer> {
  readonly callId: string
  readonly scopeId: string
  readonly generation: number
  readonly inputEnabled: boolean
  readonly ref: ConversationRef
  selection: unknown
  captureGeneration: number
  retained: boolean
  leaseHeld: boolean
  stopFollow: () => void
  leaseTimer: TTimer | null
  leaseDeadline: number
  drainTimer?: TTimer | null
  draining: boolean
  submissionBusy?: boolean
  submittedInFlight: boolean
  released: boolean
  preservePlayback?: boolean
  cleanupPromise?: Promise<void>
  followOperation?: VoiceOperation
  captureStartOperation?: VoiceOperation | null
  pendingPrepareOperation?: VoiceOperation | null
  recognitionOperation?: VoiceOperation | null
  readonly submissionEpochs: Map<string, number>
  readonly consumedSubmissions: Map<string, ConsumedSubmissionProof>
}

interface VoiceInputRecord<TTimer> {
  readonly inputId: string
  readonly order: number
  readonly epoch: number
  readonly conversationRef: ConversationRef | null
  readonly scopeId: string | undefined
  readonly callGeneration: number
  readonly run: VoiceRun<TTimer> | null
  status: string
  admission: string
  startSample: number | null
  endSample: number | null
  readonly clips: VoiceClipRecord[]
  readonly transcriptParts?: string[]
  transcript: string | null
  failure: VoiceInputErrorView | null
  sealed?: boolean
  audioComplete?: boolean
  holdUntilExplicit?: boolean
  failedRange?: { readonly startSample: number; readonly endSample: number }
  speechEndedAt?: number | null
  attemptTimer?: TTimer | null
  attemptClosed?: boolean
  recognitionInFlight?: boolean
  recognitionOperation?: VoiceOperation
  submissionId?: string | null
  submissionSettled?: boolean
  submissionInFlight?: boolean
  deliveryTimedOut?: boolean
  acceptanceEvidence?: unknown
  consumed?: boolean
  conversationTurnId?: unknown
  conversationTurnKey?: string
  turnEnded?: boolean
  localDisposition?: string | null
  duplicateRisk?: boolean
  supersedes?: VoiceSupersedes | null
}

interface VoiceReplyRecord<TTimer> extends VoiceBatchEvent {
  readonly replyId: string
  readonly text: string
  readonly source: VoiceReplySource
  readonly run: VoiceRun<TTimer> | null
  readonly conversationRef: ConversationRef | undefined
  readonly conversationTurnKey: string
  epoch: number
  readonly ended: boolean
  awaitingConsumption: boolean
  eligibleTurn: boolean
  suppressed: boolean
  interruptedByInput?: boolean
  started?: boolean
  queued?: boolean
  status: string
  failure?: { readonly code: string; readonly stage: string; readonly outcome: string }
}

interface RecognitionQueueItem<TTimer> {
  readonly input: VoiceInputRecord<TTimer>
  readonly clip: VoiceClipRecord
  readonly selection: unknown
}

interface SpeakerGateToken<TTimer> {
  readonly run: VoiceRun<TTimer>
  readonly generation: number
}

const MAX_HISTORY_ROWS = 64
const MAX_VISIBLE_REPLIES = 16
const MAX_TRACKED_SUBMISSIONS = 256
const WAITING_STATUSES: ReadonlySet<string> = new Set(['queued', 'held', 'unknown', 'rejected'])
const EARLIER_PENDING_STATUSES: ReadonlySet<string> = new Set(['recording', 'recognizing', 'queued', 'submitting'])
const RECOGNITION_BLOCKED_ADMISSIONS: ReadonlySet<string> = new Set(['accepted', 'discarded', 'submitting', 'unknown'])
const TERMINAL_REPLY_STATUSES: ReadonlySet<string> = new Set(['played', 'interrupted', 'revoked', 'failed', 'stopped'])
const ALLOWED_REPLY_ORIGINS: ReadonlySet<unknown> = new Set(['local', 'owned-task'])
const BUSY_PLAYBACK_STATUSES: ReadonlySet<string> = new Set(['playing', 'synthesizing', 'stopping'])
const RETRYABLE_INPUT_STATUSES: ReadonlySet<string> = new Set(['held', 'rejected', 'recognizing'])
const SUBMITTABLE_INPUT_STATUSES: ReadonlySet<string> = new Set(['held', 'rejected', 'unknown'])

const noop = (): void => {}
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'
const isBatchEventArray = (value: readonly VoiceBatchEvent[] | undefined): value is readonly VoiceBatchEvent[] => Array.isArray(value)
const cloneValue = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value
  if (typeof structuredClone === 'function') return structuredClone(value)
  const parsed: unknown = JSON.parse(JSON.stringify(value))
  return parsed
}
const cloneRef = (ref: ConversationRef | null): ConversationRef | null =>
  ref ? { runtimeId: ref.runtimeId, conversationId: ref.conversationId, bindingRevision: ref.bindingRevision } : null
const cloneErrorView = (view: VoiceErrorView | null | undefined): VoiceErrorView | null =>
  view ? { code: view.code, stage: view.stage, message: view.message, retryable: view.retryable, outcome: view.outcome } : null
const cloneInputErrorView = (view: VoiceInputErrorView | null | undefined): VoiceInputErrorView | null =>
  view ? {
    code: view.code,
    stage: view.stage,
    ...(view.message !== undefined ? { message: view.message } : {}),
    retryable: view.retryable,
    outcome: view.outcome,
  } : null
const codedError = (message: string, code: string, extra?: Record<string, unknown>): Error =>
  Object.assign(new Error(message), { code, ...extra })

function errorView(error: unknown, stage: string): VoiceErrorView {
  const rec = isRecord(error) ? error : null
  const code = typeof rec?.code === 'string' && rec.code ? rec.code : 'VOICE_OPERATION_FAILED'
  const message = rec && 'message' in rec && rec.message !== undefined ? String(rec.message) : String(error)
  const outcome = typeof rec?.outcome === 'string' && rec.outcome ? rec.outcome : 'unknown'
  return { code, stage, message, retryable: Boolean(rec?.retryable), outcome }
}

function validRef(value: unknown): value is ConversationRef {
  if (!isRecord(value)) return false
  return typeof value.runtimeId === 'string' && value.runtimeId.length > 0 &&
    typeof value.conversationId === 'string' && value.conversationId.length > 0 &&
    typeof value.bindingRevision === 'string' && value.bindingRevision.length > 0
}

function isUnresolvedInput<TTimer>(input: VoiceInputRecord<TTimer>): boolean {
  return input.admission !== 'accepted' && input.admission !== 'discarded' && input.localDisposition !== 'abandoned'
}

function sameAudioFormat(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!isRecord(a) || !isRecord(b)) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key)) return false
    const va = a[key]
    const vb = b[key]
    if (va !== vb) {
      if (isRecord(va) && isRecord(vb)) return JSON.stringify(a) === JSON.stringify(b)
      return false
    }
  }
  return true
}

function capMapSize<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const first = map.keys().next()
    if (first.done) break
    map.delete(first.value)
  }
}

export function createVoiceService<TTimer = unknown>(deps?: VoiceServiceDeps<TTimer>): VoiceService {
  const { capture, recognition, conversation, synthesis, playback, ownership, audio, clock, ids, config: rawConfig = DEFAULT_VOICE_CONFIG } = deps || {}
  if (!capture || !recognition || !conversation || !synthesis || !playback || !ownership || !audio || !clock || !ids) {
    const missing = (['capture', 'recognition', 'conversation', 'synthesis', 'playback', 'ownership', 'audio', 'clock', 'ids'] as const)
      .find(name => !deps?.[name])
    throw new TypeError(`voice ${missing ?? 'unknown'} port is required`)
  }
  const ports = { capture, recognition, conversation, synthesis, playback, ownership, audio, clock, ids }
  const config = validateVoiceConfig(rawConfig)
  let call: VoiceCallState = { status: 'idle', id: null, conversationRef: null }
  let captureState: VoiceCaptureSnapshot & { status: string; muted: boolean } = { status: 'stopped', muted: false }
  let playbackState: { status: string; enabled: boolean; replyId: string | null } = { status: 'idle', enabled: config.replyAudioEnabled, replyId: null }
  let inputs: VoiceInputRecord<TTimer>[] = []
  let error: VoiceErrorView | null = null
  let epoch = 0
  let order = 0
  let currentInput: VoiceInputRecord<TTimer> | null = null
  const turn = createTurnState({ endSilenceMs: config.endSilenceMs })
  let disposed = false
  let accepting = false
  let startGeneration = 0
  let captureGeneration = 0
  let activeRun: VoiceRun<TTimer> | null = null
  let cleanupPromise: Promise<void> = Promise.resolve()
  let playbackEpoch = 0
  let playbackStopGeneration = 0
  let playbackStopPromise: Promise<void> = Promise.resolve()
  let activeSynthesisOperation: VoiceOperation | null = null
  let activeRecognitionOperation: VoiceOperation | null = null
  let activeSpeakerGate: SpeakerGateToken<TTimer> | null = null
  const replies = new Map<string, VoiceReplyRecord<TTimer>>()
  let opGeneration = 0
  const replyRunTasks = new Map<VoiceRun<TTimer> | null, Promise<boolean>>()
  const recognitionBusyRuns = new Set<VoiceRun<TTimer> | null>()
  const listeners = new Set<(snapshot: VoiceSnapshot) => void>()
  let eventQueue: Promise<void> = Promise.resolve()
  let recognitionQueue: RecognitionQueueItem<TTimer>[] = []
  let pendingStartPromise: Promise<VoiceSnapshot> | null = null
  const drainingRuns = new Set<VoiceRun<TTimer>>()

  const op = (kind: string): VoiceOperation => {
    const controller = new AbortController()
    return {
      operationId: ports.ids.createId(kind),
      generation: ++opGeneration,
      signal: controller.signal,
      cancel: (reason?: unknown) => { if (!controller.signal.aborted) controller.abort(reason) },
    }
  }

  function snapshot(): VoiceSnapshot {
    const inputViews: VoiceInputSnapshot[] = new Array(inputs.length)
    let unresolved = 0
    let waiting = 0
    for (let i = 0; i < inputs.length; i++) {
      const item = inputs[i]
      if (isUnresolvedInput(item)) unresolved++
      if (WAITING_STATUSES.has(item.status) && item.localDisposition !== 'abandoned') waiting++
      inputViews[i] = {
        inputId: item.inputId,
        order: item.order,
        status: item.status,
        transcript: item.transcript ?? null,
        admission: item.admission,
        clips: item.clips.length,
        error: cloneInputErrorView(item.failure),
        supersedes: item.supersedes ? { inputId: item.supersedes.inputId, submissionId: item.supersedes.submissionId } : null,
        duplicateRisk: Boolean(item.duplicateRisk),
        localDisposition: item.localDisposition ?? null,
      }
    }
    const replyViews: VoiceReplySnapshot[] = []
    let skip = replies.size > MAX_VISIBLE_REPLIES ? replies.size - MAX_VISIBLE_REPLIES : 0
    for (const reply of replies.values()) {
      if (skip > 0) { skip--; continue }
      replyViews.push({
        replyId: reply.replyId,
        conversationTurnId: cloneValue(reply.conversationTurnId),
        status: reply.status || 'available',
        origin: cloneValue(reply.origin),
        source: cloneValue(reply.source),
      })
    }
    const callView: VoiceCallState = {
      status: call.status,
      id: call.id,
      conversationRef: cloneRef(call.conversationRef),
    }
    if ('inputEnabled' in call) callView.inputEnabled = call.inputEnabled
    if ('selection' in call) callView.selection = cloneValue(call.selection)
    if ('duplex' in call) callView.duplex = cloneValue(call.duplex)
    return {
      call: callView,
      capture: { status: captureState.status, muted: captureState.muted },
      inputs: inputViews,
      replies: replyViews,
      playback: { status: playbackState.status, enabled: playbackState.enabled, replyId: playbackState.replyId },
      queue: { unresolved, waiting },
      error: cloneErrorView(error),
    }
  }

  const publish = (): void => {
    const view = snapshot()
    for (const fn of listeners) {
      try { fn(view) } catch {}
    }
  }

  const enqueue = (fn: () => unknown): Promise<void> => {
    eventQueue = eventQueue
      .then(async () => { if (!disposed) await fn() })
      .catch((e: unknown) => { error = errorView(e, 'event'); publish() })
    return eventQueue
  }

  const inputById = (id: string): VoiceInputRecord<TTimer> | undefined => inputs.find(x => x.inputId === id)
  const unresolvedCount = (): number => {
    let count = 0
    for (const item of inputs) if (isUnresolvedInput(item)) count++
    return count
  }

  const openInput = (sampleIndex: number): VoiceInputRecord<TTimer> | null => {
    if (currentInput) return currentInput
    if (unresolvedCount() >= VOICE_LIMITS.unresolvedInputs) {
      endForFailure({ code: 'VOICE_INPUT_LIMIT', message: '待核对输入已达到上限，通话已结束。', outcome: 'not_applied' }, 'capture')
      return null
    }
    const input: VoiceInputRecord<TTimer> = {
      inputId: ports.ids.createId('input'),
      order: ++order,
      epoch: ++epoch,
      conversationRef: cloneRef(call.conversationRef),
      scopeId: activeRun?.scopeId,
      callGeneration: startGeneration,
      run: activeRun,
      status: 'recording',
      admission: 'not_attempted',
      startSample: Math.max(0, sampleIndex - 4800),
      endSample: sampleIndex,
      clips: [],
      transcriptParts: [],
      transcript: null,
      failure: null,
    }
    currentInput = input
    inputs.push(input)
    suppressReplies(input.epoch)
    if (playbackState.status === 'playing' || playbackState.status === 'synthesizing') void stopPlayback('interruption')
    publish()
    return input
  }

  function suppressReplies(nextEpoch: number): void {
    for (const reply of replies.values()) {
      if (reply.epoch < nextEpoch) {
        reply.suppressed = true
        reply.interruptedByInput = true
        reply.status = reply.started ? 'interrupted' : 'suppressed'
      }
    }
    playbackEpoch++
  }

  function receiveCapture(event: VoiceCaptureEvent, generation: number): void {
    void enqueue(() => processCapture(event, generation))
  }

  async function processCapture(event: VoiceCaptureEvent, generation: number): Promise<void> {
    if (generation !== captureGeneration || call.status !== 'connected' || activeRun?.inputEnabled === false || captureState.muted) return
    if (!event || typeof event !== 'object') return
    if (event.type === 'error') {
      endForFailure(event.error, 'capture')
      return
    }
    if (event.type === 'speech-start' && typeof event.sampleIndex === 'number') {
      const input = openInput(event.sampleIndex)
      if (input) {
        input.speechEndedAt = null
        void ports.capture.setTurnActive?.(true)
        turn.start(event.sampleIndex, input.startSample ?? event.sampleIndex)
        input.endSample = event.sampleIndex
      }
      return
    }
    if (event.type === 'speech-end' && typeof event.sampleIndex === 'number') {
      if (currentInput) currentInput.speechEndedAt = ports.clock.monoNow()
      turn.end(event.sampleIndex)
      return
    }
    if (event.type === 'samples' && typeof event.sampleIndex === 'number') {
      const actions = turn.advance(event.sampleIndex)
      for (const action of actions) {
        if (action.type === 'cut') await cutInput(action.startSample, action.endSample, false)
        else if (action.type === 'seal') await cutInput(action.startSample, action.endSample, true)
        else if (action.type === 'new-turn') {
          currentInput = null
          if (call.status === 'connected' && !captureState.muted) {
            const next = openInput(action.startSample)
            if (next) {
              void ports.capture.setTurnActive?.(true)
              turn.start(action.startSample, action.startSample)
            }
          }
        }
      }
    }
  }

  async function cutInput(startSample: number, endSample: number, seal: boolean): Promise<void> {
    const input = currentInput
    if (!input || endSample <= startSample) return
    input.endSample = endSample
    const operation = op('capture-cut')
    let ref: unknown
    try {
      ref = await ports.capture.cut({ startSample, endSample, operation })
    } catch (e: unknown) {
      input.audioComplete = false
      input.sealed = true
      input.status = 'held'
      input.holdUntilExplicit = true
      input.admission = 'not_attempted'
      input.failedRange = { startSample, endSample }
      input.failure = errorView(e, 'capture-cut')
      if (currentInput === input) currentInput = null
      turn.reset()
      accepting = false
      captureState.status = 'paused-error'
      closeAttempt(input)
      void ports.capture.setTurnActive?.(false)
      endForFailure({ ...input.failure, message: '采集失败，本句未发送，通话已结束。' }, 'capture-cut')
      return
    }
    const clip: VoiceClipRecord = { ref, startSample, endSample, transcript: null }
    input.clips.push(clip)
    if (seal) {
      input.sealed = true
      input.status = 'recognizing'
      if (currentInput === input) currentInput = null
      turn.reset()
      void ports.capture.setTurnActive?.(false)
      const finishMs = Math.max(0, VOICE_LIMITS.maxTranscriptSeconds * 1000 - (ports.clock.monoNow() - (input.speechEndedAt ?? ports.clock.monoNow())))
      const timeout = () => failRecognition(input, codedError('本句识别超时，未发送，请重说。', 'VOICE_ASR_UTTERANCE_TIMEOUT'))
      if (finishMs === 0) { timeout(); return }
      input.attemptTimer = ports.clock.schedule(() => { void enqueue(timeout) }, finishMs)
    } else {
      input.status = 'recognizing'
    }
    recognitionQueue.push({ input, clip, selection: input.run?.selection ?? call.selection })
    runRecognitionQueue()
    publish()
  }

  function runRecognitionQueue(): void {
    if (disposed || !accepting || call.status !== 'connected') return
    const nextIndex = recognitionQueue.findIndex(item =>
      item.input.run === activeRun &&
      !recognitionBusyRuns.has(item.input.run) &&
      item.input.localDisposition !== 'abandoned' &&
      item.input.localDisposition !== 'discarded' &&
      item.input.admission !== 'discarded')
    if (nextIndex < 0) return
    const [next] = recognitionQueue.splice(nextIndex, 1)
    const recognitionRun = next.input.run
    if (!recognitionRun) return
    recognitionBusyRuns.add(recognitionRun)
    next.input.recognitionInFlight = true
    const operation = op('transcribe')
    next.input.recognitionOperation = operation
    recognitionRun.recognitionOperation = operation
    activeRecognitionOperation = operation
    Promise.resolve()
      .then(() => ports.recognition.transcribe(next.clip.ref, { selection: next.selection, operation }))
      .then(result => enqueue(() => {
        if (!inputs.includes(next.input) || next.input.admission === 'discarded' || next.input.localDisposition === 'abandoned') return
        const text = typeof result === 'string' ? result : result?.text
        if (typeof text !== 'string') throw codedError('Recognition did not return final text', 'VOICE_ASR_INVALID')
        next.clip.transcript = text
        if (next.input.clips.every(c => c.transcript !== null)) {
          next.input.transcript = next.input.clips.map(c => c.transcript).join(' ').trim()
          if (!next.input.transcript && next.input.sealed) {
            next.input.status = 'discarded'
            next.input.admission = 'discarded'
            closeAttempt(next.input)
            void releaseInputAudio(next.input)
          } else if (next.input.sealed && next.input.audioComplete !== false) {
            closeAttempt(next.input)
            next.input.status = next.input.holdUntilExplicit ? 'held' : 'queued'
            if (!next.input.holdUntilExplicit) void deliverNext()
          }
        }
        publish()
      }))
      .catch((e: unknown) => enqueue(() => {
        if (next.input.localDisposition === 'abandoned' || next.input.admission === 'discarded') return
        if (next.input.holdUntilExplicit) {
          next.input.status = 'held'
          next.input.failure = errorView(e, 'recognition')
        } else {
          failRecognition(next.input, e)
        }
        publish()
      }))
      .finally(() => {
        next.input.recognitionInFlight = false
        if (activeRecognitionOperation === operation) activeRecognitionOperation = null
        // A timed-out RPC can settle after another utterance acquired this run.
        if (recognitionRun.recognitionOperation === operation) {
          recognitionRun.recognitionOperation = null
          recognitionBusyRuns.delete(recognitionRun)
        }
        trimHistory()
        runRecognitionQueue()
        drainReplies()
      })
  }

  function closeAttempt(input: VoiceInputRecord<TTimer>): void {
    input.attemptClosed = true
    if (input.attemptTimer != null) {
      ports.clock.cancel(input.attemptTimer)
      input.attemptTimer = null
    }
  }

  function failRecognition(input: VoiceInputRecord<TTimer>, cause: unknown): void {
    if (input.attemptClosed || input.localDisposition === 'abandoned' || RECOGNITION_BLOCKED_ADMISSIONS.has(input.admission)) return
    closeAttempt(input)
    input.recognitionOperation?.cancel('recognition-failed')
    const inputRun = input.run
    if (inputRun && inputRun.recognitionOperation === input.recognitionOperation) {
      inputRun.recognitionOperation = null
      recognitionBusyRuns.delete(inputRun)
    }
    recognitionQueue = recognitionQueue.filter(item => item.input !== input)
    input.status = 'discarded'
    input.admission = 'discarded'
    input.failure = errorView(cause, 'recognition')
    error = { ...input.failure, message: '本句未发送，请重说。' }
    if (currentInput === input) {
      currentInput = null
      turn.reset()
      void ports.capture.setTurnActive?.(false)
    }
    void releaseInputAudio(input)
    trimHistory()
    void deliverNext()
    runRecognitionQueue()
    drainReplies()
    publish()
  }

  function endForFailure(cause: unknown, stage: string): void {
    error = errorView(cause, stage)
    void hangup({ abandonPending: true }).catch(noop)
    publish()
  }

  async function releaseInputAudio(input: VoiceInputRecord<TTimer>): Promise<void> {
    for (const clip of input.clips) {
      try { await ports.audio.release(clip.ref) } catch {}
    }
  }

  function boundedWait<T>(
    promise: Promise<T>,
    { seconds, code, outcome, onTimeout = noop }: { seconds: number; code: string; outcome: string; onTimeout?: () => void },
  ): Promise<T> {
    let timer: TTimer | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = ports.clock.schedule(() => {
        onTimeout()
        reject(codedError(code, code, { outcome, localDeadline: true }))
      }, seconds * 1000)
    })
    return Promise.race([promise, deadline]).finally(() => {
      if (timer !== undefined) ports.clock.cancel(timer)
    })
  }

  async function prepareInput(input: VoiceInputRecord<TTimer>, operation: VoiceOperation): Promise<{ submissionId?: unknown } | null | undefined> {
    const payload = { inputId: input.inputId, conversationRef: input.conversationRef ?? undefined, scopeId: input.scopeId, text: input.transcript ?? undefined, operation }
    let expired = false
    const pending = Promise.resolve().then(() => ports.conversation.prepareSubmission(payload))
    pending.then(prepared => {
      if (!expired || typeof prepared?.submissionId !== 'string') return
      // Preparation may ignore cancellation. Retire its exact late identity;
      // never install it onto an input that has already reached its deadline.
      const submissionId = prepared.submissionId
      Promise.resolve().then(() => ports.conversation.abandonSubmission?.({ ...payload, submissionId })).catch(noop)
    }, noop)
    return boundedWait(pending, {
      seconds: VOICE_LIMITS.admissionSeconds,
      code: 'VOICE_PREPARE_TIMEOUT',
      outcome: 'not_applied',
      onTimeout: () => { expired = true; operation.cancel('prepare-timeout') },
    })
  }

  function settleLateSubmission(input: VoiceInputRecord<TTimer>, result: unknown): void {
    if (!inputs.includes(input) || input.admission === 'accepted' || input.localDisposition === 'discarded') return
    const rec = isRecord(result) ? result : null
    if (rec?.accepted === true) acceptInput(input, rec.evidence || 'late-receipt')
    else if (rec?.rejected === true || rec?.outcome === 'not_applied') {
      if (input.localDisposition === 'abandoned') discardAbandonedInput(input)
      else {
        input.admission = 'rejected'
        input.status = 'rejected'
        input.failure = errorView(result, 'delivery')
      }
    }
    publish()
  }

  function submitInput(input: VoiceInputRecord<TTimer>, operation: VoiceOperation): Promise<unknown> {
    input.submissionSettled = false
    const pending = Promise.resolve().then(() => ports.conversation.submit({
      inputId: input.inputId,
      submissionId: input.submissionId ?? undefined,
      conversationRef: input.conversationRef ?? undefined,
      scopeId: input.scopeId,
      text: input.transcript ?? undefined,
      operation,
    }))
    const observed = pending.then(
      result => {
        if (input.deliveryTimedOut) void enqueue(() => settleLateSubmission(input, result))
        return result
      },
      (cause: unknown) => {
        if (input.deliveryTimedOut) void enqueue(() => settleLateSubmission(input, cause))
        throw cause
      },
    ).finally(() => {
      input.submissionSettled = true
      input.submissionInFlight = false
      if (input.run) {
        input.run.submittedInFlight = inputs.some(item => item.run === input.run && item.submissionInFlight)
        maybeReleaseDrainingRun(input.run)
      }
    })
    // A local wait deadline is not cancellation of a possibly applied prompt.
    // Keep observing the original promise and its original proof identity.
    return boundedWait(observed, {
      seconds: VOICE_LIMITS.admissionSeconds,
      code: 'VOICE_SUBMIT_TIMEOUT',
      outcome: 'unknown',
      onTimeout: () => { input.deliveryTimedOut = true },
    })
  }

  async function deliverNext(): Promise<void> {
    const activeSubmissionRun = activeRun
    if (!activeSubmissionRun || activeSubmissionRun.submissionBusy || !accepting || call.status !== 'connected') return
    const input = inputs.find(x => x.run === activeSubmissionRun && x.status === 'queued' && x.transcript)
    if (!input || input.holdUntilExplicit) return
    const earlierPending = inputs.some(x =>
      x.run === activeSubmissionRun &&
      x.localDisposition !== 'abandoned' &&
      x.order < input.order &&
      x.inputId !== input.supersedes?.inputId &&
      !x.holdUntilExplicit &&
      EARLIER_PENDING_STATUSES.has(x.status))
    if (earlierPending) return
    // Pending input count is already bounded. An unrelated held transcript
    // must not prevent delivery of a message that fits the conversation.
    if ((input.transcript?.length ?? 0) > LIMITS.voiceSourceTextChars) {
      input.status = 'held'
      input.holdUntilExplicit = true
      input.failure = {
        code: 'VOICE_TEXT_LIMIT',
        stage: 'delivery',
        retryable: true,
        outcome: 'not_applied',
      }
      publish()
      return
    }
    activeSubmissionRun.submissionBusy = true
    input.status = 'submitting'
    input.admission = 'submitting'
    publish()
    const prepareOperation = op('prepare-submission')
    const run = input.run
    try {
      if (run) run.pendingPrepareOperation = prepareOperation
      const prepared = await prepareInput(input, prepareOperation)
      const submissionId = typeof prepared?.submissionId === 'string' ? prepared.submissionId : undefined
      input.submissionId = submissionId
      if (!submissionId) {
        throw codedError('Conversation did not provide a stable submission identity', 'VOICE_SUBMISSION_ID_MISSING', { outcome: 'unknown' })
      }
      run?.submissionEpochs.set(submissionId, input.epoch)
      if (!accepting || input.holdUntilExplicit || call.status !== 'connected' || input.callGeneration !== startGeneration || !run || ports.clock.monoNow() >= run.leaseDeadline) {
        if (!input.localDisposition) { input.status = 'held'; input.admission = 'not_attempted' }
        prepareOperation.cancel('submission-preparation-stale')
        try {
          const abandoned = await ports.conversation.abandonSubmission?.({
            inputId: input.inputId,
            submissionId,
            conversationRef: input.conversationRef ?? undefined,
            scopeId: input.scopeId,
            operation: prepareOperation,
          })
          if (abandoned === true) input.submissionId = null
        } catch {}
        maybeReleaseDrainingRun(run)
        return
      }
      if (run.pendingPrepareOperation === prepareOperation) run.pendingPrepareOperation = null
      const operation = op('submit')
      input.submissionInFlight = true
      run.submittedInFlight = true
      const result = await submitInput(input, operation)
      const rec = isRecord(result) ? result : null
      if (input.admission !== 'accepted') {
        if (rec?.accepted === true) acceptInput(input, rec.evidence || 'receipt')
        else if (rec?.rejected === true || rec?.outcome === 'not_applied') {
          if (input.localDisposition === 'abandoned') discardAbandonedInput(input)
          else {
            input.status = 'rejected'
            input.admission = 'rejected'
            input.failure = errorView(result, 'delivery')
          }
        } else {
          input.status = input.localDisposition === 'abandoned' ? 'abandoned' : 'unknown'
          input.admission = 'unknown'
          input.failure = errorView(result, 'delivery')
        }
      }
    } catch (e: unknown) {
      if (input.localDisposition === 'discarded') return
      const errRec = isRecord(e) ? e : null
      const abandoned = input.localDisposition === 'abandoned'
      const confirmed = errRec?.localDeadline || input.admission === 'accepted' ? null : await checkAdmission(input).catch(() => null)
      if (input.admission === 'accepted') { /* evidence already won the race */ }
      else if (confirmed?.accepted) acceptInput(input, confirmed.evidence || 'inspection')
      else if (abandoned && input.admission === 'discarded') { /* inspection already finalized not-applied work */ }
      else if (abandoned && ((confirmed?.status === 'rejected' && confirmed?.outcome === 'not_applied') || errRec?.rejected === true || errRec?.outcome === 'not_applied')) discardAbandonedInput(input)
      else if (abandoned) { input.status = 'abandoned'; input.admission = 'unknown'; input.failure = errorView(e, 'delivery') }
      else if (errRec?.rejected === true || errRec?.outcome === 'not_applied') { input.status = 'rejected'; input.admission = 'rejected'; input.failure = errorView(e, 'delivery') }
      else { input.status = 'unknown'; input.admission = 'unknown'; input.failure = errorView(e, 'delivery') }
      if (errRec?.localDeadline && input.failure) {
        error = { ...input.failure, message: errRec.outcome === 'not_applied' ? '本句准备超时，未发送，请重说。' : '本句接收结果待核对，请勿重复发送。' }
      }
    } finally {
      if (run?.pendingPrepareOperation === prepareOperation) run.pendingPrepareOperation = null
      if (input.submissionSettled !== false) input.submissionInFlight = false
      if (run) {
        run.submittedInFlight = inputs.some(x => x.run === run && x.submissionInFlight)
        maybeReleaseDrainingRun(run)
      }
      if (activeSubmissionRun.submissionBusy) activeSubmissionRun.submissionBusy = false
      publish()
      void deliverNext()
      drainReplies()
    }
  }

  function acceptInput(input: VoiceInputRecord<TTimer>, evidence: unknown): void {
    input.admission = 'accepted'
    input.status = input.localDisposition === 'abandoned' ? 'abandoned' : 'accepted'
    input.acceptanceEvidence = evidence
    suppressTaskNotices(input.run, input.epoch)
    for (const replacement of inputs) {
      if (replacement.supersedes?.inputId !== input.inputId) continue
      replacement.duplicateRisk = true
      replacement.failure = { code: 'VOICE_POSSIBLE_DUPLICATE', stage: 'admission', retryable: false, outcome: 'applied' }
      if (!replacement.submissionInFlight && replacement.admission !== 'accepted') {
        replacement.status = 'held'
        replacement.holdUntilExplicit = true
      }
    }
    void releaseInputAudio(input)
    maybeReleaseDrainingRun(input.run)
  }

  async function checkAdmission(input: VoiceInputRecord<TTimer>): Promise<Record<string, unknown> | null> {
    if (!input.submissionId) return null
    const submissionId = input.submissionId
    const inspection = Promise.resolve().then(() => ports.conversation.inspectAdmission({
      inputId: input.inputId,
      submissionId,
      conversationRef: input.conversationRef ?? undefined,
      scopeId: input.scopeId,
    }))
    const result = await boundedWait(inspection, {
      seconds: VOICE_LIMITS.admissionCheckSeconds,
      code: 'VOICE_ADMISSION_CHECK_TIMEOUT',
      outcome: 'unknown',
    })
    if (result?.accepted === true || result?.status === 'accepted') {
      acceptInput(input, result.evidence || 'inspection')
      return { accepted: true, evidence: result.evidence }
    }
    if (result?.status === 'rejected' && result?.outcome === 'not_applied') {
      if (input.localDisposition === 'abandoned') discardAbandonedInput(input)
      else {
        input.status = 'rejected'
        input.admission = 'rejected'
        input.failure = errorView(result, 'admission-check')
      }
    }
    return result ?? null
  }

  function stopPlayback(reason?: unknown): Promise<void> {
    playbackEpoch++
    activeSynthesisOperation?.cancel(reason || 'playback-stopped')
    activeSynthesisOperation = null
    const stopRun = activeRun
    const stopToken = ++playbackStopGeneration
    const currentReply = playbackState.replyId ? replies.get(playbackState.replyId) : undefined
    if (currentReply) {
      currentReply.suppressed = true
      currentReply.status = reason === 'interruption' ? 'interrupted' : 'stopped'
    }
    playbackState.status = 'stopping'
    publish()
    const stopping = playbackStopPromise.catch(noop).then(async () => {
      try { await ports.playback.stop({ reason }) } catch {}
      if (stopToken === playbackStopGeneration && activeRun === stopRun) {
        playbackState.status = 'idle'
        playbackState.replyId = null
        publish()
      }
    })
    playbackStopPromise = stopping
    return stopping
  }

  function consumedReplyEpoch(replyEvent: VoiceBatchEvent, run: VoiceRun<TTimer> | null): number | null {
    const inputIds = replyEvent.inputIds || []
    const submissionIds = replyEvent.submissionIds || []
    if (!inputIds.length && !submissionIds.length) return null
    const key = `${run?.generation}:${String(replyEvent.conversationTurnId)}`
    let maxEpoch = -Infinity
    for (const id of inputIds) {
      const input = inputs.find(item => item.run === run && item.inputId === id && item.conversationTurnKey === key && item.consumed)
      if (!input) return null
      if (input.epoch > maxEpoch) maxEpoch = input.epoch
    }
    for (const id of submissionIds) {
      const proof = run?.consumedSubmissions.get(id)
      if (!proof || proof.turnKey !== key) return null
      if (replyEvent.origin === 'owned-task' && proof.invalidatedByInput) return null
      if (proof.epoch > maxEpoch) maxEpoch = proof.epoch
    }
    return maxEpoch
  }

  function suppressTaskNotices(run: VoiceRun<TTimer> | null, inputEpoch: number): void {
    if (run) {
      for (const proof of run.consumedSubmissions.values()) {
        if (proof.origin === 'owned-task' && proof.epoch <= inputEpoch) proof.invalidatedByInput = true
      }
    }
    for (const reply of replies.values()) {
      if (reply.run === run && reply.origin === 'owned-task' && reply.epoch <= inputEpoch) {
        reply.suppressed = true
        reply.interruptedByInput = true
      }
    }
    const playing = playbackState.replyId ? replies.get(playbackState.replyId) : undefined
    if (playing?.run === run && playing.origin === 'owned-task' && playing.epoch <= inputEpoch &&
      (playbackState.status === 'playing' || playbackState.status === 'synthesizing')) {
      void stopPlayback('interruption')
    }
  }

  function refreshConsumptionProof(run: VoiceRun<TTimer> | null): void {
    for (const reply of replies.values()) {
      if (reply.run !== run || !reply.awaitingConsumption || reply.interruptedByInput || reply.status === 'revoked') continue
      const provenEpoch = consumedReplyEpoch(reply, run)
      if (provenEpoch === null) continue
      reply.awaitingConsumption = false
      reply.epoch = provenEpoch
      reply.eligibleTurn = run === activeRun && call.status === 'connected' && ALLOWED_REPLY_ORIGINS.has(reply.origin)
      reply.suppressed = !reply.eligibleTurn || provenEpoch < epoch
    }
  }

  async function handleBatch(batch: VoiceEventBatch | null | undefined, run: VoiceRun<TTimer> | null = activeRun): Promise<void> {
    if (run && activeRun !== run && !run.draining) return
    if (!batch || !isBatchEventArray(batch.events)) return
    if (batch.reset) return
    const turnKey = (turnId: unknown): string => `${run?.generation ?? startGeneration}:${String(turnId)}`
    for (const event of batch.events) {
      if (event.type === 'input.accepted') {
        const input = inputs.find(x => x.run === run && x.submissionId === event.submissionId)
        if (input && input.admission !== 'accepted') acceptInput(input, event.evidence || 'event')
        else if (!input && event.origin === 'local' && run && run === activeRun && typeof event.submissionId === 'string' && !run.submissionEpochs.has(event.submissionId)) {
          run.submissionEpochs.set(event.submissionId, ++epoch)
          suppressReplies(epoch)
          suppressTaskNotices(run, epoch)
          if (playbackState.status === 'playing' || playbackState.status === 'synthesizing') void stopPlayback('interruption')
        }
      } else if (event.type === 'input.consumed') {
        const input = inputs.find(x => x.run === run && x.submissionId === event.submissionId)
        if (input) {
          if (input.admission !== 'accepted') acceptInput(input, 'consumption-event')
          input.consumed = true
          input.conversationTurnId = event.conversationTurnId
          input.conversationTurnKey = turnKey(event.conversationTurnId)
          input.turnEnded = false
          if (typeof event.submissionId === 'string') {
            run?.consumedSubmissions.set(event.submissionId, { epoch: input.epoch, turnKey: input.conversationTurnKey })
          }
        } else if (event.origin === 'local' && run && run === activeRun && typeof event.submissionId === 'string') {
          let inputEpoch = run.submissionEpochs.get(event.submissionId)
          if (inputEpoch === undefined) {
            inputEpoch = ++epoch
            run.submissionEpochs.set(event.submissionId, inputEpoch)
            suppressReplies(epoch)
          }
          run.consumedSubmissions.set(event.submissionId, { epoch: inputEpoch, turnKey: turnKey(event.conversationTurnId) })
        } else if (
          event.origin === 'owned-task' &&
          run &&
          run === activeRun &&
          typeof event.submissionId === 'string' &&
          event.submissionId.startsWith('chonkyfish-task-notice:') &&
          typeof event.taskId === 'string' &&
          typeof event.taskVersion === 'number' &&
          Number.isSafeInteger(event.taskVersion) &&
          event.taskVersion > 0 &&
          typeof event.sourceInputId === 'string'
        ) {
          run.submissionEpochs.set(event.submissionId, epoch)
          run.consumedSubmissions.set(event.submissionId, { epoch, turnKey: turnKey(event.conversationTurnId), origin: 'owned-task' })
        }
        refreshConsumptionProof(run)
      } else if (event.type === 'reply.revoked') {
        const reply = typeof event.replyId === 'string' ? replies.get(event.replyId) : undefined
        if (reply?.run === run) {
          reply.suppressed = true
          reply.status = 'revoked'
          if (playbackState.replyId === reply.replyId) void stopPlayback('surface-revoked')
        }
      } else if (event.type === 'reply.message') {
        const sourceSessionId = event.source?.sessionId
        const seq = event.source?.seq
        if (
          typeof event.replyId !== 'string' ||
          typeof event.text !== 'string' ||
          !event.surfaceRevision ||
          event.interrupted === true ||
          typeof sourceSessionId !== 'string' ||
          sourceSessionId !== run?.ref?.conversationId ||
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          seq < 0
        ) continue
        const previous = replies.get(event.replyId)
        if (previous && (previous.surfaceRevision === event.surfaceRevision || previous.started)) continue
        const messageEpoch = consumedReplyEpoch(event, run)
        const key = turnKey(event.conversationTurnId)
        const activeReplyRun = run === activeRun && call.status === 'connected' && ALLOWED_REPLY_ORIGINS.has(event.origin)
        const eligible = activeReplyRun && messageEpoch !== null
        const source: VoiceReplySource = { ...event.source, sessionId: sourceSessionId, seq }
        const reply: VoiceReplyRecord<TTimer> = {
          ...event,
          replyId: event.replyId,
          text: event.text,
          source,
          run,
          conversationRef: run?.ref,
          conversationTurnKey: key,
          epoch: messageEpoch ?? epoch,
          ended: true,
          awaitingConsumption: messageEpoch === null,
          eligibleTurn: eligible,
          suppressed: !activeReplyRun || (messageEpoch !== null && messageEpoch < epoch),
          status: 'available',
        }
        replies.set(event.replyId, reply)
        if (eligible) void queueReply(reply)
      } else if (event.type === 'turn.ended') {
        const key = turnKey(event.conversationTurnId)
        for (const input of inputs) {
          if (input.run !== run || input.conversationTurnKey !== key) continue
          input.turnEnded = true
          input.status = input.localDisposition === 'abandoned' ? 'abandoned' : event.outcome === 'completed' ? 'completed' : 'failed'
          if (event.outcome !== 'completed' && input.admission === 'accepted') {
            const failure = event.error || { code: 'VOICE_TURN_FAILED', message: 'The accepted voice input turn failed.' }
            input.failure = { ...errorView(failure, 'conversation'), outcome: 'applied', retryable: false }
          }
        }
        if (event.outcome !== 'completed') { void deliverNext(); continue }
        trimHistory()
        void deliverNext()
      } else if (event.type === 'input.removed') {
        const input = inputs.find(x => x.run === run && x.submissionId === event.submissionId)
        if (input && input.admission === 'accepted') {
          if (input.localDisposition !== 'abandoned') input.status = 'removed'
          input.turnEnded = true
          input.failure = { code: 'VOICE_INPUT_REMOVED', stage: 'conversation', retryable: false, outcome: 'applied' }
          void deliverNext()
        }
      }
    }
    if (run) {
      capMapSize(run.submissionEpochs, MAX_TRACKED_SUBMISSIONS)
      capMapSize(run.consumedSubmissions, MAX_TRACKED_SUBMISSIONS)
    }
    drainReplies()
    publish()
  }

  const outputBlocked = (): boolean => inputs.some(x =>
    x.run === activeRun &&
    x.localDisposition !== 'abandoned' &&
    !x.holdUntilExplicit &&
    ((!x.attemptClosed && (x.status === 'recording' || x.status === 'recognizing')) ||
      (x.admission !== 'accepted' && (x.status === 'queued' || x.status === 'submitting'))))

  function drainReplies(): void {
    for (const reply of replies.values()) {
      if (reply.run === activeRun && reply.ended && reply.eligibleTurn && !reply.suppressed && reply.epoch >= epoch && !TERMINAL_REPLY_STATUSES.has(reply.status)) {
        void queueReply(reply)
      }
    }
  }

  function queueReply(reply: VoiceReplyRecord<TTimer>): Promise<boolean> {
    if (reply.queued || reply.status === 'played' || reply.status === 'revoked') return Promise.resolve(false)
    reply.queued = true
    const replyRun = reply.run
    const previous = replyRunTasks.get(replyRun) || Promise.resolve(false)
    const task = Promise.resolve(previous).catch(noop).then(async () => {
      while (playbackState.status === 'stopping') {
        await playbackStopPromise.catch(noop)
        if (replyRun !== activeRun) return false
      }
      return queueReplyNow(reply)
    })
    replyRunTasks.set(replyRun, task)
    const cleanup = (): void => {
      reply.queued = false
      if (replyRunTasks.get(replyRun) === task) replyRunTasks.delete(replyRun)
    }
    task.then(cleanup, cleanup)
    return task
  }

  async function queueReplyNow(reply: VoiceReplyRecord<TTimer>): Promise<boolean> {
    if (!playbackState.enabled || reply.run !== activeRun || reply.suppressed || !reply.eligibleTurn ||
      !ALLOWED_REPLY_ORIGINS.has(reply.origin) || reply.epoch < epoch || outputBlocked() ||
      call.status !== 'connected' || BUSY_PLAYBACK_STATUSES.has(playbackState.status)) return false
    if (!reply.text.trim()) return false
    if (reply.text.length > VOICE_LIMITS.replyChars) {
      reply.status = 'failed'
      reply.failure = { code: 'VOICE_REPLY_TEXT_LIMIT', stage: 'synthesis', outcome: 'not_applied' }
      publish()
      return false
    }
    const replyRun = reply.run
    if (!replyRun) return false
    const playbackGeneration = playbackEpoch
    const isCurrentPlayback = (): boolean => replyRun === activeRun && playbackGeneration === playbackEpoch && call.status === 'connected'
    const speakerMode = replyRun.inputEnabled !== false && config.duplexPreference === 'speaker-turn-taking'
    let speakerGateToken: SpeakerGateToken<TTimer> | null = null
    reply.status = 'synthesizing'
    try {
      if (speakerMode) {
        speakerGateToken = { run: replyRun, generation: playbackGeneration }
        activeSpeakerGate = speakerGateToken
        captureState.status = 'gated'
        await ports.capture.gate(true)
      }
      if (!isCurrentPlayback() || outputBlocked()) return false
      const operation = op('synthesize')
      activeSynthesisOperation = operation
      try {
        playbackState.status = 'synthesizing'
        playbackState.replyId = reply.replyId
        publish()
        const stream = ports.synthesis.synthesizeReply({ source: reply.source, voice: config.tts }, { operation })
        const playbackOperation = op('play')
        let output: VoicePlaybackStream | null = null
        let format: unknown = null
        let audioSeen = false
        let completeSeen = false
        for await (const item of stream) {
          if (!isCurrentPlayback() || !playbackState.enabled || reply.suppressed || reply.epoch < epoch || outputBlocked() || operation.signal.aborted) {
            operation.cancel('reply-stale')
            return false
          }
          if (item?.type === 'audio') {
            if (completeSeen || !(item.data instanceof Uint8Array) || !item.data.length || !item.format) {
              throw codedError('Invalid synthesized audio event', 'VOICE_TTS_INVALID')
            }
            if (!format) {
              format = item.format
              output = ports.playback.openStream({
                format,
                operation: playbackOperation,
                onStarted: () => { reply.started = true; playbackState.status = 'playing'; publish() },
              })
            } else if (!sameAudioFormat(format, item.format)) {
              throw codedError('Audio format changed during synthesis', 'VOICE_AUDIO_FORMAT_CHANGED')
            }
            if (!output) throw codedError('Invalid synthesized audio event', 'VOICE_TTS_INVALID')
            await output.append(item.data)
            audioSeen = true
          } else if (item?.type === 'complete' && !completeSeen) {
            completeSeen = true
          } else {
            throw codedError('Invalid synthesis event', 'VOICE_TTS_INVALID')
          }
        }
        if (!audioSeen || !completeSeen || !output) {
          throw codedError('Synthesis ended without a complete audio reply', 'VOICE_TTS_INCOMPLETE')
        }
        output.endInput()
        const played = await output.finished
        if (!isCurrentPlayback() || played?.stopped) { reply.status = 'stopped'; return false }
        playbackState.status = 'idle'
        playbackState.replyId = null
      } catch (e: unknown) {
        if (activeSynthesisOperation === operation) activeSynthesisOperation = null
        if (!isCurrentPlayback() || operation.signal.aborted) return false
        playbackState.status = 'failed'
        playbackState.replyId = reply.replyId
        reply.status = 'failed'
        error = errorView(e, 'playback')
        publish()
        return false
      } finally {
        if (activeSynthesisOperation === operation) activeSynthesisOperation = null
      }
      if (!isCurrentPlayback()) return false
      reply.status = 'played'
      publish()
      return true
    } finally {
      if (speakerGateToken) {
        await new Promise<void>(resolve => { ports.clock.schedule(resolve, VOICE_LIMITS.speakerGateTailMs) })
        if (activeSpeakerGate === speakerGateToken) {
          activeSpeakerGate = null
          if (replyRun === activeRun && call.status === 'connected' && !captureState.muted && captureState.status === 'gated' && playbackState.status !== 'playing') {
            await ports.capture.gate(false)
            if (replyRun === activeRun && call.status === 'connected' && !captureState.muted && captureState.status === 'gated') {
              captureState.status = 'listening'
              publish()
            }
          }
        }
      }
    }
  }

  async function playStoredAudio({ format, data, operation = op('stored-audio') }: VoicePlayStoredAudioOptions = {}): Promise<boolean> {
    if (disposed) throw codedError('Voice service is disposed', 'VOICE_SERVICE_DISPOSED')
    if (!playbackState.enabled) throw codedError('Reply audio is disabled', 'VOICE_OUTPUT_DISABLED')
    if (!(data instanceof Uint8Array) || !data.length || !format) throw codedError('Stored reply audio is invalid', 'VOICE_AUDIO_INVALID')
    if (outputBlocked() || BUSY_PLAYBACK_STATUSES.has(playbackState.status)) {
      throw codedError('Reply playback is blocked by current call activity', 'VOICE_PLAYBACK_BUSY')
    }
    const generation = playbackEpoch
    const run = activeRun
    const current = (): boolean => generation === playbackEpoch && run === activeRun && (!run || call.status === 'connected')
    let gateToken: SpeakerGateToken<TTimer> | null = null
    if (run?.inputEnabled && config.duplexPreference === 'speaker-turn-taking') {
      gateToken = { run, generation }
      activeSpeakerGate = gateToken
      captureState.status = 'gated'
      await ports.capture.gate(true)
    }
    activeSynthesisOperation = operation
    const output = ports.playback.openStream({
      format,
      operation,
      onStarted: () => { playbackState.status = 'playing'; playbackState.replyId = null; publish() },
    })
    try {
      if (!current()) throw codedError('Stored reply playback was interrupted', 'VOICE_PLAYBACK_STOPPED')
      playbackState.status = 'synthesizing'
      publish()
      await output.append(data)
      output.endInput()
      const result = await output.finished
      if (!current() || result?.stopped) return false
      playbackState.status = 'idle'
      playbackState.replyId = null
      publish()
      return true
    } catch (cause: unknown) {
      if (current() && !operation.signal?.aborted) {
        playbackState.status = 'failed'
        error = errorView(cause, 'stored-playback')
        publish()
      }
      throw cause
    } finally {
      if (activeSynthesisOperation === operation) activeSynthesisOperation = null
      if (current() && playbackState.status !== 'failed') {
        playbackState.status = 'idle'
        playbackState.replyId = null
        publish()
      }
      if (gateToken) {
        await new Promise<void>(resolve => { ports.clock.schedule(resolve, VOICE_LIMITS.speakerGateTailMs) })
        if (activeSpeakerGate === gateToken && run === activeRun && call.status === 'connected' && !captureState.muted && captureState.status === 'gated') {
          activeSpeakerGate = null
          await ports.capture.gate(false)
          captureState.status = 'listening'
          publish()
        }
      }
    }
  }

  function trimHistory(): void {
    const candidates: VoiceInputRecord<TTimer>[] = []
    for (const row of inputs) {
      const terminal = (row.admission === 'accepted' && row.turnEnded) || row.admission === 'discarded'
      // A hung transport cannot extend the proof drain or visible history. Its
      // late observer still owns the original object, never a new call's input.
      const settledAbandoned = row.localDisposition === 'abandoned' && (!row.run || row.run.released)
      if (terminal || settledAbandoned) candidates.push(row)
    }
    if (candidates.length > MAX_HISTORY_ROWS) {
      candidates.sort((a, b) => a.order - b.order)
      const evict = new Set<VoiceInputRecord<TTimer>>()
      for (let i = 0; i < candidates.length - MAX_HISTORY_ROWS; i++) evict.add(candidates[i])
      inputs = inputs.filter(row => !evict.has(row))
    }
    if (replies.size > MAX_HISTORY_ROWS) {
      const endedReplies: VoiceReplyRecord<TTimer>[] = []
      for (const reply of replies.values()) if (reply.ended) endedReplies.push(reply)
      const excess = endedReplies.length - MAX_HISTORY_ROWS
      for (let i = 0; i < excess; i++) replies.delete(endedReplies[i].replyId)
    }
  }

  function start(ref: unknown, options: VoiceStartOptions = {}): Promise<VoiceSnapshot> {
    if (pendingStartPromise) return pendingStartPromise
    if (call.status === 'connected') return Promise.resolve(snapshot())
    const pending = startInternal(ref, options)
    let wrapped: Promise<VoiceSnapshot> | null = null
    wrapped = pending.finally(() => {
      if (pendingStartPromise === wrapped) pendingStartPromise = null
    })
    pendingStartPromise = wrapped
    return wrapped
  }

  async function startInternal(ref: unknown, { unlockResult, selection, inputEnabled = true }: VoiceStartOptions = {}): Promise<VoiceSnapshot> {
    if (disposed) throw new Error('Voice service is disposed')
    if (typeof inputEnabled !== 'boolean') throw new TypeError('inputEnabled must be boolean')
    if (!validRef(ref)) throw codedError('A complete ConversationRef is required', 'VOICE_TARGET_INVALID')
    if (call.status === 'connected') return snapshot()
    await cleanupPromise
    playbackState.status = 'idle'
    playbackState.replyId = null
    const generation = ++startGeneration
    accepting = false
    error = null
    const callId = ports.ids.createId('call')
    const runRef: ConversationRef = { runtimeId: ref.runtimeId, conversationId: ref.conversationId, bindingRevision: ref.bindingRevision }
    const run: VoiceRun<TTimer> = {
      callId,
      scopeId: callId,
      generation,
      inputEnabled,
      ref: runRef,
      selection: undefined,
      captureGeneration: ++captureGeneration,
      retained: false,
      leaseHeld: false,
      stopFollow: noop,
      leaseTimer: null,
      leaseDeadline: Infinity,
      draining: false,
      submittedInFlight: false,
      released: false,
      submissionEpochs: new Map(),
      consumedSubmissions: new Map(),
    }
    activeRun = run
    call = { status: 'preparing', id: run.callId, conversationRef: cloneRef(run.ref), inputEnabled }
    publish()
    const current = (): boolean => activeRun === run && startGeneration === run.generation && !disposed
    const callRef = (): VoiceCallRef => ({ callId: run.callId, conversation: { runtimeId: run.ref.runtimeId, conversationId: run.ref.conversationId, bindingRevision: run.ref.bindingRevision }, generation })
    try {
      const unlockRec = isRecord(unlockResult) ? unlockResult : null
      if (!unlockRec || unlockRec.ready === false || unlockRec.unlocked === false) {
        throw codedError('Local playback is not unlocked', 'VOICE_PLAYBACK_LOCKED', { stage: 'playback' })
      }
      const [target, captureCaps, asrCaps, playbackCaps, synthesisCaps] = await Promise.all([
        ports.conversation.inspect(run.ref, { scopeId: run.scopeId }),
        inputEnabled ? ports.capture.inspect() : null,
        inputEnabled ? ports.recognition.inspect() : null,
        ports.playback.inspect(),
        ports.synthesis.inspect?.() ?? { available: true },
      ])
      if (!current()) throw codedError('Call start was cancelled', 'VOICE_CANCELLED')
      if (target?.available !== true || target?.valid === false) throw codedError('Conversation target is unavailable', 'VOICE_TARGET_UNAVAILABLE')
      const capabilityChecks: readonly [Record<string, unknown> | null | undefined, string, string, string][] = [
        [captureCaps, 'VOICE_CAPTURE_UNSUPPORTED', 'capture', 'Microphone capture is unavailable'],
        [asrCaps, 'VOICE_RECOGNITION_UNAVAILABLE', 'recognition', 'Speech recognition is unavailable'],
        [playbackCaps, 'VOICE_PLAYBACK_UNSUPPORTED', 'playback', 'Audio playback is unavailable'],
        [playbackState.enabled ? synthesisCaps : null, 'VOICE_TTS_UNSUPPORTED', 'synthesis', 'Speech synthesis is unavailable'],
      ]
      for (const [caps, code, stage, message] of capabilityChecks) {
        if (caps?.available === false) throw codedError(message, code, { stage, outcome: 'not_applied' })
      }
      run.selection = selection ?? asrCaps?.selection ?? asrCaps?.defaultSelection
      call.selection = run.selection
      if (typeof ports.conversation.retain === 'function') {
        await ports.conversation.retain(run.ref, { scopeId: run.scopeId })
        run.retained = true
      }
      if (!current()) {
        if (run.retained) {
          await ports.conversation.release?.(run.ref, { scopeId: run.scopeId })
          run.retained = false
        }
        throw codedError('Call start was cancelled', 'VOICE_CANCELLED')
      }
      const lease = await ports.ownership.acquire({ callRef: callRef(), conversationRef: { runtimeId: run.ref.runtimeId, conversationId: run.ref.conversationId, bindingRevision: run.ref.bindingRevision } })
      if (lease?.valid === false) throw codedError('Voice ownership is unavailable', 'VOICE_OWNERSHIP_UNAVAILABLE')
      if (!current()) {
        await ports.ownership.release({ callRef: callRef() })
        throw codedError('Call start was cancelled', 'VOICE_CANCELLED')
      }
      run.leaseHeld = true
      run.leaseDeadline = ports.clock.monoNow() + Math.max(0, (lease?.leaseMs ?? 15000) - 1000)
      scheduleRenew(run)
      if (!current()) throw codedError('Call start was cancelled', 'VOICE_CANCELLED')
      run.followOperation = op('conversation-follow')
      const followResult = await ports.conversation.follow(run.ref, {
        scopeId: run.scopeId,
        cursor: undefined,
        signal: run.followOperation.signal,
        onBatch: batch => { void enqueue(() => handleBatch(batch, run)) },
      })
      run.stopFollow = typeof followResult === 'function' ? followResult : followResult?.unsubscribe || noop
      if (!current()) {
        try { run.stopFollow() } catch {}
        run.stopFollow = noop
        throw codedError('Call start was cancelled', 'VOICE_CANCELLED')
      }
      const initialCaptureGeneration = run.captureGeneration
      if (inputEnabled) {
        run.captureStartOperation = op('capture-start')
        const captureReady = await ports.capture.start({
          callRef: callRef(),
          selection: run.selection,
          onEvent: event => receiveCapture(event, initialCaptureGeneration),
          operation: run.captureStartOperation,
        })
        if (current() && isRecord(captureReady) && captureReady.duplex) call.duplex = cloneValue(captureReady.duplex)
        run.captureStartOperation = null
      }
      if (!current() || captureGeneration !== initialCaptureGeneration || call.status !== 'preparing') {
        throw codedError('Call start was cancelled', 'VOICE_CANCELLED')
      }
      if (ports.clock.monoNow() >= run.leaseDeadline) {
        throw codedError('Voice ownership lease expired during startup', 'VOICE_OWNERSHIP_LOST')
      }
      accepting = inputEnabled
      call.status = 'connected'
      captureState = { status: inputEnabled ? 'listening' : 'stopped', muted: false }
      scheduleRenew(run)
      publish()
      return snapshot()
    } catch (e: unknown) {
      if (activeRun === run && generation === startGeneration && call.status !== 'ended') {
        const stage = isRecord(e) && typeof e.stage === 'string' && e.stage ? e.stage : 'start'
        error = errorView(e, stage)
        call.status = 'failed'
        accepting = false
      }
      cleanupPromise = cleanupCall(run)
      await cleanupPromise
      publish()
      throw e
    }
  }

  function scheduleRenew(run: VoiceRun<TTimer>): void {
    if (!run.leaseHeld || run.draining || disposed) return
    if (run.leaseTimer != null) ports.clock.cancel(run.leaseTimer)
    run.leaseTimer = ports.clock.schedule(async () => {
      if (activeRun !== run || (call.status !== 'connected' && call.status !== 'preparing') || !run.leaseHeld) return
      const requestedAt = ports.clock.monoNow()
      try {
        const lease = await boundedWait(
          Promise.resolve().then(() => ports.ownership.renew({
            callRef: { callId: run.callId, conversation: { runtimeId: run.ref.runtimeId, conversationId: run.ref.conversationId, bindingRevision: run.ref.bindingRevision }, generation: run.generation },
          })),
          { seconds: Math.max(0, Math.min(5, (run.leaseDeadline - requestedAt) / 1000)), code: 'VOICE_OWNERSHIP_LOST', outcome: 'unknown' },
        )
        if (activeRun !== run || (call.status !== 'connected' && call.status !== 'preparing')) return
        if (lease?.valid === false) throw codedError('Voice ownership lease expired', 'VOICE_OWNERSHIP_LOST')
        run.leaseDeadline = requestedAt + Math.max(0, (lease?.leaseMs ?? 15000) - 1000)
        scheduleRenew(run)
      } catch (e: unknown) {
        if (activeRun === run && (call.status === 'connected' || call.status === 'preparing')) endForFailure(e, 'ownership-renew')
      }
    }, Math.min(5000, Math.max(0, (run.leaseDeadline - ports.clock.monoNow()) / 2)))
  }

  const hasAbandonedUnknownAdmission = (run: VoiceRun<TTimer>): boolean =>
    inputs.some(input => input.run === run && input.localDisposition === 'abandoned' && input.admission === 'unknown')

  function maybeReleaseDrainingRun(run: VoiceRun<TTimer> | null): void {
    if (run?.draining && !run.submittedInFlight && !hasAbandonedUnknownAdmission(run)) void releaseRunConversation(run)
  }

  function discardAbandonedInput(input: VoiceInputRecord<TTimer>): void {
    input.localDisposition = 'discarded'
    input.status = 'discarded'
    input.admission = 'discarded'
    input.holdUntilExplicit = false
    void releaseInputAudio(input)
    maybeReleaseDrainingRun(input.run)
    trimHistory()
    publish()
  }

  function markInputAbandoned(input: VoiceInputRecord<TTimer>): void {
    input.localDisposition = 'abandoned'
    input.status = 'abandoned'
    input.holdUntilExplicit = true
    void releaseInputAudio(input)
  }

  async function releaseRunConversation(run: VoiceRun<TTimer>): Promise<void> {
    if (run.released) return
    run.released = true
    drainingRuns.delete(run)
    if (run.drainTimer != null) ports.clock.cancel(run.drainTimer)
    run.followOperation?.cancel('conversation-follow-released')
    try { run.stopFollow() } catch {}
    run.stopFollow = noop
    if (run.retained) {
      try { await ports.conversation.release?.(run.ref, { scopeId: run.scopeId }) } catch {}
      run.retained = false
    }
    trimHistory()
  }

  function cleanupCall(run: VoiceRun<TTimer>): Promise<void> {
    if (run.cleanupPromise) return run.cleanupPromise
    run.cleanupPromise = (async () => {
      if (run.leaseTimer != null) ports.clock.cancel(run.leaseTimer)
      run.captureStartOperation?.cancel('call-ended')
      run.pendingPrepareOperation?.cancel('call-ended')
      if (!run.draining) run.followOperation?.cancel('call-ended')
      if (activeRun === run) ++captureGeneration
      await Promise.allSettled([ports.capture.stop(), stopPlayback('call-ended')])
      try { await ports.capture.release?.() } catch {}
      if (!run.preservePlayback) { try { await ports.playback.release?.() } catch {} }
      if (run.leaseHeld) {
        try {
          await ports.ownership.release({
            callRef: { callId: run.callId, conversation: { runtimeId: run.ref.runtimeId, conversationId: run.ref.conversationId, bindingRevision: run.ref.bindingRevision }, generation: run.generation },
          })
        } catch {}
        run.leaseHeld = false
      }
      if (run.draining) {
        drainingRuns.add(run)
        run.drainTimer = ports.clock.schedule(() => { void releaseRunConversation(run) }, 30000)
        if (!run.submittedInFlight && !hasAbandonedUnknownAdmission(run)) await releaseRunConversation(run)
      } else {
        await releaseRunConversation(run)
      }
      if (activeRun === run) activeRun = null
    })()
    return run.cleanupPromise
  }

  async function mute(): Promise<void> {
    if (activeRun?.inputEnabled === false) return
    accepting = false
    captureState.muted = true
    captureState.status = 'muted'
    ++captureGeneration
    turn.reset()
    activeRecognitionOperation?.cancel('muted')
    if (activeRun) {
      activeRun.captureGeneration = -1
      activeRun.captureStartOperation?.cancel('muted')
      activeRun.pendingPrepareOperation?.cancel('muted')
    }
    for (const input of inputs) {
      if (input.admission !== 'accepted' && input.admission !== 'discarded' && !input.submissionInFlight) {
        closeAttempt(input)
        input.status = 'held'
        input.holdUntilExplicit = true
        if (input.admission !== 'unknown') input.admission = 'not_attempted'
      }
    }
    currentInput = null
    try {
      if (ports.capture.pause) await ports.capture.pause()
      else await ports.capture.stop()
    } catch {}
    publish()
  }

  async function unmute(): Promise<void> {
    if (call.status !== 'connected' || activeRun?.inputEnabled === false) return
    captureState.muted = false
    accepting = true
    captureGeneration++
    const gen = captureGeneration
    const run = activeRun
    if (!run) { captureState.status = 'paused-error'; return }
    run.captureGeneration = gen
    const operation = op('capture-resume')
    try {
      await ports.capture.start({
        callRef: { callId: run.callId, conversation: { runtimeId: run.ref.runtimeId, conversationId: run.ref.conversationId, bindingRevision: run.ref.bindingRevision }, generation: run.generation },
        selection: run.selection,
        onEvent: e => receiveCapture(e, gen),
        operation,
      })
      if (activeRun !== run || captureGeneration !== gen || captureState.muted) return
      captureState.status = 'listening'
    } catch (e: unknown) {
      captureState.status = 'paused-error'
      error = errorView(e, 'capture-resume')
    }
    publish()
  }

  async function setOutputEnabled(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean')
    playbackState.enabled = enabled
    if (!enabled) { ++opGeneration; await stopPlayback('output-disabled') }
    publish()
  }

  async function hangup({ abandonPending = false, preservePlayback = false }: VoiceHangupOptions = {}): Promise<VoiceSnapshot> {
    if (typeof abandonPending !== 'boolean') throw new TypeError('abandonPending must be boolean')
    if (typeof preservePlayback !== 'boolean') throw new TypeError('preservePlayback must be boolean')
    if (call.status === 'idle') {
      if (playbackState.status === 'playing' || playbackState.status === 'synthesizing') await stopPlayback('call-ended')
      return snapshot()
    }
    if (call.status === 'ended') {
      await cleanupPromise
      if (playbackState.status === 'playing' || playbackState.status === 'synthesizing') await stopPlayback('call-ended')
      return snapshot()
    }
    accepting = false
    call.status = 'ending'
    captureState.status = 'stopping'
    ++startGeneration
    ++captureGeneration
    turn.reset()
    ++playbackEpoch
    activeSynthesisOperation?.cancel('call-ended')
    activeSynthesisOperation = null
    activeSpeakerGate = null
    const run = activeRun
    for (const input of inputs) if (input.run === run) closeAttempt(input)
    activeRecognitionOperation?.cancel('call-ended')
    run?.captureStartOperation?.cancel('call-ended')
    run?.pendingPrepareOperation?.cancel('call-ended')
    if (abandonPending) {
      for (const input of inputs) {
        const unfinished = input.submissionInFlight || input.recognitionInFlight || input.admission === 'unknown'
        if (unfinished) markInputAbandoned(input)
        else if (input.admission !== 'accepted' && input.admission !== 'discarded') {
          input.localDisposition = 'discarded'
          input.status = 'discarded'
          input.admission = 'discarded'
          input.holdUntilExplicit = false
          void releaseInputAudio(input)
        }
      }
      recognitionQueue = recognitionQueue.filter(entry => entry.input.localDisposition !== 'abandoned' && entry.input.localDisposition !== 'discarded')
    } else {
      for (const input of inputs) {
        if (input.admission !== 'accepted' && input.admission !== 'discarded' && !input.submissionInFlight) {
          input.status = 'held'
          input.holdUntilExplicit = true
          if (input.admission !== 'unknown') input.admission = 'not_attempted'
        }
      }
    }
    if (run) {
      run.preservePlayback = preservePlayback
      run.submittedInFlight = inputs.some(x => x.run === run && x.submissionInFlight)
      run.draining = run.submittedInFlight || (abandonPending && hasAbandonedUnknownAdmission(run))
    }
    currentInput = null
    playbackState.status = 'idle'
    playbackState.replyId = null
    call.status = 'ended'
    captureState.status = 'stopped'
    if (run) cleanupPromise = cleanupCall(run)
    trimHistory()
    publish()
    await cleanupPromise
    return snapshot()
  }

  async function continueCall(options: VoiceStartOptions = {}): Promise<VoiceSnapshot> {
    if (call.status !== 'ended' && call.status !== 'failed') return snapshot()
    return start(call.conversationRef, options)
  }

  async function retryInput(id: string): Promise<void> {
    const input = inputById(id)
    if (!input) throw new Error('Unknown input')
    if (input.localDisposition === 'abandoned' || input.localDisposition === 'discarded') throw new Error('Locally ended input cannot be retried')
    if (input.admission === 'accepted') throw new Error('Accepted input cannot be retried')
    if (input.admission === 'unknown') throw codedError('Unknown admission requires evidence check or explicit superseding send', 'VOICE_ADMISSION_UNKNOWN')
    if (!RETRYABLE_INPUT_STATUSES.has(input.status)) throw new Error('Input is not available to retry')
    const missingClips = input.clips.filter(c => c.transcript === null)
    if (missingClips.length > 0) {
      const selection = input.run?.selection ?? call.selection
      for (const clip of missingClips) recognitionQueue.push({ input, clip, selection })
      input.status = 'recognizing'
      input.holdUntilExplicit = true
      input.failure = null
      runRecognitionQueue()
      publish()
      return
    }
    input.status = 'queued'
    input.admission = 'not_attempted'
    input.holdUntilExplicit = false
    input.failure = null
    await deliverNext()
  }

  function createSupersedingInput(input: VoiceInputRecord<TTimer>, transcript: string): VoiceInputRecord<TTimer> {
    if (unresolvedCount() >= VOICE_LIMITS.unresolvedInputs) throw codedError('Voice input limit reached', 'VOICE_INPUT_LIMIT')
    const duplicateRisk = input.admission === 'unknown'
    const run = activeRun ?? input.run
    const replacement: VoiceInputRecord<TTimer> = {
      inputId: ports.ids.createId('input'),
      order: ++order,
      epoch: ++epoch,
      conversationRef: cloneRef(input.conversationRef),
      scopeId: run?.scopeId ?? input.scopeId,
      callGeneration: run?.generation ?? input.callGeneration,
      run,
      status: 'held',
      admission: 'not_attempted',
      startSample: null,
      endSample: null,
      clips: [],
      transcript,
      sealed: true,
      failure: duplicateRisk ? { code: 'VOICE_POSSIBLE_DUPLICATE', stage: 'admission', retryable: false, outcome: 'unknown' } : null,
      duplicateRisk,
      supersedes: { inputId: input.inputId, submissionId: input.submissionId ?? null },
    }
    inputs.push(replacement)
    suppressReplies(replacement.epoch)
    return replacement
  }

  async function editInput(id: string, text: string): Promise<string> {
    const input = inputById(id)
    if (!input) throw new Error('Unknown input')
    if (input.localDisposition === 'abandoned' || input.localDisposition === 'discarded' || input.admission === 'discarded') {
      throw new Error('Locally ended input cannot be edited')
    }
    if (typeof text !== 'string' || !text.trim() || text.length > LIMITS.voiceSourceTextChars) throw new TypeError('Edited voice text is invalid')
    if (input.admission === 'accepted') throw new Error('Accepted input cannot be edited')
    if (input.admission === 'unknown' || input.submissionId) {
      const replacement = createSupersedingInput(input, text.trim())
      publish()
      return replacement.inputId
    }
    input.transcript = text.trim()
    input.status = 'held'
    input.admission = 'not_attempted'
    input.failure = null
    publish()
    return input.inputId
  }

  async function submitHeld(id: string): Promise<string> {
    const input = inputById(id)
    if (!input) throw new Error('Unknown input')
    if (!input.transcript) throw new Error('Input has no transcript')
    if (input.localDisposition === 'abandoned' || input.localDisposition === 'discarded') throw new Error('Locally ended input cannot be submitted')
    if (input.admission === 'accepted') throw new Error('Accepted input cannot be resubmitted')
    if (!SUBMITTABLE_INPUT_STATUSES.has(input.status) && input.admission !== 'rejected' && input.admission !== 'unknown') {
      throw new Error('Input is not held for explicit submission')
    }
    const target = input.admission === 'unknown' || input.submissionId ? createSupersedingInput(input, input.transcript) : input
    target.status = 'queued'
    target.holdUntilExplicit = false
    await deliverNext()
    return target.inputId
  }

  async function discardInput(id: string): Promise<void> {
    const input = inputById(id)
    if (!input) return
    if (input.localDisposition === 'abandoned') throw new Error('Abandoned input must remain available for late admission evidence')
    if (input.admission === 'accepted') throw new Error('Accepted input cannot be discarded')
    input.status = 'discarded'
    input.admission = 'discarded'
    if (currentInput === input) currentInput = null
    await releaseInputAudio(input)
    publish()
  }

  const isResolvedAdmission = (input: VoiceInputRecord<TTimer>): boolean =>
    input.admission === 'accepted' || input.admission === 'rejected'

  async function retryUnknown(id: string): Promise<VoiceSnapshot> {
    const input = inputById(id)
    if (!input || input.admission !== 'unknown') throw new Error('Input is not unknown')
    const result = await checkAdmission(input)
    if (input.localDisposition === 'discarded') { publish(); return snapshot() }
    if (!result || !isResolvedAdmission(input)) {
      input.status = input.localDisposition === 'abandoned' ? 'abandoned' : 'unknown'
      input.admission = 'unknown'
    }
    publish()
    return snapshot()
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    await hangup()
    await cleanupPromise
    disposed = true
    for (const run of [...drainingRuns]) {
      if (run.drainTimer != null) ports.clock.cancel(run.drainTimer)
      await releaseRunConversation(run)
    }
    listeners.clear()
    for (const input of inputs) {
      if (input.admission !== 'accepted' && input.admission !== 'discarded') await releaseInputAudio(input)
    }
    try { await ports.playback.release?.() } catch {}
  }

  return {
    start,
    mute,
    unmute,
    setOutputEnabled,
    hangup,
    continueCall,
    retryInput,
    editInput,
    submitHeld,
    discardInput,
    retryUnknown,
    playStoredAudio,
    getSnapshot: snapshot,
    subscribe(fn: (snapshot: VoiceSnapshot) => void) {
      listeners.add(fn)
      fn(snapshot())
      return () => listeners.delete(fn)
    },
    dispose,
  }
}
