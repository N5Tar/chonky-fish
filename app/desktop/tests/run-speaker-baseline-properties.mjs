/**
 * Synthetic native-speech lifecycle properties and adapter baseline.
 *
 *   node app/desktop/tests/run-speaker-baseline-properties.mjs
 *   node app/desktop/tests/run-speaker-baseline-properties.mjs --bench --samples=2000 --rounds=7
 *
 * No microphone, user audio, host process, network, or persistent data is used.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { hostname, platform, arch, cpus, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { createMemoryAudioStore } from '../../shared/audio/index.ts'
import { createNativeVoiceBridge } from '../voice/native-bridge.ts'

let createNativeSpeechAdapter

async function loadAdapter(args) {
  const sourcePath = args.find(arg => arg.startsWith('--adapter='))?.slice('--adapter='.length)
  if (!sourcePath) {
    ;({ createNativeSpeechAdapter } = await import('../voice/native-speech.ts'))
    return () => {}
  }
  const source = readFileSync(sourcePath, 'utf8')
    .replace("'../../../core/modules/voice/limits.ts'", `'${pathToFileURL(resolve('core/modules/voice/limits.ts')).href}'`)
    .replace("'./native-bridge.ts'", `'${pathToFileURL(resolve('app/desktop/voice/native-bridge.ts')).href}'`)
  const directory = mkdtempSync(`${tmpdir()}/chonkyfish-speech-adapter-`)
  const isolatedSource = `${directory}/native-speech.ts`
  writeFileSync(isolatedSource, source)
  ;({ createNativeSpeechAdapter } = await import(pathToFileURL(isolatedSource).href))
  return () => rmSync(directory, { recursive: true, force: true })
}

const SAMPLE_RATE = 16000
const SEGMENT_STEP = 1600
const START_OFFSET = 16000
const END_SILENCE_MS = 1200
const END_SILENCE_SAMPLES = Math.ceil(SAMPLE_RATE * END_SILENCE_MS / 1000)
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }

function rngFor(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeBridge({ speakerProtected, onStart, onStop } = {}) {
  const listeners = new Set()
  const calls = []
  return {
    calls,
    kind: 'synthetic-baseline',
    inspect: async () => ({ available: true, language: 'en-US', backend: 'synthetic-baseline' }),
    start: async options => {
      calls.push({ op: 'start', ...options })
      const result = onStart ? await onStart(options) : null
      return { ok: true, language: 'en-US', ...(speakerProtected === undefined ? {} : { speakerProtected }), ...result }
    },
    stop: async options => { calls.push({ op: 'stop', ...options }); if (onStop) await onStop(options); return { ok: true } },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(event) { for (const fn of [...listeners]) fn(event) },
    get listenerCount() { return listeners.size },
  }
}

function fail(seed, prefix, error) {
  const details = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  throw new Error(`seed=${seed}; minimal-prefix=${JSON.stringify(prefix)}; ${details}`, { cause: error })
}

function sealModel(model, text, output) {
  if (!model.speaking) {
    output.push({ type: 'speech-start', sampleIndex: model.cursor })
    model.speaking = true
  }
  const end = model.cursor + SEGMENT_STEP
  model.cursor = end + END_SILENCE_SAMPLES + SEGMENT_STEP
  model.pending.push(typeof text === 'string' ? text.trim() : '')
  model.speaking = false
  output.push({ type: 'speech-end', sampleIndex: end })
  output.push({ type: 'samples', sampleIndex: end + END_SILENCE_SAMPLES })
}

function applyModelEvent(model, event, output) {
  if (!model.running || model.gated || !model.current || event.callId !== model.current) return
  if (event.event === 'utterance' && 'utteranceSeq' in event) {
    if (!Number.isSafeInteger(event.utteranceSeq) || event.utteranceSeq <= model.lastUtteranceSeq) return
    model.lastUtteranceSeq = event.utteranceSeq
  }
  if (event.event === 'speech-start' || (event.event === 'partial' && typeof event.text === 'string' && event.text.trim())) {
    if (!model.speaking) {
      model.speaking = true
      output.push({ type: 'speech-start', sampleIndex: model.cursor })
    }
  } else if (event.event === 'utterance') {
    sealModel(model, event.text, output)
  } else if (event.event === 'speech-end' && model.speaking) {
    sealModel(model, '', output)
  } else if (event.event === 'level' && typeof event.level === 'number') {
    output.push({ type: 'samples', sampleIndex: model.cursor, level: event.level })
  }
}

async function randomizedLifecycle(seed, steps = 96) {
  const rand = rngFor(seed)
  const bridge = makeBridge()
  const adapter = createNativeSpeechAdapter({ bridge, audio: createMemoryAudioStore(), endSilenceMs: END_SILENCE_MS })
  const model = { running: false, gated: false, speaking: false, current: null, cursor: START_OFFSET, pending: [], lastUtteranceSeq: 0 }
  const retired = []
  let output = []
  let prefix = []
  const check = () => assert.deepEqual(output, expectedOutput, 'adapter capture events must match the independent event-state model')
  let expectedOutput = []

  try {
    for (let i = 0; i < steps; i += 1) {
      const choice = Math.floor(rand() * 100)
      let action
      if (choice < 12) action = { op: 'start', callId: `synthetic-${seed}-${i}` }
      else if (choice < 20) action = { op: 'gate', value: true }
      else if (choice < 29) action = { op: 'gate', value: false }
      else if (choice < 34) action = { op: 'stop' }
      else {
        const event = ['speech-start', 'partial', 'utterance', 'speech-end', 'level'][(rand() * 5) | 0]
        const text = `synthetic-${seed}-${i}`
        const idChoice = rand()
        const seqChoice = rand()
        const sequence = seqChoice < 0.12 ? 0
          : seqChoice < 0.24 ? model.lastUtteranceSeq
            : seqChoice < 0.36 ? Math.max(0, model.lastUtteranceSeq - 1)
              : seqChoice < 0.48 ? Number.NaN
                : model.lastUtteranceSeq + 1
        action = { op: 'event', event, text: rand() < 0.3 ? 'same synthetic phrase' : text,
          callId: idChoice < 0.58 ? model.current : (idChoice < 0.82 ? retired[(rand() * Math.max(retired.length, 1)) | 0] : `stale-${seed}-${i}`),
          hasSeq: event === 'utterance' && rand() < 0.9, utteranceSeq: sequence }
      }
      prefix.push(action)
      try {
        if (action.op === 'start') {
          if (model.current) retired.push(model.current)
          output = []
          expectedOutput = []
          const log = output
          await adapter.capture.start({ callRef: { callId: action.callId }, onEvent: event => log.push(event) })
          model.running = true
          model.gated = false
          model.speaking = false
          model.current = bridge.calls.findLast(call => call.op === 'start').callId
          model.lastUtteranceSeq = 0
          model.cursor = START_OFFSET
          model.pending = []
        } else if (action.op === 'gate' && action.value) {
          await adapter.capture.gate(true)
          model.gated = true
          model.speaking = false
          model.pending = []
          model.current = null
        } else if (action.op === 'gate') {
          await adapter.capture.gate(false)
          if (model.gated) {
            if (model.running) model.current = bridge.calls.findLast(call => call.op === 'start').callId
            model.gated = false
            model.speaking = false
            model.pending = []
            model.lastUtteranceSeq = 0
          }
        } else if (action.op === 'stop') {
          await adapter.capture.stop()
          if (model.current) retired.push(model.current)
          model.running = false
          model.gated = false
          model.speaking = false
          model.current = null
          model.pending = []
        } else {
          const event = { event: action.event, callId: action.callId, text: action.text, level: 0.25 }
          if (action.hasSeq) event.utteranceSeq = action.utteranceSeq
          applyModelEvent(model, event, expectedOutput)
          bridge.emit(event)
          check()
          while (model.pending.length) {
            const expectedText = model.pending.shift()
            const clip = adapter.capture.cut({ startSample: 0, endSample: 320 })
            assert.deepEqual(await adapter.recognition.transcribe(clip), { text: expectedText }, 'one accepted final must produce exactly one matching transcript')
            assert.deepEqual(await adapter.recognition.transcribe(clip), { text: '' }, 'a clip transcript must not be delivered twice')
          }
        }
        check()
      } catch (error) {
        fail(seed, prefix, error)
      }
    }
  } finally {
    await adapter.capture.stop()
  }
}

async function fixedLifecycleProperties() {
  const bridge = makeBridge()
  const adapter = createNativeSpeechAdapter({ bridge, audio: createMemoryAudioStore() })
  const events = []
  await adapter.capture.start({ callRef: { callId: 'synthetic-fixed' }, onEvent: event => events.push(event) })
  const nativeId = bridge.calls.findLast(call => call.op === 'start').callId
  const deliver = async (utteranceSeq, text = 'same synthetic turn') => {
    bridge.emit({ event: 'utterance', callId: nativeId, text, ...(utteranceSeq === 'legacy' ? {} : { utteranceSeq }) })
    if (events.filter(event => event.type === 'speech-end').length === deliver.accepted) return
    deliver.accepted += 1
    const clip = adapter.capture.cut({ startSample: 1, endSample: 2 })
    assert.deepEqual(await adapter.recognition.transcribe(clip), { text })
    assert.deepEqual(await adapter.recognition.transcribe(clip), { text: '' })
  }
  deliver.accepted = 0
  await deliver(1)
  await deliver(1) // duplicate delivery
  await deliver(3)
  await deliver(2) // out of order
  await deliver(0) // invalid positive-range boundary
  await deliver(Number.NaN) // invalid non-integer representation
  await deliver(4) // identical text with a new sequence remains a new utterance
  await deliver('legacy') // old bridges without sequence remain compatible
  assert.equal(events.filter(event => event.type === 'speech-end').length, 4)

  await adapter.capture.gate(true)
  const starts = bridge.calls.filter(call => call.op === 'start').length
  bridge.emit({ event: 'utterance', callId: nativeId, text: 'gated synthetic turn' })
  await adapter.capture.gate(false)
  const resumedId = bridge.calls.findLast(call => call.op === 'start').callId
  assert.notEqual(resumedId, nativeId, 'resuming after playback gate must create a new native identity')
  bridge.emit({ event: 'utterance', callId: resumedId, utteranceSeq: 1, text: 'same synthetic turn' })
  bridge.emit({ event: 'utterance', callId: resumedId, utteranceSeq: 1, text: 'same synthetic turn' })
  assert.equal(events.filter(event => event.type === 'speech-end').length, 5, 'a new segment accepts sequence 1 once')
  bridge.emit({ event: 'utterance', callId: nativeId, text: 'late synthetic turn' })
  assert.equal(events.filter(event => event.type === 'speech-end').length, 5, 'gated and late events must not enter the active call')
  assert.equal(bridge.calls.filter(call => call.op === 'start').length, starts + 1)
  await adapter.capture.stop()
  bridge.emit({ event: 'utterance', callId: resumedId, text: 'after hangup synthetic turn' })
  assert.equal(events.filter(event => event.type === 'speech-end').length, 5, 'post-hangup events must be ignored')
}

async function realBridgeProtocolProperties() {
  const posted = []
  let listener = null
  let profileProtected = true
  const webview = {
    postMessage(payload) {
      posted.push(payload)
      if (payload.action === 'start') {
        queueMicrotask(() => listener?.({ data: {
          type: 'companion.voice', event: 'started', requestId: payload.requestId,
          language: 'en-US', backend: 'synthetic-webview', speakerProtected: profileProtected,
        } }))
      }
    },
    addEventListener(_type, fn) { listener = fn },
    removeEventListener(_type, fn) { if (listener === fn) listener = null },
  }
  const bridge = createNativeVoiceBridge({ windowRef: { chrome: { webview } } })
  const events = []
  const off = bridge.subscribe(event => events.push(event))
  const protectedStart = await bridge.start({ callId: 'synthetic-webview-call', requireSpeaker: true })
  assert.equal(posted[0].requireSpeaker, true, 'real transport must forward the fail-closed requirement')
  assert.equal(protectedStart.speakerProtected, true, 'real transport must return protected state')
  listener({ data: { type: 'companion.voice', event: 'speaker-profile-changed' } })
  assert.equal(events.length, 1, 'profile changes without a callId must broadcast')
  assert.equal(events[0].callId, undefined)
  profileProtected = false
  const unprotectedStart = await bridge.start({ callId: 'synthetic-webview-call-2' })
  assert.equal(unprotectedStart.speakerProtected, false, 'explicit false must survive transport normalization')
  off()
  bridge.dispose()
  assert.equal(listener, null, 'dispose must remove the native transport listener')
}

async function realWebkitPauseProtocolProperties() {
  const posted = []
  const win = { webkit: { messageHandlers: { companionVoice: { postMessage(payload) {
    posted.push(payload)
    queueMicrotask(() => win.__chonkyfishNativeVoiceEvent?.({ type: 'companion.voice', requestId: payload.requestId,
      event: payload.action === 'start' ? 'started' : 'stopped', ok: true, speakerProtected: true,
      language: 'en-US', backend: 'synthetic-webkit' }))
  } } } } }
  const bridge = createNativeVoiceBridge({ windowRef: win })
  const off = bridge.subscribe(() => {})
  await bridge.start({ callId: 'native-seg-2', requireSpeaker: true, resumeFrom: 'native-seg-1' })
  await bridge.stop({ callId: 'native-seg-1', pauseSpeaker: true })
  assert.equal(posted[0].callId, 'native-seg-2')
  assert.equal(posted[0].requireSpeaker, true)
  assert.equal(posted[0].resumeFrom, 'native-seg-1')
  assert.equal(posted[1].callId, 'native-seg-1')
  assert.equal(posted[1].pauseSpeaker, true)
  off()
  bridge.dispose()

  const windowsPosted = []
  let listener
  const windowsBridge = createNativeVoiceBridge({ windowRef: { chrome: { webview: {
    postMessage(payload) { windowsPosted.push(payload); queueMicrotask(() => listener?.({ data: { type: 'companion.voice', requestId: payload.requestId, event: payload.action === 'start' ? 'started' : 'stopped', ok: true, speakerProtected: true } })) },
    addEventListener(_type, fn) { listener = fn }, removeEventListener() {},
  } } } })
  const offWindows = windowsBridge.subscribe(() => {})
  await windowsBridge.start({ callId: 'windows-new', requireSpeaker: true, resumeFrom: 'windows-old' })
  await windowsBridge.stop({ callId: 'windows-old', pauseSpeaker: true })
  assert.equal('resumeFrom' in windowsPosted[0], false)
  assert.equal('pauseSpeaker' in windowsPosted[1], false)
  offWindows()
  windowsBridge.dispose()
}

async function protectedPauseResumeProperties() {
  const bridge = makeBridge({ speakerProtected: true })
  const adapter = createNativeSpeechAdapter({ bridge, audio: createMemoryAudioStore() })
  const callRef = { callId: 'logical-call' }
  const starts = () => bridge.calls.filter(call => call.op === 'start')
  const stops = () => bridge.calls.filter(call => call.op === 'stop')
  await adapter.capture.start({ callRef })
  const first = starts()[0].callId
  await adapter.capture.gate(true)
  assert.deepEqual(stops().at(-1), { op: 'stop', callId: first, pauseSpeaker: true })
  await adapter.capture.gate(false)
  const second = starts().at(-1)
  assert.equal(second.requireSpeaker, true)
  assert.equal(second.resumeFrom, first)
  await adapter.capture.gate(true)
  await adapter.capture.gate(false)
  const third = starts().at(-1)
  assert.equal(third.resumeFrom, second.callId, 'consecutive gate cycles resume the immediately paused segment')
  await adapter.capture.pause()
  await adapter.capture.start({ callRef })
  const fourth = starts().at(-1)
  assert.equal(fourth.requireSpeaker, true)
  assert.equal(fourth.resumeFrom, third.callId, 'mute then unmute resumes the same protected logical call')
  await adapter.capture.gate(true)
  await adapter.capture.pause()
  assert.equal(stops().filter(call => call.pauseSpeaker === true).length, 4, 'repeated pause while gated must not duplicate a pause stop')
  await adapter.capture.stop()
  assert.equal(stops().at(-1).pauseSpeaker, undefined, 'final stop during pause is an ordinary stop')
  assert.equal(stops().at(-1).callId, fourth.callId)

  for (const mode of ['gate', 'mute']) {
    const endingBridge = makeBridge({ speakerProtected: true })
    const endingAdapter = createNativeSpeechAdapter({ bridge: endingBridge, audio: createMemoryAudioStore() })
    await endingAdapter.capture.start({ callRef: { callId: `ending-${mode}` } })
    const id = endingBridge.calls.find(call => call.op === 'start').callId
    if (mode === 'gate') await endingAdapter.capture.gate(true)
    else await endingAdapter.capture.pause()
    await endingAdapter.capture.release()
    assert.equal(endingBridge.calls.filter(call => call.op === 'stop' && call.callId === id && !call.pauseSpeaker).length, 1,
      `${mode} hangup clears paused native speaker state`)
  }

  const crossBridge = makeBridge({ speakerProtected: true })
  const crossAdapter = createNativeSpeechAdapter({ bridge: crossBridge, audio: createMemoryAudioStore() })
  await crossAdapter.capture.start({ callRef: { callId: 'old-logical' } })
  const oldId = crossBridge.calls.find(call => call.op === 'start').callId
  await crossAdapter.capture.gate(true)
  await crossAdapter.capture.start({ callRef: { callId: 'new-logical' } })
  const newStart = crossBridge.calls.filter(call => call.op === 'start').at(-1)
  assert.equal(newStart.resumeFrom, undefined)
  assert.equal(newStart.requireSpeaker, undefined)
  assert.equal(crossBridge.calls.filter(call => call.op === 'stop' && call.callId === oldId && !call.pauseSpeaker).length, 1)

  let failResume = false
  const failBridge = makeBridge({ speakerProtected: true, onStart: async options => {
    if (failResume && options.resumeFrom) throw Object.assign(new Error('synthetic resume failure'), { code: 'VOICE_CAPTURE_START_FAILED' })
    return null
  } })
  const failAdapter = createNativeSpeechAdapter({ bridge: failBridge, audio: createMemoryAudioStore() })
  await failAdapter.capture.start({ callRef: { callId: 'failed-resume' } })
  const failedId = failBridge.calls.find(call => call.op === 'start').callId
  await failAdapter.capture.gate(true)
  failResume = true
  await failAdapter.capture.gate(false)
  assert.equal(failBridge.calls.filter(call => call.op === 'stop' && call.callId === failedId && !call.pauseSpeaker).length, 1,
    'failed resume retires its paused source segment')

  let resolveLate
  const lateBridge = makeBridge({ onStart: () => new Promise(resolve => { resolveLate = () => resolve({ speakerProtected: true }) }) })
  const lateAdapter = createNativeSpeechAdapter({ bridge: lateBridge, audio: createMemoryAudioStore() })
  const starting = lateAdapter.capture.start({ callRef: { callId: 'late-start' } })
  while (!resolveLate) await Promise.resolve()
  await lateAdapter.capture.gate(true)
  resolveLate()
  await assert.rejects(starting, { code: 'VOICE_START_CANCELLED' })
  assert.equal(lateBridge.calls.some(call => call.op === 'stop' && call.pauseSpeaker === true), false,
    'late success is not treated as a paused protected segment')

  let resolveResume
  let resumePending = false
  const lateResumeBridge = makeBridge({ speakerProtected: true, onStart: options => options.resumeFrom && resumePending
    ? new Promise(resolve => { resolveResume = () => resolve({ speakerProtected: true }) })
    : null })
  const lateResumeAdapter = createNativeSpeechAdapter({ bridge: lateResumeBridge, audio: createMemoryAudioStore() })
  await lateResumeAdapter.capture.start({ callRef: { callId: 'late-resume' } })
  const pausedId = lateResumeBridge.calls.find(call => call.op === 'start').callId
  await lateResumeAdapter.capture.gate(true)
  resumePending = true
  const resuming = lateResumeAdapter.capture.gate(false)
  while (!resolveResume) await Promise.resolve()
  await lateResumeAdapter.capture.stop()
  resolveResume()
  await resuming
  assert.equal(lateResumeBridge.calls.filter(call => call.op === 'stop' && call.callId === pausedId && !call.pauseSpeaker).length, 1,
    'hangup during a late resume clears the paused source segment')

  let rejectPause
  const pauseFailureBridge = makeBridge({ speakerProtected: true, onStop: options => options.pauseSpeaker
    ? new Promise((_resolve, reject) => { rejectPause = reject })
    : null })
  const pauseFailureAdapter = createNativeSpeechAdapter({ bridge: pauseFailureBridge, audio: createMemoryAudioStore() })
  const failureEvents = []
  await pauseFailureAdapter.capture.start({ callRef: { callId: 'pause-failure' }, onEvent: event => failureEvents.push(event) })
  const protectedId = pauseFailureBridge.calls.find(call => call.op === 'start').callId
  const pausing = pauseFailureAdapter.capture.pause()
  while (!rejectPause) await Promise.resolve()
  await pauseFailureAdapter.capture.gate(false) // stale speaker-gate tail after mute must not start a segment
  rejectPause(Object.assign(new Error('synthetic pause timeout'), { code: 'VOICE_CAPTURE_STOP_FAILED' }))
  await pausing
  assert.equal(pauseFailureBridge.calls.filter(call => call.op === 'start').length, 1)
  assert.equal(pauseFailureBridge.calls.filter(call => call.op === 'stop' && call.callId === protectedId && !call.pauseSpeaker).length, 1,
    'a rejected or timed-out speaker pause is followed by a best-effort ordinary stop')
  assert.equal(failureEvents.at(-1)?.error?.code, 'VOICE_SPEAKER_RESUME_FAILED', 'pause uncertainty must become an explicit protected-call failure')
  await assert.rejects(pauseFailureAdapter.capture.start({ callRef: { callId: 'pause-failure' } }), { code: 'VOICE_SPEAKER_RESUME_FAILED' })
  assert.equal(pauseFailureBridge.calls.filter(call => call.op === 'start').length, 1, 'failed pause cannot auto-read on a new segment')

  let rejectOldPause
  const crossingBridge = makeBridge({ speakerProtected: true, onStop: options => options.pauseSpeaker
    ? new Promise((_resolve, reject) => { rejectOldPause = reject })
    : null })
  const crossingAdapter = createNativeSpeechAdapter({ bridge: crossingBridge, audio: createMemoryAudioStore() })
  const oldErrors = []
  await crossingAdapter.capture.start({ callRef: { callId: 'old-before-failure' }, onEvent: event => oldErrors.push(event) })
  const oldPausing = crossingAdapter.capture.pause()
  while (!rejectOldPause) await Promise.resolve()
  const nextCall = crossingAdapter.capture.start({ callRef: { callId: 'new-after-failure' } })
  rejectOldPause(new Error('synthetic pause rejection after call switch'))
  await oldPausing
  await nextCall
  assert.equal(crossingBridge.calls.filter(call => call.op === 'start').length, 2, 'the new call starts after the old pause settles')
  assert.equal(oldErrors.some(event => event.type === 'error'), false, 'an old pause rejection cannot fail the newer call')

  const muteBridge = makeBridge({ speakerProtected: true })
  const muteAdapter = createNativeSpeechAdapter({ bridge: muteBridge, audio: createMemoryAudioStore() })
  const muteEvents = []
  await muteAdapter.capture.start({ callRef: { callId: 'mute-clears-clips' }, onEvent: event => muteEvents.push(event) })
  const muteId = muteBridge.calls.find(call => call.op === 'start').callId
  muteBridge.emit({ event: 'utterance', callId: muteId, speakerVerified: true, utteranceSeq: 1, text: 'synthetic queued phrase' })
  const clip = muteAdapter.capture.cut({ startSample: 1, endSample: 2 })
  assert.equal(muteBridge.listenerCount, 1)
  await muteAdapter.capture.pause()
  assert.equal(muteBridge.listenerCount, 0, 'mute pause releases the old native callback subscription')
  assert.deepEqual(await muteAdapter.recognition.transcribe(clip), { text: '' }, 'mute pause clears cached clip text')
  const beforeLateGate = muteBridge.calls.filter(call => call.op === 'start').length
  await muteAdapter.capture.gate(false)
  assert.equal(muteBridge.calls.filter(call => call.op === 'start').length, beforeLateGate, 'late gate(false) after mute is invalidated')
  await muteAdapter.capture.release()
  assert.equal(muteBridge.calls.filter(call => call.op === 'stop' && call.callId === muteId && !call.pauseSpeaker).length, 1,
    'hangup after mute releases the paused native segment')

  let resolveIdlePause
  const idleBridge = makeBridge({ speakerProtected: true, onStop: options => options.pauseSpeaker
    ? new Promise(resolve => { resolveIdlePause = resolve })
    : null })
  const idleAdapter = createNativeSpeechAdapter({ bridge: idleBridge, audio: createMemoryAudioStore() })
  await idleAdapter.capture.start({ callRef: { callId: 'idle-pause-cleanup' } })
  const idleNativeId = idleBridge.calls.find(call => call.op === 'start').callId
  const idlePausing = idleAdapter.capture.pause()
  while (!resolveIdlePause) await Promise.resolve()
  const pendingResume = idleAdapter.capture.start({ callRef: { callId: 'idle-pause-cleanup' } })
  await Promise.resolve()
  const idleHangup = idleAdapter.capture.stop()
  resolveIdlePause({ ok: true })
  await idlePausing
  await idleHangup
  await assert.rejects(pendingResume, { code: 'VOICE_START_CANCELLED' })
  assert.equal(idleBridge.calls.filter(call => call.op === 'start').length, 1, 'idle hangup cancels a pending resume')
  assert.equal(idleBridge.calls.filter(call => call.op === 'stop' && call.callId === idleNativeId && !call.pauseSpeaker).length, 1,
    'idle hangup clears the paused segment')

  const expectedBridge = makeBridge({ speakerProtected: true })
  const expectedAdapter = createNativeSpeechAdapter({ bridge: expectedBridge, audio: createMemoryAudioStore() })
  await expectedAdapter.capture.start({ callRef: { callId: 'expected-logical-stop' } })
  const expectedNativeId = expectedBridge.calls.find(call => call.op === 'start').callId
  await expectedAdapter.capture.pause()
  await expectedAdapter.capture.stop('expected-logical-stop')
  assert.equal(expectedBridge.calls.filter(call => call.op === 'stop' && call.callId === expectedNativeId && !call.pauseSpeaker).length, 1,
    'stop(expectedCallId) matches and clears a paused logical call')
}

function applyProtectedModel(model, event, output) {
  if (event.callId !== model.callId || event.event !== 'utterance' || event.speakerVerified !== true) return false
  if (typeof event.utteranceSeq !== 'number' || !Number.isSafeInteger(event.utteranceSeq) || event.utteranceSeq <= model.lastSeq) return false
  model.lastSeq = event.utteranceSeq
  sealModel(model, event.text, output)
  return true
}

async function seededProtectedProperties() {
  for (let seed = 1; seed <= 48; seed += 1) {
    const rand = rngFor(seed * 0x85ebca6b)
    const bridge = makeBridge({ speakerProtected: true })
    const adapter = createNativeSpeechAdapter({ bridge, audio: createMemoryAudioStore(), endSilenceMs: END_SILENCE_MS })
    const output = []
    const expected = []
    await adapter.capture.start({ callRef: { callId: `protected-${seed}` }, onEvent: event => output.push(event) })
    const model = { callId: bridge.calls.findLast(call => call.op === 'start').callId, lastSeq: 0, cursor: START_OFFSET, speaking: false, pending: [] }
    try {
      for (let index = 0; index < 96; index += 1) {
        if (index > 0 && index % 24 === 0) {
          const oldCallId = model.callId
          await adapter.capture.gate(true)
          bridge.emit({ event: 'utterance', callId: oldCallId, speakerVerified: true, utteranceSeq: model.lastSeq + 1, text: 'same synthetic phrase' })
          await adapter.capture.gate(false)
          model.callId = bridge.calls.findLast(call => call.op === 'start').callId
          model.lastSeq = 0
          model.speaking = false
          model.pending = []
        }
        const eventName = ['utterance', 'partial', 'speech-start', 'speech-end', 'level'][(rand() * 5) | 0]
        const seqMode = rand()
        const utteranceSeq = seqMode < 0.18 ? model.lastSeq + 1
          : seqMode < 0.34 ? model.lastSeq
            : seqMode < 0.48 ? Math.max(0, model.lastSeq - 1)
              : seqMode < 0.62 ? 0
                : seqMode < 0.76 ? Number.NaN
                  : seqMode < 0.86 ? '1'
                    : undefined
        const verifiedMode = rand()
        const event = {
          event: eventName,
          callId: rand() < 0.82 ? model.callId : `stale-${seed}-${index}`,
          text: rand() < 0.5 ? 'same synthetic phrase' : `synthetic-${seed}-${index}`,
          ...(rand() < 0.9 ? { utteranceSeq } : {}),
          ...(verifiedMode < 0.52 ? { speakerVerified: true }
            : verifiedMode < 0.73 ? { speakerVerified: false }
              : verifiedMode < 0.86 ? { speakerVerified: 'true' }
                : {}),
          level: 0.5,
        }
        const accepted = applyProtectedModel(model, event, expected)
        bridge.emit(event)
        assert.deepEqual(output, expected, `protected event sequence diverged: seed=${seed}, index=${index}`)
        if (accepted) {
          const expectedText = model.pending.shift()
          const clip = adapter.capture.cut({ startSample: 1, endSample: 2 })
          assert.deepEqual(await adapter.recognition.transcribe(clip), { text: expectedText })
        }
      }
    } finally {
      await adapter.capture.stop()
    }
  }
}

async function protectedLifecycleProperties() {
  const acceptedEvents = []
  let startIndex = 0
  const bridge = makeBridge({ onStart: () => {
    startIndex += 1
    return { speakerProtected: startIndex === 2 }
  } })
  const adapter = createNativeSpeechAdapter({ bridge, audio: createMemoryAudioStore() })
  await assert.rejects(
    () => adapter.capture.start({ callRef: { callId: 'required-call' }, requireSpeaker: true, onEvent: event => acceptedEvents.push(event) }),
    error => error.code === 'VOICE_SPEAKER_PROTECTION_REQUIRED',
  )
  assert.equal(bridge.calls[0].requireSpeaker, true)
  assert.equal(bridge.calls.filter(call => call.op === 'stop').length, 1, 'late unprotected acknowledgement must be stopped')

  let downgradeStart = 0
  const downgradeBridge = makeBridge({ onStart: () => ({ speakerProtected: ++downgradeStart === 1 }) })
  const downgradeAdapter = createNativeSpeechAdapter({ bridge: downgradeBridge, audio: createMemoryAudioStore() })
  const downgradeEvents = []
  await downgradeAdapter.capture.start({ callRef: { callId: 'downgrade-call' }, onEvent: event => downgradeEvents.push(event) })
  await downgradeAdapter.capture.gate(true)
  await downgradeAdapter.capture.gate(false)
  assert.equal(downgradeBridge.calls.findLast(call => call.op === 'start').requireSpeaker, true)
  assert.equal(downgradeEvents.at(-1)?.error?.code, 'VOICE_SPEAKER_PROTECTION_REQUIRED', 'failed restoration must end capture instead of degrading')
  assert.equal(downgradeBridge.calls.filter(call => call.op === 'stop').length, 3, 'pause, failed resumed segment, and original segment cleanup must all be stopped')
  assert.equal(downgradeBridge.calls.filter(call => call.op === 'stop' && call.pauseSpeaker === true).length, 1)

  startIndex = 0
  const protectedBridge = makeBridge({ speakerProtected: true })
  const protectedAdapter = createNativeSpeechAdapter({ bridge: protectedBridge, audio: createMemoryAudioStore() })
  const captureEvents = []
  const first = await protectedAdapter.capture.start({ callRef: { callId: 'locked-call' }, onEvent: event => captureEvents.push(event) })
  assert.equal(first.duplex.speakerProtected, true)
  const nativeId = protectedBridge.calls.findLast(call => call.op === 'start').callId
  for (const event of [
    { event: 'speech-start' }, { event: 'partial', text: 'unverified' }, { event: 'level', level: 0.9 },
    { event: 'speech-end' }, { event: 'utterance', utteranceSeq: 1, text: 'missing flag' },
    { event: 'utterance', utteranceSeq: 1, speakerVerified: false, text: 'false flag' },
    { event: 'utterance', utteranceSeq: 1, speakerVerified: 'true', text: 'fake flag' },
    { event: 'utterance', speakerVerified: true, text: 'missing sequence' },
    { event: 'utterance', utteranceSeq: 1, speakerVerified: true, text: '  ' },
    { event: 'utterance', utteranceSeq: 1, speakerVerified: true, text: null },
  ]) protectedBridge.emit({ ...event, callId: nativeId })
  assert.deepEqual(captureEvents, [], 'protected capture must reject all unverified open-input events')
  protectedBridge.emit({ event: 'utterance', callId: nativeId, utteranceSeq: 1, speakerVerified: true, text: 'same phrase' })
  protectedBridge.emit({ event: 'utterance', callId: nativeId, utteranceSeq: 1, speakerVerified: true, text: 'same phrase' })
  protectedBridge.emit({ event: 'utterance', callId: nativeId, utteranceSeq: 2, speakerVerified: true, text: 'same phrase' })
  protectedBridge.emit({ event: 'utterance', callId: nativeId, utteranceSeq: 1, speakerVerified: true, text: 'out of order' })
  assert.equal(captureEvents.filter(event => event.type === 'speech-end').length, 2, 'same text with a new sequence is accepted once')

  await protectedAdapter.capture.gate(true)
  await protectedAdapter.capture.gate(false)
  assert.equal(protectedBridge.calls.findLast(call => call.op === 'start').requireSpeaker, true, 'gate resume must retain protection')
  await protectedAdapter.capture.stop()
  await protectedAdapter.capture.start({ callRef: { callId: 'locked-call' }, onEvent: event => captureEvents.push(event) })
  assert.equal(protectedBridge.calls.findLast(call => call.op === 'start').requireSpeaker, true, 'mute resume must retain protection for the same logical call')
  await protectedAdapter.capture.start({ callRef: { callId: 'new-call' }, onEvent: event => captureEvents.push(event) })
  assert.equal(protectedBridge.calls.findLast(call => call.op === 'start').requireSpeaker, undefined, 'a new call must not inherit protection')
  await protectedAdapter.capture.stop()

  const failureBridge = makeBridge({ speakerProtected: true })
  const failureAdapter = createNativeSpeechAdapter({ bridge: failureBridge, audio: createMemoryAudioStore() })
  const failureEvents = []
  await failureAdapter.capture.start({ callRef: { callId: 'failure-call' }, onEvent: event => failureEvents.push(event) })
  const failureId = failureBridge.calls.findLast(call => call.op === 'start').callId
  failureBridge.emit({ event: 'error', callId: failureId, code: 'VOICE_TEST_FAILURE' })
  assert.equal(failureEvents.at(-1)?.error?.code, 'VOICE_TEST_FAILURE', 'native errors must still terminate protected capture')
  await failureAdapter.capture.start({ callRef: { callId: 'stopped-call' }, onEvent: event => failureEvents.push(event) })
  const stoppedId = failureBridge.calls.findLast(call => call.op === 'start').callId
  failureBridge.emit({ event: 'stopped', callId: stoppedId })
  assert.equal(failureEvents.at(-1)?.error?.code, 'VOICE_MIC_DISCONNECTED', 'native stopped events must still terminate protected capture')
  await failureAdapter.capture.stop()

  let finishStart
  const lateBridge = makeBridge({ onStart: () => new Promise(resolveStart => { finishStart = resolveStart }) })
  const lateAdapter = createNativeSpeechAdapter({ bridge: lateBridge, audio: createMemoryAudioStore() })
  const lateStart = lateAdapter.capture.start({ callRef: { callId: 'late-start' }, onEvent: event => acceptedEvents.push(event) })
  await flush()
  await lateAdapter.capture.stop()
  finishStart({ speakerProtected: true })
  await assert.rejects(lateStart, error => error.code === 'VOICE_START_CANCELLED')
  assert.equal(lateBridge.calls.filter(call => call.op === 'stop').length, 2, 'a start acknowledgement arriving after stop must be stopped again')
}

const BASELINE_PATHS = [
  'app/desktop/voice/native-speech.ts',
  'app/desktop/voice/native-bridge.ts',
  'app/desktop/voice/bootstrap.ts',
  'core/modules/voice/service.ts',
  'app/desktop/tests/run-desktop-voice.mjs',
  'app/desktop/tests/run-b7-voice-properties.mjs',
]

function git(args) {
  try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd() } catch { return 'unavailable' }
}

function physicalLines(source) {
  if (!source) return 0
  return source.split(/\r?\n/).length - (source.endsWith('\n') ? 1 : 0)
}

function reportBaseline() {
  const head = git(['rev-parse', 'HEAD'])
  const status = git(['status', '--short'])
  const rows = BASELINE_PATHS.map(path => {
    let headSource = ''
    let worktreeSource = ''
    try { headSource = execFileSync('git', ['show', `HEAD:${path}`], { encoding: 'utf8' }) } catch {}
    try { worktreeSource = readFileSync(path, 'utf8') } catch {}
    const headLines = physicalLines(headSource)
    const workingTreeLines = physicalLines(worktreeSource)
    return { path, headLines, workingTreeLines, delta: workingTreeLines - headLines }
  })
  const newTaskFiles = [{ path: 'app/desktop/tests/run-speaker-baseline-properties.mjs', workingTreeLines: physicalLines(readFileSync('app/desktop/tests/run-speaker-baseline-properties.mjs', 'utf8')) }]
  console.log(JSON.stringify({ baseline: 'voice call production + test physical lines', head, workingTreeStatus: status,
    headTotalLines: rows.reduce((sum, row) => sum + row.headLines, 0), workingTreeTotalLines: rows.reduce((sum, row) => sum + row.workingTreeLines, 0),
    newTaskFiles, machine: { hostname: hostname(), platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? 'unknown' }, paths: rows }, null, 2))
}

function percentile(sorted, p) { return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0 }

async function runBenchmark({ samples, rounds }) {
  const bridge = makeBridge()
  const audio = createMemoryAudioStore()
  const adapter = createNativeSpeechAdapter({ bridge, audio })
  const warmups = Math.min(200, Math.max(30, Math.floor(samples / 10)))
  const durations = []
  let totalRoundWallMs = 0
  let completed = 0
  let callIndex = 0
  const measure = async timed => {
    const events = []
    const callId = `bench-${callIndex++}`
    await adapter.capture.start({ callRef: { callId }, onEvent: event => events.push(event) })
    const nativeId = bridge.calls.findLast(call => call.op === 'start').callId
    const began = performance.now()
    bridge.emit({ event: 'utterance', callId: nativeId, utteranceSeq: 1, text: 'synthetic benchmark transcript' })
    const end = events.find(event => event.type === 'speech-end')
    if (!end) throw new Error('synthetic final event did not complete')
    const clip = adapter.capture.cut({ startSample: 0, endSample: end.sampleIndex })
    let elapsed
    try {
      const transcript = await adapter.recognition.transcribe(clip)
      elapsed = performance.now() - began
      assert.equal(transcript.text, 'synthetic benchmark transcript')
    } finally {
      audio.release(clip)
    }
    if (timed) durations.push(elapsed)
    completed += 1
    await adapter.capture.stop()
  }
  try {
    for (let i = 0; i < warmups; i += 1) await measure(false)
    for (let round = 0; round < rounds; round += 1) {
      const began = performance.now()
      for (let i = 0; i < samples; i += 1) await measure(true)
      const elapsed = performance.now() - began
      totalRoundWallMs += elapsed
      const sorted = durations.slice(-samples).sort((a, b) => a - b)
      console.log(JSON.stringify({ round: round + 1, samples, wallMs: Number(elapsed.toFixed(3)), throughputPerSecond: Number((samples * 1000 / elapsed).toFixed(2)), p50Ms: Number(percentile(sorted, 0.5).toFixed(4)), p95Ms: Number(percentile(sorted, 0.95).toFixed(4)) }))
    }
  } finally {
    await adapter.capture.stop()
  }
  const sorted = [...durations].sort((a, b) => a - b)
  reportBaseline()
  console.log(JSON.stringify({ benchmark: 'native-speech adapter synthetic event-to-transcribe completion; not human end-to-end latency', warmups, rounds, samplesPerRound: samples, completed, workPerSample: { nativeStart: 1, syntheticNativeEvents: 1, captureEvents: 3, clipCuts: 1, transcribeCalls: 1, nativeStops: 1 }, p50Ms: Number(percentile(sorted, 0.5).toFixed(4)), p95Ms: Number(percentile(sorted, 0.95).toFixed(4)), throughputPerSecond: Number((durations.length * 1000 / totalRoundWallMs).toFixed(2)), gitHead: git(['rev-parse', 'HEAD']), workingTreeStatus: git(['status', '--short']), machine: { hostname: hostname(), platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? 'unknown' } }, null, 2))
}

async function main() {
  const args = process.argv.slice(2)
  const cleanupAdapter = await loadAdapter(args)
  try {
  if (args.includes('--bench')) {
    const readInt = (name, fallback, min, max) => {
      const raw = args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
      const value = raw === undefined ? fallback : Number(raw)
      if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`)
      return value
    }
    await runBenchmark({ samples: readInt('samples', 1000, 1, 100000), rounds: readInt('rounds', 5, 1, 100) })
    return
  }
  await fixedLifecycleProperties()
  await realBridgeProtocolProperties()
  await realWebkitPauseProtocolProperties()
  await protectedPauseResumeProperties()
  await protectedLifecycleProperties()
  await seededProtectedProperties()
  const seeds = 64
  for (let seed = 1; seed <= seeds; seed += 1) await randomizedLifecycle(seed * 0x9e3779b1, 96)
  console.log(`speaker baseline properties passed: fixed lifecycle + ${seeds} ordinary and 48 protected seeds × 96 operations`)
  } finally {
    cleanupAdapter()
  }
}

await main()
