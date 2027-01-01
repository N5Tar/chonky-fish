export const SPEAKER_SAMPLE_RATE = 16_000
export const SPEAKER_FRAME_SAMPLES = SPEAKER_SAMPLE_RATE / 100
export const SPEAKER_PREROLL_SAMPLES = SPEAKER_SAMPLE_RATE * 300 / 1000
export const SPEAKER_ENROLLMENT_MAX_SAMPLES = SPEAKER_SAMPLE_RATE * 8
export const SPEAKER_CALL_MAX_SAMPLES = SPEAKER_SAMPLE_RATE * 15
export const SPEAKER_MAX_CLIPPING_RATIO = 0.02
export const SPEAKER_MIN_ENROLLMENT_SPEECH_MS = 1_500
export const SPEAKER_RMS_FLOOR = 10 ** (-45 / 20)
export const SPEAKER_MODEL_ID = 'ecapa-700b63064ee98981'
export const SPEAKER_EMBEDDING_DIMENSIONS = 192

// Cut near a quiet phoneme, leaving at least three seconds for the next check.
// Returning a frame index lets the caller transfer ownership without overlap.
export function speakerSplitFrame(frames: readonly Float32Array[]): number {
  const perSecond = SPEAKER_SAMPLE_RATE / SPEAKER_FRAME_SAMPLES
  let split = 10 * perSecond
  let lowest = Infinity
  for (let i = split; i < 12 * perSecond; i++) {
    const energy = rms(frames[i]!)
    if (energy <= lowest) {
      split = i + 1
      lowest = energy
    }
  }
  return split
}

export function pcm16leToFloat32(bytes: Uint8Array): Float32Array | null {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength % 2 !== 0) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const result = new Float32Array(bytes.byteLength / 2)
  for (let i = 0; i < result.length; i += 1) result[i] = view.getInt16(i * 2, true) / 32768
  return result
}

export function float32ToPcm16le(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-32_768, Math.min(32_767, Math.round(samples[i]! * 32_768)))
    view.setInt16(i * 2, value, true)
  }
  return bytes
}

export function speakerVerificationSliceRanges(sampleCount: number): Array<{ readonly start: number; readonly end: number }> {
  const maxWindowSamples = SPEAKER_SAMPLE_RATE * 5
  if (!Number.isSafeInteger(sampleCount) || sampleCount <= maxWindowSamples * 1.5) return []
  const sliceCount = Math.ceil(sampleCount / maxWindowSamples)
  return Array.from({ length: sliceCount }, (_, index) => ({
    start: Math.floor(index * sampleCount / sliceCount),
    end: Math.floor((index + 1) * sampleCount / sliceCount),
  }))
}

export function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (const sample of samples) sum += sample * sample
  return Math.sqrt(sum / samples.length)
}

export function concatSamples(parts: readonly Float32Array[]): Float32Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0)
  const result = new Float32Array(length)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}
