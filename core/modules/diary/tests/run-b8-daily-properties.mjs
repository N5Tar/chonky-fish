/**
 * Batch 8 (daily) seeded property-based tests & history counterexamples.
 *
 * Covers: diary, hello, migration, persona, proactive, skills.
 * Zero dependency on .ai; isolated in-memory ports only.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { DEFAULT_CONFIG, DEFAULT_PANEL_PROMPT, PRESET, SKILL_LIMITS, VERSIONS } from '../../../contracts/spec.ts'
import { ABS_DEFAULTS } from '../../abs/config.ts'
import { MAX_TIME_SCALE } from '../../abs/clock.ts'
import { validRestTime } from '../../abs/rest.ts'

import { createDiaryService, DEFAULT_LIST_LIMIT, DEFAULT_MAX_CONTENT_CHARS } from '../core.ts'
import { isValidCalendarDateText, isValidDateText } from '../date.ts'
import { DIARY_CODES, DiaryError, toPublicError } from '../errors.ts'
import { createDiaryModule } from '../index.ts'
import { diaryPrompt } from '../persona.ts'
import { createDiaryTool, DIARY_TOOL_NAME, renderDiaryResult } from '../tools.ts'

import { HELLO_PRESET, initialHelloState, validateDraft, validateState } from '../../hello/schema.ts'
import { createHelloService } from '../../hello/service.ts'

import { createMigrationService } from '../../migration/core.ts'
import {
  assertSkillArchive,
  mergeMigrationPreferences,
  MIGRATION_FORMAT,
  MIGRATION_SECTIONS,
  MIGRATION_VERSION,
  projectPreferences,
  validateDiaryPath,
  validateIdentity,
  validateMemoryRelative,
  validatePreferences,
  validateWallet,
} from '../../migration/policy.ts'

import { createModulePrompt, DEFAULT_PROMPT_MODULES, MODULES_VARIABLE } from '../../persona/modules.ts'
import { normalizeProfileDirectory } from '../../persona/profile-directory.ts'
import { profilePrompt } from '../../persona/profile-prompt.ts'
import { createPanelSupplement } from '../../persona/supplement.ts'

import { shiftPastQuietHours } from '../../proactive/algorithms/active-window.ts'
import { FISH_PRESET, isFishHeader } from '../../proactive/identity.ts'
import { defaultNarration, NUDGE_SOURCE, timeBucket } from '../../proactive/narration.ts'
import { clampToActiveWindow, createProactiveService } from '../../proactive/proactive.ts'
import { createProactiveStore, dateKey, STORE_VERSION, UNREAD_MAX_STORED } from '../../proactive/store.ts'

import { createSkillService, SKILL_ID_PATTERN } from '../../skills/core.ts'
import { skillsPrompt } from '../../skills/persona.ts'
import { createSkillTools, SKILL_TOOL_NAMES } from '../../skills/tools.ts'

const SEED = 0xb8da11e1 >>> 0

function createRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    bool(prob = 0.5) {
      return this.next() < prob
    },
    pick(items) {
      return items[this.int(0, items.length - 1)]
    },
  }
}

const rng = createRng(SEED)
let passed = 0
const results = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

const pad2 = n => String(n).padStart(2, '0')
const pad4 = n => String(n).padStart(4, '0')

function oracleDateUtc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const y = Number(value.slice(0, 4))
  const m = Number(value.slice(5, 7))
  const d = Number(value.slice(8, 10))
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function oracleDateIso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const dt = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === value
}

function oracleShiftQuiet(dueAt, quietStart, quietEnd) {
  if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) return dueAt
  const parse = v => {
    if (typeof v !== 'string') return null
    const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim())
    if (!m) return null
    const h = Number(m[1]), min = Number(m[2])
    return h >= 0 && h <= 23 && min >= 0 && min <= 59 ? { h, min, total: h * 60 + min } : null
  }
  const s = parse(quietStart), e = parse(quietEnd)
  if (!s || !e || s.total === e.total) return dueAt
  const d = new Date(dueAt)
  const cur = d.getHours() * 60 + d.getMinutes()
  const cross = s.total > e.total
  const inside = cross ? cur >= s.total || cur < e.total : cur >= s.total && cur < e.total
  if (!inside) return dueAt
  const out = new Date(dueAt)
  if (cross && cur >= s.total) out.setDate(out.getDate() + 1)
  out.setHours(e.h, e.min, 0, 0)
  return out.getTime()
}

function createFakeArchiveCodec() {
  const sha256 = buf => createHash('sha256').update(buf).digest('hex')
  return {
    sha256,
    parseJson(buf) {
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)) }
      catch { throw Object.assign(new Error('INVALID_DATA'), { code: 'INVALID_DATA' }) }
    },
    createZip(entries) {
      return Buffer.from(JSON.stringify(entries.map(([k, v]) => [k, v.toString('base64')])))
    },
    readZip(buf) {
      const parsed = JSON.parse(buf.toString('utf8'))
      return new Map(parsed.map(([k, v]) => [k, Buffer.from(v, 'base64')]))
    },
  }
}

function makeManifestAndZip(codec, fileMap, sectionOverrides = {}, manifestOverrides = {}) {
  const files = []
  const entries = []
  const counts = { identity: 0, wallet: 0, profile: 0, diaries: 0, skills: 0, preferences: 0, memory: 0 }
  for (const [p, b] of fileMap) {
    files.push({ path: p, bytes: b.length, sha256: codec.sha256(b) })
    entries.push([p, b])
    if (p === 'identity.json') counts.identity += 1
    else if (p === 'wallet.json') counts.wallet += 1
    else if (p === 'preferences.json') counts.preferences += 1
    else if (p.startsWith('profile/')) counts.profile += 1
    else if (p.startsWith('diaries/')) counts.diaries += 1
    else if (p.startsWith('skills/')) counts.skills += 1
    else if (p.startsWith('memory/')) counts.memory += 1
  }
  const manifest = {
    format: MIGRATION_FORMAT,
    version: MIGRATION_VERSION,
    createdAt: '2026-12-01T00:00:00.000Z',
    pluginVersion: 'test',
    sections: { ...counts, ...sectionOverrides },
    files,
    warnings: [],
    ...manifestOverrides,
  }
  return codec.createZip([['manifest.json', Buffer.from(JSON.stringify(manifest))], ...entries])
}

/* ================================================================ 1. DIARY */

await test('diary/date: integer calendar check matches Date.UTC and ISO oracles on exhaustive boundaries + random dates', () => {
  const years = [0, 1, 4, 50, 99, 100, 101, 400, 1600, 1700, 1800, 1900, 1999, 2000, 2024, 2025, 2026, 2100, 2400, 9999]
  const months = [0, 1, 2, 3, 4, 6, 9, 11, 12, 13]
  const days = [0, 1, 28, 29, 30, 31, 32]
  for (const y of years) {
    for (const m of months) {
      for (const d of days) {
        const s = `${pad4(y)}-${pad2(m)}-${pad2(d)}`
        assert.equal(isValidDateText(s), oracleDateUtc(s), `Date.UTC mismatch: ${s}`)
        assert.equal(isValidCalendarDateText(s, false), oracleDateUtc(s), `legacy=false mismatch: ${s}`)
        assert.equal(isValidCalendarDateText(s, true), oracleDateIso(s), `legacy=true mismatch: ${s}`)
      }
    }
  }
  // Explicitly lock historical century/year-0099 distinction.
  assert.equal(isValidDateText('0099-12-31'), false)
  assert.equal(isValidDateText('0100-01-01'), true)
  assert.equal(isValidCalendarDateText('0000-02-29', true), true)
  assert.equal(isValidCalendarDateText('0001-02-29', true), false)
  // Random fuzz including malformed shapes.
  const junk = ['', null, undefined, 20260101, '2026/01/01', '2026-1-1', '../../2026', '2026-02-2a', '2026-01-01\n', ' 2026-01-01']
  for (const item of junk) {
    assert.equal(isValidDateText(item), false)
    assert.equal(isValidCalendarDateText(item, true), false)
  }
  for (let i = 0; i < 1500; i += 1) {
    const s = `${pad4(rng.int(0, 9999))}-${pad2(rng.int(0, 15))}-${pad2(rng.int(0, 35))}`
    assert.equal(isValidDateText(s), oracleDateUtc(s), s)
    assert.equal(isValidCalendarDateText(s, true), oracleDateIso(s), s)
  }
})

await test('diary: stateful oracle over write/read/list, dynamic maxChars, tool wrapping, no timers, lossless render (fb91b90, 255ca0b)', async () => {
  const store = new Map()
  let maxChars = 40
  const provider = {
    async write({ date, content }, overwrite = false) {
      if (!overwrite && store.has(date)) throw new DiaryError(DIARY_CODES.alreadyExists, 'exists')
      const existed = store.has(date)
      store.set(date, content)
      return existed ? 'updated' : 'created'
    },
    async read(date) {
      return store.has(date) ? { date, content: store.get(date) } : null
    },
    async list(limit) {
      return [...store.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, limit)
    },
  }
  const mod = createDiaryModule({
    provider,
    resources: { paths: { diary: '/isolated/diary' }, getConfig: () => ({ diary: { maxContentChars: maxChars } }) },
  })
  assert.equal('start' in mod, false)
  assert.equal('stop' in mod, false)
  assert.equal(mod.tool.name, DIARY_TOOL_NAME)
  const svc = createDiaryService({ provider, getMaxChars: () => -5 })
  assert.equal(svc.checkContent('x'.repeat(DEFAULT_MAX_CONTENT_CHARS)).length, DEFAULT_MAX_CONTENT_CHARS)
  assert.throws(() => svc.checkContent('x'.repeat(DEFAULT_MAX_CONTENT_CHARS + 1)), /DIARY|超过/)
  assert.equal(svc.checkLimit(undefined), DEFAULT_LIST_LIMIT)

  // Prompt uses fish_schedule and never retired schedule_* (fb91b90, 414bfb9).
  const dp = diaryPrompt.render()
  assert.match(dp, /fish_schedule/)
  assert.doesNotMatch(dp, /\bschedule_/)

  const model = new Map()
  const datePool = ['2024-02-29', '2026-01-01', '2026-06-15', '2026-12-31', '2026-02-29', '2026-13-01', '../x']
  const contents = ['今天摸鱼', 'a\nb\n<script>1</script>', '   ', '', '鱼'.repeat(40), '鱼'.repeat(41), '😀\r\n第二行']
  for (let i = 0; i < 200; i += 1) {
    if (rng.bool(0.1)) maxChars = rng.pick([5, 40, 80, NaN, 0])
    const effMax = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : DEFAULT_MAX_CONTENT_CHARS
    const op = rng.pick(['write', 'read', 'list', 'bad'])
    if (op === 'write') {
      const date = rng.pick(datePool)
      const content = rng.pick(contents)
      const overwrite = rng.pick([undefined, true, false, 'yes'])
      const out = await mod.tool.execute({ action: 'write', date, content, overwrite })
      if (!oracleDateUtc(date)) {
        assert.equal(out.ok, false)
        assert.equal(out.error.code, DIARY_CODES.invalidDate)
      } else if (typeof content !== 'string' || content.trim() === '' || content.length > effMax) {
        assert.equal(out.ok, false)
        assert.equal(out.error.code, DIARY_CODES.invalidContent)
      } else if (overwrite !== undefined && typeof overwrite !== 'boolean') {
        assert.equal(out.ok, false)
        assert.equal(out.error.code, DIARY_CODES.invalidArgument)
      } else if (overwrite !== true && model.has(date)) {
        assert.equal(out.ok, false)
        assert.equal(out.error.code, DIARY_CODES.alreadyExists)
      } else {
        const expected = model.has(date) ? 'updated' : 'created'
        model.set(date, content)
        assert.deepEqual(out, { ok: true, action: 'write', date, status: expected })
        assert.ok(renderDiaryResult(out).includes(expected === 'updated' ? '已更新' : '已写入'))
      }
    } else if (op === 'read') {
      const date = rng.pick(datePool)
      const out = await mod.tool.execute({ action: 'read', date })
      if (!oracleDateUtc(date)) {
        assert.equal(out.ok, false)
        assert.equal(out.error.code, DIARY_CODES.invalidDate)
      } else if (!model.has(date)) {
        assert.equal(out.ok, false)
        assert.equal(out.error.code, DIARY_CODES.notFound)
      } else {
        assert.deepEqual(out, { ok: true, action: 'read', date, content: model.get(date) })
        // Lossless render invariant (fb91b90).
        assert.equal(renderDiaryResult(out), `日记 ${date}：\n${model.get(date)}`)
      }
    } else if (op === 'list') {
      const limit = rng.pick([undefined, 0, 1, 3, 365, 366, 1.5, '5'])
      const out = await mod.tool.execute({ action: 'list', limit })
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 365)) {
        assert.equal(out.ok, false)
        assert.equal(out.error.code, DIARY_CODES.invalidLimit)
      } else {
        const eff = limit === undefined ? DEFAULT_LIST_LIMIT : limit
        const expected = [...model.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, eff)
        assert.deepEqual(out, { ok: true, action: 'list', dates: expected })
      }
    } else {
      const out = await mod.tool.execute(rng.pick([null, [], { action: 'delete' }, 'str']))
      assert.equal(out.ok, false)
      assert.equal(out.error.code, DIARY_CODES.invalidArgument)
    }
  }
  // Unknown exceptions never leak secret paths.
  assert.deepEqual(toPublicError(new Error('/private/user/secret')), { code: DIARY_CODES.storageError, message: '日记读写失败' })
  assert.deepEqual(store, model)
})

/* ================================================================ 2. HELLO */

function createHelloHarness({ prompt = '', social = null, installationExisting = false, committedImport = null } = {}) {
  let state = null
  let panel = { generation: 0, state: prompt ? { name: '原鱼', prompt } : {} }
  let abs = { revision: 0, timeScale: 1, restHours: { enabled: true, start: '23:00', end: '08:00' }, mode: 'shadow' }
  let perception = { supported: true, requested: false, state: 'stopped', controlRevision: 0 }
  let failWriteOnce = false
  let busy = false
  let tick = 0
  const calls = { panel: 0, abs: 0, perception: 0 }
  const ports = {
    store: {
      read: async () => structuredClone(state),
      write: async (next, expectedRev) => {
        if (failWriteOnce) { failWriteOnce = false; throw new Error('disk full') }
        assert.equal(state?.revision ?? null, expectedRev)
        state = structuredClone(next)
      },
    },
    panel: {
      read: async () => structuredClone(panel),
      patchIdentity: async ({ expectedGeneration, ...patch }) => {
        assert.equal(expectedGeneration, panel.generation)
        panel = { generation: panel.generation + 1, state: { ...panel.state, ...patch } }
        calls.panel += 1
      },
    },
    abs: {
      readSettings: async () => structuredClone(abs),
      updateSettings: async ({ expectedRevision, ...patch }) => {
        assert.equal(expectedRevision, abs.revision)
        abs = { ...abs, ...patch, revision: abs.revision + 1 }
        calls.abs += 1
      },
    },
    perception: {
      inspect: async () => structuredClone(perception),
      setRequested: async (requested, expected) => {
        if (expected && (expected.expectedControlRevision !== perception.controlRevision || expected.expectedRequested !== perception.requested)) {
          throw Object.assign(new Error('STALE_TARGET'), { code: 'STALE_TARGET', outcome: 'not_applied' })
        }
        perception = { ...perception, requested, state: requested ? 'running' : 'stopped', controlRevision: perception.controlRevision + 1 }
        calls.perception += 1
      },
    },
    social: social ? { inspect: async () => structuredClone(social) } : undefined,
    installationExisting,
    readCommittedImport: async () => committedImport,
    isMigrationBusy: () => busy,
    now: () => `2026-12-01T00:00:${pad2((tick++) % 60)}.000Z`,
  }
  return {
    ports,
    calls,
    getState: () => state,
    getPanel: () => panel,
    getAbs: () => abs,
    getPerception: () => perception,
    setCommittedImport(v) { committedImport = v },
    setFailWriteOnce(v) { failWriteOnce = v },
    setBusy(v) { busy = v },
    mutatePanel(patch) { panel = { generation: panel.generation + 1, state: { ...panel.state, ...patch } } },
    mutateAbs(patch) { abs = { ...abs, ...patch, revision: abs.revision + 1 } },
    mutatePerceptionAba() {
      perception = { ...perception, requested: !perception.requested, controlRevision: perception.controlRevision + 1 }
      perception = { ...perception, requested: !perception.requested, controlRevision: perception.controlRevision + 1 }
    },
    injectCrash(stepKey) { state.operations.at(-1).steps[stepKey].status = 'applying' },
    injectOperations(count) {
      const baseOp = {
        id: 'seed-0',
        requestRevision: state.revision,
        input: { ...state.draft, perceptionRequested: false },
        expectedSources: { panelGeneration: 0, absRevision: 0, perceptionRequested: false, perceptionControlRevision: 0 },
        status: 'abandoned',
        steps: { panel: { status: 'applied' }, abs: { status: 'pending' }, perception: { status: 'pending' } },
      }
      state.operations = Array.from({ length: count }, (_, i) => ({ ...structuredClone(baseOp), id: `old-${i}` }))
    },
    makeService: () => createHelloService(ports),
  }
}

await test('hello: draft validation boundaries, UTF-8 byte cap, existing persona protection, 128-op cap (2f00cb4)', async () => {
  const defaultAbs = { timeScale: 1, restHours: { enabled: true, start: '23:00', end: '08:00' } }
  // 21845 3-byte CJK chars = 65535 bytes (valid); 21846 = 65538 bytes (invalid).
  assert.doesNotThrow(() => validateDraft({ name: '鱼', prompt: '鱼'.repeat(21845), perceptionRequested: null, abs: defaultAbs }))
  assert.throws(() => validateDraft({ name: '鱼', prompt: '鱼'.repeat(21846), perceptionRequested: null, abs: defaultAbs }), /HELLO_INVALID_PROMPT/)
  assert.doesNotThrow(() => validateDraft({ name: '鱼', prompt: 'a'.repeat(65536), perceptionRequested: false, abs: defaultAbs }, true))
  assert.throws(() => validateDraft({ name: '鱼', prompt: 'a'.repeat(65537), perceptionRequested: false, abs: defaultAbs }, true), /HELLO_INVALID_PROMPT/)
  // Lone surrogate encodes to 3 bytes (U+FFFD).
  assert.throws(() => validateDraft({ name: '鱼', prompt: '\ud800'.repeat(21846), perceptionRequested: null, abs: defaultAbs }), /HELLO_INVALID_PROMPT/)
  // Control chars, invalid names, equal restHours, null perception on complete.
  for (const name of ['', '   ', 'a'.repeat(81), 'bad\nname', 'bad\x00']) {
    assert.throws(() => validateDraft({ name, prompt: '', perceptionRequested: null, abs: defaultAbs }), /HELLO_INVALID_NAME/)
  }
  assert.throws(() => validateDraft({ name: '鱼', prompt: 'a\x0b', perceptionRequested: null, abs: defaultAbs }), /HELLO_INVALID_PROMPT/)
  assert.throws(() => validateDraft({ name: '鱼', prompt: '', perceptionRequested: null, abs: defaultAbs }, true), /HELLO_PERCEPTION_REQUIRED/)
  assert.throws(() => validateDraft({ name: '鱼', prompt: '', perceptionRequested: null, abs: { timeScale: MAX_TIME_SCALE + 1, restHours: defaultAbs.restHours } }), /HELLO_INVALID_TIME_SCALE/)
  assert.throws(() => validateDraft({ name: '鱼', prompt: '', perceptionRequested: null, abs: { timeScale: 1, restHours: { enabled: true, start: '08:00', end: '08:00' } } }), /HELLO_INVALID_REST_HOURS/)

  // 128-op capacity fails closed.
  const h = createHelloHarness()
  const svc = h.makeService()
  let b = await svc.bootstrap()
  await svc.saveDraft({ expectedRevision: b.state.revision, patch: { perceptionRequested: false }, step: 'review' })
  h.injectOperations(128)
  b = await svc.bootstrap()
  await assert.rejects(() => svc.applyBase({ operationId: 'op-129', expectedRevision: b.state.revision, expectedSources: b.expectedSources }), /HELLO_OPERATION_LIMIT/)
  // validateState rejects >128 operations.
  assert.throws(() => validateState({ ...h.getState(), operations: [...h.getState().operations, h.getState().operations[0]] }), /HELLO_CORRUPT_STATE/)
})

await test('hello: first-use gating, social existing detection, committed-import retirement & write-failure retry (6fb5772, 2f00cb4)', async () => {
  // Social ownerBound classifies as existing installation.
  const s1 = createHelloHarness({ social: { configured: false, dingtalk: { connected: false, ownerBound: true } } })
  assert.equal((await s1.makeService().bootstrap()).state.entryKind, 'existing')

  // Fresh install + committed import + transient write failure recovers idempotently.
  const h = createHelloHarness()
  const svc = h.makeService()
  const b0 = await svc.bootstrap()
  assert.equal(b0.state.entryKind, 'new')
  assert.equal(b0.state.draft.prompt, HELLO_PRESET.body)
  await svc.saveDraft({ expectedRevision: b0.state.revision, patch: { perceptionRequested: false, name: '新鱼' }, step: 'review' })
  h.mutateAbs({ timeScale: 2 }) // Force partial failure? No, check expectedSources stale first.
  const b1 = await svc.bootstrap()
  await assert.rejects(() => svc.applyBase({ operationId: 'stale', expectedRevision: b1.state.revision, expectedSources: b0.expectedSources }), /HELLO_SOURCE_CHANGED/)

  // Simulate crash during applying, then committed import arrives.
  const h2 = createHelloHarness()
  const origUpdate = h2.ports.abs.updateSettings
  h2.ports.abs.updateSettings = async () => { throw Object.assign(new Error('boom'), { code: 'ABS_ERR', outcome: 'not_applied' }) }
  const svc2 = h2.makeService()
  const r0 = await svc2.bootstrap()
  await svc2.saveDraft({ expectedRevision: r0.state.revision, patch: { perceptionRequested: false }, step: 'review' })
  const r1 = await svc2.bootstrap()
  const partialOp = await svc2.applyBase({ operationId: 'op-1', expectedRevision: r1.state.revision, expectedSources: r1.expectedSources })
  assert.equal(partialOp.status, 'partial')
  h2.injectCrash('abs')
  h2.ports.abs.updateSettings = origUpdate
  h2.setCommittedImport('tx-42')
  h2.setFailWriteOnce(true)
  const svc3 = h2.makeService()
  await assert.rejects(() => svc3.bootstrap(), /disk full/)
  const retired = await svc3.bootstrap()
  assert.equal(retired.state.status, 'completed')
  assert.equal(retired.state.step, 'done')
  assert.equal(retired.state.operations[0].status, 'abandoned')
  assert.equal((await svc3.resume({ operationId: 'op-1' })).status, 'abandoned')
  assert.equal(h2.calls.panel, 1)
  assert.equal(h2.calls.abs, 0)
  // Subsequent saveDraft rejected, idempotency preserved.
  await assert.rejects(() => svc3.saveDraft({ expectedRevision: retired.state.revision, patch: { name: 'late' } }), /HELLO_ALREADY_COMPLETED/)

  // Existing install with initial state respects prompt protection on external edits and randomized sequences.
  const hSeq = createHelloHarness()
  const svcSeq = hSeq.makeService()
  const bs = await svcSeq.bootstrap()
  await svcSeq.saveDraft({ expectedRevision: bs.state.revision, patch: { perceptionRequested: false }, step: 'persona' })
  hSeq.mutatePanel({ prompt: '外置复杂人格' })
  const afterExt = await svcSeq.saveDraft({ expectedRevision: hSeq.getState().revision, patch: { name: '改名鱼' } })
  assert.equal(afterExt.draft.prompt, '外置复杂人格')
  await assert.rejects(() => svcSeq.saveDraft({ expectedRevision: afterExt.revision, patch: { prompt: '覆盖' } }), /HELLO_EXISTING_PERSONA_PROTECTED/)
  // Random migration busy check.
  hSeq.setBusy(true)
  await assert.rejects(() => svcSeq.bootstrap(), /MIGRATION_BUSY/)
  hSeq.setBusy(false)
  // Abandon resets draft from current sources.
  const preAbandon = await svcSeq.bootstrap()
  hSeq.ports.abs.updateSettings = async () => { throw Object.assign(new Error('fail'), { code: 'FAIL', outcome: 'not_applied' }) }
  const op = await svcSeq.applyBase({ operationId: 'ab-1', expectedRevision: preAbandon.state.revision, expectedSources: preAbandon.expectedSources })
  assert.equal(op.status, 'partial')
  const st = hSeq.getState()
  const abandoned = await svcSeq.abandon({ operationId: 'ab-1', expectedRevision: st.revision })
  assert.equal(abandoned.status, 'draft')
  assert.equal(abandoned.draft.perceptionRequested, null)
  assert.equal(abandoned.draft.prompt, '外置复杂人格')
  assert.equal(abandoned.operations[0].status, 'abandoned')
  // Check idempotent replay conflict detection.
  await assert.rejects(() => svcSeq.applyBase({ operationId: 'ab-1', expectedRevision: preAbandon.state.revision + 99, expectedSources: preAbandon.expectedSources }), /HELLO_OPERATION_CONFLICT/)
})

/* ============================================================ 3. MIGRATION */

await test('migration/policy: randomized preferences, null-feedback guard, wallet dedup, memory/diary boundaries (0c029ef, 70f7757, 8aee957)', () => {
  // Preferences round-trip & legacy eventEngine stripping.
  for (let i = 0; i < 100; i += 1) {
    const startH = rng.int(0, 23), startM = rng.int(0, 59)
    let endH = rng.int(0, 23), endM = rng.int(0, 59)
    if (startH === endH && startM === endM) endH = (endH + 1) % 24
    const cfg = {
      diary: { enabled: rng.bool(), maxContentChars: rng.int(1000, 200000) },
      skills: { enabled: rng.bool() },
      perception: { enabled: rng.bool(), rawTtlMs: rng.int(930000, 3600000), summaryTtlMs: rng.int(60000, 604800000) },
      abs: {
        timeScale: rng.next() * MAX_TIME_SCALE,
        restHours: { enabled: rng.bool(), start: `${pad2(startH)}:${pad2(startM)}`, end: `${pad2(endH)}:${pad2(endM)}` },
        reviewIntervalMinutes: rng.int(10, 120),
        reviewMinRealGapMinutes: rng.next() * 1440,
        activationCooldownMinutes: rng.next() * 1440,
        feedback: { ownerMessageGain: rng.next() * 0.3 },
        drives: {
          social: {
            initialSatisfaction: rng.next(),
            setpoint: 0.01 + rng.next() * 0.99,
            decayPerHour: rng.next(),
          },
        },
      },
    }
    const projected = projectPreferences(cfg)
    assert.deepEqual(validatePreferences({ ...projected, eventEngine: { legacy: true } }), projected)
    // Exploration gain stays undefined matching ABS_DEFAULTS.
    assert.equal(projected.abs.feedback.explorationGain, undefined)
    assert.equal(Object.hasOwn(projected.abs.feedback, 'explorationGain'), true)
    assert.equal(validRestTime(projected.abs.restHours.start), true)
    // Merge always disables autonomous actions.
    const merged = mergeMigrationPreferences({ abs: { mode: 'active', keep: 1 }, proactive: { enabled: true, extra: 2 }, perception: { enabled: true } }, projected)
    assert.equal(merged.perception.enabled, false)
    assert.equal(merged.abs.mode, 'shadow')
    assert.equal(merged.abs.keep, 1)
    assert.equal(merged.proactive.enabled, false)
    assert.equal(merged.proactive.extra, 2)
  }

  // Null feedback / null drives fail cleanly with INVALID_DATA (never raw TypeError).
  const validPref = projectPreferences({})
  for (const broken of [
    null, [], { ...validPref, abs: { ...validPref.abs, feedback: null } },
    { ...validPref, abs: { ...validPref.abs, drives: null } },
    { ...validPref, abs: { ...validPref.abs, drives: { social: null } } },
    { ...validPref, abs: { ...validPref.abs, restHours: { enabled: true, start: '09:00', end: '09:00' } } },
    { ...validPref, diary: { ...validPref.diary, maxContentChars: 999 } },
    { ...validPref, extra: true },
  ]) {
    assert.throws(() => validatePreferences(broken), err => err.code === 'INVALID_DATA')
  }

  // Wallet numeric/string ID collision fails closed (1 vs "1").
  assert.throws(() => validateWallet({
    balance: 10,
    ledger: [
      { id: 1, title: 'a', amount: 1, date: 'd' },
      { id: '1', title: 'b', amount: 2, date: 'd' },
    ],
  }), err => err.code === 'INVALID_DATA')
  const bigWallet = {
    balance: 100,
    ledger: Array.from({ length: 500 }, (_, i) => ({ id: i, title: `t-${i}`, amount: i, date: '2026-12-01' })),
  }
  assert.deepEqual(validateWallet(bigWallet), bigWallet)

  // Identity limits.
  assert.deepEqual(validateIdentity({ name: 'a'.repeat(200), prompt: 'b'.repeat(50000) }).name.length, 200)
  assert.throws(() => validateIdentity({ name: 'a'.repeat(201), prompt: '' }), err => err.code === 'INVALID_DATA')
  assert.throws(() => validateIdentity({ name: 'ok', prompt: '', extra: 1 }), err => err.code === 'INVALID_DATA')

  // Memory boundary (8aee957): root sessions rejected (case-insensitive), nested archive/sessions allowed.
  assert.equal(validateMemoryRelative('notes.md'), 'notes.md')
  assert.equal(validateMemoryRelative('archive/sessions/note.md'), 'archive/sessions/note.md')
  for (const bad of ['', 'sessions', 'sessions/a.md', 'Sessions/a.md', 'SESSIONS/2026.md', '../a', 'a/../b', 'a/.hidden', 'a\\b', 'a\0b', 'a//b', 'a'.repeat(1025)]) {
    assert.throws(() => validateMemoryRelative(bad), err => err.code === 'UNSAFE_PATH', bad)
  }

  // Diary path validation shares calendar check with legacy years allowed.
  assert.equal(validateDiaryPath('0000-02-29.md'), '0000-02-29')
  assert.throws(() => validateDiaryPath('2026-02-29.md'), err => err.code === 'INVALID_DATA')
  assert.throws(() => validateDiaryPath('../2026-01-01.md'), err => err.code === 'UNSAFE_PATH')

  // Skill archive size check runs before full validation (LIMIT_EXCEEDED vs INVALID_DATA).
  const huge = { format: 1, skillId: 'demo', snapshots: [{ bad: 'x'.repeat(SKILL_LIMITS.maxFileBytes) }] }
  assert.throws(() => assertSkillArchive(huge), err => err.code === 'LIMIT_EXCEEDED')
  assert.throws(() => assertSkillArchive({ format: 1, skillId: 'Bad', snapshots: [] }), err => err.code === 'INVALID_DATA')
})

await test('migration/core: archive tamper rejection, export/inspect/commit/cancel lifecycle, stale target (0c029ef)', async () => {
  const codec = createFakeArchiveCodec()
  const files = new Map()
  const dirs = new Map([
    ['/p', new Map([['profile/about.md', Buffer.from('me')]])],
    ['/d', new Map([['diaries/2026-12-01.md', Buffer.from('hi')]])],
    ['/s', new Map([['skills/demo.json', Buffer.from(JSON.stringify({
      format: VERSIONS.skills,
      skillId: 'demo',
      title: 'Demo',
      description: 'desc',
      snapshots: [{ revision: 1, action: 'create', reason: 'init', createdAt: '2026-12-01T00:00:00.000Z', guide: '# Demo', experiences: [] }],
    }))]])],
    ['/m', new Map([['memory/notes.md', Buffer.from('note')]])],
  ])
  files.set('/state.json', Buffer.from(JSON.stringify({ version: 1, state: { name: '鱼', prompt: 'hi', balance: 5, ledger: [] } })))
  files.set('/config.json', Buffer.from(JSON.stringify(DEFAULT_CONFIG)))
  let fp = 'v1'
  let busy = false
  let commits = 0
  const removed = []
  const storage = {
    readRegular: async p => files.get(p) ?? null,
    readDirectory: async (dir) => new Map(dirs.get(dir) ?? []),
    withExclusive: async fn => fn(),
    fingerprintTarget: async () => fp,
    buildPlan: async (data) => ({ includeMemory: data.includeMemory, diaries: data.diaries.size }),
    commitPlan: async (_id, plan) => { commits += 1; return { state: 'committed', plan } },
    isBusy: async () => busy,
    removeImport: async id => { removed.push(id) },
  }
  const resources = {
    paths: { state: '/state.json', config: '/config.json', personalProfile: '/p', diary: '/d', skills: '/s', memory: '/m' },
    limits: { migrationArchiveBytes: 1024 * 1024 },
    getConfig: () => DEFAULT_CONFIG,
  }
  const svc = createMigrationService({ resources, storage, archiveCodec: codec, pluginVersion: 'test' })
  assert.equal((await svc.status()).busy, false)
  busy = true
  assert.equal((await svc.status()).busy, true)
  busy = false
  const exp = await svc.prepareExport()
  assert.equal(exp.sections.profile, 1)
  assert.equal(exp.sections.diaries, 1)
  assert.equal(exp.sections.skills, 1)
  assert.equal(exp.sections.memory, 1)
  const zip = await svc.download(exp.exportId)
  const entries = codec.readZip(zip)
  entries.delete('manifest.json')

  // Valid round-trip + idempotent double commit + cancel rejection after commit.
  const pre = await svc.inspect(zip)
  assert.equal((await svc.status(pre.importId)).state, 'ready')
  const c1 = await svc.commit(pre.importId)
  const c2 = await svc.commit(pre.importId)
  assert.deepEqual(c1, c2)
  assert.equal(commits, 1)
  assert.equal((await svc.status(pre.importId)).state, 'committed')
  await assert.rejects(() => svc.cancel(pre.importId), err => err.code === 'NOT_FOUND')

  // Cancel before commit calls removeImport.
  const pre2 = await svc.inspect(zip)
  assert.deepEqual(await svc.cancel(pre2.importId), { cancelled: true })
  assert.deepEqual(removed, [pre2.importId])
  assert.equal(await svc.status(pre2.importId), null)

  // Stale target blocks commit.
  const pre3 = await svc.inspect(zip)
  fp = 'v2'
  await assert.rejects(() => svc.commit(pre3.importId), err => err.code === 'STALE_TARGET')

  // Legacy archive without memory section still passes.
  const noMem = new Map([...entries].filter(([k]) => !k.startsWith('memory/')))
  const noMemZip = makeManifestAndZip(codec, noMem)
  const noMemManifest = JSON.parse(codec.readZip(noMemZip).get('manifest.json').toString('utf8'))
  delete noMemManifest.sections.memory
  const noMemEntries = codec.readZip(noMemZip)
  noMemEntries.set('manifest.json', Buffer.from(JSON.stringify(noMemManifest)))
  const legacyPre = await svc.inspect(codec.createZip([...noMemEntries]))
  assert.equal(Object.hasOwn(legacyPre.sections, 'memory'), false)

  // Reject browser-profile, mismatched skillId, bad sha256, wrong section count, wrong format/version.
  const badBrowser = new Map(entries)
  badBrowser.set('profile/browser-profile/cookie', Buffer.from('secret'))
  await assert.rejects(() => svc.inspect(makeManifestAndZip(codec, badBrowser)), err => err.code === 'UNSAFE_PATH')

  const badSkill = new Map(entries)
  badSkill.set('skills/other.json', entries.get('skills/demo.json'))
  await assert.rejects(() => svc.inspect(makeManifestAndZip(codec, badSkill)), err => err.code === 'INVALID_DATA')

  const badCount = makeManifestAndZip(codec, entries, { diaries: 99 })
  await assert.rejects(() => svc.inspect(badCount), err => err.code === 'INVALID_ARCHIVE')

  const badVer = makeManifestAndZip(codec, entries, {}, { version: 2 })
  await assert.rejects(() => svc.inspect(badVer), err => err.code === 'UNSUPPORTED_VERSION')

  const badSha = codec.readZip(zip)
  badSha.set('diaries/2026-12-01.md', Buffer.from('tampered!'))
  await assert.rejects(() => svc.inspect(codec.createZip([...badSha])), err => err.code === 'INVALID_ARCHIVE')
  assert.equal(MIGRATION_SECTIONS.length, 7)
})

/* ============================================================== 4. PERSONA */

await test('persona: module ordering stability, context forwarding, voice/memory/profile, supplement cache & busy latch (6bb4055, 70f7757)', () => {
  assert.equal(MODULES_VARIABLE, 'chonkyfish_modules')
  // Default modules order and absence of ABS prose.
  const renderedDefault = createModulePrompt({
    readContext: () => ({ profileDirectory: '/tmp/p', profileOverview: '速览', voiceExpression: '笑声', memoryRoot: '/tmp/m' }),
  }).read()
  assert.ok(renderedDefault.indexOf('### 我的个人资料') < renderedDefault.indexOf('### 常驻速览'))
  assert.ok(renderedDefault.indexOf('### 常驻速览') < renderedDefault.indexOf('### 感知'))
  assert.ok(renderedDefault.indexOf('### 技能') < renderedDefault.indexOf('### 本次语音表达'))
  assert.equal(renderedDefault.includes('ABS'), false)
  assert.doesNotMatch(renderedDefault, /\bschedule_/)
  assert.equal(profilePrompt.render({ profileDirectory: '/x' }).includes('/x'), true)

  // Random module order permutation invariant.
  for (let i = 0; i < 40; i += 1) {
    const count = rng.int(1, 12)
    const mods = Array.from({ length: count }, (_, idx) => ({
      id: `m-${pad2(idx)}`,
      title: `模块${idx}`,
      order: rng.int(0, 4),
      render: ctx => (idx % 3 === 0 ? '' : `${ctx.tag}:${idx}`),
    }))
    const shuffled = [...mods]
    for (let j = shuffled.length - 1; j > 0; j -= 1) {
      const k = rng.int(0, j)
      ;[shuffled[j], shuffled[k]] = [shuffled[k], shuffled[j]]
    }
    const snapshot = shuffled.map(m => m.id)
    const prompt = createModulePrompt({ readContext: c => c, modules: shuffled })
    assert.deepEqual(shuffled.map(m => m.id), snapshot, 'input array must not be mutated')
    const out = prompt.read({ tag: 'T' })
    const expected = mods
      .filter((_, idx) => idx % 3 !== 0)
      .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const positions = expected.map(m => out.indexOf(`### ${m.title}\n\n`))
    for (let j = 0; j < positions.length; j += 1) {
      assert.ok(positions[j] >= 0)
      if (j > 0) assert.ok(positions[j] > positions[j - 1])
    }
  }
  assert.equal(DEFAULT_PROMPT_MODULES.length, 9)

  // Invalid render throws.
  const badMod = createModulePrompt({ readContext: () => ({}), modules: [{ id: 'x', title: 'X', order: 1, render: () => 42 }] })
  assert.throws(() => badMod.read(), /Invalid persona module text/)

  // normalizeProfileDirectory boundaries.
  const fb = '/fallback'
  assert.equal(normalizeProfileDirectory('', fb), fb)
  assert.equal(normalizeProfileDirectory('   ', fb), fb)
  assert.equal(normalizeProfileDirectory('~', fb), homedir())
  assert.equal(normalizeProfileDirectory('~/a/b', fb), resolve(join(homedir(), 'a/b')))
  for (const bad of ['rel', 'a'.repeat(4097), '/a\nb', '/a\u2028b', '/a\u2029b', '/a\x7fb', 123]) {
    assert.throws(() => normalizeProfileDirectory(bad, fb))
  }

  // Supplement cache + migration busy latch + keepDefaultPrompt.
  let version = 'v1'
  let busy = false
  let data = { state: { prompt: DEFAULT_PANEL_PROMPT, profileDirectory: 'invalid-rel' } }
  let readCalls = 0
  const warnings = []
  const sup = createPanelSupplement({
    defaultProfileDirectory: '/def',
    isMigrationBusy: () => busy,
    logger: { warn: msg => warnings.push(msg) },
    storage: {
      version: () => version,
      read: () => { readCalls += 1; return data },
    },
  })
  assert.equal(sup.read(), '')
  assert.equal(sup.readState().profileDirectory, '/def')
  assert.equal(readCalls, 1)
  assert.equal(warnings.length, 1)
  assert.equal(sup.readState().profileDirectory, '/def')
  assert.equal(readCalls, 1, 'same version hits cache')
  busy = true
  version = 'v2'
  data = { state: { prompt: '中间态' } }
  assert.equal(sup.read(), '')
  assert.equal(readCalls, 1, 'migration busy freezes cache')
  busy = false
  version = 'v1' // Even if version string reverted to v1, post-busy must re-read.
  data = { state: { prompt: '  新设定  ', profileDirectory: '/valid/dir' } }
  assert.equal(sup.read(), '\n\n补充人格设定（来自大肥鱼面板，可随时修改）：\n新设定')
  assert.equal(sup.readState().profileDirectory, resolve('/valid/dir'))
  assert.equal(readCalls, 2)
  const kept = createPanelSupplement({
    defaultProfileDirectory: '/def',
    keepDefaultPrompt: true,
    storage: { version: () => 'v1', read: () => ({ state: { prompt: DEFAULT_PANEL_PROMPT } }) },
  })
  assert.equal(kept.readState().prompt, DEFAULT_PANEL_PROMPT)
})

/* ============================================================ 5. PROACTIVE */

await test('proactive/active-window: matches oracle, idempotent, never lands inside quiet window', () => {
  const clocks = ['23:30', '08:30', '00:00', '06:00', '9:05', '12:00', '14:00', '22:00', '25:00', 'bad']
  for (let i = 0; i < 600; i += 1) {
    const dueAt = new Date(2026, rng.int(0, 11), rng.int(1, 28), rng.int(0, 23), rng.int(0, 59), rng.int(0, 59), rng.int(0, 999)).getTime()
    const quietStart = rng.pick(clocks)
    const quietEnd = rng.pick(clocks)
    const got = clampToActiveWindow(dueAt, { quietStart, quietEnd })
    const expected = oracleShiftQuiet(dueAt, quietStart, quietEnd)
    assert.equal(got, expected, `${dueAt} ${quietStart}-${quietEnd}`)
    assert.equal(shiftPastQuietHours(got, { quietStart, quietEnd }), got, 'idempotence violated')
    assert.ok(got >= dueAt, 'shift must never move backward')
  }
  assert.equal(clampToActiveWindow(null), null)
  assert.equal(clampToActiveWindow(Infinity), Infinity)
})

await test('proactive: identity, narration, store sanitize tail-scan, unread/focus state machine, no session guessing (0764e99, 255ca0b)', async () => {
  assert.equal(FISH_PRESET, PRESET)
  assert.equal(NUDGE_SOURCE.kind, 'chonkyfish-nudge')
  assert.equal(timeBucket(new Date(2026, 0, 1, 23, 30).getTime()), '深夜')
  assert.match(defaultNarration({ now: new Date(2026, 0, 1, 9, 0).getTime() }), /上午/)

  // identity resolve behavior preserved.
  const ps = {
    isSamePath: (a, b) => a === b,
    isWithin: (base, target) => target.startsWith(base + '/'),
  }
  assert.equal(isFishHeader({ cwd: '/w/a/../b', agentPreset: PRESET }, { workspaceRoot: '/w/b', pathSemantics: ps }), true)
  assert.equal(isFishHeader({ cwd: '/w/b/sub', agentPreset: PRESET, origin: 'subagent' }, { workspaceRoot: '/w/b', pathSemantics: ps }), false)
  assert.equal(isFishHeader({ cwd: '/w/b/sub', agentPreset: PRESET, delegationDepth: 1 }, { workspaceRoot: '/w/b', pathSemantics: ps }), false)
  assert.equal(isFishHeader({ cwd: '/w/b', agentPreset: PRESET }, { workspaceRoot: '/w/b' }), false)

  // Tail-scanning sanitize equivalence: >20 recent entries with trailing junk must match full filter + slice(-20).
  const rawRecent = [
    ...Array.from({ length: 30 }, (_, i) => ({ at: 1000 + i, kind: `k${i}`, sessionId: `s${i}`, messageId: `m${i}` })),
    null, 'bad', 42, { at: 9999, kind: 'last', sessionId: 'sL', messageId: 'mL' }, undefined,
  ]
  const expectedRecent = rawRecent
    .filter(x => x && typeof x === 'object')
    .map(x => ({ at: Number(x.at) || 0, kind: typeof x.kind === 'string' ? x.kind : '', sessionId: typeof x.sessionId === 'string' ? x.sessionId : '', messageId: typeof x.messageId === 'string' ? x.messageId : '' }))
    .slice(-20)
  const mem = {
    data: { version: STORE_VERSION, activeSessionId: 's-init', counts: {}, lastSentAt: null, lastSentKind: null, recent: rawRecent, unreadCount: 1500 },
  }
  const storage = {
    read: () => mem.data,
    write: d => { mem.data = structuredClone(d) },
  }
  let nowMs = new Date(2026, 9, 1, 12, 0).getTime()
  let deliverError = null
  const delivered = []
  let enabled = true
  const makeSvc = () => {
    const store = createProactiveStore({ storage, now: () => nowMs })
    return createProactiveService({
      resources: { home: '/h', paths: {}, getConfig: () => ({ proactive: { enabled } }) },
      store,
      deliverer: {
        deliver: async (sid, text) => {
          delivered.push({ sid, text })
          return deliverError ? { ok: false, error: deliverError } : { ok: true, sessionId: sid, messageId: `m-${delivered.length}` }
        },
      },
      now: () => nowMs,
    })
  }

  let svc = makeSvc()
  assert.deepEqual(svc.inspect().store.recent, expectedRecent)
  assert.equal(svc.inspect().unreadCount, UNREAD_MAX_STORED)
  assert.equal(svc.inspect().panelFocused, false)
  assert.equal(svc.inspect().automatic, false)
  assert.equal(svc.start, undefined)
  assert.equal(svc.tick, undefined)
  assert.equal(svc.forceNudge, undefined)

  // Stateful model-based test over focus, unread, send, restart, prune.
  mem.data = null
  svc = makeSvc()
  let mActive = null
  let mUnread = 0
  let mFocused = false
  let mRecent = []
  const mCounts = new Map()
  for (let i = 0; i < 250; i += 1) {
    nowMs += rng.int(1000, 12 * 3600 * 1000)
    const op = rng.pick(['register', 'send', 'clear', 'restart', 'toggle'])
    if (op === 'toggle') {
      enabled = rng.bool(0.8)
    } else if (op === 'register') {
      const sid = rng.pick(['', '  ', 's1', 's2', ' s3 '])
      const pf = rng.pick([undefined, true, false])
      const res = svc.registerActiveSession(sid, pf === undefined ? {} : { panelFocused: pf })
      if (!sid.trim()) {
        assert.deepEqual(res, { ok: false, error: 'invalid-session-id' })
      } else {
        mActive = sid.trim()
        if (pf === true) { mFocused = true; mUnread = 0 }
        else if (pf === false) { mFocused = false }
        assert.deepEqual(res, { ok: true, sessionId: mActive, unreadCount: mUnread, panelFocused: mFocused })
      }
    } else if (op === 'clear') {
      mFocused = true
      mUnread = 0
      assert.deepEqual(svc.clearUnread(), { ok: true, unreadCount: 0, panelFocused: true })
    } else if (op === 'restart') {
      svc.dispose()
      svc = makeSvc()
      mFocused = false // In-memory only.
      assert.equal(svc.activeSessionId(), mActive)
      assert.equal(svc.inspect().unreadCount, mUnread)
      assert.equal(svc.inspect().panelFocused, false)
    } else {
      const explicit = rng.pick([null, '   ', 'explicit-1'])
      deliverError = rng.bool(0.25) ? 'agent-busy' : null
      const beforeDelivered = delivered.length
      const res = await svc.send({ sessionId: explicit, narration: rng.bool() ? 'hi' : null })
      const expTarget = (explicit && explicit.trim()) || mActive
      if (!enabled) {
        assert.deepEqual(res, { ok: false, error: 'proactive-disabled' })
        assert.equal(delivered.length, beforeDelivered)
      } else if (!expTarget) {
        assert.deepEqual(res, { ok: false, error: 'no-panel-session' })
        assert.equal(delivered.length, beforeDelivered)
      } else if (deliverError) {
        assert.deepEqual(res, { ok: false, error: deliverError })
        assert.equal(delivered.at(-1).sid, expTarget)
      } else {
        const day = dateKey(nowMs)
        mCounts.set(day, (mCounts.get(day) ?? 0) + 1)
        const msgId = `m-${delivered.length}`
        mRecent = [...mRecent, { at: nowMs, kind: 'manual', sessionId: expTarget, messageId: msgId }].slice(-20)
        if (!mFocused) mUnread = Math.min(mUnread + 1, UNREAD_MAX_STORED)
        assert.equal(res.ok, true)
        assert.equal(res.unreadCount, mUnread)
        assert.equal(res.panelFocused, mFocused)
        assert.equal(delivered.at(-1).sid, expTarget)
      }
    }
    const snap = svc.inspect().store
    assert.equal(snap.unreadCount, mUnread)
    assert.equal(snap.activeSessionId, mActive)
    assert.deepEqual(snap.recent, mRecent)
    assert.equal('panelFocused' in snap, false)
    assert.ok(Object.keys(snap.counts).length <= 14)
  }
})

/* =============================================================== 6. SKILLS */

await test('skills: stateful oracle, legacy seed migration, pagination round-trip, timestamp-cache safety, tools barrier (414bfb9)', async () => {
  assert.deepEqual(SKILL_TOOL_NAMES, ['fish_skill', 'fish_skill_learn'])
  assert.match(skillsPrompt.render(), /fish_skill_learn/)
  assert.doesNotMatch(skillsPrompt.render(), /\bschedule_/)
  assert.equal(SKILL_ID_PATTERN.test('abc-123'), true)
  assert.equal(SKILL_ID_PATTERN.test('Bad'), false)

  const backing = new Map()
  const storage = {
    lockKey: 'b8-daily-prop-skills',
    ensureReady: async () => {},
    listIds: async () => [...backing.keys()],
    read: async id => backing.has(id) ? structuredClone(backing.get(id)) : undefined,
    exists: async id => backing.has(id),
    write: async (id, state, opts) => {
      if (opts?.exclusive && backing.has(id)) throw Object.assign(new Error('exists'), { code: 'CONFLICT' })
      backing.set(id, structuredClone(state))
    },
  }
  const svc = createSkillService({ storage })
  // Library starts empty.
  assert.deepEqual((await svc.run({ action: 'list' })).items, [])

  // Legacy seed heals without losing content.
  backing.set('old-skill', {
    format: 1,
    skillId: 'old-skill',
    snapshots: [{ revision: 1, action: 'seed', reason: 'legacy', createdAt: '2026-11-01T00:00:00.000Z', guide: '# 旧标题\n\n旧正文', experiences: [] }],
  })
  const listed = await svc.run({ action: 'list' })
  assert.equal(listed.items[0].title, '旧标题')
  assert.equal(backing.get('old-skill').snapshots[0].action, 'create')

  // Random create / record / revise / rollback / export / import / paginate sequences.
  const id = 'prop-skill'
  await svc.run({ action: 'create', skillId: id, title: 'T', description: 'D', guide: 'g0-初始指南' })
  const history = [{ revision: 1, guide: 'g0-初始指南', experiences: [] }]
  for (let i = 0; i < 40; i += 1) {
    const cur = history.at(-1)
    const op = rng.pick(['record', 'revise', 'rollback'])
    if (op === 'record') {
      const claim = `claim-${i}`
      const refs = rng.bool() ? [`ref-${i}`] : []
      const res = await svc.run({ action: 'record', skillId: id, claim, evidenceRefs: refs })
      assert.equal(res.revision, cur.revision + 1)
      // Mutate returned experience to ensure no aliasing.
      res.experience.evidenceRefs.push('mutated')
      history.push({
        revision: cur.revision + 1,
        guide: cur.guide,
        experiences: [...cur.experiences, { id: `experience-${cur.revision + 1}`, claim, evidenceRefs: refs }],
      })
    } else if (op === 'revise') {
      const nextGuide = `guide-${i}-` + '界'.repeat(rng.int(1, 30))
      await svc.run({ action: 'revise', skillId: id, section: 'guide', content: nextGuide, reason: `r-${i}`, expectedRevision: cur.revision })
      history.push({ revision: cur.revision + 1, guide: nextGuide, experiences: structuredClone(cur.experiences) })
    } else {
      const target = rng.pick(history)
      await svc.run({ action: 'rollback', skillId: id, revision: target.revision, reason: `rb-${i}`, expectedRevision: cur.revision })
      history.push({ revision: cur.revision + 1, guide: target.guide, experiences: structuredClone(target.experiences) })
    }
    // Verify paginated guide reconstructs losslessly.
    let offset = 0
    let text = ''
    do {
      const page = await svc.run({ action: 'read', skillId: id, section: 'guide', offset, limit: 7 })
      text += page.content
      offset = page.nextOffset
    } while (offset !== null)
    assert.equal(text, history.at(-1).guide)
  }

  // Export/import round-trip preserves all revisions & experiences, refuses overwrite.
  const exported = await svc.run({ action: 'export', skillId: id })
  assert.equal(exported.snapshots.length, history.length)
  const cloneArchive = { ...structuredClone(exported), skillId: 'prop-copy' }
  const imp = await svc.run({ action: 'import', archive: cloneArchive })
  assert.equal(imp.revisionCount, history.length)
  assert.deepEqual(await svc.run({ action: 'export', skillId: 'prop-copy' }), cloneArchive)
  await assert.rejects(() => svc.run({ action: 'import', archive: cloneArchive }), err => err.code === 'CONFLICT')

  // Timestamp cache safety: corrupting one snapshot's createdAt still fails CORRUPT_STATE.
  const corrupt = structuredClone(backing.get(id))
  corrupt.snapshots.at(-1).createdAt = 'not-a-timestamp'
  backing.set('bad-ts', { ...corrupt, skillId: 'bad-ts' })
  await assert.rejects(() => svc.run({ action: 'read', skillId: 'bad-ts' }), err => err.code === 'CORRUPT_STATE')

  // Tool availability barrier & error redaction.
  let enabled = true
  let release
  const ready = new Promise(r => { release = r })
  const tools = createSkillTools(svc, { isAvailable: () => enabled, ready })
  const pending = tools[0].execute({ action: 'list' })
  enabled = false
  release()
  assert.equal((await pending).error.code, 'SKILL_UNAVAILABLE')
})

/* ================================================================ REPORT */

const failures = results.filter(r => !r.ok)
for (const f of failures) {
  console.error(`FAIL ${f.name}`)
  console.error(f.error)
}
if (failures.length > 0) {
  console.error(`b8-daily-properties (seed=0x${SEED.toString(16)}): ${passed}/${results.length} passed`)
  process.exitCode = 1
} else {
  console.log(`b8-daily-properties (seed=0x${SEED.toString(16)}): ${passed}/${results.length} passed`)
}
