import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'

export const MAX_SAMPLE_BYTES = 16 * 1024

export type PerceptionSessionState = 'unknown' | 'locked' | 'unlocked'
export type PerceptionMissingField = 'foregroundApp' | 'idleSeconds' | 'lockState'
export type PerceptionAppPlatform = 'macos' | 'windows'
export type CollectorState = 'stopped' | 'unsupported' | 'starting' | 'running' | 'stale' | 'error' | 'stopping' | 'disposed'

export interface PerceptionForegroundApp {
  readonly platform: PerceptionAppPlatform
  readonly id: string
  readonly name: string
}

export interface PerceptionWireSample {
  readonly schemaVersion: 1
  readonly seq: number
  readonly observedAtMs: number
  readonly monotonicMs: number
  readonly foregroundApp: PerceptionForegroundApp | null
  readonly idleSeconds: number | null
  readonly sessionState: PerceptionSessionState
  readonly continuityBreak: boolean
  readonly missing: PerceptionMissingField[]
}

export interface PerceptionSample extends PerceptionWireSample {
  readonly runId: string
  readonly receivedAtMs: number
}

export interface CollectorStatus {
  readonly state: CollectorState
  readonly runId: string | null
  readonly lastSampleAt: number | null
  readonly error: string | null
}

export interface CollectorChildLike {
  readonly stdout: NodeJS.ReadableStream
  readonly stderr: NodeJS.ReadableStream
  readonly stdin: { on(event: 'error', listener: (error: Error) => void): unknown }
  kill(signal?: NodeJS.Signals | number): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
}

export interface CollectorOptions {
  readonly binaryPath?: string
  readonly supported?: boolean
  readonly onSample?: (sample: PerceptionSample) => unknown
  readonly onState?: (status: CollectorStatus) => void
  readonly onError?: (error: Error) => void
  readonly spawnImpl?: (
    command: string,
    args: string[],
    options: { shell: false; stdio: ['pipe', 'pipe', 'pipe']; windowsHide: true },
  ) => CollectorChildLike
  readonly now?: () => number
  readonly firstSampleTimeoutMs?: number
  readonly staleTimeoutMs?: number
  readonly killTimeoutMs?: number
}

export interface Collector {
  start(): Promise<{ runId: string }>
  stop(): Promise<void>
  dispose(): Promise<void>
  getStatus(): CollectorStatus
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const missingFields = new Set<string>(['foregroundApp', 'idleSeconds', 'lockState'])

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isUnknownArray = (v: unknown): v is readonly unknown[] => Array.isArray(v)
const isFiniteNonNegative = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0
const isValidText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !CONTROL_CHAR_RE.test(v)
const isAppPlatform = (v: unknown): v is PerceptionAppPlatform =>
  v === 'macos' || v === 'windows'
const isSessionState = (v: unknown): v is PerceptionSessionState =>
  v === 'unknown' || v === 'locked' || v === 'unlocked'
const isMissingField = (v: unknown): v is PerceptionMissingField =>
  typeof v === 'string' && missingFields.has(v)
const isThenable = (v: unknown): v is { then: unknown; catch?: unknown } =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && 'then' in v && typeof v.then === 'function'

/** Validate and project the wire schema; never retain arbitrary native fields. */
export function validateSample(value: unknown): PerceptionWireSample {
  if (!isRecord(value)) throw new Error('Invalid sample object')
  if (value.schemaVersion !== 1 || typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq < 0 ||
      typeof value.observedAtMs !== 'number' || !Number.isSafeInteger(value.observedAtMs) || value.observedAtMs < 0 ||
      !isFiniteNonNegative(value.monotonicMs)) {
    throw new Error('Invalid sample version or timing')
  }
  let foregroundApp: PerceptionForegroundApp | null = null
  if (value.foregroundApp != null) {
    const app = value.foregroundApp
    if (!isRecord(app) || !isAppPlatform(app.platform) || !isValidText(app.id, 512) || !isValidText(app.name, 256)) {
      throw new Error('Invalid foreground application')
    }
    foregroundApp = { platform: app.platform, id: app.id, name: app.name }
  }
  const idleSeconds = value.idleSeconds ?? null
  if (idleSeconds !== null && !isFiniteNonNegative(idleSeconds)) throw new Error('Invalid idle time')
  const sessionState = value.sessionState ?? 'unknown'
  if (!isSessionState(sessionState)) throw new Error('Invalid session state')
  if (value.continuityBreak != null && typeof value.continuityBreak !== 'boolean') throw new Error('Invalid continuity flag')
  const missing = new Set<PerceptionMissingField>()
  if (value.missing != null) {
    if (!isUnknownArray(value.missing) || value.missing.length > 3) throw new Error('Invalid missing fields')
    for (const field of value.missing) {
      if (!isMissingField(field)) throw new Error('Invalid missing fields')
      missing.add(field)
    }
  }
  if (!foregroundApp) missing.add('foregroundApp')
  if (idleSeconds === null) missing.add('idleSeconds')
  if (sessionState === 'unknown') missing.add('lockState')
  return {
    schemaVersion: 1,
    seq: value.seq,
    observedAtMs: value.observedAtMs,
    monotonicMs: value.monotonicMs,
    foregroundApp,
    idleSeconds,
    sessionState,
    continuityBreak: value.continuityBreak ?? false,
    missing: [...missing],
  }
}

/** No process exists until start(); stop waits for close before allowing a new run. */
export function createCollector({
  binaryPath,
  supported = true,
  onSample = () => {},
  onState = () => {},
  onError = () => {},
  spawnImpl = spawn,
  now = Date.now,
  firstSampleTimeoutMs = 20_000,
  staleTimeoutMs = 20_000,
  killTimeoutMs = 3_000,
}: CollectorOptions = {}): Collector {
  for (const timeout of [firstSampleTimeoutMs, staleTimeoutMs, killTimeoutMs]) {
    if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Collector timeouts must be positive')
  }
  let state: CollectorState = supported ? 'stopped' : 'unsupported'
  let child: CollectorChildLike | null = null
  let runId: string | null = null
  let lastSampleAt: number | null = null
  let error: string | null = null
  let disposed = false
  let firstTimer: ReturnType<typeof setTimeout> | undefined
  let staleTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let startPromise: Promise<{ runId: string }> | undefined
  let resolveStart: ((value: { runId: string }) => void) | null = null
  let rejectStart: ((reason: Error) => void) | null = null
  let closePromise: Promise<void> | undefined
  let resolveClose: (() => void) | null = null
  let scratch: Buffer | null = null
  let bufferedBytes = 0
  let ending = false
  let previousSeq = -1
  let wasStale = false

  const clearBuffer = (): void => {
    bufferedBytes = 0
  }

  const getStatus = (): CollectorStatus => ({ state, runId, lastSampleAt, error })
  const publish = (next: CollectorState): void => {
    state = next
    try { onState(getStatus()) } catch { /* Observers cannot break cleanup. */ }
  }
  const clearTimers = (): void => {
    clearTimeout(firstTimer)
    clearTimeout(staleTimer)
    clearTimeout(killTimer)
  }
  const terminate = (): void => {
    if (!child || ending) return
    ending = true
    clearTimeout(firstTimer)
    clearTimeout(staleTimer)
    const target = child
    try { target.kill('SIGTERM') } catch { /* Escalate below. */ }
    if (child !== target) return
    killTimer = setTimeout(() => {
      if (child === target) { try { target.kill('SIGKILL') } catch {} }
    }, killTimeoutMs)
  }
  const fail = (cause: unknown): void => {
    if (ending || disposed) return
    error = cause instanceof Error ? cause.message : 'Collector failure'
    publish('error')
    rejectStart?.(new Error(error))
    resolveStart = null
    rejectStart = null
    try { onError(new Error(error)) } catch {}
    terminate()
  }
  const receive = (chunk: Buffer | Uint8Array | string): void => {
    if (ending || disposed) return
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (part.length === 0) return
    let offset = 0
    while (offset < part.length) {
      const nl = part.indexOf(10, offset)
      if (nl === -1) {
        const remaining = part.length - offset
        if (bufferedBytes + remaining > MAX_SAMPLE_BYTES) {
          fail(new Error('Collector sample exceeds 16 KiB'))
          return
        }
        scratch ??= Buffer.allocUnsafe(MAX_SAMPLE_BYTES)
        part.copy(scratch, bufferedBytes, offset)
        bufferedBytes += remaining
        return
      }
      const pieceLength = nl - offset
      if (bufferedBytes + pieceLength > MAX_SAMPLE_BYTES) {
        fail(new Error('Collector sample exceeds 16 KiB'))
        return
      }
      let line: Buffer
      if (bufferedBytes === 0) {
        line = part.subarray(offset, nl)
      } else {
        scratch ??= Buffer.allocUnsafe(MAX_SAMPLE_BYTES)
        if (pieceLength > 0) part.copy(scratch, bufferedBytes, offset, nl)
        line = scratch.subarray(0, bufferedBytes + pieceLength)
        bufferedBytes = 0
      }
      offset = nl + 1
      try {
        const decoded: unknown = JSON.parse(utf8Decoder.decode(line))
        const wire = validateSample(decoded)
        if (wire.seq <= previousSeq) throw new Error('Collector sequence did not increase')
        const currentRunId = runId
        if (currentRunId === null) throw new Error('Collector has no active run')
        const sample: PerceptionSample = {
          schemaVersion: wire.schemaVersion,
          seq: wire.seq,
          observedAtMs: wire.observedAtMs,
          monotonicMs: wire.monotonicMs,
          foregroundApp: wire.foregroundApp,
          idleSeconds: wire.idleSeconds,
          sessionState: wire.sessionState,
          continuityBreak: wire.continuityBreak || wasStale,
          missing: wire.missing,
          runId: currentRunId,
          receivedAtMs: now(),
        }
        const result = onSample(sample)
        if (isThenable(result)) {
          if (typeof result.catch === 'function') result.catch(() => {})
          throw new Error('onSample must persist synchronously')
        }
        if (ending || disposed) return
        previousSeq = sample.seq
        wasStale = false
        lastSampleAt = sample.receivedAtMs
        clearTimeout(firstTimer)
        clearTimeout(staleTimer)
        staleTimer = setTimeout(() => {
          if (!ending && child) {
            wasStale = true
            publish('stale')
          }
        }, staleTimeoutMs)
        publish('running')
        resolveStart?.({ runId: currentRunId })
        resolveStart = null
        rejectStart = null
      } catch {
        fail(new Error('Collector emitted invalid sample or sample persistence failed'))
        return
      }
    }
  }
  const start = (): Promise<{ runId: string }> => {
    if (disposed) return Promise.reject(new Error('Collector disposed'))
    if (!supported) return Promise.reject(new Error('Collector platform unsupported'))
    if (child) {
      if (ending) return Promise.reject(new Error('Collector is still stopping'))
      return startPromise ?? Promise.reject(new Error('Collector failed to initialize'))
    }
    if (typeof binaryPath !== 'string' || !isAbsolute(binaryPath)) {
      return Promise.reject(new Error('Collector binaryPath must be absolute'))
    }
    runId = randomUUID()
    lastSampleAt = null
    error = null
    ending = false
    previousSeq = -1
    wasStale = false
    clearBuffer()
    startPromise = new Promise<{ runId: string }>((resolve, reject) => {
      resolveStart = resolve
      rejectStart = reject
    })
    // An independently triggered stop must not create an unhandled rejection.
    startPromise.catch(() => {})
    closePromise = new Promise<void>((resolve) => { resolveClose = resolve })
    state = 'starting'
    try {
      child = spawnImpl(binaryPath, [], { shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      child.stdout.on('data', receive)
      child.stdout.on('error', () => fail(new Error('Collector stdout failed')))
      child.stderr.on('data', () => {}) // Drain diagnostics without retaining activity or unbounded output.
      child.stderr.on('error', () => {})
      child.stdin.on('error', () => {})
      child.on('error', () => fail(new Error('Collector process failed to start')))
      child.once('close', () => {
        if (!ending && !disposed) fail(new Error('Collector exited unexpectedly'))
        clearTimers()
        child = null
        clearBuffer()
        scratch = null
        if (disposed) publish('disposed')
        else if (state !== 'error') publish('stopped')
        resolveClose?.()
        resolveClose = null
      })
      firstTimer = setTimeout(() => fail(new Error('Collector first sample timed out')), firstSampleTimeoutMs)
      publish('starting')
    } catch {
      fail(new Error('Collector process failed to start'))
      child = null
      clearTimers()
      resolveClose?.()
      resolveClose = null
    }
    return startPromise
  }
  const stop = (): Promise<void> => {
    if (!child) {
      if (!disposed && supported) publish('stopped')
      return Promise.resolve()
    }
    rejectStart?.(new Error('Collector stopped before first sample'))
    resolveStart = null
    rejectStart = null
    if (state !== 'error' && !disposed) publish('stopping')
    terminate()
    return closePromise ?? Promise.resolve()
  }
  const dispose = async (): Promise<void> => {
    disposed = true
    await stop()
    clearTimers()
    publish('disposed')
  }
  return { start, stop, dispose, getStatus }
}

export default createCollector
