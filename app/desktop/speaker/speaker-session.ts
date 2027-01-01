import { createSpeakerVerifier } from '../../../core/modules/voice/speaker-verification.ts'
import type { SpeakerTemplate, SpeakerUtterance } from '../../../core/modules/voice/speaker-verification.ts'
import type { SpeakerInference } from '../../shared/voice/speaker-inference.ts'
import {
  concatSamples,
  float32ToPcm16le,
  rms,
  SPEAKER_CALL_MAX_SAMPLES,
  SPEAKER_EMBEDDING_DIMENSIONS,
  SPEAKER_ENROLLMENT_MAX_SAMPLES,
  SPEAKER_FRAME_SAMPLES,
  SPEAKER_MAX_CLIPPING_RATIO,
  SPEAKER_MIN_ENROLLMENT_SPEECH_MS,
  SPEAKER_MODEL_ID,
  SPEAKER_PREROLL_SAMPLES,
  SPEAKER_RMS_FLOOR,
  SPEAKER_SAMPLE_RATE,
  speakerSplitFrame,
  speakerVerificationSliceRanges,
} from './algorithms/speaker-session.ts'

// Experimental thresholds are intentionally local and uncalibrated. A match is
// a conversational hint only; it must never authorize a sensitive operation.
const verifier = createSpeakerVerifier({
  modelId: SPEAKER_MODEL_ID,
  dimensions: SPEAKER_EMBEDDING_DIMENSIONS,
  minimumSpeechMs: 750,
  maximumClippingRatio: SPEAKER_MAX_CLIPPING_RATIO,
  minimumEnrollmentCosine: 0.55,
  rejectBelowCosine: 0.25,
  matchAtOrAboveCosine: 0.65,
})

export type SpeakerSessionReply =
  | { readonly status: 'ready' }
  | { readonly status: 'next'; readonly position: number }
  | { readonly status: 'retake'; readonly positions: number[] }
  | { readonly status: 'enrolled'; readonly template: string }
  | { readonly status: 'listening' | 'reject' | 'uncertain' }
  | VerifiedAudio

type Mode = 'enroll' | 'verify'
type VerifiedAudio = { readonly status: 'match' | 'part'; readonly pcm: string }
type FrameResult = 'listening' | 'reject' | 'uncertain' | VerifiedAudio

function isTemplate(value: unknown): value is SpeakerTemplate {
  if (typeof value !== 'object' || value === null || !('modelId' in value) || !('embedding' in value)) return false
  if (value.modelId !== SPEAKER_MODEL_ID || !Array.isArray(value.embedding)
    || value.embedding.length !== SPEAKER_EMBEDDING_DIMENSIONS) return false
  let nonZero = false
  for (const number of value.embedding) {
    if (typeof number !== 'number' || !Number.isFinite(number)) return false
    if (number !== 0) nonZero = true
  }
  return nonZero
}

export class SpeakerSession {
  readonly #inference: SpeakerInference
  readonly #enrollments: Array<SpeakerUtterance | undefined> = new Array(3)
  #mode: Mode | null = null
  #template: SpeakerTemplate | null = null
  #templateVector: number[] | null = null
  #endSilenceSamples = 0
  #preRoll: Float32Array[] = []
  #preRollSamples = 0
  #frameTail = new Float32Array(0)
  #segment: Float32Array[] = []
  #segmentSamples = 0
  #silenceSamples = 0
  #active = false
  #discarding = false
  #closed = false
  #generation = 0
  #closePromise: Promise<void> | null = null
  readonly #sensitive = new Set<Float32Array>()

  constructor(inference: SpeakerInference) { this.#inference = inference }

  initialize(input: { readonly mode: Mode; readonly template?: string; readonly endSilenceMs?: 800 | 1200 | 1800 }): SpeakerSessionReply {
    if (this.#closed || this.#mode !== null) throw new Error('session state')
    this.#mode = input.mode
    if (input.mode === 'verify') {
      if (typeof input.template !== 'string' || input.template.length > 16_384
        || (input.endSilenceMs !== 800 && input.endSilenceMs !== 1200 && input.endSilenceMs !== 1800)) throw new Error('init input')
      const parsed: unknown = JSON.parse(input.template)
      if (!isTemplate(parsed)) throw new Error('template')
      this.#templateVector = [...parsed.embedding]
      this.#template = { modelId: parsed.modelId, embedding: this.#templateVector }
      this.#endSilenceSamples = SPEAKER_SAMPLE_RATE * input.endSilenceMs / 1000
    } else if ('template' in input || 'endSilenceMs' in input) throw new Error('init input')
    return { status: 'ready' }
  }

  async enroll(position: number, pcm: Float32Array): Promise<SpeakerSessionReply> {
    const generation = this.#generation
    if (pcm instanceof Float32Array) this.#sensitive.add(pcm)
    try {
      this.#assertMode('enroll')
      if (!Number.isInteger(position) || position < 1 || position > 3
        || !(pcm instanceof Float32Array) || pcm.length === 0 || pcm.length > SPEAKER_ENROLLMENT_MAX_SAMPLES) throw new Error('enroll input')
      const analysis = await this.#inference.analyze(pcm)
      if (analysis) this.#sensitive.add(analysis.embedding)
      try {
        this.#assertGeneration(generation)
        if (!analysis) {
          this.#enrollments[position - 1]?.embedding.fill(0)
          this.#enrollments[position - 1] = undefined
          return { status: 'retake', positions: [position] }
        }
        if (analysis.voicedMs < SPEAKER_MIN_ENROLLMENT_SPEECH_MS
          || analysis.clippedRatio > SPEAKER_MAX_CLIPPING_RATIO) {
          this.#enrollments[position - 1]?.embedding.fill(0)
          this.#enrollments[position - 1] = undefined
          return { status: 'retake', positions: [position] }
        }
        this.#enrollments[position - 1]?.embedding.fill(0)
        this.#enrollments[position - 1] = {
          modelId: SPEAKER_MODEL_ID,
          embedding: new Float32Array(analysis.embedding),
          speechMs: analysis.voicedMs,
          clippingRatio: analysis.clippedRatio,
        }
      } finally {
        if (analysis) {
          this.#sensitive.delete(analysis.embedding)
          analysis.embedding.fill(0)
        }
      }
      const next = this.#enrollments.findIndex((entry) => entry === undefined)
      if (next >= 0) {
        return { status: 'next', position: next + 1 }
      }
      const utterances: SpeakerUtterance[] = []
      for (const enrollment of this.#enrollments) {
        if (!enrollment) throw new Error('session state')
        utterances.push(enrollment)
      }
      const result = verifier.enroll(utterances)
      if (result.status === 'retake') {
        for (const failed of result.positions) {
          this.#enrollments[failed - 1]?.embedding.fill(0)
          this.#enrollments[failed - 1] = undefined
        }
        return { status: 'retake', positions: [...result.positions] }
      }
      return { status: 'enrolled', template: JSON.stringify(result.template) }
    } finally {
      if (pcm instanceof Float32Array) {
        this.#sensitive.delete(pcm)
        pcm.fill(0)
      }
    }
  }

  async chunk(pcm: Float32Array): Promise<SpeakerSessionReply> {
    const generation = this.#generation
    if (pcm instanceof Float32Array) this.#sensitive.add(pcm)
    let samples: Float32Array | undefined
    try {
      this.#assertMode('verify')
      if (!(pcm instanceof Float32Array) || pcm.length === 0 || pcm.length > SPEAKER_SAMPLE_RATE / 2) throw new Error('chunk input')
      samples = concatSamples([this.#frameTail, pcm])
      this.#sensitive.add(samples)
      this.#frameTail.fill(0)
      const frameCount = Math.floor(samples.length / SPEAKER_FRAME_SAMPLES)
      this.#frameTail = samples.slice(frameCount * SPEAKER_FRAME_SAMPLES)
      let completed: FrameResult = 'listening'
      for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
        const frame = samples.subarray(frameIndex * SPEAKER_FRAME_SAMPLES, (frameIndex + 1) * SPEAKER_FRAME_SAMPLES)
        const result = await this.#frame(frame, generation)
        if (result !== 'listening') completed = result
      }
      this.#assertGeneration(generation)
      return typeof completed === 'string' ? { status: completed } : completed
    } finally {
      if (samples) {
        this.#sensitive.delete(samples)
        samples.fill(0)
      }
      if (pcm instanceof Float32Array) {
        this.#sensitive.delete(pcm)
        pcm.fill(0)
      }
    }
  }

  async #frame(frame: Float32Array, generation: number): Promise<FrameResult> {
    const voice = rms(frame) >= SPEAKER_RMS_FLOOR
    if (this.#discarding) {
      if (!voice) this.#silenceSamples += frame.length
      else this.#silenceSamples = 0
      if (this.#silenceSamples >= this.#endSilenceSamples) {
        this.#discarding = false
        this.#silenceSamples = 0
        this.#resetSegment()
        return 'reject'
      }
      return 'listening'
    }
    if (!this.#active) {
      if (!voice) {
        this.#preRoll.push(frame.slice())
        this.#preRollSamples += frame.length
        while (this.#preRollSamples > SPEAKER_PREROLL_SAMPLES && this.#preRoll.length) {
          const removed = this.#preRoll.shift()!
          this.#preRollSamples -= removed.length
          removed.fill(0)
        }
        return 'listening'
      }
      this.#active = true
      this.#segment = [...this.#preRoll, frame.slice()]
      this.#preRoll = []
      this.#preRollSamples = 0
      this.#segmentSamples = this.#segment.reduce((sum, part) => sum + part.length, 0)
      this.#silenceSamples = 0
      return 'listening'
    }
    this.#segment.push(frame.slice())
    this.#segmentSamples += frame.length
    if (voice) this.#silenceSamples = 0
    else this.#silenceSamples += frame.length
    // Trailing silence is not speech. A long turn may produce several verified
    // parts, but only its final match authorizes delivery of the joined text.
    if (voice && this.#segmentSamples > SPEAKER_CALL_MAX_SAMPLES) {
      const head = this.#segment.splice(0, speakerSplitFrame(this.#segment))
      const samples = concatSamples(head)
      for (const frame of head) frame.fill(0)
      this.#segmentSamples -= samples.length
      const decision = await this.#verifyUtterance(samples, generation)
      if (typeof decision !== 'string') return { status: 'part', pcm: decision.pcm }
      this.#resetSegment()
      this.#discarding = true
      return decision
    }
    if (this.#silenceSamples < this.#endSilenceSamples) return 'listening'
    const endingSilence = this.#silenceSamples
    const full = concatSamples(this.#segment)
    const activeLength = Math.max(0, full.length - endingSilence)
    const utterance = full.slice(0, activeLength)
    full.fill(0)
    this.#resetSegment()
    return this.#verifyUtterance(utterance, generation)
  }

  async #verifyUtterance(pcm: Float32Array, generation: number): Promise<FrameResult> {
    const slices = [pcm]
    this.#sensitive.add(pcm)
    try {
      const template = this.#template
      if (!template) throw new Error('session state')
      for (const range of speakerVerificationSliceRanges(pcm.length)) {
        const slice = pcm.slice(range.start, range.end)
        slices.push(slice)
        this.#sensitive.add(slice)
      }
      let uncertain = false
      for (const slice of slices) {
        const analysis = await this.#inference.analyze(slice)
        if (analysis) this.#sensitive.add(analysis.embedding)
        try {
          this.#assertGeneration(generation)
          if (!analysis) { uncertain = true; continue }
          const result = verifier.verify(template, {
            modelId: SPEAKER_MODEL_ID,
            embedding: analysis.embedding,
            speechMs: analysis.voicedMs,
            clippingRatio: analysis.clippedRatio,
          })
          if (result.status === 'reject') return 'reject'
          if (result.status !== 'match') uncertain = true
        } finally {
          if (analysis) {
            this.#sensitive.delete(analysis.embedding)
            analysis.embedding.fill(0)
          }
        }
      }
      this.#assertGeneration(generation)
      if (uncertain) return 'uncertain'
      return { status: 'match', pcm: Buffer.from(float32ToPcm16le(pcm)).toString('base64') }
    } finally {
      for (const slice of slices) {
        this.#sensitive.delete(slice)
        slice.fill(0)
      }
    }
  }

  #resetSegment(): void { this.#clearSegment(); this.#active = false; this.#silenceSamples = 0 }
  #clearSegment(): void {
    for (const part of this.#segment) part.fill(0)
    this.#segment = []
    this.#segmentSamples = 0
  }
  #assertMode(mode: Mode): void {
    if (this.#closed || this.#mode !== mode) throw new Error('session state')
  }

  #assertGeneration(generation: number): void {
    if (this.#closed || generation !== this.#generation) throw new Error('session state')
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise
    this.#closed = true
    this.#generation += 1
    for (const samples of this.#sensitive) samples.fill(0)
    this.#sensitive.clear()
    this.#templateVector?.fill(0)
    this.#templateVector = null
    this.#template = null
    this.#frameTail.fill(0)
    this.#frameTail = new Float32Array(0)
    for (const entry of this.#enrollments) entry?.embedding.fill(0)
    this.#enrollments.fill(undefined)
    for (const part of this.#preRoll) part.fill(0)
    this.#preRoll = []
    this.#clearSegment()
    this.#closePromise = Promise.resolve().then(() => this.#inference.release())
    return this.#closePromise
  }
}
