import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./windows-tts.ps1', import.meta.url))
let helperSource: string | undefined
const MAX_OUTPUT = 20 * 1024 * 1024
const MAX_AUDIO = 12 * 1024 * 1024

export interface WindowsTtsCodedError extends Error {
  code?: string
}

export interface WaveInfo {
  readonly codec: 'pcm_s16le'
  readonly channels: 1 | 2
  readonly sampleRate: number
  readonly frames: number
  readonly durationMs: number
  readonly bytes: number
}

export interface WindowsTtsInspection {
  readonly supported: true
  readonly providerId: 'windows-system-speech'
  readonly reason: null
}

export interface WindowsTtsSynthesizeInput {
  readonly text: string
  readonly voiceId?: string | null
  readonly rate?: number
  readonly signal?: AbortSignal
}

export interface WindowsTtsSynthesizeResult {
  readonly wav: Buffer
  readonly info: WaveInfo
}

export interface WindowsTtsService {
  inspect(): WindowsTtsInspection
  listVoices(): Promise<unknown[]>
  synthesize(input: WindowsTtsSynthesizeInput): Promise<WindowsTtsSynthesizeResult>
  close(): void
}

export interface WindowsTtsOptions {
  readonly executable: string
  readonly timeoutMs?: number
}

interface PendingRequest {
  readonly resolve: (value: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
  readonly signal: AbortSignal | undefined
  readonly abort: () => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly settle: (error: Error | null, value?: Record<string, unknown>) => void
  killTimer: ReturnType<typeof setTimeout> | null
}

function codedError(message: string, code: string, cause?: unknown): WindowsTtsCodedError {
  const error: WindowsTtsCodedError = cause === undefined ? new Error(message) : new Error(message, { cause })
  error.code = code
  return error
}

function assignCode(error: unknown, code: string): WindowsTtsCodedError {
  if (error instanceof Error) {
    const tagged: WindowsTtsCodedError = error
    tagged.code = code
    return tagged
  }
  return codedError(typeof error === 'string' ? error : 'TTS helper failed', code, error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function loadHelperSource(): string {
  return helperSource ??= readFileSync(helper, 'utf8')
}

function waveInfo(wav: unknown): WaveInfo {
  if (!Buffer.isBuffer(wav) || wav.length < 44 || wav.length > MAX_AUDIO ||
      wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw codedError('Invalid WAV output', 'TTS_INVALID_WAV')
  }
  let offset = 12
  let format: { codec: number; channels: number; sampleRate: number; bits: number } | null = null
  let dataBytes = 0
  while (offset + 8 <= wav.length) {
    const name = wav.toString('ascii', offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    const start = offset + 8
    if (start + size > wav.length) throw codedError('Truncated WAV output', 'TTS_INVALID_WAV')
    if (name === 'fmt ' && size >= 16) {
      format = {
        codec: wav.readUInt16LE(start),
        channels: wav.readUInt16LE(start + 2),
        sampleRate: wav.readUInt32LE(start + 4),
        bits: wav.readUInt16LE(start + 14),
      }
    }
    if (name === 'data') dataBytes = size
    offset = start + size + (size & 1)
  }
  if (!format || format.codec !== 1 || (format.channels !== 1 && format.channels !== 2) ||
      format.sampleRate < 8000 || format.sampleRate > 48000 || format.bits !== 16 ||
      !dataBytes || dataBytes % (format.channels * 2) !== 0) {
    throw codedError('Unsupported WAV format', 'TTS_INVALID_WAV')
  }
  const frames = dataBytes / (format.channels * 2)
  if (frames > format.sampleRate * 300) throw codedError('WAV is too long', 'TTS_LIMIT_EXCEEDED')
  return {
    codec: 'pcm_s16le',
    channels: format.channels,
    sampleRate: format.sampleRate,
    frames,
    durationMs: Math.ceil(frames * 1000 / format.sampleRate),
    bytes: wav.length,
  }
}

/** This factory is called only by the platform/index.ts Windows x64 branch. */
export function createWindowsTts({ executable, timeoutMs = 15000 }: WindowsTtsOptions): WindowsTtsService {
  if (typeof executable !== 'string' || !executable) throw new TypeError('A fixed Windows PowerShell executable is required')
  let child: ReturnType<typeof spawn> | null = null
  const stdoutChunks: string[] = []
  let stdoutBytes = 0
  let stderr = ''
  let closed = false
  const pending = new Map<string, PendingRequest>()

  function failChild(error: Error): void {
    const current = child
    child = null
    stdoutChunks.length = 0
    stdoutBytes = 0
    stderr = ''
    if (current && current.exitCode === null) { try { current.kill() } catch {} }
    for (const [id, item] of pending) {
      clearTimeout(item.timer)
      if (item.killTimer !== null) clearTimeout(item.killTimer)
      item.signal?.removeEventListener('abort', item.abort)
      item.reject(error)
      pending.delete(id)
    }
  }

  function processLine(line: string): boolean {
    const trimmed = line.trim()
    if (!trimmed) return true
    let parsed: unknown
    try { parsed = JSON.parse(trimmed) } catch {
      failChild(codedError('Malformed TTS helper response', 'TTS_HELPER_FAILED'))
      return false
    }
    if (!isRecord(parsed)) {
      failChild(codedError('Malformed TTS helper response', 'TTS_HELPER_FAILED'))
      return false
    }
    const id = typeof parsed.id === 'string' ? parsed.id : null
    if (id === null) return true
    const item = pending.get(id)
    if (!item) return true
    clearTimeout(item.timer)
    if (item.killTimer !== null) clearTimeout(item.killTimer)
    item.signal?.removeEventListener('abort', item.abort)
    pending.delete(id)
    if (item.signal?.aborted) item.reject(codedError('Synthesis cancelled', 'TTS_CANCELLED'))
    else if (parsed.error) item.reject(codedError(String(parsed.error), String(parsed.error)))
    else item.resolve(parsed)
    return true
  }

  function ensureChild(): ReturnType<typeof spawn> {
    if (closed) throw codedError('TTS service is closed', 'TTS_UNAVAILABLE')
    if (child) return child
    const source = loadHelperSource()
    child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', source], {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const instance = child
    if (!instance.stdout || !instance.stderr || !instance.stdin) {
      failChild(codedError('Windows PowerShell stdio unavailable', 'TTS_HELPER_FAILED'))
      throw codedError('Windows PowerShell stdio unavailable', 'TTS_HELPER_FAILED')
    }
    instance.stdout.setEncoding('utf8')
    instance.stderr.setEncoding('utf8')
    instance.stdout.on('data', (chunk: string | Buffer) => {
      if (child !== instance) return
      const part = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stdoutBytes += Buffer.byteLength(part)
      if (stdoutBytes > MAX_OUTPUT) {
        failChild(codedError('TTS output limit exceeded', 'TTS_LIMIT_EXCEEDED'))
        return
      }
      let nl = part.indexOf('\n')
      if (nl < 0) {
        if (part.length > 0) stdoutChunks.push(part)
        return
      }
      let line = stdoutChunks.length === 0 ? part.slice(0, nl) : stdoutChunks.join('') + part.slice(0, nl)
      stdoutChunks.length = 0
      let offset = nl + 1
      while (true) {
        if (!processLine(line) || child !== instance) return
        nl = part.indexOf('\n', offset)
        if (nl < 0) break
        line = part.slice(offset, nl)
        offset = nl + 1
      }
      if (offset < part.length) {
        const rest = part.slice(offset)
        stdoutChunks.push(rest)
        stdoutBytes = Buffer.byteLength(rest)
      } else {
        stdoutBytes = 0
      }
    })
    instance.stderr.on('data', (chunk: string | Buffer) => {
      const part = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderr = (stderr + part).slice(-4096)
    })
    instance.once('error', (error: Error) => {
      if (child === instance) failChild(codedError('Windows PowerShell could not start', 'TTS_HELPER_FAILED', error))
    })
    instance.once('close', (code: number | null) => {
      if (child === instance) failChild(codedError(stderr.trim() || `PowerShell exited ${code}`, 'TTS_HELPER_FAILED'))
    })
    return instance
  }

  function invoke(
    request: Record<string, unknown>,
    { signal, timeout = timeoutMs }: { signal?: AbortSignal; timeout?: number } = {},
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.reject(codedError('Synthesis cancelled', 'TTS_CANCELLED'))
    return new Promise((resolve, reject) => {
      let worker: ReturnType<typeof spawn>
      try { worker = ensureChild() } catch (error: unknown) {
        reject(error instanceof Error ? error : codedError('TTS helper unavailable', 'TTS_HELPER_FAILED', error))
        return
      }
      const id = randomUUID()
      const settle = (error: Error | null, value?: Record<string, unknown>): void => {
        const item = pending.get(id)
        if (!item) return
        clearTimeout(item.timer)
        if (item.killTimer !== null) clearTimeout(item.killTimer)
        signal?.removeEventListener('abort', item.abort)
        pending.delete(id)
        if (error) reject(error)
        else resolve(value ?? {})
      }
      const scheduleKill = (message: string, code: string): void => {
        const item = pending.get(id)
        if (!item || item.killTimer !== null) return
        item.killTimer = setTimeout(() => {
          if (pending.has(id)) failChild(codedError(message, code))
        }, 500)
      }
      const abort = (): void => {
        try { worker.stdin?.write(JSON.stringify({ action: 'cancel', operationId: id }) + '\n') } catch {}
        scheduleKill('Synthesis cancellation did not settle', 'TTS_CANCELLED')
      }
      const timer = setTimeout(() => {
        try { worker.stdin?.write(JSON.stringify({ action: 'cancel', operationId: id }) + '\n') } catch {}
        scheduleKill('Synthesis timed out', 'TTS_TIMEOUT')
      }, timeout)
      pending.set(id, { resolve, reject, signal, abort, timer, settle, killTimer: null })
      signal?.addEventListener('abort', abort, { once: true })
      try { worker.stdin?.write(JSON.stringify({ ...request, id }) + '\n') } catch (error: unknown) {
        settle(assignCode(error, 'TTS_HELPER_FAILED'))
      }
    })
  }

  return {
    inspect: () => ({ supported: true, providerId: 'windows-system-speech', reason: null }),
    async listVoices(): Promise<unknown[]> {
      const result = await invoke({ action: 'voices' }, { timeout: 5000 })
      return isUnknownArray(result.voices) ? result.voices : []
    },
    async synthesize({ text, voiceId = null, rate = 0, signal }: WindowsTtsSynthesizeInput): Promise<WindowsTtsSynthesizeResult> {
      if (typeof text !== 'string' || !text.trim() || text.length > 12000) {
        throw codedError('Text must contain 1–12000 characters', 'TTS_INVALID_TEXT')
      }
      const result = await invoke({ action: 'synthesize', text, voiceId, rate }, { signal })
      if (typeof result.wav !== 'string') throw codedError('TTS helper returned no audio', 'TTS_HELPER_FAILED')
      const wav = Buffer.from(result.wav, 'base64')
      const info = waveInfo(wav)
      return { wav, info }
    },
    close(): void {
      closed = true
      failChild(codedError('TTS service closed', 'TTS_UNAVAILABLE'))
    },
  }
}

export { waveInfo as inspectWave }
