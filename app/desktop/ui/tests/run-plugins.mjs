import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import { DESKTOP, ROUTES } from '../../../../core/contracts/spec.ts'
import { embeddedPageHtml } from '../../embedded-page.ts'
import { homePageHtml } from '../../home-page.ts'
import { installPage, installUiAssets } from '../../modules/pages.ts'
import { settingsPageHtml } from '../../pages/settings-page.ts'
import { scheduledTasksPageHtml } from '../../pages/scheduled-tasks-page.ts'
import { pluginsPageHtml } from '../../plugins-page.ts'
import { readDesktopBrowserScript } from '../../pages/ui-assets.ts'
import { validateOwnerAvatarDataUrl } from '../../algorithms/owner-avatar.ts'

function entry(id, title, views = [], options = {}) {
  return { id, title, views, group: '日常陪伴', permissions: [], requires: [], enabled: true, status: 'active', ...options }
}

function catalog(...plugins) {
  const active = plugins.filter(p => p.status === 'active').map(p => p.id)
  return { revision: 'revision-1', active, plugins }
}

const management = entry('desktop.plugins', '插件管理', ['plugins'], { group: '桌面', required: true })
const chat = entry('companion.chat', '悄悄话', ['chat'], { permissions: ['会话读写'] })

function runScripts(html, { window = {}, buttons = [], location = { search: '', hash: '' } } = {}) {
  const requests = []
  const nodes = new Map()
  const document = {
    getElementById(id) {
      if (!html.includes(`id="${id}"`)) return null
      if (!nodes.has(id)) nodes.set(id, {
        value: '', addEventListener(event, handler) { this[event] = handler },
        setAttribute(k, v) { this[k] = String(v) }, getAttribute(k) { return this[k] ?? null },
      })
      return nodes.get(id)
    },
    querySelectorAll(selector) { return selector === 'button[data-plugin]' ? buttons : [] },
    addEventListener() {},
  }
  const context = vm.createContext({
    document, window, location, URLSearchParams,
    fetch(url) { requests.push(url); return new Promise(() => {}) },
  })
  for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(code, context)
  return { requests, nodes }
}

const settingsMeta = html => JSON.parse(html.match(/data-cf-settings-meta="([^"]+)"/)[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&'))

test('管理页显示权限、传递依赖、待重启和故障原因，只有原生桥可发起变更', () => {
  const data = catalog(management, chat,
    entry('companion.schedule', '日程', ['schedule'], { requires: [chat.id] }),
    entry('companion.diary', '日记', ['diary'], { requires: ['companion.schedule'] }),
    entry('companion.skills', '技能', ['skills'], { pendingRestart: true, enabled: false }),
    entry('companion.voice', '语音', [], { status: 'failed', error: '读取失败 <script>throw 1</script>' }))
  data.revision = '</script><script>throw 1</script>'
  const html = pluginsPageHtml({ catalog: data })
  assert.match(html, /会话读写/)
  assert.match(html, /停用后也将无法加载　日程、日记/)
  assert.match(html, /重启后停用/)
  assert.match(html, /读取失败 &lt;script&gt;/)
  assert.doesNotMatch(html, /data-plugin="desktop\.plugins"/)
  assert.match(html, /disabled\s+aria-label="停用悄悄话" data-plugin="companion.chat" data-enabled="false"/)
  const button = { disabled: true, dataset: { plugin: chat.id, enabled: 'false' }, addEventListener(type, fn) { this[type] = fn } }
  runScripts(html, { buttons: [button] })
  assert.equal(button.disabled, true)
  assert.equal(button.click, undefined)
  const messages = []
  const window = { webkit: { messageHandlers: { desktopPlugins: { postMessage(value) { messages.push({ ...value }) } } } } }
  const { requests } = runScripts(html, { buttons: [button], window })
  assert.equal(button.disabled, false)
  button.click()
  assert.deepEqual(messages, [{ id: chat.id, enabled: false, revision: data.revision }])
  assert.deepEqual(requests, [])
})

test('主页与快捷导航以已加载视图为准，停用或故障的端点不发请求', () => {
  const hostContext = { catalog: catalog(management, entry('desktop.home', '概览主页', ['home']),
    entry('companion.chat', '悄悄话', ['chat'], { enabled: true, status: 'disabled', pendingRestart: true }),
    entry('companion.skills', '技能', ['skills'], { enabled: false, pendingRestart: true }),
    entry('connections.mcp', '外部 MCP', ['mcp'], { status: 'failed' })) }
  const html = homePageHtml({ hostContext })
  assert.ok(html.includes(`href="${DESKTOP.routes.plugins}"`))
  assert.ok(html.includes(`href="${DESKTOP.routes.skillsPage}"`))
  assert.ok(!html.includes('view=chat') && !html.includes(ROUTES.mcpPage))
  assert.deepEqual(runScripts(html).requests, [ROUTES.skills + '?action=list&limit=1'])
  const recovery = pluginsPageHtml({ catalog: catalog(management) })
  assert.ok(!recovery.includes(`href="${DESKTOP.routes.page}"`))
})

test('依赖未启用时给出原因，授权变更和启动失败分别展示', () => {
  const data = catalog(management, { ...chat, status: 'disabled', enabled: false },
    entry('companion.voice', '语音', [], { requires: [chat.id], enabled: false, status: 'disabled' }),
    entry('companion.pi', 'Pi', [], { status: 'disabled', enabled: false, permissions: ['full-access'], error: '权限变化' }),
    entry('companion.skills', '技能', ['skills'], { status: 'failed' }),
    entry('desktop.migration', '迁移', [], { status: 'blocked', error: '依赖不可用' }))
  const hostContext = { catalog: data }
  const html = pluginsPageHtml({ catalog: data, hostContext })
  assert.match(html, /需先启用　悄悄话/)
  assert.doesNotMatch(html, /data-plugin="companion\.voice"/)
  assert.match(html, /需重新授权/)
  assert.match(html, /无沙箱/)
  assert.match(html, /data-status="issue"/)
  assert.match(html, /加载失败/)
  assert.match(html, /依赖不可用/)
  const settings = settingsPageHtml({ hostContext })
  assert.doesNotMatch(settings, /id="migration-status-btn"/)
  const blockedRun = runScripts(settings, { location: { search: '?section=transfer', hash: '' } })
  assert.deepEqual(blockedRun.requests, [])
  assert.equal(blockedRun.nodes.get('open-settings-compat').getAttribute('data-open-settings'), 'general')
  assert.equal(settingsMeta(settings).active.migration, false)
})

test('设置页按授权暴露语音、资料迁移与防休眠元数据并限制旧锚点跳转，日程启停均不产生旧页签或请求', () => {
  const ids = ['companion.voice', 'desktop.migration', 'desktop.preferences', 'companion.schedule']
  const targets = [
    ['#panel-voice', 'voice', 'companionVoice'],
    ['#panel-transfer', 'migration', 'companionTransfer'],
    ['#desktop-storage-section', 'preferences', 'storage'],
  ]
  for (let mask = 0; mask < 16; mask++) {
    const active = ids.filter((_, index) => mask & (1 << index))
    const hostContext = { catalog: catalog(...active.map(id => entry(id, id)), entry('companion.memory', '记忆')) }
    const html = settingsPageHtml({ hostContext })
    const meta = settingsMeta(html)
    assert.doesNotMatch(html, /tab-btn-schedule|settings-schedule|loadSettingsSchedule/)
    assert.ok(!html.includes(ROUTES.schedule))
    assert.equal(meta.active.memory, true)
    assert.equal(runScripts(html, { location: { search: '', hash: '#config-switches' } }).nodes.get('open-settings-compat').getAttribute('data-open-settings'), 'companionFeatures')
    for (const [index, [hash, key, section]] of targets.entries()) {
      const { requests, nodes } = runScripts(html, { location: { search: '', hash } })
      assert.deepEqual(requests, [])
      assert.equal(meta.active[key], active.includes(ids[index]), key)
      assert.equal(nodes.get('open-settings-compat').getAttribute('data-open-settings'), meta.active[key] ? section : 'general', hash)
    }
  }
})

test('共享嵌入页不提供已停用的弹窗、语音、模型与主动会话上报', () => {
  const hostContext = { catalog: catalog(chat, entry('companion.state', '状态')) }
  const html = embeddedPageHtml({ view: 'chat', hostContext,
    stateBridge: { hostContext, routes: ROUTES, sessionEndpoint: ROUTES.session } })
  for (const id of ['social-button', 'wallet-button', 'pet-wallet', 'feed-button', 'diary-button',
    'settings-button', 'desktop-model-select', 'voice-button']) assert.ok(!html.includes(`id="${id}"`), id)
  for (const route of [DESKTOP.routes.voiceBundle, ROUTES.diary, ROUTES.session, ROUTES.models]) assert.ok(!html.includes(route), route)
  assert.ok(!html.includes(hostContext.catalog.revision))
  assert.deepEqual(runScripts(html).requests, [])

  const diaryMode = { catalog: catalog(entry('companion.state', '状态'), entry('companion.diary', '日记', ['diary'])) }
  const diary = embeddedPageHtml({ view: 'diary', hostContext: diaryMode, stateBridge: { routes: ROUTES } })
  assert.ok(diary.includes(ROUTES.diary))
  for (const route of [ROUTES.social, ROUTES.session, DESKTOP.routes.voiceBundle, DESKTOP.routes.companionBundle]) {
    assert.ok(!diary.includes(route), route)
  }
  assert.doesNotMatch(diary, /id="(?:wallet|settings|social)-panel"/)
  assert.throws(() => embeddedPageHtml({ view: 'wallet', hostContext: diaryMode }), /Inactive desktop view/)
})

test('按插件登记、卸载精确路由，管理页拒绝 HTTP 写操作，捕获最新修订', () => {
  const routes = new Map()
  const runtime = { routes: { register({ kind, path, handler }) {
    assert.equal(kind, 'exact')
    if (routes.has(path)) throw new Error('重复注册')
    routes.set(path, handler)
    return () => routes.delete(path)
  } } }
  const hostContext = { catalog: catalog(management) }
  const assets = installUiAssets(runtime)
  const page = installPage(runtime, { hostContext }, 'plugins')
  assert.equal(routes.size, 5)
  const handle = routes.get(DESKTOP.routes.plugins)
  for (const [method, status] of [['GET', 200], ['HEAD', 200], ['POST', 405]]) {
    hostContext.catalog.revision = 'revision-2'
    const response = { writeHead(code) { this.code = code }, end(html) { this.html = html } }
    handle({ method }, response)
    assert.equal(response.code, status)
    if (method === 'GET') assert.match(response.html, /revision-2/)
    if (method === 'HEAD') assert.equal(response.html, undefined)
  }
  page.close()
  assert.equal(routes.size, 4)
  assets.close()
  assert.equal(routes.size, 0)
  routes.set(DESKTOP.routes.uiComponentsJs, () => {})
  assert.throws(() => installUiAssets(runtime), /重复注册/)
  assert.deepEqual([...routes.keys()], [DESKTOP.routes.uiComponentsJs])
})

test('宠物陪伴侧栏统一使用左侧窄栏切换器，图标顺序/可访问性/窄窗/仅陪伴均一致', () => {
  const work = entry('work.workspace', '工作台', [])
  const home = entry('desktop.home', '概览主页', ['home'])
  const diary = entry('companion.diary', '日记', ['diary'])
  const hostContext = { catalog: catalog(management, home, chat, diary, work) }
  const homeHtml = homePageHtml({ hostContext })
  assert.match(homeHtml, /<div class="activity-rail" aria-label="导航与工具"><nav class="page-switch" aria-label="切换页面">/)
  assert.doesNotMatch(homeHtml, /cf-segmented page-switch/)
  const homeWorkPos = homeHtml.indexOf('data-open-work="home"')
  const homeAvatarPos = homeHtml.indexOf('class="rail-btn is-active" aria-current="page" href="/page?view=chat"')
  const homeTasksPos = homeHtml.indexOf('data-rail-nav="scheduled-tasks"')
  assert.ok(homeWorkPos > 0 && homeAvatarPos > homeWorkPos && homeTasksPos > homeAvatarPos, '窄栏顺序应为 工作台 → 陪伴 → 定时任务')
  assert.match(homeHtml, /class="rail-btn" data-open-work="home" title="工作台" aria-label="工作台" hidden><svg/)
  assert.match(homeHtml, /class="rail-btn is-active" aria-current="page" href="\/page\?view=chat" title="宠物陪伴" aria-label="宠物陪伴">/)
  assert.match(homeHtml, /<a class="rail-btn" href="\/desktop\/scheduled-tasks" data-rail-nav="scheduled-tasks" title="定时任务" aria-label="定时任务">/)
  assert.match(homeHtml, /<div class="rail-tools"><\/div><div class="rail-bottom" data-cf-settings-meta="[^"]+"><\/div>/)
  assert.doesNotMatch(homeHtml, /href="\/desktop\/settings"/, '侧栏不应保留重复的同名设置链接')
  assert.doesNotMatch(homeHtml, /<div class="sidebar-pane">[\s\S]*href="\/desktop\/schedule"/, '侧栏不应保留重复的日程菜单')
  assert.match(homeHtml, /<div class="sidebar-pane">[\s\S]*href="\/page\?view=diary"/)
  assert.doesNotMatch(homeHtml, /Desktop Studio/)

  const tasksHtml = scheduledTasksPageHtml({ hostContext })
  assert.match(tasksHtml, /<aside class="cf-sidebar is-rail-only"/)
  assert.doesNotMatch(tasksHtml, /<div class="sidebar-pane">/)
  assert.match(tasksHtml, /<a class="rail-btn" href="\/page\?view=chat" data-rail-nav="companion"/)
  assert.match(tasksHtml, /<button type="button" class="rail-btn is-active" aria-current="page" data-rail-nav="scheduled-tasks"/)
  assert.ok(!tasksHtml.includes(hostContext.catalog.revision), '未启用定时任务管理时不得暴露 revision')

  const chatHtml = embeddedPageHtml({
    view: 'chat', hostContext,
    stateBridge: { hostContext, routes: ROUTES, sessionEndpoint: ROUTES.session },
  })
  assert.match(chatHtml, /<button type="button" class="rail-btn" data-open-work="chat" title="工作台" aria-label="工作台" hidden><svg/)
  assert.match(chatHtml, /<button type="button" class="rail-btn is-active" aria-current="page" title="宠物陪伴" aria-label="宠物陪伴">/)
  assert.ok(chatHtml.indexOf('data-open-work="chat"') < chatHtml.indexOf('aria-label="宠物陪伴"'))
  assert.match(chatHtml, /<div class="sidebar-pane">[\s\S]*href="\/page\?view=diary"/)

  const diaryHtml = embeddedPageHtml({
    view: 'diary', hostContext,
    stateBridge: { hostContext, routes: ROUTES, sessionEndpoint: ROUTES.session },
  })
  assert.match(diaryHtml, /data-open-work="diary"/)
  assert.match(diaryHtml, /<a class="rail-btn is-active" aria-current="page" href="\/page\?view=chat" title="宠物陪伴" aria-label="宠物陪伴">/)
  for (const [source, html] of [['home', homeHtml], ['chat', chatHtml], ['diary', diaryHtml], ['scheduled-tasks', tasksHtml]]) {
    assert.equal([...html.matchAll(new RegExp(`data-open-work="${source}"`, 'g'))].length, 2, `${source} should expose work and monitor entries`)
    assert.equal([...html.matchAll(/data-work-target="monitor"/g)].length, 1, `${source} should expose one monitor entry`)
  }

  const withoutWork = pluginsPageHtml({ catalog: catalog(management, chat), hostContext: { catalog: catalog(management, chat) } })
  assert.match(withoutWork, /<a class="rail-btn is-active" aria-current="page" href="\/page\?view=chat" title="宠物陪伴" aria-label="宠物陪伴">/)
  assert.doesNotMatch(withoutWork, /data-open-work|data-work-target/)

  const recoveryOnly = pluginsPageHtml({ catalog: catalog(management), hostContext: { catalog: catalog(management) } })
  assert.match(recoveryOnly, /<button type="button" class="rail-btn is-active" aria-current="page" title="宠物陪伴" aria-label="宠物陪伴">/)
  assert.doesNotMatch(recoveryOnly, /data-open-work|data-work-target|href="\/page\?view=chat"/)

  const enHtml = homePageHtml({ hostContext: { ...hostContext, localeState: () => ({ resolvedLocale: 'en' }) } })
  assert.match(enHtml, /aria-label="Navigation and tools"/)
  assert.match(enHtml, /aria-label="Switch view"/)
  assert.match(enHtml, /aria-label="Workbench"/)
  assert.match(enHtml, /aria-label="Companion"/)

  // 窄窗保留左侧窄栏，不把顶层切换藏进 display:none；外观设置按钮挂入 rail-bottom。
  const componentsCss = readFileSync(new URL('../components.css', import.meta.url), 'utf8')
  const narrowBlock = componentsCss.match(/@media \(max-width: 960px\) \{([\s\S]*?)\n\}/)?.[1] || ''
  assert.match(narrowBlock, /\.cf-window > \.cf-sidebar \{ width: var\(--cf-rail-w\); \}/)
  assert.match(narrowBlock, /\.cf-window > \.cf-sidebar > \.sidebar-pane \{ display: none; \}/)
  assert.match(narrowBlock, /\.desktop-nav \{ display: flex; \}/)
  assert.doesNotMatch(narrowBlock, /\.cf-sidebar \{ display: none; \}/)
  assert.match(componentsCss, /\.rail-btn:focus-visible \{ outline: 2px solid var\(--cf-accent\); outline-offset: -2px; \}/)
  assert.match(componentsCss, /\.rail-btn\.is-active img \{ box-shadow: 0 0 0 1\.5px var\(--cf-accent\); \}/)
  assert.match(componentsCss, /\.cf-seg-thumb, \.cf-switch-knob, \.cf-meter-fill, \.rail-btn \{ transition: none; \}/)

  const settingsClient = readFileSync(new URL('../settings/companion-client.ts', import.meta.url), 'utf8')
  const appearanceClient = readFileSync(new URL('../appearance/client.ts', import.meta.url), 'utf8')
  assert.match(componentsCss, /\.rail-bottom \.companion-preferences/)
  assert.match(settingsClient, /sidebar\?\.querySelector\('\.activity-rail > \.rail-bottom'\)/)
  assert.match(settingsClient, /if \(railBottom\) railBottom\.append\(entry\)/)
  assert.match(settingsClient, /dataset\.cfSettingsHost/)
  assert.match(settingsClient, /cf-settings-host-ready/)
  assert.match(settingsClient, /__cfCompanionSettingsStarted/)
  assert.match(appearanceClient, /dataset\.cfSettingsHost/)
  assert.match(appearanceClient, /cf-settings-host-ready/)
  assert.match(appearanceClient, /getElementById\('companionSettings'\)/)
  assert.doesNotMatch(appearanceClient, /companion-preferences|createSettingsShell|function companion\(/)

  // components.ts 经宿主类型擦除后仅在存在原生桥时显示公文包按钮，双端载荷各自保持原有契约。
  const componentsJs = readDesktopBrowserScript('components.ts', { sourceUrl: DESKTOP.routes.uiComponentsJs })
  const makeButton = (view, webview2 = false, workTarget = undefined) => ({
    hidden: true,
    dataset: { openWork: view, ...(webview2 ? { webview2: '' } : {}), ...(workTarget ? { workTarget } : {}) },
    handlers: {},
    addEventListener(type, fn) { this.handlers[type] = fn },
  })
  const runComponents = (buttons, win) => {
    const doc = {
      readyState: 'complete',
      body: { dataset: {} },
      querySelectorAll(selector) {
        if (selector === '[data-open-work][data-webview2]') return buttons.filter(b => 'webview2' in b.dataset)
        if (selector === '[data-open-work]') return buttons
        return []
      },
      addEventListener() {},
    }
    vm.runInNewContext(componentsJs, { window: win, document: doc, MutationObserver: undefined, requestAnimationFrame: fn => fn() })
  }
  const noBridgeBtn = makeButton('chat')
  runComponents([noBridgeBtn], {})
  assert.equal(noBridgeBtn.hidden, true)

  const macCalls = []
  const macHomeBtn = makeButton('home'), macChatBtn = makeButton('chat'), macMonitorBtn = makeButton('diary', false, 'monitor')
  runComponents([macHomeBtn, macChatBtn, macMonitorBtn], { webkit: { messageHandlers: { openWork: { postMessage(v) { macCalls.push(v) } } } } })
  assert.equal(macHomeBtn.hidden, false)
  assert.equal(macChatBtn.hidden, false)
  macHomeBtn.handlers.click()
  macChatBtn.handlers.click()
  macMonitorBtn.handlers.click()
  assert.deepEqual(macCalls.map(item => ({ ...item })), [
    { view: 'home', target: 'sessions' },
    { view: 'chat', target: 'sessions' },
    { view: 'diary', target: 'monitor' },
  ])

  const winCalls = []
  const winChatBtn = makeButton('chat', true), winMonitorBtn = makeButton('home', true, 'monitor')
  runComponents([winChatBtn, winMonitorBtn], { chrome: { webview: { postMessage(v) { winCalls.push(v) } } } })
  assert.equal(winChatBtn.hidden, false)
  winChatBtn.handlers.click()
  winMonitorBtn.handlers.click()
  assert.deepEqual(winCalls.map(item => ({ ...item })), [
    { type: 'work.open', view: 'chat', target: 'sessions' },
    { type: 'work.open', view: 'home', target: 'monitor' },
  ])
})

test('统一设置路由清单与面板脚本满足安全约束，且无重复设置导航入口', async () => {
  const { companionSettingsRoutes } = await import('../../modules/companion-settings-routes.ts')
  const { buildCompanionSettingsBundle } = await import('../settings/companion-build.mjs')
  const { renderNavItems } = await import('../../nav.ts')
  assert.ok(!Object.hasOwn(companionSettingsRoutes, 'scheduleRead'))
  for (const file of ['../work/body.html', '../work/settings.ts', '../settings/shell.ts', '../settings/companion-client.ts']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /companionSchedule|mountCompanionSchedule|scheduleRead/, file)
  }
  const serializedRoutes = JSON.stringify(companionSettingsRoutes)
  assert.doesNotMatch(serializedRoutes, /\/chonkyfish\/state/, '不得向工作台暴露完整陪伴 state 路由')
  for (const file of ['../settings/shell.ts', '../settings/companion-panels.ts', '../../pages/settings-page.ts']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|localStorage|\bfetch\(/, file)
  }
  const bundle = buildCompanionSettingsBundle({ refresh: true })
  assert.ok(bundle.length > 1000)
  new vm.Script(bundle)
  assert.doesNotMatch(bundle, /companionSchedule|cp-schedule-|scheduleRead/)
  assert.ok(bundle.includes('cp-owner-avatar-preset'))
  for (const id of DESKTOP.ownerAvatar.presetIds) {
    const bytes = readFileSync(new URL(`../../../../${DESKTOP.ownerAvatar.presetDir}/${id}.webp`, import.meta.url))
    const chunk = bytes.subarray(12, 16).toString('ascii')
    const width = chunk === 'VP8X' ? 1 + bytes.readUIntLE(24, 3) : chunk === 'VP8L' ? 1 + (bytes.readUInt32LE(21) & 0x3fff) : chunk === 'VP8 ' ? bytes.readUInt16LE(26) & 0x3fff : 0
    const height = chunk === 'VP8X' ? 1 + bytes.readUIntLE(27, 3) : chunk === 'VP8L' ? 1 + ((bytes.readUInt32LE(21) >> 14) & 0x3fff) : chunk === 'VP8 ' ? bytes.readUInt16LE(28) & 0x3fff : 0
    assert.equal(width, DESKTOP.ownerAvatar.maxDimension, id)
    assert.equal(height, DESKTOP.ownerAvatar.maxDimension, id)
    const expectedUrl = `data:image/webp;base64,${bytes.toString('base64')}`
    assert.equal(validateOwnerAvatarDataUrl(expectedUrl), expectedUrl, id)
    assert.ok(bundle.includes(expectedUrl), `companion settings bundle missing owner avatar preset ${id}`)
  }
  const clientSrc = readFileSync(new URL('../settings/companion-client.ts', import.meta.url), 'utf8')
  const fetched = []
  const api = vm.runInNewContext(
    `${stripTypeScriptTypes(clientSrc.slice(clientSrc.indexOf('function createHttpApi()'), clientSrc.indexOf('function readMeta(')))}\ncreateHttpApi()`,
    { companionSettingsRoutes, ROUTES, fetch: async url => { fetched.push(url); return { ok: true, status: 200, json: async () => ({ ok: true }) } } },
  )
  const id = 'cc661e24-d91c-469f-aecc-03475b704806'
  await api.http('migrationStatus')
  await api.http('migrationStatus', { id })
  await api.http('storageRead', { id })
  assert.deepEqual(fetched, [ROUTES.migrationStatus, `${ROUTES.migrationStatus}?id=${id}`, DESKTOP.routes.storage])
  for (const input of [{ id: 123 }, { id: '../x' }, { id, extra: true }]) await assert.rejects(() => api.http('migrationStatus', input))

  const navHtml = renderNavItems('home', { catalog: catalog(management, chat, entry('desktop.config', '设置', ['preferences']), entry('companion.schedule', '日程', ['schedule'])) })
  assert.doesNotMatch(navHtml, /\/desktop\/settings/, '窄窗顶栏不应出现重复的设置标签')
  assert.doesNotMatch(navHtml, /\/desktop\/schedule/, '窄窗顶栏不应出现重复的日程标签')
  const compatHtml = settingsPageHtml({ hostContext: { catalog: catalog(management, entry('desktop.config', '设置', ['preferences'])) } })
  assert.match(compatHtml, /id="open-settings-compat"[^>]*data-open-settings="general"/, '旧设置页兼容入口应仍可用')
  assert.match(compatHtml, /config-switches/, '旧设置页兼容入口应保留旧锚点映射')
})
