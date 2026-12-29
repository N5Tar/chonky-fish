import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ASSETS, DESKTOP, LIMITS, ROUTES } from '../../../core/contracts/spec.js'
import { shellConfig } from '../build.mjs'
import { buildCompanionSettingsBundle } from '../../desktop/ui/settings/companion-build.mjs'
import { buildCompanionBundle } from '../../desktop/ui/companion/build.mjs'
import { buildVoiceBundle } from '../../desktop/voice-bundle.js'
import { buildWindowsWorkPage } from '../build-work.mjs'

const here = resolve(fileURLToPath(new URL('.', import.meta.url)))
const root = resolve(here, '../../..')

const readText = rel => readFileSync(join(root, rel), 'utf8')

// 1. Verify shellConfig() imports cleanly on macOS and exports required settings/migration/voice fields.
const cfg = shellConfig()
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

// 2. Stage a minimal packaged Windows resources tree mirroring copyRuntime's exact exclusions
//    (no app/desktop/ui/settings and no esbuild) and verify the host serves /desktop/ui/settings.js.
const pagesSrc = readText('app/desktop/modules/pages.js')
assert.doesNotMatch(pagesSrc, /^\s*import\s+.*companion-build\.mjs/m, 'pages.js must not statically import companion-build.mjs')

const stage = mkdtempSync(join(tmpdir(), 'cf-win-settings-stage-'))
try {
  const res = join(stage, 'resources')
  const copy = (path, dest = path) => cpSync(join(root, path), join(res, dest), {
    recursive: true,
    filter(src) {
      const item = relative(root, src).replaceAll('\\', '/')
      if ([
        'app/desktop/ui/work', 'app/desktop/ui/conversation', 'app/desktop/ui/companion',
        'app/desktop/ui/appearance', 'app/desktop/ui/welcome', 'app/desktop/ui/settings',
        'app/desktop/work/tools', 'app/desktop/ui/AppIcon.png',
      ].includes(item)) return false
      return !/(^|\/)(?:tests?|\.build|\.git|\.env.*|native|__snapshots__)(\/|$)/.test(item) &&
        !/\.(?:log|pem|key|sqlite|bak|pfx|zip|tgz)$/i.test(item)
    },
  })
  for (const path of [
    'core', 'app/shared', 'app/desktop', 'app/windows/host',
    'app/dsh/ui/original.html', 'app/dsh/ui/runtime.js', ASSETS.file, 'assets/avatar/random',
  ]) copy(path)
  for (const name of ['smol-toml', 'ws', '@pierre/words', 'entities']) {
    copy('node_modules/' + name)
  }
  writeFileSync(join(res, 'package.json'), JSON.stringify({ type: 'module', private: true }))
  const settingsJs = buildCompanionSettingsBundle()
  writeFileSync(join(res, 'app/windows/voice.js'), buildVoiceBundle())
  writeFileSync(join(res, 'app/windows/companion.js'), buildCompanionBundle())
  writeFileSync(join(res, 'app/windows/settings.js'), settingsJs)
  mkdirSync(join(stage, 'home'), { recursive: true })

  assert.equal(existsSync(join(res, 'app/desktop/ui/settings')), false, 'staged resources must exclude app/desktop/ui/settings')
  assert.equal(existsSync(join(res, 'node_modules/esbuild')), false, 'staged resources must exclude esbuild')

  const probe = `
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    import { windowsHostOptions } from './app/windows/host/main.mjs'
    import { companionModels } from './app/desktop/providers/companion.js'
    import { resolve } from 'node:path'
    import { installUiAssets } from './app/desktop/modules/pages.js'
    import { DESKTOP } from './core/contracts/spec.js'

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
    const shell = { settingsBundle: () => readFileSync(new URL('./app/windows/settings.js', import.meta.url), 'utf8') }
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
    const mounted = installUiAssets(runtime, { hostMode: { shell } })
    const entry = routes.get(DESKTOP.routes.uiSettingsJs)
    assert.ok(entry, 'uiSettingsJs route missing')
    const call = async (target, method) => {
      let status = 0, headers = {}, body = ''
      await target.handler({ method }, {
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
    console.log('STAGED_OK')
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: res,
    encoding: 'utf8',
    timeout: 15000,
  })
  assert.match(out, /STAGED_OK/)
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
  console.log('PASS staged Windows host serves prebuilt /desktop/ui/settings.js and builds work UI artifact without app/desktop/ui/settings or esbuild')
} finally {
  rmSync(stage, { recursive: true, force: true })
}

// 3. Verify Windows C# source & overlay safety invariants.
const companionCs = readText('app/windows/native/Companion.cs')
const programCs = readText('app/windows/native/Program.cs')
const workConnCs = readText('app/windows/native/WorkConnections.cs')
const workspaceCs = readText('app/windows/native/Workspace.cs')
const panelCs = readText('app/windows/native/Panel.cs')
const buildMjs = readText('app/windows/build.mjs')
const mainMjs = readText('app/windows/host/main.mjs')
const panelsJs = readText('app/desktop/ui/settings/companion-panels.js')
assert.match(programCs, /Activated\.Where\(id => id == "connections\.models"/)
assert.match(workspaceCs, /"startTurn".*grants\.Contains\("connections\.models"\)/)

assert.doesNotMatch(programCs, /host\.Catalog\.ReadOnly/, 'Program.cs must not access non-existent host.Catalog.ReadOnly')
assert.match(companionCs, /internal record Catalog\(.*bool\?\s+ReadOnly\s*=\s*null/, 'Catalog must declare nullable ReadOnly')
assert.match(companionCs, /public bool IsReadOnly => Catalog\?\.ReadOnly != false;/, 'Companion.IsReadOnly must fail closed')
assert.match(programCs, /readOnly\s*=\s*host\.IsReadOnly/, 'Program.cs must pass host.IsReadOnly')
assert.match(programCs, /migrationBlocked\s*=\s*host\.IsReadOnly/, 'Program.cs must gate migrationBlocked with host.IsReadOnly')

assert.match(buildMjs, /from '\.\.\/\.\.\/core\/contracts\/spec\.js'/, 'build.mjs must import ../../core/contracts/spec.js')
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

assert.doesNotMatch(panelsJs, /innerHTML|insertAdjacentHTML|fetch\(|localStorage/, 'companion-panels.js must stay pure DOM without direct fetch/localStorage')
assert.match(panelsJs, /data:audio\/wav;base64,/, 'companion-panels.js voice preview must use data:audio/wav;base64, for Work CSP')
assert.doesNotMatch(panelsJs, /URL\.createObjectURL/, 'companion-panels.js must not rely on blob: URLs unsupported by Work media-src')

console.log('PASS Windows settings packaging, shellConfig, C# ReadOnly/migration/voice/overlay invariants')
