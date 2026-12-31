import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createScheduleRepository } from '../../../../app/shared/storage/schedule/repository.ts'
import {
  ERROR_CODES,
  SCHEDULE_LIMITS,
  applyTransientSkip,
  bindScheduleToolRunner,
  computeNextFireAt,
  createScheduleService,
  dropCurrentSlot,
  emptyScheduleDoc,
  logicalSlotEndMs,
  parseOnceAt,
  zonedParts,
  zonedTimeToUtc,
} from '../index.ts'
import { dueSlot } from '../next-fire.ts'
import { nextScanTime, recurringInstant, retryExpired } from '../algorithms/recurrence.ts'
import { appendFireRecord, validateScheduleDoc } from '../schema.ts'
import { createScheduleHost } from '../../../../app/shared/adapters/schedule/host.ts'

// Fixed-seed deterministic PRNG (Mulberry32) so any counterexample reproduces with SEED=<n>.
const SEED = Number(process.env.SEED ?? 20261230)
function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const rng = makeRng(SEED)
const pick = (arr) => arr[Math.floor(rng() * arr.length)]
const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1))

const TIMEZONES = [
  'UTC',
  'Asia/Shanghai',
  'America/New_York',
  'Europe/London',
  'Pacific/Auckland',
  'Pacific/Kiritimati',
  'Asia/Kolkata',
  'America/St_Johns',
  'Asia/Kathmandu',
]

function assertLosslessJson(value, label) {
  const json = JSON.stringify(value)
  assert.ok(json != null, `${label}: JSON.stringify returned nullish (seed=${SEED})`)
  assert.deepEqual(value, JSON.parse(json), `${label}: not lossless JSON (seed=${SEED})`)
}

// H3: parseOnceAt rejects invalid calendar dates, 24:00 rollover, and non-existent DST gap times.
{
  const invalidInputs = [
    ['2027-02-30T12:00', 'UTC'],
    ['2027-02-30T12:00Z', 'UTC'],
    ['2026-02-29T09:00', 'Asia/Shanghai'],
    ['2027-01-02T24:00Z', 'UTC'],
    ['2027-01-02T24:00', 'Asia/Shanghai'],
    ['2027-04-31T10:00', 'UTC'],
    ['2027-13-01T10:00', 'UTC'],
    ['2027-01-01T12:60', 'UTC'],
    ['2027-01-01T12:00:00.1234Z', 'UTC'],
    ['2027-01-01T12:00:00+25:00', 'UTC'],
    ['2026-03-08T02:30', 'America/New_York'], // US spring-forward gap
    ['2026-03-29T01:30', 'Europe/London'],    // UK spring-forward gap
    ['2026-09-27T02:30', 'Pacific/Auckland'], // NZ spring-forward gap
    ['', 'UTC'],
    ['   ', 'UTC'],
    ['2027-01-01T12:00', 'Invalid/Zone'],
  ]
  for (const [at, tz] of invalidInputs) {
    assert.equal(parseOnceAt(at, tz), null, `parseOnceAt should reject ${JSON.stringify(at)} in ${tz} (seed=${SEED})`)
  }
  // Valid leap day round-trips accurately.
  const leap = parseOnceAt('2028-02-29T09:30', 'Asia/Shanghai')
  assert.equal(leap, '2028-02-29T01:30:00.000Z')
  // Round-trip property over random valid wall-clock inputs.
  for (let i = 0; i < 400; i++) {
    const tz = pick(TIMEZONES)
    const year = randInt(2024, 2032)
    const month = randInt(1, 12)
    const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const day = randInt(1, maxDay)
    const hour = randInt(0, 23)
    const minute = randInt(0, 59)
    const wall = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    const parsed = parseOnceAt(wall, tz)
    const utc = zonedTimeToUtc(year, month, day, hour, minute, tz)
    if (Number.isFinite(utc)) {
      assert.equal(parsed, new Date(utc).toISOString(), `wall=${wall} tz=${tz} (seed=${SEED})`)
      const parts = zonedParts(utc, tz)
      assert.deepEqual(
        { y: parts.year, m: parts.month, d: parts.day, h: parts.hour, min: parts.minute, sec: parts.second },
        { y: year, m: month, d: day, h: hour, min: minute, sec: 0 },
        `round-trip mismatch wall=${wall} tz=${tz} (seed=${SEED})`,
      )
    } else {
      assert.equal(parsed, null, `DST gap wall=${wall} tz=${tz} must return null (seed=${SEED})`)
    }
  }
}

// H4: Recurrence ordering, bounded <=14-day search, lower-bound monotonicity of dueSlot, and DST transitions.
{
  const startBase = Date.parse('2025-01-01T00:00:00.000Z')
  const endBase = Date.parse('2028-12-31T00:00:00.000Z')
  const calendar = { zonedParts, zonedTimeToUtc }
  for (let i = 0; i < 600; i++) {
    const tz = pick(TIMEZONES)
    const recurrence = pick(['daily', 'weekly'])
    const hour = pick([0, 1, 2, 3, 9, 12, 18, 23])
    const minute = pick([0, 15, 30, 45, 59])
    const at = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    const daysSet = new Set()
    if (recurrence === 'weekly') {
      const count = randInt(1, 7)
      while (daysSet.size < count) daysSet.add(randInt(0, 6))
    }
    const daysOfWeek = [...daysSet].sort((a, b) => a - b)
    const item = { recurrence, at, timezone: tz, ...(recurrence === 'weekly' ? { daysOfWeek } : {}) }
    const anchorMs = startBase + Math.floor(rng() * (endBase - startBase))

    let calls = 0
    const countedCalendar = {
      zonedParts,
      zonedTimeToUtc: (...args) => { calls++; return zonedTimeToUtc(...args) },
    }
    const nextMs = recurringInstant(item, anchorMs, 1, countedCalendar)
    assert.ok(calls <= 15, `recurringInstant(+1) must inspect <= 15 days, got ${calls} (seed=${SEED})`)
    if (nextMs != null) {
      assert.ok(nextMs > anchorMs, `next must be strictly > anchor (seed=${SEED}, tz=${tz}, at=${at}, anchor=${anchorMs}, next=${nextMs})`)
      const p = zonedParts(nextMs, tz)
      assert.equal(p.hour, hour)
      assert.equal(p.minute, minute)
      if (recurrence === 'weekly') assert.ok(daysOfWeek.includes(p.weekday), `Sunday=0 weekday mismatch (seed=${SEED})`)
    }
    const nextIso = computeNextFireAt(item, anchorMs)
    assert.equal(nextIso, nextMs == null ? null : new Date(nextMs).toISOString())

    // dueSlot monotonicity: selected scheduledAt is always >= old nextFireAt even across huge offline gaps (up to 10 years).
    const offlineMs = pick([0, 30_000, 60_000, 60_001, 3_600_000, 3 * 86_400_000, 365 * 86_400_000, 3650 * 86_400_000])
    const nowMs = anchorMs + offlineMs
    calls = 0
    const slot = dueSlot({ ...item, nextFireAt: new Date(anchorMs).toISOString() }, nowMs)
    const selectedMs = Date.parse(slot.scheduledAt)
    assert.ok(selectedMs >= anchorMs, `dueSlot stepped backward: selected=${slot.scheduledAt} < due=${new Date(anchorMs).toISOString()} (seed=${SEED})`)
    assert.equal(slot.missed, nowMs - selectedMs > SCHEDULE_LIMITS.misfireGraceMs)
  }
}

// H4 counterexample documentation check: DST fall-back repeated hour picks the first occurrence (EDT),
// so anchoring between the two occurrences jumps to the next day instead of the second (EST) occurrence.
{
  const fallBackItem = { recurrence: 'daily', at: '01:30', timezone: 'America/New_York' }
  const firstOcc = zonedTimeToUtc(2026, 11, 1, 1, 30, 'America/New_York')
  const secondOcc = firstOcc + 3_600_000
  assert.equal(new Date(firstOcc).toISOString(), '2026-11-01T05:30:00.000Z')
  assert.equal(zonedParts(secondOcc, 'America/New_York').hour, 1)
  assert.equal(zonedParts(secondOcc, 'America/New_York').minute, 30)
  const fromBetween = computeNextFireAt(fallBackItem, firstOcc + 15 * 60_000)
  assert.equal(fromBetween, '2026-11-02T06:30:00.000Z') // skips second 01:30 EST occurrence (known behavior)
}

// H7 + H8: Backoff ladder, cross-slot drop, retryExpired vs applyTransientSkip, and nextScanTime during backoff.
{
  const steps = SCHEDULE_LIMITS.backoffStepsMs
  for (let i = 0; i < 300; i++) {
    const tz = pick(TIMEZONES)
    const recurrence = pick(['once', 'daily', 'weekly'])
    const startMs = Date.parse('2026-06-01T00:00:00.000Z') + randInt(0, 200) * 86_400_000
    const nextFireAt = new Date(startMs).toISOString()
    const item = {
      id: `b-${i}`,
      version: 1,
      enabled: true,
      title: 'backoff',
      prompt: 'p',
      delivery: 'session',
      recurrence,
      at: recurrence === 'once' ? nextFireAt : `${String(randInt(0, 23)).padStart(2, '0')}:00`,
      timezone: tz,
      ...(recurrence === 'weekly' ? { daysOfWeek: [0, 3] } : {}),
      nextFireAt,
      lastFiredAt: null,
      activeFireId: `fire-${i}`,
      backoffUntil: null,
      backoffStep: randInt(0, 8),
      backoffOriginAt: new Date(startMs - randInt(0, 35) * 60_000).toISOString(),
    }
    const nowMs = startMs + randInt(0, 5) * 60_000
    const outcome = pick(['skipped_busy', 'skipped_no_session'])
    const res = applyTransientSkip(item, nowMs, outcome)
    const slotEndMs = logicalSlotEndMs(item, nowMs)
    const originMs = Date.parse(item.backoffOriginAt)
    const step = steps[Math.min(Math.max(0, item.backoffStep | 0), steps.length - 1)]
    const expectDrop = nowMs - originMs >= SCHEDULE_LIMITS.maxBackoffAccumMs ||
      (Number.isFinite(slotEndMs) && nowMs + step >= slotEndMs)
    assert.equal(res.dropped, expectDrop, `drop decision mismatch (seed=${SEED}, i=${i})`)
    if (res.dropped) {
      assert.equal(res.item.activeFireId, null)
      assert.equal(res.item.backoffUntil, null)
      assert.equal(res.item.backoffStep, 0)
      assert.equal(res.fireExtra?.outcome, 'dropped_crossed_slot')
      if (recurrence === 'once') {
        assert.equal(res.item.enabled, false)
        assert.equal(res.item.nextFireAt, null)
      }
    } else {
      assert.equal(Date.parse(res.item.backoffUntil), nowMs + step)
      assert.equal(res.item.backoffStep, (item.backoffStep | 0) + 1)
      // H8: nextScanTime MUST sleep until backoffUntil, not spin at expired nextFireAt.
      const wake = nextScanTime([res.item], nowMs, false, SCHEDULE_LIMITS.scanContinueMs)
      assert.equal(wake, nowMs + step, `nextScanTime spun during backoff (seed=${SEED}, i=${i})`)
      // H7: At exact backoffUntil (before next step would exceed), retryExpired checks current time, NOT now+nextStep.
      const retryAt = nowMs + step
      const expiredNow = retryAt >= slotEndMs || retryAt - originMs >= SCHEDULE_LIMITS.maxBackoffAccumMs
      assert.equal(retryExpired(res.item, retryAt, slotEndMs, SCHEDULE_LIMITS.maxBackoffAccumMs), expiredNow)
    }
  }
}

// H12: appendFireRecord never evicts activeFireId-protected entries.
{
  for (let trial = 0; trial < 50; trial++) {
    const activeCount = randInt(0, 10)
    const items = Array.from({ length: activeCount }, (_, k) => ({
      id: `s-${k}`,
      version: 1,
      enabled: true,
      title: 't',
      prompt: 'p',
      delivery: 'session',
      recurrence: 'daily',
      at: '09:00',
      timezone: 'UTC',
      nextFireAt: '2026-12-30T09:00:00.000Z',
      lastFiredAt: null,
      activeFireId: `act-${k}`,
      backoffUntil: null,
      backoffStep: 0,
      backoffOriginAt: null,
    }))
    let fires = []
    for (let k = 0; k < activeCount; k++) {
      fires.push({ fireId: `act-${k}`, scheduleId: `s-${k}`, attemptedAt: '2026-12-01T00:00:00.000Z', outcome: 'skipped_busy' })
    }
    for (let step = 0; step < 260; step++) {
      const rec = {
        fireId: `f-${step}`,
        scheduleId: `s-${randInt(0, 12)}`,
        attemptedAt: '2026-12-01T00:00:00.000Z',
        outcome: 'delivered',
      }
      const next = appendFireRecord({ items, fires }, rec)
      fires = next.fires
      assert.ok(fires.length <= SCHEDULE_LIMITS.maxFireRecords || next.overflow)
      for (let k = 0; k < activeCount; k++) {
        assert.ok(
          fires.some(f => f.scheduleId === `s-${k}` && f.fireId === `act-${k}`),
          `protected active fire evicted (seed=${SEED}, trial=${trial}, step=${step})`,
        )
      }
    }
  }
}

// Compare with the original eviction rule, including overfull histories and repeated active IDs.
{
  const random = makeRng(SEED ^ 0x12)
  const items = [{ id: 's', activeFireId: 'active' }]
  const limit = SCHEDULE_LIMITS.maxFireRecords
  for (let trial = 0; trial < 600; trial++) {
    const length = limit - 1 + trial % 24
    const history = Array.from({ length }, (_, i) => Object.freeze({
      scheduleId: trial % 5 && random() < 0.25 ? 'other' : 's',
      fireId: trial % 5 && random() < 0.5 ? String(i) : 'active',
      attemptedAt: new Date(i).toISOString(), outcome: 'skipped_busy',
    }))
    const expected = history.slice()
    while (expected.length > limit) {
      const index = expected.findIndex(f => f.scheduleId !== 's' || f.fireId !== 'active')
      if (index < 0) break
      expected.splice(index, 1)
    }
    const record = history.pop()
    const result = appendFireRecord({ items, fires: Object.freeze(history) }, record)
    assert.deepEqual(result, { fires: expected, overflow: expected.length > limit }, `seed=${SEED} trial=${trial}`)
  }
}

// H1, H2, H5, H6, H9, H10, H14: Seeded operation-sequence test over real repository + service + host.
{
  const dir = await mkdtemp(join(tmpdir(), 'fish-schedule-prop-'))
  try {
    const path = join(dir, 'schedule.json')
    let nowMs = Date.parse('2026-12-01T00:00:00.000Z')
    let seq = 0
    const repository = createScheduleRepository({ path })
    const service = createScheduleService({
      repository,
      now: () => nowMs,
      idFactory: () => `id-${++seq}`,
    })
    const tool = bindScheduleToolRunner(service)
    const ownerGuard = () => {}

    const deliveredPairs = new Set()
    const terminalSlots = new Map() // `${scheduleId}\0${scheduledAt}` -> fireId
    const timers = []
    let activeSession = 'panel-1'

    const host = createScheduleHost({
      service,
      now: () => nowMs,
      getActiveSessionId: () => activeSession,
      deliver: async () => {
        const roll = rng()
        if (roll < 0.5) return { ok: true, messageId: `m-${++seq}` }
        if (roll < 0.7) return { ok: false, error: 'agent-busy' }
        if (roll < 0.85) return { ok: false, error: 'missing-session-id' }
        throw new Error('simulated transport throw')
      },
      setTimeoutFn: (fn, ms) => {
        assert.ok(ms >= 0 && ms <= Math.min(SCHEDULE_LIMITS.timerSliceMs, SCHEDULE_LIMITS.maxTimerMs),
          `timer slice exceeded: ${ms} (seed=${SEED})`)
        const h = { fn, ms }
        timers.push(h)
        return h
      },
      clearTimeoutFn: (h) => {
        const idx = timers.indexOf(h)
        if (idx >= 0) timers.splice(idx, 1)
      },
    })

    // Seed initial items: owner + yueyue + daily/weekly/once + skip/catchup_latest.
    const createdOwner = await service.create({
      title: 'owner-daily',
      prompt: 'owner check',
      recurrence: 'daily',
      at: '09:00',
      timezone: 'America/New_York',
      misfirePolicy: 'catchup_latest',
    }, ownerGuard)
    assertLosslessJson(createdOwner, 'owner create')

    // H14: tool runner cannot modify owner item or create work item.
    await assert.rejects(tool.run({ action: 'delete', id: createdOwner.item.id }), { code: ERROR_CODES.DISABLED })
    await assert.rejects(tool.run({ action: 'create', actor: 'work', title: 'w', prompt: 'p', recurrence: 'daily', at: '09:00' }), { code: ERROR_CODES.VALIDATION })

    const createdYueyue = await tool.run({
      action: 'create',
      title: 'yueyue-weekly',
      prompt: 'drink water',
      recurrence: 'weekly',
      at: '10:00',
      daysOfWeek: [0, 3],
      timezone: 'Asia/Shanghai',
      misfirePolicy: 'skip',
    })
    assertLosslessJson(createdYueyue, 'yueyue create')

    // H6: Inject a legacy flush_failed followed by skipped_busy; recovery MUST NOT retry!
    const legacy = await service.create({
      title: 'legacy-flush',
      prompt: 'legacy',
      recurrence: 'daily',
      at: '08:00',
      timezone: 'UTC',
      misfirePolicy: 'catchup_latest',
    }, ownerGuard)
    await repository.update(doc => {
      const target = doc.items.find(i => i.id === legacy.item.id)
      target.nextFireAt = new Date(nowMs - 600_000).toISOString()
      target.activeFireId = 'legacy-fire'
      target.backoffUntil = new Date(nowMs + 1000).toISOString()
      target.backoffOriginAt = target.nextFireAt
      target.backoffStep = 1
      doc.fires.push({ scheduleId: target.id, fireId: 'legacy-fire', attemptedAt: target.nextFireAt, scheduledAt: target.nextFireAt, outcome: 'flush_failed' })
      doc.fires.push({ scheduleId: target.id, fireId: 'legacy-fire', attemptedAt: target.nextFireAt, scheduledAt: target.nextFireAt, outcome: 'skipped_busy' })
      return doc
    })
    nowMs += 2000
    await host.scan()
    {
      const doc = await service.load()
      const leg = doc.items.find(i => i.id === legacy.item.id)
      assert.equal(leg.activeFireId, null, `legacy flush_failed retried (seed=${SEED})`)
      assert.equal(leg.lastFiredAt, null)
      assert.ok(doc.fires.some(f => f.fireId === 'legacy-fire' && f.outcome === 'unknown'))
    }

    // Run 120 random operations across advancing time, minor clock rollback, re-enable, edits, scans, and restarts.
    const ops = []
    for (let step = 0; step < 120; step++) {
      const op = pick(['advance', 'advance', 'scan', 'scan', 'toggle', 'rollback_reenable', 'edit', 'toggle_session'])
      ops.push(`${step}:${op}`)
      if (op === 'advance') {
        nowMs += pick([30_000, 60_000, 120_000, 3_600_000, 86_400_000, 3 * 86_400_000])
      } else if (op === 'toggle_session') {
        activeSession = activeSession ? null : 'panel-1'
      } else if (op === 'scan') {
        service.resetBootMissSkipForTests() // simulate process restart
        await host.scan()
      } else {
        const listed = await service.list()
        assertLosslessJson(listed, `list@${step}`)
        const target = pick(listed.items)
        if (!target) continue
        if (op === 'toggle') {
          if (target.enabled) await service.disable(target.id, target.version, ownerGuard)
          else if (target.recurrence !== 'once') await service.enable(target.id, target.version, ownerGuard)
        } else if (op === 'edit') {
          const updated = await service.update({
            id: target.id,
            version: target.version,
            title: `t-${step}`,
            misfirePolicy: pick(['skip', 'catchup_latest']),
          }, ownerGuard)
          assertLosslessJson(updated, `update@${step}`)
        } else if (op === 'rollback_reenable' && target.recurrence !== 'once') {
          // H5: step back 2 minutes, disable & re-enable, scan at the same instant.
          nowMs -= 120_000
          const dis = await service.disable(target.id, target.version, ownerGuard)
          await service.enable(target.id, dis.item.version, ownerGuard)
          nowMs += 120_000
          await host.scan()
        }
      }

      // Check persisted document validity & invariants after every step.
      const doc = validateScheduleDoc(await service.load())
      for (const fire of doc.fires) {
        if (fire.outcome === 'delivered') {
          const pair = `${fire.scheduleId}\0${fire.fireId}`
          if (deliveredPairs.has(pair)) {
            // Same fireId can appear at most once with outcome='delivered'.
            assert.equal(doc.fires.filter(f => f.scheduleId === fire.scheduleId && f.fireId === fire.fireId && f.outcome === 'delivered').length, 1,
              `duplicate delivered fireId=${pair} at ops=${ops.slice(-8).join(',')} (seed=${SEED})`)
          }
          deliveredPairs.add(pair)
        }
        if (fire.scheduledAt && ['delivered', 'accepted', 'unknown', 'queued', 'skipped'].includes(fire.outcome)) {
          const slotKey = `${fire.scheduleId}\0${fire.scheduledAt}`
          const seen = terminalSlots.get(slotKey)
          if (seen && seen !== fire.fireId) {
            assert.fail(`duplicate terminal fire for same slot=${slotKey}: ${seen} vs ${fire.fireId} ops=${ops.slice(-8).join(',')} (seed=${SEED})`)
          }
          terminalSlots.set(slotKey, fire.fireId)
        }
      }
      for (const item of doc.items) {
        // activeFireId items cannot have a prior delivered or unknown fire still pending retry.
        if (item.activeFireId && item.backoffUntil) {
          const bad = doc.fires.some(f =>
            f.scheduleId === item.id &&
            f.fireId === item.activeFireId &&
            (f.outcome === 'delivered' || f.outcome === 'unknown' || f.outcome === 'flush_failed'))
          assert.equal(bad, false, `unsafe backoff on item=${item.id} ops=${ops.slice(-8).join(',')} (seed=${SEED})`)
        }
      }
    }

    await host.close()
    assert.equal(timers.length, 0, 'timers leaked after close()')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Sanity check: empty doc validates cleanly and dropCurrentSlot on once disables it.
{
  const doc = validateScheduleDoc(emptyScheduleDoc())
  assert.equal(doc.items.length, 0)
  const dropped = dropCurrentSlot({
    id: 'o1', version: 1, enabled: true, title: 'o', prompt: 'p', delivery: 'session',
    recurrence: 'once', at: '2026-12-30T01:00:00.000Z', timezone: 'UTC',
    nextFireAt: '2026-12-30T01:00:00.000Z', lastFiredAt: null,
    activeFireId: 'f1', backoffUntil: '2026-12-30T01:01:00.000Z', backoffStep: 1, backoffOriginAt: '2026-12-30T01:00:00.000Z',
  }, Date.parse('2026-12-30T01:02:00.000Z'))
  assert.equal(dropped.enabled, false)
  assert.equal(dropped.nextFireAt, null)
  assert.equal(dropped.activeFireId, null)
}

// H10: Work & panel run-queue invariants (single queued slot, consumeOnce with earlier trial,
// work running survives recoverRuns, reconcile ignores mismatched ids and stale versions).
{
  const dir = await mkdtemp(join(tmpdir(), 'fish-schedule-runs-prop-'))
  try {
    const path = join(dir, 'schedule.json')
    let nowMs = Date.parse('2026-12-25T00:59:00.000Z')
    let seq = 0
    const repository = createScheduleRepository({ path })
    const service = createScheduleService({
      repository,
      now: () => nowMs,
      idFactory: () => `rq-${++seq}`,
      trackRuns: true,
    })
    const ownerGuard = () => {}
    const panelTarget = { sessionId: 'panel-a', epoch: 'ep-1', busy: false }
    const workTarget = { projectId: 'proj-1', threadId: 'thr-1', generation: 0 }

    const once = (await service.create({
      title: 'once-trial',
      prompt: 'p',
      recurrence: 'once',
      at: '2026-12-25T01:00:00.000Z',
      timezone: 'UTC',
    }, ownerGuard)).item
    const trialRun = await service.runs.trial(once.id, once.version, () => panelTarget)
    assert.equal(trialRun.status, 'queued')

    // Due slot fires while trial is queued: at most one queued slot; once stays enabled until trial settles.
    nowMs = Date.parse('2026-12-25T01:00:00.000Z')
    await service.prepareScan()
    await service.ensureFireId(once.id, (await service.load()).items[0].version, () => panelTarget)
    {
      const doc = validateScheduleDoc(await service.load())
      const queuedForOnce = doc.runs.filter(r => r.taskId === once.id && r.status === 'queued')
      assert.equal(queuedForOnce.length, 1, `more than one queued run for once task (seed=${SEED})`)
      assert.equal(queuedForOnce[0].id, trialRun.id)
      assert.equal(doc.items.find(i => i.id === once.id).enabled, true, 'once disabled while trial still queued')
    }

    // Work running run survives recoverRuns; stale reconcile invalid entry does not pause new version.
    const workItem = (await service.create({
      title: 'work-task',
      prompt: 'do work',
      recurrence: 'daily',
      at: '09:00',
      timezone: 'Asia/Shanghai',
      actor: 'work',
      target: workTarget,
    }, ownerGuard)).item
    nowMs = Date.parse(workItem.nextFireAt)
    await service.prepareScan()
    await service.ensureFireId(workItem.id, (await service.load()).items.find(i => i.id === workItem.id).version, () => workTarget)
    const workRun = (await service.load()).runs.find(r => r.taskId === workItem.id)
    const claimed = await service.runs.claim(workRun.id, () => workTarget)
    assert.ok(claimed)
    await service.runs.receipt(workRun.id, 'running', null, {
      delivery: 'accepted',
      threadId: 'thr-1',
      turnId: 'turn-1',
      startedAt: new Date(nowMs).toISOString(),
    })
    // Re-run boot recovery: work running run must remain running.
    service.resetBootMissSkipForTests()
    await service.prepareScan()
    {
      const doc = validateScheduleDoc(await service.load())
      assert.equal(doc.runs.find(r => r.id === workRun.id).status, 'running')
    }
    // Stale version in reconcile.invalid and mismatched turnId in reconcile.finished are ignored.
    await service.runs.reconcile({
      invalid: [{ id: workItem.id, version: workItem.version - 1, reason: 'thread_missing' }],
      finished: [{ id: workRun.id, projectId: 'proj-1', threadId: 'thr-1', turnId: 'wrong-turn', status: 'success', reason: null }],
    })
    {
      const doc = validateScheduleDoc(await service.load())
      assert.equal(doc.items.find(i => i.id === workItem.id).enabled, true)
      assert.equal(doc.runs.find(r => r.id === workRun.id).status, 'running')
    }
    // Matching finished result settles the run cleanly.
    await service.runs.reconcile({
      finished: [{ id: workRun.id, projectId: 'proj-1', threadId: 'thr-1', turnId: 'turn-1', status: 'success', reason: null }],
    })
    assert.equal((await service.load()).runs.find(r => r.id === workRun.id).status, 'success')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

console.log(`schedule properties (seed=${SEED}): ok`)
