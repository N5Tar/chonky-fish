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
const MAX_NATIVE_CALL_ID_LENGTH = 128

/** 当前原生识别桥（macOS SFSpeechRecognizer / Windows System.Speech）不提供回声消除。 */
export const NATIVE_ECHO_CANCELLATION_ENABLED = false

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
      readonly requireSpeaker?: boolean
      readonly onEvent?: (event: SpeechCaptureEvent) => void
      readonly operation?: SpeechOperation
    }): Promise<{
      sampleRate: number
      duplex: {
        nearEndDetection: true
        echoCancellationEnabled: typeof NATIVE_ECHO_CANCELLATION_ENABLED
        implementation: string
        deviceVerified: false
        speakerProtected: boolean
      }
    }>
    cut(options?: { readonly startSample?: number; readonly endSample?: number }): AudioClipRef
    setTurnActive(): void
    pause(): Promise<void>
    gate(value: unknown): Promise<void>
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

function normalizeCaptureError(error: unknown, fallbackCode = 'VOICE_CAPTURE_START_FAILED'): Error {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code) {
    return error
  }
  const rec = error && typeof error === 'object' ? error : null
  const code = rec && 'code' in rec && typeof rec.code === 'string' && rec.code ? rec.code : fallbackCode
  const message = error instanceof Error
    ? error.message
    : (rec && 'message' in rec && typeof rec.message === 'string' && rec.message ? rec.message : code)
  const outcome = rec && 'outcome' in rec && typeof rec.outcome === 'string' && rec.outcome ? rec.outcome : 'not_applied'
  return voiceError(message, code, outcome)
}

function makeNativeCallId(logicalCallId: string, segmentSeq: number): string {
  const suffix = `:seg-${segmentSeq}`
  const maxPrefix = MAX_NATIVE_CALL_ID_LENGTH - suffix.length
  const prefix = logicalCallId.length <= maxPrefix ? logicalCallId : logicalCallId.slice(0, maxPrefix)
  return `${prefix}${suffix}`
}

interface NativeSegment {
  readonly callId: string
  readonly nativeCallId: string
  readonly sessionToken: number
  readonly segmentToken: number
  active: boolean
  stopSent: boolean
  lateStopSent: boolean
  stopPromise: Promise<void> | null
  lastUtteranceSeq: number
  speakerProtected: boolean
}

interface PausedNativeSegment {
  readonly callId: string
  readonly nativeCallId: string
  stopPromise: Promise<void> | null
}

export function createNativeSpeechAdapter({
  bridge,
  audio,
  endSilenceMs = 1200,
}: SpeechAdapterOptions = {}): NativeSpeechAdapter {
  if (!bridge) throw new TypeError('native voice bridge is required')
  if (!audio || typeof audio.putClip !== 'function') throw new TypeError('audio store is required')

  const silenceSamples = Math.ceil(SAMPLE_RATE * endSilenceMs / 1000)
  let activeCallId: string | null = null
  let currentSegment: NativeSegment | null = null
  let pendingStopPromise: Promise<void> | null = null
  let nativeSegmentSeq = 0
  let sessionToken = 0
  let segmentToken = 0
  let running = false
  let gated = false
  let speaking = false
  let sampleCursor = START_OFFSET_SAMPLES
  let activeEndSample = START_OFFSET_SAMPLES
  let callback: (event: SpeechCaptureEvent) => void = () => {}
  let unsubscribe: (() => void) | null = null
  const pendingTexts: string[] = []
  const clipTexts = new Map<string, string>()
  let lastLanguage: string | null = null
  // 保护状态跨 segment stop 保留，但只绑定一个逻辑通话 ID。
  let protectedCallId: string | null = null
  let pausedSegment: PausedNativeSegment | null = null
  let failedProtectedCallId: string | null = null
  let mutePaused = false

  function nextSegment(callId: string, mySessionToken: number, mySegmentToken: number): NativeSegment {
    nativeSegmentSeq += 1
    return {
      callId,
      nativeCallId: makeNativeCallId(callId, nativeSegmentSeq),
      sessionToken: mySessionToken,
      segmentToken: mySegmentToken,
      active: false,
      stopSent: false,
      lateStopSent: false,
      stopPromise: null,
      lastUtteranceSeq: 0,
      speakerProtected: false,
    }
  }

  function trackStop(promise: Promise<void>, propagateFailure = false): Promise<void> {
    const base = pendingStopPromise
    const completion: Promise<unknown> = base ? Promise.all([base, promise]) : promise
    const tracked: Promise<void> = completion
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (pendingStopPromise === tracked) pendingStopPromise = null
      })
    pendingStopPromise = tracked
    return propagateFailure ? completion.then(() => undefined) : tracked
  }

  function stopSegment(seg: NativeSegment, pauseSpeaker = false): Promise<void> {
    seg.active = false
    if (seg.stopPromise) return seg.stopPromise
    if (seg.stopSent) return Promise.resolve()
    seg.stopSent = true
    const task = (async () => {
      try {
        await bridge!.stop({ callId: seg.nativeCallId, ...(pauseSpeaker ? { pauseSpeaker: true } : {}) })
      } catch (error) {
        if (pauseSpeaker) throw error
      }
    })()
    seg.stopPromise = task
    return task
  }

  function stopStartedSegment(seg: NativeSegment): Promise<void> {
    if (!seg.stopSent) return stopSegment(seg)
    if (seg.lateStopSent) return seg.stopPromise || Promise.resolve()
    seg.lateStopSent = true
    const task = (async () => {
      try { await bridge!.stop({ callId: seg.nativeCallId }) } catch {}
    })()
    seg.stopPromise = task
    return task
  }

  function clearRuntimeState(): void {
    activeCallId = null
    currentSegment = null
    running = false
    speaking = false
    gated = false
    mutePaused = false
    pendingTexts.length = 0
    clipTexts.clear()
    const off = unsubscribe
    unsubscribe = null
    try { off?.() } catch {}
  }

  async function stopPausedSegment(seg: PausedNativeSegment | null): Promise<void> {
    if (!seg) return
    if (pausedSegment === seg) pausedSegment = null
    if (!seg.stopPromise) {
      seg.stopPromise = (async () => {
        try { await bridge!.stop({ callId: seg.nativeCallId }) } catch {}
      })()
    }
    await seg.stopPromise
  }

  function failCapture(err: Error, seg: NativeSegment): void {
    sessionToken += 1
    segmentToken += 1
    const notify = callback
    clearRuntimeState()
    trackStop(stopSegment(seg))
    try { notify({ type: 'error', error: err }) } catch {}
  }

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
    const seg = currentSegment
    if (!running || gated || !seg || !seg.active || !event) return
    // 严格校验当前原生识别段 ID：拒绝旧段、裸逻辑 callId 或缺 callId 的迟到事件。
    if (typeof event.callId !== 'string' || event.callId !== seg.nativeCallId) return
    if (event.event === 'error') {
      const err = voiceError(
        event.message || event.code || '语音识别失败',
        event.code || 'VOICE_RECOGNITION_UNAVAILABLE',
        event.outcome || 'not_applied',
      )
      failCapture(err, seg)
      return
    }
    if (event.event === 'stopped') {
      const err = voiceError(
        event.message || '语音识别已停止，请重新开启通话。',
        'VOICE_MIC_DISCONNECTED',
        'not_applied',
      )
      failCapture(err, seg)
      return
    }
    const speakerProtected = seg.speakerProtected || protectedCallId === seg.callId
    if (speakerProtected && (event.event !== 'utterance' || event.speakerVerified !== true ||
      !('utteranceSeq' in event) || typeof event.text !== 'string' || !event.text.trim())) return
    if (event.event === 'utterance' && 'utteranceSeq' in event) {
      const sequence: unknown = event.utteranceSeq
      if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence <= seg.lastUtteranceSeq) return
      seg.lastUtteranceSeq = sequence
    }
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

  async function stopActive({ advanceSession = true, preservePausedCallId }: { readonly advanceSession?: boolean; readonly preservePausedCallId?: string } = {}): Promise<void> {
    if (advanceSession) sessionToken += 1
    segmentToken += 1
    const seg = currentSegment
    clearRuntimeState()
    if (seg) {
      await trackStop(stopSegment(seg))
    } else if (pendingStopPromise) {
      await pendingStopPromise
    }
    if (pausedSegment && pausedSegment.callId !== preservePausedCallId) {
      await stopPausedSegment(pausedSegment)
    }
  }

  async function stop(expectedCallId?: string): Promise<void> {
    if (expectedCallId && expectedCallId !== activeCallId && expectedCallId !== currentSegment?.nativeCallId) {
      if (expectedCallId === pausedSegment?.nativeCallId || expectedCallId === pausedSegment?.callId) {
        sessionToken += 1
        segmentToken += 1
        await stopPausedSegment(pausedSegment)
        return
      }
      try { await bridge!.stop({ callId: expectedCallId }) } catch {}
      return
    }
    if (!activeCallId && !currentSegment && !unsubscribe && !running) {
      const paused = pausedSegment
      const matchesPaused = Boolean(paused && (!expectedCallId || expectedCallId === paused.callId || expectedCallId === paused.nativeCallId))
      sessionToken += 1
      segmentToken += 1
      if (pendingStopPromise) await pendingStopPromise
      if (matchesPaused) {
        await stopPausedSegment(paused)
      } else if (expectedCallId) {
        try { await bridge!.stop({ callId: expectedCallId }) } catch {}
      }
      return
    }
    await stopActive({ advanceSession: true })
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
    async start({ callRef, requireSpeaker: explicitlyRequireSpeaker, onEvent, operation } = {}) {
      const callId = callRef?.callId || `call-${Date.now()}`
      const myToken = ++sessionToken
      const resume = pausedSegment?.callId === callId ? pausedSegment : null
      await stopActive({ advanceSession: false, preservePausedCallId: resume ? callId : undefined })
      if (resume && pausedSegment === resume) pausedSegment = null
      if (failedProtectedCallId && failedProtectedCallId !== callId) failedProtectedCallId = null
      if (operation?.signal?.aborted || sessionToken !== myToken) {
        await stopPausedSegment(resume)
        throw voiceError('语音启动已取消', 'VOICE_START_CANCELLED', 'not_applied')
      }
      if (failedProtectedCallId === callId) {
        await stopPausedSegment(resume)
        throw voiceError('受保护语音暂停未能确认，通话需要重新建立。', 'VOICE_SPEAKER_RESUME_FAILED', 'not_applied')
      }
      const requireSpeaker = explicitlyRequireSpeaker === true || Boolean(resume) || protectedCallId === callId
      if (protectedCallId && protectedCallId !== callId) protectedCallId = null
      if (requireSpeaker) protectedCallId = callId
      const mySegmentToken = ++segmentToken
      const seg = nextSegment(callId, myToken, mySegmentToken)
      callback = typeof onEvent === 'function' ? onEvent : () => {}
      activeCallId = callId
      currentSegment = seg
      sampleCursor = START_OFFSET_SAMPLES
      activeEndSample = START_OFFSET_SAMPLES
      speaking = false
      gated = false
      pendingTexts.length = 0
      clipTexts.clear()
      unsubscribe = bridge.subscribe(handleNativeEvent)
      let started
      try {
        started = await bridge.start({ callId: seg.nativeCallId, endSilenceMs, ...(requireSpeaker ? { requireSpeaker: true } : {}), ...(resume ? { resumeFrom: resume.nativeCallId } : {}) })
      } catch (error: unknown) {
        if (sessionToken === myToken && currentSegment === seg) {
          await stopActive({ advanceSession: true })
        } else {
          await trackStop(stopStartedSegment(seg))
        }
        await stopPausedSegment(resume)
        throw error
      }
      if (operation?.signal?.aborted || sessionToken !== myToken) {
        if (sessionToken === myToken && currentSegment === seg) {
          await stopActive({ advanceSession: true })
        } else {
          await trackStop(stopStartedSegment(seg))
        }
        await stopPausedSegment(resume)
        throw voiceError('语音启动已取消', 'VOICE_START_CANCELLED', 'not_applied')
      }
      lastLanguage = started?.language || lastLanguage || null
      if (requireSpeaker && started?.speakerProtected !== true) {
        await stopActive({ advanceSession: true })
        await stopPausedSegment(resume)
        throw voiceError('主人声纹验证不可用，已停止受保护通话。', 'VOICE_SPEAKER_PROTECTION_REQUIRED', 'not_applied')
      }
      seg.speakerProtected = started?.speakerProtected === true
      if (seg.speakerProtected) protectedCallId = callId
      if (segmentToken !== mySegmentToken || currentSegment !== seg || gated) {
        await trackStop(stopStartedSegment(seg))
        await stopPausedSegment(resume)
        throw voiceError('语音启动已取消', 'VOICE_START_CANCELLED', 'not_applied')
      } else {
        seg.active = true
      }
      running = true
      return {
        sampleRate: SAMPLE_RATE,
        duplex: {
          nearEndDetection: true,
          echoCancellationEnabled: NATIVE_ECHO_CANCELLATION_ENABLED,
          implementation: `native-${bridge.kind}`,
          deviceVerified: false,
          speakerProtected: seg.speakerProtected,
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
    async pause() {
      if (mutePaused) return
      const mySessionToken = sessionToken
      mutePaused = true
      await capture.gate(true)
      if (sessionToken !== mySessionToken || !mutePaused) return
      pendingTexts.length = 0
      clipTexts.clear()
      callback = () => {}
      const off = unsubscribe
      unsubscribe = null
      try { off?.() } catch {}
    },
    async gate(value) {
      const next = Boolean(value)
      if (next) {
        if (gated) {
          if (pendingStopPromise) await pendingStopPromise
          return
        }
        gated = true
        speaking = false
        pendingTexts.length = 0
        segmentToken += 1
        const prev = currentSegment
        currentSegment = null
        if (prev) {
          const pauseSessionToken = sessionToken
          const mayResume = prev.active && prev.speakerProtected
          const paused = mayResume
            ? { callId: prev.callId, nativeCallId: prev.nativeCallId, stopPromise: null }
            : null
          if (paused) pausedSegment = paused
          try {
            const stopPromise = stopSegment(prev, mayResume)
            const pauseStop = mayResume
              ? stopPromise.catch(error => { failedProtectedCallId = prev.callId; throw error })
              : stopPromise
            await trackStop(pauseStop, mayResume)
          } catch {
            if (paused) {
              await stopPausedSegment(paused)
              if (sessionToken === pauseSessionToken && activeCallId === prev.callId) {
                failCapture(voiceError('受保护语音暂停未能确认，通话需要重新建立。', 'VOICE_SPEAKER_RESUME_FAILED', 'not_applied'), prev)
              }
            }
          }
        }
        return
      }
      if (mutePaused) return
      if (!gated) return
      gated = false
      const mySegmentToken = ++segmentToken
      if (!running || !activeCallId || !unsubscribe) return
      const mySessionToken = sessionToken
      const myCallId = activeCallId
      const resume = pausedSegment?.callId === myCallId ? pausedSegment : null
      if (resume && pausedSegment === resume) pausedSegment = null
      if (!resume && pausedSegment) await stopPausedSegment(pausedSegment)
      if (pendingStopPromise) await pendingStopPromise
      if (!running || gated || sessionToken !== mySessionToken || segmentToken !== mySegmentToken || activeCallId !== myCallId || !unsubscribe) {
        await stopPausedSegment(resume)
        return
      }
      const seg = nextSegment(myCallId, mySessionToken, mySegmentToken)
      currentSegment = seg
      let started
      const requireSpeaker = Boolean(resume) || protectedCallId === myCallId
      try {
        started = await bridge.start({ callId: seg.nativeCallId, endSilenceMs, ...(requireSpeaker ? { requireSpeaker: true } : {}), ...(resume ? { resumeFrom: resume.nativeCallId } : {}) })
      } catch (error: unknown) {
        await trackStop(stopSegment(seg))
        await stopPausedSegment(resume)
        if (sessionToken !== mySessionToken || segmentToken !== mySegmentToken || currentSegment !== seg || !running || gated || activeCallId !== myCallId) {
          return
        }
        // core 在 400ms 尾音后不捕获 gate(false) 抛错；改走 error 事件触发 endForFailure，避免卡死在 gated。
        failCapture(normalizeCaptureError(error), seg)
        return
      }
      if (sessionToken !== mySessionToken || segmentToken !== mySegmentToken || currentSegment !== seg || !running || gated || activeCallId !== myCallId) {
        if (currentSegment === seg) currentSegment = null
        // 旧桥的恢复请求只停止一次。受保护采集的迟到成功回执必须再次停采。
        await trackStop(requireSpeaker || started?.speakerProtected === true ? stopStartedSegment(seg) : stopSegment(seg))
        await stopPausedSegment(resume)
        return
      }
      if (requireSpeaker && started?.speakerProtected !== true) {
        await trackStop(stopSegment(seg))
        await stopPausedSegment(resume)
        failCapture(voiceError('主人声纹验证不可用，已停止受保护通话。', 'VOICE_SPEAKER_PROTECTION_REQUIRED', 'not_applied'), seg)
        return
      }
      lastLanguage = started?.language || lastLanguage || null
      seg.speakerProtected = started?.speakerProtected === true
      if (seg.speakerProtected) protectedCallId = myCallId
      speaking = false
      seg.active = true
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
