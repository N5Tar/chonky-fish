/**
 * 桌面页面宿主：复用现有页面，对话驱动走注入的 Pi。
 *
 *   node app/desktop/tests/run-page.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { DESKTOP, FILES, HOME_DIR, ROUTES } from '../../../core/contracts/spec.ts'
import { homePageHtml } from '../home-page.ts'
import { renderNavItems, renderSidebarGroups } from '../nav.ts'
import { startPageServer } from '../page-server.ts'
import { parseOwnerAvatarUpdate, resolveOwnerAvatarPresets, validateOwnerAvatarDataUrl } from '../algorithms/owner-avatar.ts'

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
    const chatHead = chat.slice(0, Math.max(0, chat.indexOf('</head>')))
    assert.equal(chatHead.includes('.cf-conv-messages'), true)
    assert.equal(chatHead.includes('.tool-icon'), true)
    assert.equal(chatHead.includes('.cf-companion-root'), true)
    assert.doesNotMatch(companionBundleText, /cf-companion-style|__COMPANION_CSS__|document\.createElement\(["']style["']\)/)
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

await test('个人头像与偏好历史在真实宿主上满足模型属性、超限拒绝、隔离与持久化', async () => {
  const envKeys = ['HOME', 'CHONKYFISH_DESKTOP_HOME', 'TMPDIR']
  const prevEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))
  const tempRoot = mkdtempSync(join(tmpdir(), 'chonkyfish-avatar-props-'))
  for (const k of envKeys) process.env[k] = mkdirSync(join(tempRoot, k.toLowerCase()), { recursive: true })
  const presets = DESKTOP.ownerAvatar.presetIds.map(id => ({ id, src: `data:image/webp;base64,${readFileSync(new URL(`../../../${DESKTOP.ownerAvatar.presetDir}/${id}.webp`, import.meta.url)).toString('base64')}` }))
  const presetMap = Object.fromEntries(presets.map(p => [p.id, p.src]))
  const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const pngBytes = Buffer.from(validPng.split(',')[1], 'base64')
  const makePng = d => `data:image/png;base64,${Buffer.concat([pngBytes, Buffer.alloc(DESKTOP.ownerAvatar.maxBytes - pngBytes.length + d, 0x5a)]).toString('base64')}`
  const uploads = [
    ['png-1x1', validPng], ['png-max', makePng(0)],
    ['jpeg-4b', `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')}`],
    ['webp-12b', `data:image/webp;base64,${Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]).toString('base64')}`],
  ]
  const badAvatars = [
    'https://example.com/a.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    `data:image/jpeg;base64,${validPng.split(',')[1]}`,
    `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.alloc(8)]).toString('base64')}`,
    `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0x00]).toString('base64')}`,
    `data:image/webp;base64,${Buffer.from('RIFFWEBP').toString('base64')}`,
    `${validPng.slice(0, -2)}B=`, `${validPng.slice(0, -3)}===`, `${presets[0].src.slice(0, 60)}!${presets[0].src.slice(61)}`, 123,
  ]
  const putInit = body => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const bad = (label, body, status = 400, err) => [label, typeof body === 'function' ? m => putInit(body(m)) : () => putInit(body), status, err]
  const rngFor = seed => () => {
    seed = (seed + 0x6d2b79f5) >>> 0
    const t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0) / 0x100000000
  }
  const prefs = (base, init) => fetch(`${base}${DESKTOP.routes.preferences}`, init)
  const verify = async (base, otherBase, model, etag, sleepRef, expectedSleep, ctx) => {
    const getRes = await prefs(base)
    assert.equal(getRes.status === 200 && getRes.headers.get('etag') === etag, true, `${ctx}: GET/etag`)
    assert.deepEqual(await getRes.json(), { ok: true, preferences: model }, `${ctx}: GET`)
    const headRes = await prefs(base, { method: 'HEAD' })
    assert.equal(headRes.status === 200 && headRes.headers.get('etag') === etag && await headRes.text() === '', true, `${ctx}: HEAD`)
    assert.equal((await prefs(base, { headers: { 'if-none-match': etag } })).status, 304, `${ctx}: 304`)
    assert.equal((await prefs(base, { headers: { 'if-none-match': '"stale"' } })).status, 200, `${ctx}: stale`)
    const cfg = JSON.parse((await (await fetch(`${base}/page?view=chat`)).text()).match(/window\.__CHONKYFISH_COMPANION__\s*=\s*(\{[\s\S]*?\})<\/script>/)[1])
    assert.equal(cfg.assets.ownerAvatar === model.ownerAvatar && cfg.routes.preferences === DESKTOP.routes.preferences, true, `${ctx}: SSR`)
    assert.equal(sleepRef.count, expectedSleep, `${ctx}: sleep callback`)
    assert.deepEqual(await (await prefs(otherBase)).json(), { ok: true, preferences: { preventIdleSleep: true, ownerAvatar: null } }, `${ctx}: iso`)
  }
  try {
    for (const [val, err] of [...badAvatars.map(v => [v, 'invalid-owner-avatar']), [makePng(1), 'owner-avatar-too-large']]) {
      const res = parseOwnerAvatarUpdate(val)
      assert.equal(Reflect.set(res, 'ok', true) || Reflect.set(res, 'error', 'tampered'), false)
      assert.deepEqual(parseOwnerAvatarUpdate(val), { ok: false, error: err })
      assert.equal(validateOwnerAvatarDataUrl(val), null, String(val))
    }
    assert.equal(validateOwnerAvatarDataUrl('not-an-image'), null)
    assert.equal(Object.isFrozen(resolveOwnerAvatarPresets(presetMap)) && resolveOwnerAvatarPresets(presetMap).length === presets.length, true)
    assert.deepEqual(resolveOwnerAvatarPresets({ seal: presetMap.seal, tabby: validPng }).map(p => p.id), ['seal'])
    assert.deepEqual(resolveOwnerAvatarPresets(Object.assign(Object.create({ tabby: presetMap.tabby }), { seal: presetMap.seal })).map(p => p.id), ['seal'])
    assert.equal(validateOwnerAvatarDataUrl(`${presetMap.seal.slice(0, -1)}!`), null)
    resolveOwnerAvatarPresets(presetMap)
    const otherServer = await startPageServer({ homeRoot: join(tempRoot, 'iso-peer'), sendTurn: async () => ({ text: 'iso' }) })
    try {
      const otherBase = `http://127.0.0.1:${otherServer.port}`
      for (const seed of [0x20261231, 0x0badc0de]) {
        const rng = rngFor(seed)
        const home = join(tempRoot, `home-${seed.toString(16)}`)
        const sleepRef = { count: 0 }
        let server, base
        const restart = async () => {
          if (server) await server.close()
          server = await startPageServer({ homeRoot: home, sendTurn: async () => ({ text: 'ok' }), onPreferenceChange: () => { sleepRef.count += 1 } })
          base = `http://127.0.0.1:${server.port}`
        }
        const model = { preventIdleSleep: true, ownerAvatar: null }
        let expectedSleep = 0
        const history = []
        const ops = [
          ...presets.map(p => [`preset:${p.id}`, { ownerAvatar: p.src }]),
          ...uploads.map(([label, src]) => [`upload:${label}`, { ownerAvatar: src }]),
          bad('empty-obj', {}), bad('bad-sleep+preset', { preventIdleSleep: 'yes', ownerAvatar: presets[0].src }),
          bad('bad-avatar+sleep', m => ({ preventIdleSleep: !m.preventIdleSleep, ownerAvatar: 'bad' }), 400, 'invalid-owner-avatar'),
          ...badAvatars.map((val, i) => bad(`bad-avatar-${i}`, { ownerAvatar: val }, 400, 'invalid-owner-avatar')),
          bad('over-max-bytes', { ownerAvatar: makePng(1) }, 413, 'owner-avatar-too-large'),
          bad('over-max-chars', { ownerAvatar: 'x'.repeat(DESKTOP.ownerAvatar.maxDataUrlChars + 1) }, 413, 'owner-avatar-too-large'),
          bad('over-req-bytes', JSON.stringify({ ownerAvatar: 'x'.repeat(DESKTOP.ownerAvatar.maxRequestBytes + 1) }), 413, 'body-too-large'),
          ['sleep:false', { preventIdleSleep: false }], ['sleep:false-again', { preventIdleSleep: false }],
          ['sleep:true', { preventIdleSleep: true }], ['restore:null', { ownerAvatar: null }],
          ['combined:preset+false', { preventIdleSleep: false, ownerAvatar: presets[Math.floor(rng() * presets.length)].src }],
          ['combined:null+true', { preventIdleSleep: true, ownerAvatar: null }],
        ]
        for (let i = ops.length - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [ops[i], ops[j]] = [ops[j], ops[i]] }
        try {
          await restart()
          let etag = (await prefs(base)).headers.get('etag')
          assert.ok(etag)
          await verify(base, otherBase, model, etag, sleepRef, expectedSleep, `seed=${seed.toString(16)}:init`)
          const restartAt = Math.floor(ops.length / 2)
          for (let step = 0; step <= ops.length; step += 1) {
            const op = ops[step]
            const ctx = () => `seed=0x${seed.toString(16)} step=${step} op=${op ? op[0] : 'final-restart'} history=${JSON.stringify(history)}`
            try {
              if (step === restartAt || step === ops.length) {
                history.push(step === ops.length ? 'final-restart' : 'restart')
                await restart()
                await verify(base, otherBase, model, etag, sleepRef, expectedSleep, ctx())
                if (step === ops.length) continue
              }
              history.push(op[0])
              const isErr = typeof op[1] === 'function'
              const res = await prefs(base, isErr ? op[1](model) : putInit(op[1]))
              assert.equal(res.status, isErr ? op[2] : 200, ctx())
              const json = await res.json()
              if (isErr) {
                assert.equal(json.ok, false, ctx())
                if (op[3]) assert.equal(json.error, op[3], ctx())
              } else {
                if (Object.hasOwn(op[1], 'preventIdleSleep') && model.preventIdleSleep !== op[1].preventIdleSleep) expectedSleep += 1
                Object.assign(model, op[1])
                etag = res.headers.get('etag')
                assert.deepEqual(json, { ok: true, preferences: model }, ctx())
              }
              await verify(base, otherBase, model, etag, sleepRef, expectedSleep, ctx())
            } catch (error) {
              error.message += `\n[REPRO] ${ctx()}`
              throw error
            }
          }
        } finally { await server?.close() }
      }
    } finally { await otherServer.close() }
  } finally {
    for (const k of envKeys) prevEnv[k] === undefined ? delete process.env[k] : (process.env[k] = prevEnv[k])
    rmSync(tempRoot, { recursive: true, force: true })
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
      assert.equal(html.includes('cf-companion-style'), false, view)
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

await test('Node 编译缓存预载满足启用、自定义、禁用、不可写、源更新、跨目录隔离与子进程无污染', () => {
  const root = mkdtempSync(join(tmpdir(), 'chonkyfish-compile-cache-'))
  const [home, cfHome, tmp, cacheA, roDir, appA, appB, specialDir] =
    ['home', 'cf', 'tmp', 'cache-a', 'ro', 'app-a', 'app-b', 'space #1 %大肥鱼'].map(name => {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      return dir
    })
  const preloadCopy = join(specialDir, 'compile-cache.mjs')
  const fileCache = join(root, 'file-cache')
  const hasPosixUid = typeof process.getuid === 'function'
  const isRoot = hasPosixUid && process.getuid() === 0
  writeFileSync(preloadCopy, readFileSync(new URL('../compile-cache.mjs', import.meta.url)))
  writeFileSync(fileCache, 'x')
  if (hasPosixUid) chmodSync(roDir, 0o555)
  const copyUrl = pathToFileURL(preloadCopy).href
  const baseEnv = {
    PATH: process.env.PATH || '',
    HOME: home,
    CHONKYFISH_DESKTOP_HOME: cfHome,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  }
  const entryCode = [
    "import { spawnSync } from 'node:child_process'",
    "import { getCompileCacheDir } from 'node:module'",
    "import { value } from './mod.ts'",
    `const child = spawnSync(process.execPath, ['-e', 'import("node:module").then(m=>console.log(JSON.stringify({dir:m.getCompileCacheDir()??null,cc:process.env.NODE_COMPILE_CACHE??null,opt:process.env.NODE_OPTIONS??null,hasPreload:process.execArgv.includes("--import")})))'], { encoding: 'utf8', env: process.env })`,
    'console.log(JSON.stringify({ value, dir: getCompileCacheDir() ?? null, cc: process.env.NODE_COMPILE_CACHE ?? null, opt: process.env.NODE_OPTIONS ?? null, child: JSON.parse(child.stdout.trim()) }))',
  ].join('\n')
  for (const dir of [appA, appB]) writeFileSync(join(dir, 'entry.ts'), entryCode)
  const writeMod = (dir, token, keepStat = null) => {
    const file = join(dir, 'mod.ts')
    writeFileSync(file, `export const value: string = '${token}'\n`)
    if (keepStat) utimesSync(file, keepStat.atime, keepStat.mtime)
    return statSync(file)
  }
  const hasFiles = dir => existsSync(dir) && readdirSync(dir, { recursive: true }).some(p => {
    try { return statSync(join(dir, p)).isFile() } catch { return false }
  })
  const run = (dir, env, ctx) => {
    const res = spawnSync(process.execPath, ['--import', copyUrl, join(dir, 'entry.ts')], { cwd: dir, env, encoding: 'utf8', timeout: 10000 })
    assert.equal(res.status, 0, `${ctx}: stderr=${res.stderr}`)
    assert.equal(res.stderr, '', `${ctx}: stderr must stay empty`)
    const lines = res.stdout.trim().split('\n')
    assert.equal(lines.length, 1, `${ctx}: stdout must stay single-line`)
    return JSON.parse(lines[0])
  }
  let seed = 0x1a2b3c4d
  const nextToken = () => Array.from({ length: 8 }, () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 1 | seed) + 0x6d2b79f5) >>> 0
    return 'abcdefghijklmnopqrstuvwxyz0123456789'[seed % 36]
  }).join('')
  const defaultCache = join(tmp, 'node-compile-cache')
  const roCache = join(roDir, 'nested')
  try {
    const state = { a: { token: nextToken(), stat: null }, b: { token: nextToken(), stat: null } }
    if (state.a.token === state.b.token) state.b.token = nextToken()
    state.a.stat = writeMod(appA, state.a.token)
    state.b.stat = writeMod(appB, state.b.token)
    const cases = [
      ['default', appA, 'a', {}, defaultCache, null],
      ['custom-a', appA, 'a', { NODE_COMPILE_CACHE: cacheA }, cacheA, cacheA],
      ['cross-dir-b', appB, 'b', { NODE_COMPILE_CACHE: cacheA }, cacheA, cacheA],
      ['empty-env', appA, 'a', { NODE_COMPILE_CACHE: '' }, defaultCache, ''],
      ['disable-1', appA, 'a', { NODE_DISABLE_COMPILE_CACHE: '1' }, null, null],
      ['disable-0', appA, 'a', { NODE_DISABLE_COMPILE_CACHE: '0' }, null, null],
      ['disable-empty', appA, 'a', { NODE_DISABLE_COMPILE_CACHE: '' }, null, null],
      ['file-cache', appA, 'a', { NODE_COMPILE_CACHE: fileCache }, null, fileCache],
      ...(hasPosixUid ? [['ro-cache', appA, 'a', { NODE_COMPILE_CACHE: roCache }, isRoot ? roCache : null, roCache]] : []),
    ]
    for (let i = 0; i < 16; i += 1) {
      const [label, dir, slot, extra, expectDir, expectCc] = cases[i < cases.length ? i : (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % cases.length]
      const ctx = `[REPRO] i=${i} case=${label}`
      if (i === 3 || (i >= cases.length && i % 2 === 0)) {
        state[slot].stat = writeMod(dir, state[slot].token = nextToken(), i === 3 ? state[slot].stat : null)
      }
      const out = run(dir, { ...baseEnv, ...extra }, ctx)
      assert.equal(out.value, state[slot].token, `${ctx}: fresh value`)
      assert.equal(out.cc, expectCc, `${ctx}: env unchanged`)
      assert.equal(out.opt, null, `${ctx}: NODE_OPTIONS unset`)
      assert.equal(out.child.hasPreload || out.child.opt !== null || out.child.cc !== expectCc, false, `${ctx}: child isolated`)
      assert.equal(expectDir ? Boolean(out.dir?.startsWith(expectDir) && hasFiles(expectDir)) : out.dir === null, true, `${ctx}: cache dir`)
      assert.equal(expectCc && expectDir ? Boolean(out.child.dir?.startsWith(expectDir)) : out.child.dir === null, true, `${ctx}: child cache`)
    }
    for (const dir of [home, cfHome, appA, appB]) assert.equal(existsSync(join(dir, 'node-compile-cache')), false)
  } finally {
    if (hasPosixUid) try { chmodSync(roDir, 0o755) } catch {}
    rmSync(root, { recursive: true, force: true })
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
