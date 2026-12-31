import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { AGENT_AVATAR_IDS as WORK_AGENT_AVATAR_IDS } from '../../../work/algorithms/agent-avatars.ts'
import {
  AGENT_AVATAR_IDS,
  DEFAULT_AVATAR_KEYS,
  avatarAssetUrl,
  defaultAvatarLayerCss,
  formatAvatarSurfaceCss,
  isSafeAvatarAssetKey,
  resolveAvatarSurfaceSpec,
  resolveThemeAvatarKeys,
  sanitizeAvatarManifest,
  sanitizeAvatarSurface,
} from '../algorithms/avatars.ts'
import { original, parseTheme, readSnapshot, resolveTheme, selectTheme, portableTheme, variables } from '../algorithms/theme.ts'
import { buildAppearance, buildDefaultAgentAvatarCss, collectThemeAvatars } from '../build.mjs'

const spec = DESKTOP.appearance
const catalog = JSON.parse(readFileSync(new URL('../../../../../assets/themes/catalog.json', import.meta.url)))
const read = (state, published) => readSnapshot({ state, published }, catalog, spec)
const { builtin, state } = read()
const custom = crypto.randomUUID()

function makeWebp(tag) {
  const payload = Buffer.from(tag, 'utf8')
  const size = 4 + payload.length
  const buf = Buffer.alloc(12 + payload.length)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(size, 4)
  buf.write('WEBP', 8, 'ascii')
  payload.copy(buf, 12)
  return buf
}

function makeTempDir(prefix = 'cf-theme-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeThemeEntry(id, extra = {}) {
  return {
    id,
    name: `Fixture ${id}`,
    appearance: 'light',
    light: { canvas: '#f4f6f9', accent: '#123456', ink: '#101820', muted: '#5a6778', surface: '#ffffff', sidebar: '#eef2f6' },
    dark: { canvas: '#0d1117', accent: '#79b8ff', ink: '#f0f6fc', muted: '#8b949e', surface: '#161b22', sidebar: '#10161d' },
    ...extra,
  }
}

function createAppearanceHarness(scriptSource, snapshot, { systemDark = false } = {}) {
  const props = new Map()
  const sets = []
  const removes = []
  const mediaListeners = []
  const docListeners = new Map()
  const events = []
  const style = {
    colorScheme: '',
    getPropertyValue: name => props.get(name) ?? '',
    setProperty(name, value) {
      const str = String(value)
      props.set(name, str)
      sets.push([name, str])
    },
    removeProperty(name) {
      props.delete(name)
      removes.push(name)
    },
  }
  const root = { dataset: {}, style }
  const doc = {
    documentElement: root,
    readyState: 'complete',
    adoptedStyleSheets: [],
    getElementById: () => null,
    addEventListener(type, fn) {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    dispatchEvent(event) {
      events.push(event.type)
      for (const fn of docListeners.get(event.type) ?? []) fn(event)
      return true
    },
  }
  const media = {
    matches: systemDark,
    addEventListener(type, fn) {
      if (type === 'change') mediaListeners.push(fn)
    },
  }
  class FakeCSSStyleSheet {
    constructor() { this.text = '' }
    replaceSync(text) { this.text = String(text) }
  }
  const context = {
    console,
    document: doc,
    window: null,
    globalThis: null,
    CSSStyleSheet: FakeCSSStyleSheet,
    Event: class Event { constructor(type) { this.type = type } },
    matchMedia: () => media,
    requestAnimationFrame: fn => fn(),
    setTimeout,
    clearTimeout,
    crypto,
  }
  context.window = context
  context.globalThis = context
  context.webkit = {
    messageHandlers: {
      fishAppearance: {
        postMessage: async message => {
          if (message.action === 'load') return snapshot
          if (message.action === 'chrome') return 0
          return true
        },
      },
    },
  }
  vm.runInNewContext(scriptSource, context)
  return {
    root,
    props,
    sets,
    removes,
    events,
    doc,
    context,
    clearLogs() {
      sets.length = 0
      removes.length = 0
    },
    setSystemDark(next) {
      media.matches = Boolean(next)
      for (const fn of mediaListeners) fn({ matches: media.matches })
    },
    apply(nextSnapshot) {
      context.fishApplyAppearance(nextSnapshot)
    },
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

test('light and dark slots follow the system independently, with one global wallpaper override', () => {
  assert.equal(builtin.length, 5)
  const shared = selectTheme(state, builtin[2])
  assert.equal(shared.light, shared.dark)
  assert.equal(shared.light, builtin[2].id)
  const light = selectTheme(state, builtin[1], 'light')
  const both = selectTheme(light, builtin[4], 'dark')
  assert.equal(resolveTheme(both, builtin, false).asset, 'dafeiyu-armor')
  assert.equal(resolveTheme(both, builtin, true).asset, 'final-strike')
  assert.equal(resolveTheme({ ...both, wallpaper: 'none' }, builtin, false).asset, undefined)
  const fixed = read({ ...both, wallpaper: custom, mode: 'light' }).state
  assert.equal(resolveTheme(fixed, builtin, true).asset, custom)
  assert.equal(resolveTheme(fixed, builtin, true).colors.accent, builtin[1].light.accent)
  assert.deepEqual(read(JSON.parse(JSON.stringify(fixed))).state, fixed)
})

test('imported data never supplies executable styles or paths, corrupt preferences fall back', () => {
  const data = {
    name: '示例', appearance: 'light', canvas: '#fff123', accent: '#222333',
    asset: '/outside', css: 'url(https://example.org)',
    avatars: { starfish: 'https://evil.example/a.webp', whale: '../../etc/passwd', shark: 'data:image/svg+xml,<svg/>' },
    avatarSurface: { light: 'url(https://evil.example/bg.png); color: red', dark: { type: 'linear', colors: ['url(x)', '#112233'] } },
  }
  const t = parseTheme(data, custom, null, spec)
  assert.equal(t.light.canvas, '#fff123')
  assert.ok(!('asset' in t || 'css' in t || 'avatars' in t || 'avatarSurface' in t))
  const t3 = parseTheme({ label: 'T3', appearance: 'light', colors: { canvas: '#fffabc', text: '#232323' },
    variants: { dark: { canvas: '#123abc' } } }, custom, null, spec)
  assert.equal(t3.dark.canvas, '#123abc')
  assert.equal(t3.light.ink, '#232323')
  assert.equal(parseTheme({ name: 'bad', accent: 'url(x)' }, custom, null, spec), null)
  const clean = read({ ...state, custom: [null, t, t], dark: 'missing', wallpaper: '../../secret', fit: 'url(x)',
    tint: 'url(x)', blur: 900, mask: -80, glass: NaN, sidebar: '50%' }).state
  assert.deepEqual(clean, { ...state, custom: [t], blur: spec.maxBlur, mask: 0 })
  assert.deepEqual(read({ ...clean, version: -1 }).state, state)
})

test('export captures current palette, independent image and materials, with no generated styles', () => {
  const changed = { ...state, light: builtin[2].id, wallpaper: custom, blur: 8, fit: 'contain', x: 10, y: 90, card: 60 }
  const resolved = resolveTheme(changed, builtin, false)
  const exported = portableTheme(changed, resolved, spec)
  const parsed = parseTheme(exported, crypto.randomUUID(), exported.asset, spec)
  assert.deepEqual(parsed.light, builtin[2].light)
  assert.deepEqual(parsed.dark, builtin[2].dark)
  assert.equal(parsed.asset, custom)
  assert.equal(parsed.material.card, 60)
  const vars = variables(changed, resolved, 'test')
  assert.equal(vars['fish-position'], '10% 90%')
  assert.equal(vars['fish-blur'], '8px')
  assert.equal(vars['fish-fit'], 'contain')
  assert.equal(vars['fish-image'], 'url("test")')
})

test('published variants coexist with built-ins and invalid library entries are ignored', () => {
  const external = {
    ...catalog[0],
    name: '已发布的装甲',
    revision: 'aa1100',
    avatars: { starfish: 'https://evil.example/starfish.webp' },
    avatarSurface: 'url(https://evil.example/bg.webp)',
  }
  const id = 'published-' + external.id
  const result = read({ ...state, light: id }, { [id]: external, '../bad': external })
  assert.equal(result.builtin.length, builtin.length + 1)
  const current = resolveTheme(result.state, result.builtin, false)
  assert.equal(current.theme.name, external.name)
  assert.equal(current.asset, id)
  assert.equal(current.theme.revision, external.revision)
  assert.ok(!('avatars' in current.theme || 'avatarSurface' in current.theme))
  const vars = variables(result.state, current, 'img', { scheme: spec.scheme, avatars: { themes: { [catalog[0].id]: { light: { starfish: 'cf-avatar-img-0123456789abcdef' } } } } })
  assert.equal(vars['agent-avatar-starfish'], `url("${spec.scheme}://image/${DEFAULT_AVATAR_KEYS.starfish}")`)
  assert.doesNotMatch(vars['fish-avatar-surface'], /url\(|;|expression|javascript/i)
})

test('reuses backend AGENT_AVATAR_IDS and configures distinct safe surfaces for all 5 themes', () => {
  assert.equal(AGENT_AVATAR_IDS, WORK_AGENT_AVATAR_IDS)
  assert.deepEqual(AGENT_AVATAR_IDS, ['starfish', 'headphones', 'whale', 'shell', 'shark', 'puffer'])
  assert.equal(builtin.length, 5)
  const lightSurfaces = new Set()
  const darkSurfaces = new Set()
  for (const theme of builtin) {
    const lightSpec = resolveAvatarSurfaceSpec(theme, 'light')
    const darkSpec = resolveAvatarSurfaceSpec(theme, 'dark')
    assert.ok(lightSpec, `missing light avatarSurface on ${theme.id}`)
    assert.ok(darkSpec, `missing dark avatarSurface on ${theme.id}`)
    const lightCss = formatAvatarSurfaceCss(lightSpec, theme.light, 'light')
    const darkCss = formatAvatarSurfaceCss(darkSpec, theme.dark, 'dark')
    assert.match(lightCss, /^(?:#[\da-f]{6}|(?:linear|radial)-gradient\([^;{}]+\))$/i)
    assert.match(darkCss, /^(?:#[\da-f]{6}|(?:linear|radial)-gradient\([^;{}]+\))$/i)
    assert.doesNotMatch(lightCss + darkCss, /url\(|expression|javascript|var\(/i)
    assert.notEqual(lightCss, darkCss, `${theme.id} light/dark surfaces should differ`)
    lightSurfaces.add(lightCss)
    darkSurfaces.add(darkCss)
  }
  assert.equal(lightSurfaces.size, 5)
  assert.equal(darkSurfaces.size, 5)
  assert.equal(sanitizeAvatarSurface({ light: '#AABBCC', extra: 'evil', dark: 'url(x)' }).light, '#aabbcc')
  assert.equal(sanitizeAvatarSurface({ light: '#AABBCC', dark: 'url(x)' }).dark, undefined)
  assert.equal(sanitizeAvatarSurface({ type: 'linear', angle: 999, colors: ['#112233', '#445566'] }).angle, 360)
  assert.equal(sanitizeAvatarSurface({ type: 'linear', colors: ['#112233'] }), undefined)
  assert.equal(isSafeAvatarAssetKey('published-foo'), false)
  assert.equal(isSafeAvatarAssetKey(custom), false)
  assert.equal(isSafeAvatarAssetKey('../escape'), false)
  assert.equal(isSafeAvatarAssetKey(DEFAULT_AVATAR_KEYS.starfish), true)
  assert.equal(avatarAssetUrl('javascript', DEFAULT_AVATAR_KEYS.starfish), '')
  assert.equal(avatarAssetUrl('https', DEFAULT_AVATAR_KEYS.starfish), '')
  assert.equal(avatarAssetUrl('data', DEFAULT_AVATAR_KEYS.starfish), '')
  assert.match(defaultAvatarLayerCss(spec.scheme), /^@layer cf-avatar-defaults\{:root\{/)
})

test('sanitizeAvatarManifest strips unsafe themes, slots, and asset keys', () => {
  const clean = sanitizeAvatarManifest({
    themes: {
      'published-spoof': { light: { starfish: 'cf-avatar-img-0123456789abcdef' } },
      [custom]: { light: { starfish: 'cf-avatar-img-0123456789abcdef' } },
      'dafeiyu-armor': {
        light: {
          starfish: 'cf-avatar-img-0123456789abcdef',
          whale: '../bad',
          shark: 'https://evil.example/a.webp',
          unknown: 'cf-avatar-img-0123456789abcdef',
        },
        dark: {
          puffer: custom,
          shell: 'published-evil',
          headphones: 'cf-avatar-img-fedcba9876543210',
        },
      },
    },
  })
  assert.deepEqual(clean, {
    themes: {
      'dafeiyu-armor': {
        light: { starfish: 'cf-avatar-img-0123456789abcdef' },
        dark: { headphones: 'cf-avatar-img-fedcba9876543210' },
      },
    },
  })
  const lightKeys = resolveThemeAvatarKeys('dafeiyu-armor', 'light', clean)
  assert.deepEqual(lightKeys.starfish, { key: 'cf-avatar-img-0123456789abcdef', isDefault: false })
  assert.deepEqual(lightKeys.whale, { key: DEFAULT_AVATAR_KEYS.whale, isDefault: true })
  const darkKeys = resolveThemeAvatarKeys('dafeiyu-armor', 'dark', clean)
  assert.deepEqual(darkKeys.headphones, { key: 'cf-avatar-img-fedcba9876543210', isDefault: false })
  assert.deepEqual(darkKeys.starfish, { key: DEFAULT_AVATAR_KEYS.starfish, isDefault: true })
})

test('fixture themes support independent overrides, partial/mode fallback, deduplication, and invalid rejection', async () => {
  const root = makeTempDir('cf-theme-fixture-')
  try {
    const defaultsDir = join(root, 'defaults')
    const themesDir = join(root, 'themes')
    const resourcesDir = join(root, 'resources')
    const outsideFile = join(root, 'outside.webp')
    mkdirSync(defaultsDir, { recursive: true })
    mkdirSync(themesDir, { recursive: true })
    writeFileSync(outsideFile, makeWebp('outside-secret'))

    const defaultBytes = {}
    for (const id of AGENT_AVATAR_IDS) {
      defaultBytes[id] = makeWebp(`default-${id}`)
      writeFileSync(join(defaultsDir, `${id}.webp`), defaultBytes[id])
    }

    const alphaWallpaper = makeWebp('alpha-wall')
    const betaWallpaper = makeWebp('beta-wall')
    writeFileSync(join(themesDir, 'alpha.webp'), alphaWallpaper)
    writeFileSync(join(themesDir, 'beta.webp'), betaWallpaper)

    const sharedOverride = makeWebp('shared-starfish-art')
    const darkWhaleArt = makeWebp('alpha-dark-whale')
    const betaSharkArt = makeWebp('beta-shark-art')
    const defaultHeadphonesLight = makeWebp('default-theme-headphones-light')
    const defaultHeadphonesDark = makeWebp('default-theme-headphones-dark')

    mkdirSync(join(themesDir, 'shared'), { recursive: true })
    mkdirSync(join(themesDir, 'alpha/avatars/dark'), { recursive: true })
    mkdirSync(join(themesDir, 'beta/avatars'), { recursive: true })
    mkdirSync(join(themesDir, 'default/avatars/light'), { recursive: true })
    mkdirSync(join(themesDir, 'default/avatars/dark'), { recursive: true })

    writeFileSync(join(themesDir, 'shared/starfish.webp'), sharedOverride)
    writeFileSync(join(themesDir, 'alpha/avatars/starfish.webp'), makeWebp('should-be-shadowed-by-explicit'))
    writeFileSync(join(themesDir, 'alpha/avatars/dark/whale.webp'), darkWhaleArt)
    writeFileSync(join(themesDir, 'alpha/avatars/shell.webp'), defaultBytes.shell)
    writeFileSync(join(themesDir, 'alpha/avatars/corrupt.webp'), Buffer.from('NOT_A_WEBP_IMAGE'))
    writeFileSync(join(themesDir, 'alpha/avatars/puffer.webp'), makeWebp('should-not-bypass-invalid-explicit'))
    writeFileSync(join(themesDir, 'alpha/avatars/notwebp.png'), makeWebp('wrong-ext'))
    writeFileSync(join(themesDir, 'beta/avatars/shark.webp'), betaSharkArt)
    writeFileSync(join(themesDir, 'default/avatars/light/headphones.webp'), defaultHeadphonesLight)
    writeFileSync(join(themesDir, 'default/avatars/dark/headphones.webp'), defaultHeadphonesDark)
    let symlinkCreated = false
    try {
      symlinkSync(outsideFile, join(themesDir, 'alpha/avatars/link.webp'))
      symlinkCreated = true
    } catch { /* symlink unavailable on restricted FS */ }

    const fixtureCatalog = [
      makeThemeEntry('alpha', {
        avatarSurface: { light: '#ddeeff', dark: '#112233' },
        avatars: {
          starfish: 'shared/starfish.webp',
          puffer: 'alpha/avatars/corrupt.webp',
          shell: 'alpha/avatars/shell.webp',
          headphones: '../outside.webp',
          shark: 'https://evil.example/shark.webp',
          ...(symlinkCreated ? { light: { whale: 'alpha/avatars/link.webp' } } : {}),
        },
      }),
      makeThemeEntry('beta', {
        avatarSurface: {
          light: { type: 'linear', angle: 120, colors: ['#ffe8e0', '#ffd2c2'] },
          dark: { type: 'linear', angle: 120, colors: ['#3b2420', '#231614'] },
        },
        avatars: {
          starfish: 'shared/starfish.webp',
          light: { headphones: 'alpha/avatars/notwebp.png' },
        },
      }),
    ]
    writeFileSync(join(themesDir, 'catalog.json'), JSON.stringify(fixtureCatalog))

    const collected = collectThemeAvatars({ themesDir, defaultsDir, catalog: fixtureCatalog })
    // 6 defaults + 5 unique overrides (sharedOverride, darkWhaleArt, betaSharkArt, defaultHeadphonesLight, defaultHeadphonesDark).
    assert.equal(collected.files.length, 6 + 5)
    assert.equal(collected.files.filter(f => f.bytes.equals(sharedOverride)).length, 1)
    assert.equal(collected.files.filter(f => f.bytes.equals(defaultBytes.shell)).length, 1)

    const alphaLight = collected.manifest.themes.alpha.light
    const alphaDark = collected.manifest.themes.alpha.dark
    const betaLight = collected.manifest.themes.beta.light
    assert.equal(alphaLight.starfish, alphaDark.starfish)
    assert.equal(alphaLight.starfish, betaLight.starfish)
    assert.equal(alphaLight.whale, undefined)
    assert.ok(alphaDark.whale)
    assert.equal(alphaLight.shell, undefined, 'identical bytes to shared default should reuse default without override')
    assert.equal(alphaLight.puffer, undefined, 'invalid explicit file must fall back to default, not convention file')
    assert.equal(alphaLight.headphones, undefined)
    assert.equal(alphaLight.shark, undefined)
    assert.ok(betaLight.shark)
    assert.equal(betaLight.headphones, undefined)
    assert.notEqual(collected.manifest.themes.default.light.headphones, collected.manifest.themes.default.dark.headphones)
    assert.ok(collected.warnings.some(w => w.reason === 'invalid-webp'))
    assert.ok(collected.warnings.some(w => w.reason === 'invalid-path'))
    if (symlinkCreated) assert.ok(collected.warnings.some(w => w.reason === 'symlink'))

    const built = buildAppearance(resourcesDir, '', { themesDir, defaultsDir })
    const outFiles = readdirSync(built.dir).sort()
    assert.equal(outFiles.filter(f => f.endsWith('.webp')).length, 2 + 6 + 5)
    for (const file of outFiles.filter(f => f.endsWith('.webp'))) {
      assert.match(file, /^[a-z0-9_-]{1,96}\.webp$/)
    }

    const bundle = readFileSync(join(built.dir, spec.script), 'utf8')
    assert.ok(bundle.includes('@layer cf-avatar-defaults'), 'bundle should ship shared default CSS layer')
    assert.doesNotMatch(bundle, /shared\/starfish\.webp|alpha\/avatars\/|outside\.webp|evil\.example/)
    assert.doesNotMatch(bundle, /data:image\/webp;base64,/)

    // Runtime switching in VM verifies instant updates, light/dark, wallpaper decoupling, fallback removal, and no redundant writes.
    const harness = createAppearanceHarness(bundle, {
      state: { version: spec.schema, mode: 'light', light: 'alpha', dark: 'alpha', wallpaper: 'theme' },
      published: {},
      top: 0,
    })
    await flushMicrotasks()
    assert.equal(harness.doc.adoptedStyleSheets.length, 1)
    assert.match(harness.doc.adoptedStyleSheets[0].text, /@layer cf-avatar-defaults/)
    assert.equal(harness.props.get('--fish-avatar-surface'), '#ddeeff')
    assert.equal(harness.props.get('--agent-avatar-starfish'), `url("${spec.scheme}://image/${alphaLight.starfish}")`)
    assert.equal(harness.props.has('--agent-avatar-whale'), false, 'default slots stay unset inline so workbench keeps embedded data URI')

    // Switch to dark mode -> whale override + dark surface appear immediately.
    harness.clearLogs()
    harness.apply({
      state: { version: spec.schema, mode: 'dark', light: 'alpha', dark: 'alpha', wallpaper: 'theme' },
      published: {},
      top: 0,
    })
    assert.equal(harness.props.get('--fish-avatar-surface'), '#112233')
    assert.equal(harness.props.get('--agent-avatar-whale'), `url("${spec.scheme}://image/${alphaDark.whale}")`)
    assert.equal(harness.sets.some(([name]) => name === '--agent-avatar-starfish'), false, 'unchanged slot should not rewrite style')

    // Decouple wallpaper: setting wallpaper to none or local UUID keeps theme avatars & surface.
    harness.apply({
      state: { version: spec.schema, mode: 'dark', light: 'alpha', dark: 'alpha', wallpaper: 'none' },
      published: {},
      top: 0,
    })
    assert.equal(harness.props.get('--fish-image'), 'none')
    assert.equal(harness.props.get('--fish-avatar-surface'), '#112233')
    assert.equal(harness.props.get('--agent-avatar-starfish'), `url("${spec.scheme}://image/${alphaDark.starfish}")`)
    assert.equal(harness.props.get('--agent-avatar-whale'), `url("${spec.scheme}://image/${alphaDark.whale}")`)

    // Switch via system prefers-color-scheme change while mode=system.
    harness.apply({
      state: { version: spec.schema, mode: 'system', light: 'beta', dark: 'default', wallpaper: custom },
      published: {},
      top: 0,
    })
    assert.equal(harness.props.get('--agent-avatar-shark'), `url("${spec.scheme}://image/${betaLight.shark}")`)
    assert.equal(harness.props.has('--agent-avatar-whale'), false)
    assert.equal(harness.props.get('--fish-avatar-surface'), 'linear-gradient(120deg, #ffe8e0 0%, #ffd2c2 100%)')

    harness.setSystemDark(true)
    assert.equal(harness.props.get('--agent-avatar-headphones'), `url("${spec.scheme}://image/${collected.manifest.themes.default.dark.headphones}")`)
    assert.equal(harness.props.has('--agent-avatar-shark'), false)
    assert.equal(harness.props.has('--agent-avatar-starfish'), false)
    assert.equal(harness.props.get('--fish-avatar-surface'), formatAvatarSurfaceCss(original.avatarSurface.dark, original.dark, 'dark'))

    // Imported theme with malicious fields falls back safely.
    harness.apply({
      state: {
        version: spec.schema, mode: 'light', light: custom, dark: custom, wallpaper: 'none',
        custom: [{
          id: custom, name: 'Evil', appearance: 'light', canvas: '#fefefe', accent: '#123456',
          avatars: { starfish: 'https://evil.example/x.webp' },
          avatarSurface: 'url(https://evil.example/bg.webp)',
        }],
      },
      published: {},
      top: 0,
    })
    for (const id of AGENT_AVATAR_IDS) {
      assert.equal(harness.props.has(`--agent-avatar-${id}`), false)
    }
    assert.doesNotMatch(harness.props.get('--fish-avatar-surface'), /url\(|evil/i)

    // buildDefaultAgentAvatarCss uses fixture defaults cleanly and throws on invalid default.
    const defaultCss = buildDefaultAgentAvatarCss({ defaultsDir })
    for (const id of AGENT_AVATAR_IDS) {
      assert.match(defaultCss, new RegExp(`--agent-avatar-${id}:url\\("data:image/webp;base64,[A-Za-z0-9+/=]+"\\)`))
    }
    assert.ok(defaultCss.includes('--fish-avatar-surface:'))
    writeFileSync(join(defaultsDir, 'puffer.webp'), Buffer.from('corrupt'))
    assert.throws(() => buildDefaultAgentAvatarCss({ defaultsDir }), /puffer/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('real offline buildAppearance embeds no duplicate avatars and switches all 5 themes cleanly', async () => {
  const root = makeTempDir('cf-theme-offline-')
  try {
    const built = buildAppearance(root)
    const files = readdirSync(built.dir).sort()
    // Current repo ships 4 theme wallpapers + 6 shared default avatars + appearance.js (no bulk copies).
    assert.equal(files.filter(f => f.endsWith('.webp')).length, catalog.length + AGENT_AVATAR_IDS.length)
    assert.ok(files.includes(spec.script))
    for (const id of AGENT_AVATAR_IDS) {
      assert.ok(files.includes(`${DEFAULT_AVATAR_KEYS[id]}.webp`))
    }
    const defaultCss = buildDefaultAgentAvatarCss()
    const base64Values = AGENT_AVATAR_IDS.map(id => {
      const match = defaultCss.match(new RegExp(`--agent-avatar-${id}:url\\("data:image/webp;base64,([A-Za-z0-9+/=]+)"\\)`))
      assert.ok(match, `missing ${id} in default avatar CSS`)
      return match[1]
    })
    assert.equal(new Set(base64Values).size, AGENT_AVATAR_IDS.length)
    assert.ok(defaultCss.includes(`--fish-avatar-surface:${formatAvatarSurfaceCss(original.avatarSurface.light, original.light, 'light')};`))

    const bundle = readFileSync(join(built.dir, spec.script), 'utf8')
    assert.doesNotMatch(bundle, /data:image\/webp;base64,/)
    const harness = createAppearanceHarness(bundle, {
      state: { version: spec.schema, mode: 'light', light: 'default', dark: 'default', wallpaper: 'theme' },
      published: {},
      top: 0,
    })
    await flushMicrotasks()
    const seen = { light: new Set(), dark: new Set() }
    for (const mode of ['light', 'dark']) {
      for (const theme of [original, ...catalog]) {
        harness.apply({
          state: { version: spec.schema, mode, light: theme.id, dark: theme.id, wallpaper: 'none' },
          published: {},
          top: 0,
        })
        const surface = harness.props.get('--fish-avatar-surface')
        assert.ok(surface, `missing surface for ${theme.id}/${mode}`)
        assert.doesNotMatch(surface, /url\(|;|expression/i)
        seen[mode].add(surface)
      }
    }
    assert.equal(seen.light.size, 5)
    assert.equal(seen.dark.size, 5)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
