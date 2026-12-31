/**
 * 桌面页面宿主：复用现有页面，对话驱动走注入的 Pi。
 *
 *   node app/desktop/tests/run-page.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { DESKTOP, FILES, HOME_DIR, ROUTES } from '../../../core/contracts/spec.ts'
import { homePageHtml } from '../home-page.ts'
import { renderNavItems, renderSidebarGroups } from '../nav.ts'
import { startPageServer } from '../page-server.ts'

const results = []
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    results.push({ name, ok: true })
  }, error => {
    results.push({ name, ok: false, error })
  })
}

await test('点鱼身恢复面板，页面入口由原生导航配置提供', () => {
  const menu = readFileSync(new URL('../../macos/Sources/Pet/PetMenu.m', import.meta.url), 'utf8')
  assert.equal(menu.includes('OpenPanel(PanelResume)'), true)
  assert.equal(menu.includes('/page?view='), false)
  assert.equal(menu.includes('零花钱'), false)
  const view = readFileSync(new URL('../../macos/Sources/Pet/PetView.m', import.meta.url), 'utf8')
  assert.equal(view.includes('if (!dragged) PetOpenMenu(self);'), true)
  assert.equal(view.includes('rightMouseDown:(NSEvent *)event { PetOpenMenu(self); }'), true)
  assert.equal(view.includes('toggleHidden:'), true)
  const app = readFileSync(new URL('../../macos/Sources/Pet/PetApp.m', import.meta.url), 'utf8')
  assert.equal(app.includes('NSApp.mainMenu = mainMenu;'), true)
  assert.equal(app.includes('@selector(paste:)'), true)
  assert.equal(app.includes('@selector(copy:)'), true)
  assert.equal(app.includes('@selector(selectAll:)'), true)
  assert.equal(app.includes('快速对话…'), true)
  assert.equal(app.includes('initWithPetWindow:panel'), true)
  assert.equal(app.includes('view.onQuickChatTap'), true)
  assert.equal(app.includes('view.onAnchorChanged'), true)
  assert.equal(view.includes('PetBubbleOverlay'), false)
  assert.equal(view.includes('PetBubbleController'), false)
  assert.equal(view.includes('self.onQuickChatTap'), true)
  assert.equal(view.includes('self.onAnchorChanged'), true)
  const layout = readFileSync(new URL('../../macos/Sources/Pet/PetOverlayLayout.m', import.meta.url), 'utf8')
  assert.equal(layout.includes('PetComputeOverlayLayout'), true)
  const bubbleView = readFileSync(new URL('../../macos/Sources/Pet/PetSpeechBubbleView.m', import.meta.url), 'utf8')
  assert.equal(bubbleView.includes('PetBubblePanel'), true)
  assert.equal(bubbleView.includes('updateBubbleShapeIfNeeded'), true)
  const inputView = readFileSync(new URL('../../macos/Sources/Pet/PetQuickInputView.m', import.meta.url), 'utf8')
  assert.equal(inputView.includes('PetQuickInputPanel'), true)
  assert.equal(inputView.includes('hasMarkedText'), true)
  const controller = readFileSync(new URL('../../macos/Sources/Pet/PetBubbleController.m', import.meta.url), 'utf8')
  assert.equal(controller.includes('PetComputeOverlayLayout'), true)
  const chatClient = readFileSync(new URL('../../macos/Sources/Pet/PetChatClient.m', import.meta.url), 'utf8')
  assert.equal(chatClient.includes('delegateQueue:NSOperationQueue.mainQueue'), true)
  assert.equal(chatClient.includes('CHONKYFISH_ROUTE_CHAT_STREAM'), true)
  assert.equal(chatClient.includes('CHONKYFISH_ROUTE_CHAT_SEND'), true)
  assert.equal(chatClient.includes('CHONKYFISH_ROUTE_CHAT_STOP'), true)
})

await test('现有页面和原来的模块入口都由桌面宿主提供', async () => {
  const home = mkdtempSync(join(tmpdir(), 'chonkyfish-desktop-'))
  const server = await startPageServer({
    homeRoot: home,
    sendTurn: async text => ({ text: '游过来啦:' + text }),
  })
  try {
    const base = `http://127.0.0.1:${server.port}`
    const page = await fetch(`${base}/page`)
    const html = await page.text()
    assert.equal(page.status, 200)
    assert.equal(html.includes('class="home-card"'), true)
    assert.equal(html.includes(DESKTOP.routes.runtime), false)
    assert.equal(html.includes('全权限'), true)
    for (const [href, title] of [['/page?view=chat', '悄悄话'], ['/page?view=wallet', '零花钱'], ['/page?view=settings', '人格设定'], ['/page?view=diary', '日记'], ['/page?view=social', '社交'], [DESKTOP.routes.scheduledTasksPage, '定时任务'], ['/desktop/skills', '技能'], ['/desktop/settings', '设置'], ['/chonkyfish/mcp/page', '外部 MCP']]) {
      assert.equal(html.includes(`href="${href}"`), true, title)
      assert.equal(html.includes(title), true, title)
    }
    const [sidebarHtml, topNavHtml, mainLinksHtml, devHtml] = [/<aside class="cf-sidebar"[\s\S]*?<\/aside>/, /<nav class="desktop-nav"[\s\S]*?<\/nav>/, /<section class="group-links">[\s\S]*?<\/section>/, /<details class="group-dev">[\s\S]*?<\/details>/].map(re => html.match(re)?.[0] || '')
    assert.ok(devHtml && !html.includes('<details class="group-dev" open') && !html.includes('data-open-settings') && !html.includes('data-count-for="abs"') && !html.includes(JSON.stringify(ROUTES.abs)))
    for (const [href, title] of [['/page?view=abs', 'ABS 实验台'], ['/desktop/ui-kit', '组件库']]) {
      assert.equal(devHtml.includes(`href="${href}"`) && devHtml.includes(title), true, title)
      assert.equal([sidebarHtml, topNavHtml, mainLinksHtml].some(part => part.includes(`href="${href}"`)), false, title)
    }
    for (const part of [sidebarHtml, topNavHtml, mainLinksHtml]) assert.match(part, /href="\/chonkyfish\/mcp\/page"[^>]*data-settings-section="companionMcp"/)
    assert.match(mainLinksHtml, /href="\/desktop\/settings"[^>]*data-settings-section="general"/)
    const cuaCtx = (...views) => ({ catalog: { active: ['p'], plugins: [{ id: 'p', active: true, views: ['home', 'preferences', 'mcp', 'cua', ...views] }] } })
    const cuaHome = homePageHtml({ notice: '全权限', hostContext: cuaCtx() })
    for (const part of [renderNavItems('home', cuaCtx()), renderSidebarGroups('home', cuaCtx()), cuaHome]) assert.match(part, /href="\/chonkyfish\/cua\/page"[^>]*data-settings-section="companionCua"/)
    assert.equal(cuaHome.includes('class="group-dev"'), false)
    const absOnly = homePageHtml({ notice: '全权限', hostContext: { ...cuaCtx('abs'), localeState: () => ({ resolvedLocale: 'en' }) } })
    assert.equal(absOnly.includes('Development &amp; Experiments') && absOnly.includes('/page?view=abs') && !absOnly.includes('/desktop/ui-kit'), true)
    for (const assetPath of ['/desktop/ui/tokens.css', '/desktop/ui/components.css', '/desktop/ui/components.js']) {
      const asset = await fetch(`${base}${assetPath}`)
      assert.equal(asset.status, 200, assetPath)
      assert.equal((await asset.text()).length > 100, true, assetPath)
    }
    const uiKitRes = await fetch(`${base}/desktop/ui-kit`)
    assert.equal(uiKitRes.status, 200)
    const uiKitHtml = await uiKitRes.text()
    assert.equal(uiKitHtml.includes('自定义组件库'), true)
    assert.equal(uiKitHtml.includes('cf-sidebar'), true)
    assert.equal(uiKitHtml.includes('ChonkyFishUI'), true)
    const modelsHtml = await (await fetch(`${base}/chonkyfish/models/page`)).text()
    assert.equal(html.includes('href="/chonkyfish/models/page"'), false)
    assert.match(modelsHtml, /data-open-settings="providers"/)
    assert.equal(modelsHtml.includes('cf-sidebar'), true)
    assert.equal(modelsHtml.includes('id="desktop-access-notice"'), true)
    const absPage = await (await fetch(`${base}/page?view=abs`)).text()
    assert.equal(absPage.includes('ABS 实验台'), true)
    assert.equal(absPage.includes('href="/page"'), true)
    const absState = await (await fetch(`${base}/chonkyfish/abs`)).json()
    assert.equal(absState.ok, true)
    assert.equal(typeof absState.state?.drives?.social?.satisfaction, 'number')
    assert.equal(Array.isArray(absState.state?.actionSignals), true)
    const absWake = await (await fetch(`${base}/chonkyfish/abs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'wake' }),
    })).json()
    assert.equal(absWake.ok, true)
    const absActivities = await (await fetch(`${base}/chonkyfish/abs/activities`)).json()
    assert.equal(absActivities.ok, true)
    assert.equal(Array.isArray(absActivities.episodes), true)
    assert.equal(absActivities.episodes.length >= 1, true)
    const chat = await (await fetch(`${base}/page?view=chat`)).text()
    assert.equal(chat.includes('"view":"chat"'), true)
    assert.equal(chat.includes('href="/page"'), true)
    assert.equal(chat.includes('/desktop/companion-bundle.js'), true)
    assert.equal(chat.includes('/desktop/voice-bundle.js'), true)
    assert.equal(chat.includes('/runtime.js'), false)
    assert.equal(chat.includes('cf-companion-stage'), false)
    assert.equal(chat.includes('cf-companion-topbar'), false)
    assert.equal(chat.includes('pet-avatar'), false)
    assert.equal(chat.includes('stage-balance'), false)
    const companionBundle = await fetch(`${base}/desktop/companion-bundle.js`)
    assert.equal(companionBundle.status, 200)
    const companionBundleText = await companionBundle.text()
    assert.equal(companionBundleText.includes('.cf-conv-messages'), true)
    assert.equal(companionBundleText.includes('.tool-icon'), true)
    assert.equal(companionBundleText.includes('.cf-companion-root'), true)
    assert.equal(companionBundleText.includes('cf-companion-stage'), false)
    const voiceBundle = await fetch(`${base}/desktop/voice-bundle.js`)
    assert.equal(voiceBundle.status, 200)
    assert.equal((await voiceBundle.text()).includes('ChonkyFishVoiceBundle'), true)
    const diary = await (await fetch(`${base}/chonkyfish/diary?limit=60`)).json()
    assert.equal(diary.ok, true)
    assert.doesNotMatch(html, /view=sense/)
    assert.equal((await fetch(`${base}/page?view=sense`)).status, 404)
    assert.equal((await fetch(`${base}/chonkyfish/events?limit=30`)).status, 404)
    const social = await (await fetch(`${base}/chonkyfish/social`)).json()
    assert.equal(social.ok, true)
    const prefsGet = await (await fetch(`${base}/desktop/preferences`)).json()
    assert.equal(prefsGet.ok, true)
    assert.equal(prefsGet.preferences.preventIdleSleep, true)
    const prefsPut = await (await fetch(`${base}/desktop/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preventIdleSleep: false }),
    })).json()
    assert.equal(prefsPut.ok, true)
    assert.equal(prefsPut.preferences.preventIdleSleep, false)
    assert.equal((await (await fetch(`${base}/desktop/preferences`)).json()).preferences.preventIdleSleep, false)
    const prefsBad = await fetch(`${base}/desktop/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preventIdleSleep: 'yes' }),
    })
    assert.equal(prefsBad.status, 400)
    const prefsBrokenJson = await fetch(`${base}/desktop/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    })
    assert.equal(prefsBrokenJson.status, 400)
    const prefsMethod = await fetch(`${base}/desktop/preferences`, { method: 'DELETE' })
    assert.equal(prefsMethod.status, 405)
    const state = await (await fetch(`${base}/chonkyfish/state`)).json()
    assert.equal(typeof state, 'object')
    const turn = await (await fetch(`${base}/desktop/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你好' }),
    })).json()
    assert.deepEqual(turn, { ok: true, text: '游过来啦:你好' })
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

await test('配置模型厂商后，悄悄话直接走当前激活的 OpenAI 兼容模型流式回复', async () => {
  const home = mkdtempSync(join(tmpdir(), 'chonkyfish-model-chat-'))
  // 隔离长期记忆，验证旧轮询配置不会在聊天之外发起模型请求。
  mkdirSync(join(home, HOME_DIR))
  writeFileSync(join(home, HOME_DIR, FILES.config), JSON.stringify({
    version: 1, eventEngine: { enabled: true, extractTickMs: 1000 }, memory: { enabled: false },
  }))
  let requests = 0
  let lastRequest = null
  const mockApi = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      requests++
      lastRequest = { url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('data: {"choices":[{"delta":{"content":"咕噜"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"收到啦"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => mockApi.listen(0, '127.0.0.1', resolve))
  const apiPort = mockApi.address().port
  const server = await startPageServer({ homeRoot: home })
  try {
    const base = `http://127.0.0.1:${server.port}`
    const { config, paths, routes } = await (await fetch(base + ROUTES.config)).json()
    assert.equal(Object.hasOwn(config, 'eventEngine'), false)
    assert.equal(config.memory.enabled, false)
    assert.equal(Object.hasOwn(paths, 'events'), false)
    assert.equal(Object.hasOwn(routes, 'events'), false)
    const saveRes = await fetch(`${base}/chonkyfish/models`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        activeId: 'deepseek',
        providers: [{ id: 'deepseek', name: 'DeepSeek', baseUrl: `http://127.0.0.1:${apiPort}`, model: 'deepseek-chat', apiKey: 'sk-test-123' }],
      }),
    })
    assert.equal(saveRes.status, 200)
    const turn = await (await fetch(`${base}/desktop/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你在干嘛' }),
    })).json()
    assert.deepEqual(turn, { ok: true, text: '咕噜收到啦' })
    assert.equal(lastRequest.url, '/chat/completions')
    assert.equal(lastRequest.auth, 'Bearer sk-test-123')
    assert.equal(lastRequest.body.model, 'deepseek-chat')
    assert.equal(lastRequest.body.stream, true)
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.equal(requests, 1)
  } finally {
    await server.close()
    await new Promise(resolve => mockApi.close(resolve))
    rmSync(home, { recursive: true, force: true })
  }
})

await test('悄悄话聊天页使用极简单列与共享样式，无宠物舞台和立绘资源传输，保留唯一余额投喂与模型语音入口', async () => {
  const home = mkdtempSync(join(tmpdir(), 'chonkyfish-chat-boot-'))
  const server = await startPageServer({ homeRoot: home, sendTurn: async () => ({ text: '收到' }) })
  try {
    const base = `http://127.0.0.1:${server.port}`
    const html = await (await fetch(`${base}/page?view=chat`)).text()
    assert.equal(html.includes('id="dfy-confirm"'), true)
    assert.equal(html.includes('id="cf-companion-composer-mount"'), true)
    assert.equal(html.includes('id="feed-button"'), true)
    assert.equal(html.includes('id="top-balance"'), true)
    assert.equal(html.includes('id="restart-button"'), true)
    assert.equal(html.includes('id="stage-balance"'), false)
    assert.equal(html.includes('id="pet-avatar"'), false)
    assert.equal(html.includes('cf-companion-stage'), false)
    assert.equal(html.includes('cf-companion-topbar'), false)
    assert.equal(html.includes('/desktop/companion-bundle.js'), true)
    assert.equal(html.includes('/desktop/voice-bundle.js'), true)
    assert.equal(html.includes('/runtime.js'), false)
    assert.equal(html.includes('createDesktopChat'), false)
    assert.equal(html.includes('onVoiceController'), false)
    assert.equal(html.includes('cf-conv-column cf-conv-messages cf-companion-messages'), true)
    assert.equal(html.includes('__CHONKYFISH_COMPANION__'), true)
    const cfgMatch = html.match(/window\.__CHONKYFISH_COMPANION__\s*=\s*(\{[\s\S]*?\})<\/script>/)
    assert.ok(cfgMatch, 'companion config injected')
    const cfg = JSON.parse(cfgMatch[1])
    assert.equal(cfg.view, 'chat')
    assert.equal(cfg.resolvedLocale, 'zh-CN')
    assert.equal(cfg.voiceEnabled, true)
    assert.equal(cfg.modelsEnabled, true)
    assert.equal(cfg.routes.chatStop, '/desktop/chat/stop')
    assert.equal(cfg.assets.avatar.startsWith('data:image/'), true)
    assert.equal(cfg.assets.poses, undefined)

    // Real panel-state endpoint round-trip on isolated temp home:
    const st0 = await (await fetch(`${base}/chonkyfish/state`)).json()
    assert.deepEqual(st0, {})
    const put1 = await fetch(`${base}/chonkyfish/state`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, generation: 0, savedAt: new Date().toISOString(), state: { name: '小鱼', prompt: '温柔', balance: 116, ledger: [] } }),
    })
    assert.equal(put1.status, 204)
    const st1 = await (await fetch(`${base}/chonkyfish/state`)).json()
    assert.equal(st1.generation, 1)
    assert.equal(st1.state.balance, 116)
    assert.equal(st1.state.prompt, '温柔')
    const putStale = await fetch(`${base}/chonkyfish/state`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, generation: 0, savedAt: new Date().toISOString(), state: { name: '旧', balance: 10, ledger: [] } }),
    })
    assert.equal(putStale.status, 409)
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

await test('四个独立页只挂载当前面板，使用桌面脚本和对应接口', async () => {
  const home = mkdtempSync(join(tmpdir(), 'chonkyfish-sections-'))
  const server = await startPageServer({ homeRoot: home, sendTurn: async () => ({ text: '收到' }) })
  try {
    const base = `http://127.0.0.1:${server.port}`
    const response = await fetch(base + DESKTOP.routes.runtime)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /javascript/)
    const source = await response.text()
    assert.doesNotMatch(source, /mountSense|cf-sense|realChat|sendDemo|ChonkyFishVoiceBundle|mountChonkyFishPage/)
    const runtime = new vm.Script(source)
    const endpoints = { wallet: ROUTES.state, settings: ROUTES.state, diary: ROUTES.diary, social: ROUTES.social }
    for (const [view, endpoint] of Object.entries(endpoints)) {
      const page = await fetch(base + DESKTOP.routes.page + '?view=' + view)
      assert.equal(page.status, 200, view)
      const html = await page.text()
      assert.ok(html.includes(`src="${DESKTOP.routes.runtime}"`))
      assert.deepEqual(html.match(/class="cf-section" id="\w+-panel"/g), [`class="cf-section" id="${view}-panel"`])
      assert.doesNotMatch(html, /\$DSH_HOME|agent preset|chat-form|pet-stage|modal-backdrop|companion-bundle\.js|voice-bundle\.js/)
      const requests = []
      const data = {
        [ROUTES.state]: { generation: 1, state: { name: '小鱼', balance: 116, ledger: [] } },
        [ROUTES.diary]: { ok: true, dates: [] },
        [ROUTES.social]: { ok: true, config: { connections: [] } },
      }
      const node = () => ({
        children: [], dataset: {}, options: [], classList: { add() {}, remove() {} },
        addEventListener(type, fn) { this[type] = fn }, setAttribute() {}, querySelectorAll() { return [] },
        appendChild(child) { this.children.push(child) }, append(...items) { this.children.push(...items) },
        replaceChildren(...items) { this.children = items },
      })
      const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, node()]))
      nodes['cf-content-host'].querySelector = selector => nodes[selector.slice(1)]
      const context = vm.createContext({
        window: node(), document: { ...node(), createElement: node, getElementById: id => nodes[id] },
        setInterval() {}, setTimeout() {},
        async fetch(url) {
          const path = url.split('?')[0]
          requests.push(path)
          return { ok: true, json: async () => data[path] }
        },
      })
      runtime.runInContext(context)
      for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(script, context)
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(requests, [ROUTES.session, endpoint], view)
      if (view === 'settings') assert.equal(nodes['fish-name'].value, '小鱼')
      if (view === 'diary') assert.equal(nodes['diary-title'].textContent, '还没有日记')
      if (view === 'social') assert.equal(nodes['social-new'].disabled, false)
      if (view === 'wallet') {
        assert.equal(nodes['wallet-big'].children[0], '116 ')
        nodes['clear-ledger'].click()
        assert.equal(nodes['dfy-confirm'].hidden, false)
        nodes['dfy-confirm-cancel'].click()
        await Promise.resolve()
        assert.equal(nodes['dfy-confirm'].hidden, true)
        assert.equal(nodes.toast.textContent, undefined)
        nodes['clear-ledger'].click()
        nodes['dfy-confirm-ok'].click()
        await Promise.resolve()
        assert.equal(nodes.toast.textContent, '账本已经清空')
      }
    }
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

for (const item of results) {
  if (!item.ok) {
    console.error('FAIL', item.name)
    console.error(item.error)
    process.exitCode = 1
  } else {
    console.log('ok', item.name)
  }
}
if (results.some(item => !item.ok)) process.exit(1)
console.log(`${results.length} passed`)
