import { VOICE_LIMITS } from './limits.ts'

export interface TurnStateOptions {
  readonly sampleRate?: number
  readonly endSilenceMs?: number
  readonly maxClipSeconds?: number
  readonly maxTurnSeconds?: number
}

export type TurnAction =
  | { readonly type: 'cut'; readonly startSample: number; readonly endSample: number; readonly reason: 'max-clip' }
  | { readonly type: 'seal'; readonly startSample: number; readonly endSample: number; readonly reason: 'max-turn' | 'silence' }
  | { readonly type: 'new-turn'; readonly startSample: number }

export interface TurnStateSnapshot {
  readonly speaking: boolean
  readonly startSample: number | null
  readonly lastSpeechSample: number | null
  readonly cutAt: number | null
}

export interface TurnState {
  start(sampleIndex: number, segmentStartSample?: number): void
  end(sampleIndex: number): void
  advance(sampleIndex: number): TurnAction[]
  reset(): void
  snapshot(): TurnStateSnapshot
}

function isSupportedSilence(value: number): boolean {
  const choices = VOICE_LIMITS.silenceChoicesMs
  for (let i = 0; i < choices.length; i++) if (value === choices[i]) return true
  return false
}

export function createTurnState({
  sampleRate = 16000,
  endSilenceMs = 1200,
  maxClipSeconds = VOICE_LIMITS.clipSeconds,
  maxTurnSeconds = VOICE_LIMITS.utteranceSeconds,
}: TurnStateOptions = {}): TurnState {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new TypeError('sampleRate must be positive')
  if (!isSupportedSilence(endSilenceMs)) throw new RangeError('Unsupported end silence threshold')
  if (!Number.isFinite(maxClipSeconds) || maxClipSeconds <= 0 || !Number.isFinite(maxTurnSeconds) || maxTurnSeconds <= 0) {
    throw new RangeError('Turn and clip limits must be positive')
  }
  let speaking = false
  let startSample: number | null = null
  let utteranceStart: number | null = null
  let lastSpeechSample: number | null = null
  let cutAt: number | null = null
  let lastAdvanceSample = -1
  const silenceSamples = Math.ceil(sampleRate * endSilenceMs / 1000)
  const clipSamples = Math.ceil(sampleRate * maxClipSeconds)
  const turnSamples = Math.ceil(sampleRate * maxTurnSeconds)

  function clearTurn(): void {
    startSample = null
    utteranceStart = null
    cutAt = null
    lastSpeechSample = null
  }

  return {
    start(sampleIndex: number, segmentStartSample = sampleIndex) {
      if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 0) throw new TypeError('sampleIndex must be a non-negative integer')
      if (!speaking) {
        speaking = true
        if (startSample === null) {
          startSample = segmentStartSample
          utteranceStart = sampleIndex
          cutAt = segmentStartSample
        }
      }
      lastSpeechSample = sampleIndex
    },
    end(sampleIndex: number) {
      if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 0) throw new TypeError('sampleIndex must be a non-negative integer')
      if (speaking) {
        speaking = false
        lastSpeechSample = sampleIndex
      }
    },
    advance(sampleIndex: number): TurnAction[] {
      if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 0) return []
      if (startSample === null || utteranceStart === null) return []
      if (sampleIndex < lastAdvanceSample) return []
      lastAdvanceSample = sampleIndex
      const actions: TurnAction[] = []
      const currentStart = cutAt ?? startSample
      const elapsed = sampleIndex - utteranceStart
      if (elapsed >= turnSamples) {
        let boundaryStart = currentStart
        const hardEnd = utteranceStart + turnSamples
        while (boundaryStart + clipSamples < hardEnd) {
          actions.push({ type: 'cut', startSample: boundaryStart, endSample: boundaryStart + clipSamples, reason: 'max-clip' })
          boundaryStart += clipSamples
        }
        actions.push({ type: 'seal', startSample: boundaryStart, endSample: hardEnd, reason: 'max-turn' })
        actions.push({ type: 'new-turn', startSample: hardEnd })
        clearTurn()
        speaking = false
        return actions
      }
      if (elapsed >= clipSamples) {
        let nextCut = currentStart
        while (nextCut + clipSamples <= sampleIndex) {
          actions.push({ type: 'cut', startSample: nextCut, endSample: nextCut + clipSamples, reason: 'max-clip' })
          nextCut += clipSamples
        }
        cutAt = nextCut
      }
      if (!speaking && lastSpeechSample !== null && sampleIndex - lastSpeechSample >= silenceSamples) {
        actions.push({ type: 'seal', startSample: currentStart, endSample: Math.max(currentStart, lastSpeechSample), reason: 'silence' })
        clearTurn()
      }
      return actions
    },
    reset() {
      speaking = false
      clearTurn()
      lastAdvanceSample = -1
    },
    snapshot() {
      return { speaking, startSample, lastSpeechSample, cutAt }
    },
  }
}
