import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import {
  isHostPageReady,
  normalizeLocale,
  normalizeSurface,
  resolveWelcomePlan,
  welcomeCopy,
  workLaunchState,
} from '../algorithms/choreography.ts'
import {
  LEAP_MS,
  MOTION_STEP_MS,
  REVEAL_DELAY_MS,
  STAGE_HEIGHT,
  cloudDrift,
  cloudOverlap,
  footSpray,
  horizon,
  runnerTop,
  sunGlints,
  surfFrame,
  surfStage,
  wakeFoam,
  waveBands,
} from '../algorithms/surf.ts'
import { mountSurf } from '../surf.ts'
import { createWorkspace } from '../../work/workspace.ts'
import { buildWelcome } from '../build.mjs'
import { buildWorkPage } from '../../work/build.mjs'

const spec = { ...DESKTOP.welcome, maxElapsedMs: DESKTOP.plugins.startupTimeoutMs }

// 1. Surface & locale normalization
assert.equal(normalizeSurface('invalid'), 'companion')
assert.equal(normalizeLocale('en-US'), 'en')
assert.equal(normalizeLocale('zh-CN'), 'zh-CN')

// 2. Plan resolution (first launch, loading, handoff, reduced motion, inactive)
assert.deepEqual(resolveWelcomePlan(null, spec), { show: false })
assert.deepEqual(resolveWelcomePlan({ active: false, mode: 'first' }, spec), { show: false })

const firstPlan = resolveWelcomePlan({ active: true, mode: 'first', surface: 'companion', locale: 'zh-CN' }, spec)
assert.equal(firstPlan.show, true)
assert.equal(firstPlan.mode, 'first')
assert.equal(firstPlan.timings.minLoadingMs, 320)
assert.equal(firstPlan.timings.fadeOutMs, spec.fadeOutMs)
assert.equal(spec.minLoadingMs, 320)
assert.equal(spec.fadeOutMs, 180)
assert.ok(REVEAL_DELAY_MS >= 320 && REVEAL_DELAY_MS <= 360)

const reducedPlan = resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', locale: 'en' }, spec, { reducedMotion: true })
assert.equal(reducedPlan.reducedMotion, true)
assert.equal(reducedPlan.locale, 'en')
assert.equal(reducedPlan.timings.minLoadingMs, 140)
assert.equal(reducedPlan.timings.fadeOutMs, 120)

const handoffPlan = resolveWelcomePlan({ active: true, mode: 'handoff', surface: 'work' }, spec)
assert.equal(handoffPlan.mode, 'handoff')
assert.equal(handoffPlan.timings.minLoadingMs, 320)
assert.equal(spec.stride, 'stride.webp')
assert.equal(spec.motion, 'motion.json')
assert.equal(spec.handoffMs, 500)

// elapsedMs validation: finite, non-negative, capped; ignored for reduced / non-work / non-loading
for (const bad of [undefined, null, '500', -1, NaN, Infinity, -Infinity]) {
  assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: bad }, spec).elapsedMs, 0)
}
assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: -0 }, spec).elapsedMs, 0)
assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: 1234 }, spec).elapsedMs, 1234)
assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: spec.maxElapsedMs + 5000 }, spec).elapsedMs, spec.maxElapsedMs)
assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: 1234 }, { ...DESKTOP.welcome, maxElapsedMs: 1000 }).elapsedMs, 1000)
for (const badMax of [undefined, 0, -1, NaN, Infinity]) {
  assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: 1234 }, { ...DESKTOP.welcome, maxElapsedMs: badMax }).elapsedMs, 0)
}
assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: 1234 }, spec, { reducedMotion: true }).elapsedMs, 0)
assert.equal(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'companion', elapsedMs: 1234 }, spec).elapsedMs, 0)
assert.equal(resolveWelcomePlan({ active: true, mode: 'first', surface: 'work', elapsedMs: 1234 }, spec).elapsedMs, 0)
assert.equal(resolveWelcomePlan({ active: true, mode: 'handoff', surface: 'work', elapsedMs: 1234 }, spec).elapsedMs, 0)

// 3. Bilingual copy
const zhFirst = welcomeCopy('zh-CN', 'first', 'companion')
assert.match(zhFirst.title, /小鱼塘已就绪/)
const enLoading = welcomeCopy('en-US', 'loading', 'work')
assert.match(enLoading.title, /Preparing Workbench/)

// 4. Host page readiness checks
// Visible messages, the Add Project control and even a composer cannot
// stand in for the first successful workspace render.
const work = {
  body: { children: [{}] }, documentElement: { dataset: {} },
  getElementById: () => ({ hidden: false }),
}
const dataset = work.documentElement.dataset
assert.equal(isHostPageReady(work, 'work'), false)
const sent = []
const model = createWorkspace({
  prefix: 'launch', maxDraftChars: 1024, maxTitleChars: 80,
  initialSelection: { projectId: 'p', threadId: 't' },
  post: msg => sent.push(msg),
  changed: () => { dataset.workLaunch = workLaunchState(model.view()) },
})
model.action('snapshot')
assert.equal(dataset.workLaunch, 'loading')
model.retryInitialSnapshot()
assert.deepEqual(sent.map(msg => msg.type), ['snapshot', 'snapshot'])
const empty = { projects: [], threads: [] }
model.receive({ requestId: sent[0].requestId, ok: true, state: empty })
assert.equal(isHostPageReady(work, 'work'), false, 'superseded startup reply')
model.receive({ requestId: sent[1].requestId, ok: false, error: 'Unavailable' })
assert.equal(dataset.workLaunch, 'error')
assert.equal(isHostPageReady(work, 'work'), false)
model.action('snapshot')
model.receive({ requestId: sent[2].requestId, ok: true, state: {
  projects: [{ id: 'p' }], threads: [{ id: 't', projectId: 'p', status: 'idle', messages: [] }],
} })
assert.equal(model.view().thread.id, 't')
assert.equal(isHostPageReady(work, 'work'), true)
model.retryInitialSnapshot()
assert.equal(sent.length, 3)
model.receive({ type: 'disconnected' })
assert.equal(dataset.workLaunch, 'error')
model.action('snapshot')
model.receive({ requestId: sent[3].requestId, ok: true, state: empty })
assert.equal(model.view().project, undefined)
assert.equal(isHostPageReady(work, 'work'), true, 'empty project list is also a valid first render')

const loading = resolveWelcomePlan({ active: true, surface: 'work', mode: 'loading' }, spec)
for (const plan of [loading, handoffPlan, reducedPlan]) {
  const frame = (time, readyAt) => surfFrame(time, readyAt, plan.timings, plan.reducedMotion)
  const slow = spec.maxLoadingMs * 5
  assert.equal(frame(slow, null).finished, false)
  assert.equal(frame(slow, null).fade, 0)
  assert.equal(frame(0, 0).finished, false)
  assert.equal(frame(slow, slow).finished, false)
  assert.equal(frame(slow + 1000, slow).finished, true)
  assert.equal(frame(slow + 1000, null).finished, false)
  assert.equal(frame(slow, null).closeUp, plan.reducedMotion)
}
// The runner approaches for 1.3 seconds, then waits in the foreground
// until the workspace is ready. Each pair of steps uses eight drawings.
const waiting = t => surfFrame(t, null, loading.timings, false)
assert.equal(waiting(0).x, 0.3)
assert.equal(waiting(0).size, 165)
assert.equal(waiting(0).foot, 597)
assert.ok(waiting(650).size > waiting(0).size && waiting(650).size < waiting(1300).size)
assert.deepEqual(Array.from({ length: 9 }, (_, i) => waiting(i * 68).frame), [0, 1, 2, 3, 4, 5, 6, 7, 0])
assert.ok(footSpray(waiting(0))[0].x > 0 && footSpray(waiting(272))[0].x < 0)
for (const t of [1300, 6250, 78120, 3600000]) {
  const pose = waiting(t)
  assert.equal(pose.size, 485)
  assert.equal(pose.foot, 742)
  assert.equal(pose.closeUp, false)
  assert.ok(wakeFoam(pose).every(p => Number.isFinite(p.x + p.y) && p.radius >= 0 && p.opacity <= 1))
  assert.ok(sunGlints(1600, t).every(([x, y, r]) => x >= 0 && x <= 1600 && y > 0 && r > 0))
}
const readyAt = 5200
const leap = offset => surfFrame(readyAt + offset, readyAt, loading.timings, false)
assert.deepEqual(leap(0), waiting(readyAt))
assert.ok(leap(150).size > leap(0).size && !leap(150).closeUp)
assert.ok(leap(265).closeUp && leap(265).spray > 0.99)
assert.ok(leap(LEAP_MS).closeUp && leap(REVEAL_DELAY_MS).spray <= 1e-12 && leap(REVEAL_DELAY_MS).fade === 0)
assert.equal(leap(REVEAL_DELAY_MS + spec.fadeOutMs).finished, true)
// Track one cloud across multiple wraps. Each tile moves left at the same
// speed and its feathered edge always has a full tile underneath.
const period = 1600 - cloudOverlap
const travel = cloudDrift(0)[0] - cloudDrift(100)[0]
assert.ok(travel > 0)
for (let t = 0; t <= 70000; t += 100) {
  const tiles = cloudDrift(t)
  assert.ok(tiles[0] <= -cloudOverlap && tiles.at(-1) >= 0)
  for (const [i, x] of tiles.entries()) {
    if (i) assert.ok(Math.abs(x - tiles[i - 1] - period) < 1e-6)
    const cycles = (x + travel * t / 100) / period
    assert.ok(Math.abs(cycles - Math.round(cycles)) < 1e-6)
  }
}
assert.notEqual(waveBands(1000).at(-1).y, waveBands(0).at(-1).y)
for (const t of [0, 600, 1300, 4100, 12250, 3600000]) {
  const waves = waveBands(t)
  assert.equal(waves[0].y, 0)
  let bottom = 0
  for (const wave of waves) {
    assert.ok(wave.x <= 0 && wave.x + wave.width >= 1600)
    assert.ok(wave.y <= bottom && wave.height > 0)
    bottom = wave.y + wave.height
  }
  assert.ok(horizon.y + bottom >= 900)
}

for (const [width, height] of [[480, 980], [1366, 768], [3440, 1440]]) {
  const { span, art: [x, y, w, h] } = surfStage(width, height, 2)
  assert.ok(x <= 0 && x + w >= span && y <= 0 && y + h >= 900)
  assert.ok(x + w * 0.665 > 0 && x + w * 0.665 < span)
}

const mockCompHelloLoading = {
  readyState: 'complete',
  body: { textContent: '正在读取首次状态…', children: [{}] },
  getElementById: () => null,
  querySelector: () => null,
}
assert.equal(isHostPageReady(mockCompHelloLoading, 'companion'), false)

const mockCompReady = {
  readyState: 'complete',
  body: { textContent: '悄悄话', children: [{}] },
  getElementById: id => (id === 'chat-input' ? {} : null),
  querySelector: () => null,
}
assert.equal(isHostPageReady(mockCompReady, 'companion'), true)

// 5. Seeded timing invariants & minimal mountSurf lifecycle doubles
const makeRng = seed => () => {
  seed = (seed + 0x6d2b79f5) >>> 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const SEED = 0x5f3759df
const rng = makeRng(SEED)
for (let i = 0; i < 160; i += 1) {
  const mode = ['first', 'loading', 'handoff', 'invalid'][Math.floor(rng() * 4)]
  const reduced = rng() < 0.4
  const plan = resolveWelcomePlan({ active: true, mode, surface: 'work' }, spec, { reducedMotion: reduced })
  const delay = reduced ? 0 : REVEAL_DELAY_MS
  const ready = Math.floor(rng() * 6000)
  const anchor = Math.max(plan.timings.minLoadingMs, ready)
  const revealAt = anchor + delay
  const finishAt = revealAt + plan.timings.fadeOutMs
  assert.equal(plan.timings.minLoadingMs + delay + plan.timings.fadeOutMs, reduced ? 260 : 860, `seed=${SEED} i=${i}`)
  assert.equal(surfFrame(ready + 10000, null, plan.timings, reduced).finished, false)
  assert.equal(surfFrame(revealAt, ready, plan.timings, reduced).fade, 0)
  assert.equal(surfFrame(finishAt - 1, ready, plan.timings, reduced).finished, false)
  assert.equal(surfFrame(finishAt, ready, plan.timings, reduced).finished, true)
  if (!reduced) {
    assert.ok(surfFrame(anchor + 265, ready, plan.timings, false).spray > 0.99)
    assert.ok(surfFrame(revealAt, ready, plan.timings, false).closeUp)
    assert.ok(surfFrame(revealAt, ready, plan.timings, false).spray <= 1e-12)
  }
}

async function withSurf(plan, { ocean = null, layers = [], throwDraw = false, initialLaunch = 'loading' }, run) {
  let now = 0, idSeq = 1, retries = 0, finished = 0, painted = 0, launchCb, resizeCb
  const timers = new Map(), rafs = new Map(), imgs = [], draws = []
  const noop = () => {}
  const node = () => {
    const attrs = new Map(), cls = new Set(), ev = new Map()
    const el = {
      hidden: false, clientWidth: 1280, clientHeight: 720, width: 0, height: 0, children: [], dataset: {},
      set className(v) { cls.clear(); v.split(/\s+/).filter(Boolean).forEach(k => cls.add(k)) },
      classList: { contains: k => cls.has(k), toggle: (k, on) => (on ? cls.add(k) : cls.delete(k)) },
      setAttribute: (k, v) => { assert.notEqual(k.toLowerCase(), 'style'); attrs.set(k, String(v)) },
      getAttribute: k => attrs.get(k) ?? null,
      addEventListener: (t, fn) => ev.set(t, [...(ev.get(t) ?? []), fn]),
      dispatchEvent: e => (ev.get(e.type) ?? []).forEach(fn => fn(e)),
      append: (...xs) => el.children.push(...xs),
      getContext: () => {
        let tx = 0, ty = 0
        return new Proxy(
          {
            canvas: el,
            translate(x, y) { tx = x; ty = y },
            drawImage(img, sx, sy, _sw, _sh, _dx, dy, dw) {
              if (throwDraw) throw new Error('draw')
              if (img?.src === STRIDE) {
                const cell = img.naturalWidth / 4
                draws.push({ frame: (sy / cell) * 4 + sx / cell, x: tx, top: ty + dy, size: dw })
              }
            },
          },
          { get: (t, k) => (k in t ? t[k] : String(k).endsWith('Gradient') ? () => ({ addColorStop: noop }) : noop) },
        )
      },
    }
    return el
  }
  class Template {}
  class Img {
    constructor(init = { complete: false, naturalWidth: 0 }) {
      const el = node(); let settle, loaded = init.complete && init.naturalWidth > 0, failed = init.complete && init.naturalWidth === 0
      const p = new Promise((res, rej) => { settle = { res, rej } }); p.catch(noop)
      const rec = { el, src: '', get loaded() { return loaded }, get failed() { return failed },
        load() { loaded = true; el.complete = true; el.naturalWidth = 1600; el.dispatchEvent({ type: 'load' }) },
        resolve() { loaded = true; el.complete = true; el.naturalWidth = 1600; settle.res() },
        reject() { failed = true; el.complete = true; el.naturalWidth = 0; el.dispatchEvent({ type: 'error' }); settle.rej(new Error('decode')) } }
      el.complete = init.complete; el.naturalWidth = init.naturalWidth; el.decode = () => p
      Object.defineProperty(el, 'src', { get: () => rec.src, set: v => { rec.src = v; el.setAttribute('src', v) } })
      imgs.push(rec); return Object.setPrototypeOf(el, Img.prototype)
    }
  }
  const posterRec = ocean ? (new Img(ocean), imgs[0]) : null
  if (posterRec) { posterRec.el.hidden = true; posterRec.el.src = ocean.src }
  const tplImgs = layers.map(([name, src]) => Object.assign(node(), { dataset: { layer: name }, getAttribute: () => src }))
  const source = Object.setPrototypeOf(Object.assign(node(), { content: { querySelectorAll: () => tplImgs } }), Template.prototype)
  source.addEventListener('retry', () => { retries += 1 })
  const workspace = { inert: false }, docEl = { dataset: { workLaunch: initialLaunch } }
  const doc = { body: { children: [{}] }, documentElement: docEl, createElement: node,
    getElementById: id => (id === 'work-surf' ? source : id === 'work-ocean' ? posterRec?.el ?? null : null),
    querySelector: () => workspace }
  const shadow = { ownerDocument: doc, children: [], append(...xs) { this.children.push(...xs) } }
  const overrides = {
    Image: Img, HTMLImageElement: Img, HTMLTemplateElement: Template, Path2D: class {}, Event: class { constructor(type) { this.type = type } },
    MutationObserver: class { constructor(cb) { launchCb = cb } observe() {} disconnect() {} },
    ResizeObserver: class { constructor(cb) { resizeCb = cb } observe() {} disconnect() {} },
    window: { devicePixelRatio: 2 }, performance: { now: () => now },
    requestAnimationFrame: cb => { const id = idSeq++; rafs.set(id, cb); return id },
    cancelAnimationFrame: id => rafs.delete(id),
    setTimeout: (cb, ms) => { const id = idSeq++; timers.set(id, { cb, at: now + ms }); return id },
    clearTimeout: id => timers.delete(id),
  }
  const saved = Object.keys(overrides).map(k => [k, globalThis[k]])
  Object.assign(globalThis, overrides)
  const flush = () => new Promise(r => setImmediate(r))
  const step = (t, frameTime = t) => {
    for (const [id, e] of [...timers]) if (e.at <= t) { timers.delete(id); now = e.at; e.cb() }
    now = t; const pending = [...rafs.values()]; rafs.clear(); pending.forEach(cb => cb(frameTime))
  }
  const covered = c => {
    const posterOk = c.poster && !c.poster.hidden && posterRec?.loaded && !posterRec.failed
    assert.ok(c.canvas.classList.contains('fallback') || c.canvas.classList.contains('painted') || posterOk)
    if (c.canvas.classList.contains('fallback')) assert.equal(c.status.hidden, false, 'fallback must never be blank/textless')
    if (c.canvas.classList.contains('painted')) assert.ok(!c.canvas.classList.contains('fallback') && (!c.poster || c.poster.hidden))
  }
  try {
    mountSurf(shadow, plan, () => { finished += 1 }, () => { painted += 1 })
    const [poster, canvas, status] = shadow.children.length === 3 ? shadow.children : [null, ...shadow.children]
    await run({ poster, posterRec, canvas, status, retry: status.children[0], imgs, draws, workspace, flush, step, covered,
      setLaunch: s => { docEl.dataset.workLaunch = s; launchCb() }, resize: () => resizeCb(),
      get now() { return now }, get retries() { return retries }, get finished() { return finished }, get painted() { return painted } })
  } finally {
    for (const [key, value] of saved) globalThis[key] = value
  }
}

const OCEAN = 'data:image/webp;base64,O', STRIDE = 'data:image/webp;base64,S', REACH = 'data:image/webp;base64,R'
const READY_OCEAN = { src: OCEAN, complete: true, naturalWidth: 1600 }
const LOADING_OCEAN = { src: OCEAN, complete: false, naturalWidth: 0 }
const BROKEN_OCEAN = { src: OCEAN, complete: true, naturalWidth: 0 }
const TPL_LAYERS = [['stride', STRIDE], ['reach', REACH]]

// Auto-generated matrix: initial ocean state × reduced × ready-before-decode event order
for (const reduced of [false, true]) {
  const plan = reduced ? reducedPlan : loading
  for (const oceanState of [READY_OCEAN, LOADING_OCEAN, BROKEN_OCEAN, null]) {
    for (const readyFirst of [false, true]) {
      await withSurf(plan, { ocean: oceanState, layers: TPL_LAYERS, initialLaunch: readyFirst ? 'ready' : 'loading' }, async c => {
        const isLoaded = oceanState === READY_OCEAN
        assert.equal(c.canvas.classList.contains('fallback'), !isLoaded)
        assert.equal(c.status.hidden, isLoaded)
        assert.equal(c.retry.hidden, readyFirst || Boolean(oceanState && oceanState !== BROKEN_OCEAN))
        assert.equal(c.workspace.inert, true)
        c.covered(c)
        if (oceanState === LOADING_OCEAN) {
          c.posterRec.load(); assert.ok(!c.canvas.classList.contains('fallback') && !c.poster.hidden && c.status.hidden)
          c.covered(c)
        }
        if (oceanState !== BROKEN_OCEAN) c.imgs.forEach(i => i.resolve())
        await c.flush(); c.resize(); c.step(16)
        const expectPainted = oceanState !== BROKEN_OCEAN && (reduced || oceanState !== null)
        assert.equal(c.canvas.classList.contains('painted'), expectPainted)
        c.covered(c)
        if (!readyFirst) c.setLaunch('ready')
        const finishAt = reduced ? 260 : 860
        c.step(finishAt - 1); assert.equal(c.finished, 0)
        c.step(finishAt); assert.equal(c.finished, 1); assert.equal(c.workspace.inert, false)
      })
    }
  }
  // Missing reach must not claim painted or drop the loaded ocean poster.
  await withSurf(plan, { ocean: READY_OCEAN, layers: TPL_LAYERS.slice(0, 1) }, async c => {
    c.imgs.forEach(i => i.resolve()); await c.flush(); c.resize(); c.step(16)
    assert.equal(c.canvas.classList.contains('painted'), !reduced)
    c.setLaunch('ready'); c.step(reduced ? 16 : 650)
    assert.ok(!c.canvas.classList.contains('painted') && !c.poster.hidden && !c.canvas.classList.contains('fallback'))
    c.covered(c)
    c.setLaunch('loading'); c.step(1000); assert.equal(c.finished, 0)
    c.setLaunch('error'); assert.equal(c.finished, 1)
  })
}
await withSurf(loading, { ocean: LOADING_OCEAN, layers: TPL_LAYERS }, async c => {
  c.posterRec.reject(); await c.flush()
  assert.ok(c.canvas.classList.contains('fallback') && c.poster.hidden && !c.status.hidden && !c.retry.hidden)
  c.retry.onclick(); assert.equal(c.retries, 1)
  assert.ok(c.retry.hidden && !c.status.hidden); c.covered(c)
  c.step(spec.maxLoadingMs + 1); assert.ok(!c.status.hidden && !c.retry.hidden)
  c.setLaunch('ready'); c.step(spec.maxLoadingMs + 600); assert.equal(c.finished, 1)
})
for (const reduced of [false, true]) {
  const plan = reduced ? reducedPlan : loading
  for (const oceanState of [READY_OCEAN, LOADING_OCEAN, BROKEN_OCEAN, null]) {
    for (const exhausted of [false, true]) {
      await withSurf(plan, { ocean: oceanState, layers: TPL_LAYERS }, async c => {
        if (exhausted) {
          c.step(spec.maxLoadingMs + 1)
          assert.ok(!c.status.hidden && !c.retry.hidden)
        }
        c.setLaunch('ready')
        assert.equal(c.finished, 0)
        assert.equal(c.retry.hidden, true)
        c.covered(c)
        const revertAt = c.now + 50
        c.step(revertAt)
        c.setLaunch('loading')
        c.step(revertAt + 100)
        c.setLaunch('loading')
        assert.equal(c.finished, 0)
        if (!exhausted) {
          assert.equal(c.retry.hidden, true)
          c.step(revertAt + spec.maxLoadingMs - 1)
          assert.equal(c.retry.hidden, true)
          c.step(revertAt + spec.maxLoadingMs)
        }
        assert.ok(!c.status.hidden && !c.retry.hidden && c.finished === 0)
        c.retry.onclick()
        assert.equal(c.retries, 1)
        assert.equal(c.retry.hidden, true)
        c.covered(c)
        const retryAt = c.now
        c.step(retryAt + spec.maxLoadingMs)
        assert.ok(!c.status.hidden && !c.retry.hidden && c.finished === 0)
        c.setLaunch('ready')
        c.step(retryAt + spec.maxLoadingMs + 600)
        assert.equal(c.finished, 1)
      })
    }
  }
}
await withSurf(loading, { ocean: READY_OCEAN, layers: TPL_LAYERS, throwDraw: true }, async c => {
  c.imgs.forEach(i => i.resolve()); await c.flush(); c.resize(); c.step(16)
  assert.ok(!c.canvas.classList.contains('painted') && !c.poster.hidden && !c.status.hidden && !c.retry.hidden)
  assert.equal(c.painted, 0)
  c.covered(c)
})

// Handoff offset, unique painted ack (independent of ready), timeout anchor, and degradation
for (let i = 0; i < 12; i += 1) {
  const offset = Math.floor(rng() * (spec.maxElapsedMs + 1000))
  const readyDelay = Math.floor(rng() * 1200)
  const loadMs = i * 13
  const handoff = resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: offset }, spec, { loadMs })
  const clamped = Math.min(offset + loadMs, spec.maxElapsedMs)
  assert.equal(handoff.elapsedMs, clamped)
  await withSurf(handoff, { ocean: READY_OCEAN, layers: TPL_LAYERS }, async c => {
    c.imgs.forEach(img => img.resolve()); await c.flush(); c.resize()
    c.step(16, i) // The WebView may deliver an old frame timestamp after decoding.
    assert.equal(c.painted, 1)
    assert.equal(c.draws.length, 1)
    const expected = surfFrame(clamped + 16, null, handoff.timings, false)
    const span = surfStage(c.canvas.clientWidth, c.canvas.clientHeight, 2).span
    assert.equal(c.draws[0].frame, expected.frame)
    assert.ok(Math.abs(c.draws[0].x - span * expected.x) < 1e-6)
    assert.ok(Math.abs(c.draws[0].top - (expected.foot + runnerTop(expected.size, expected.lift))) < 1e-6)
    assert.ok(Math.abs(c.draws[0].size - expected.size) < 1e-6)
    c.step(32)
    assert.equal(c.painted, 1)
    assert.equal(c.finished, 0)
    if (readyDelay > 48) {
      c.step(readyDelay)
      c.setLaunch('ready')
      const finishNow = Math.max(handoff.timings.minLoadingMs - clamped, readyDelay) + REVEAL_DELAY_MS + handoff.timings.fadeOutMs
      c.step(finishNow - 1); assert.equal(c.finished, 0)
      c.step(finishNow); assert.equal(c.finished, 1)
    } else {
      c.step(spec.maxLoadingMs - 1); assert.equal(c.retry.hidden, true)
      c.step(spec.maxLoadingMs); assert.equal(c.retry.hidden, false)
      assert.equal(c.finished, 0)
      c.setLaunch('ready')
      const finishNow = spec.maxLoadingMs + REVEAL_DELAY_MS + handoff.timings.fadeOutMs
      c.step(finishNow - 1); assert.equal(c.finished, 0)
      c.step(finishNow); assert.equal(c.finished, 1)
    }
    assert.equal(c.painted, 1)
  })
}
// No painted ack when reduced, missing stride, missing ocean, or already in close-up transition
await withSurf(reducedPlan, { ocean: READY_OCEAN, layers: TPL_LAYERS }, async c => {
  c.imgs.forEach(img => img.resolve()); await c.flush(); c.resize(); c.step(16)
  assert.equal(c.painted, 0)
})
await withSurf(loading, { ocean: READY_OCEAN, layers: [['reach', REACH]] }, async c => {
  c.imgs.forEach(img => img.resolve()); await c.flush(); c.resize(); c.step(16)
  assert.equal(c.canvas.classList.contains('painted'), true)
  assert.equal(c.painted, 0)
})
await withSurf(loading, { ocean: null, layers: TPL_LAYERS }, async c => {
  c.imgs.forEach(img => img.resolve()); await c.flush(); c.resize(); c.step(16)
  assert.equal(c.painted, 0)
})
await withSurf(resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', elapsedMs: 2000 }, spec),
  { ocean: READY_OCEAN, layers: TPL_LAYERS, initialLaunch: 'ready' }, async c => {
    c.resize(); c.step(REVEAL_DELAY_MS)
    c.imgs.forEach(img => img.resolve()); await c.flush(); c.step(REVEAL_DELAY_MS + 16)
    assert.equal(c.painted, 0)
    c.step(REVEAL_DELAY_MS + spec.fadeOutMs); assert.equal(c.finished, 1)
  })

// 6. CSS contract, work.html single ocean img before template, bundle generation & syntax verification
const css = readFileSync(new URL('../welcome.css', import.meta.url), 'utf8')
assert.doesNotMatch(css, /linear-gradient|#379fff|#4cc1fe|#cff7ff|data:image|base64/i)
assert.match(css, /\.surf\.fallback\s*\{[^}]*var\(--cf-bg-canvas/)
const dir = mkdtempSync(join(tmpdir(), 'chonkyfish-welcome-test-'))
try {
  const workHtml = join(dir, 'work.html')
  buildWorkPage(workHtml)
  const html = readFileSync(workHtml, 'utf8')
  const oceanTag = html.match(/<img id="work-ocean"[^>]*>/)?.[0] ?? ''
  const tplMatch = html.match(/<template id="work-surf">([\s\S]*?)<\/template>/)
  assert.match(oceanTag, /hidden alt="" decoding="sync" src="data:image\/webp;base64,/)
  assert.ok(tplMatch && html.indexOf(oceanTag) < tplMatch.index)
  assert.doesNotMatch(tplMatch[1], /data-layer="ocean"/)
  assert.match(tplMatch[1], /data-layer="stride"/)
  assert.match(tplMatch[1], /data-layer="reach"/)
  const oceanB64 = readFileSync(new URL(`../art/${spec.preview}`, import.meta.url)).toString('base64')
  assert.equal(html.split(oceanB64).length - 1, 1, 'ocean dataURL must appear exactly once')

  buildWelcome(dir, ';window.__TEST_BRIDGE__ = true;')
  const out = join(dir, spec.resources, spec.script)
  assert.ok(existsSync(out), 'welcome bundle exists')
  const size = statSync(out).size
  assert.ok(size > 1_000 && size < 50_000, `bundle size within bounds: ${size}`)
  const code = readFileSync(out, 'utf8')
  new Script(code)
  assert.match(code, /__TEST_BRIDGE__/)
  assert.match(code, /cf-launch-curtain/)
  assert.match(code, /work-surf/)
  assert.match(code, /painted/)
  assert.equal(Number(code.match(/maxElapsedMs\s*:\s*([0-9eE.+]+)/)?.[1]), DESKTOP.plugins.startupTimeoutMs)
  assert.doesNotMatch(code, /dual-doors|greet-bubble|fish-sprite|linear-gradient|data:image|\.style\s*[.=]/i)

  const strideSrc = readFileSync(new URL(`../art/${spec.stride}`, import.meta.url))
  const strideOut = readFileSync(join(dir, spec.resources, spec.stride))
  assert.ok(strideOut.equals(strideSrc), 'buildWelcome must copy stride artwork verbatim')
  const motion = JSON.parse(readFileSync(join(dir, spec.resources, spec.motion), 'utf8'))
  assert.equal(motion.stepMs, MOTION_STEP_MS)
  assert.equal(motion.frames.length, 1 + Math.ceil(DESKTOP.plugins.startupTimeoutMs / MOTION_STEP_MS))
  assert.ok((motion.frames.length - 1) * motion.stepMs >= DESKTOP.plugins.startupTimeoutMs)
  for (let i = 0; i < motion.frames.length; i += 1) {
    const row = motion.frames[i]
    assert.equal(row.length, 4)
    const pose = surfFrame(i * motion.stepMs, null, spec, false)
    assert.equal(row[0], pose.frame)
    assert.ok(Number.isInteger(row[0]) && row[0] >= 0 && row[0] <= 7)
    assert.ok(Math.abs(row[1] - pose.x) <= 1e-6)
    assert.ok(Math.abs(row[2] - (pose.foot + runnerTop(pose.size, pose.lift)) / STAGE_HEIGHT) <= 1e-6)
    assert.ok(Math.abs(row[3] - pose.size / STAGE_HEIGHT) <= 1e-6)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('PASS desktop welcome choreography, readiness, bundle build & regressions')
