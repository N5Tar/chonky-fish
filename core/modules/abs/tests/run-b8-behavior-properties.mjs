/**
 * Batch 8 ABS & perception core permanent property and regression tests.
 * Fixed-seed deterministic generators + independent oracles; zero dependency on .ai/.
 *
 *   node core/modules/abs/tests/run-b8-behavior-properties.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ABS_ACTIONS,
  ABS_ACTION_INTENTS,
  ABS_ACTION_VIEWS,
  ABS_HISTORY_INTENTS,
  ABS_NO_FEEDBACK_INTENTS,
  actionSignals,
  renderActionPrompt,
  resolveActionPolicy,
} from '../actions.ts'
import { immunityCurve } from '../algorithms/immunity-curve.ts'
import { WORK_STREAK_POLICY, workStreakSignal } from '../algorithms/work-streak.ts'
import { MAX_TIME_SCALE, createAbsClock, validateClockSnapshot, validateTimeScale } from '../clock.ts'
import { ABS_DEFAULTS, mergeAbsConfig, sanitizeAbsConfig } from '../config.ts'
import { CORE_LIMITS, applyFeedback, createState, demand, nextReviewAt, updateState } from '../core.ts'
import { REST_DEFAULTS, nextAwakeTime, restWindow, sanitizeRestHours, validRestTime } from '../rest.ts'
import { buildChatHook, comparisonText, driveDemand, formatCstTime } from '../review.ts'
import { selectAbsAction } from '../selector.ts'
import { createAbsService } from '../service.ts'
import { createAbsStore } from '../store.ts'
import { DEFAULT_CONFIG as PERCEPTION_DEFAULTS, resolveConfig } from '../../perception/config.ts'
import {
  RULE_VERSION,
  analyzeActivity,
  buildIntervals,
  classifyApp,
  computeFreshness,
  computeWindowStats,
  createWorkStreakTracker,
  shouldPersistSummary,
} from '../../perception/core.ts'
import { perceptionPrompt } from '../../perception/persona.ts'
import { createPerceptionService } from '../../perception/service.ts'

const HOUR = 3_600_000
const MINUTE = 60_000
const DAY = 86_400_000
const CST_OFFSET = 8 * HOUR
const MAX_DATE_MS = 8.64e15
const BANNED_PROMPT_WORDS = ['你应该', '需要你', '请你', '建议', '去联系', '下一步', '任务', '目标', '必须', '帮我', '告诉主人']
const INTL_CST = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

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
const closeTo = (actual, expected, eps = 1e-12, msg = '') => {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg} actual=${actual} expected=${expected}`)
}

function oracleIntlCst(value) {
  if (value === null || value === undefined || value === '') return '时间未记录'
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return '时间未记录'
  const p = Object.fromEntries(INTL_CST.formatToParts(d).map(part => [part.type, part.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`
}

function oracleRestWindow(realMs, raw) {
  const regex = /^(?:[01]\d|2[0-3]):[0-5]\d$/
  const src = raw && typeof raw === 'object' ? raw : {}
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : true
  let start = typeof src.start === 'string' && regex.test(src.start) ? src.start : '23:00'
  let end = typeof src.end === 'string' && regex.test(src.end) ? src.end : '08:00'
  if (start === end) { start = '23:00'; end = '08:00' }
  const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))
  const sm = toMin(start), em = toMin(end)
  const localDay = Math.floor((realMs + CST_OFFSET) / DAY) * DAY - CST_OFFSET
  const pos = (realMs - localDay) / MINUTE
  const resting = enabled && (sm < em ? pos >= sm && pos < em : pos >= sm || pos < em)
  const resumeAtMs = resting ? localDay + em * MINUTE + (sm > em && pos >= sm ? DAY : 0) : null
  return { enabled, start, end, resting, resumeAtMs }
}

function oracleImmunity(input, params) {
  const { immunityMs, ceiling } = params
  const minGap = Number.isFinite(params.minimumGap) ? params.minimumGap : 0.65
  const atMs = typeof input?.lastEnqueued?.at === 'string' ? Date.parse(input.lastEnqueued.at) : NaN
  const hasAt = Number.isFinite(atMs)
  const rawScore = input?.lastEnqueued?.score
  const gapAtTrigger = rawScore == null || !Number.isFinite(rawScore) ? 1 : Math.max(0, Math.min(1, rawScore))
  if (ceiling === 'social') {
    const gap = Number.isFinite(input?.socialGap) ? Math.max(0, Math.min(1, input.socialGap)) : null
    if (gap == null) return { ready: false, score: null, value: null, min: minGap }
    if (!hasAt) return { ready: gap >= minGap, score: gap >= minGap ? gap : null, value: gap, min: minGap }
    const elapsed = Math.max(0, input.now - atMs)
    if (elapsed + 60_000 < immunityMs) {
      const progress = Math.min(1, elapsed / immunityMs) ** (2 + 3 * gapAtTrigger)
      return { ready: false, score: null, value: gap * progress, min: minGap }
    }
    return { ready: gap >= minGap, score: gap >= minGap ? gap : null, value: gap, min: minGap }
  }
  if (!hasAt) return { ready: true, score: 1, value: 1, min: null }
  const elapsed = Math.max(0, input.now - atMs)
  const imH = immunityMs / HOUR
  const elH = elapsed / HOUR
  const power = 2 + 3 * gapAtTrigger
  const h = elH < imH ? imH * (elH / imH) ** power / power : imH / power + (elH - imH)
  const value = Math.min(1, h / 24)
  const ready = elapsed + 60_000 >= immunityMs
  return { ready, score: ready ? value : null, value, min: null }
}

let passed = 0
async function prop(name, fn) {
  await fn()
  passed++
  console.log(`ok ${passed} - ${name}`)
}

// --- 1. History 70f7757: ABS settings, rest hours, perception persona ---
await prop('settings sanitize/merge bounds, idempotence, and retired key dropping (70f7757)', () => {
  const rng = mulberry32(0x70f7757)
  const modes = ['off', 'shadow', 'active', 'invalid', null, undefined, 42]
  const weirdNums = [-100, -0, 0, 0.005, 0.01, 0.3, 0.65, 1, 9.9, 10, 119.6, 120, 120.1, 1440, 2000, NaN, Infinity, -Infinity, '10', null, undefined]
  for (let i = 0; i < 400; i++) {
    const raw = {
      mode: pick(rng, modes),
      timeScale: pick(rng, weirdNums),
      reviewIntervalMinutes: pick(rng, weirdNums),
      reviewMinRealGapMinutes: pick(rng, weirdNums),
      activationCooldownMinutes: pick(rng, weirdNums),
      policyVersion: 'tampered',
      feedback: pick(rng, [{ ownerMessageGain: pick(rng, weirdNums), extra: 1 }, null, []]),
      actionPolicy: pick(rng, [{ minimumGap: pick(rng, weirdNums), reviewMinGap: 0.9, explorationScoreFactor: 2 }, 'bad']),
      restHours: pick(rng, [{ enabled: pick(rng, [true, false, 'yes']), start: pick(rng, ['00:00', '22:30', '24:00', 'bad']), end: pick(rng, ['00:00', '07:15', '22:30', null]) }, 123]),
      drives: pick(rng, [{ social: { initialSatisfaction: pick(rng, weirdNums), setpoint: pick(rng, weirdNums), decayPerHour: pick(rng, weirdNums) }, curiosity: { setpoint: 0.5 } }, null]),
    }
    const clean = sanitizeAbsConfig(raw)
    assert.deepEqual(sanitizeAbsConfig(clean), clean, 'sanitizeAbsConfig must be idempotent')
    assert.equal(clean.policyVersion, ABS_DEFAULTS.policyVersion)
    assert.ok(['off', 'shadow', 'active'].includes(clean.mode))
    assert.ok(clean.timeScale >= 0 && clean.timeScale <= MAX_TIME_SCALE && !Object.is(clean.timeScale, -0))
    assert.ok(Number.isInteger(clean.reviewIntervalMinutes) && clean.reviewIntervalMinutes >= 10 && clean.reviewIntervalMinutes <= 120)
    assert.ok(clean.reviewMinRealGapMinutes >= 0 && clean.reviewMinRealGapMinutes <= 1440)
    assert.ok(clean.activationCooldownMinutes >= 0 && clean.activationCooldownMinutes <= 1440)
    assert.ok(clean.feedback.ownerMessageGain >= 0 && clean.feedback.ownerMessageGain <= 0.3)
    assert.ok(clean.actionPolicy.minimumGap >= 0 && clean.actionPolicy.minimumGap <= 1)
    assert.equal('reviewMinGap' in clean.actionPolicy, false)
    assert.equal('explorationScoreFactor' in clean.actionPolicy, false)
    assert.deepEqual(Object.keys(clean.drives), ['social'])
    assert.ok(clean.drives.social.initialSatisfaction >= 0 && clean.drives.social.initialSatisfaction <= 1)
    assert.ok(clean.drives.social.setpoint >= 0.01 && clean.drives.social.setpoint <= 1)
    assert.ok(clean.drives.social.decayPerHour >= 0 && clean.drives.social.decayPerHour <= 1)
    assert.notEqual(clean.restHours.start, clean.restHours.end)

    const merged = mergeAbsConfig(clean, { restHours: { enabled: false }, drives: 'non-object', feedback: [], actionPolicy: null })
    assert.equal(merged.restHours.enabled, false)
    assert.equal(merged.restHours.start, clean.restHours.start)
    assert.equal(merged.restHours.end, clean.restHours.end)
    assert.deepEqual(merged.drives, clean.drives)
    assert.deepEqual(merged.feedback, clean.feedback)
    assert.deepEqual(merged.actionPolicy, clean.actionPolicy)
  }
  assert.equal(perceptionPrompt.id, 'perception')
  assert.equal(perceptionPrompt.order, 20)
  assert.match(perceptionPrompt.render(), /perception_get_owner_state/)
})

await prop('rest hours UTC+8 oracle, validRestTime exhaustive edges, and wakeup idempotence (70f7757/2f00cb4)', () => {
  const regex = /^(?:[01]\d|2[0-3]):[0-5]\d$/
  const candidates = ['', '0:00', '00:0', '00:00', '09:59', '10:00', '19:59', '20:00', '23:59', '24:00', '23:60', '1a:00', '08:00\n', ' 08:00', '08:00 ', '-1:00', '22:09', '00:00:00', null, undefined, 800, {}]
  for (let h = -1; h <= 25; h++) {
    for (let m = -1; m <= 61; m += 15) {
      candidates.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`)
    }
  }
  for (const c of candidates) {
    assert.equal(validRestTime(c), typeof c === 'string' && regex.test(c), `validRestTime(${JSON.stringify(c)})`)
  }
  const rng = mulberry32(0x123456)
  const base = Date.parse('2026-01-01T00:00:00Z')
  for (let i = 0; i < 600; i++) {
    const t = base + randInt(rng, -5 * 365 * DAY, 5 * 365 * DAY) + randInt(rng, 0, DAY)
    const raw = pick(rng, [
      undefined,
      { enabled: false, start: '23:00', end: '08:00' },
      { enabled: true, start: '23:00', end: '08:00' },
      { enabled: true, start: '12:00', end: '13:00' },
      { enabled: true, start: '00:00', end: '23:59' },
      { enabled: true, start: '23:59', end: '00:00' },
      { enabled: true, start: '08:00', end: '08:00' },
      { enabled: 'invalid', start: '24:00', end: 'bad' },
    ])
    const actual = restWindow(t, raw)
    const expected = oracleRestWindow(t, raw)
    assert.equal(actual.enabled, expected.enabled)
    assert.equal(actual.start, expected.start)
    assert.equal(actual.end, expected.end)
    assert.equal(actual.timeZone, 'Asia/Shanghai')
    assert.equal(actual.resting, expected.resting)
    assert.equal(actual.resumeAt, expected.resumeAtMs === null ? null : new Date(expected.resumeAtMs).toISOString())
    const wake = nextAwakeTime(t, raw)
    assert.equal(wake, expected.resumeAtMs ?? t)
    assert.equal(restWindow(wake, raw).resting, false, 'nextAwakeTime must land outside rest window')
    assert.equal(nextAwakeTime(wake, raw), wake, 'nextAwakeTime must be idempotent')
    if (expected.resting) assert.equal(restWindow(wake - 1, raw).resting, true, '1ms before resumeAt must still rest')
  }
  assert.throws(() => restWindow(NaN), TypeError)
  assert.throws(() => nextAwakeTime(Infinity), TypeError)
  assert.deepEqual(sanitizeRestHours(null), REST_DEFAULTS)
})

// --- 2. History f4970fd: Action registry, immunity curve, selector ---
await prop('immunityCurve oracle, monotonicity, score=0 vs null, and slack invariants (f4970fd)', () => {
  const rng = mulberry32(0xf4970fd)
  const now = Date.parse('2026-12-15T12:00:00.000Z')
  const scores = [undefined, null, 0, 0.001, 0.08, 0.5, 1, -0.5, 2.5, NaN, Infinity]
  const gaps = [undefined, null, -0.2, 0, 0.4, 0.65, 0.9, 1.5, NaN]
  for (let i = 0; i < 1000; i++) {
    const immunityMs = pick(rng, [40 * MINUTE, 2 * HOUR, randInt(rng, 1000, 6 * HOUR)])
    const ceiling = pick(rng, ['elapsed', 'social'])
    const minimumGap = pick(rng, [undefined, NaN, 0, 0.3, 0.65, 1])
    const hasAt = rng() > 0.12
    const elapsedMs = randInt(rng, -2 * HOUR, 36 * HOUR)
    const input = {
      now,
      socialGap: pick(rng, gaps),
      lastEnqueued: hasAt ? { at: new Date(now - elapsedMs).toISOString(), score: pick(rng, scores) } : pick(rng, [undefined, null, { at: 'bad', score: 0.2 }]),
    }
    const params = { immunityMs, ceiling, ...(minimumGap !== undefined ? { minimumGap } : {}) }
    const actual = immunityCurve(input, params)
    const expected = oracleImmunity(input, params)
    assert.equal(actual.ready, expected.ready)
    assert.equal(actual.min, expected.min)
    assert.equal(actual.blockedReason, 'gap_below_threshold')
    if (expected.value === null) assert.equal(actual.value, null)
    else {
      assert.ok(actual.value >= 0 && actual.value <= 1)
      closeTo(actual.value, expected.value, 1e-12, `ceiling=${ceiling}`)
    }
    if (expected.score === null) assert.equal(actual.score, null)
    else {
      assert.equal(actual.ready, true)
      closeTo(actual.score, expected.score, 1e-12)
    }
  }
  // Monotonicity & score=0 vs null (gap=1) counterexample
  for (const gap of [0, 0.08, 0.5, 1]) {
    let prev = -1
    for (let m = 0; m <= 26 * 60; m += 15) {
      const res = immunityCurve({ now, lastEnqueued: { at: new Date(now - m * MINUTE).toISOString(), score: gap } }, { immunityMs: 2 * HOUR, ceiling: 'elapsed' })
      assert.ok(res.value >= prev - 1e-15, `curve must be non-decreasing at m=${m}`)
      prev = res.value
    }
  }
  const sZero = immunityCurve({ now, lastEnqueued: { at: new Date(now - 2 * HOUR).toISOString(), score: 0 } }, { immunityMs: 2 * HOUR, ceiling: 'elapsed' })
  const sNull = immunityCurve({ now, lastEnqueued: { at: new Date(now - 2 * HOUR).toISOString(), score: null } }, { immunityMs: 2 * HOUR, ceiling: 'elapsed' })
  assert.ok(sZero.value > sNull.value, 'score=0 is a real gap and recovers faster than missing score (1)')
  // Slack allows ready within 60s without jumping value to the end of immunity.
  const justBefore = immunityCurve({ now, lastEnqueued: { at: new Date(now - (2 * HOUR - 59_999)).toISOString(), score: 1 } }, { immunityMs: 2 * HOUR, ceiling: 'elapsed' })
  const atEnd = immunityCurve({ now, lastEnqueued: { at: new Date(now - 2 * HOUR).toISOString(), score: 1 } }, { immunityMs: 2 * HOUR, ceiling: 'elapsed' })
  assert.equal(justBefore.ready, true)
  assert.ok(justBefore.score < atEnd.score)
  assert.equal(immunityCurve({ now, lastEnqueued: { at: new Date(now - (2 * HOUR - 60_001)).toISOString(), score: 1 } }, { immunityMs: 2 * HOUR, ceiling: 'elapsed' }).ready, false)
  // Invalid params fail closed.
  for (const bad of [0, -1, NaN, Infinity, '1000', null]) {
    assert.throws(() => immunityCurve({ now }, { immunityMs: bad, ceiling: 'elapsed' }), TypeError)
  }
  assert.throws(() => immunityCurve({ now }, { immunityMs: 1000, ceiling: 'invalid' }), TypeError)
})

await prop('registry, selector, and actionSignals invariants (f4970fd/6bb4055)', () => {
  const rng = mulberry32(0x6bb4055)
  const now = Date.parse('2026-12-15T12:00:00.000Z')
  assert.deepEqual(ABS_NO_FEEDBACK_INTENTS, ['review_pending'])
  assert.deepEqual(ABS_HISTORY_INTENTS, ['review_pending', 'study', 'browse', 'chat_owner'])
  assert.equal(ABS_ACTION_VIEWS.continue_interest.retired, true)
  assert.equal(ABS_ACTION_INTENTS.includes('continue_interest'), false)
  assert.deepEqual(resolveActionPolicy({ minimumGap: -1 }), { minimumGap: 0 })
  assert.deepEqual(resolveActionPolicy({ minimumGap: 2 }), { minimumGap: 1 })
  assert.deepEqual(resolveActionPolicy(resolveActionPolicy({ minimumGap: 0.4 })), { minimumGap: 0.4 })
  for (const action of ABS_ACTIONS) {
    assert.ok(Object.isFrozen(action))
    const text = renderActionPrompt({
      intent: action.intent, currentSessionId: 's1', workMinutes: 70, now, socialGap: 0.8, previousSocialGap: 0.5,
      ownerInteraction: { sourceKind: 'user', sessionId: 's1', realAt: new Date(now - HOUR).toISOString() },
    })
    for (const banned of BANNED_PROMPT_WORDS) assert.equal(text.includes(banned), false, `${action.intent}: ${banned}`)
  }
  // Randomized selector oracle
  for (let i = 0; i < 600; i++) {
    const mode = pick(rng, ['off', 'shadow', 'active'])
    const currentSessionId = pick(rng, ['fish', 'other', '', null])
    const ownerInteraction = pick(rng, [
      null,
      { sourceKind: 'user', sessionId: 'fish', realAt: new Date(now - randInt(rng, 0, 5 * HOUR)).toISOString() },
      { sourceKind: 'user', sessionId: 'fish', realAt: new Date(now + 1000).toISOString() },
      { sourceKind: 'schedule', sessionId: 'fish', realAt: new Date(now - HOUR).toISOString() },
      { sourceKind: 'user', sessionId: 'other', realAt: new Date(now - HOUR).toISOString() },
    ])
    const workMinutes = pick(rng, [0, 59, 60, 75, 90, 120])
    const streakAge = pick(rng, [-1000, 0, 20_000, 20_001])
    const workStreak = rng() > 0.5 ? {
      id: 'ws-1',
      startedAt: new Date(now - streakAge - workMinutes * MINUTE).toISOString(),
      observedThrough: new Date(now - streakAge).toISOString(),
      workMinutes,
    } : null
    const remindedWorkStreakIds = rng() > 0.7 ? ['ws-1'] : []
    const lastEnqueued = {}
    for (const intent of ABS_HISTORY_INTENTS) {
      if (rng() > 0.3) lastEnqueued[intent] = { at: rng() > 0.2 ? new Date(now - randInt(rng, -HOUR, 28 * HOUR)).toISOString() : null, score: pick(rng, [null, 0, 0.2, 0.8, 1]) }
    }
    const input = {
      now, mode, currentSessionId, ownerInteraction,
      socialGap: pick(rng, [null, 0.1, 0.5, 0.65, 0.9, 1]),
      workStreak, remindedWorkStreakIds, lastEnqueued,
      policy: { minimumGap: pick(rng, [undefined, 0.2, 0.65, 0.9]) },
    }
    const picked = selectAbsAction(input)
    assert.notEqual(picked.intent, 'continue_interest')
    if (mode === 'off') { assert.equal(picked.reason, 'mode_off'); continue }
    if (!currentSessionId) { assert.equal(picked.reason, 'owner_session_unavailable'); continue }
    const policy = resolveActionPolicy(input.policy)
    const ready = []
    for (const action of ABS_ACTIONS) {
      const sig = action.signal({ input, policy })
      if (sig.ready) ready.push({ intent: action.intent, priority: action.priority, score: sig.score })
    }
    if (ready.length === 0) {
      assert.equal(picked.reason, 'no_candidate')
      assert.equal(picked.intent, null)
    } else {
      assert.equal(picked.reason, 'selected')
      for (const other of ready) {
        assert.ok(picked.score >= other.score - Number.EPSILON * 4, 'winner must not lose to higher score beyond epsilon')
      }
      const winner = ABS_ACTIONS.find(a => a.intent === picked.intent)
      for (const other of ready) {
        if (Math.abs(other.score - picked.score) <= Number.EPSILON * 4) {
          assert.ok(winner.priority >= other.priority, 'equal scores must break ties by priority')
        }
      }
    }
    const view = actionSignals(input, input.policy)
    assert.deepEqual(view.map(v => v.intent), ['review_pending', 'study', 'browse'])
    for (const row of view) {
      const action = ABS_ACTIONS.find(a => a.intent === row.intent)
      const sig = action.signal({ input, policy })
      assert.equal(row.ready, sig.ready)
      assert.equal(row.score, sig.score ?? null)
    }
  }
  assert.throws(() => selectAbsAction({ now: NaN, mode: 'active' }), TypeError)
  assert.throws(() => selectAbsAction({ now, mode: 'bogus' }), TypeError)
})

// --- 3. History f32eaa7: CST formatting oracle & chat_owner hooks ---
await prop('formatCstTime matches Intl oracle across DST/modern/edge dates and buildChatHook verifies facts (f32eaa7)', () => {
  const samples = [
    null, undefined, '', 'invalid', 0, -1, 1.9, -1.9,
    Date.UTC(1988, 5, 1, 12, 0, 0), // China DST era
    Date.UTC(1991, 8, 15, 0, 0, 0),
    Date.UTC(1992, 0, 1, 0, 0, 0),
    Date.UTC(2026, 11, 31, 16, 30, 45),
    Date.UTC(2035, 6, 15, 23, 59, 59),
    Date.UTC(2099, 0, 1, 0, 0, 0),
    Date.UTC(9999, 11, 31, 15, 59, 59),
    Date.UTC(9999, 11, 31, 16, 0, 0), // year 10000 in CST
    new Date('2026-11-07T03:00:00.000Z'),
  ]
  for (const value of samples) {
    assert.equal(formatCstTime(value), oracleIntlCst(value), `formatCstTime(${String(value)})`)
  }
  const rng = mulberry32(0xf32eaa7)
  for (let i = 0; i < 400; i++) {
    const ms = Date.UTC(1985, 0, 1) + randInt(rng, 0, 120 * 365 * DAY) + randInt(rng, 0, DAY)
    assert.equal(formatCstTime(ms), oracleIntlCst(ms))
    assert.equal(formatCstTime(new Date(ms).toISOString()), oracleIntlCst(ms))
  }
  assert.equal(comparisonText(0.5, null), '')
  assert.equal(comparisonText(0.5, 0.51), '和上次留意自己时相比，这份念头差不多。')
  closeTo(driveDemand({ satisfaction: 0.2, setpoint: 0.8 }), 0.75, 1e-15)
  assert.equal(driveDemand({ satisfaction: 0.2, setpoint: 0 }), null)

  const now = Date.UTC(2026, 10, 7, 8, 30, 0)
  const ownerTime = Date.UTC(2026, 10, 7, 3, 0, 0)
  assert.equal(buildChatHook({ ownerTime, now: null }), '')
  assert.match(buildChatHook({ ownerTime, now, lastExploration: { resultKind: 'explore_content_found', realAt: new Date(now - 6 * HOUR).toISOString(), sources: 2 } }), /带回了 2 条/)
  assert.doesNotMatch(buildChatHook({ ownerTime, now, lastExploration: { resultKind: 'explore_content_found', realAt: new Date(now - 6 * HOUR - 1).toISOString(), sources: 2 } }), /出去逛/)
  assert.doesNotMatch(buildChatHook({ ownerTime, now, lastExploration: { resultKind: 'explore_content_found', realAt: new Date(now + 1).toISOString(), sources: 2 } }), /出去逛/)
  assert.doesNotMatch(buildChatHook({ ownerTime, now, lastExploration: { resultKind: 'explore_content_found', realAt: new Date(now - HOUR).toISOString(), sources: 1.5 } }), /出去逛/)
  assert.match(buildChatHook({ ownerTime, now, lastExploration: { resultKind: 'local_content_found', activity: 'browse', realAt: new Date(now - HOUR).toISOString() } }), /在网页上看到了点东西/)
  assert.doesNotMatch(buildChatHook({ ownerTime, now, lastExploration: { resultKind: 'local_content_found', activity: 'read', realAt: new Date(now - HOUR).toISOString() } }), /出去逛/)
  assert.doesNotMatch(buildChatHook({ ownerTime, now, lastExploration: { resultKind: 'local_content_found', activity: 'write', realAt: new Date(now - HOUR).toISOString() } }), /出去逛/)
})

// --- 4. Work streak signal oracle (6bb4055) ---
await prop('workStreakSignal oracle across boundaries and freshness', () => {
  const rng = mulberry32(0x44445555)
  const now = Date.UTC(2026, 10, 25, 12, 0, 0)
  for (let i = 0; i < 400; i++) {
    const id = pick(rng, ['', null, 's-1'])
    const workMinutes = pick(rng, [-5, 0, 59, 60, 75, 90, 120, NaN])
    const ageMs = pick(rng, [-1, 0, 10_000, 20_000, 20_001, 60_000])
    const durMs = pick(rng, [-1000, 59 * MINUTE, 60 * MINUTE - 1, 60 * MINUTE, 95 * MINUTE])
    const reminded = rng() > 0.6 ? ['s-1'] : []
    const streak = {
      id,
      observedThrough: new Date(now - ageMs).toISOString(),
      startedAt: new Date(now - ageMs - durMs).toISOString(),
      workMinutes,
    }
    const res = workStreakSignal({ input: { now, workStreak: streak, remindedWorkStreakIds: reminded } })
    const valid = typeof id === 'string' && id.length > 0 && Number.isFinite(workMinutes) && workMinutes >= 60
      && ageMs >= 0 && ageMs <= WORK_STREAK_POLICY.workSampleFreshnessMs && durMs >= WORK_STREAK_POLICY.workStreakMinimumMs
    if (!valid) assert.equal(res.blockedReason, 'work_streak_missing_or_unverified')
    else if (reminded.includes(id)) assert.equal(res.blockedReason, 'work_streak_already_reminded')
    else {
      assert.equal(res.ready, true)
      const ramp = Math.min((workMinutes - 60) / 30, 1)
      closeTo(res.score, 0.7 + 0.3 * ramp, 1e-12)
      assert.deepEqual(res.extra, { workStreakId: id, workMinutes })
    }
  }
})

// --- 5. ABS core state machine & clock oracle ---
await prop('ABS core create/update/feedback/nextReviewAt randomized invariants', () => {
  const rng = mulberry32(0xabcdef1)
  const start = Date.UTC(2026, 10, 7, 0, 0, 0)
  const state = createState(start, { drives: { social: { initialSatisfaction: 0.4, setpoint: 0.8, decayPerHour: 0.1 } } })
  const seenKeys = new Set()
  let lastAt = start
  for (let i = 0; i < 600; i++) {
    const stepMs = randInt(rng, -5 * MINUTE, 3 * HOUR)
    const at = start + i * 2 * MINUTE + stepMs
    const op = randInt(rng, 0, 2)
    if (op === 0) {
      const before = state.drives.social.satisfaction
      updateState(state, at)
      const expectedAt = Math.max(at, lastAt)
      lastAt = expectedAt
      assert.equal(Date.parse(state.updatedAt), expectedAt)
      assert.ok(state.drives.social.satisfaction <= before + 1e-15, 'decay never increases satisfaction')
      assert.ok(state.drives.social.satisfaction >= 0 && state.drives.social.satisfaction <= 1)
    } else if (op === 1) {
      const key = rng() > 0.3 ? `k-${i}` : `k-${randInt(rng, 0, i)}`
      const delta = pick(rng, [-0.1, 0, NaN, 0.05, 0.3, 0.9])
      const already = seenKeys.has(key)
      const res = applyFeedback(state, { driveId: 'social', delta, key, at })
      if (!already && Number.isFinite(delta) && delta > 0 && seenKeys.size < CORE_LIMITS.maxDedupeIds) {
        assert.ok(res)
        assert.equal(res.delta, Math.min(0.5, delta))
        seenKeys.add(key)
        lastAt = Math.max(at, lastAt)
      } else {
        assert.equal(res, null)
      }
    } else {
      const minutes = pick(rng, [-10, 1, 10, 45, 120, 500])
      const due = Date.parse(nextReviewAt(state, at, { reviewIntervalMinutes: minutes }))
      const expectedMinutes = Math.min(120, Math.max(10, minutes))
      assert.equal(due, at + expectedMinutes * MINUTE)
    }
    const d = state.drives.social
    closeTo(d.demand, demand(d), 1e-15)
    assert.ok(d.demand >= 0 && d.demand <= 1)
  }
  assert.equal(state.feedbackKeys.length, seenKeys.size)
  assert.equal(new Set(state.feedbackKeys).size, state.feedbackKeys.length)
})

await prop('ABS clock randomized piecewise-linear oracle, rollback, snapshot isolation, and capacity', () => {
  for (const bad of [-0.01, -1, 120.001, NaN, Infinity, -Infinity, '1', null, undefined, {}]) {
    assert.throws(() => validateTimeScale(bad))
  }
  assert.equal(Object.is(validateTimeScale(-0), 0), true)
  const rng = mulberry32(0xc10c4)
  let wall = Date.UTC(2026, 0, 1, 0, 0, 0)
  const clock = createAbsClock({ realNow: () => wall, scale: 1 })
  const oracleSegs = [{ realAt: wall, virtualAt: wall, scale: 1 }]
  let lastReal = wall
  let lastVirtual = wall
  const oracleProject = (seg, r) => seg.virtualAt + (r - seg.realAt) * seg.scale
  for (let i = 0; i < 500; i++) {
    const step = pick(rng, [-5000, -1, 0, 1, 17, 1000, 60_000])
    wall += step
    const op = randInt(rng, 0, 4)
    const syncOracle = () => {
      const effective = Math.max(lastReal, wall)
      lastReal = effective
      lastVirtual = oracleProject(oracleSegs[oracleSegs.length - 1], effective)
    }
    if (op === 0) {
      syncOracle()
      assert.equal(clock.now(), lastVirtual)
      assert.equal(clock.realNow(), lastReal)
    } else if (op === 1) {
      const nextScale = pick(rng, [0, 0.25, 0.5, 1, 2, 10, 120])
      clock.setScale(nextScale)
      syncOracle()
      if (nextScale !== oracleSegs[oracleSegs.length - 1].scale) {
        oracleSegs.push({ realAt: lastReal, virtualAt: lastVirtual, scale: nextScale })
      }
      assert.equal(clock.timeScale, nextScale)
    } else if (op === 2) {
      const q = wall - randInt(rng, -60_000, 120_000)
      let expected
      if (q < oracleSegs[0].realAt) expected = oracleSegs[0].virtualAt + (q - oracleSegs[0].realAt)
      else {
        let seg = oracleSegs[0]
        for (const s of oracleSegs) if (s.realAt <= q) seg = s
        expected = oracleProject(seg, q)
      }
      assert.equal(clock.toVirtual(q), expected)
    } else if (op === 3) {
      syncOracle()
      const target = lastVirtual + randInt(rng, -10_000, 100_000)
      const s = oracleSegs[oracleSegs.length - 1].scale
      assert.equal(clock.delayUntil(target), s === 0 ? null : Math.max(0, (target - lastVirtual) / s))
    } else {
      syncOracle()
      const snap = clock.snapshot()
      validateClockSnapshot(snap)
      const roundtrip = JSON.parse(JSON.stringify(snap))
      const copy = createAbsClock({ realNow: () => wall - 99999, snapshot: roundtrip })
      roundtrip.segments[0].scale = 77
      roundtrip.segments.push({ realAt: lastReal + 1000, virtualAt: lastVirtual + 1000, scale: 1 })
      assert.equal(copy.now(), lastVirtual)
      assert.equal(copy.snapshot().segments.length, oracleSegs.length)
      snap.segments[0].scale = 99
      assert.equal(clock.toVirtual(oracleSegs[0].realAt + 1), oracleProject(oracleSegs[0], oracleSegs[0].realAt + 1))
    }
  }
  // 4096 capacity overflow refuses mutation
  let w2 = 0
  const full = createAbsClock({ realNow: () => w2 })
  for (let i = 1; i < 4096; i++) { w2++; full.setScale(i % 2 ? 2 : 1) }
  const beforeFull = full.snapshot()
  assert.throws(() => full.setScale(0), /capacity/)
  assert.deepEqual(full.snapshot(), beforeFull)
  // Date boundary overflow refuses mutation
  let bw = 0
  const boundary = createAbsClock({ realNow: () => bw, initialVirtualMs: MAX_DATE_MS - 120, scale: 120 })
  bw = 1
  assert.equal(boundary.now(), MAX_DATE_MS)
  const snapAtEdge = boundary.snapshot()
  bw = 2
  assert.throws(() => boundary.now(), /Date range/)
  assert.throws(() => boundary.setScale(0), /Date range/)
  bw = 1
  assert.deepEqual(boundary.snapshot(), snapAtEdge)
})

// --- 6. ABS store audit line cache equivalence & failure atomicity ---
await prop('ABS store matches naive re-serialization byte-for-byte across overflow, trimming, and failures', async () => {
  const rng = mulberry32(0x5708e)
  let diskSnap = null
  let diskAudit = null
  let failAudit = false
  let released = 0
  const enoj = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  const store = await createAbsStore({
    readSnapshot: async () => { if (diskSnap === null) throw enoj(); return diskSnap },
    readAudit: async () => { if (diskAudit === null) throw enoj(); return diskAudit },
    writeSnapshot: async (text) => { diskSnap = text },
    writeAudit: async (text) => { if (failAudit) throw new Error('disk full'); diskAudit = text },
    release: () => { released++ },
  })
  let naiveAudit = []
  let state = createState(Date.UTC(2026, 10, 7))
  for (let round = 0; round < 60; round++) {
    state = structuredClone(state)
    state.revision = round + 1
    state.feedbackKeys.push(`k-${round}`)
    const count = randInt(rng, 0, 80)
    const batch = Array.from({ length: count }, (_, idx) => ({
      type: 'Test', round, idx, note: '鱼'.repeat(randInt(rng, 0, 8)),
    }))
    failAudit = round === 25
    if (failAudit) {
      let caught
      try { await store.commit(state, batch) } catch (err) { caught = err }
      assert.equal(caught?.stateCommitted, true)
      assert.equal(diskSnap, `${JSON.stringify(state)}\n`)
    } else {
      await store.commit(state, batch)
      naiveAudit = [...naiveAudit, ...batch].slice(-2000)
      const lines = naiveAudit.map(r => JSON.stringify(r))
      let bytes = lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0)
      while (bytes > 8 * 1024 * 1024 && lines.length) bytes -= Buffer.byteLength(lines.shift()) + 1
      naiveAudit = naiveAudit.slice(naiveAudit.length - lines.length)
      const expectedAudit = lines.length ? `${lines.join('\n')}\n` : ''
      assert.equal(diskAudit, expectedAudit, `audit mismatch at round ${round}`)
    }
  }
  // Regression: commit must slice to the last 2000 records BEFORE serializing, so dropped leading unserializable entries do not fail.
  const circular = { label: 'dropped' }
  circular.self = circular
  const overflowBatch = [undefined, circular, 1n, undefined, circular,
    ...Array.from({ length: 2000 }, (_, i) => ({ type: 'Kept', i }))]
  const beforeOverflowState = { ...structuredClone(state), revision: state.revision + 1 }
  await store.commit(beforeOverflowState, overflowBatch)
  assert.equal(diskAudit, Array.from({ length: 2000 }, (_, i) => JSON.stringify({ type: 'Kept', i })).join('\n') + '\n')
  // Deep-copy isolation: mutating commit inputs or read/records outputs never leaks into store state.
  const mutableClock = createAbsClock({ realNow: () => 1000, scale: 2 }).snapshot()
  const isolatedInput = { ...structuredClone(state), revision: state.revision + 2, clock: mutableClock, feedbackKeys: ['iso-1'] }
  const mutableRecords = [{ type: 'Iso', nested: { n: 1 } }]
  await store.commit(isolatedInput, mutableRecords)
  isolatedInput.drives.social.satisfaction = 0
  isolatedInput.feedbackKeys.push('mutated')
  mutableClock.segments[0].scale = 99
  mutableRecords[0].nested.n = 999
  const readBack = store.read()
  assert.equal(readBack.drives.social.satisfaction, state.drives.social.satisfaction)
  assert.deepEqual(readBack.feedbackKeys, ['iso-1'])
  assert.equal(readBack.clock.segments[0].scale, 2)
  assert.equal(store.records({ limit: 1 })[0].nested.n, 1)
  readBack.clock.segments[0].scale = 77
  store.records({ limit: 1 })[0].nested.n = 777
  assert.equal(store.read().clock.segments[0].scale, 2)
  assert.equal(store.records({ limit: 1 })[0].nested.n, 1)
  // Validation rejects stale revision, duplicate key, bad ledger, corrupt clock
  await assert.rejects(store.commit({ ...state, revision: state.revision + 1 }), /stale/)
  await assert.rejects(store.commit({ ...state, revision: 999, feedbackKeys: ['a', 'a'] }), /dedupe/)
  await assert.rejects(store.commit({ ...state, revision: 999, clock: null }), /clock/)
  await assert.rejects(store.commit({ ...state, revision: 999, changeLedger: [{ realAt: state.updatedAt, driveId: 'social', reason: 'x', before: 0.2, after: 0.5, delta: 0.9 }] }), /ledger/)
  await store.close()
  assert.equal(released, 1)
  await assert.rejects(store.commit(state), /closed/)
})

// --- 7. ABS service: duplicate observation O(1) set, hydration boundary, capacity ---
await prop('ABS service dedupe set, bound-session hydration, and real-time immunity under 60x', async () => {
  let clock = Date.UTC(2026, 10, 7, 12, 0, 0)
  const cfg = sanitizeAbsConfig({ mode: 'active', timeScale: 60, activationCooldownMinutes: 0, drives: { social: { decayPerHour: 0 } } })
  let saved = createState(clock)
  const auditRows = [
    { type: 'Observation', at: new Date(clock - 5 * HOUR).toISOString(), realAt: new Date(clock - 5 * HOUR).toISOString(), observation: { kind: 'owner_message', sessionId: 'other', seq: 9 } },
    { type: 'Observation', at: new Date(clock - 2 * HOUR).toISOString(), realAt: new Date(clock - 2 * HOUR).toISOString(), observation: { kind: 'owner_message', sessionId: 'fish', seq: 1 } },
    { type: 'Observation', at: new Date(clock - 1 * HOUR).toISOString(), realAt: new Date(clock - 1 * HOUR).toISOString(), observation: { kind: 'owner_message', sessionId: 'fish', seq: 2 } },
  ]
  const store = {
    read: () => structuredClone(saved),
    commit: async (s, rows) => { saved = structuredClone(s); auditRows.push(...structuredClone(rows)) },
    records: ({ limit }) => auditRows.slice(-limit),
    close: async () => {},
  }
  const enqueued = { review_pending: { at: new Date(clock - HOUR).toISOString(), score: 1 } }
  const activityStore = {
    recoverOpen() {}, startRuntime: () => 'rt', touchRuntime() {}, closeRuntime() {}, prune() {}, close() {},
    recordWake() {}, recordEvidence() {}, recordTurn() {}, recordAttempt() {}, setAnnotation: async r => r, query: () => ({}),
    recordActionSelection: r => ({ ...r, dispatchStatus: 'reserved' }),
    resolveActionSelection: r => r,
    findActionSelection: () => null,
    actionContext: () => ({ remindedWorkStreakIds: [] }),
    lastEnqueued: (intent) => enqueued[intent] ?? { at: null, score: null },
    lastIntentAmong: () => null,
    markActionVisible() {},
  }
  let onObs
  const service = await createAbsService({
    store, activityStore, getConfig: () => cfg, now: () => clock, logger: { warn() {} },
    host: {
      subscribeObservation: fn => { onObs = fn; return () => {} },
      subscribeActivity: () => () => {},
      boundSessionId: () => 'fish',
      surfaceAction: async () => ({ accepted: true, status: 'accepted' }),
      setActionSelectionLookup() {},
      environment: async () => ({}),
    },
  })
  assert.equal(service.inspect().lastOwnerMessage.seq, 2, 'must hydrate latest owner_message for bound session only')
  const beforeSat = saved.drives.social.satisfaction
  onObs({ kind: 'owner_message', sessionId: 'fish', seq: 50, at: new Date(clock).toISOString() })
  onObs({ kind: 'owner_message', sessionId: 'fish', seq: 50, at: new Date(clock).toISOString() })
  onObs({ kind: 'exploration', result: 'unverified_activity', activity: 'browse', sessionId: 'fish', seq: 51, at: new Date(clock).toISOString() })
  await service.flush()
  closeTo(saved.drives.social.satisfaction, beforeSat + 0.05, 1e-12)
  assert.equal(saved.lastExploration, null)
  const reviewSig = service.inspect().actionSignals.find(s => s.intent === 'review_pending')
  assert.equal(reviewSig.ready, false, '60x clock scale must not shorten real-time immunity')
  await service.close()
})

// --- 8. Perception core randomized oracle ---
await prop('perception core intervals partition, stats conservation, streak, freshness, and persist rules', () => {
  assert.throws(() => resolveConfig({ rawTtlMs: 900_000 + PERCEPTION_DEFAULTS.analysisIntervalMs - 1 }), RangeError)
  assert.equal(classifyApp({ platform: 'windows', id: 'com.microsoft.VSCode', name: 'VSCode' }), 'unclassified')
  assert.equal(classifyApp({ platform: 'macos', id: 'com.deepseek.dsh', name: 'random' }), 'development')
  assert.equal(classifyApp({ platform: 'macos', id: '' }), 'missing')

  const rng = mulberry32(0x255ca0b)
  const apps = [
    { platform: 'macos', id: 'com.microsoft.VSCode', name: 'VSCode' },
    { platform: 'macos', id: 'com.google.Chrome', name: 'Chrome' },
    { platform: 'macos', id: 'com.apple.Terminal', name: 'Terminal' },
    { platform: 'macos', id: 'com.tinyspeck.slackmacgap', name: 'Slack' },
    { platform: 'macos', id: 'unknown.app', name: 'VSCode' },
    { platform: 'windows', id: 'com.microsoft.VSCode', name: 'VSCode' },
    null,
  ]
  const base = 1_800_000_000_000
  for (let trial = 0; trial < 80; trial++) {
    const n = randInt(rng, 1, 60)
    let obs = base, mono = 0, recv = base, seq = 0, runId = 'r1'
    const samples = []
    for (let i = 0; i < n; i++) {
      const step = pick(rng, [4999, 5000, 5001, 10_000, 15_000])
      const jump = rng() < 0.08 ? pick(rng, [-3000, 5000]) : 0
      obs += step + jump
      mono += step
      recv += Math.max(1, step)
      seq += 1
      if (rng() < 0.05) runId = `r${trial}-${i}`
      samples.push({
        runId, seq, observedAtMs: obs, receivedAtMs: recv, monotonicMs: mono,
        foregroundApp: pick(rng, apps),
        idleSeconds: pick(rng, [null, 0, 30, 60, 61, 120]),
        sessionState: rng() < 0.1 ? 'locked' : 'active',
        continuityBreak: rng() < 0.08,
      })
    }
    const nowMs = obs + randInt(rng, 0, 10_000)
    const fromMs = base + randInt(rng, 0, Math.max(0, obs - base))
    const toMs = fromMs + randInt(rng, 0, 200_000)
    const intervals = buildIntervals(samples, { nowMs, fromMs, toMs })
    const end = Math.min(nowMs, toMs)
    let sum = 0
    for (let i = 0; i < intervals.length; i++) {
      const cur = intervals[i]
      assert.ok(cur.toMs > cur.fromMs, 'no empty intervals')
      sum += cur.toMs - cur.fromMs
      if (i > 0) assert.ok(cur.fromMs >= intervals[i - 1].toMs, 'no overlapping intervals')
    }
    assert.equal(sum, end - fromMs, 'intervals must partition [fromMs, min(nowMs, toMs)] exactly')

    const windowMs = 5 * MINUTE
    const stats = computeWindowStats(samples, { nowMs, windowMs })
    assert.equal(stats.coveredMs + stats.lockedMs + stats.gapMs, windowMs)
    assert.ok(stats.coverage >= 0 && stats.coverage <= 1)
    assert.ok(stats.apps.length <= 20)
    const appSum = stats.apps.reduce((s, a) => s + a.durationMs, 0) + stats.otherAppMs
    assert.equal(appSum, stats.coveredMs)
    const catSum = Object.values(stats.categoryMs).reduce((s, v) => s + v, 0)
    assert.equal(catSum, stats.coveredMs)
    const shareSum = Object.values(stats.categoryShare).reduce((s, v) => s + v, 0)
    closeTo(shareSum, stats.coveredMs ? 1 : 0, 1e-12)
    if (stats.recentInputShare !== null) assert.ok(stats.recentInputShare >= 0 && stats.recentInputShare <= 1)

    const summary = analyzeActivity(samples, { nowMs })
    assert.equal(summary.ruleVersion, RULE_VERSION)
    assert.equal(analyzeActivity(samples, { nowMs: nowMs + 1000, previous: summary }), summary, 'same sourceSeq must not advance confirmation')
    if (summary.windowStats.long.coverage < 0.8) {
      assert.equal(summary.continuity, 'insufficient')
      assert.equal(summary.candidateActivity, 'unknown')
    }
    const fresh = computeFreshness({ nowMs, status: 'running', runId: samples.at(-1).runId, sample: samples.at(-1), summary })
    assert.equal(fresh.reasons.filter(r => r === 'clock_rollback').length <= 1, true, 'clock_rollback must not duplicate')
    const rollback = computeFreshness({ nowMs: samples.at(-1).receivedAtMs - 10, status: 'running', runId: samples.at(-1).runId, sample: samples.at(-1), summary: { ...summary, analyzedAt: samples.at(-1).receivedAtMs + 5, sourceThrough: samples.at(-1).receivedAtMs + 5 } })
    assert.equal(rollback.reasons.filter(r => r === 'clock_rollback').length, 1)
    assert.equal(shouldPersistSummary(null, null), false)
    assert.equal(shouldPersistSummary(summary, null), true)
    assert.equal(shouldPersistSummary({ ...summary, analyzedAt: summary.analyzedAt + 29_999, activity: 'browser' }, summary), false)
    assert.equal(shouldPersistSummary({ ...summary, analyzedAt: summary.analyzedAt + 60_000 }, summary), true)
  }
  // WorkStreakTracker increments only on continuous active development samples
  const tracker = createWorkStreakTracker()
  let t = base
  for (let i = 0; i < 12; i++) {
    tracker.observe({ runId: 'ws', seq: i, observedAtMs: t, receivedAtMs: t, monotonicMs: i * 5000, foregroundApp: { platform: 'macos', id: 'com.microsoft.VSCode' }, idleSeconds: 10, sessionState: 'active' })
    t += 5000
  }
  assert.equal(tracker.snapshot({ nowMs: t - 5000 }).workMinutes, 0)
  tracker.observe({ runId: 'ws', seq: 12, observedAtMs: t, receivedAtMs: t, monotonicMs: 12 * 5000, foregroundApp: { platform: 'macos', id: 'com.microsoft.VSCode' }, idleSeconds: 10, sessionState: 'active' })
  assert.equal(tracker.snapshot({ nowMs: t }).workMinutes, 1)
  assert.equal(tracker.snapshot({ nowMs: t + 20_001 }), null)
  assert.equal(tracker.observe({ runId: 'ws', seq: 13, observedAtMs: t + 5000, receivedAtMs: t + 5000, monotonicMs: 13 * 5000, foregroundApp: { platform: 'macos', id: 'com.microsoft.VSCode' }, idleSeconds: 61, sessionState: 'active' }), null)
})

// --- 9. Perception service migration & CAS control (6fb5772 / 2f00cb4) ---
await prop('perception service CAS control, migration quiescence, and stale-error clearing (6fb5772/2f00cb4)', async () => {
  let time = 2_000_000_000
  let run = 0
  let persisted = true
  let failRead = true
  let writes = 0
  let state = 'stopped'
  const store = {
    insertSample: () => true, querySamples: () => [], insertSummary: () => {}, querySummaries: () => ({ items: [] }),
    cleanup: async () => ({ samples: 0, summaries: 0 }), getCounts: () => ({ samples: 0, summaries: 0, samplesFromMs: null }), close() {},
  }
  const service = createPerceptionService({
    store, now: () => time, setIntervalImpl: () => 1, clearIntervalImpl() {},
    preferences: {
      read: async () => { if (failRead) throw Object.assign(new Error('corrupt'), { code: 'PREFERENCE_INVALID' }); return persisted },
      write: async (v) => { writes++; persisted = v },
    },
    collectorFactory: (opts) => ({
      getStatus: () => ({ state, runId: run ? `r-${run}` : null }),
      async start() { state = 'running'; opts.onState({ state, runId: `r-${++run}` }) },
      async stop() { state = 'stopped'; opts.onState({ state }) },
      async dispose() { state = 'disposed'; opts.onState({ state }) },
    }),
  })
  await service.initialize()
  assert.equal(service.getStatus().state, 'error')
  assert.equal(service.getStatus().collectionPreference.error.code, 'PREFERENCE_INVALID')
  const before = service.getControlState()
  service.adoptImportedPreference()
  assert.equal(writes, 0)
  assert.equal(service.getControlState().requested, false)
  assert.equal(service.getControlState().revision, before.revision + 1)
  assert.equal(service.getStatus().collectionPreference.error, null)
  assert.equal(service.getStatus().error, null)
  assert.throws(() => service.setRequested(true, { expectedRevision: before.revision, expectedRequested: before.requested }), { code: 'STALE_TARGET', outcome: 'not_applied' })
  await service.suspendForMigration()
  assert.equal(writes, 0)
  await service.close()
  await assert.rejects(service.start(), { code: 'UNAVAILABLE' })
})

// --- 10. Architecture & boundary invariant (255ca0b) ---
await prop('all 15 migrated core files obey layer and host-isolation rules (255ca0b)', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const coreRoot = join(here, '..', '..')
  const files = [
    'abs/actions.ts', 'abs/algorithms/immunity-curve.ts', 'abs/algorithms/work-streak.ts',
    'abs/clock.ts', 'abs/config.ts', 'abs/core.ts', 'abs/rest.ts', 'abs/review.ts',
    'abs/selector.ts', 'abs/service.ts', 'abs/store.ts',
    'perception/config.ts', 'perception/core.ts', 'perception/persona.ts', 'perception/service.ts',
  ]
  for (const rel of files) {
    const src = readFileSync(join(coreRoot, rel), 'utf8')
    assert.doesNotMatch(src, /from\s+['"][^'"]*app\//, `${rel} must not import app/`)
    assert.doesNotMatch(src, /from\s+['"](?:node:)?(?:fs|http|https|http2|net|tls|dgram|child_process|sqlite|ws)(?:\/|['"])/, `${rel} must not import host IO`)
    assert.doesNotMatch(src, /\bprocess\.platform\b/, `${rel} must not inspect process.platform`)
    assert.doesNotMatch(src, /\b(?:fetch|WebSocket|XMLHttpRequest|document)\b(?!\s*:)/, `${rel} must not touch host globals`)
    assert.doesNotMatch(src, /\buseEffect\b/, `${rel} must not use useEffect`)
    assert.doesNotMatch(src, /@ts-(?:ignore|expect-error|nocheck)|:\s*any\b|\bas\s+any\b|\bas\s+unknown\s+as\b/, `${rel} must stay strictly typed`)
    if (rel !== 'abs/service.ts') assert.doesNotMatch(src, /node:crypto/, `${rel} should not add node:crypto`)
  }
})

console.log(`Batch 8 behavior properties: ${passed} groups passed (fixed seeds; offline; no .ai dependency)`)
