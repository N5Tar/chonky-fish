/**
 * 桌面语音识别采集适配：
 * 把原生持续识别桥（speech-start / partial / utterance / speech-end / error / stopped）
 * 适配为 core/modules/voice/service.ts 期望的 { capture, recognition } 端口，
 * 完整复用核心状态机、近端打断、静默判定、输入队列、挂断与重置释放。
 */
import { VOICE_LIMITS } from '../../../core/modules/voice/limits.ts'
import type { NativeVoiceBridge, NativeVoiceEvent } from './native-bridge.ts'

const SAMPLE_RATE = 16000
const SEGMENT_STEP_SAMPLES = 1600
const START_OFFSET_SAMPLES = 16000

export interface AudioClipRef {
  readonly scopeId?: string
  readonly clipId: string
  readonly format?: string
  readonly sampleCount?: number
  readonly byteLength?: number
}

export interface SpeechAudioStore {
  putClip(pcm16: Int16Array, options: { sampleRate: number; channels: number; sampleCount: number }): AudioClipRef
}

export interface SpeechCaptureEvent {
  readonly type: 'speech-start' | 'speech-end' | 'samples' | 'error'
  readonly sampleIndex?: number
  readonly level?: number
  readonly error?: Error
}

export interface SpeechOperation {
  readonly signal?: AbortSignal
}

export interface SpeechAdapterOptions {
  readonly bridge?: NativeVoiceBridge | null
  readonly audio?: SpeechAudioStore | null
  readonly endSilenceMs?: number
}

export interface NativeSpeechAdapter {
  readonly capture: {
    inspect(): Promise<{
      available: boolean
      reason: string | null
      message: string | null
      language: string | null
      sampleRate: number
      channels: number
      format: 'pcm_s16le'
      vad: string
    }>
    start(options?: {
      readonly callRef?: { readonly callId?: string } | null
      readonly onEvent?: (event: SpeechCaptureEvent) => void
      readonly operation?: SpeechOperation
    }): Promise<{
      sampleRate: number
      duplex: {
        nearEndDetection: true
        echoCancellationEnabled: false
        implementation: string
        deviceVerified: false
      }
    }>
    cut(options?: { readonly startSample?: number; readonly endSample?: number }): AudioClipRef
    setTurnActive(): void
    gate(value: unknown): void
    stop(expectedCallId?: string): Promise<void>
    release(expectedCallId?: string): Promise<void>
  }
  readonly recognition: {
    inspect(): Promise<{
      available: boolean
      reason: string | null
      message: string | null
      selection: { providerId: string; language: string } | null
    }>
    transcribe(clipRef?: { readonly clipId?: string } | null, options?: { readonly operation?: SpeechOperation }): Promise<{ text: string }>
  }
}

const voiceError = (message: string, code: string, outcome?: unknown): Error =>
  Object.assign(new Error(message), { code, ...(outcome === undefined ? {} : { outcome }) })

export function createNativeSpeechAdapter({
  bridge,
  audio,
  endSilenceMs = 1200,
}: SpeechAdapterOptions = {}): NativeSpeechAdapter {
  if (!bridge) throw new TypeError('native voice bridge is required')
  if (!audio || typeof audio.putClip !== 'function') throw new TypeError('audio store is required')

  const silenceSamples = Math.ceil(SAMPLE_RATE * endSilenceMs / 1000)
  let activeCallId: string | null = null
  let sessionToken = 0
  let running = false
  let gated = false
  let speaking = false
  let stopping = false
  let sampleCursor = START_OFFSET_SAMPLES
  let activeEndSample = START_OFFSET_SAMPLES
  let callback: (event: SpeechCaptureEvent) => void = () => {}
  let unsubscribe: (() => void) | null = null
  const pendingTexts: string[] = []
  const clipTexts = new Map<string, string>()
  let lastLanguage: string | null = null

  function emitSpeechStart(): void {
    if (speaking || !running || gated) return
    speaking = true
    callback({ type: 'speech-start', sampleIndex: sampleCursor })
  }

  function sealCurrentSegment(text: unknown): void {
    if (!running || gated) return
    if (!speaking) emitSpeechStart()
    const clean = typeof text === 'string' ? text.trim() : ''
    activeEndSample = sampleCursor + SEGMENT_STEP_SAMPLES
    sampleCursor = activeEndSample
    pendingTexts.push(clean)
    speaking = false
    callback({ type: 'speech-end', sampleIndex: activeEndSample })
    const silenceEnd = activeEndSample + silenceSamples
    sampleCursor = silenceEnd + SEGMENT_STEP_SAMPLES
    callback({ type: 'samples', sampleIndex: silenceEnd })
  }

  function handleNativeEvent(event: NativeVoiceEvent): void {
    if (!running || !event || (event.callId && activeCallId && event.callId !== activeCallId)) return
    if (event.event === 'error') {
      const err = voiceError(
        event.message || event.code || '语音识别失败',
        event.code || 'VOICE_RECOGNITION_UNAVAILABLE',
        event.outcome || 'not_applied',
      )
      running = false
      speaking = false
      pendingTexts.length = 0
      try { callback({ type: 'error', error: err }) } catch {}
      return
    }
    if (event.event === 'stopped') {
      if (stopping) return
      running = false
      speaking = false
      pendingTexts.length = 0
      const err = voiceError(
        event.message || '语音识别已停止，请重新开启通话。',
        'VOICE_MIC_DISCONNECTED',
        'not_applied',
      )
      try { callback({ type: 'error', error: err }) } catch {}
      return
    }
    if (gated) return
    if (event.event === 'speech-start') {
      emitSpeechStart()
    } else if (event.event === 'partial') {
      if (typeof event.text === 'string' && event.text.trim()) emitSpeechStart()
    } else if (event.event === 'utterance') {
      sealCurrentSegment(event.text)
    } else if (event.event === 'speech-end') {
      if (speaking) sealCurrentSegment('')
    } else if (event.event === 'level' && typeof event.level === 'number') {
      callback({ type: 'samples', sampleIndex: sampleCursor, level: event.level })
    }
  }

  async function stop(expectedCallId?: string): Promise<void> {
    if (expectedCallId && activeCallId && activeCallId !== expectedCallId) {
      try { await bridge!.stop({ callId: expectedCallId }) } catch {}
      return
    }
    if (!activeCallId && !unsubscribe && !running) {
      if (expectedCallId) {
        try { await bridge!.stop({ callId: expectedCallId }) } catch {}
      }
      return
    }
    const callId = activeCallId || expectedCallId
    sessionToken += 1
    stopping = true
    activeCallId = null
    running = false
    speaking = false
    gated = false
    pendingTexts.length = 0
    clipTexts.clear()
    try { unsubscribe?.() } catch {}
    unsubscribe = null
    try {
      if (callId) await bridge!.stop({ callId })
    } finally {
      if (!activeCallId) stopping = false
    }
  }

  const capture: NativeSpeechAdapter['capture'] = {
    async inspect() {
      const status = await bridge.inspect()
      return {
        available: status?.available === true,
        reason: status?.reason || null,
        message: status?.message || null,
        language: status?.language || null,
        sampleRate: SAMPLE_RATE,
        channels: 1,
        format: 'pcm_s16le',
        vad: `native-${bridge.kind}`,
      }
    },
    async start({ callRef, onEvent, operation } = {}) {
      await stop()
      if (operation?.signal?.aborted) {
        throw voiceError('语音启动已取消', 'VOICE_START_CANCELLED', 'not_applied')
      }
      const callId = callRef?.callId || `call-${Date.now()}`
      const myToken = ++sessionToken
      callback = typeof onEvent === 'function' ? onEvent : () => {}
      activeCallId = callId
      sampleCursor = START_OFFSET_SAMPLES
      activeEndSample = START_OFFSET_SAMPLES
      speaking = false
      gated = false
      stopping = false
      pendingTexts.length = 0
      clipTexts.clear()
      unsubscribe = bridge.subscribe(handleNativeEvent)
      let started
      try {
        started = await bridge.start({ callId, endSilenceMs })
      } catch (error: unknown) {
        await stop(callId)
        throw error
      }
      if (operation?.signal?.aborted || sessionToken !== myToken || activeCallId !== callId) {
        await stop(callId)
        throw voiceError('语音启动已取消', 'VOICE_START_CANCELLED', 'not_applied')
      }
      lastLanguage = started?.language || lastLanguage || null
      running = true
      return {
        sampleRate: SAMPLE_RATE,
        duplex: {
          nearEndDetection: true,
          echoCancellationEnabled: false,
          implementation: `native-${bridge.kind}`,
          deviceVerified: false,
        },
      }
    },
    cut({ startSample, endSample } = {}) {
      if (!running && pendingTexts.length === 0) {
        throw voiceError('Capture is stopped', 'VOICE_CAPTURE_STOPPED')
      }
      if (
        typeof startSample !== 'number' || typeof endSample !== 'number'
        || !Number.isSafeInteger(startSample) || !Number.isSafeInteger(endSample)
        || endSample <= startSample || endSample - startSample > VOICE_LIMITS.clipSeconds * SAMPLE_RATE
      ) {
        throw voiceError('Capture clip range is invalid', 'VOICE_CAPTURE_RANGE')
      }
      const text = pendingTexts.length ? (pendingTexts.shift() ?? '') : ''
      // 占位 1 个样本以满足 audioStore 的 clip 引用与释放预算；原始音频由原生识别器持有并随 stop 释放。
      const clip = audio.putClip(new Int16Array(1), { sampleRate: SAMPLE_RATE, channels: 1, sampleCount: 1 })
      clipTexts.set(clip.clipId, text)
      return clip
    },
    setTurnActive() {},
    gate(value) {
      const next = Boolean(value)
      if (next === gated) return
      gated = next
      if (gated) {
        speaking = false
        pendingTexts.length = 0
      }
    },
    stop,
    release: stop,
  }

  const recognition: NativeSpeechAdapter['recognition'] = {
    async inspect() {
      const status = await bridge.inspect()
      const language = status?.language || lastLanguage || 'zh-CN'
      return {
        available: status?.available === true,
        reason: status?.reason || null,
        message: status?.message || null,
        selection: status?.available === true
          ? { providerId: `native-${status.backend || bridge.kind}`, language }
          : null,
      }
    },
    async transcribe(clipRef, { operation } = {}) {
      if (operation?.signal?.aborted) {
        throw voiceError('识别已取消', 'VOICE_CANCELLED', 'not_applied')
      }
      const clipId = clipRef?.clipId
      if (!clipId || !clipTexts.has(clipId)) {
        return { text: '' }
      }
      const text = clipTexts.get(clipId) ?? ''
      clipTexts.delete(clipId)
      return { text }
    },
  }

  return { capture, recognition }
}
