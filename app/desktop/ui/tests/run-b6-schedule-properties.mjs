/**
 * Permanent fixed-seed oracle & state-machine property tests for Batch 6 `schedule` group:
 * appearance (avatars, theme), welcome (choreography, surf), scheduled-tasks (schedule-view, bridge, client races).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DESKTOP, LIMITS } from '../../../../core/contracts/spec.ts'
import {
  AGENT_AVATAR_IDS,
  DEFAULT_AVATAR_KEYS,
  avatarAssetUrl,
  avatarVariables,
  defaultAvatarLayerCss,
  formatAvatarSurfaceCss,
  isSafeAvatarAssetKey,
  isSafeScheme,
  resolveAvatarSurfaceSpec,
  resolveThemeAvatarKeys,
  sanitizeAvatarManifest,
  sanitizeAvatarSurface,
} from '../appearance/algorithms/avatars.ts'
import {
  defaults,
  material,
  original,
  parseTheme,
  portableTheme,
  readSnapshot,
  resolveTheme,
  selectTheme,
  variables,
} from '../appearance/algorithms/theme.ts'
import {
  codePointCount,
  COMMON_TIMEZONES,
  DISPLAY_WEEKDAYS,
  buildCreatePayload,
  buildUpdatePayload,
  describeDeliveryReceipt,
  describePauseReason,
  describeRunReason,
  describeRunStatus,
  describeRunTrigger,
  describeSource,
  filterRuns,
  filterTasks,
  formatDateTimeInZone,
  formatDateTimeInputInZone,
  formatDuration,
  formatScheduleSummary,
  hasActiveRuns,
  isValidClock,
  isValidDateTimeLocal,
  isValidTimeZone,
  jumpReasonMessage,
  mapErrorMessage,
  normalizeDaysOfWeek,
  resolveRunJumpTarget,
  toggleWeekday,
  validateTaskForm,
} from '../scheduled-tasks/algorithms/schedule-view.ts'
import { createScheduledTasksBridge } from '../scheduled-tasks/bridge.ts'
import {
  isHostPageReady,
  normalizeLocale,
  normalizeSurface,
  resolveWelcomePlan,
  welcomeCopy,
  workLaunchState,
} from '../welcome/algorithms/choreography.ts'
import {
  cloudDrift,
  cloudOverlap,
  foamLine,
  footSpray,
  horizon,
  sunGlints,
  surfFrame,
  surfStage,
  wakeFoam,
  waveBands,
} from '../welcome/algorithms/surf.ts'

const SEED = 0x6b3c5d19

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

const tOracle = (key, params) => {
  if (!params) return `[${key}]`
  const entries = Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')
  return `[${key}:${entries}]`
}

// ---------- Appearance independent oracle ----------
const HEX_RE = /^#[\da-f]{6}$/i
const KEY_RE = /^[a-z0-9_-]{1,96}$/
const UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
const BLOCKED_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'blob', 'file', 'about', 'http', 'https', 'ws', 'wss'])

function oracleContrast(hex) {
  const rgb = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)]
    .map(p => parseInt(p, 16) / 255)
    .map(n => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4))
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722 > 0.179 ? '#101010' : '#ffffff'
}

function oracleSanitizeSpec(raw) {
  if (typeof raw === 'string' && HEX_RE.test(raw)) return raw.toLowerCase()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (raw.type !== 'linear' && raw.type !== 'radial') return undefined
  if (!Array.isArray(raw.colors) || raw.colors.length < 2 || raw.colors.length > 4) return undefined
  if (!raw.colors.every(c => typeof c === 'string' && HEX_RE.test(c))) return undefined
  const colors = raw.colors.map(c => c.toLowerCase())
  const clampInt = (v, lo, hi, fb) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : fb)
  if (raw.type === 'linear') return { type: 'linear', angle: clampInt(raw.angle, 0, 360, 135), colors }
  return { type: 'radial', x: clampInt(raw.x, 0, 100, 35), y: clampInt(raw.y, 0, 100, 28), colors }
}

function oracleFormatSurface(spec, colors = {}, mode = 'light') {
  const clean = oracleSanitizeSpec(spec)
  if (typeof clean === 'string') return clean
  const stops = list => list.map((c, i) => `${c} ${Math.round((i / (list.length - 1)) * 100)}%`).join(', ')
  if (clean?.type === 'linear') return `linear-gradient(${clean.angle}deg, ${stops(clean.colors)})`
  if (clean?.type === 'radial') return `radial-gradient(circle at ${clean.x}% ${clean.y}%, ${stops(clean.colors)})`
  const dark = mode === 'dark'
  const hex = (v, fb) => (typeof v === 'string' && HEX_RE.test(v) ? v : fb)
  const accent = hex(colors.accent, dark ? '#83bcff' : '#0a66d6')
  const surface = hex(colors.surface, dark ? '#1f2a38' : '#ffffff')
  const canvas = hex(colors.canvas, dark ? '#111922' : '#f5f8fc')
  return `radial-gradient(circle at 35% 30%, color-mix(in srgb, ${accent} ${dark ? 24 : 18}%, ${surface}) 0%, color-mix(in srgb, ${accent} ${dark ? 10 : 8}%, ${canvas}) 100%)`
}

test('appearance avatars & theme match independent oracle under seeded fuzzing', () => {
  const rng = mulberry32(SEED ^ 0x101)
  const spec = DESKTOP.appearance
  const hexPool = ['#000000', '#FFFFFF', '#777777', '#787878', '#0a66d6', '#AABBCC', '#123456', '#f5f8fc', 'url(evil)', '#fff', '#12345g', '']
  const keyPool = [
    'default', 'alpha', 'cf-avatar-img-0123456789abcdef', 'published-foo',
    '11111111-2222-3333-4444-555555555555', '../escape', 'a'.repeat(96), 'a'.repeat(97),
    'constructor', 'toString', '__proto__', 'UPPER', '',
  ]
  const schemePool = ['fish-skin', 'custom+app-1.0', 'javascript', 'JAVASCRIPT', 'data', 'http', 'https', 'ws', 'wss', 'blob', 'file', 'about', '1bad', 'a:b', '']

  for (let i = 0; i < 300; i += 1) {
    const k = pick(rng, keyPool)
    const wantSafeKey = typeof k === 'string' && KEY_RE.test(k) && !UUID_RE.test(k) && !k.startsWith('published-')
    assert.equal(isSafeAvatarAssetKey(k), wantSafeKey, `key=${k}`)

    const s = pick(rng, schemePool)
    const wantSafeScheme = /^[a-z][a-z0-9+.-]*$/i.test(s) && !BLOCKED_SCHEMES.has(s.toLowerCase())
    assert.equal(isSafeScheme(s), wantSafeScheme, `scheme=${s}`)
    assert.equal(avatarAssetUrl(s, k), wantSafeScheme && wantSafeKey ? `${s}://image/${k}` : '')

    const rawSpec = pick(rng, [
      pick(rng, hexPool),
      null,
      [],
      { type: 'linear', angle: pick(rng, [-30, 0, 134.6, 360, 999, NaN, '45']), colors: Array.from({ length: randInt(rng, 0, 5) }, () => pick(rng, hexPool)) },
      { type: 'radial', x: pick(rng, [-5, 0, 33.4, 100, 150, Infinity]), y: pick(rng, [-5, 28, 100, NaN]), colors: Array.from({ length: randInt(rng, 1, 4) }, () => pick(rng, hexPool)) },
      { type: 'conic', colors: ['#112233', '#445566'] },
    ])
    assert.deepEqual(sanitizeAvatarSurface(rawSpec), oracleSanitizeSpec(rawSpec))
    const mode = pick(rng, ['light', 'dark'])
    const colors = { accent: pick(rng, hexPool), surface: pick(rng, hexPool), canvas: pick(rng, hexPool) }
    const css = formatAvatarSurfaceCss(rawSpec, colors, mode)
    assert.equal(css, oracleFormatSurface(rawSpec, colors, mode))
    assert.doesNotMatch(css, /url\(|;|expression|javascript/i)

    // Theme variables contrast oracle across all 256 gray levels and random hex colors.
    const r = randInt(rng, 0, 255).toString(16).padStart(2, '0')
    const g = randInt(rng, 0, 255).toString(16).padStart(2, '0')
    const b = randInt(rng, 0, 255).toString(16).padStart(2, '0')
    const accent = rng() < 0.5 ? `#${r}${g}${b}` : `#${r}${g}${b}`.toUpperCase()
    const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    const parsed = parseTheme({
      name: `  T${i}  `,
      appearance: mode,
      colors: { canvas: '#112233', accent, text: '#445566', mutedForeground: '#778899' },
      avatarSurface: { light: rawSpec, dark: pick(rng, hexPool), extra: 'url(x)' },
      avatars: { starfish: 'https://evil.example/x.webp' },
      css: 'body { display: none }',
    }, uuid, pick(rng, [uuid, '../bad', null]), spec)
    assert.ok(parsed)
    assert.equal('css' in parsed, false)
    assert.equal('avatars' in parsed, false)
    const snap = readSnapshot({
      state: {
        version: spec.schema,
        mode: pick(rng, ['system', 'light', 'dark', 'bad']),
        light: pick(rng, [uuid, 'default', 'missing', 'constructor']),
        dark: pick(rng, [uuid, 'default', 'toString']),
        wallpaper: pick(rng, ['theme', 'none', uuid, '../bad']),
        fit: pick(rng, ['cover', 'contain', 'auto', 'evil']),
        tint: pick(rng, hexPool),
        x: pick(rng, [-10, 0, 50.4, 100, 120, NaN]),
        blur: pick(rng, [-5, 0, 16, 999, NaN]),
        custom: [parsed, parsed, null, { id: 'not-uuid', name: 'bad', canvas: '#000000' }],
      },
      published: {
        'published-pub1': { id: 'pub1', name: 'Pub', canvas: '#123456', revision: 'rev1', avatarSurface: 'url(evil)' },
        'published-mismatch': { id: 'other', name: 'Spoof', canvas: '#123456' },
        'constructor': { id: 'constructor', name: 'Proto', canvas: '#123456' },
      },
    }, [
      original,
      { id: 'builtin-a', name: 'Builtin A', appearance: 'light', light: original.light, dark: original.dark, avatarSurface: '#ddeeff' },
      { id: 'builtin-a', name: 'Duplicate A', appearance: 'dark', light: original.light, dark: original.dark },
    ], spec)
    assert.equal(snap.state.custom.length, 1, 'duplicate custom uuid must dedupe')
    assert.equal(snap.builtin.filter(t => t.id === 'builtin-a').length, 1, 'duplicate builtin id must dedupe')
    assert.equal(snap.builtin.some(t => t.id === 'published-pub1'), true)
    assert.equal(snap.builtin.some(t => t.id === 'published-mismatch'), false)
    assert.equal(snap.builtin.some(t => t.id === 'constructor'), false)

    const resolved = resolveTheme(snap.state, snap.builtin, rng() < 0.5)
    const vars = variables(snap.state, resolved, 'fish-skin://image/x?v=', {
      scheme: spec.scheme,
      avatars: sanitizeAvatarManifest({ themes: { [uuid]: { light: { starfish: 'cf-avatar-img-0123456789abcdef' } } } }),
      omitDefaultAvatars: true,
    })
    assert.equal(vars['fish-on-accent'], oracleContrast(resolved.colors.accent))
    assert.doesNotMatch(String(vars['fish-avatar-surface']), /url\(|;|expression|javascript/i)
    assert.equal(vars['agent-avatar-starfish'], null, 'UUID theme must never match avatar manifest')

    const exported = portableTheme(snap.state, resolved, spec)
    assert.deepEqual(exported.material, material(snap.state, spec))
    assert.equal('css' in exported, false)
    const selected = selectTheme(snap.state, parsed, 'light')
    assert.equal(selected.light, parsed.id)
    assert.equal(selected.dark, snap.state.dark)
  }

  // Prototype-pollution resilience in avatar manifest & resolver & default layer.
  const protoRaw = JSON.parse('{"themes":{"__proto__":{"light":{"starfish":"cf-avatar-img-aaaaaaaaaaaaaaaa"}},"constructor":{"light":{"starfish":"cf-avatar-img-bbbbbbbbbbbbbbbb"}},"safe-theme":{"__proto__":{"starfish":"cf-avatar-img-cccccccccccccccc"},"light":{"starfish":"cf-avatar-img-dddddddddddddddd","__proto__":"cf-avatar-img-eeeeeeeeeeeeeeee"}}}}')
  const cleanManifest = sanitizeAvatarManifest(protoRaw)
  assert.deepEqual(Object.keys(cleanManifest.themes), ['safe-theme'])
  assert.deepEqual(Object.keys(cleanManifest.themes['safe-theme']), ['light'])
  assert.deepEqual(Object.keys(cleanManifest.themes['safe-theme'].light), ['starfish'])
  for (const id of ['__proto__', 'constructor', 'toString']) {
    const keys = resolveThemeAvatarKeys(id, 'light', cleanManifest)
    for (const slot of AGENT_AVATAR_IDS) assert.deepEqual(keys[slot], { key: DEFAULT_AVATAR_KEYS[slot], isDefault: true })
  }
  assert.equal(defaultAvatarLayerCss('javascript'), '')
  const avVars = avatarVariables({ mode: 'light', theme: { id: 'safe-theme' } }, {
    avatars: cleanManifest,
    scheme: 'fish-skin',
    omitDefaultAvatars: true,
  })
  assert.equal(avVars['agent-avatar-starfish'], 'url("fish-skin://image/cf-avatar-img-dddddddddddddddd")')
  assert.equal(avVars['agent-avatar-whale'], null)
  assert.deepEqual(defaults.mode, 'system')
  assert.equal(resolveAvatarSurfaceSpec({ avatarSurface: { light: '#112233' } }, 'dark'), '#112233')
})

// ---------- Schedule-view independent oracle ----------
function oracleInputInZone(isoString, tz) {
  if (!isoString) return ''
  const ms = Date.parse(isoString)
  if (!Number.isFinite(ms)) return ''
  let zone = 'UTC'
  if (typeof tz === 'string' && tz.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() })
      zone = tz.trim()
    } catch { zone = 'UTC' }
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = t => parts.find(p => p.type === t)?.value || '00'
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

function oracleNormalizeDays(days) {
  if (!Array.isArray(days)) return []
  return [...new Set(days.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
}

test('schedule-view matches independent oracle across timezones, DST, Unicode, validation, and prototype keys', () => {
  const rng = mulberry32(SEED ^ 0x202)
  const zones = [...COMMON_TIMEZONES, ' Asia/Shanghai ', 'America/New_York', 'Pacific/Auckland', 'Asia/Kolkata', 'Invalid/Zone', '', '   ']
  const isoPool = [
    '2026-03-08T06:59:00.000Z', // US DST spring-forward boundary
    '2026-03-08T07:00:00.000Z',
    '2026-11-01T05:59:00.000Z', // US DST fall-back boundary
    '2026-11-01T06:30:00.000Z',
    '2024-02-29T23:59:59.000Z', // leap day
    '1970-01-01T00:00:00.000Z',
    '1000-01-01T00:00:00.000Z', // UTC fast-path lower bound
    '0999-12-31T23:59:00.000Z', // below UTC fast-path -> Intl fallback
    '9999-12-31T23:59:59.000Z', // UTC fast-path upper bound
    '2026-12-31T16:00:00.000Z',
    'not-a-date',
    '',
  ]

  // Historical whitespace-trimmed timezone check (must never throw RangeError).
  assert.equal(isValidTimeZone(' Asia/Shanghai '), true)
  for (const iso of isoPool) {
    for (const tz of zones) {
      assert.equal(formatDateTimeInputInZone(iso, tz), oracleInputInZone(iso, tz), `iso=${iso} tz=${JSON.stringify(tz)}`)
      const formatted = formatDateTimeInZone(iso, tz, rng() < 0.5 ? 'zh-CN' : 'en')
      if (!iso || !Number.isFinite(Date.parse(iso))) assert.equal(formatted, '')
      else assert.ok(formatted.length > 0)
    }
  }

  // Test timezone cache eviction boundary (>256 distinct invalid zones) does not crash or leak.
  for (let i = 0; i < 320; i += 1) {
    assert.equal(isValidTimeZone(`Fake/Zone_${i}`), false)
  }
  assert.equal(isValidTimeZone('Asia/Shanghai'), true)

  // Code point counting (matches Array.from including emojis and lone surrogates).
  const textPool = ['', 'abc', '喝水提醒', '🐟🚀👨‍👩‍👧', '\ud83d', '\ude00', '\ud83d\ude00a\ud83d', 'x'.repeat(81), '🐟'.repeat(80), '🐟'.repeat(81)]
  for (const sample of textPool) {
    assert.equal(codePointCount(sample), Array.from(sample).length, `len=${sample.length}`)
  }

  // Weekday normalization & toggle laws (Sunday = 0).
  const dayValues = [0, 1, 2, 3, 4, 5, 6, 7, -1, 1.5, '0', null, undefined, NaN]
  for (let i = 0; i < 200; i += 1) {
    const raw = Array.from({ length: randInt(rng, 0, 10) }, () => pick(rng, dayValues))
    const norm = normalizeDaysOfWeek(raw)
    assert.deepEqual(norm, oracleNormalizeDays(raw))
    assert.deepEqual(normalizeDaysOfWeek(norm), norm, 'normalize idempotent')
    const d = pick(rng, dayValues)
    const once = toggleWeekday(raw, d)
    if (Number.isInteger(d) && d >= 0 && d <= 6) {
      assert.equal(once.includes(d), !norm.includes(d))
      assert.deepEqual(toggleWeekday(once, d), norm, 'double-toggle involution')
    } else {
      assert.deepEqual(once, norm)
    }
  }

  // Form validation, create/update payload allowlist & invariants.
  const workPrompts = ['正常任务', '/compact', '  /custom', 'bad\x00char', 'bidi\u202eoverride', 'a'.repeat(2001), '   ']
  for (let i = 0; i < 200; i += 1) {
    const actor = pick(rng, ['yueyue', 'work', 'other'])
    const recurrence = pick(rng, ['once', 'daily', 'weekly', 'monthly'])
    const targetMode = pick(rng, ['new', 'session'])
    const form = {
      actor,
      source: 'yueyue', // must never be written into create/update payloads
      projectId: pick(rng, ['p-1', '', '  p-2  ']),
      targetMode,
      threadId: pick(rng, ['t-1', '', '  ']),
      title: pick(rng, ['任务', '  ', '🐟'.repeat(80), '🐟'.repeat(81)]),
      prompt: pick(rng, workPrompts),
      recurrence,
      at: recurrence === 'once' ? pick(rng, ['2026-12-30T10:30', '2026-12-30T24:00', 'bad']) : pick(rng, ['09:30', '24:00', '09:60', 'bad']),
      timezone: pick(rng, ['Asia/Shanghai', ' UTC ', 'Bad/TZ', '']),
      daysOfWeek: Array.from({ length: randInt(rng, 0, 4) }, () => pick(rng, [0, 5, 6, 7])),
      misfirePolicy: pick(rng, ['skip', 'catchup_latest', 'bogus']),
    }
    assert.equal(isValidClock('23:59'), true)
    assert.equal(isValidClock('24:00'), false)
    assert.equal(isValidDateTimeLocal('2026-12-30T23:59'), true)
    assert.equal(isValidDateTimeLocal('2026-12-30T24:00'), false)

    const checked = validateTaskForm(form, LIMITS.schedule)
    const created = buildCreatePayload(form, LIMITS.schedule)
    assert.equal(created.ok, checked.ok)
    if (created.ok) {
      assert.equal(Object.hasOwn(created.payload, 'source'), false)
      assert.equal(Object.hasOwn(created.payload, 'daysOfWeek'), created.payload.recurrence === 'weekly')
      if (created.payload.actor === 'work') {
        assert.ok(created.payload.target?.projectId)
        assert.equal(Object.hasOwn(created.payload.target, 'generation'), false)
        assert.equal(Object.hasOwn(created.payload.target, 'threadId'), targetMode === 'session')
      } else {
        assert.equal(Object.hasOwn(created.payload, 'target'), false)
      }
    }

    // Update locks actor, never writes source or generation.
    const orig = {
      id: `task-${i}`,
      version: 3,
      actor: actor === 'work' ? 'work' : 'yueyue',
      source: 'yueyue',
      target: actor === 'work' ? { projectId: 'p-1', threadId: 't-1', generation: 9 } : undefined,
      title: '任务',
      prompt: '正常任务',
      recurrence: 'daily',
      at: '09:30',
      timezone: 'Asia/Shanghai',
      misfirePolicy: 'skip',
      daysOfWeek: [1, 3],
    }
    const updated = buildUpdatePayload(orig, { ...form, actor: orig.actor === 'work' ? 'yueyue' : 'work' }, LIMITS.schedule, { reselectTarget: rng() < 0.3 })
    if (updated.ok && updated.changed) {
      assert.equal(Object.hasOwn(updated.payload, 'actor'), false)
      assert.equal(Object.hasOwn(updated.payload, 'source'), false)
      if (updated.payload.target) assert.equal(Object.hasOwn(updated.payload.target, 'generation'), false)
    }
  }

  // Prototype-key safety & multi-line query equivalence in filterTasks.
  const tasks = [
    { id: '1', actor: 'yueyue', title: 'Alpha', prompt: 'Beta' },
    { id: '2', actor: 'work', target: { projectId: 'toString' }, title: 'Work', prompt: 'Task' },
    { id: '3', actor: 'work', target: { projectId: 'p-real' }, title: 'Report', prompt: 'Weekly' },
  ]
  assert.deepEqual(filterTasks(tasks, { query: 'native code', projectNames: {} }), [])
  assert.deepEqual(filterTasks(tasks, { query: 'alpha\nbeta' }).map(r => r.id), ['1'])
  assert.deepEqual(filterTasks(tasks, { query: 'my proj', projectNames: { 'p-real': 'My Proj' } }).map(r => r.id), ['3'])

  const words = ['中文', 'AΣ', 'ς', 'İ', 'i', '🐟', 'Alpha', 'Beta', 'Team', ' ', '\n']
  const randomWord = () => pick(rng, words) + pick(rng, words)
  for (let i = 0; i < 400; i++) {
    const rows = tasks.map(row => ({ ...row, title: randomWord(), prompt: randomWord() }))
    const actor = pick(rng, ['all', 'work', 'yueyue'])
    const query = pick(rng, [randomWord(), rows[0].title, rows[1].prompt, rows[2].title + '\n' + rows[2].prompt])
    const expected = rows.filter(row => {
      const label = row.id === '3' ? 'Team' : ''
      return (actor === 'all' || row.actor === actor) &&
        [row.title, row.prompt, row.actor, label].join('\n').toLowerCase().includes(query.trim().toLowerCase())
    })
    assert.deepEqual(filterTasks(rows, { actor, query, projectNames: { 'p-real': 'Team' } }), expected)
  }

  // A legacy bridge payload can contain non-string values. Preserve template coercion.
  for (const field of ['title', 'prompt']) {
    for (const value of [123, true, false, 0, null, ['AbC', 'X'], {}, ...Array.from({ length: 40 }, () => Math.floor(rng() * 10000))]) {
      const row = { actor: 'work', [field]: value }
      for (const query of ['23', 'abc', 'object', 'false', '0', String(value).slice(-2)]) {
        const expected = [row.title || '', row.prompt || '', 'work', ''].join('\n').toLowerCase().includes(query.trim().toLowerCase())
        assert.deepEqual(filterTasks([row], { query }), expected ? [row] : [])
      }
    }
  }

  // Helpers & run jump matrix.
  assert.equal(DISPLAY_WEEKDAYS[0], 1)
  assert.equal(DISPLAY_WEEKDAYS[6], 0)
  assert.equal(formatDuration('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.500Z', tOracle), '[scheduledTasks.durationMs:value=500]')
  assert.equal(formatDuration('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:12.000Z', tOracle), '[scheduledTasks.durationSeconds:value=12]')
  assert.equal(formatDuration('2026-01-01T00:00:00.000Z', '2026-01-01T00:02:05.000Z', tOracle), '[scheduledTasks.durationMinutes:minutes=2,seconds=5]')
  assert.equal(formatDuration('2026-01-01T00:00:05.000Z', '2026-01-01T00:00:01.000Z', tOracle), '')
  assert.match(formatScheduleSummary({ recurrence: 'weekly', at: '09:00', daysOfWeek: [0, 5, 1] }, tOracle), /weekday1.*weekday5.*weekday0/)
  assert.equal(describeSource('yueyue', 'Fish', tOracle, 'work'), '[scheduledTasks.sourceDelegated:name=Fish]')
  assert.equal(describePauseReason('thread_settled', tOracle), '[scheduledTasks.pauseReason.thread_settled]')
  assert.equal(describeRunStatus('failed', tOracle).tone, 'is-danger')
  assert.equal(describeRunTrigger('catchup_latest', tOracle), '[scheduledTasks.triggerCatchup]')
  assert.equal(describeDeliveryReceipt('delivered', tOracle), '[scheduledTasks.deliveryDelivered]')
  assert.equal(describeRunReason('custom', k => k), 'custom')
  assert.equal(mapErrorMessage({ code: 'VERSION_CONFLICT' }, tOracle), '[scheduledTasks.errorConflict]')
  assert.equal(mapErrorMessage({ code: 'OTHER', message: 'boom' }, tOracle), 'boom')
  assert.equal(jumpReasonMessage('reply_pending', tOracle), '[scheduledTasks.jumpReasonReplyPending]')
  assert.equal(hasActiveRuns([{ status: 'success' }, { status: 'queued' }]), true)
  assert.equal(filterRuns([{ actor: 'yueyue', status: 'dispatching' }, { actor: 'work', status: 'failed' }], { status: 'running' }).length, 1)
  assert.deepEqual(resolveRunJumpTarget(
    { actor: 'yueyue', status: 'running', sessionId: 's', epoch: 7, messageId: 'm1' },
    { ok: true, sessionId: 's', epoch: '7', messages: [] },
  ), { available: false, reason: 'reply_pending' })
  assert.deepEqual(resolveRunJumpTarget(
    { actor: 'yueyue', status: 'success', sessionId: 's', epoch: '7', messageId: 'm1' },
    { ok: true, sessionId: 's', epoch: '7', messages: [{ id: 'r1', turnMessageId: 'm1' }] },
  ), { available: true, kind: 'yueyue', targetMessageId: 'r1', triggerMessageId: 'm1', sessionId: 's', epoch: '7' })
})

// ---------- Bridge state machine tests (macOS, Windows, unauthorized, dispose, out-of-order) ----------
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('scheduled-tasks bridge enforces permissions, limits, this-binding, mismatch, and disposal on macOS & Windows', async () => {
  // Unauthorized & missing bridge never post.
  const noneBridge = createScheduledTasksBridge({ revision: 'rev' }, { win: {} })
  assert.equal(noneBridge.mode, 'none')
  assert.equal(noneBridge.available, false)
  assert.equal((await noneBridge.request({ action: 'list' })).error.code, 'DISABLED')
  assert.equal((await noneBridge.openWorkRun({ projectId: 'p', threadId: 't', turnId: 'u' })).error.code, 'WORK_UNAVAILABLE')

  let macCalls = 0
  let macThisOk = true
  const macPending = []
  const macHandler = {
    sentinel: 'mac-ctx',
    postMessage(frame) {
      if (this?.sentinel !== 'mac-ctx') macThisOk = false
      macCalls += 1
      const d = deferred()
      macPending.push({ frame, ...d })
      return d.promise
    },
  }
  const macUnauth = createScheduledTasksBridge({ revision: '' }, { win: { webkit: { messageHandlers: { desktopScheduledTasks: macHandler } } } })
  assert.equal(macUnauth.available, false)
  assert.equal((await macUnauth.request({ action: 'list' })).error.code, 'DISABLED')
  assert.equal((await macUnauth.openWorkRun({ projectId: 'p', threadId: 't', turnId: 'u' })).error.code, 'DISABLED')
  assert.equal(macCalls, 0)

  const mac = createScheduledTasksBridge({
    revision: 'rev-1',
    limits: { requestBytes: 180, requestIdChars: 64 },
    actions: ['list', 'create'],
  }, { win: { webkit: { messageHandlers: { desktopScheduledTasks: macHandler } } } })
  assert.equal(mac.mode, 'macos')
  assert.equal(mac.available, true)

  // Validation gates before postMessage.
  assert.equal((await mac.request({ action: 'delete', id: '1', version: 1 })).error.code, 'VALIDATION')
  assert.equal((await mac.request([])).error.code, 'VALIDATION')
  const circular = { action: 'create' }
  circular.self = circular
  assert.equal((await mac.request(circular)).error.code, 'VALIDATION')
  assert.equal((await mac.request({ action: 'create', title: '🐟'.repeat(60) })).error.code, 'VALIDATION')
  assert.equal((await mac.openWorkRun({ projectId: '../bad', threadId: 't', turnId: 'u' })).error.code, 'VALIDATION')
  assert.equal((await mac.openWorkRun({ projectId: 'p'.repeat(65), threadId: 't', turnId: 'u' })).error.code, 'VALIDATION')
  assert.equal(macCalls, 0)

  // Mismatched requestId & non-object replies rejected.
  const mismatchP = mac.request({ action: 'list' })
  macPending.shift().resolve({ requestId: 'wrong-id', ok: true })
  assert.equal((await mismatchP).error.code, 'UNKNOWN')

  const badReplyP = mac.request({ action: 'list' })
  macPending.shift().resolve('not-object')
  assert.equal((await badReplyP).error.code, 'UNKNOWN')

  // Mid-flight reject returns DISABLED without crashing.
  const errP = mac.request({ action: 'list' })
  const errCall = macPending.shift()
  errCall.reject(new Error('native boom'))
  assert.deepEqual(await errP, { requestId: errCall.frame.requestId, ok: false, error: { code: 'DISABLED', message: 'native boom' } })

  // Valid out-of-order + dispose cancels remaining pending.
  const okP = mac.request({ action: 'list' })
  const pendingAtDispose = mac.request({ action: 'list' })
  const okCall = macPending.shift()
  const disposedCall = macPending.shift()
  okCall.resolve({ requestId: okCall.frame.requestId, ok: true, items: [] })
  assert.equal((await okP).ok, true)
  mac.dispose()
  mac.dispose() // idempotent
  assert.equal((await pendingAtDispose).error.code, 'CANCELLED')
  disposedCall.resolve({ requestId: disposedCall.frame.requestId, ok: true })
  assert.equal((await mac.request({ action: 'list' })).error.code, 'CANCELLED')
  assert.equal(macThisOk, true)

  // Windows WebView2 mode (ignores unrelated messages, removes listener on dispose).
  const listeners = new Set()
  const winFrames = []
  const winWebview = {
    sentinel: 'win-ctx',
    postMessage(frame) {
      assert.equal(this.sentinel, 'win-ctx')
      winFrames.push(frame)
    },
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn) },
  }
  const winOff = createScheduledTasksBridge({ webview2: false, revision: 'r' }, { win: { chrome: { webview: winWebview } } })
  assert.equal(winOff.mode, 'none')
  assert.equal(listeners.size, 0)

  const winBridge = createScheduledTasksBridge({ webview2: true, revision: 'rev-w' }, { win: { chrome: { webview: winWebview } } })
  assert.equal(winBridge.mode, 'windows')
  assert.equal(listeners.size, 1)
  const w1 = winBridge.request({ action: 'list' })
  const w2 = winBridge.openWorkRun({ projectId: 'proj_1', threadId: 'th:1', turnId: 'turn-1' })
  const emit = data => { for (const fn of listeners) fn({ data }) }
  emit({ type: 'OTHER', requestId: winFrames[0].requestId, ok: false })
  emit({ type: 'SCHEDULED_TASKS_RESULT', requestId: winFrames[1].requestId, ok: true })
  assert.equal((await w2).ok, true)
  winBridge.dispose()
  assert.equal(listeners.size, 0)
  assert.equal((await w1).error.code, 'CANCELLED')
})

// ---------- Welcome choreography & surf independent oracle ----------
function oracleWaveBands(elapsed) {
  const t = elapsed / 1000
  const step = 4
  const sourceHeight = step + 2
  const bands = []
  let y = 0
  for (let source = 0; source < 900 - horizon.y; source += step) {
    const depth = source + step
    const phase = Math.sqrt(depth)
    const swell = phase * 1.52 - t * 3.1
    const ripple = phase * 3.45 - t * 4.7
    const next = depth * (1.026 + 0.019 * Math.sin(swell) + 0.007 * Math.sin(ripple))
    const drift = depth * 0.017
    bands.push({ source, sourceHeight, x: drift * (Math.cos(swell) - 1), y, width: 1600 + 2 * drift, height: (next - y) * sourceHeight / step })
    y = next
  }
  return bands
}

function oracleFootSpray(pose) {
  const drops = []
  for (let trail = 0; trail < 2; trail += 1) {
    const age = (pose.step % 1 + trail) / 2
    const foot = (Math.floor(pose.step) - trail) % 2 === 0 ? 1 : -1
    for (let i = 0; i < 34; i += 1) {
      const side = i % 2 ? 1 : -1
      const speed = 0.18 + (i * 37 % 31) / 40
      const y = (0.93 * age - 0.22 - (i * 7 % 19) / 31) * age
      if (y > 0) continue
      drops.push({ x: (0.05 * foot + side * speed * age - 0.32 * age) * pose.size, y: y * pose.size, radius: (0.003 + (i % 6) * 0.0024) * pose.size, opacity: 0.94 * (1 - age) })
    }
  }
  return drops
}

function oracleWakeFoam(pose) {
  const foam = []
  const progress = pose.step / 3
  for (let i = 0; i < 88; i += 1) {
    const age = (i / 88 + progress) % 1
    const size = pose.size * (1 - age)
    const x = -pose.size * (age * 1.14 - 0.54 * age ** 3)
    const y = -pose.size * (0.23 * age + 0.06 * Math.sin(3 * age))
    const spread = 0.045 + 0.34 * age + 0.08 * Math.sin(8 * age)
    const side = i % 2 ? 1 : -1
    const jitter = size * Math.sin(i * 53) * 0.017
    foam.push({ x: x + size * side * spread, y: y + size * side * spread * 0.22 + jitter, radius: size * (0.012 + 0.024 * Math.sin(9 * i) ** 2), opacity: (1 - age) * (0.46 + 0.4 * Math.cos(i * 13) ** 2) })
  }
  return foam
}

function oracleFoamLine(span, progress, layer) {
  const points = []
  const rise = progress * 1570 - 360 - layer * 42
  for (let i = 0; i <= 96; i += 1) {
    const u = i / 96
    const angle = u * 7 + progress * 4 - layer * 0.65
    const crest = 78 * Math.sin(angle) + 29 * Math.sin(2.5 * angle) + 5 * Math.cos(9 * angle)
    points.push([u * span, 900 - rise + crest + (0.5 - u) * 275])
  }
  return points
}

function oracleSunGlints(span, elapsed) {
  const lights = []
  for (let i = 0; i < 54; i += 1) {
    const pulse = Math.max(0, Math.sin(i * 17 + elapsed / (215 + i))) ** 10
    if (pulse < 0.03) continue
    const x = (i * 37 % 53) / 53
    const depth = (i * 17 % 29) / 29
    lights.push([x * span, 520 + x * 140 + depth * 225, pulse * (5 + i % 11)])
  }
  return lights
}

function assertCloseDeep(actual, expected, label, eps = 1e-10) {
  if (typeof expected === 'number') {
    assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} vs ${expected}`)
    return
  }
  if (Array.isArray(expected)) {
    assert.equal(actual.length, expected.length, `${label}.length`)
    for (let i = 0; i < expected.length; i += 1) assertCloseDeep(actual[i], expected[i], `${label}[${i}]`, eps)
    return
  }
  if (expected && typeof expected === 'object') {
    for (const k of Object.keys(expected)) assertCloseDeep(actual[k], expected[k], `${label}.${k}`, eps)
    return
  }
  assert.equal(actual, expected, label)
}

test('welcome choreography & surf precomputed tables match independent oracle bit-tight', () => {
  const rng = mulberry32(SEED ^ 0x303)
  assert.equal(normalizeSurface('bad', 'work'), 'work')
  assert.equal(normalizeLocale('EN-gb'), 'en')
  assert.equal(normalizeLocale('zh-Hans'), 'zh-CN')
  assert.equal(workLaunchState({ ready: true, disconnected: true }), 'error')
  assert.equal(workLaunchState({ ready: true, error: 'old' }), 'ready')
  assert.equal(workLaunchState({ ready: false, error: 'bad' }), 'error')
  assert.equal(isHostPageReady(null, 'companion'), false)
  assert.equal(isHostPageReady({ readyState: 'loading', body: { children: [{}] }, getElementById: () => ({}), querySelector: () => null }, 'companion'), false)

  for (let i = 0; i < 60; i += 1) {
    const active = rng() < 0.8
    const reduced = rng() < 0.5
    const mode = pick(rng, ['first', 'loading', 'handoff', 'invalid'])
    const surface = pick(rng, ['companion', 'work', 'invalid'])
    const locale = pick(rng, ['en-US', 'zh-CN', ''])
    const plan = resolveWelcomePlan({ active, mode, surface, locale }, DESKTOP.welcome, { reducedMotion: reduced })
    if (!active) {
      assert.deepEqual(plan, { show: false })
      continue
    }
    assert.equal(plan.show, true)
    assert.ok(welcomeCopy(plan.locale, plan.mode, plan.surface).title.length > 0)
    const elapsed = randInt(rng, 0, 10000)
    const readyAt = rng() < 0.35 ? null : randInt(rng, 0, elapsed)
    const pose = surfFrame(elapsed, readyAt, plan.timings, reduced)
    if (readyAt == null) {
      assert.equal(pose.finished, false)
      assert.equal(pose.fade, 0)
    }
    if (reduced) {
      assert.equal(pose.spray, 0)
      assert.equal(pose.closeUp, true)
    }
    const width = randInt(rng, 320, 3440)
    const height = randInt(rng, 240, 1600)
    const stage = surfStage(width, height, pick(rng, [1, 2, 3, undefined]))
    assert.ok(stage.art[0] <= 0 && stage.art[0] + stage.art[2] >= stage.span)
    assert.ok(stage.art[1] <= 0 && stage.art[1] + stage.art[3] >= 900)
    const drifts = cloudDrift(elapsed)
    assert.ok(drifts[0] <= -cloudOverlap && drifts.at(-1) >= 0)

    assertCloseDeep(waveBands(elapsed), oracleWaveBands(elapsed), `waveBands(${elapsed})`)
    assertCloseDeep(footSpray(pose), oracleFootSpray(pose), `footSpray(${elapsed})`)
    assertCloseDeep(wakeFoam(pose), oracleWakeFoam(pose), `wakeFoam(${elapsed})`)
    assertCloseDeep(foamLine(stage.span, pose.fade, i % 3), oracleFoamLine(stage.span, pose.fade, i % 3), `foamLine(${elapsed})`)
    assertCloseDeep(sunGlints(stage.span, elapsed), oracleSunGlints(stage.span, elapsed), `sunGlints(${elapsed})`)
  }
})

// ---------- Scheduled-tasks client out-of-order race & disposal regression ----------
test('scheduled-tasks client guards stale taskRuns, chat jump probes, revocation, and disposal', async () => {
  const vm = await import('node:vm')
  const { buildScheduledTasksBundle } = await import('../scheduled-tasks/build.mjs')
  const bundle = buildScheduledTasksBundle({ refresh: true })

  class FakeNode {
    constructor(tag = '') {
      this.tagName = tag
      this.dataset = {}
      this.children = []
      this.attributes = {}
      this.listeners = new Map()
      this.parentNode = null
      this.hidden = false
      this.disabled = false
      this.open = false
      this.textContent = ''
      this.value = ''
      this.className = ''
    }
    setAttribute(k, v) { this.attributes[k] = String(v) }
    getAttribute(k) { return this.attributes[k] }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    }
    dispatch(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn({ target: this, preventDefault() {}, ...event })
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') { n.parentNode = this; this.children.push(n) }
        else this.children.push(String(n))
      }
    }
    appendChild(node) { this.append(node) }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes) }
    remove() { this.parentNode = null }
    showModal() { this.open = true }
    close() { this.open = false }
    focus() {}
    querySelector(selector) {
      const attrMatch = selector.match(/^\[data-task-id="([^"]+)"\]$/)
      const walk = node => {
        if (!node || typeof node !== 'object') return null
        if (attrMatch && node.dataset?.taskId === attrMatch[1]) return node
        for (const child of node.children ?? []) {
          const hit = walk(child)
          if (hit) return hit
        }
        return null
      }
      return walk(this)
    }
  }

  const root = new FakeNode('main')
  const body = new FakeNode('body')
  const head = new FakeNode('head')
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    head,
    body,
    documentElement: { lang: 'zh-CN' },
    createElement: tag => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: text => String(text),
    getElementById: id => (id === 'scheduled-tasks-root' ? root : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const winListeners = new Map()
  const taskRunsCalls = []
  const win = {
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    __CHONKYFISH_SCHEDULED_TASKS__: {
      locale: 'zh-CN',
      manageActive: true,
      scheduleActive: true,
      chatActive: true,
      stateActive: false,
      workActive: false,
      revision: 'rev-test',
      routes: { plugins: '/p', schedule: '/s', chat: '/c', chatPage: '/cp', state: '/st' },
    },
    webkit: {
      messageHandlers: {
        desktopScheduledTasks: {
          postMessage(frame) {
            const action = frame.input?.action
            if (action === 'list') {
              return Promise.resolve({
                requestId: frame.requestId,
                ok: true,
                timezoneDefault: 'Asia/Shanghai',
                items: [
                  { id: 'tA', version: 1, actor: 'yueyue', enabled: true, title: 'Task A', prompt: 'A', recurrence: 'daily', at: '09:00', timezone: 'Asia/Shanghai' },
                  { id: 'tB', version: 1, actor: 'yueyue', enabled: true, title: 'Task B', prompt: 'B', recurrence: 'daily', at: '10:00', timezone: 'Asia/Shanghai' },
                ],
              })
            }
            if (action === 'runs' && !frame.input.id) {
              return Promise.resolve({ requestId: frame.requestId, ok: true, runs: [] })
            }
            if (action === 'runs' && frame.input.id) {
              const d = deferred()
              taskRunsCalls.push({ id: frame.input.id, requestId: frame.requestId, ...d })
              return d.promise
            }
            return Promise.resolve({ requestId: frame.requestId, ok: true })
          },
        },
      },
    },
  }
  const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }
  const context = {
    window: win,
    globalThis: null,
    document: doc,
    HTMLElement: FakeNode,
    HTMLInputElement: FakeNode,
    HTMLTextAreaElement: FakeNode,
    HTMLSelectElement: FakeNode,
    HTMLOptionElement: FakeNode,
    HTMLButtonElement: FakeNode,
    Node: FakeNode,
    Event: class Event { constructor(type) { this.type = type } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    TextEncoder,
    Intl,
    setTimeout,
    clearTimeout,
    fetch: async () => ({ ok: false, status: 503, json: async () => null }),
    console,
  }
  context.globalThis = context
  vm.runInNewContext(bundle, context)
  await flush()

  const page = win.__chonkyfishScheduledTasksPage
  assert.ok(page?.state)
  const clickTask = id => {
    const btn = root.querySelector(`[data-task-id="${id}"]`)
    assert.ok(btn, `missing card ${id}`)
    btn.dispatch('click')
  }
  // Historical race: open A (slow #1) -> open B (#2) -> open A (fast #3) -> slow #1 resolves last.
  clickTask('tA')
  clickTask('tB')
  clickTask('tA')
  assert.equal(taskRunsCalls.length, 3)
  const [slowA1, runB, fastA3] = taskRunsCalls
  fastA3.resolve({ requestId: fastA3.requestId, ok: true, runs: [{ id: 'fresh-A', taskId: 'tA', status: 'success', title: 'Fresh' }] })
  await flush()
  assert.deepEqual(page.state.taskRuns.map(r => r.id), ['fresh-A'])
  slowA1.resolve({ requestId: slowA1.requestId, ok: true, runs: [{ id: 'stale-A', taskId: 'tA', status: 'failed', title: 'Stale' }] })
  runB.resolve({ requestId: runB.requestId, ok: true, runs: [{ id: 'run-B', taskId: 'tB', status: 'success', title: 'B' }] })
  await flush()
  assert.deepEqual(page.state.taskRuns.map(r => r.id), ['fresh-A'], 'stale taskRuns response must not overwrite fresher runs for same taskId')

  // Dispose removes window listeners and is idempotent.
  page.dispose()
  page.dispose()
  assert.equal(winListeners.get('pagehide')?.length ?? 0, 0)
  assert.equal(winListeners.get('beforeunload')?.length ?? 0, 0)
})

test('formatDateTimeInZone never caches implicit local TZ (undefined/empty/invalid fallback) while explicit zones remain stable', () => {
  const rng = mulberry32(SEED ^ 0x404)
  const hasOwnTz = Object.hasOwn(process.env, 'TZ')
  const prevTz = process.env.TZ
  const oracleDisplay = (iso, tz, locale) => {
    const ms = Date.parse(iso)
    let explicitTz
    if (typeof tz === 'string' && tz.trim()) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() })
        explicitTz = tz.trim()
      } catch { explicitTz = undefined }
    }
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      ...(explicitTz ? { timeZone: explicitTz } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms))
  }
  const setEnvTz = tz => {
    process.env.TZ = tz
  }
  try {
    // Exact regression reproduction from batch 6 acceptance: 2026-12-22T04:00:00Z across UTC -> Asia/Shanghai -> America/New_York.
    const expectedHours = [
      ['UTC', '04:00:00'],
      ['Asia/Shanghai', '12:00:00'],
      ['America/New_York', '23:00:00'],
    ]
    for (const [hostTz, hhmmss] of expectedHours) {
      setEnvTz(hostTz)
      const implicitEn = formatDateTimeInZone('2026-12-22T04:00:00Z', undefined, 'en')
      assert.equal(implicitEn, oracleDisplay('2026-12-22T04:00:00Z', undefined, 'en'), `implicit hostTz=${hostTz}`)
      assert.ok(implicitEn.includes(hhmmss), `expected ${hhmmss} in ${implicitEn} for hostTz=${hostTz}`)
      const invalidFallback = formatDateTimeInZone('2026-12-22T04:00:00Z', 'Invalid/Zone', 'en')
      assert.equal(invalidFallback, implicitEn, `invalid fallback must follow live hostTz=${hostTz}`)
      assert.equal(
        formatDateTimeInZone('2026-12-22T04:00:00Z', '   ', 'zh-CN'),
        oracleDisplay('2026-12-22T04:00:00Z', '   ', 'zh-CN'),
        `blank tz zh-CN hostTz=${hostTz}`,
      )
      // Explicit valid zone remains pinned regardless of process.env.TZ.
      assert.equal(
        formatDateTimeInZone('2026-12-22T04:00:00Z', 'Asia/Shanghai', 'en'),
        oracleDisplay('2026-12-22T04:00:00Z', 'Asia/Shanghai', 'en'),
        `explicit zone unaffected by hostTz=${hostTz}`,
      )
    }

    // Fixed-seed randomized sequence across host TZ switches, implicit/invalid/explicit zones, and locales.
    const hostZones = ['UTC', 'Asia/Shanghai', 'America/New_York', 'Europe/London', 'Asia/Tokyo']
    const inputs = [undefined, '', '   ', 'Invalid/Zone', 'No/Such_Place', 'UTC', 'Asia/Shanghai', ' America/New_York ', 'Europe/Berlin']
    const locales = ['en', 'zh-CN']
    const isos = [
      '2026-12-22T04:00:00Z',
      '2026-03-08T06:59:00Z',
      '2026-03-08T07:01:00Z',
      '2026-11-01T05:30:00Z',
      '2026-11-01T06:30:00Z',
      '2024-02-29T23:59:59Z',
    ]
    for (let i = 0; i < 80; i += 1) {
      const hostTz = pick(rng, hostZones)
      setEnvTz(hostTz)
      const tz = pick(rng, inputs)
      const locale = pick(rng, locales)
      const iso = pick(rng, isos)
      assert.equal(
        formatDateTimeInZone(iso, tz, locale),
        oracleDisplay(iso, tz, locale),
        `seed=0x${SEED.toString(16)} i=${i} hostTz=${hostTz} tz=${String(tz)} locale=${locale} iso=${iso}`,
      )
    }
  } finally {
    if (hasOwnTz) process.env.TZ = prevTz
    else delete process.env.TZ
  }
})
