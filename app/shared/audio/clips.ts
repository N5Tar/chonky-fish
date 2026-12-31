import { VOICE_LIMITS } from '../../../core/modules/voice/limits.ts'

export interface AudioClipRef {
  readonly scopeId: string
  readonly clipId: string
  readonly format: string
  readonly sampleCount: number
  readonly byteLength: number
}

export interface AudioReservation {
  release(): void
}

export interface PutClipOptions {
  readonly sampleRate?: number
  readonly channels?: number
  readonly sampleCount?: number
  readonly format?: string
}

export interface MemoryAudioStoreOptions {
  readonly scopeId?: string
  readonly maxBytes?: number
  readonly maxInputBytes?: number
  readonly maxRawSamples?: number
  readonly maxClips?: number
}

export interface MemoryAudioStats {
  readonly clips: number
  readonly bytes: number
  readonly inputBytes: number
  readonly rawSamples: number
  readonly maxBytes: number
  readonly maxInputBytes: number
  readonly maxRawSamples: number
}

export interface MemoryAudioStore {
  readonly scopeId: string
  putClip(pcm16: Int16Array, options?: PutClipOptions): AudioClipRef
  retain<T>(ref: T): T
  release(ref: unknown): void
  read(ref: unknown): Int16Array
  reserve(size: number): AudioReservation
  readonly stats: MemoryAudioStats
  clear(): void
}

interface StoredClip {
  readonly ref: AudioClipRef
  readonly data: Int16Array
  references: number
  readonly reservation: AudioReservation
  readonly inputBytes: number
  readonly rawSamples: number
}

export function createMemoryAudioStore({
  scopeId = `audio-${Math.random().toString(36).slice(2)}`,
  maxBytes = VOICE_LIMITS.worksetBytes,
  maxInputBytes = VOICE_LIMITS.encodedBytes,
  maxRawSamples = VOICE_LIMITS.rawAudioSeconds * 16000,
  maxClips = 2048,
}: MemoryAudioStoreOptions = {}): MemoryAudioStore {
  const clips = new Map<string, StoredClip>()
  let bytes = 0
  let inputBytes = 0
  let rawSamples = 0
  let sequence = 0

  function reserve(size: number): AudioReservation {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new TypeError('Audio reservation size is invalid')
    }
    if (bytes + size > maxBytes) {
      throw Object.assign(new Error('Audio workset budget exceeded'), {
        code: 'VOICE_AUDIO_BUDGET',
        retryable: true,
        outcome: 'not_applied',
      })
    }
    bytes += size
    let released = false
    return {
      release() {
        if (released) return
        released = true
        bytes -= size
      },
    }
  }

  function putClip(
    pcm16: Int16Array,
    { sampleRate = 16000, channels = 1, sampleCount = pcm16?.length, format = 'pcm_s16le' }: PutClipOptions = {},
  ): AudioClipRef {
    if (
      !(pcm16 instanceof Int16Array)
      || sampleRate !== 16000
      || channels !== 1
      || sampleCount !== pcm16.length
    ) {
      throw new TypeError('Expected exact 16 kHz mono PCM16 audio')
    }
    if (clips.size >= maxClips) {
      throw Object.assign(new Error('Audio clip count budget exceeded'), { code: 'VOICE_AUDIO_CLIPS_BUDGET' })
    }
    if (inputBytes + pcm16.byteLength > maxInputBytes) {
      throw Object.assign(new Error('Input audio copy budget exceeded'), {
        code: 'VOICE_INPUT_AUDIO_BUDGET',
        retryable: true,
        outcome: 'not_applied',
      })
    }
    if (rawSamples + sampleCount > maxRawSamples) {
      throw Object.assign(new Error('Raw audio time budget exceeded'), {
        code: 'VOICE_RAW_AUDIO_BUDGET',
        retryable: true,
        outcome: 'not_applied',
      })
    }
    const reservation = reserve(pcm16.byteLength)
    const clipId = `clip-${++sequence}`
    const ref: AudioClipRef = Object.freeze({
      scopeId,
      clipId,
      format,
      sampleCount,
      byteLength: pcm16.byteLength,
    })
    clips.set(clipId, {
      ref,
      data: new Int16Array(pcm16),
      references: 1,
      reservation,
      inputBytes: pcm16.byteLength,
      rawSamples: sampleCount,
    })
    inputBytes += pcm16.byteLength
    rawSamples += sampleCount
    return ref
  }

  const get = (ref: unknown): StoredClip => {
    if (
      !ref
      || (typeof ref !== 'object' && typeof ref !== 'function')
      || !('scopeId' in ref)
      || ref.scopeId !== scopeId
      || !('clipId' in ref)
      || typeof ref.clipId !== 'string'
    ) {
      throw Object.assign(new Error('Audio reference belongs to another scope'), {
        code: 'VOICE_AUDIO_REF_INVALID',
      })
    }
    const value = clips.get(ref.clipId)
    const refSampleCount = 'sampleCount' in ref ? ref.sampleCount : undefined
    const refByteLength = 'byteLength' in ref ? ref.byteLength : undefined
    if (!value || value.ref.sampleCount !== refSampleCount || value.ref.byteLength !== refByteLength) {
      throw Object.assign(new Error('Audio reference is unavailable'), {
        code: 'VOICE_AUDIO_REF_MISSING',
      })
    }
    return value
  }

  return {
    scopeId,
    putClip,
    retain<T>(ref: T): T {
      get(ref).references++
      return ref
    },
    release(ref: unknown): void {
      const value = get(ref)
      if (--value.references <= 0) {
        clips.delete(value.ref.clipId)
        value.reservation.release()
        inputBytes -= value.inputBytes
        rawSamples -= value.rawSamples
      }
    },
    read(ref: unknown): Int16Array {
      return new Int16Array(get(ref).data)
    },
    reserve,
    get stats(): MemoryAudioStats {
      return { clips: clips.size, bytes, inputBytes, rawSamples, maxBytes, maxInputBytes, maxRawSamples }
    },
    clear(): void {
      for (const value of clips.values()) value.reservation.release()
      clips.clear()
      bytes = 0
      inputBytes = 0
      rawSamples = 0
    },
  }
}
