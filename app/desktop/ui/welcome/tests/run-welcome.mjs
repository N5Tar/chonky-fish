import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { DESKTOP } from '../../../../../core/contracts/spec.js'
import {
  createBubbleBatch,
  createRipple,
  isHostPageReady,
  normalizeLocale,
  normalizeSurface,
  readLaunchState,
  resolveWelcomePlan,
  stepPondState,
  welcomeCopy,
  workLaunchState,
} from '../algorithms/choreography.js'
import { cloudDrift, cloudOverlap, footSpray, horizon, sunGlints, surfFrame, surfStage, wakeFoam, waveBands } from '../algorithms/surf.js'
import { createWorkspace } from '../../work/workspace.js'
import { buildWelcome } from '../build.mjs'

const spec = DESKTOP.welcome

// 1. State schema parsing & fallback
assert.deepEqual(readLaunchState(null, spec), { schema: spec.schema, completed: false, surface: 'companion' })
assert.deepEqual(readLaunchState({ schema: 999, completed: true, surface: 'work' }, spec), {
  schema: spec.schema,
  completed: false,
  surface: 'companion',
})
assert.deepEqual(readLaunchState({ schema: spec.schema, completed: true, surface: 'work' }, spec), {
  schema: spec.schema,
  completed: true,
  surface: 'work',
})
assert.equal(normalizeSurface('invalid'), 'companion')
assert.equal(normalizeLocale('en-US'), 'en')
assert.equal(normalizeLocale('zh-CN'), 'zh-CN')

// 2. Plan resolution (first launch, loading, handoff, reduced motion, inactive)
assert.deepEqual(resolveWelcomePlan(null, spec), { show: false })
assert.deepEqual(resolveWelcomePlan({ active: false, mode: 'first' }, spec), { show: false })

const firstPlan = resolveWelcomePlan({ active: true, mode: 'first', surface: 'companion', workAvailable: true, locale: 'zh-CN' }, spec)
assert.equal(firstPlan.show, true)
assert.equal(firstPlan.mode, 'first')
assert.equal(firstPlan.workAvailable, true)
assert.equal(firstPlan.timings.act2AtMs, 220)
assert.equal(firstPlan.timings.fadeOutMs, spec.fadeOutMs)

const reducedPlan = resolveWelcomePlan({ active: true, mode: 'loading', surface: 'work', locale: 'en' }, spec, { reducedMotion: true })
assert.equal(reducedPlan.reducedMotion, true)
assert.equal(reducedPlan.locale, 'en')
assert.equal(reducedPlan.timings.act3AtMs, 0)
assert.equal(reducedPlan.timings.minLoadingMs, 140)

const handoffPlan = resolveWelcomePlan({ active: true, mode: 'handoff', surface: 'work' }, spec)
assert.equal(handoffPlan.mode, 'handoff')
assert.equal(handoffPlan.timings.minLoadingMs, 320)

// 3. Bilingual copy & disabled workbench feedback
const zhFirst = welcomeCopy('zh-CN', 'first', 'companion', false)
assert.match(zhFirst.title, /小鱼塘已就绪/)
assert.match(zhFirst.workDesc, /已停用/)
const enLoading = welcomeCopy('en-US', 'loading', 'work', true)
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

// 5. Pond ripple & bubble physics stepping
const ripples = [createRipple(100, 120, 90, 1000, 0, 0.3)]
const bubbles = createBubbleBatch(100, 120, 6, 0, () => 0.5)
assert.equal(bubbles.length, 6)
const mid = stepPondState(ripples, bubbles, 500)
assert.equal(mid.ripples.length, 1)
assert.ok(mid.ripples[0].rx > 10 && mid.ripples[0].rx < 90)
assert.equal(mid.particles.length, 6)
assert.ok(mid.particles[0].y < bubbles[0].y)
const expired = stepPondState(ripples, bubbles, 3000)
assert.equal(expired.ripples.length, 0)
assert.equal(expired.particles.length, 0)

// 6. Bundle generation & syntax verification
const dir = mkdtempSync(join(tmpdir(), 'chonkyfish-welcome-test-'))
try {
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
  assert.doesNotMatch(code, /dual-doors|greet-bubble|fish-sprite/)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('PASS desktop welcome choreography, readiness, particles & bundle build')
