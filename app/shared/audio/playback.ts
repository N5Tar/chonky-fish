import { decodePcm16Wav, readPcm16Le } from './wav.ts'

const MAX_STREAM_BUFFER_SECONDS = 3
const MAX_STREAM_CHUNK_SECONDS = 0.5
const INV_PCM16_NEG = 1 / 32768
const INV_PCM16_POS = 1 / 32767

export interface PlaybackAudioBufferLike {
  copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number): void
}

export interface PlaybackAudioSourceLike {
  buffer: PlaybackAudioBufferLike | null
  onended: ((this: AudioScheduledSourceNode, ev: Event) => unknown) | null
  connect(destination: unknown): void
  disconnect(): void
  start(when?: number): void
  stop(): void
}

export interface PlaybackAudioContextLike {
  readonly state: string
  readonly sampleRate: number
  readonly currentTime: number
  readonly destination: unknown
  resume(): Promise<void>
  createBuffer(channels: number, length: number, sampleRate: number): PlaybackAudioBufferLike
  createBufferSource(): PlaybackAudioSourceLike
  close(): Promise<void>
}

export type PlaybackAudioContextCtor = new (
  options?: { readonly latencyHint?: AudioContextLatencyCategory | number },
) => PlaybackAudioContextLike

export interface PlaybackAudioStore {
  read(ref: unknown): Int16Array
}

export interface PlaybackOperationLike {
  readonly signal?: AbortSignal
}

export type PlaybackResult =
  | { readonly ended: true; readonly stopped?: undefined }
  | { readonly stopped: true; readonly ended?: undefined }

export interface PlaybackInspectResult {
  readonly available: boolean
  readonly unlocked: boolean
  readonly playing: boolean
  readonly sampleRate: number | null
}

export interface PlaybackUnlockResult {
  readonly ready: boolean
  readonly code?: 'VOICE_PLAYBACK_UNSUPPORTED'
  readonly sampleRate?: number
}

export interface PlayClipOptions {
  readonly onStarted?: () => void
  readonly onEnded?: () => void
  readonly onError?: (error: unknown) => void
}

export interface OpenPlaybackStreamOptions {
  readonly format?: unknown
  readonly operation?: PlaybackOperationLike
  readonly onStarted?: () => void
  readonly onError?: (error: unknown) => void
}

export interface PlaybackStream {
  append(data: Uint8Array | ArrayBuffer): Promise<void>
  endInput(): void
  readonly finished: Promise<PlaybackResult>
}

export interface WebPlaybackOptions {
  readonly audioStore?: PlaybackAudioStore
  readonly AudioContextCtor?: PlaybackAudioContextCtor
  readonly maxBufferedSeconds?: number
  readonly maxChunkSeconds?: number
}

export interface WebPlayback {
  inspect(): PlaybackInspectResult
  unlock(): Promise<PlaybackUnlockResult>
  play(clipRef: unknown, options?: PlayClipOptions): Promise<PlaybackResult>
  openStream(options?: OpenPlaybackStreamOptions): PlaybackStream
  stop(): void
  release(): Promise<void>
}

interface ParsedFormat {
  readonly codec?: unknown
  readonly sampleRate?: number
  readonly channels?: number
}

interface PcmFormat {
  readonly sampleRate: number
  readonly channels: 1 | 2
}

interface PlaybackRun {
  readonly kind: 'clip' | 'stream'
  readonly generation: number
  readonly sources: Set<PlaybackAudioSourceLike>
  readonly spaceWaiters: Array<() => void>
  readonly onStarted: () => void
  readonly onError: (error: unknown) => void
  readonly resolveFinished: (result: PlaybackResult) => void
  readonly rejectFinished: (error: unknown) => void
  readonly operation?: PlaybackOperationLike
  readonly format?: ParsedFormat
  readonly codec?: 'pcm_s16le' | 'wav'
  readonly pcmFormat?: PcmFormat | null
  bufferedSeconds: number
  nextStartAt: number
  pendingAppends: number
  inputEnded: boolean
  started: boolean
  settled: boolean
  stopping: boolean
  wavAdded: boolean
  cleanupSignal?: () => void
}

function playbackError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function pcmToFloat32Channel(
  pcm: Int16Array,
  frames: number,
  channels: number,
  channel: number,
): Float32Array<ArrayBuffer> {
  const data = new Float32Array(frames)
  if (channels === 1) {
    for (let i = 0; i < frames; i++) {
      const sample = pcm[i]
      data[i] = sample < 0 ? sample * INV_PCM16_NEG : sample * INV_PCM16_POS
    }
    return data
  }
  for (let frame = 0; frame < frames; frame++) {
    const sample = pcm[frame * channels + channel]
    data[frame] = sample < 0 ? sample * INV_PCM16_NEG : sample * INV_PCM16_POS
  }
  return data
}

function asFormat(value: unknown): ParsedFormat | null {
  if (!value || typeof value !== 'object') return null
  const codec = 'codec' in value ? value.codec : undefined
  const sampleRate = 'sampleRate' in value && typeof value.sampleRate === 'number' ? value.sampleRate : undefined
  const channels = 'channels' in value && typeof value.channels === 'number' ? value.channels : undefined
  return { codec, sampleRate, channels }
}

export function createWebPlayback({
  audioStore,
  AudioContextCtor = globalThis.AudioContext,
  maxBufferedSeconds = MAX_STREAM_BUFFER_SECONDS,
  maxChunkSeconds = MAX_STREAM_CHUNK_SECONDS,
}: WebPlaybackOptions = {}): WebPlayback {
  if (!audioStore) throw new TypeError('audioStore is required')
  let context: PlaybackAudioContextLike | null = null
  let active: PlaybackRun | null = null
  let unlocked = false
  let generation = 0

  function runningContext(): PlaybackAudioContextLike {
    if (!context || !unlocked || context.state !== 'running') {
      throw playbackError('Playback context is not unlocked', 'VOICE_PLAYBACK_LOCKED')
    }
    return context
  }

  function sourceFromBuffer(
    buffer: PlaybackAudioBufferLike,
    run: PlaybackRun,
    duration: number,
  ): PlaybackAudioSourceLike {
    const ctx = runningContext()
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(ctx.destination)
    const startAt = Math.max(ctx.currentTime || 0, run.nextStartAt || 0)
    run.nextStartAt = startAt + duration
    run.sources.add(source)
    run.bufferedSeconds += duration
    source.onended = () => {
      run.sources.delete(source)
      try { source.disconnect() } catch {}
      run.bufferedSeconds = run.sources.size ? Math.max(0, run.bufferedSeconds - duration) : 0
      for (const resolve of run.spaceWaiters.splice(0)) resolve()
      maybeFinish(run)
    }
    source.start(startAt)
    if (!run.started) {
      run.started = true
      try { run.onStarted?.() } catch {}
    }
    return source
  }

  function finish(run: PlaybackRun, result: PlaybackResult): void {
    if (run.settled) return
    run.settled = true
    run.cleanupSignal?.()
    if (active === run) active = null
    run.resolveFinished(result)
  }

  function fail(run: PlaybackRun, error: unknown): void {
    if (run.settled) return
    run.settled = true
    run.cleanupSignal?.()
    if (active === run) active = null
    for (const source of run.sources) {
      try { source.stop() } catch {}
      try { source.disconnect() } catch {}
    }
    run.sources.clear()
    run.bufferedSeconds = 0
    for (const resolve of run.spaceWaiters.splice(0)) resolve()
    try { run.onError?.(error) } catch {}
    run.rejectFinished(error)
  }

  function maybeFinish(run: PlaybackRun): void {
    if (!run.settled && !run.stopping && run.inputEnded && run.pendingAppends === 0 && run.sources.size === 0) {
      finish(run, { ended: true })
    }
  }

  function stopRun(run: PlaybackRun | null, result: PlaybackResult = { stopped: true }): void {
    if (!run || run.settled) return
    run.stopping = true
    for (const source of run.sources) {
      try { source.stop() } catch {}
      try { source.disconnect() } catch {}
    }
    run.sources.clear()
    run.bufferedSeconds = 0
    for (const resolve of run.spaceWaiters.splice(0)) resolve()
    finish(run, result)
  }

  function stop(): void {
    ++generation
    if (active) stopRun(active, { stopped: true })
  }

  async function waitForSpace(run: PlaybackRun, duration: number): Promise<void> {
    while (!run.settled && active === run && run.bufferedSeconds + duration > maxBufferedSeconds) {
      await new Promise<void>(resolve => run.spaceWaiters.push(resolve))
    }
    if (run.settled || active !== run || run.operation?.signal?.aborted) {
      throw playbackError('Playback was stopped', 'VOICE_PLAYBACK_STOPPED')
    }
  }

  function pcmBuffer(
    pcm: Int16Array,
    sampleRate: number,
    channels: number,
  ): { buffer: PlaybackAudioBufferLike; duration: number } {
    const frames = pcm.length / channels
    const buffer = runningContext().createBuffer(channels, frames, sampleRate)
    for (let channel = 0; channel < channels; channel++) {
      buffer.copyToChannel(pcmToFloat32Channel(pcm, frames, channels, channel), channel)
    }
    return { buffer, duration: frames / sampleRate }
  }

  function parsePcmFormat(format: ParsedFormat | null): PcmFormat {
    const sampleRate = format?.sampleRate
    const channels = format?.channels
    if (
      format?.codec !== 'pcm_s16le'
      || sampleRate === undefined
      || !Number.isInteger(sampleRate)
      || sampleRate < 8000
      || sampleRate > 192000
      || (channels !== 1 && channels !== 2)
    ) {
      throw playbackError('Unsupported PCM stream format', 'VOICE_AUDIO_FORMAT')
    }
    return { sampleRate, channels }
  }

  async function schedulePcm(
    run: PlaybackRun,
    pcm: Int16Array,
    sampleRate: number,
    channels: number,
  ): Promise<void> {
    // A producer chunk must fit even when no scheduled source can wake a waiter.
    if (!(maxBufferedSeconds >= 1 / sampleRate) || !(maxChunkSeconds > 0)) {
      throw playbackError('PCM buffer cannot accept a frame', 'VOICE_AUDIO_FRAME')
    }
    const maxFrames = Math.max(1, Math.floor(sampleRate * Math.min(maxChunkSeconds, maxBufferedSeconds)))
    const totalFrames = pcm.length / channels
    for (let startFrame = 0; startFrame < totalFrames; startFrame += maxFrames) {
      const frameCount = Math.min(maxFrames, totalFrames - startFrame)
      const samples = pcm.subarray(startFrame * channels, (startFrame + frameCount) * channels)
      const { buffer, duration } = pcmBuffer(samples, sampleRate, channels)
      await waitForSpace(run, duration)
      if (run.settled || active !== run) {
        throw playbackError('Playback was stopped', 'VOICE_PLAYBACK_STOPPED')
      }
      sourceFromBuffer(buffer, run, duration)
    }
  }

  function pcmToSamples(bytes: unknown): Int16Array {
    const data = bytes instanceof Uint8Array
      ? bytes
      : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : null
    if (!data || data.byteLength === 0 || data.byteLength % 2 !== 0) {
      throw playbackError('PCM frame must contain complete 16-bit samples', 'VOICE_AUDIO_FRAME')
    }
    return readPcm16Le(data, 0, data.byteLength)
  }

  function decodedWavBuffer(
    bytes: Uint8Array,
    format: ParsedFormat,
  ): { buffer: PlaybackAudioBufferLike; duration: number } {
    const decoded = decodePcm16Wav(bytes, { maxBytes: 16 * 1024 * 1024, maxSeconds: 300 })
    if (
      (format.sampleRate && format.sampleRate !== decoded.sampleRate)
      || (format.channels && format.channels !== decoded.channels)
    ) {
      throw playbackError('WAV header does not match the declared format', 'VOICE_AUDIO_FORMAT_MISMATCH')
    }
    return pcmBuffer(decoded.samples, decoded.sampleRate, decoded.channels)
  }

  return {
    inspect(): PlaybackInspectResult {
      return {
        available: Boolean(AudioContextCtor),
        unlocked,
        playing: Boolean(active && !active.settled),
        sampleRate: context?.sampleRate ?? null,
      }
    },
    async unlock(): Promise<PlaybackUnlockResult> {
      if (!AudioContextCtor) return { ready: false, code: 'VOICE_PLAYBACK_UNSUPPORTED' }
      context ||= new AudioContextCtor({ latencyHint: 'interactive' })
      if (context.state === 'suspended') await context.resume()
      unlocked = context.state === 'running'
      return { ready: unlocked, sampleRate: context.sampleRate }
    },
    play(
      clipRef: unknown,
      { onStarted = () => {}, onEnded = () => {}, onError = () => {} }: PlayClipOptions = {},
    ): Promise<PlaybackResult> {
      let ctx: PlaybackAudioContextLike
      try {
        ctx = runningContext()
      } catch (error) {
        onError(error)
        return Promise.reject(error)
      }
      stop()
      const mine = generation
      let pcm: Int16Array
      try {
        pcm = audioStore.read(clipRef)
      } catch (error) {
        onError(error)
        return Promise.reject(error)
      }
      const frames = pcmToFloat32Channel(pcm, pcm.length, 1, 0)
      const buffer = ctx.createBuffer(1, frames.length, 16000)
      buffer.copyToChannel(frames, 0)
      let resolveFinished: (result: PlaybackResult) => void = () => {}
      let rejectFinished: (error: unknown) => void = () => {}
      const finished = new Promise<PlaybackResult>((resolve, reject) => {
        resolveFinished = resolve
        rejectFinished = reject
      })
      const run: PlaybackRun = {
        kind: 'clip',
        generation: mine,
        sources: new Set(),
        bufferedSeconds: 0,
        spaceWaiters: [],
        nextStartAt: ctx.currentTime || 0,
        inputEnded: true,
        pendingAppends: 0,
        onStarted,
        onError,
        started: false,
        settled: false,
        stopping: false,
        wavAdded: false,
        resolveFinished,
        rejectFinished,
      }
      active = run
      try {
        const source = sourceFromBuffer(buffer, run, frames.length / 16000)
        source.onended = () => {
          run.sources.delete(source)
          try { source.disconnect() } catch {}
          if (active !== run || run.settled || run.stopping) return
          finish(run, { ended: true })
          try { onEnded() } catch {}
        }
      } catch (error) {
        fail(run, error)
      }
      return finished
    },
    openStream({
      format: rawFormat,
      operation,
      onStarted = () => {},
      onError = () => {},
    }: OpenPlaybackStreamOptions = {}): PlaybackStream {
      const ctx = runningContext()
      stop()
      const mine = generation
      const format = asFormat(rawFormat)
      const codec = format?.codec
      const pcmFormat = codec === 'pcm_s16le' ? parsePcmFormat(format) : null
      if ((codec !== 'pcm_s16le' && codec !== 'wav') || !format) {
        throw playbackError('Unsupported audio codec', 'VOICE_AUDIO_FORMAT')
      }
      const activeFormat: ParsedFormat = format
      let resolveFinished: (result: PlaybackResult) => void = () => {}
      let rejectFinished: (error: unknown) => void = () => {}
      const finished = new Promise<PlaybackResult>((resolve, reject) => {
        resolveFinished = resolve
        rejectFinished = reject
      })
      const run: PlaybackRun = {
        kind: 'stream',
        generation: mine,
        operation,
        format,
        codec,
        pcmFormat,
        sources: new Set(),
        bufferedSeconds: 0,
        spaceWaiters: [],
        nextStartAt: ctx.currentTime || 0,
        pendingAppends: 0,
        inputEnded: false,
        started: false,
        onStarted,
        onError,
        settled: false,
        stopping: false,
        wavAdded: false,
        resolveFinished,
        rejectFinished,
      }
      active = run
      const signal = operation?.signal
      if (signal) {
        const cancel = () => stopRun(run, { stopped: true })
        signal.addEventListener('abort', cancel, { once: true })
        run.cleanupSignal = () => signal.removeEventListener('abort', cancel)
        if (signal.aborted) cancel()
      }
      async function append(data: Uint8Array | ArrayBuffer): Promise<void> {
        if (run.settled || active !== run || run.inputEnded) {
          throw playbackError('Stream is no longer accepting audio', 'VOICE_PLAYBACK_STOPPED')
        }
        run.pendingAppends++
        try {
          if (codec === 'wav') {
            if (run.wavAdded) {
              throw playbackError('WAV stream accepts exactly one complete frame', 'VOICE_AUDIO_FRAME')
            }
            run.wavAdded = true
            const bytes = data instanceof Uint8Array
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : null
            if (!bytes) {
              throw playbackError('WAV frame must be a Uint8Array', 'VOICE_AUDIO_FRAME')
            }
            const { buffer, duration } = decodedWavBuffer(bytes, activeFormat)
            // A complete WAV is already a single size-bounded artifact. Queue
            // it as one buffer so long files can start and drain without a
            // producer waiting for space that no stream chunk can free.
            sourceFromBuffer(buffer, run, duration)
            return
          }
          if (!pcmFormat) throw playbackError('Unsupported PCM stream format', 'VOICE_AUDIO_FORMAT')
          const samples = pcmToSamples(data)
          if (samples.length % pcmFormat.channels !== 0) {
            throw playbackError('PCM frame ends mid-channel', 'VOICE_AUDIO_FRAME')
          }
          await schedulePcm(run, samples, pcmFormat.sampleRate, pcmFormat.channels)
        } catch (error) {
          if (!run.settled) fail(run, error)
          throw error
        } finally {
          run.pendingAppends = Math.max(0, run.pendingAppends - 1)
          maybeFinish(run)
        }
      }
      function endInput(): void {
        if (run.settled || run.inputEnded) return
        if (codec === 'wav' && !run.wavAdded) {
          fail(run, playbackError('WAV stream ended without a complete file', 'VOICE_AUDIO_FRAME'))
          return
        }
        run.inputEnded = true
        maybeFinish(run)
      }
      return { append, endInput, finished }
    },
    stop,
    async release(): Promise<void> {
      stop()
      if (context && context.state !== 'closed') await context.close()
      context = null
      unlocked = false
    },
  }
}
