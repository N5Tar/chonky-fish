import { createLinearResampler, floatToPcm16, type LinearResampler } from '../resample.ts'
import { createSileroVad, type SileroVad, type SileroVadOptions } from './vad.ts'
import type { AudioClipRef, PutClipOptions } from '../clips.ts'
import { VOICE_LIMITS } from '../../../../core/modules/voice/limits.ts'

export interface CaptureAudioStore {
  putClip(pcm16: Int16Array, options: PutClipOptions): AudioClipRef
}

export type CaptureAudioContextCtor = new (
  options?: AudioContextOptions,
) => AudioContext

export type CaptureEvent =
  | { readonly type: 'speech-start'; readonly sampleIndex: number }
  | { readonly type: 'speech-end'; readonly sampleIndex: number }
  | { readonly type: 'samples'; readonly sampleIndex: number; readonly level: number }
  | { readonly type: 'error'; readonly error: unknown }

export interface CaptureOperationLike {
  readonly signal?: AbortSignal
}

export interface CaptureInspectResult {
  readonly available: boolean
  readonly microphoneAvailable: boolean
  readonly modelAvailable: boolean
  readonly sampleRate: 16000
  readonly channels: 1
  readonly format: 'pcm_s16le'
  readonly vad: 'silero-onnx'
}

export interface CaptureStatus extends CaptureInspectResult {
  readonly running: boolean
  readonly gated: boolean
  readonly sampleCount: number
  readonly bufferedSamples: number
  readonly turnActive: boolean
  readonly vadPaused: boolean
}

export interface CaptureStartResult {
  readonly sampleRate: 16000
  readonly sourceSampleRate: number
  readonly trackSettings: MediaTrackSettings
  readonly duplex: {
    readonly nearEndDetection: true
    readonly echoCancellationEnabled: boolean
    readonly implementation: 'browser-aec'
    readonly deviceVerified: false
  }
}

export interface WebCaptureOptions<TTimer = unknown> {
  readonly audioStore?: CaptureAudioStore
  readonly modelUrl?: string
  readonly ortBaseUrl?: string
  readonly ortModuleUrl?: string
  readonly wasmPaths?: unknown
  readonly workletUrl?: string | URL
  readonly vadWorkerUrl?: string | URL
  readonly createVad?: (options: SileroVadOptions) => SileroVad
  readonly mediaDevices?: MediaDevices
  readonly AudioContextCtor?: CaptureAudioContextCtor
  readonly monoNow?: () => number
  readonly setIntervalFn?: ((callback: () => void, ms: number) => TTimer) | null
  readonly clearIntervalFn?: ((handle: TTimer) => void) | null
  readonly requireEchoCancellation?: boolean
  readonly constraints?: MediaStreamConstraints
}

export interface WebCapture {
  inspect(): CaptureInspectResult
  start(options?: { readonly onEvent?: (event: CaptureEvent) => void; readonly operation?: CaptureOperationLike }): Promise<CaptureStartResult | undefined>
  fail(cause: unknown, code: string, mine?: number): void
  cut(range: { readonly startSample: number; readonly endSample: number }): AudioClipRef
  setTurnActive(value: unknown): void
  gate(value: unknown): void
  stop(): Promise<void>
  release(): Promise<void>
  readonly status: CaptureStatus
}

interface CaptureChunk {
  readonly startSample: number
  readonly endSample: number
  readonly pcm: Int16Array
}

const isList: (value: unknown) => value is readonly unknown[] = Array.isArray

function captureError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function attachCaptureError(cause: unknown, fallbackCode: string, mapName = false): unknown {
  const existingCode = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' && cause.code
    ? cause.code
    : undefined
  const name = cause && typeof cause === 'object' && 'name' in cause ? cause.name : undefined
  const code = mapName
    ? (name === 'NotAllowedError' ? 'VOICE_MIC_PERMISSION' : fallbackCode)
    : (existingCode || fallbackCode)
  if (cause && typeof cause === 'object') return Object.assign(cause, { code, stage: 'capture' })
  return Object.assign(new Error(String(cause)), { code, stage: 'capture' })
}

function isEchoCancellationEnabled(settings: MediaTrackSettings): boolean {
  const value: unknown = settings.echoCancellation
  return value === true || value === 'all'
}

function firstChunkAfter(chunks: readonly CaptureChunk[], startSample: number): number {
  let lo = 0
  let hi = chunks.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (chunks[mid].endSample <= startSample) lo = mid + 1
    else hi = mid
  }
  return lo
}

function readWorkletPcm(data: unknown): Float32Array | null {
  if (!data || typeof data !== 'object' || !('type' in data) || data.type !== 'pcm' || !('samples' in data)) {
    return null
  }
  const samples = data.samples
  if (samples instanceof Float32Array) return samples
  if (samples instanceof ArrayBuffer) return new Float32Array(samples)
  if (isList(samples)) {
    const out = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i++) out[i] = Number(samples[i])
    return out
  }
  return null
}

function readErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export function createWebCapture<TTimer = unknown>({
  audioStore,
  modelUrl,
  ortBaseUrl,
  ortModuleUrl,
  wasmPaths,
  workletUrl = new URL('./capture.worklet.js', import.meta.url),
  vadWorkerUrl = new URL('./vad.worker.js', import.meta.url),
  createVad = createSileroVad,
  mediaDevices = globalThis.navigator?.mediaDevices,
  AudioContextCtor = globalThis.AudioContext,
  monoNow = () => globalThis.performance?.now?.() ?? Date.now(),
  setIntervalFn,
  clearIntervalFn,
  requireEchoCancellation = false,
  constraints = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false }, video: false },
}: WebCaptureOptions<TTimer> = {}): WebCapture {
  if (!audioStore) throw new TypeError('audioStore is required')
  let stream: MediaStream | null = null
  let context: AudioContext | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let worklet: AudioWorkletNode | null = null
  let vad: SileroVad | null = null
  let resampler: LinearResampler | null = null
  let chunks: CaptureChunk[] = []
  let bufferedSamples = 0
  let nextSample = 0
  let generation = 0
  let running = false
  let gated = false
  let callback: (event: CaptureEvent) => void = () => {}
  let turnActive = false
  let vadPaused = false
  let stopWatchdog: (() => void) | null = null
  let lastSampleAt = 0
  let removeDeviceListener: (() => void) | null = null

  const startWatchdog = (fn: () => void, ms: number): (() => void) | null => {
    if (setIntervalFn === null) return null
    if (setIntervalFn !== undefined) {
      const handle = setIntervalFn(fn, ms)
      if (handle === null || handle === undefined) return null
      return () => { clearIntervalFn?.(handle) }
    }
    const handle = globalThis.setInterval(fn, ms)
    return () => { globalThis.clearInterval(handle) }
  }

  const activeStatus = (): CaptureInspectResult => {
    const microphone = Boolean(typeof mediaDevices?.getUserMedia === 'function' && AudioContextCtor && typeof globalThis.AudioWorkletNode === 'function')
    const model = Boolean(modelUrl && ortModuleUrl && wasmPaths && workletUrl && vadWorkerUrl && typeof globalThis.Worker === 'function')
    return { available: microphone && model, microphoneAvailable: microphone, modelAvailable: model, sampleRate: 16000, channels: 1, format: 'pcm_s16le', vad: 'silero-onnx' }
  }

  function prune(before: number): void {
    let drop = 0
    while (drop < chunks.length && chunks[drop].endSample <= before) {
      bufferedSamples -= chunks[drop].pcm.length
      drop++
    }
    if (drop > 0) chunks.splice(0, drop)
  }

  function append(samples: Float32Array): void {
    if (!samples.length) return
    const pcm = floatToPcm16(samples)
    const startSample = nextSample
    chunks.push({ startSample, endSample: startSample + pcm.length, pcm })
    nextSample += pcm.length
    bufferedSamples += pcm.length
    if (!turnActive) prune(Math.max(0, nextSample - 32000))
  }

  function getRange(startSample: number, endSample: number): Int16Array {
    if (startSample < 0 || endSample <= startSample || endSample > nextSample) {
      throw captureError('Capture sample range is unavailable', 'VOICE_CAPTURE_RANGE')
    }
    const result = new Int16Array(endSample - startSample)
    let written = 0
    for (let i = firstChunkAfter(chunks, startSample); i < chunks.length; i++) {
      const chunk = chunks[i]
      if (chunk.startSample >= endSample) break
      const from = Math.max(startSample, chunk.startSample)
      const to = Math.min(endSample, chunk.endSample)
      if (to > from) {
        result.set(chunk.pcm.subarray(from - chunk.startSample, to - chunk.startSample), from - startSample)
        written += to - from
      }
    }
    if (written !== result.length) {
      throw captureError('Capture buffer has a sample gap', 'VOICE_CAPTURE_GAP')
    }
    return result
  }

  async function stop(): Promise<void> {
    ++generation
    running = false
    stopWatchdog?.()
    stopWatchdog = null
    removeDeviceListener?.()
    removeDeviceListener = null
    const oldStream = stream
    const oldContext = context
    const oldWorklet = worklet
    const oldSource = source
    const oldVad = vad
    stream = null
    context = null
    worklet = null
    source = null
    vad = null
    resampler = null
    chunks = []
    bufferedSamples = 0
    nextSample = 0
    turnActive = false
    vadPaused = false
    try { oldWorklet?.port.postMessage({ type: 'close' }); oldWorklet?.disconnect() } catch {}
    try { oldSource?.disconnect() } catch {}
    try { oldStream?.getTracks?.().forEach((track) => track.stop()) } catch {}
    try { oldVad?.close() } catch {}
    try { if (oldContext && oldContext.state !== 'closed') await oldContext.close() } catch {}
  }

  function fail(cause: unknown, code: string, mine = generation): void {
    if (mine !== generation || vadPaused) return
    vadPaused = true
    running = false
    const message = cause && typeof cause === 'object' && 'message' in cause && typeof cause.message === 'string' && cause.message
      ? cause.message
      : String(cause)
    const failure = Object.assign(new Error(message), { code, cause })
    try { callback({ type: 'error', error: failure }) } catch {}
    void stop()
  }

  return {
    inspect: activeStatus,
    async start({ onEvent, operation } = {}): Promise<CaptureStartResult | undefined> {
      if (typeof mediaDevices?.getUserMedia !== 'function' || !AudioContextCtor || typeof globalThis.AudioWorkletNode !== 'function') {
        throw captureError('AudioWorklet microphone capture is unavailable', 'VOICE_CAPTURE_UNSUPPORTED')
      }
      if (!modelUrl || !ortModuleUrl || !wasmPaths || !workletUrl || !vadWorkerUrl) {
        throw captureError('Pinned Silero model or ONNX runtime assets are unavailable', 'VOICE_VAD_ASSETS_UNAVAILABLE')
      }
      await stop()
      const mine = ++generation
      callback = typeof onEvent === 'function' ? onEvent : () => {}
      gated = false
      turnActive = false
      vadPaused = false
      lastSampleAt = monoNow()
      let acquired: MediaStream
      try {
        acquired = await mediaDevices.getUserMedia(constraints)
      } catch (e: unknown) {
        throw attachCaptureError(e, 'VOICE_MIC_UNAVAILABLE', true)
      }
      if (mine !== generation || operation?.signal?.aborted) {
        acquired.getTracks?.().forEach((track) => track.stop())
        return
      }
      stream = acquired
      const track = acquired.getAudioTracks?.()[0]
      const trackEnded = () => fail(new Error('Microphone input track ended'), 'VOICE_MIC_DISCONNECTED', mine)
      track?.addEventListener?.('ended', trackEnded, { once: true })
      if (track && !track.addEventListener) track.onended = trackEnded
      if (requireEchoCancellation && mediaDevices.addEventListener) {
        const changed = () => fail(new Error('音频设备已变化，请重新开启通话以检查回声消除。'), 'VOICE_DEVICE_CHANGED', mine)
        mediaDevices.addEventListener('devicechange', changed)
        removeDeviceListener = () => mediaDevices.removeEventListener?.('devicechange', changed)
      }
      try {
        const actualSettings = track?.getSettings?.() || {}
        if (requireEchoCancellation && !isEchoCancellationEnabled(actualSettings)) {
          throw captureError('当前麦克风未启用回声消除，无法开启扬声器插话通话。', 'VOICE_DUPLEX_UNAVAILABLE')
        }
        const ctx = new AudioContextCtor({ latencyHint: 'interactive' })
        context = ctx
        await ctx.audioWorklet.addModule(workletUrl)
        if (mine !== generation) {
          acquired.getTracks?.().forEach((t) => t.stop())
          await ctx.close()
          return
        }
        const activeResampler = createLinearResampler(ctx.sampleRate, 16000)
        resampler = activeResampler
        const trackSettings = acquired.getAudioTracks?.()[0]?.getSettings?.() || {}
        const captureVad = createVad({
          modelUrl,
          ortBaseUrl,
          ortModuleUrl,
          wasmPaths,
          workerUrl: vadWorkerUrl,
          onSpeechStart: (sampleIndex) => { if (!gated && mine === generation) { turnActive = true; callback({ type: 'speech-start', sampleIndex: Math.max(0, sampleIndex) }) } },
          onSpeechEnd: (sampleIndex) => { if (!gated && mine === generation) callback({ type: 'speech-end', sampleIndex: Math.max(0, sampleIndex) }) },
          onSamples: (sampleIndex, level) => { if (!gated && mine === generation) callback({ type: 'samples', sampleIndex, level }) },
          onError: (error) => { fail(error, readErrorCode(error) || 'VOICE_VAD_FAILED', mine) },
        })
        vad = captureVad
        await captureVad.start()
        const activeSource = ctx.createMediaStreamSource(acquired)
        source = activeSource
        const node = new globalThis.AudioWorkletNode(
          ctx,
          'chonkyfish-voice-capture',
          { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' },
        )
        worklet = node
        node.port.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (!running || vadPaused || mine !== generation) return
          const rawSamples = readWorkletPcm(data)
          if (!rawSamples) return
          lastSampleAt = monoNow()
          if (gated) return
          const pcm = activeResampler.process(rawSamples)
          append(pcm)
          void captureVad.push(pcm).catch((error: unknown) => callback({ type: 'error', error }))
        }
        activeSource.connect(node)
        running = true
        stopWatchdog = startWatchdog(() => {
          if (running && mine === generation && monoNow() - lastSampleAt >= VOICE_LIMITS.samplingStallMs) {
            fail(new Error('No microphone samples arrived for two seconds'), 'VOICE_CAPTURE_STALLED', mine)
          }
        }, 500)
        return {
          sampleRate: 16000,
          sourceSampleRate: ctx.sampleRate,
          trackSettings,
          duplex: {
            nearEndDetection: true,
            echoCancellationEnabled: isEchoCancellationEnabled(trackSettings),
            implementation: 'browser-aec',
            deviceVerified: false,
          },
        }
      } catch (e: unknown) {
        await stop()
        throw attachCaptureError(e, 'VOICE_CAPTURE_START_FAILED')
      }
    },
    fail,
    cut({ startSample, endSample }): AudioClipRef {
      if (!running) throw captureError('Capture is stopped', 'VOICE_CAPTURE_STOPPED')
      if (
        !Number.isSafeInteger(startSample)
        || !Number.isSafeInteger(endSample)
        || endSample <= startSample
        || endSample - startSample > VOICE_LIMITS.clipSeconds * 16000
      ) {
        throw captureError('Capture clip range exceeds the 15 second limit', 'VOICE_CAPTURE_RANGE')
      }
      const pcm = getRange(startSample, endSample)
      const clip = audioStore.putClip(pcm, { sampleRate: 16000, channels: 1, sampleCount: pcm.length })
      prune(endSample - 4800)
      return clip
    },
    setTurnActive(value: unknown): void {
      turnActive = Boolean(value)
      if (!turnActive) prune(Math.max(0, nextSample - 32000))
    },
    gate(value: unknown): void {
      const next = Boolean(value)
      if (next === gated) return
      gated = next
      lastSampleAt = monoNow()
      turnActive = false
      chunks = []
      bufferedSamples = 0
      nextSample = 0
      resampler?.reset()
      vad?.reset()
    },
    stop,
    release: stop,
    get status(): CaptureStatus {
      return {
        ...activeStatus(),
        running,
        gated,
        sampleCount: nextSample,
        bufferedSamples,
        turnActive,
        vadPaused,
      }
    },
  }
}
