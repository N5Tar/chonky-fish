import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ASSETS, DESKTOP, LIMITS, ROUTES } from '../../../core/contracts/spec.ts'
import { browserPage } from '../../desktop/work/algorithms/browser-page.ts'
import { shellConfig, stageHostResources } from '../build.mjs'
import { buildWindowsWorkPage } from '../build-work.mjs'
import { readConversationStyles } from '../../desktop/ui/conversation/build.mjs'

const here = resolve(fileURLToPath(new URL('.', import.meta.url)))
const root = resolve(here, '../../..')

const readText = rel => readFileSync(join(root, rel), 'utf8')

// 1. Verify shellConfig() imports cleanly on macOS and exports required settings/migration/voice fields.
const cfg = shellConfig()
assert.equal(Object.hasOwn(cfg.pages, 'sense'), false)
assert.equal(cfg.dataDir, 'ChonkyFish')
assert.equal(cfg.appearance.directory, 'appearance')
assert.equal(cfg.welcome.directory, 'welcome')
assert.ok(cfg.work, 'shellConfig().work must exist')
assert.equal(cfg.work.routeState, ROUTES.state)
assert.equal(cfg.work.routeMigrationExport, ROUTES.migrationExport)
assert.equal(cfg.work.routeMigrationInspect, ROUTES.migrationImportInspect)
assert.equal(cfg.work.routeVoicePreview, ROUTES.voicePreview)
assert.equal(cfg.work.migrationMaxBytes, LIMITS.migrationArchiveBytes)
assert.equal(cfg.work.voiceWavBytes, LIMITS.voiceWavBytes)
assert.equal(cfg.work.voicePreviewTextChars, LIMITS.voicePreviewTextChars)
assert.ok(cfg.work.companionSettingsRoutes?.configRead, 'companionSettingsRoutes.configRead missing')
assert.ok(cfg.work.companionSettingsRoutes?.voicePreview, 'companionSettingsRoutes.voicePreview missing')
assert.ok(cfg.work.companionMcpRoutes?.read, 'companionMcpRoutes.read missing')
assert.ok(cfg.work.companionCuaRoutes?.read, 'companionCuaRoutes.read missing')
assert.equal(cfg.work.companionMcpRoutes.read[1].includes('scope=work'), false, 'companionMcpRoutes must not carry work scope')
assert.equal(cfg.work.companionCuaRoutes.read[1].includes('scope=work'), false, 'companionCuaRoutes must not carry work scope')
assert.ok(cfg.work.commands.includes('setSettledRetentionDays'), 'setSettledRetentionDays command missing')
assert.equal(cfg.work.browserScript, browserPage.toString())
assert.equal(cfg.pages[DESKTOP.scheduledTasks.view], DESKTOP.routes.scheduledTasksPage)
assert.equal(cfg.scheduledTasks.pluginId, DESKTOP.scheduledTasks.pluginId)
assert.equal(cfg.scheduledTasks.command, DESKTOP.scheduledTasks.command)
assert.equal(cfg.scheduledTasks.reply, DESKTOP.scheduledTasks.reply)
assert.deepEqual(cfg.scheduledTasks.actions, DESKTOP.scheduledTasks.actions)
assert.deepEqual(cfg.scheduledTasks.workOps, DESKTOP.scheduledTasks.workOps)

// 2. Exercise the packaged Node host and its actual resource filter without a Windows SDK.
const pagesSrc = readText('app/desktop/modules/pages.ts')
assert.doesNotMatch(pagesSrc, /^\s*import\s+.*companion-build\.mjs/m, 'pages.js must not statically import companion-build.mjs')

const stage = mkdtempSync(join(tmpdir(), 'cf-win-settings-stage-'))
try {
  const res = join(stage, 'resources')
  stageHostResources(res)
  for (const path of ['app/desktop/modules/events.js', 'app/shared/storage/event-engine', 'app/shared/adapters/event-engine', 'core/modules/event-engine',
    'app/shared/platform/perception/build-native.mjs', 'app/desktop/companion/build-pi.mjs', 'app/desktop/companion/pi-sdk-entry.ts', 'app/desktop/work/algorithms/browser-page.ts']) {
    assert.equal(existsSync(join(res, path)), false, path)
  }
  const sourceAssets = JSON.parse(readText(ASSETS.file))
  const stagedAssets = JSON.parse(readFileSync(join(res, ASSETS.file), 'utf8'))
  assert.deepEqual(stagedAssets, { ...sourceAssets, poses: { idle: sourceAssets.poses.idle } })
  const settingsJs = readFileSync(join(res, 'app/windows/settings.js'), 'utf8')
  const scheduledTasksJs = readFileSync(join(res, 'app/windows/scheduled-tasks.js'), 'utf8')
  assert.ok(scheduledTasksJs.length > 1000)
  assert.equal(existsSync(join(res, 'app/desktop/ui/scheduled-tasks')), false, 'staged resources must exclude app/desktop/ui/scheduled-tasks')
  assert.equal(existsSync(join(res, 'app/dsh')), false)
  assert.equal(existsSync(join(res, 'app/desktop/ui/conversation')), false, 'staged resources must exclude app/desktop/ui/conversation')
  assert.equal(existsSync(join(res, 'app/desktop/ui/companion')), false)
  const expectedCss = `${readConversationStyles({ includeDiagram: true })}\n${readText('app/desktop/ui/companion/companion.css').replace(/\r\n?/g, '\n')}`
  const voiceJs = readFileSync(join(res, 'app/windows/voice.js'), 'utf8')
  assert.match(voiceJs, /createDesktopVoiceController/)
  assert.match(voiceJs, /createVoiceComposerControl/)
  assert.doesNotMatch(voiceJs, /app[/\\]dsh[/\\]|DSH_SPEECH_/)
  mkdirSync(join(stage, 'home'), { recursive: true })

  assert.equal(existsSync(join(res, 'app/desktop/ui/settings')), false, 'staged resources must exclude app/desktop/ui/settings')
  assert.equal(existsSync(join(res, 'node_modules/esbuild')), false, 'staged resources must exclude esbuild')

  const probe = `
    import assert from 'node:assert/strict'
    import { createHash } from 'node:crypto'
    import { readFileSync } from 'node:fs'
    import { windowsHostOptions } from './app/windows/host/main.mjs'
    import { companionModels } from './app/desktop/providers/companion.ts'
    import { resolve } from 'node:path'
    import { installUiAssets } from './app/desktop/modules/pages.ts'
    import { ASSETS, DESKTOP } from './core/contracts/spec.ts'
    import { windowsPlugins } from './app/windows/host/plugins.ts'
    import { homePlugin, installViewRouter } from './app/desktop/modules/desktop-services.ts'

    // Confirm windowsHostOptions module graph loads cleanly without esbuild or app/desktop/ui/settings.
    assert.equal(typeof windowsHostOptions, 'function')
    const models = () => companionModels({ directory: resolve('../home'), enabled: () => true, codex: () => null })
    const saved = await models().settings({ action: 'textGenerators', op: 'connect', kind: 'compatible',
      endpoint: 'https://fixture.invalid/v1', name: 'staged', models: ['manual'] })
    const [provider] = (await models().menu()).providers
    assert.equal(provider.id, saved.connected)
    await models().select({ provider: provider.id, model: 'manual', generation: provider.generation })
    assert.equal(models().lock('pi').provider.model, 'manual')
    assert.throws(() => windowsHostOptions({}), /Windows/)
    const shell = {
      settingsBundle: () => readFileSync(new URL('./app/windows/settings.js', import.meta.url), 'utf8'),
      scheduledTasksBundle: () => readFileSync(new URL('./app/windows/scheduled-tasks.js', import.meta.url), 'utf8'),
    }
    const routes = new Map()
    const runtime = {
      routes: {
        register(r) {
          assert.ok(!routes.has(r.path))
          routes.set(r.path, r)
          return () => routes.delete(r.path)
        },
      },
    }
    const mounted = installUiAssets(runtime, { hostContext: { shell } })
    const entry = routes.get(DESKTOP.routes.uiSettingsJs)
    assert.ok(entry, 'uiSettingsJs route missing')
    const call = async (target, method, url) => {
      let status = 0, headers = {}, body = ''
      await target.handler({ method, url }, {
        writeHead(s, h) { status = s; headers = h || {} },
        end(chunk) { if (chunk !== undefined) body += String(chunk) },
      })
      return { status, headers, body }
    }
    const getRes = await call(entry, 'GET')
    assert.equal(getRes.status, 200)
    assert.match(getRes.headers['content-type'], /javascript/)
    assert.equal(getRes.body, readFileSync('./app/windows/settings.js', 'utf8'))
    assert.ok(getRes.body.includes('voiceSynthesize'))
    const headRes = await call(entry, 'HEAD')
    assert.equal(headRes.status, 200)
    assert.equal(headRes.body, '')
    const postRes = await call(entry, 'POST')
    assert.equal(postRes.status, 405)
    mounted.close()

    // Fallback when neither settingsBundle nor app/desktop/ui/settings exists returns 500 JSON cleanly.
    const fallback = installUiAssets(runtime)
    const fallbackRes = await call(routes.get(DESKTOP.routes.uiSettingsJs), 'GET')
    assert.equal(fallbackRes.status, 500)
    assert.match(fallbackRes.body, /SETTINGS_BUNDLE_UNAVAILABLE/)
    fallback.close()
    const { installPage } = await import('./app/desktop/modules/pages.ts')
    const stPage = installPage(runtime, { hostContext: { shell, catalog: { active: ['desktop.plugins', 'companion.schedule'], plugins: [] } } }, DESKTOP.scheduledTasks.view)
    const stHtml = await call(routes.get(DESKTOP.routes.scheduledTasksPage), 'GET')
    assert.equal(stHtml.status, 200)
    assert.match(stHtml.body, /id="scheduled-tasks-root"/)
    const stBundle = await call(routes.get(DESKTOP.routes.uiScheduledTasksJs), 'GET')
    assert.equal(stBundle.status, 200)
    assert.match(stBundle.body, /desktopScheduledTasks|scheduledTasks/)
    assert.equal((await call(routes.get(DESKTOP.routes.scheduledTasksPage), 'POST')).status, 405)
    stPage.close()
    const catalog = { plugins: windowsPlugins, active: windowsPlugins.map(p => p.id) }
    const stEntry = windowsPlugins.find(p => p.id === DESKTOP.scheduledTasks.pluginId)
    assert.ok(stEntry, 'windowsPlugins missing scheduled tasks plugin')
    assert.equal(stEntry.defaultEnabled, true)
    assert.equal(stEntry.defaultWith, 'companion.schedule')
    assert.equal(stEntry.introducedAfter, DESKTOP.plugins.preScheduledTasksSchema)
    assert.deepEqual(stEntry.requires, ['companion.schedule'])
    for (const id of ['work.notice', 'connections.cua', 'work.cua', 'companion.codex']) {
      assert.equal(windowsPlugins.find(p => p.id === id)?.defaultEnabled, false, id + ' must stay default-off')
    }
    installViewRouter({
      registry: { routes: runtime.routes, track() {} },
      resources: { clientState: () => ({ paths: {} }) },
      hostContext: { catalog, shell }, isActive: id => catalog.active.includes(id),
      home: homePlugin({ notice: '', hostContext: { catalog, shell } }),
    })
    const home = await call(routes.get(DESKTOP.routes.page), 'GET', DESKTOP.routes.page)
    assert.equal(home.status, 200, 'home')
    assert.equal(home.body.includes('cf-companion-style'), false, 'home must not include companion style')
    const assets = JSON.parse(readFileSync(ASSETS.file, 'utf8'))
    assert.ok(home.body.includes(assets.poses.idle), 'home must include idle pose')
    assert.ok(home.body.includes(assets.avatar), 'home must include avatar')
    const script = await call(routes.get(DESKTOP.routes.runtime), 'GET')
    assert.equal(script.status, 200)
    assert.match(script.body, /function mountDesktopSection/)
    assert.ok(!windowsPlugins.some(plugin => plugin.id === 'companion.events'))
    const pages = ${JSON.stringify(cfg.pages)}
    const chat = await call(routes.get(DESKTOP.routes.page), 'GET', pages.chat)
    assert.equal(chat.status, 200, 'chat')
    const openTag = '<style id="cf-companion-style">', stylePos = chat.body.indexOf(openTag)
    const styleEnd = chat.body.indexOf('</style>', stylePos + openTag.length)
    const css = stylePos >= 0 && styleEnd > stylePos ? chat.body.slice(stylePos + openTag.length, styleEnd) : ''
    assert.ok(stylePos > chat.body.indexOf(DESKTOP.routes.uiTokens) && stylePos > chat.body.indexOf(DESKTOP.routes.uiComponentsCss) && chat.body.indexOf(DESKTOP.routes.uiTokens) >= 0 && chat.body.indexOf(DESKTOP.routes.uiComponentsCss) >= 0 && styleEnd < chat.body.indexOf('</head>') && chat.body.indexOf('</head>') < chat.body.indexOf('<body'), 'chat style order')
    assert.equal(chat.body.indexOf('cf-companion-style'), chat.body.lastIndexOf('cf-companion-style'), 'unique chat style')
    assert.equal(Buffer.byteLength(css), ${Buffer.byteLength(expectedCss)}, 'chat style bytes')
    assert.equal(createHash('sha256').update(css).digest('hex'), ${JSON.stringify(createHash('sha256').update(expectedCss).digest('hex'))}, 'chat style sha256')
    assert.doesNotMatch(readFileSync('./app/windows/companion.js', 'utf8'), /cf-companion-style|__COMPANION_CSS__|document\\.createElement\\(["']style["']\\)/)
    for (const view of ['wallet', 'settings', 'diary', 'social']) {
      const page = await call(routes.get(DESKTOP.routes.page), 'GET', pages[view])
      assert.equal(page.status, 200, view)
      assert.equal(page.body.includes('cf-companion-style'), false, view)
      assert.ok(page.body.includes('id="' + view + '-panel"'), view)
      assert.ok(page.body.includes('src="' + DESKTOP.routes.runtime + '"'), view)
    }
    console.log('STAGED_OK')
  `
  const cacheTmp = join(stage, 'tmp')
  mkdirSync(cacheTmp, { recursive: true })
  const out = execFileSync(process.execPath, ['--import', pathToFileURL(join(res, 'app/desktop/compile-cache.mjs')).href, '--input-type=module', '-e', probe], {
    cwd: res,
    env: {
      PATH: process.env.PATH || '',
      HOME: join(stage, 'home'),
      CHONKYFISH_DESKTOP_HOME: join(stage, 'home'),
      TMPDIR: cacheTmp,
      TMP: cacheTmp,
      TEMP: cacheTmp,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
    encoding: 'utf8',
    timeout: 15000,
  })
  assert.match(out, /STAGED_OK/)
  assert.equal(existsSync(join(res, 'node-compile-cache')), false, 'compile cache must not write into staged resources')
  assert.equal(readdirSync(join(cacheTmp, 'node-compile-cache'), { recursive: true }).some(name => statSync(join(cacheTmp, 'node-compile-cache', name)).isFile()), true)
  assert.ok(settingsJs.length > 1000)

  // Verify the actual Windows work UI build artifact builds cleanly and includes Round 3/4 features.
  const workHtmlPath = join(res, 'app/windows/ui/index.html')
  buildWindowsWorkPage(workHtmlPath)
  const workHtml = readFileSync(workHtmlPath, 'utf8')
  assert.ok(workHtml.includes('workCompanionSettings'), 'Windows work UI missing workCompanionSettings')
  assert.ok(settingsJs.includes(ROUTES.desktopModelSettings) && workHtml.includes('catalogEdit'), 'shared models UI missing')
  assert.ok(workHtml.includes('voiceSynthesize'), 'Windows work UI missing voiceSynthesize')
  assert.ok(workHtml.includes('data-panel="companionVoice"') || workHtml.includes('companionVoice'), 'Windows work UI missing companionVoice panel')
  assert.ok(workHtml.includes('data-settings-overlay'), 'Windows work UI missing settings overlay CSS')
  assert.ok(workHtml.includes('openScheduledWorkRun'), 'Windows work UI missing openScheduledWorkRun')
  console.log('PASS staged Windows host serves desktop sections and settings with prebuilt voice and work assets')
} finally {
  rmSync(stage, { recursive: true, force: true })
}

// 3. Verify Windows C# source & overlay safety invariants.
const companionCs = readText('app/windows/native/Companion.cs')
const nativeProcessCs = readText('app/windows/native/NativeProcess.cs')
const programCs = readText('app/windows/native/Program.cs')
const workConnCs = readText('app/windows/native/WorkConnections.cs')
const workspaceCs = readText('app/windows/native/Workspace.cs')
const panelCs = readText('app/windows/native/Panel.cs')
const buildMjs = readText('app/windows/build.mjs')
const mainMjs = readText('app/windows/host/main.mjs')
const panelsJs = readText('app/desktop/ui/settings/companion-panels.ts')
assert.match(programCs, /Activated\.Where\(id => id == "connections\.models"/)
assert.match(workspaceCs, /"startTurn".*grants\.Contains\("connections\.models"\)/)

assert.match(nativeProcessCs, /compile-cache\.mjs[\s\S]*--import[\s\S]*AbsoluteUri/)
assert.doesNotMatch(nativeProcessCs, /NODE_COMPILE_CACHE|NODE_OPTIONS/)
assert.match(companionCs, /if \(!Active\.Contains\(plugin\.Id\) \|\| !plugin\.Enabled\) continue;/)
for (const feature of ['voice', 'migration']) {
  assert.ok(programCs.includes(feature + ' = host.Activated.Contains('))
  assert.ok(workConnCs.includes('metaJson?["active"]?["' + feature + '"]?.GetValue<bool>() != true || connections == null'))
}

assert.match(buildMjs, /from '\.\.\/\.\.\/core\/contracts\/spec\.ts'/, 'build.mjs must import ../../core/contracts/spec.ts')
assert.match(buildMjs, /app\/windows\/settings\.js/, 'build.mjs must emit app/windows/settings.js')
assert.match(mainMjs, /settingsBundle\(\)/, 'windows/host/main.mjs must expose settingsBundle()')

for (const action of ['migrationDownload', 'migrationInspectPick', 'voiceSynthesize']) {
  assert.match(workConnCs, new RegExp(`action == "${action}"`), `WorkConnections.cs missing ${action}`)
}
assert.match(workConnCs, /HttpCompletionOption\.ResponseHeadersRead/, 'WorkConnections.cs must stream large/SSE responses with ResponseHeadersRead')
assert.match(workConnCs, /pickingMigration/, 'WorkConnections.cs must guard concurrent migration pickers')

assert.match(workspaceCs, /public bool IsActive => !overlayMode &&/, 'Workspace.IsActive must exclude overlayMode')
assert.match(workspaceCs, /if \(type == "openCompanion"\) \{ if \(!overlayMode\)/, 'Workspace.Receive must block openCompanion in overlayMode')
assert.match(workspaceCs, /if \(overlayMode && !IsOverlaySettingsCommand\(type\)\)/, 'Workspace.Receive must allowlist commands in overlayMode')
assert.match(workspaceCs, /private bool CanPrompt => !overlayMode && CanPromptSettings;/, 'Workspace.CanPrompt must reject non-settings prompts in overlayMode')

assert.equal((panelCs.match(/page\.PageReady \+=/g) || []).length, 1, 'Panel.cs must attach page.PageReady exactly once')
assert.match(panelCs, /if \(!workspaceLoaded\)\s*\{\s*page\.Visibility = Visibility\.Hidden;/, 'Panel.cs must keep cold overlay hidden until loaded')
assert.match(panelCs, /await page\.SetOverlayMode\(true, section\);[\s\S]{0,200}page\.Visibility = Visibility\.Visible;/, 'Panel.cs must apply overlay mode before revealing page')
assert.match(panelCs, /!workspace\.IsOverlayMode/, 'Panel.CloseSettingsOverlay must not close a normal Workbench modal')
assert.match(companionCs, /IsScheduledTasksAuthorized\(\)/, 'Companion.cs must gate scheduled tasks authorization')
assert.match(companionCs, /Config\.ScheduledTasks\.Reply/, 'Companion.cs must route scheduled tasks reply')
assert.match(panelCs, /Is\(host\.Config\.ScheduledTasks\.View, e\.Source\)/, 'Panel.cs must restrict scheduledTasks.request to trusted page')
assert.match(panelCs, /CancelPendingScheduledTasks\(/, 'Panel.cs must cancel pending requests on navigation/close')
assert.match(panelCs, /ShowScheduledTasks\(\)/, 'Panel.cs must expose ShowScheduledTasks')
assert.match(panelCs, /scheduledTasks\.openWorkRun/, 'Panel.cs must handle scheduledTasks.openWorkRun')
assert.match(panelCs, /HandleOpenWorkRunMessage[\s\S]{0,1200}value\.EnumerateObject\(\)\.Count\(\) != 6/, 'Panel.cs must validate 6 exact fields for openWorkRun')
assert.match(panelCs, /HandleOpenWorkRunMessage[\s\S]{0,1200}IsScheduledTasksAuthorized\(\)/, 'Panel.cs must gate openWorkRun authorization')
assert.match(workspaceCs, /if \(type == "openScheduledTasks"\)/, 'Workspace.cs must forward openScheduledTasks')
assert.match(workspaceCs, /OpenScheduledWorkRunAsync\(/, 'Workspace.cs must expose OpenScheduledWorkRunAsync')
assert.match(workspaceCs, /scheduledWorkRunOpened/, 'Workspace.cs must receive scheduledWorkRunOpened')
assert.match(programCs, /ShowScheduledTasks\(\)/, 'Program.cs must wire Workspace -> Panel.ShowScheduledTasks')
assert.match(programCs, /OpenScheduledWorkRunAsync[\s\S]{0,160}if \(result\.Ok && !exiting\) panel!\.ShowWorkspace/, 'Program.cs must only show workspace when jump succeeds')
const winBridgeJs = readText('app/windows/ui/bridge.ts')
assert.match(winBridgeJs, /data\.type === 'openScheduledWorkRun'[\s\S]{0,600}scheduledWorkRunOpened/, 'Windows bridge.js must forward openScheduledWorkRun and reply scheduledWorkRunOpened')

assert.doesNotMatch(panelsJs, /innerHTML|insertAdjacentHTML|fetch\(|localStorage/, 'companion-panels.js must stay pure DOM without direct fetch/localStorage')
assert.match(panelsJs, /data:audio\/wav;base64,/, 'companion-panels.js voice preview must use data:audio/wav;base64, for Work CSP')
assert.doesNotMatch(panelsJs, /URL\.createObjectURL/, 'companion-panels.js must not rely on blob: URLs unsupported by Work media-src')

console.log('PASS Windows settings packaging, shellConfig, C# plugin grants/migration/voice/overlay invariants')
