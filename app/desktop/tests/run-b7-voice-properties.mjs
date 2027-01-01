/**
 * Batch 7 voice group permanent property & regression tests.
 * Fixed-seed deterministic generator + independent oracles; no dependency on .ai/.
 *
 *   node app/desktop/tests/run-b7-voice-properties.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import vm from 'node:vm'
import { ABS_ACTION_VIEWS } from '../../../core/modules/abs/actions.ts'
import { DESKTOP, FILES, HOME_DIR, ROUTES } from '../../../core/contracts/spec.ts'
import { createMemoryAudioStore } from '../../shared/audio/index.ts'
import { createDesktopAbsHost } from '../abs-host.ts'
import { absPageHtml } from '../abs-page.ts'
import { install as installVoiceModule } from '../modules/voice.ts'
import { buildVoiceBundle } from '../voice-bundle.ts'
import { createDesktopVoiceController } from '../voice/bootstrap.ts'
import { createDesktopConversation } from '../voice/conversation.ts'
import { createDesktopHostVoice } from '../voice/host.ts'
import { createNativeVoiceBridge } from '../voice/native-bridge.ts'
import { createNativeSpeechAdapter } from '../voice/native-speech.ts'

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))
const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const flushMicrotasks = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}
const sha256 = value => createHash('sha256').update(String(value || '')).digest('hex')

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeFakeTimerScheduler() {
  let nextId = 1
  const timers = new Map()
  return {
    timers,
    schedule(fn, ms) {
      const id = nextId++
      timers.set(id, { id, fn, ms })
      return id
    },
    cancel(id) {
      timers.delete(id)
    },
    fire(id) {
      const entry = timers.get(id)
      if (!entry) return false
      timers.delete(id)
      entry.fn()
      return true
    },
    fireAll() {
      const list = [...timers.values()]
      timers.clear()
      for (const entry of list) entry.fn()
    },
  }
}

function makeFakeChatHarness({ sessionId = DESKTOP.sessionId, epoch = 'ep-0', initialMessages = [] } = {}) {
  let currentEpoch = epoch
  let messages = initialMessages.map(m => ({ ...m }))
  let running = false
  const listeners = new Set()
  const sent = []
  const notify = () => { for (const fn of [...listeners]) fn() }
  return {
    sent,
    listenerCount: () => listeners.size,
    getSessionId: () => sessionId,
    getEpoch: () => currentEpoch,
    getMessages: () => messages.map(m => ({ ...m })),
    isRunning: () => running,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    sendImpl: null,
    async send(text) {
      if (this.sendImpl) return this.sendImpl(text)
      sent.push(text)
      running = true
      messages.push({ id: `u-${sent.length}`, role: 'user', text })
      notify()
    },
    push(msg, nextRunning) {
      const idx = msg.id ? messages.findIndex(m => m.id === msg.id) : -1
      if (idx >= 0) messages[idx] = { ...msg }
      else messages.push({ ...msg })
      if (nextRunning !== undefined) running = nextRunning
      notify()
    },
    setRunning(value) { running = Boolean(value); notify() },
    reset(nextEpoch) { currentEpoch = nextEpoch; messages = []; running = false; notify() },
  }
}

function makeAbsChatEventBus(sessionId = 'desktop') {
  const listeners = new Map()
  const unsubOrder = []
  let running = false
  let hasSearch = true
  let deliverImpl = async () => ({ ok: true })
  return {
    unsubOrder,
    sessionId,
    tools: { has: name => name === 'web_search' && hasSearch },
    setSearch: v => { hasSearch = v },
    setRunning: v => { running = v },
    setDeliver: fn => { deliverImpl = fn },
    isRunning: () => running,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => {
        unsubOrder.push(event)
        listeners.get(event)?.delete(fn)
      }
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) || [])]) fn(...args)
    },
    listenerTotal() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
    deliver(sid, text, opts) { return deliverImpl(sid, text, opts) },
  }
}

function makeMockPlayback() {
  let unlocked = false
  let releaseCalls = 0
  let unlockCalls = 0
  let stopCalls = 0
  let unlockImpl = null
  return {
    get unlocked() { return unlocked },
    get releaseCalls() { return releaseCalls },
    get unlockCalls() { return unlockCalls },
    get stopCalls() { return stopCalls },
    setUnlockImpl(fn) { unlockImpl = fn },
    inspect: () => ({ available: true, unlocked, playing: false, sampleRate: 16000 }),
    async unlock() {
      unlockCalls += 1
      if (unlockImpl) return unlockImpl()
      unlocked = true
      return { ready: true, sampleRate: 16000 }
    },
    openStream() {
      return { append: async () => {}, endInput() {}, finished: Promise.resolve({ ended: true }) }
    },
    stop() { stopCalls += 1 },
    async release() { releaseCalls += 1; unlocked = false },
  }
}

function makeJsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function makeChunkedSseRes(chunks, { cancelSpy, releaseSpy } = {}) {
  let index = 0
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream; charset=utf-8' },
    body: {
      getReader: () => ({
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined }
          const value = chunks[index++]
          return { done: false, value }
        },
        async cancel() { cancelSpy?.() },
        releaseLock() { releaseSpy?.() },
      }),
    },
  }
}

function makeFakeAbsDom() {
  const elements = new Map()
  const allBySelector = new Map()
  const ensure = id => {
    if (!elements.has(id)) {
      const attrs = new Map()
      const listeners = new Map()
      const classes = new Set()
      elements.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        checked: false,
        hidden: false,
        disabled: false,
        className: '',
        classList: {
          add: (...cs) => cs.forEach(c => classes.add(c)),
          remove: (...cs) => cs.forEach(c => classes.delete(c)),
          toggle: (c, force) => {
            const on = force === undefined ? !classes.has(c) : Boolean(force)
            if (on) classes.add(c); else classes.delete(c)
            return on
          },
          contains: c => classes.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
        addEventListener: (t, fn) => {
          if (!listeners.has(t)) listeners.set(t, [])
          listeners.get(t).push(fn)
        },
        dispatch: (t, evt) => {
          for (const fn of listeners.get(t) || []) fn(evt)
        },
      })
    }
    return elements.get(id)
  }
  const makeGroup = (items) => items
  const modeBtns = ['off', 'shadow', 'active'].map(mode => {
    const el = ensure(`mode-${mode}`)
    el.setAttribute('data-mode', mode)
    return el
  })
  const presetChips = ['0', '1', '10'].map(scale => {
    const el = ensure(`chip-${scale}`)
    el.setAttribute('data-scale', scale)
    return el
  })
  const tabBtns = ['activities', 'audit', 'ledger'].map(tab => {
    const el = ensure(`tab-${tab}-btn`)
    el.setAttribute('data-tab', tab)
    return el
  })
  allBySelector.set('.mode-btn', makeGroup(modeBtns))
  allBySelector.set('.preset-chip', makeGroup(presetChips))
  allBySelector.set('.tab-btn', makeGroup(tabBtns))
  return {
    elements,
    ensure,
    document: {
      getElementById: ensure,
      querySelectorAll: selector => allBySelector.get(selector) || [],
    },
  }
}

test('P1-P6 abs-host: seq monotonicity, own-path exclusion, trust gating, surfaceAction, evidence & close order', async () => {
  const rng = mulberry32(0xb70001)
  const root = mkdtempSync(join(tmpdir(), 'cf-b7-abs-'))
  const resources = {
    paths: {
      abs: join(root, HOME_DIR, FILES.abs),
      memory: join(root, 'memory'),
      workspace: join(root, 'ws'),
      personalProfile: join(root, 'profile'),
    },
  }
  try {
    const bus = makeAbsChatEventBus('fish-main')
    const observations = []
    const activities = []
    const lookupMap = new Map()
    const host = createDesktopAbsHost({ chat: bus, resources })
    host.subscribeObservation(e => observations.push(e))
    host.subscribeActivity(e => activities.push(e))
    host.setActionSelectionLookup({
      find: ({ selectionId, sessionId, messageId }) => lookupMap.get(`${selectionId}\0${sessionId}\0${messageId}`),
    })

    // P4: surfaceAction validation guards
    assert.equal((await host.surfaceAction({ text: '  ', intent: 'browse', selectionId: 's1' })).reason, 'invalid-action')
    assert.equal((await host.surfaceAction({ text: 'ok', intent: 'unknown_intent', selectionId: 's1' })).reason, 'invalid-action')
    assert.equal((await host.surfaceAction({ text: 'ok', intent: 'browse', selectionId: '' })).reason, 'invalid-action')
    assert.equal((await host.surfaceAction({ text: 'ok', intent: 'browse', selectionId: 's1', expectedSessionId: 'other' })).reason, 'session-binding-changed')
    assert.equal((await host.surfaceAction({ text: 'ok', intent: 'browse', selectionId: 's1', canDeliver: () => 'custom-block' })).reason, 'custom-block')
    bus.setRunning(true)
    assert.equal((await host.surfaceAction({ text: 'ok', intent: 'browse', selectionId: 's1' })).reason, 'agent-busy')
    bus.setRunning(false)
    bus.setDeliver(async () => { throw new Error('network lost') })
    const unk = await host.surfaceAction({ text: 'ok', intent: 'browse', selectionId: 's-unk', reviewId: 'r-unk', messageId: 'm-unk' })
    assert.equal(unk.status, 'unknown')
    assert.equal(unk.definitive, false)
    bus.setDeliver(async () => ({ ok: false, error: 'rejected-by-chat' }))
    assert.equal((await host.surfaceAction({ text: 'ok', intent: 'browse', selectionId: 's-rej', messageId: 'm-rej' })).reason, 'rejected-by-chat')

    // P1, P2, P3, P5: fuzz 120 turns mixing spoofed, review_pending (no-feedback), and trusted feedback actions
    let lastSeq = 0
    for (let t = 0; t < 120; t += 1) {
      const mode = pick(rng, ['spoofed', 'review_pending', 'study', 'plain'])
      const selId = `sel-${t}`
      const msgId = `msg-${t}`
      const revId = `rev-${t}`
      const obsBefore = observations.length
      if (mode === 'review_pending' || mode === 'study') {
        lookupMap.set(`${selId}\0fish-main\0${msgId}`, {
          selectionId: selId, sessionId: 'fish-main', messageId: msgId, intent: mode, reviewId: revId, dispatchStatus: 'enqueued',
        })
        bus.emit('turn/start', {
          sessionId: 'fish-main',
          source: { kind: 'chonkyfish-abs-action', selectionId: selId, messageId: msgId, intent: mode, reviewId: revId },
        })
      } else if (mode === 'spoofed') {
        bus.emit('turn/start', {
          sessionId: 'fish-main',
          source: { kind: 'chonkyfish-abs-action', selectionId: selId, messageId: msgId, intent: 'study', reviewId: revId },
        })
      } else {
        bus.emit('turn/start', { sessionId: 'fish-main' })
      }
      bus.emit('message', { role: 'assistant', visible: true, content: 'visible reply' })

      if (rng() < 0.5) host.recordOwnerMessage()

      const ops = randInt(rng, 1, 5)
      for (let k = 0; k < ops; k += 1) {
        const callId = `c-${t}-${k}`
        const toolKind = pick(rng, ['own_abs', 'own_abs_win', 'outside_write', 'memory_write', 'web_ok', 'web_bad_source', 'web_text', 'tool_err'])
        if (toolKind === 'own_abs' || toolKind === 'own_abs_win') {
          const path = toolKind === 'own_abs'
            ? join(resources.paths.abs, 'state.json')
            : `C:\\x\\${HOME_DIR}\\${FILES.abs}\\secret.json`
          bus.emit('tool/call', { id: callId, name: 'read', arguments: { path } })
          bus.emit('tool/result', { id: callId }, JSON.stringify({ path, lines: [{ text: 'secret' }] }))
        } else if (toolKind === 'outside_write') {
          bus.emit('tool/call', { id: callId, name: 'write', arguments: { path: join(root, 'outside', 'a.md'), content: 'hi' } })
          bus.emit('tool/result', { id: callId }, JSON.stringify({ ok: true, path: join(root, 'outside', 'a.md') }))
        } else if (toolKind === 'memory_write') {
          bus.emit('tool/call', { id: callId, name: 'write', arguments: { path: join(resources.paths.memory, `n-${t}.md`), content: 'note' } })
          bus.emit('tool/result', { id: callId }, JSON.stringify({ ok: true, path: join(resources.paths.memory, `n-${t}.md`) }))
        } else if (toolKind === 'web_ok') {
          bus.emit('tool/call', { id: callId, name: 'web_search', arguments: '{}' })
          bus.emit('tool/result', { id: callId }, JSON.stringify({ sources: [{ url: 'https://example.com/a', title: 'ok' }] }))
        } else if (toolKind === 'web_bad_source') {
          bus.emit('tool/call', { id: callId, name: 'web_search', arguments: '{}' })
          bus.emit('tool/result', { id: callId }, JSON.stringify({ sources: [{ url: 'javascript:alert(1)', title: 'bad' }] }))
        } else if (toolKind === 'web_text') {
          bus.emit('tool/call', { id: callId, name: 'web_search', arguments: '{}' })
          bus.emit('tool/result', { id: callId }, 'see https://example.org/x, and https://example.org/x! plus file:///etc/passwd')
        } else {
          bus.emit('tool/call', { id: callId, name: 'read', arguments: { path: join(resources.paths.workspace, 'a.txt') } })
          const errResult = pick(rng, ['工具执行失败：boom', '没有这个工具：foo', '工具 bar 当前不可用', JSON.stringify({ exitCode: 2 }), { isError: true }])
          bus.emit('tool/result', { id: callId }, errResult)
        }
      }

      const endErr = rng() < 0.35
        ? pick(rng, [{ name: 'AbortError' }, { code: 'ETIMEDOUT' }, { status: 429 }, { status: 401 }, { code: 'weird' }])
        : null
      bus.emit('turn/end', { error: endErr })

      if (mode === 'review_pending') {
        const localObs = observations.slice(obsBefore).filter(o => o.kind === 'exploration')
        assert.equal(localObs.length, 0, 'review_pending must never emit exploration observations')
      }
      if (mode === 'spoofed') {
        const spoofedVisible = activities.filter(a => a.kind === 'activity_visible' && a.selectionId === selId)
        assert.equal(spoofedVisible.length, 0, 'spoofed action must never emit activity_visible')
        const spoofedEnded = activities.filter(a => a.kind === 'activity_turn' && a.reviewId === revId)
        assert.equal(spoofedEnded.length, 0, 'spoofed action must never emit review turn activity')
      }
    }

    // Check strict seq monotonicity and own-path exclusion across all emitted events
    for (const ev of activities) {
      if (typeof ev.seq === 'number') {
        assert.ok(ev.seq > lastSeq, `seq must be strictly increasing: ${ev.seq} > ${lastSeq}`)
        lastSeq = ev.seq
      }
      if (ev.kind === 'exploration') {
        assert.ok(ev.resultSeq > ev.callSeq, 'resultSeq > callSeq')
        assert.equal(ev.seq, ev.resultSeq)
      }
    }
    const ownAbsHit = activities.some(a => a.kind === 'exploration' && a.activity === 'read' && a.result === 'local_content_found')
    assert.equal(ownAbsHit, false, 'ABS own-path read must never emit local_content_found')
    const outsideWriteHit = activities.some(a => a.kind === 'exploration' && a.activity === 'write' && a.result === 'unverified_activity')
    assert.equal(outsideWriteHit, true, 'outside write must be unverified_activity')
    const webTextEvents = activities.filter(a => a.kind === 'exploration' && a.activity === 'web_search' && a.sources > 0)
    assert.ok(webTextEvents.every(e => e.sources === 1), 'deduplicated http(s) URL extraction must ignore file:// and trailing punct')

    // Check close() reverse unsubscribe order & post-close silence
    const countBeforeClose = activities.length
    host.close()
    assert.deepEqual(bus.unsubOrder, ['turn/end', 'tool/result', 'tool/call', 'message', 'turn/start'])
    assert.equal(bus.listenerTotal(), 0)
    assert.equal((await host.environment()).ownerSession.reason, 'host-closed')
    assert.equal((await host.surfaceAction({ text: 'x', intent: 'browse', selectionId: 's' })).reason, 'host-closed')
    bus.emit('tool/call', { id: 'after', name: 'web_search', arguments: '{}' })
    assert.equal(activities.length, countBeforeClose)
    host.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('P7-P8 abs-page: script breakout immunity, XSS escaping, prototype safety & finite scaleX', async () => {
  const rng = mulberry32(0xb70002)
  const evilPayloads = [
    '</script><script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg onload=alert(1)>',
    '" onclick="alert(1)',
    'a&b<c>d"e\'f',
    '__proto__',
    'constructor',
    'toString',
  ]
  for (let i = 0; i < 40; i += 1) {
    const html = absPageHtml({
      routes: { abs: pick(rng, evilPayloads), absActivities: pick(rng, evilPayloads) },
      actionViews: { ...ABS_ACTION_VIEWS, evil: { label: pick(rng, evilPayloads) } },
    })
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    assert.equal(scripts.length, 1, 'must contain exactly one inline <script> block')
    assert.doesNotThrow(() => new vm.Script(scripts[0][1]), 'inline script must parse cleanly')
  }

  // Execute inline script in fake DOM with adversarial API responses
  const html = absPageHtml({ routes: ROUTES, actionViews: ABS_ACTION_VIEWS })
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const dom = makeFakeAbsDom()
  const absPayload = {
    ok: true,
    environment: { ownerSession: { available: false, reason: '<img src=x onerror=alert(1)>' } },
    state: {
      mode: 'shadow',
      clockView: { timeScale: 1, realNow: Date.now(), paused: false, rest: { enabled: true, start: '23:00', end: '08:00' } },
      drives: { social: { satisfaction: Number.NaN, setpoint: 0.8 } },
      actionSignals: [{ intent: 'study', label: '<svg onload=1>', basis: '" onfocus=1', value: Number.POSITIVE_INFINITY, min: 0.5, score: 0.7, ready: true }],
      changeLedger: [{ driveId: 'social', reason: 'natural_decay', before: 0.5, after: 0.4, delta: -0.1, timeScale: '<script>boom</script>', realAt: Date.now() }],
    },
    records: [{ type: '<b>t</b>', reason: '<i>r</i>', intent: 'toString', dispatchStatus: '<img src=x>', realAt: Date.now() }],
  }
  const actPayload = {
    ok: true,
    summary: { totalWakes: 1, verified: 0, failed: 0 },
    episodes: [
      { id: '" onclick="x', actionSelection: { intent: 'toString', score: 0.5, dispatchStatus: 'enqueued' }, mode: 'shadow', cause: 'manual', outcome: 'unknown', wakeAt: Date.now(), annotations: [] },
      { id: 'c2', actionSelection: { intent: 'constructor' }, mode: 'active', cause: 'timer', outcome: 'verified', wakeAt: Date.now(), annotations: ['interesting'] },
    ],
  }
  const sandbox = {
    Intl, Date, Math, Number, String, Array, Object, JSON, Error, Promise, URL, Blob: class Blob {},
    encodeURIComponent, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1,
    document: dom.document,
    fetch: async url => makeJsonRes(200, url.includes('activities') ? actPayload : absPayload),
  }
  sandbox.window = sandbox
  vm.runInNewContext(script, sandbox)
  await flushMicrotasks(20)

  const envHtml = dom.ensure('abs-env-pill').innerHTML
  assert.doesNotMatch(envHtml, /<img\b/i, 'owner.reason must be HTML-escaped')
  assert.ok(envHtml.includes('&lt;img src=x onerror=alert(1)&gt;'))

  const ledgerHtml = dom.ensure('abs-ledger-list').innerHTML
  assert.doesNotMatch(ledgerHtml, /<script\b/i, 'ledger.timeScale must be HTML-escaped')
  assert.ok(ledgerHtml.includes('&lt;script&gt;boom&lt;/script&gt;'))

  const metricsHtml = dom.ensure('abs-metrics').innerHTML
  assert.doesNotMatch(metricsHtml, /<svg\b/i, 'action signal label must be HTML-escaped')
  assert.doesNotMatch(metricsHtml, /scaleX\((?:NaN|Infinity|-Infinity)\)/, 'scaleX must always be finite')

  const auditHtml = dom.ensure('abs-audit-list').innerHTML
  assert.doesNotMatch(auditHtml, /<[bi]\b|<img\b/i, 'audit fields must be HTML-escaped')

  const actHtml = dom.ensure('abs-activity-list').innerHTML
  assert.ok(actHtml.includes('<strong>toString</strong>'), 'prototype intent must fall back to literal string')
  assert.ok(actHtml.includes('<strong>constructor</strong>'), 'prototype intent must fall back to literal string')
  assert.doesNotMatch(actHtml, /" onclick="x/, 'activity id attribute must be escaped')

  // Delegated click with a target lacking closest() must not throw
  assert.doesNotThrow(() => dom.ensure('abs-activity-list').dispatch('click', { target: {} }))
})

test('P9-P12 modules/voice: sourcePolicy oracle, foreground FIFO/idempotency, sessionQuery & bundle route', async () => {
  const rng = mulberry32(0xb70003)
  const dir = mkdtempSync(join(tmpdir(), 'cf-b7-voice-mod-'))
  const registeredRoutes = new Map()
  const listeners = new Map()
  const entries = []
  let running = false
  let stopCalls = 0
  const emitRuntime = event => { for (const fn of [...(listeners.get(event) || [])]) fn() }
  const runtime = {
    sessionId: 'sess-oracle',
    routes: { register: ({ path, handler }) => { registeredRoutes.set(path, handler); return () => registeredRoutes.delete(path) } },
    isRunning: () => running,
    stop: () => { stopCalls += 1; running = false; emitRuntime('turn/end') },
    getEntries: () => entries,
    send: text => text,
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
  }
  const resources = {
    home: dir,
    routes: ROUTES,
    paths: {},
    limits: { voiceSourceBodyBytes: 65536, voiceSourceTextChars: 4000, voiceControlBodyBytes: 65536, voiceSynthesisBodyBytes: 65536, voiceTextChars: 4000, voicePreviewTextChars: 400 },
    getConfig: () => ({ voice: null }),
    updateConfig: async patch => patch,
    configRevision: () => 'c'.repeat(64),
  }
  const ctx = { connection: { requestRejection: () => undefined }, webServer: runtime.routes, logger: { warn() {}, error() {}, info() {} } }
  const mod = installVoiceModule(runtime, { resources, ctx, ready: Promise.resolve() })
  try {
    // P12: bundle route method gating
    const bundleHandler = registeredRoutes.get(DESKTOP.routes.voiceBundle)
    assert.ok(bundleHandler)
    const runReq = async method => {
      let status = 0, body = ''
      await bundleHandler({ method }, { writeHead: s => { status = s }, end: chunk => { body = chunk || '' } })
      return { status, body }
    }
    assert.equal((await runReq('POST')).status, 405)
    assert.equal((await runReq('DELETE')).status, 405)
    const headRes = await runReq('HEAD')
    assert.equal(headRes.status, 200)
    assert.equal(headRes.body, '')
    const getRes = await runReq('GET')
    assert.equal(getRes.status, 200)
    assert.ok(getRes.body.includes('ChonkyFishVoiceBundle'))

    // Acquire lease for HTTP-level sourcePolicy / foreground oracle checks
    const post = async (path, payload) => {
      const handler = registeredRoutes.get(path)
      const buf = Buffer.from(JSON.stringify(payload))
      const req = Object.assign(Readable.from([buf]), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(buf.length) },
      })
      let status = 0, text = ''
      await handler(req, { writeHead: s => { status = s }, end: chunk => { text = chunk || '' } })
      return { status, json: JSON.parse(text) }
    }
    const ref = { runtimeId: 'rt-1', conversationId: 'sess-oracle', bindingRevision: 'ep-1' }
    const capsHandler = registeredRoutes.get(ROUTES.voiceCapabilities)
    let capsText = ''
    await capsHandler({ method: 'GET' }, { writeHead() {}, end: c => { capsText = c } })
    const svcGen = JSON.parse(capsText).ownership.serviceGeneration
    const acq = await post(ROUTES.voiceCalls, { action: 'acquire', callId: 'c1', ownerId: 'o1', conversationRef: ref })
    assert.equal(acq.status, 200)
    const lease = { callId: 'c1', ownerId: 'o1', serviceGeneration: svcGen, leaseGeneration: acq.json.data.leaseGeneration, conversationRef: ref }

    // P9: sourcePolicy oracle (register duplicate / conflict / release / capacity 512)
    const oracleReg = new Map()
    for (let i = 0; i < 512; i += 1) {
      const text = `speech-${i}`
      const res = await post(ROUTES.voiceSources, { ...lease, inputId: `i-${i}`, submissionId: `s-${i}`, text })
      assert.equal(res.status, 200)
      oracleReg.set(`s-${i}`, { inputId: `i-${i}`, digest: sha256(text) })
    }
    // Capacity full rejects 513th
    const capFail = await post(ROUTES.voiceSources, { ...lease, inputId: 'i-512', submissionId: 's-512', text: 'overflow' })
    assert.equal(capFail.status, 409)
    assert.equal(capFail.json.error.code, 'VOICE_SOURCE_CAPACITY')
    // Idempotent duplicate
    const dup = await post(ROUTES.voiceSources, { ...lease, inputId: 'i-0', submissionId: 's-0', text: 'speech-0' })
    assert.equal(dup.status, 200)
    assert.equal(dup.json.data.duplicate, true)
    // Conflict on text mismatch
    const conflict = await post(ROUTES.voiceSources, { ...lease, inputId: 'i-0', submissionId: 's-0', text: 'changed' })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.json.error.code, 'VOICE_SOURCE_CONFLICT')
    // Release frees slot
    const rel = await post(ROUTES.voiceSources, { ...lease, action: 'release', submissionId: 's-0' })
    assert.equal(rel.status, 200)
    const afterRel = await post(ROUTES.voiceSources, { ...lease, inputId: 'i-512', submissionId: 's-512', text: 'now fits' })
    assert.equal(afterRel.status, 200)

    // P10: foreground FIFO-512 eviction + idempotent replay + conflict oracle
    const fgOracle = new Map()
    let expectedStopCalls = 0
    for (let i = 0; i < 530; i += 1) {
      running = true
      emitRuntime('turn/start')
      const insp = await post(ROUTES.voiceForeground, { ...lease, action: 'inspect' })
      assert.equal(insp.json.data.available, true)
      const intId = `int-${i}`
      const payload = {
        ...lease, action: 'interrupt', interruptionId: intId,
        expected: insp.json.data.expected, acceptedInputId: `ai-${i}`, acceptedSubmissionId: `as-${i}`,
      }
      const res = await post(ROUTES.voiceForeground, payload)
      assert.deepEqual(res.json.data, { status: 'applied', interruptionId: intId })
      expectedStopCalls += 1
      fgOracle.set(intId, { expected: insp.json.data.expected, result: res.json.data })
      if (fgOracle.size > 512) fgOracle.delete(fgOracle.keys().next().value)

      // Idempotent replay with same fingerprint
      const replay = await post(ROUTES.voiceForeground, payload)
      assert.deepEqual(replay.json.data, { status: 'applied', interruptionId: intId })
      // Conflict with different acceptedInputId
      const conf = await post(ROUTES.voiceForeground, { ...payload, acceptedInputId: 'other' })
      assert.equal(conf.json.data.reason, 'conflict')
    }
    assert.equal(stopCalls, expectedStopCalls)
    // Oldest evicted receipt (int-0) is not-found; newest (int-529) is still found
    const oldQ = await post(ROUTES.voiceForeground, { serviceGeneration: svcGen, conversationRef: ref, action: 'query', interruptionId: 'int-0' })
    assert.equal(oldQ.json.data.reason, 'not-found')
    const newQ = await post(ROUTES.voiceForeground, { serviceGeneration: svcGen, conversationRef: ref, action: 'query', interruptionId: 'int-529' })
    assert.equal(newQ.json.data.status, 'applied')

    // P11: sessionQuery visible assistant projection via entries + random noise
    for (let i = 0; i < 20; i += 1) {
      entries.push(pick(rng, [
        { role: 'user', visible: true, content: 'u' },
        { role: 'assistant', visible: false, content: 'hidden' },
        { role: 'assistant', visible: true, error: 'boom', content: 'err' },
        { role: 'assistant', visible: true, tool_calls: [{}], content: 'tool' },
        { role: 'assistant', visible: true, content: `hello-${i}` },
      ]))
    }
    assert.equal(mod.isConversationActive('sess-oracle'), true)
    assert.equal(mod.isConversationActive('other'), false)
  } finally {
    mod.close()
    mod.close()
    assert.equal(listeners.get('reset')?.size || 0, 0)
    assert.equal(listeners.get('turn/start')?.size || 0, 0)
    assert.equal(listeners.get('turn/end')?.size || 0, 0)
    assert.equal(registeredRoutes.size, 0)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P13 voice-bundle: esbuild entrypoints, cache equivalence & isolated browser sandbox load', () => {
  const fresh = buildVoiceBundle({ refresh: true })
  const cached = buildVoiceBundle({ refresh: false })
  assert.equal(fresh, cached)
  const sandbox = {
    console, setTimeout, clearTimeout, URL, URLSearchParams, Promise, Error, Set, Map, Array, Object, JSON, Math, Date, RegExp, Number, String, Boolean,
    AbortController, TextEncoder, TextDecoder,
    location: { href: 'http://127.0.0.1:1/page?view=chat' },
    fetch: () => Promise.resolve({ ok: true, json: async () => ({ ok: true }) }),
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.runInNewContext(fresh, sandbox, { filename: 'voice-bundle.js' })
  assert.equal(typeof sandbox.ChonkyFishVoiceBundle?.createDesktopVoiceController, 'function')
  assert.equal(typeof sandbox.ChonkyFishVoiceBundle?.createVoiceComposerControl, 'function')
})

test('P14-P15 native-bridge: LIFO/out-of-order WebKit chain, backpressure 64, timeouts, silence clamp & dispose', async () => {
  // P14: nested WebKit handler preservation
  const baseCalls = []
  const baseHandler = data => baseCalls.push(data)
  const wkWin = {
    __chonkyfishNativeVoiceEvent: baseHandler,
    webkit: { messageHandlers: { companionVoice: { postMessage() {} } } },
  }
  const b1 = createNativeVoiceBridge({ windowRef: wkWin })
  const b2 = createNativeVoiceBridge({ windowRef: wkWin })
  wkWin.__chonkyfishNativeVoiceEvent({ type: 'unrelated', ok: true })
  assert.equal(baseCalls.length, 1)
  b1.dispose()
  assert.notEqual(wkWin.__chonkyfishNativeVoiceEvent, baseHandler, 'out-of-order dispose must not clobber newer bridge')
  b2.dispose()
  assert.notEqual(wkWin.__chonkyfishNativeVoiceEvent, baseHandler, 'LIFO snapshot remains intact')

  const wkWinLifo = {
    __chonkyfishNativeVoiceEvent: baseHandler,
    webkit: { messageHandlers: { companionVoice: { postMessage() {} } } },
  }
  const l1 = createNativeVoiceBridge({ windowRef: wkWinLifo })
  const l2 = createNativeVoiceBridge({ windowRef: wkWinLifo })
  l2.dispose()
  l1.dispose()
  assert.equal(wkWinLifo.__chonkyfishNativeVoiceEvent, baseHandler, 'LIFO dispose restores original handler')

  // P15: MAX_PENDING_EVENTS=64, endSilenceMs clamp, timeout, late reply ack suppression & dispose
  const posted = []
  const wvListeners = new Set()
  const scheduler = makeFakeTimerScheduler()
  const wvBridge = createNativeVoiceBridge({
    windowRef: {
      chrome: {
        webview: {
          postMessage: msg => posted.push(msg),
          addEventListener: (t, fn) => { if (t === 'message') wvListeners.add(fn) },
          removeEventListener: (t, fn) => { if (t === 'message') wvListeners.delete(fn) },
        },
      },
    },
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
  })
  const broadcasted = []
  wvBridge.subscribe(e => broadcasted.push(e))

  // Silence clamp
  const startBadSilence = wvBridge.start({ callId: 'c-s', endSilenceMs: 999 })
  assert.equal(posted[0].endSilenceMs, 1200)
  for (const fn of wvListeners) fn({ data: { type: 'companion.voice', event: 'started', requestId: posted[0].requestId, ok: true } })
  await startBadSilence
  assert.equal(broadcasted.length, 0, 'request-scoped started ack must not duplicate-broadcast')

  // Request-scoped stop ack must not duplicate-broadcast; unsolicited stopped must broadcast
  const stopReq = wvBridge.stop({ callId: 'c-s' })
  const stopMsg = posted.at(-1)
  assert.equal(stopMsg.action, 'stop')
  for (const fn of wvListeners) fn({ data: { type: 'companion.voice', event: 'stopped', requestId: stopMsg.requestId, callId: 'c-s', ok: true } })
  await stopReq
  assert.equal(broadcasted.length, 0, 'request-scoped stopped ack must not duplicate-broadcast')
  for (const fn of wvListeners) fn({ data: { type: 'companion.voice', event: 'stopped', callId: 'c-s' } })
  assert.equal(broadcasted.length, 1, 'unsolicited stopped event must broadcast')
  broadcasted.length = 0

  // Fill pending to 64
  const pendingStarts = []
  for (let i = 0; i < 64; i += 1) pendingStarts.push(wvBridge.start({ callId: `c-${i}`, endSilenceMs: 800 }))
  await assert.rejects(() => wvBridge.start({ callId: 'overflow' }), err => err.code === 'VOICE_BUSY')

  // Timeout one request and verify late reply does not throw or leak
  const firstTimerId = scheduler.timers.keys().next().value
  scheduler.fire(firstTimerId)
  await assert.rejects(() => pendingStarts[0], err => err.code === 'VOICE_BRIDGE_TIMEOUT')
  for (const fn of wvListeners) fn({ data: { type: 'companion.voice', event: 'status', requestId: posted[1].requestId, ok: true } })
  assert.equal(broadcasted.length, 0)

  // Dispose rejects all remaining 63 requests & cancels all timers
  wvBridge.dispose()
  assert.equal(scheduler.timers.size, 0)
  assert.equal(wvListeners.size, 0)
  for (let i = 1; i < 64; i += 1) {
    await assert.rejects(() => pendingStarts[i], err => err.code === 'VOICE_CONTROLLER_DISPOSED')
  }
  assert.deepEqual(await wvBridge.stop({ callId: 'after-dispose' }), { ok: true })
  wvBridge.dispose()
})

test('P16 native-speech: single stop on cancel, cross-call isolation, gating & one-shot transcribe', async () => {
  const rng = mulberry32(0xb70004)
  const stopCounts = new Map()
  const startedIds = []
  const listeners = new Set()
  const pendingStarts = new Map()
  const mockBridge = {
    available: true,
    kind: 'mock',
    inspect: async () => ({ available: true, language: 'zh-CN', backend: 'mock' }),
    start({ callId }) {
      startedIds.push(callId)
      const d = deferred()
      pendingStarts.set(callId, d)
      return d.promise
    },
    async stop({ callId }) {
      stopCounts.set(callId, (stopCounts.get(callId) || 0) + 1)
      return { ok: true }
    },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    emit: ev => { for (const fn of [...listeners]) fn(ev) },
  }
  const audio = createMemoryAudioStore()
  const adapter = createNativeSpeechAdapter({ bridge: mockBridge, audio, endSilenceMs: 1200 })

  // Cancelled start(A) must call bridge.stop(nativeA) ONCE, not twice
  const acA = new AbortController()
  const startA = adapter.capture.start({ callRef: { callId: 'call-A' }, operation: { signal: acA.signal } })
  await flushMicrotasks()
  const nativeA = startedIds[0]
  assert.ok(nativeA && nativeA !== 'call-A' && nativeA.startsWith('call-A:'))
  acA.abort()
  pendingStarts.get(nativeA).resolve({ ok: true, language: 'zh-CN' })
  await assert.rejects(() => startA, err => err.code === 'VOICE_START_CANCELLED')
  assert.equal(stopCounts.get(nativeA), 1, 'cancelled start must stop nativeA exactly once')

  // Cross-call: B starts; stale A/bare/missing-callId events ignored; gate isolates native segments
  const eventsB = []
  const startB = adapter.capture.start({ callRef: { callId: 'call-B' }, onEvent: e => eventsB.push(e) })
  await flushMicrotasks()
  const nativeB1 = startedIds[1]
  assert.ok(nativeB1 && nativeB1 !== 'call-B' && nativeB1 !== nativeA)
  pendingStarts.get(nativeB1).resolve({ ok: true, language: 'zh-CN' })
  await startB
  for (let i = 0; i < 30; i += 1) {
    const ev = pick(rng, ['speech-start', 'partial', 'utterance', 'speech-end', 'error', 'stopped'])
    mockBridge.emit({ event: ev, callId: pick(rng, ['call-A', nativeA, 'call-B', undefined]), text: 'stale' })
  }
  assert.equal(eventsB.length, 0, 'stale/bare/missing-callId events must not affect call-B')

  await adapter.capture.gate(true)
  assert.equal(stopCounts.get(nativeB1), 1, 'gate(true) must stop active native segment')
  for (const ev of ['speech-start', 'partial', 'utterance', 'speech-end', 'error', 'stopped']) {
    mockBridge.emit({ event: ev, callId: nativeB1, text: 'gated-out' })
  }
  assert.equal(eventsB.length, 0, 'gated capture must suppress all events including error/stopped')

  const resumeB = adapter.capture.gate(false)
  await flushMicrotasks()
  const nativeB2 = startedIds[2]
  assert.ok(nativeB2 && nativeB2 !== nativeB1 && nativeB2 !== 'call-B')
  pendingStarts.get(nativeB2).resolve({ ok: true, language: 'zh-CN' })
  await resumeB
  for (const ev of ['speech-start', 'partial', 'utterance', 'speech-end', 'error', 'stopped']) {
    mockBridge.emit({ event: ev, callId: nativeB1, text: 'late-from-b1' })
  }
  assert.equal(eventsB.length, 0, 'late nativeB1 events must be ignored after nativeB2 resumes')

  mockBridge.emit({ event: 'utterance', callId: nativeB2, text: 'hello world' })
  const endEvent = eventsB.find(e => e.type === 'speech-end')
  assert.ok(endEvent)
  const clip = adapter.capture.cut({ startSample: 16000, endSample: endEvent.sampleIndex })
  assert.deepEqual(await adapter.recognition.transcribe(clip), { text: 'hello world' })
  assert.deepEqual(await adapter.recognition.transcribe(clip), { text: '' }, 'transcribe must consume clip text once')
  audio.release(clip)

  await assert.rejects(async () => adapter.capture.cut({ startSample: 200, endSample: 100 }), err => err.code === 'VOICE_CAPTURE_RANGE')
  await adapter.capture.stop('call-B')
  assert.equal(stopCounts.get(nativeB2), 1, 'logical stop(call-B) must stop nativeB2 once')
})

test('P16b native-speech: gate stop/start ordering, race cancellation, long ID cap, stopped guard & failure paths', async () => {
  const rng = mulberry32(0xb70008)
  const events = []
  const opLog = []
  const listeners = new Set()
  const pendingStarts = new Map()
  const pendingStops = new Map()
  let rejectStop = false
  let rejectStart = false
  const bridge = {
    available: true,
    kind: 'mock',
    inspect: async () => ({ available: true, language: 'zh-CN', backend: 'mock' }),
    start({ callId }) {
      opLog.push({ op: 'start', callId })
      assert.ok(callId.length <= 128, `native callId must stay <= 128 chars: ${callId.length}`)
      const d = deferred()
      pendingStarts.set(callId, d)
      if (rejectStart) {
        rejectStart = false
        d.reject(Object.assign(new Error('start boom'), { code: 'VOICE_MIC_UNAVAILABLE' }))
      }
      return d.promise
    },
    stop({ callId }) {
      opLog.push({ op: 'stop', callId })
      const d = deferred()
      pendingStops.set(callId, d)
      if (rejectStop) {
        rejectStop = false
        d.reject(new Error('stop boom'))
      }
      return d.promise
    },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    emit: ev => { for (const fn of [...listeners]) fn(ev) },
  }
  const adapter = createNativeSpeechAdapter({ bridge, audio: createMemoryAudioStore(), endSilenceMs: 1200 })

  // gate(true)->gate(false) when never started (e.g. inputEnabled=false) must never start bridge
  await adapter.capture.gate(true)
  await adapter.capture.gate(false)
  assert.equal(opLog.length, 0)

  // Long logical callId (>128 chars) still produces unique native IDs <= 128 chars
  const longCallId = 'c'.repeat(200)
  const s1 = adapter.capture.start({ callRef: { callId: longCallId }, onEvent: e => events.push(e) })
  await flushMicrotasks()
  const id1 = opLog.at(-1).callId
  pendingStarts.get(id1).resolve({ ok: true, language: 'zh-CN' })
  await s1

  // Rapid gate(true)->gate(false)->gate(true) while stop(id1) is pending must NOT start id2
  const gTrue1 = adapter.capture.gate(true)
  bridge.emit({ event: 'utterance', callId: id1, text: 'dropped-during-stop' })
  assert.equal(events.length, 0)
  const gFalse1 = adapter.capture.gate(false)
  await flushMicrotasks()
  assert.equal(opLog.filter(x => x.op === 'start').length, 1, 'gate(false) must wait for pending stop before start')
  const gTrue2 = adapter.capture.gate(true)
  pendingStops.get(id1).resolve({ ok: true })
  await Promise.all([gTrue1, gFalse1, gTrue2])
  assert.equal(opLog.filter(x => x.op === 'start').length, 1, 'superseded gate(false) must not start bridge')

  // Normal resume after stop creates a distinct id2; randomized stale events never leak
  const gFalse2 = adapter.capture.gate(false)
  await flushMicrotasks()
  const id2 = opLog.at(-1).callId
  assert.notEqual(id2, id1)
  pendingStarts.get(id2).resolve({ ok: true, language: 'zh-CN' })
  await gFalse2

  const seenIds = new Set([id1, id2])
  let activeId = id2
  const staleIds = [id1, longCallId, undefined]
  for (let i = 0; i < 40; i += 1) {
    if (rng() < 0.35) {
      const prevId = activeId
      staleIds.push(prevId)
      const gt = adapter.capture.gate(true)
      pendingStops.get(prevId).resolve({ ok: true })
      await gt
      const gf = adapter.capture.gate(false)
      await flushMicrotasks()
      activeId = opLog.at(-1).callId
      assert.equal(seenIds.has(activeId), false, 'every native segment ID must be unique')
      seenIds.add(activeId)
      pendingStarts.get(activeId).resolve({ ok: true, language: 'zh-CN' })
      await gf
    }
    bridge.emit({
      event: pick(rng, ['speech-start', 'partial', 'utterance', 'speech-end', 'error', 'stopped']),
      callId: pick(rng, staleIds),
      text: `stale-${i}`,
    })
  }
  assert.equal(events.length, 0, 'no stale event may leak across randomized gate rotations')

  // bridge.stop rejection on gate(true) still isolates old segment and permits next segment
  rejectStop = true
  const prevBeforeReject = activeId
  await adapter.capture.gate(true)
  bridge.emit({ event: 'utterance', callId: prevBeforeReject, text: 'after-stop-reject' })
  assert.equal(events.length, 0)
  const resumeAfterStopReject = adapter.capture.gate(false)
  await flushMicrotasks()
  const afterRejectId = opLog.at(-1).callId
  pendingStarts.get(afterRejectId).resolve({ ok: true, language: 'zh-CN' })
  await resumeAfterStopReject

  // stop() during pending gate(false) start stops the late-started segment once and never revives
  const gtStop = adapter.capture.gate(true)
  pendingStops.get(afterRejectId).resolve({ ok: true })
  await gtStop
  const gfRace = adapter.capture.gate(false)
  await flushMicrotasks()
  const raceId = opLog.at(-1).callId
  const stopCall = adapter.capture.stop(longCallId)
  pendingStops.get(raceId).resolve({ ok: true })
  await stopCall
  pendingStarts.get(raceId).resolve({ ok: true, language: 'zh-CN' })
  await gfRace
  assert.equal(opLog.filter(x => x.op === 'stop' && x.callId === raceId).length, 1)
  bridge.emit({ event: 'utterance', callId: raceId, text: 'after-stop' })
  assert.equal(events.length, 0)

  // gate(false) after stop must not restart bridge
  const startsBeforeStoppedGate = opLog.filter(x => x.op === 'start').length
  await adapter.capture.gate(true)
  await adapter.capture.gate(false)
  assert.equal(opLog.filter(x => x.op === 'start').length, startsBeforeStoppedGate)

  // gate(false) start rejection emits error event and resolves cleanly (does not leave capture stuck)
  const sErr = adapter.capture.start({ callRef: { callId: 'call-err' }, onEvent: e => events.push(e) })
  await flushMicrotasks()
  const errId1 = opLog.at(-1).callId
  pendingStarts.get(errId1).resolve({ ok: true, language: 'zh-CN' })
  await sErr
  const gtErr = adapter.capture.gate(true)
  pendingStops.get(errId1).resolve({ ok: true })
  await gtErr
  rejectStart = true
  const gfErr = adapter.capture.gate(false)
  await flushMicrotasks()
  const errId2 = opLog.at(-1).callId
  pendingStops.get(errId2).resolve({ ok: true })
  await gfErr
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'error')
  assert.equal(events[0].error.code, 'VOICE_MIC_UNAVAILABLE')
})

test('P17-P18 conversation: baseline, surfaceRevision=seq+1, echo/typed, cancellation & re-retain cleanup', async () => {
  const rng = mulberry32(0xb70005)
  const chat = makeFakeChatHarness({
    sessionId: 's-conv',
    epoch: 'e-1',
    initialMessages: [{ id: 'hist-0', role: 'fish', text: 'old', sourceRef: { sessionId: 's-conv', seq: 0 } }],
  })
  const released = []
  const conv = createDesktopConversation({
    chat,
    foreground: { inspect: async () => ({ available: false }), interrupt: async () => ({ status: 'unavailable' }) },
    registerVoiceSource: async () => ({ registered: true }),
    releaseVoiceSource: async ({ submissionId }) => { released.push(submissionId); return { released: true } },
  })
  const ref = { runtimeId: 'rt', conversationId: 's-conv', bindingRevision: 'e-1' }
  const batches = []
  await conv.retain(ref, { scopeId: 'sc-1' })
  await conv.follow(ref, { scopeId: 'sc-1', onBatch: b => batches.push(b) })
  // Re-retaining same scopeId disposes old follow listener cleanly
  const beforeReRetain = chat.listenerCount()
  await conv.retain(ref, { scopeId: 'sc-1' })
  assert.equal(beforeReRetain, 1)
  assert.equal(chat.listenerCount(), 0, 're-retaining same scopeId must dispose previous record listener')
  batches.length = 0
  await conv.follow(ref, { scopeId: 'sc-1', onBatch: b => batches.push(b) })

  // History never replayed
  assert.equal(batches.flatMap(b => b.events).length, 0)

  // Random valid/invalid fish replies & seq=0 surfaceRevision invariant
  chat.push({ id: 'u-typed', role: 'user', text: 'typed hello' }, true)
  chat.push({ id: 'f-stream', role: 'fish', text: 'draft', streaming: true, sourceRef: { sessionId: 's-conv', seq: 1 } }, true)
  chat.push({ id: 'f-bad-1', role: 'fish', text: 'bad', streaming: false, sourceRef: { sessionId: 'other', seq: 2 } }, true)
  chat.push({ id: 'f-bad-2', role: 'fish', text: 'bad', streaming: false, sourceRef: { sessionId: 's-conv', seq: -1 } }, true)
  chat.push({ id: 'f-bad-3', role: 'fish', text: 'bad', streaming: false, sourceRef: { sessionId: 's-conv', seq: 1.5 } }, true)
  chat.push({ id: 'f-ok', role: 'fish', text: 'final answer', streaming: false, sourceRef: { sessionId: 's-conv', seq: 5 } }, false)
  const emittedReplies = batches.flatMap(b => b.events).filter(e => e.type === 'reply.message')
  assert.equal(emittedReplies.length, 1)
  assert.equal(emittedReplies[0].surfaceRevision, 6)
  assert.equal(emittedReplies[0].text, 'final answer')

  // Prepare cancelled after registerVoiceSource releases source exactly once
  const acPrep = new AbortController()
  const regGate = deferred()
  const relPrep = []
  const convPrep = createDesktopConversation({
    chat,
    registerVoiceSource: async () => { await regGate.promise; return { registered: true } },
    releaseVoiceSource: async ({ submissionId }) => { relPrep.push(submissionId); return { released: true } },
  })
  await convPrep.retain(ref, { scopeId: 'sc-p' })
  const prepPromise = convPrep.prepareSubmission({ inputId: 'in-p', conversationRef: ref, text: 'hi', operation: { signal: acPrep.signal }, scopeId: 'sc-p' })
  await flushMicrotasks()
  acPrep.abort()
  regGate.resolve()
  await assert.rejects(() => prepPromise, err => err.code === 'VOICE_PREPARE_CANCELLED')
  assert.equal(relPrep.length, 1, 'cancelled prepare after registration must release source once')
  await convPrep.dispose()

  // Epoch=0 boundary & surfaceRevision=1 on seq=0
  const chatZero = makeFakeChatHarness({ sessionId: 's-zero', epoch: 0 })
  const convZero = createDesktopConversation({
    chat: chatZero,
    registerVoiceSource: async () => ({ registered: true }),
    releaseVoiceSource: async () => ({ released: true }),
  })
  const refZero = { runtimeId: 'rt', conversationId: 's-zero', bindingRevision: '0' }
  const zeroBatches = []
  await convZero.retain(refZero, { scopeId: 'sc-z' })
  await convZero.follow(refZero, { scopeId: 'sc-z', onBatch: b => zeroBatches.push(b) })
  const sub = await convZero.prepareSubmission({ inputId: 'in-0', conversationRef: refZero, text: 'voice zero', scopeId: 'sc-z' })
  const submitted = await convZero.submit({ inputId: 'in-0', submissionId: sub.submissionId, conversationRef: refZero, text: 'voice zero', scopeId: 'sc-z' })
  assert.equal(submitted.accepted, true)
  chatZero.push({ id: 'f-0', role: 'fish', text: 'first reply', streaming: false, sourceRef: { sessionId: 's-zero', seq: 0 } }, false)
  const zeroReplies = zeroBatches.flatMap(b => b.events).filter(e => e.type === 'reply.message')
  assert.equal(zeroReplies.length, 1)
  assert.equal(zeroReplies[0].surfaceRevision, 1, 'seq===0 must produce truthy surfaceRevision 1')
  // Confirm voice echo did not create a typed turn
  assert.equal(zeroBatches.flatMap(b => b.events).some(e => e.inputSource === 'typed'), false)

  // Randomized epoch switch invalidates target
  chatZero.reset(`e-${randInt(rng, 100, 999)}`)
  assert.equal(zeroBatches.at(-1).reset, true)
  assert.equal((await convZero.inspect(refZero)).reason, 'VOICE_TARGET_STALE')
  await convZero.dispose()
  await conv.dispose()
})

test('P19-P20 host: byte-split SSE oracle, validation, cancel strips conversationRef & double close', async () => {
  const rng = mulberry32(0xb70006)
  const audioBytes = new Uint8Array([0, 1, 2, 3, 255, 128])
  const b64 = Buffer.from(audioBytes).toString('base64')
  const sseText = `: keepalive\r\n\r\ndata: ${JSON.stringify({ type: 'audio', data: b64, format: { codec: 'wav', sampleRate: 16000, channels: 1 } })}\r\n\r\ndata: ${JSON.stringify({ type: 'complete', receipt: { ok: true } })}\n\n`
  const encoded = new TextEncoder().encode(sseText)

  // Split into random chunk sizes including 1-byte chunks
  const splits = [1, 2, 3, 5, 13]
  for (const step of splits) {
    const chunks = []
    for (let i = 0; i < encoded.length; i += step) chunks.push(encoded.subarray(i, i + step))
    let released = 0
    const host = createDesktopHostVoice({
      routes: ROUTES,
      fetcher: async url => {
        if (url === ROUTES.voiceCapabilities) return makeJsonRes(200, { ok: true, ownership: { serviceGeneration: 'sg-1', leaseMs: 15000 } })
        if (url === ROUTES.voiceCalls) return makeJsonRes(200, { ok: true, data: { serviceGeneration: 'sg-1', leaseGeneration: 'lg-1', expiresInMs: 15000 } })
        if (url === ROUTES.voiceSynthesis) return makeChunkedSseRes(chunks, { releaseSpy: () => { released += 1 } })
        return makeJsonRes(200, { ok: true, data: {} })
      },
    })
    const ref = { runtimeId: 'rt', conversationId: 's', bindingRevision: 'e' }
    await host.ownership.acquire({ callRef: { callId: 'c1' }, conversationRef: ref })
    const events = []
    for await (const ev of host.synthesizeReply({ source: { sessionId: 's', seq: 0 } })) events.push(ev)
    assert.equal(events.length, 2)
    assert.deepEqual(events[0].data, audioBytes)
    assert.equal(events[1].type, 'complete')
    assert.equal(released, 1)
    host.close()
  }

  // Cancel strips conversationRef, double close cancels once, previewBinding rejects prototype keys
  const cancels = []
  const fgCalls = []
  const host = createDesktopHostVoice({
    routes: ROUTES,
    fetcher: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null
      if (url === ROUTES.voiceCapabilities) return makeJsonRes(200, { ok: true, ownership: { serviceGeneration: 'sg-2', leaseMs: 15000 } })
      if (url === ROUTES.voiceCalls) return makeJsonRes(200, { ok: true, data: { serviceGeneration: 'sg-2', leaseGeneration: 'lg-2', expiresInMs: 15000 } })
      if (url === ROUTES.voiceCancel) { cancels.push(body); return makeJsonRes(200, { ok: true, data: { cancelled: true } }) }
      if (url === ROUTES.voiceForeground) {
        fgCalls.push(body)
        if (body.action === 'interrupt') return makeJsonRes(500, { ok: false, error: { code: 'BOOM' } })
        return makeJsonRes(200, { ok: true, data: { status: 'applied', interruptionId: body.interruptionId } })
      }
      if (url === ROUTES.voicePreview) return makeJsonRes(200, { ok: true, data: body })
      if (url === ROUTES.voiceSynthesis) {
        let count = 0
        const frame = new TextEncoder().encode(`data: ${JSON.stringify({ type: 'audio', data: b64, format: { codec: 'wav', sampleRate: 16000, channels: 1 } })}\n\n`)
        return makeChunkedSseRes([frame, frame], { cancelSpy: () => { count += 1; assert.equal(count, 1) } })
      }
      return makeJsonRes(404, { ok: false, error: { code: 'NOT_FOUND' } })
    },
  })
  const ref = { runtimeId: 'rt', conversationId: 's', bindingRevision: 'e' }
  await host.ownership.acquire({ callRef: { callId: 'c2' }, conversationRef: ref })
  const preview = await host.getVoicePreviewCatalog({ providerId: 'aliyun-qwen-tts', extraEvil: 123, constructor: 'bad' })
  assert.deepEqual(preview.binding, { providerId: 'aliyun-qwen-tts' })

  const fgRes = await host.foreground.interrupt({
    conversationRef: ref, interruptionId: 'i1', expected: { conversationTurnId: 't', responseId: 'r', stepId: 's' },
    acceptedInputId: 'a1', acceptedSubmissionId: 's1',
  })
  assert.equal(fgRes.status, 'applied')
  assert.equal(fgCalls.length, 2)
  assert.equal(fgCalls[1].action, 'query')
  assert.equal('leaseGeneration' in fgCalls[1], false, 'query fallback must omit lease fields')

  const gen = host.synthesizeReply({ source: { sessionId: 's', seq: randInt(rng, 0, 10) } })
  const first = await gen.next()
  assert.equal(first.value.type, 'audio')
  host.close()
  host.close()
  assert.equal(cancels.length, 1, 'double close must send cancel only once')
  assert.equal('conversationRef' in cancels[0], false, 'voiceCancel payload must omit conversationRef')
  await assert.rejects(() => gen.next(), err => err.code === 'TTS_CANCELLED')

  // Stream ending without complete throws VOICE_SYNTHESIS_INCOMPLETE and cancels/releases reader
  let incompleteCancelled = 0
  let incompleteReleased = 0
  const hostInc = createDesktopHostVoice({
    routes: ROUTES,
    fetcher: async url => {
      if (url === ROUTES.voiceCapabilities) return makeJsonRes(200, { ok: true, ownership: { serviceGeneration: 'sg-3', leaseMs: 15000 } })
      if (url === ROUTES.voiceCalls) return makeJsonRes(200, { ok: true, data: { serviceGeneration: 'sg-3', leaseGeneration: 'lg-3', expiresInMs: 15000 } })
      if (url === ROUTES.voiceSynthesis) {
        return makeChunkedSseRes(
          [new TextEncoder().encode(`data: ${JSON.stringify({ type: 'audio', data: b64, format: { codec: 'wav', sampleRate: 16000, channels: 1 } })}\n\n`)],
          { cancelSpy: () => { incompleteCancelled += 1 }, releaseSpy: () => { incompleteReleased += 1 } },
        )
      }
      return makeJsonRes(200, { ok: true, data: {} })
    },
  })
  await hostInc.ownership.acquire({ callRef: { callId: 'c3' }, conversationRef: ref })
  await assert.rejects(async () => {
    for await (const _ of hostInc.synthesizeReply({ source: { sessionId: 's', seq: 0 } })) { /* drain */ }
  }, err => err.code === 'VOICE_SYNTHESIS_INCOMPLETE')
  assert.equal(incompleteCancelled, 1)
  assert.equal(incompleteReleased, 1)
  hostInc.close()
})

test('P21 bootstrap: unbound continueCall, stale start never releases newer playback & dispose cleanup', async () => {
  const rng = mulberry32(0xb70007)
  let capsCall = 0
  let rejectCapsA
  const chat = makeFakeChatHarness({ epoch: 'e-1' })
  const playback = makeMockPlayback()
  const bridge = {
    available: true, kind: 'mock',
    inspect: async () => ({ available: true, language: 'zh-CN', backend: 'mock' }),
    start: async () => ({ ok: true, language: 'zh-CN', backend: 'mock' }),
    stop: async () => ({ ok: true }),
    subscribe: () => () => {},
    dispose() {},
  }
  const fetcher = async url => {
    if (url === ROUTES.voiceCapabilities) {
      capsCall += 1
      if (capsCall === 1) return new Promise((_, rej) => { rejectCapsA = rej })
      return makeJsonRes(200, {
        ok: true, contractVersion: 1,
        synthesis: { supported: true, providerId: 'windows-system-speech', voices: [] },
        ownership: { available: true, serviceGeneration: 'sg-boot', leaseMs: 15000 },
      })
    }
    if (url === ROUTES.voiceSettings) return makeJsonRes(200, { ok: true, data: { version: 1, tts: { providerId: 'windows-system-speech', voiceId: null, rate: 0, credentialRef: null, region: 'cn-beijing', workspaceId: '', modelId: 'qwen-audio-3.1-tts-flash' }, credentialConfigured: true, capabilities: {} } })
    if (url === ROUTES.config) return makeJsonRes(200, { ok: true, configRevision: 'a'.repeat(64), config: { voice: { version: 1, endSilenceMs: 1200, replyAudioEnabled: true, duplexPreference: 'speaker-duplex' } } })
    if (url === ROUTES.voiceCalls) return makeJsonRes(200, { ok: true, data: { serviceGeneration: 'sg-boot', leaseGeneration: `lg-${randInt(rng, 1, 999)}`, expiresInMs: 15000 } })
    return makeJsonRes(200, { ok: true, data: {} })
  }
  const ctrl = createDesktopVoiceController({ chat, routes: ROUTES, bridge, fetcher, playback })
  try {
    // Unbound destructured continueCall must reject cleanly with VOICE_TARGET_STALE, not TypeError
    const { continueCall } = ctrl
    await assert.rejects(() => continueCall(), err => err.code === 'VOICE_TARGET_STALE')

    // Start A stalls in capabilities; cancelStart; start B connects; late A rejection must not release B's playback
    const startA = ctrl.start()
    await flushMicrotasks()
    await ctrl.cancelStart()
    await ctrl.start()
    const releasesAfterB = playback.releaseCalls
    rejectCapsA(new Error('late A boom'))
    await assert.rejects(() => startA, err => err.code === 'VOICE_START_CANCELLED')
    assert.equal(playback.releaseCalls, releasesAfterB)
    assert.equal(ctrl.getSnapshot().call.status, 'connected')
    assert.equal(ctrl.starting(), false)
  } finally {
    await ctrl.dispose()
    await ctrl.dispose()
  }
})
