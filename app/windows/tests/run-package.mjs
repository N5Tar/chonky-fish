/** Exercise the actual payload outside the repo, with no global Node or SDK on PATH. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { installerPath, shellConfig } from '../build.mjs'

const root = fileURLToPath(new URL('../.build/', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'ChonkyFish-package-'))
const app = join(tmp, '大肥鱼 桌面版')
const setup = process.argv.includes('--installer') ? installerPath : null
const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
try {
  if (setup) {
    // Copying Setup to TEMP can change its Windows integrity label and hide a broken build.
    const digest = createHash('sha256').update(readFileSync(setup)).digest('hex')
    console.log('Installer verification', new Date().toISOString(), setup, 'SHA-256', digest)
    // NSIS requires /D as the last, unquoted argument, even for spaces.
    try {
      execFileSync(setup, ['/S', '/PORTABLE', '/D=' + app], {
        cwd: tmp, windowsVerbatimArguments: true, windowsHide: true, timeout: 90_000,
      })
    } catch (error) {
      if (!error.pid && ['EPERM', 'EACCES'].includes(error.code)) {
        throw new Error('Windows 拒绝启动安装程序，尚未解包。请按上方时间和 SHA-256 核对安全记录。', { cause: error })
      }
      throw error
    }
    assert.equal(createHash('sha256').update(readFileSync(setup)).digest('hex'), digest, 'Installer changed during verification')
    assert(!existsSync(join(app, 'Uninstall.exe')), 'portable extraction should not register an installation')
  } else await cp(join(root, 'win-x64'), app, { recursive: true })
  const res = join(app, 'resources')
  const icon = readFileSync(join(app, 'ChonkyFish.ico'))
  assert.deepEqual(icon, readFileSync(join(root, 'pet.ico')))
  const exe = readFileSync(join(app, 'ChonkyFish.exe'))
  const installer = setup && readFileSync(setup)
  const artifacts = [join(app, 'ChonkyFish.exe'), join(app, 'ChonkyFish.dll')]
  if (installer) artifacts.push(setup)
  const shell = join(process.env.SystemRoot, 'System32', DESKTOP.windows.workTools.shell)
  for (const artifact of artifacts) {
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
      $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:ARTIFACT)
      if ($info.FileVersion -ne $env:EXPECTED_VERSION -or $info.CompanyName -ne 'N5Tar' -or
          !$info.ProductName -or !$info.FileDescription -or !$info.LegalCopyright) {
        throw "Invalid version information for $env:ARTIFACT"
      }`], { windowsHide: true, env: { ...process.env, ARTIFACT: artifact, EXPECTED_VERSION: version + '.0' } })
  }
  const dimensions = []
  for (let i = 0; i < icon.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i
    const start = icon.readUInt32LE(entry + 12)
    const png = icon.subarray(start, start + icon.readUInt32LE(entry + 8))
    const size = icon[entry] || 256
    assert.equal(png.readUInt32BE(16), size)
    assert.equal(png.readUInt32BE(20), size)
    assert.ok(exe.includes(png), '程序缺少应用图标尺寸 ' + size)
    if (installer) assert.ok(installer.includes(png), '安装包缺少应用图标尺寸 ' + size)
    dimensions.push(size)
  }
  assert.deepEqual(dimensions, [16,20,24,32,40,48,64,96,128,256])
  console.log('Desktop icon and embedded application icons OK')
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'shell.json'), 'utf8')), shellConfig(), 'rebuild Windows after configuration changes')
  for (const path of ['node.exe', 'ChonkyFish.exe', 'resources/app/windows/voice.js', 'resources/app/windows/companion.js',
    'resources/app/desktop/ui/sections/page.ts', 'resources/app/desktop/ui/sections/sections.css', 'resources/app/desktop/ui/sections/runtime.ts',
    'resources/app/desktop/companion/pi-sdk.mjs', 'resources/app/windows/ui/index.html', 'resources/Welcome/welcome.js'])
    assert(existsSync(join(app, path)), path)
  const html = readFileSync(join(res, 'app/windows/ui/index.html'), 'utf8')
  for (const id of ['findThread', 'draftHeading', 'startScratch', 'showBrowser', 'modelPicker', 'memorySettings'])
    assert.ok(html.includes('id="' + id + '"'), '缺少工作台组件 ' + id)
  for (const path of ['app/macos', 'app/desktop/ui/work/client.ts', 'app/desktop/ui/conversation', 'app/desktop/ui/companion',
    'app/desktop/ui/appearance', 'app/desktop/ui/welcome', 'app/dsh', 'node_modules/esbuild', 'client.js', '.git']) assert(!existsSync(join(res, path)), path)
  assert(!readdirSync(res, { recursive: true }).some(file => /(^|[\\/])(\.env|tests|\.ai)([\\/]|$)|\.(sqlite|pem|key|pfx)$/i.test(file)))
  const env = { ...process.env, PATH: join(process.env.SystemRoot, 'System32'), TEMP: tmp, TMP: tmp, DSH_HOME: join(tmp, 'never-write') }
  for (const name of ['NODE_PATH', 'NODE_OPTIONS', 'DOTNET_ROOT', 'DOTNET_EXE', 'WEBVIEW2_USER_DATA_FOLDER']) delete env[name]
  // Exercise the installed SDK without relying on the development dependencies or a live account.
  execFileSync(join(app, 'node.exe'), ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { runPiDirectTurn } from './app/desktop/pi-direct.ts'
    const requests = []
    const result = await runPiDirectTurn({
      provider: { id: 'offline', model: 'companion-test', baseUrl: 'http://127.0.0.1:1/v1' },
      messages: [{ role: 'user', content: 'hello' }],
      signal: new AbortController().signal,
      async fetchImpl(url, init) {
        const { model, messages } = JSON.parse(init.body)
        requests.push([String(url), model, messages.filter(m => m.role === 'user').length])
        return Response.json({ id: 'local', model, choices: [
          { index: 0, message: { role: 'assistant', content: 'hello from Pi' }, finish_reason: 'stop' }
        ] })
      }
    })
    assert.equal(result.text, 'hello from Pi')
    assert.deepEqual(requests, [['http://127.0.0.1:1/v1/chat/completions', 'companion-test', 1]])
  `], { cwd: res, windowsHide: true, env, stdio: 'inherit', timeout: 15000 })
  console.log('Packaged Pi SDK used the selected model and delivered one user message OK')
  const guide = execFileSync(join(app,'node.exe'), [join(res, EPISODES.cli), 'guide'],
    { cwd: res, windowsHide: true, env, encoding: 'utf8' })
  assert.match(guide, /memory_search[\s\S]*memory_write[\s\S]*memory_update[\s\S]*memory_forget/)
  assert.match(guide, /上一条答复.*最终答复/)
  assert.deepEqual(readFileSync(join(res, EPISODES.workExtractionSkill)),
    readFileSync(new URL('../../../' + EPISODES.workExtractionSkill, import.meta.url)))
  for (const file of ['app/desktop/pi-memory-extension.ts', 'app/desktop/work/memories/companion-worker.ts',
    'app/desktop/work/memories/idle-extraction.ts', 'app/desktop/work/memories/algorithms/idle.ts',
    'app/desktop/work/memories/extraction.ts', 'app/desktop/work/memories/pending-inputs.ts', 'app/desktop/work/memories/turn-access.ts',
    'app/desktop/work/memories/history.ts', 'app/desktop/work/memories/algorithms/memory-page.ts',
    'app/shared/storage/memory/episode-worker.ts']) assert.ok(existsSync(join(res, file)), file)
  for (const file of ['phase1.js', 'phase2.js', 'read.js', 'sources.js', 'diagnostics.js', 'algorithms/select.js'])
    assert(!existsSync(join(res, 'app/desktop/work/memories', file)), file)
  console.log('Bundled FishMemory, Pi extension and memory workers OK')
  execFileSync(join(app, 'node.exe'), ['--input-type=module', '-e', `
    import { matchesIssueSelection } from './app/desktop/work/algorithms/issue-selection.ts'
    const markdown = '**选段** &amp; [链接](https://example.invalid)'
    if (!matchesIssueSelection(markdown, { text: '选段 & 链接' }) ||
        matchesIssueSelection(markdown, { text: 'example.invalid' })) throw new Error('议题选段校验失败')
  `], { stdio: 'inherit', cwd: res, windowsHide: true, env })
  execFileSync(process.execPath, [fileURLToPath(new URL('../host/tests/run-bundled-host.mjs', import.meta.url)), app],
    { stdio: 'inherit', cwd: tmp, timeout: 45_000, windowsHide: true, env })
  const visualDir = mkdtempSync(join(tmp, 'fish-visual-'))
  const visual = action => JSON.parse(execFileSync(join(app,'node.exe'), [join(res, DESKTOP.files.workVisual), action, '-'], {
    cwd:res, windowsHide:true, input:'<!doctype html><html><body>离线看板<script>console.warn("preview-active")</script></body></html>',
    env:{...env,CHONKYFISH_VISUAL_DIR:visualDir}, encoding:'utf8', timeout:30000,
  }))
  const preview = visual('preview')
  assert(preview.height > 0 && preview.consoleMessages.includes('preview-active'))
  assert.equal(readFileSync(preview.screenshotPath).subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  assert.equal(visual('render').published,true)
  console.log('FishVisual preview, console diagnostics, screenshot and render OK')
  const log = execFileSync(join(app, 'ChonkyFish.exe'), ['--smoke-test'], {
    env, encoding: 'utf8', windowsHide: true, cwd: tmp, timeout: 90_000,
  })
  console.log(log)
  assert.match(log, /Windows smoke test OK/)
  assert.match(log, /Memory generator uses the local CLI default when unconfigured OK/)
  assert.match(log, /Workbench saved memory list and return OK/)
  assert.match(log, /Workbench memory default, pause and resume OK/)
  assert.doesNotMatch(log, /System\.Collections\.Generic\.KeyNotFoundException/)
  for (const mode of ['work', 'companion']) {
    const switchLog = execFileSync(join(app, 'ChonkyFish.exe'), ['--smoke-cold-switch=' + mode], {
      env, encoding: 'utf8', windowsHide: true, cwd: tmp, timeout: 90_000,
    })
    console.log(switchLog)
    assert.match(switchLog, new RegExp(`Cold-switch smoke \\(${mode}\\) OK`))
    assert.match(switchLog, new RegExp(`Windows cold-switch smoke \\(${mode}\\) OK, shutdown acknowledged`))
  }
  if (process.argv.includes('--codex')) {
    execFileSync(process.execPath, [fileURLToPath(new URL('../work/tests/run-installed-codex.mjs', import.meta.url)), app],
      { stdio: 'inherit', cwd: tmp, timeout: 90_000, windowsHide: true })
  }
  assert(!existsSync(env.DSH_HOME))
  assert(!readdirSync(tmp).some(name => name.startsWith('ChonkyFish-smoke-')))
} finally {
  await rm(tmp, { recursive: true, force: true, maxRetries: 6 })
}
