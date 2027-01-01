/**
 * Batch 7 pages group permanent property & regression tests.
 * Fixed-seed deterministic generator + independent oracles; no dependency on .ai/.
 *
 *   node app/desktop/tests/run-b7-pages-properties.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { DEFAULT_PANEL_PROMPT, DESKTOP, LIMITS, ROUTES } from '../../../core/contracts/spec.ts'
import { sectionMessages } from '../ui/sections/page.ts'
import { createI18n } from '../../shared/i18n/index.ts'
import { embeddedPageHtml } from '../embedded-page.ts'
import { homePageHtml } from '../home-page.ts'
import { installPage, installUiAssets } from '../modules/pages.ts'
import {
  DEV_VIEWS,
  MENUS,
  SIDEBAR_GROUPS,
  activeMenus,
  hostI18n,
  hostLocale,
  isPluginActive,
  isViewActive,
  menuIcon,
  renderNavItems,
  renderSidebarGroups,
  settingsSectionAttr,
} from '../nav.ts'
import { petAvailable, startPageServer } from '../page-server.ts'
import {
  SCHEDULE_LIST_CLIENT_JS,
  SHARED_CLIENT_CORE_JS,
  renderPageShell,
} from '../pages/page-shell.ts'
import { schedulePageHtml } from '../pages/schedule-page.ts'
import { scheduledTasksPageHtml } from '../pages/scheduled-tasks-page.ts'
import { settingsPageHtml } from '../pages/settings-page.ts'
import { skillsPageHtml } from '../pages/skills-page.ts'
import { pluginsPageHtml } from '../plugins-page.ts'
import { readConversationStyles } from '../ui/conversation/build.mjs'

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
const randBool = (rng, p = 0.5) => rng() < p

function randDangerousText(rng, maxLen = 18) {
  const tokens = [
    'a', 'Z', '0', ' ', '&', '<', '>', '"', "'", '/', '\\',
    '</script>', '<script>x()</script>', '鱼鱼', '🐟', '__proto__', 'constructor', 'toString',
  ]
  const n = randInt(rng, 0, maxLen)
  let out = ''
  for (let i = 0; i < n; i += 1) out += pick(rng, tokens)
  return out
}

function oracleEscapeHtml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function oracleAffectedPlugins(plugins, id) {
  const affected = new Set([id])
  let changed = true
  while (changed) {
    changed = false
    for (const item of plugins) {
      if (!item.enabled || affected.has(item.id)) continue
      if (item.requires.some(req => affected.has(req))) {
        affected.add(item.id)
        changed = true
      }
    }
  }
  return plugins.filter(item => item.id !== id && affected.has(item.id))
}

function oracleIsGranted(catalog, id, seen = new Set()) {
  if (seen.has(id)) return false
  const row = catalog.plugins.find(p => p.id === id)
  if (!row || row.enabled !== true || row.status !== 'active' || !catalog.active.includes(id)) return false
  const nextSeen = new Set(seen)
  nextSeen.add(id)
  return row.requires.every(dep => oracleIsGranted(catalog, dep, nextSeen))
}

function makeFakeElement(id = '') {
  const attrs = new Map()
  const listeners = new Map()
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    dataset: {},
    className: '',
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(k, v) { attrs.set(k, String(v)) },
    getAttribute(k) { return attrs.get(k) ?? null },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    click() {
      for (const fn of listeners.get('click') ?? []) fn({ target: this, preventDefault() {} })
    },
    dispatch(type, evt = {}) {
      for (const fn of listeners.get(type) ?? []) fn({ target: this, preventDefault() {}, ...evt })
    },
    closest() { return null },
    querySelectorAll() { return [] },
    querySelector() { return null },
  }
}

function extractTailScript(html) {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  assert.ok(matches.length > 0, 'expected inline <script>')
  return matches.at(-1)[1]
}

test('nav.ts invariants: locale caching, prototype safety, hidden views, activeMenus/nav/sidebar consistency', () => {
  const rng = mulberry32(0xb70101)
  const allViews = [...new Set([...MENUS.map(m => m[0]), 'home', 'sense', 'unknown'])]
  const locales = [undefined, 'zh-CN', 'en', 'zh-TW', 'fr-FR', '']

  for (const protoKey of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(settingsSectionAttr(protoKey), '')
    assert.equal(menuIcon(protoKey), '')
  }
  assert.equal(settingsSectionAttr('preferences'), ' data-settings-section="general"')
  assert.equal(settingsSectionAttr('mcp'), ' data-settings-section="companionMcp"')
  assert.equal(settingsSectionAttr('cua'), ' data-settings-section="companionCua"')

  for (let trial = 0; trial < 200; trial += 1) {
    const pref = pick(rng, locales)
    const hostContext = trial === 0 ? null : {
      localeState: () => ({ resolvedLocale: pref }),
      catalog: {
        active: [],
        plugins: [],
      },
    }
    if (hostContext) {
      const nPlugins = randInt(rng, 0, 14)
      for (let i = 0; i < nPlugins; i += 1) {
        const id = `plug.${i}`
        const isActive = randBool(rng, 0.55)
        if (isActive) hostContext.catalog.active.push(id)
        const vCount = randInt(rng, 0, 3)
        const views = Array.from({ length: vCount }, () => pick(rng, allViews))
        hostContext.catalog.plugins.push({ id, views })
      }
      // Also include enabled-but-inactive view entries to verify only active plugins contribute.
      if (randBool(rng, 0.3)) {
        hostContext.catalog.plugins.push({ id: 'ghost.inactive', views: ['chat', 'home', 'mcp'] })
      }
    }

    const expectedLocale = pref || 'zh-CN'
    assert.equal(hostLocale(hostContext), expectedLocale)
    const i18n = hostI18n(hostContext)
    const oracleI18n = createI18n(expectedLocale)
    assert.equal(i18n.locale, oracleI18n.locale)
    assert.equal(i18n.t('companion.nav.home'), oracleI18n.t('companion.nav.home'))

    const oracleViewActive = view => {
      if (!hostContext?.catalog) return true
      return hostContext.catalog.plugins.some(p => hostContext.catalog.active.includes(p.id) && p.views.includes(view))
    }
    for (const v of allViews) {
      assert.equal(isViewActive(hostContext, v), oracleViewActive(v), `trial ${trial} view ${v}`)
    }
    assert.equal(isPluginActive(hostContext, 'plug.0'), !hostContext?.catalog || hostContext.catalog.active.includes('plug.0'))

    const menus = activeMenus(hostContext)
    const menuIds = menus.map(m => m[0])
    assert.ok(!menuIds.includes('models'), 'models must be excluded from activeMenus')
    assert.ok(!menuIds.includes('schedule'), 'schedule must be excluded from activeMenus')
    const expectedIds = MENUS.map(m => m[0]).filter(id => id !== 'models' && id !== 'schedule' && oracleViewActive(id))
    assert.deepEqual(menuIds, expectedIds)

    const activeView = pick(rng, allViews)
    const navHtml = renderNavItems(activeView, hostContext)
    assert.doesNotMatch(navHtml, /\/desktop\/settings/, 'preferences must not appear in top nav')
    assert.doesNotMatch(navHtml, /\/desktop\/schedule/, 'schedule must not appear in top nav')
    for (const devView of DEV_VIEWS) {
      assert.ok(!navHtml.includes(`view=${devView}`) && !navHtml.includes(`/desktop/${devView}`), `${devView} must stay out of top nav`)
    }
    const navCount = (navHtml.match(/class="desktop-nav-pill/g) ?? []).length
    const expectedNavCount = menuIds.filter(id => id !== 'preferences' && !DEV_VIEWS.includes(id)).length
    assert.equal(navCount, expectedNavCount)

    const sidebarHtml = renderSidebarGroups(activeView, hostContext)
    assert.doesNotMatch(sidebarHtml, /\/desktop\/settings/)
    assert.doesNotMatch(sidebarHtml, /\/desktop\/schedule/)
    for (const group of SIDEBAR_GROUPS) {
      const hasVisible = group.ids.some(id => (id === 'home' ? oracleViewActive('home') : menuIds.includes(id)))
      const label = oracleI18n.t({
        '概览': 'companion.group.overview',
        '日常陪伴': 'companion.group.daily',
        '驱动与技能': 'companion.group.drive',
        '系统与接入': 'companion.group.system',
      }[group.label])
      assert.equal(sidebarHtml.includes(`<div class="cf-sidebar-label">${label}</div>`), hasVisible)
    }
  }
})

test('pluginsPageHtml invariants: reverse-dep BFS matches naive fixed-point oracle on chains/DAGs/cycles/duplicates + XSS safety', () => {
  const rng = mulberry32(0xb70202)
  const groups = ['desktop', 'work', 'pet', 'companion', 'connections', 'custom-group', '__proto__', 'toString']
  const statuses = ['active', 'disabled', 'blocked', 'failed', 'invalid', 'unknown-status', 'constructor']

  for (let trial = 0; trial < 80; trial += 1) {
    const mode = trial % 4
    const count = mode === 0 ? randInt(rng, 2, 16) : randInt(rng, 8, 28)
    const plugins = []
    for (let i = 0; i < count; i += 1) {
      const id = `p.${i}`
      const requires = []
      if (mode === 1 && i > 0) {
        // Chain topology
        requires.push(`p.${i - 1}`)
      } else if (mode === 2 && i > 0) {
        // Cyclic / dense random graph
        for (let j = 0; j < count; j += 1) {
          if (j !== i && randBool(rng, 0.22)) requires.push(`p.${j}`)
        }
      } else {
        // DAG
        for (let j = 0; j < i; j += 1) {
          if (randBool(rng, 0.3)) requires.push(`p.${j}`)
        }
      }
      const enabled = randBool(rng, 0.72)
      const status = pick(rng, statuses)
      const required = randBool(rng, 0.15)
      const perms = randBool(rng, 0.25) ? ['work.handoff', 'toString', '__proto__', 'full-access'] : ['routes']
      plugins.push({
        id,
        title: `T${i} ${randDangerousText(rng, 3)}`,
        group: pick(rng, groups),
        version: '1.0.0',
        enabled,
        required,
        status,
        pendingRestart: randBool(rng, 0.2),
        error: randBool(rng, 0.25) ? `ERR ${randDangerousText(rng, 3)}` : undefined,
        requires,
        permissions: perms,
        views: [],
      })
    }
    const revision = `rev-${trial}-</script><script>evil()</script>`
    const locale = pick(rng, ['zh-CN', 'en'])
    const catalog = {
      revision,
      interrupted: randBool(rng, 0.3),
      active: plugins.filter(p => p.enabled && p.status === 'active').map(p => p.id),
      plugins,
    }
    const hostContext = {
      catalog,
      localeState: () => ({ resolvedLocale: locale }),
      shell: {
        webview2: randBool(rng),
        permissionLabels: { 'custom.perm': 'Custom' },
      },
    }
    const snapshot = JSON.stringify(plugins)
    const html = pluginsPageHtml({ catalog, hostContext })
    assert.equal(JSON.stringify(plugins), snapshot, 'pluginsPageHtml must not mutate catalog.plugins')
    assert.ok(!html.includes('</script><script>evil()</script>'), 'XSS revision must be escaped')
    assert.doesNotMatch(html, /function toString\(\)|\[native code\]/, 'prototype keys must not leak')

    const { t } = createI18n(locale)
    const sep = t('composer.listSeparator')
    const affectedPrefix = oracleEscapeHtml(t('companion.plugins.affectedPrefix'))
    const byId = new Map(plugins.map(p => [p.id, p]))
    const rows = html.split('<div class="cf-group-row plugin-row"').slice(1).map(chunk => {
      const end = chunk.indexOf('<div class="cf-group-row plugin-row"')
      return end === -1 ? chunk.split('</section>')[0] : chunk.slice(0, end)
    })
    assert.equal(rows.length, plugins.length)

    // Verify every rendered row's affected-dependents list matches naive fixed-point oracle.
    for (const plugin of plugins) {
      const rowHtml = rows.find(r => r.includes(oracleEscapeHtml(t('companion.plugins.idPrefix')) + oracleEscapeHtml(plugin.id) + ' · v1.0.0'))
      assert.ok(rowHtml, `missing row for ${plugin.id}`)
      const expected = plugin.enabled && !plugin.required ? oracleAffectedPlugins(plugins, plugin.id) : []
      if (!expected.length) {
        assert.ok(!rowHtml.includes(affectedPrefix), `unexpected affected line for ${plugin.id}`)
      } else {
        const expectedText = affectedPrefix + expected.map(item => oracleEscapeHtml(byId.get(item.id)?.title || item.id)).join(sep)
        assert.ok(rowHtml.includes(expectedText), `affected mismatch on trial ${trial} plugin ${plugin.id}`)
      }
      const missing = plugin.requires.filter(key => !byId.get(key)?.enabled)
      const shouldHaveBtn = !plugin.required && (plugin.enabled || !missing.length)
      assert.equal(rowHtml.includes(`data-plugin="${oracleEscapeHtml(plugin.id)}"`), shouldHaveBtn || false)
    }

    // Inline script must stay syntactically valid and match bridge contract.
    const script = extractTailScript(html)
    assert.doesNotThrow(() => new vm.Script(script))
    if (hostContext.shell.webview2) assert.ok(script.includes('window.chrome.webview.postMessage'))
    else assert.ok(script.includes('window.webkit.messageHandlers.desktopPlugins.postMessage'))
  }

  // Also test duplicate plugin IDs edge case matches naive oracle.
  const dupPlugins = [
    { id: 'dup.a', title: 'A1', group: 'desktop', enabled: true, status: 'active', requires: [], permissions: [] },
    { id: 'dup.b', title: 'B', group: 'desktop', enabled: true, status: 'active', requires: ['dup.a'], permissions: [] },
    { id: 'dup.b', title: 'B2', group: 'desktop', enabled: true, status: 'active', requires: [], permissions: [] },
  ]
  const dupHtml = pluginsPageHtml({ catalog: { revision: 'r1', active: ['dup.a', 'dup.b'], plugins: dupPlugins } })
  assert.ok(dupHtml.includes('B2、B2'))
})

test('settingsPageHtml invariants: alias resolution, prototype safety, plugin gating, no forbidden DOM/network primitives', () => {
  const rng = mulberry32(0xb70303)
  const featurePlugins = ['proactive', 'diary', 'skills', 'perception', 'memory']
  const allRelevant = ['desktop.preferences', 'companion.voice', 'desktop.migration', 'companion.schedule', ...featurePlugins.map(k => `companion.${k}`)]
  const aliases = [
    ['general', 'general'], ['language', 'general'], ['locale', 'general'], ['keep-awake', 'general'],
    ['storage', 'storage'], ['disk', 'storage'], ['desktop-storage-clean', 'storage'],
    ['config-switches', 'companionFeatures'], ['features', 'companionFeatures'],
    ['voice', 'companionVoice'], ['#panel-voice', 'companionVoice'],
    ['transfer', 'companionTransfer'], ['panel-transfer', 'companionTransfer'],
    ['__proto__', 'general'], ['constructor', 'general'], ['toString', 'general'], ['nonexistent', 'general'],
  ]

  for (let trial = 0; trial < 64; trial += 1) {
    const active = allRelevant.filter(() => randBool(rng))
    const locale = pick(rng, ['zh-CN', 'en'])
    const hostContext = {
      localeState: () => ({ resolvedLocale: locale }),
      catalog: { active, plugins: active.map(id => ({ id, views: [] })) },
    }
    const html = settingsPageHtml({ hostContext })
    assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|localStorage|\bfetch\(|tab-btn-schedule|settings-schedule|loadSettingsSchedule/)
    assert.ok(!html.includes(ROUTES.schedule))

    const allowed = new Set(['general'])
    if (active.includes('desktop.preferences')) allowed.add('storage')
    if (featurePlugins.some(k => active.includes(`companion.${k}`))) allowed.add('companionFeatures')
    if (active.includes('companion.voice')) allowed.add('companionVoice')
    if (active.includes('desktop.migration')) allowed.add('companionTransfer')

    const script = extractTailScript(html)
    const [rawInput, canonical] = pick(rng, aliases)
    const expectedSection = allowed.has(canonical) ? canonical : 'general'
    const btn = makeFakeElement('open-settings-compat')
    let clicked = 0
    btn.click = () => { clicked += 1 }
    const winHandlers = new Map()
    const ctx = vm.createContext({
      URLSearchParams,
      location: {
        search: rawInput.startsWith('#') ? '' : `?section=${encodeURIComponent(rawInput)}`,
        hash: rawInput.startsWith('#') ? rawInput : '',
      },
      document: { getElementById: id => (id === 'open-settings-compat' ? btn : null) },
      window: { addEventListener: (type, fn) => winHandlers.set(type, fn) },
    })
    vm.runInContext(script, ctx)
    assert.equal(btn.getAttribute('data-open-settings'), expectedSection, `trial ${trial} input ${rawInput}`)
    assert.equal(clicked, 0, 'initial apply must not auto-click')
    if (winHandlers.has('hashchange')) {
      winHandlers.get('hashchange')()
      assert.equal(clicked, 1, 'hashchange must trigger openNow click')
    }
  }
})

test('scheduledTasksPageHtml invariants: revision is strictly gated by granted() + schedule.manage permission', () => {
  const rng = mulberry32(0xb70404)
  const policy = DESKTOP.scheduledTasks

  for (let trial = 0; trial < 120; trial += 1) {
    const revision = `secret-rev-${trial}-${randInt(rng, 1000, 9999)}`
    const schedEnabled = randBool(rng, 0.7)
    const schedStatus = schedEnabled ? pick(rng, ['active', 'disabled', 'failed']) : 'disabled'
    const schedActive = schedEnabled && schedStatus === 'active' && randBool(rng, 0.85)
    const mgrEnabled = randBool(rng, 0.7)
    const mgrStatus = mgrEnabled ? pick(rng, ['active', 'disabled', 'blocked']) : 'disabled'
    const mgrActive = mgrEnabled && mgrStatus === 'active' && randBool(rng, 0.85)
    const hasPerm = randBool(rng, 0.8)
    const pendingRestart = randBool(rng, 0.25)

    const plugins = [
      {
        id: 'companion.schedule',
        enabled: schedEnabled,
        status: schedStatus,
        requires: [],
        permissions: ['routes', 'tools', 'chat.deliver', 'timer'],
        views: ['schedule'],
      },
      {
        id: policy.pluginId,
        enabled: mgrEnabled,
        status: mgrStatus,
        pendingRestart,
        requires: ['companion.schedule'],
        permissions: hasPerm ? ['schedule.manage'] : [],
        views: [],
      },
    ]
    const active = []
    if (schedActive) active.push('companion.schedule')
    if (mgrActive) active.push(policy.pluginId)
    if (randBool(rng)) active.push('companion.chat')
    if (randBool(rng)) active.push('work.workspace')

    const catalog = { revision, active, plugins }
    const html = scheduledTasksPageHtml({
      catalog,
      hostContext: { catalog, localeState: () => ({ resolvedLocale: pick(rng, ['zh-CN', 'en']) }), shell: { webview2: randBool(rng) } },
    })
    const m = html.match(/window\.__CHONKYFISH_SCHEDULED_TASKS__ = (\{[\s\S]*?\});<\/script>/)
    assert.ok(m, 'client config injected')
    const cfg = JSON.parse(m[1])
    const expectedManageActive = oracleIsGranted(catalog, policy.pluginId) && hasPerm
    assert.equal(cfg.manageActive, expectedManageActive, `trial ${trial}`)
    assert.equal(cfg.managePendingRestart, pendingRestart)
    assert.equal(cfg.manageEnabled, mgrEnabled)
    assert.equal(cfg.scheduleActive, active.includes('companion.schedule'))
    assert.equal(cfg.chatActive, active.includes('companion.chat'))
    assert.equal(cfg.workActive, active.includes('work.workspace'))
    if (expectedManageActive) {
      assert.equal(cfg.revision, revision)
    } else {
      assert.equal(Object.hasOwn(cfg, 'revision'), false)
      assert.ok(!html.includes(revision), 'unauthorized page must never leak revision anywhere in HTML')
    }
  }

  // Malformed catalog missing requires/permissions must fail closed without throwing or leaking revision.
  const malformed = { revision: 'must-not-leak', active: [policy.pluginId], plugins: [{ id: policy.pluginId, enabled: true, status: 'active' }] }
  const html = scheduledTasksPageHtml({ catalog: malformed })
  assert.ok(!html.includes('must-not-leak'))
  assert.match(html, /"manageActive":false/)
})

test('embeddedPageHtml and homePageHtml invariants: view gating, bridge isolation, dev group collapsed, XSS escaping', () => {
  const rng = mulberry32(0xb70505)
  const optionalPlugins = [
    ['companion.state', []],
    ['companion.wallet', ['wallet']],
    ['companion.persona', ['settings']],
    ['companion.diary', ['diary']],
    ['companion.social', ['social']],
    ['companion.chat', ['chat']],
    ['companion.voice', []],
    ['companion.proactive', []],
    ['companion.abs', ['abs']],
    ['companion.skills', ['skills']],
    ['connections.models', ['models']],
    ['connections.mcp', ['mcp']],
    ['desktop.ui-kit', ['ui-kit']],
    ['desktop.plugins', ['plugins']],
    ['desktop.home', ['home']],
    ['work.workspace', []],
  ]

  const styleTag = `<style id="cf-companion-style">${readConversationStyles({ includeDiagram: true })}\n${readFileSync(new URL('../ui/companion/companion.css', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')}</style>`

  for (let trial = 0; trial < 80; trial += 1) {
    const active = []
    const plugins = optionalPlugins.map(([id, views]) => {
      const on = randBool(rng, 0.55)
      if (on) active.push(id)
      return { id, views, enabled: on, status: on ? 'active' : 'disabled', pendingRestart: randBool(rng, 0.15) }
    })
    const resolvedLocale = pick(rng, ['zh-CN', 'en'])
    const hostContext = {
      catalog: { revision: `r-${trial}`, active, plugins },
      localeState: () => ({ resolvedLocale }),
      shell: { webview2: randBool(rng), name: randBool(rng) ? 'Windows' : 'macOS' },
    }
    const bridge = { endpoint: ROUTES.state, sessionEndpoint: ROUTES.session, routes: ROUTES, paths: { personalProfile: '/tmp/profile' } }

    for (const view of ['chat', 'wallet', 'settings', 'diary', 'social']) {
      if (!isViewActive(hostContext, view)) {
        assert.throws(() => embeddedPageHtml({ view, stateBridge: bridge, hostContext }), /Inactive desktop view/)
        continue
      }
      const opts = { view, stateBridge: bridge, hostContext, notice: '<img src=x>', avatarSrc: 'data:image/png;base64,AAA' }
      const html = embeddedPageHtml(opts)
      assert.ok(!html.includes('<img src=x>'), 'notice must be escaped')
      if (view === 'chat') {
        const stylePos = html.indexOf(styleTag)
        const headEnd = html.indexOf('</head>')
        const tokens = html.indexOf(DESKTOP.routes.uiTokens)
        const components = html.indexOf(DESKTOP.routes.uiComponentsCss)
        assert.ok(0 <= tokens && tokens < components && components < stylePos && stylePos < headEnd && headEnd < html.indexOf('<body'), `trial=${trial} locale=${resolvedLocale}`)
        assert.equal(html.indexOf('cf-companion-style'), html.lastIndexOf('cf-companion-style'))
        assert.equal(embeddedPageHtml(opts), html)
        const scriptPos = html.lastIndexOf(`<script src="${DESKTOP.routes.companionBundle}"`)
        assert.ok(scriptPos > headEnd && html.slice(0, scriptPos).includes(styleTag))
        assert.ok(html.replace(/<script\b[\s\S]*?(?:<\/script>|$)/gi, '').includes(styleTag))
        assert.ok(!html.includes(DESKTOP.routes.runtime))
        assert.ok(!html.includes(hostContext.catalog.revision))
        assert.equal(html.includes(DESKTOP.routes.voiceBundle), active.includes('companion.voice'))
        assert.equal(html.includes('id="feed-button"'), active.includes('companion.wallet'))
        const m = html.match(/window\.__CHONKYFISH_STATE__ = (.*?); window\.__CHONKYFISH_COMPANION__ = (\{.*?\})<\/script>/)
        assert.ok(m)
        const stateObj = JSON.parse(m[1])
        const cfgObj = JSON.parse(m[2])
        if (!active.includes('companion.state')) {
          assert.equal(stateObj, null)
        } else {
          assert.equal(Object.hasOwn(stateObj, 'sessionEndpoint'), active.includes('companion.proactive'))
        }
        assert.equal(cfgObj.modelsEnabled, active.includes('connections.models'))
        assert.equal(Object.hasOwn(cfgObj.routes, 'models'), active.includes('connections.models'))
        assert.equal(Object.hasOwn(cfgObj.routes, 'session'), active.includes('companion.proactive'))
      } else {
        assert.equal(html.includes('cf-companion-style'), false)
        assert.ok(html.includes(`src="${DESKTOP.routes.runtime}"`))
        assert.ok(!html.includes(DESKTOP.routes.companionBundle))
        assert.deepEqual(html.match(/class="cf-section" id="\w+-panel"/g), [`class="cf-section" id="${view}-panel"`])
        assert.equal(html.includes(`fetch("${ROUTES.session}"`), active.includes('companion.proactive'))
        const m = html.match(/mountDesktopSection\(document\.getElementById\('cf-content-host'\), (\{[^\n]*\})\)\n<\/script>/)
        assert.ok(m)
        const cfg = JSON.parse(m[1])
        assert.equal(cfg.view, view)
        assert.equal(cfg.locale, resolvedLocale)
        assert.deepEqual(cfg.messages, sectionMessages(view, resolvedLocale))
        assert.equal(Object.hasOwn(cfg.messages, 'app.title'), false)
        assert.ok(html.includes(`<html lang="${resolvedLocale}">`))
        const { t: vt } = createI18n(resolvedLocale)
        assert.ok(html.includes(`id="dfy-confirm-cancel">${vt('companion.confirm.cancel')}</button>`))
        assert.ok(html.includes(`id="dfy-confirm-ok">${vt('companion.confirm.ok')}</button>`))
        const expectedViewTitle = vt(`companion.menu.${view}.title`)
        assert.ok(html.includes(`<title>${vt('companion.pageTitle', { title: expectedViewTitle })}</title>`))
        if (!active.includes('companion.state')) {
          assert.equal(Object.hasOwn(cfg, 'endpoint'), false)
        }
      }
    }

    // Unsupported embedded section view fails loudly even if a bogus plugin declares it.
    assert.throws(() => embeddedPageHtml({
      view: 'bogus',
      hostContext: { catalog: { active: ['x'], plugins: [{ id: 'x', views: ['bogus'] }] } },
    }), /Unsupported embedded desktop view/)

    const homeHtml = homePageHtml({ notice: '<script>n()</script>', hostContext, avatarSrc: 'data:image/png;base64,AA', petSrc: 'data:image/png;base64,BB' })
    assert.equal(homeHtml.includes('cf-companion-style'), false)
    assert.ok(!homeHtml.includes('<script>n()</script>'))
    assert.ok(!homeHtml.includes('<details class="group-dev" open'))
    assert.ok(!homeHtml.includes('data-count-for="abs"'))
    const hasDev = active.includes('companion.abs') || active.includes('desktop.ui-kit')
    assert.equal(homeHtml.includes('class="group-dev"'), hasDev)
    assert.equal(homeHtml.includes('id="open-work"'), active.includes('work.workspace'))
    const homeScript = extractTailScript(homeHtml)
    assert.doesNotThrow(() => new vm.Script(homeScript))
    const rm = homeScript.match(/var R = (\{[^\n]*\})/)
    assert.ok(rm)
    const badgeRoutes = JSON.parse(rm[1])
    assert.equal(Object.hasOwn(badgeRoutes, 'mcp'), active.includes('connections.mcp'))
    assert.equal(Object.hasOwn(badgeRoutes, 'skills'), active.includes('companion.skills'))
  }

  // Verify interleaved zh-CN -> en -> zh-CN section rendering keeps locale caches isolated and external values intact.
  const sectionHost = locale => ({
    localeState: () => ({ resolvedLocale: locale }),
    catalog: {
      active: ['companion.state', 'companion.wallet', 'companion.persona', 'companion.diary', 'companion.social'],
      plugins: [
        { id: 'companion.state', views: [] },
        { id: 'companion.wallet', views: ['wallet'] },
        { id: 'companion.persona', views: ['settings'] },
        { id: 'companion.diary', views: ['diary'] },
        { id: 'companion.social', views: ['social'] },
      ],
    },
  })
  const rawProfilePath = '/Users/me/My <Profile> & Notes'
  const rawBridge = { endpoint: ROUTES.state, routes: ROUTES, paths: { personalProfile: rawProfilePath } }
  for (const view of ['wallet', 'settings', 'diary', 'social']) {
    const zh = embeddedPageHtml({ view, stateBridge: rawBridge, hostContext: sectionHost('zh-CN') })
    const en = embeddedPageHtml({ view, stateBridge: rawBridge, hostContext: sectionHost('en') })
    const zh2 = embeddedPageHtml({ view, stateBridge: rawBridge, hostContext: sectionHost('zh-CN') })
    assert.equal(zh2, zh, `${view} interleaved zh-CN cache mismatch`)
    assert.notEqual(en, zh, `${view} en output must differ from zh-CN`)
    const cfg = JSON.parse(en.match(/mountDesktopSection\(document\.getElementById\('cf-content-host'\), (\{[^\n]*\})\)\n<\/script>/)[1])
    assert.equal(cfg.locale, 'en')
    assert.deepEqual(cfg.messages, sectionMessages(view, 'en'))
    if (view === 'settings' || view === 'wallet') {
      assert.equal(cfg.profileDirectory, rawProfilePath, 'profileDirectory path preserved verbatim')
      assert.equal(cfg.defaultPanelPrompt, DEFAULT_PANEL_PROMPT, 'defaultPanelPrompt preserved verbatim')
      assert.equal(en.includes('<Profile> & Notes'), false, 'profile path must be escaped inside inline script')
    }
    if (view === 'social') {
      assert.ok(en.includes('value="dingtalk"') && en.includes('value="discord"'))
      assert.ok(en.includes('value="onebots-discord"') && en.includes('value="dingtalk-stream"'))
      assert.ok(en.includes('placeholder="discord-main"'))
      assert.ok(en.includes('placeholder="DISCORD_ONEBOT_TOKEN"'))
      assert.ok(en.includes('placeholder="ws://127.0.0.1:3001/"'))
    }
  }
})

test('page-shell.ts client helpers, schedulePageHtml & skillsPageHtml inline scripts match independent oracles', async () => {
  const rng = mulberry32(0xb70606)
  const shellHtml = renderPageShell({
    activeNav: 'schedule',
    title: 'T',
    eyebrow: '<e>',
    heading: '<h>',
    lead: '<l>',
    inlineScript: 'globalThis.__shell = { esc, fmtTime, fmtDate, extractErrorCode, describeHttpError }',
    hostContext: { localeState: () => ({ resolvedLocale: 'zh-CN' }) },
  })
  assert.ok(shellHtml.includes('&lt;e&gt;') && shellHtml.includes('&lt;h&gt;') && shellHtml.includes('&lt;l&gt;'))
  const shellCtx = vm.createContext({
    Intl, Date, Number, String, Array, Object, Error, Math,
    setTimeout, clearTimeout,
    document: { getElementById: () => null },
    window: {},
  })
  vm.runInContext(extractTailScript(shellHtml), shellCtx)
  const { esc, fmtTime, fmtDate, extractErrorCode, describeHttpError } = shellCtx.__shell
  const { t } = createI18n('zh-CN')
  for (let i = 0; i < 200; i += 1) {
    const text = randDangerousText(rng, 10)
    assert.equal(esc(text), oracleEscapeHtml(text))
    assert.equal(fmtDate(text), typeof text === 'string' && text.length >= 10 ? text.slice(0, 10) : (text || '—'))
  }
  assert.equal(fmtTime(null), '—')
  assert.equal(fmtTime('not-a-date'), 'not-a-date')
  assert.equal(fmtTime('2026-12-31T00:00:00Z'), '2026-12-31 08:00:00')
  assert.equal(extractErrorCode({ error: 'BOOM' }), 'BOOM')
  assert.equal(extractErrorCode({ error: { code: 'NESTED' } }), 'NESTED')
  assert.equal(describeHttpError(404, null, 'x'), t('companion.shell.err404'))
  assert.equal(describeHttpError(503, null, 'x'), t('companion.shell.err503'))
  assert.equal(describeHttpError(409, { error: 'MIGRATION_BUSY' }, 'x'), t('companion.shell.err409Migration'))
  assert.equal(describeHttpError(409, { error: { code: 'VOICE_PROVIDER_NOT_CONFIGURED' } }, 'x'), t('companion.shell.err409VoiceConfig'))
  assert.equal(describeHttpError(413, null, 'x'), t('companion.shell.err413'))
  assert.equal(describeHttpError(415, null, 'x'), t('companion.shell.err415'))

  // Verify schedule list renderer escaping & recurrence branches.
  const schedCtx = vm.createContext({
    Intl, Date, Number, String, Array, Object, Error, Math,
  })
  vm.runInContext(`${SHARED_CLIENT_CORE_JS}\n${SCHEDULE_LIST_CLIENT_JS}\nglobalThis.__render = renderScheduleItems`, schedCtx)
  const wrap = { innerHTML: '' }
  schedCtx.__render(wrap, [
    { id: '1', title: '<img onerror=1>', enabled: true, recurrence: 'once', at: '2026-12-31T00:00:00Z', prompt: '<b>p</b>' },
    { id: '2', title: 'W', enabled: false, recurrence: 'weekly', at: '09:30', daysOfWeek: [0, 3, 9], backoffUntil: '2026-12-31T01:00:00Z' },
  ], 'Asia/Shanghai')
  assert.ok(wrap.innerHTML.includes('&lt;img onerror=1&gt;'))
  assert.ok(wrap.innerHTML.includes('2026-12-31 08:00:00'))
  assert.ok(wrap.innerHTML.includes('周日、周三、周9'))
  assert.ok(wrap.innerHTML.includes('2026-12-31 09:00:00'))
  assert.ok(!wrap.innerHTML.includes('<b>p</b>'))

  // Verify schedulePageHtml and skillsPageHtml inline scripts compile cleanly.
  assert.doesNotThrow(() => new vm.Script(extractTailScript(schedulePageHtml())))
  assert.doesNotThrow(() => new vm.Script(extractTailScript(skillsPageHtml())))

  // Verify skillsPageHtml import validator rejects invalid files and accepts valid format=1 archives.
  const skillHtml = skillsPageHtml()
  const skillEls = new Map()
  const getSkillEl = id => {
    if (!skillEls.has(id)) skillEls.set(id, makeFakeElement(id))
    return skillEls.get(id)
  }
  const skillCtx = vm.createContext({
    Intl, Date, Number, String, Array, Object, JSON, Error, Math, URLSearchParams, AbortController,
    setTimeout, clearTimeout,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, enabled: true, data: { items: [], total: 0, nextOffset: null } }) }),
    document: {
      getElementById: getSkillEl,
      querySelectorAll: () => [],
    },
    window: {},
  })
  vm.runInContext(extractTailScript(skillHtml), skillCtx)
  await new Promise(resolve => setImmediate(resolve))
  const fileInput = getSkillEl('skills-file-input')
  const badArchives = [
    { size: 1048577, text: async () => '{}' },
    { size: 10, text: async () => '{bad' },
    { size: 40, text: async () => JSON.stringify({ format: 2, title: 'T', skillId: 'abc', snapshots: [{ experiences: [] }] }) },
    { size: 40, text: async () => JSON.stringify({ format: 1, title: 'T', skillId: 'Bad_ID', snapshots: [{ experiences: [] }] }) },
    { size: 40, text: async () => JSON.stringify({ format: 1, title: 'T', skillId: 'abc', snapshots: [] }) },
    { size: 40, text: async () => JSON.stringify({ format: 1, title: 'T', skillId: 'abc', snapshots: [{}] }) },
  ]
  for (const file of badArchives) {
    fileInput.dispatch('change', { target: { files: [file], value: 'x' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(getSkillEl('skills-transfer-box').hidden, true)
    assert.equal(getSkillEl('page-error').hidden, false)
  }
  const validArchive = { format: 1, title: 'Fish', skillId: 'fish-1', snapshots: [{ experiences: [{ claim: 'c' }] }] }
  fileInput.dispatch('change', { target: { files: [{ name: 'fish.json', size: 100, text: async () => JSON.stringify(validArchive) }], value: 'x' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(getSkillEl('skills-transfer-box').hidden, false)
  assert.equal(getSkillEl('page-error').hidden, true)
  assert.equal(getSkillEl('transfer-file-name').textContent, 'fish.json')
})

test('modules/pages.ts rollback invariant: partial registration failures leave zero leaked routes', () => {
  const routes = new Map()
  let failOnCall = 0
  let callCount = 0
  const runtime = {
    routes: {
      register({ kind, path, handler }) {
        callCount += 1
        assert.equal(kind, 'exact')
        if (callCount === failOnCall) throw new Error('injected failure')
        if (routes.has(path)) throw new Error('dup')
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
  }
  // installPage for scheduled-tasks registers 2 routes; failing on #2 must roll back #1.
  callCount = 0
  failOnCall = 2
  assert.throws(() => installPage(runtime, { hostContext: {} }, DESKTOP.scheduledTasks.view), /injected failure/)
  assert.equal(routes.size, 0, 'installPage must roll back route #1 when route #2 throws')

  // installUiAssets registers 4 routes; failing on any of 1..4 must leave 0 leaked routes.
  for (let failAt = 1; failAt <= 4; failAt += 1) {
    routes.clear()
    callCount = 0
    failOnCall = failAt
    assert.throws(() => installUiAssets(runtime, { hostContext: {} }), /injected failure/)
    assert.equal(routes.size, 0, `installUiAssets must roll back when route #${failAt} throws`)
  }
  assert.throws(() => installPage(runtime, { hostContext: {} }, 'nonexistent'), /未知的桌面独立页/)

  // Verify pages.ts never statically imports companion-build.mjs.
  const src = readFileSync(new URL('../modules/pages.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /^\s*import\s+.*companion-build\.mjs/m)
})

test('page-server.ts invariants: petAvailable truth table, locale HTTP validation, and Node 24 stdio control pipe', async () => {
  const rng = mulberry32(0xb70707)
  const quietNow = Date.parse('2026-12-30T18:00:00Z') // 02:00 Asia/Shanghai
  const activeNow = Date.parse('2026-12-31T02:00:00Z') // 10:00 Asia/Shanghai

  for (let trial = 0; trial < 120; trial += 1) {
    const noticeOn = randBool(rng)
    const now = randBool(rng) ? activeNow : quietNow
    const running = randBool(rng)
    const inVoice = randBool(rng)
    const resting = randBool(rng)
    const throws = randBool(rng, 0.1)
    const actual = petAvailable({
      catalog: { active: noticeOn ? ['work.notice'] : [] },
      modules: {
        chat: { sessionId: 's1', isRunning: () => { if (throws) throw new Error('boom'); return running } },
        voice: { isConversationActive: () => inVoice },
        abs: { service: { inspect: () => ({ clockView: { rest: { resting } } }) } },
      },
    }, now)
    const expected = !throws && noticeOn && now === activeNow && !running && !inVoice && !resting
    assert.equal(actual, expected)
  }

  // HTTP /desktop/locale validation (including malformed Origin -> 403, not 500).
  const home = mkdtempSync(join(tmpdir(), 'cfb7-pages-http-'))
  const server = await startPageServer({ homeRoot: home, sendTurn: async () => ({ text: 'ok' }), logger: { warn() {}, info() {} } })
  try {
    const base = `http://127.0.0.1:${server.port}`
    assert.equal((await fetch(base + DESKTOP.routes.locale, { method: 'DELETE' })).status, 405)
    assert.equal((await fetch(base + DESKTOP.routes.locale, { method: 'PUT', headers: { origin: 'not-a-valid-url' }, body: '{"locale":"en"}' })).status, 403)
    assert.equal((await fetch(base + DESKTOP.routes.locale, { method: 'PUT', headers: { origin: 'null' }, body: '{"locale":"en"}' })).status, 403)
    assert.equal((await fetch(base + DESKTOP.routes.locale, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{bad' })).status, 400)
    assert.equal((await fetch(base + DESKTOP.routes.locale, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '[]' })).status, 400)
    assert.equal((await fetch(base + DESKTOP.routes.locale, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"locale":"de"}' })).status, 400)
    assert.equal((await fetch(base + DESKTOP.routes.locale, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ locale: 'en', pad: 'x'.repeat(LIMITS.jsonBodyBytes + 10) }) })).status, 413)
    assert.equal((await fetch(base + '/does-not-exist')).status, 404)
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }

  // Node 24 direct execution of page-server.ts over stdio control pipe.
  const pipeHome = mkdtempSync(join(tmpdir(), 'cfb7-pages-pipe-'))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../page-server.ts', import.meta.url))], {
    env: { ...process.env, HOME: pipeHome, CHONKYFISH_DESKTOP_HOME: pipeHome, CHONKYFISH_DESKTOP_PARENT: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  const replies = []
  let gotPort = false
  let shutDownOk = false
  const timer = setTimeout(() => { console.error('PIPE_TIMEOUT', { gotPort, shutDownOk, replies }); child.kill('SIGKILL') }, 8000)
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('PORT=') && !gotPort) {
        gotPort = true
        child.stdin.write('null\n')
        child.stdin.write('[]\n')
        child.stdin.write(JSON.stringify({ type: 'unknown.cmd' }) + '\n')
        child.stdin.write(JSON.stringify({ type: 'pet.availability', requestId: 'req-1' }) + '\n')
        child.stdin.write(JSON.stringify({ type: 'pet.availability', requestId: 'bad id with spaces' }) + '\n')
        child.stdin.write(JSON.stringify({ type: 'pet.availability', requestId: 'req-extra', extra: 1 }) + '\n')
        child.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n')
        child.stdin.end()
      } else if (line.startsWith('PLUGIN_RESULT=')) {
        replies.push(JSON.parse(line.slice('PLUGIN_RESULT='.length)))
      } else if (line.startsWith('PET_AVAILABILITY=')) {
        replies.push({ pet: JSON.parse(line.slice('PET_AVAILABILITY='.length)) })
      } else if (line === 'SHUTDOWN=OK') {
        shutDownOk = true
      }
    }
    const [code] = await exited
    assert.equal(code, 0)
    assert.equal(gotPort, true)
    assert.equal(shutDownOk, true)
    assert.equal(replies.filter(r => r.ok === false).length, 3, 'null, [], unknown.cmd rejected cleanly')
    assert.deepEqual(replies.filter(r => r.pet), [{ pet: { requestId: 'req-1', available: false } }])
  } finally {
    clearTimeout(timer)
    rmSync(pipeHome, { recursive: true, force: true })
  }
})
