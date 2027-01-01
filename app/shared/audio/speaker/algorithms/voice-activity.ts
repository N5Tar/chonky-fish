export const SPEAKER_SAMPLE_RATE = 16_000
export const SILERO_FRAME_SAMPLES = 512
export const SILERO_CONTEXT_SAMPLES = 64
export const SILERO_THRESHOLD = 0.5
export const MAX_UTTERANCE_SAMPLES = SPEAKER_SAMPLE_RATE * 30
export const MIN_VOICED_SAMPLES = SPEAKER_SAMPLE_RATE * 0.75

export interface ValidatedPcm {
  readonly samples: Float32Array
  readonly clippedRatio: number
}

export function validatePcm(samples: Float32Array): ValidatedPcm {
  if (!(samples instanceof Float32Array)) throw new TypeError('Speaker inference requires Float32Array PCM')
  if (samples.length === 0) throw new RangeError('Speaker inference requires a non-empty utterance')
  if (samples.length > MAX_UTTERANCE_SAMPLES) throw new RangeError('Speaker utterance exceeds 30 seconds')
  let clipped = 0
  for (const value of samples) {
    if (!Number.isFinite(value) || value < -1 || value > 1) {
      throw new RangeError('Speaker PCM must contain finite normalized samples in [-1, 1]')
    }
    if (Math.abs(value) >= 0.999) clipped++
  }
  return { samples, clippedRatio: clipped / samples.length }
}

export function frameCount(sampleCount: number): number {
  return Math.ceil(sampleCount / SILERO_FRAME_SAMPLES)
}

export function voicedSamplesForFrame(
  probability: number,
  actualFrameSamples: number,
): number {
  if (!Number.isFinite(probability) || probability < SILERO_THRESHOLD) return 0
  return actualFrameSamples
}

export function hasEnoughVoice(voicedSamples: number): boolean {
  return voicedSamples >= MIN_VOICED_SAMPLES
}
