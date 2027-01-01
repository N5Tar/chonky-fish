import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Tensor as OrtTensor } from 'onnxruntime-web/wasm'
import { SPEAKER_MODEL } from '../audio/speaker/model.ts'
import {
  frameCount,
  hasEnoughVoice,
  SILERO_CONTEXT_SAMPLES,
  SILERO_FRAME_SAMPLES,
  SPEAKER_SAMPLE_RATE,
  validatePcm,
  voicedSamplesForFrame,
} from '../audio/speaker/algorithms/voice-activity.ts'

const SPEAKER_EMBEDDING_SIZE = 192
const SILERO_STATE_FLOATS = 2 * 1 * 128

type OrtRuntime = typeof import('onnxruntime-web/wasm')
type OrtSession = Awaited<ReturnType<OrtRuntime['InferenceSession']['create']>>

export interface SpeakerAnalysis {
  readonly embedding: Float32Array
  readonly voicedMs: number
  readonly clippedRatio: number
}

export interface SpeakerInference {
  analyze(pcm: Float32Array): Promise<SpeakerAnalysis | null>
  release(): Promise<void>
}

let vadModelBytesPromise: Promise<Uint8Array> | null = null

function loadVadModelBytes(): Promise<Uint8Array> {
  if (!vadModelBytesPromise) {
    const pending = readFile(new URL('../audio/web/assets/silero_vad.onnx', import.meta.url))
      .then((buffer) => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))
    vadModelBytesPromise = pending
    void pending.catch(() => {
      if (vadModelBytesPromise === pending) vadModelBytesPromise = null
    })
  }
  return vadModelBytesPromise
}

function tensor(runtime: OrtRuntime, data: Float32Array | BigInt64Array, dims: readonly number[]): OrtTensor {
  return new runtime.Tensor(data instanceof BigInt64Array ? 'int64' : 'float32', data, dims)
}

function assertModelContract(session: OrtSession, inputNames: readonly string[], outputNames: readonly string[], label: string): void {
  const sameNames = (actual: readonly string[], expected: readonly string[]) =>
    actual.length === expected.length && expected.every((name) => actual.includes(name))
  if (!sameNames(session.inputNames, inputNames) || !sameNames(session.outputNames, outputNames)) {
    throw new Error(`${label} ONNX tensor contract mismatch`)
  }
}

function disposeAll(values: Iterable<OrtTensor | undefined>): void {
  for (const value of values) value?.dispose()
}

export async function createSpeakerInference(modelBytes: Uint8Array): Promise<SpeakerInference> {
  if (!(modelBytes instanceof Uint8Array)) throw new TypeError('Speaker model must be Uint8Array')
  if (modelBytes.byteLength !== SPEAKER_MODEL.bytes) throw new RangeError('Speaker model length mismatch')
  const modelSnapshot = new Uint8Array(modelBytes)
  const digest = createHash('sha256').update(modelSnapshot).digest('hex')
  if (digest !== SPEAKER_MODEL.sha256) throw new Error('Speaker model SHA-256 mismatch')

  const ort: OrtRuntime = await import('onnxruntime-web/wasm')
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  const [speakerResult, vadResult] = await Promise.allSettled([
    ort.InferenceSession.create(modelSnapshot, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' }),
    loadVadModelBytes().then((vadBytes) =>
      ort.InferenceSession.create(vadBytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' })),
  ])
  const speakerSession = speakerResult.status === 'fulfilled' ? speakerResult.value : null
  const vadSession = vadResult.status === 'fulfilled' ? vadResult.value : null
  if (speakerResult.status === 'rejected' || vadResult.status === 'rejected') {
    const releases: Promise<void>[] = []
    if (speakerSession) releases.push(speakerSession.release())
    if (vadSession) releases.push(vadSession.release())
    await Promise.allSettled(releases)
    if (speakerResult.status === 'rejected') throw speakerResult.reason
    if (vadResult.status === 'rejected') throw vadResult.reason
    throw new Error('Speaker inference session creation failed')
  }
  if (!speakerSession || !vadSession) throw new Error('Speaker inference sessions failed to initialize')
  try {
    assertModelContract(speakerSession, ['wav', 'lens'], ['emb'], 'Speaker')
    assertModelContract(vadSession, ['input', 'state', 'sr'], ['output', 'stateN'], 'Silero VAD')
  } catch (error) {
    await Promise.allSettled([speakerSession.release(), vadSession.release()])
    throw error
  }

  const activeSpeakerSession = speakerSession
  const activeVadSession = vadSession
  let closed = false
  let queue: Promise<void> = Promise.resolve()
  let releasePromise: Promise<void> | null = null

  async function analyzeOne(pcm: Float32Array): Promise<SpeakerAnalysis | null> {
    const { samples, clippedRatio } = validatePcm(pcm)
    const voicedPcm = new Float32Array(samples.length)
    let voicedSamples = 0
    const context = new Float32Array(SILERO_CONTEXT_SAMPLES)
    let state: OrtTensor | undefined
    let sampleRate: OrtTensor | undefined
    try {
      try {
        state = tensor(ort, new Float32Array(SILERO_STATE_FLOATS), [2, 1, 128])
        sampleRate = tensor(ort, BigInt64Array.from([BigInt(SPEAKER_SAMPLE_RATE)]), [])
        const count = frameCount(samples.length)
        for (let frameIndex = 0; frameIndex < count; frameIndex++) {
          const start = frameIndex * SILERO_FRAME_SAMPLES
          const actualCount = Math.min(SILERO_FRAME_SAMPLES, samples.length - start)
          const inputSamples = new Float32Array(SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES)
          inputSamples.set(context)
          inputSamples.set(samples.subarray(start, start + actualCount), SILERO_CONTEXT_SAMPLES)
          let input: OrtTensor | undefined
          let result: Record<string, OrtTensor | undefined> = {}
          let retainedState: OrtTensor | undefined
          try {
            input = tensor(ort, inputSamples, [1, SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES])
            if (!state || !sampleRate) throw new Error('Silero VAD state is unavailable')
            const previousState = state
            result = await activeVadSession.run({ input, state: previousState, sr: sampleRate })
            const probability = Number(result.output?.data[0] ?? Number.NaN)
            const nextState = result.stateN
            if (!Number.isFinite(probability) || !nextState) throw new Error('Silero VAD returned invalid inference data')
            previousState.dispose()
            state = nextState
            retainedState = nextState
            const accepted = voicedSamplesForFrame(probability, actualCount)
            if (accepted > 0) {
              voicedPcm.set(samples.subarray(start, start + accepted), voicedSamples)
              voicedSamples += accepted
            }
            context.set(inputSamples.subarray(SILERO_FRAME_SAMPLES))
          } finally {
            input?.dispose()
            inputSamples.fill(0)
            for (const value of Object.values(result)) {
              if (value && value !== retainedState) value.dispose()
            }
          }
        }
      } finally {
        state?.dispose()
        sampleRate?.dispose()
        context.fill(0)
      }

      if (!hasEnoughVoice(voicedSamples)) return null
      let wav: OrtTensor | undefined
      let lens: OrtTensor | undefined
      let result: Record<string, OrtTensor | undefined> = {}
      try {
        wav = tensor(ort, voicedPcm.subarray(0, voicedSamples), [1, voicedSamples])
        lens = tensor(ort, new Float32Array([1]), [1])
        result = await activeSpeakerSession.run({ wav, lens })
        const embedding = result.emb?.data
        if (!(embedding instanceof Float32Array) || embedding.length !== SPEAKER_EMBEDDING_SIZE) {
          throw new Error('Speaker model returned an invalid embedding')
        }
        for (const value of embedding) {
          if (!Number.isFinite(value)) throw new Error('Speaker model returned a non-finite embedding')
        }
        return { embedding: embedding.slice(), voicedMs: voicedSamples * 1000 / SPEAKER_SAMPLE_RATE, clippedRatio }
      } finally {
        wav?.dispose()
        lens?.dispose()
        disposeAll(Object.values(result))
      }
    } finally {
      voicedPcm.fill(0)
    }
  }

  return {
    analyze(pcm: Float32Array): Promise<SpeakerAnalysis | null> {
      if (closed) return Promise.reject(new Error('Speaker inference has been released'))
      const task = queue.then(() => {
        if (closed) throw new Error('Speaker inference has been released')
        return analyzeOne(pcm)
      })
      queue = task.then(() => {}, () => {})
      return task
    },
    release(): Promise<void> {
      if (releasePromise) return releasePromise
      closed = true
      releasePromise = queue.then(async () => {
        const results = await Promise.allSettled([activeSpeakerSession.release(), activeVadSession.release()])
        const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failure) throw failure.reason
      })
      return releasePromise
    },
  }
}
