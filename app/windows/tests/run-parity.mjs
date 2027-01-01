import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { episodeTools, workEpisodeTools } from '../../../core/modules/memory/episode-tools.ts'
import { workPlugins, windowsWorkPlugins } from '../../desktop/work/manifest.ts'
import { windowsPlugins } from '../host/plugins.ts'
import { buildWorkPage } from '../../desktop/ui/work/build.mjs'
import { buildWelcome } from '../../desktop/ui/welcome/build.mjs'
import { buildWindowsWorkPage } from '../build-work.mjs'
import { buildWorkAgent } from '../../desktop/work/tools/build-work-agent.mjs'
import { buildWorkMemory, buildWorkPanel } from '../../desktop/work/tools/build-work-tools.mjs'
import { shellInstructions } from '../../desktop/work/tool-socket.ts'

// Every desktop plugin needs an explicit Windows status, including omissions.
const inventory = readFileSync(new URL('../../../docs/workbench-feature-parity.md', import.meta.url), 'utf8')
const rows = [...inventory.matchAll(/^\| `(work\.[\w.]+)` \| [^|]+ \| (共用|部分|未接入) \|/gm)]
const ids = plugins => plugins.map(p => p.id).sort()
assert.deepEqual(ids(windowsWorkPlugins), ids(workPlugins), 'Windows 和 macOS 工作台插件必须一致')
for (const item of workPlugins) {
  const win = windowsWorkPlugins.find(entry => entry.id === item.id)
  assert.deepEqual({ ...win, title:item.title }, item, item.id)
}
assert.deepEqual(rows.map(row => row[1]).sort(), ids(workPlugins))
assert.deepEqual(rows.filter(row => row[2] !== '未接入').map(row => row[1]).sort(), ids(windowsWorkPlugins))
assert.deepEqual(ids(windowsPlugins.filter(p => p.id.startsWith('work.'))), ids(windowsWorkPlugins))
for (const entry of windowsWorkPlugins) {
  const plugin = windowsPlugins.find(p => p.id === entry.id)
  for (const field of ['native', 'requires', 'permissions', 'defaultEnabled', 'defaultWith', 'follows']) {
    assert.deepEqual(plugin[field], entry[field], entry.id + ' ' + field)
  }
}
console.log('PASS 工作台清单与插件登记一致，macOS ' + rows.length + ' 项，Windows ' + windowsWorkPlugins.length + ' 项')

const root = mkdtempSync(join(tmpdir(), 'chonky-work-parity-'))
const hash = text => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'"

async function page(name, build, count) {
  const dir = join(root, name)
  mkdirSync(dir)
  const output = join(dir, 'work.html')
  await build(output)
  const html = readFileSync(output, 'utf8')
  const notices = readFileSync(join(dir, DESKTOP.files.workNotices), 'utf8')
  const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1]
  // 主脚本内也有字面量 <script>，按完整的内联块提取。
  const blocks = /<(script|style)>([\s\S]*?)<\/\1>/g
  const inline = { script: [], style: [] }
  for (const [, tag, text] of html.matchAll(blocks)) inline[tag].push(text)
  const rules = policy.split('; ')
  for (const [tag, contents] of Object.entries(inline)) {
    assert.equal(contents.length, count, name + ' 工作台 ' + tag + ' 数量')
    const key = tag + '-src'
    const expected = [key, ...contents.map(hash)]
    if (tag === 'script') expected.push("'wasm-unsafe-eval'")
    const matching = rules.filter(rule => rule.startsWith(key + ' '))
    assert.equal(matching.length, 1)
    assert.deepEqual(matching[0].split(' ').sort(), expected.sort(), name + ' 工作台 ' + key)
  }
  return {
    ...inline, notices,
    document: html.replace(policy, '').replace(blocks, (_, tag) => '<' + tag + '></' + tag + '>'),
    policy: rules.filter(rule => !/^(?:script|style)-src /.test(rule)),
  }
}

try {
  const agentDir = join(root, 'agent')
  const agentPath = buildWorkAgent(agentDir)
  const skill = readFileSync(new URL('../../desktop/work/skills/orchestration/SKILL.md', import.meta.url), 'utf8')
  assert.equal(agentPath, join(agentDir, DESKTOP.files.workAgent))
  if (process.platform !== 'win32') assert.ok(statSync(agentPath).mode & 0o111, 'FishAgent must be executable in the app bundle')
  const guide = execFileSync(process.execPath, [agentPath, 'guide'], { encoding: 'utf8' })
  assert.equal(guide, shellInstructions(skill), 'FishAgent guide must be bundled from the shared orchestration skill with platform syntax')
  const macBuild = readFileSync(new URL('../../macos/build.mjs', import.meta.url), 'utf8')
  const winBuild = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8')
  assert.match(macBuild, /buildWorkAgent\(macos\)/)
  assert.match(macBuild, /cpSync\(join\(root, 'app\/desktop\/work\/skills'\)/)
  assert.match(winBuild, /buildWorkAgent\]/)
  assert.match(skill, /PowerShell/)
  console.log('PASS FishAgent 离线 guide、可执行权限与双端技能打包来源')

  const taskDir = join(root, 'task')
  mkdirSync(taskDir)
  const builtMemoryPath = buildWorkMemory(taskDir)
  assert.equal(builtMemoryPath, join(taskDir, EPISODES.cli))
  const macNative = readFileSync(new URL('../../macos/Sources/Pet/WorkWindow.m', import.meta.url), 'utf8')
  const winNative = readFileSync(new URL('../native/Workspace.cs', import.meta.url), 'utf8')
  const macHost = readFileSync(new URL('../../macos/Sources/Pet/WorkHostProcess.m', import.meta.url), 'utf8')
  assert.match(macBuild, /buildWorkMemory\(macos\)/)
  assert.match(winBuild, /buildWorkMemory,/)
  assert.doesNotMatch(macBuild + winBuild + macNative + winNative + macHost, /work\.tasks|WORK_TASKS|WORK_TASK_TOOL|buildWorkTask|GITHUB_TOKEN|FishTask|FishEnv/)
  assert.ok(!workPlugins.some(item => item.id === 'work.tasks'))
  assert.ok(!windowsWorkPlugins.some(item => item.id === 'work.tasks'))
  assert.ok(!windowsPlugins.some(item => item.id === 'work.tasks'))
  console.log('PASS work.tasks 已从双端插件登记、构建、原生桥与环境变量边界退役')

  const panelPath = buildWorkPanel(taskDir)
  assert.equal(panelPath, join(taskDir, DESKTOP.files.workPanel))
  if (process.platform !== 'win32') assert.ok(statSync(panelPath).mode & 0o111)
  const panelGuide = execFileSync(process.execPath, [panelPath, 'guide'], { encoding: 'utf8' })
  assert.match(panelGuide, /scripts\.create[\s\S]*jobs\.logs/)
  assert.ok(panelGuide.includes(shellInstructions('"$CHONKYFISH_PANEL" scripts.list')))
  assert.match(macBuild, /buildWorkPanel\(macos\)/)
  assert.match(winBuild, /buildWorkPanel,/)
  assert.match(macHost, /CHONKYFISH_PLUGIN_WORK_DETAILS[\s\S]*CHONKYFISH_WORK_PANEL_TOOL/)
  const winHost = readFileSync(new URL('../work/host.ts', import.meta.url), 'utf8')
  assert.match(winHost, /includes\('work\.details'\)[\s\S]*CHONKYFISH_WORK_PANEL = panel/)
  console.log('PASS FishPanel 工具构建、命令帮助与双端插件授权')

  const memoryPath = join(taskDir, EPISODES.cli)
  if (process.platform !== 'win32') assert.ok(statSync(memoryPath).mode & 0o111)
  const help = name => execFileSync(process.execPath, [memoryPath, 'guide', ...(name ? [name] : [])], { encoding: 'utf8' })
  const memoryGuide = help()
  // The optional speaker selector only applies to workbench quotations.
  const contract = tools => JSON.parse(JSON.stringify(tools, (key, value) => key === 'description' ? undefined : value))
  const common = contract(workEpisodeTools)
  for (const { function: fn } of common) {
    if (!['memory_write', 'memory_update', 'memory_skip', 'resident_upsert', 'resident_remove'].includes(fn.name)) continue
    assert.deepEqual(fn.parameters.properties.sourceRole.enum, ['user', 'assistant'])
    assert(!fn.parameters.required.includes('sourceRole'))
    delete fn.parameters.properties.sourceRole
  }
  assert.deepEqual(common, contract(episodeTools))
  for (const { function: tool } of workEpisodeTools) {
    assert.ok(memoryGuide.includes(tool.name + ' ' + tool.description))
    for (const field of Object.values(tool.parameters.properties)) {
      if (field.description) assert.ok(memoryGuide.includes(field.description))
    }
  }
  assert.match(help('memory_write'), /上一条答复.*最终答复/)
  assert.doesNotMatch(memoryGuide, /只写用户提供的信息/)
  assert.ok(!help(EPISODES.searchTool).includes('memory_forget'))
  assert.match(macHost, /CHONKYFISH_PLUGIN_WORK_MEMORIES[\s\S]*CHONKYFISH_WORK_MEMORY_TOOL/)
  assert.match(macNative, /CHONKYFISH_PLUGIN_WORK_MEMORIES/)
  assert.match(winHost, /includes\('work\.memories'\)[\s\S]*CHONKYFISH_WORK_MEMORY = tool/)
  assert.match(winNative, /"memories" => [^\n]+grants\.Contains\("work\.memories"\)/)
  assert.doesNotMatch(macNative + winNative + readFileSync(new URL('../../desktop/work/commands.ts', import.meta.url), 'utf8'),
    /setThreadMemoryMode|ValidThreadMemoryMode/)
  assert.equal(workPlugins.find(item => item.id === 'work.memories').defaultEnabled, true)
  assert.equal(workPlugins.find(item => item.id === 'work.handoff').defaultEnabled, true)
  assert.equal(workPlugins.find(item => item.id === 'work.handoff').defaultWith, 'work.workspace')
  const reportEntry = workPlugins.find(item => item.id === 'work.handoff.report')
  assert.equal(reportEntry.defaultEnabled, true)
  assert.equal(reportEntry.defaultWith, 'work.handoff')
  assert.deepEqual(reportEntry.requires, ['work.handoff'])
  assert.match(macHost, /sendCompanionReportRead/)
  assert.match(macHost, /companionReportEvent/)
  assert.match(macHost, /IsHandoffWriteOp[\s\S]*@"session_settle"/)
  assert.doesNotMatch(macHost, /IsHandoffWriteOp[\s\S]*@"session_settle_preview"/)
  assert.match(macNative, /ForwardWorkReportRead/)
  assert.match(macNative, /forwardWorkReportEvent/)
  assert.match(winNative, /SendCompanionReportRead/)
  assert.match(winNative, /companionReportEvent/)
  assert.match(winNative, /entry\.Op is "session_create" or "session_send" or "session_settle"/)
  assert.doesNotMatch(winNative, /entry\.Op is [^\n]*"session_settle_preview"/)
  assert.ok(DESKTOP.work.companion.tools.includes('work_session_settle_preview'))
  assert.ok(DESKTOP.work.companion.tools.includes('work_session_settle'))
  assert.ok(DESKTOP.work.companion.operations.includes('session_settle_preview'))
  assert.ok(DESKTOP.work.companion.operations.includes('session_settle'))
  const winProgram = readFileSync(new URL('../native/Program.cs', import.meta.url), 'utf8')
  const winCompanion = readFileSync(new URL('../native/Companion.cs', import.meta.url), 'utf8')
  const winSession = readFileSync(new URL('../work/session.ts', import.meta.url), 'utf8')
  const macPetHost = readFileSync(new URL('../../macos/Sources/Pet/PetHostProcess.m', import.meta.url), 'utf8')
  const macPetApp = readFileSync(new URL('../../macos/Sources/Pet/PetApp.m', import.meta.url), 'utf8')
  assert.match(winProgram, /ForwardWorkReportEvent/)
  assert.match(winProgram, /ForwardWorkReportRead/)
  assert.match(winCompanion, /WORK_REPORT_READ/)
  assert.match(winSession, /handleReportRead/)
  assert.match(macPetHost, /WORK_REPORT_READ=/)
  assert.match(macPetHost, /forwardWorkReportEvent:/)
  assert.match(macPetApp, /setWorkReportReadHandler:/)
  console.log('PASS work.handoff.report 默认启用、依赖与双端私有桥接对等')
  assert.ok(readFileSync(new URL('../../desktop/companion/' + DESKTOP.files.companionGuide, import.meta.url), 'utf8').trim())
  assert.ok(winBuild.includes("'app/desktop'"))
  assert.doesNotMatch('app/desktop/companion/' + DESKTOP.files.companionGuide, /(^|\/)(?:tests?|\.build|\.git|\.env.*|native|__snapshots__)(\/|$)/)
  console.log('PASS FishMemory 共享工具契约、默认启用与双端授权')

  const welcomeDir = join(root, 'welcome')
  const winWelcomeBridge = stripTypeScriptTypes(readFileSync(new URL('../ui/welcome.ts', import.meta.url), 'utf8'), { mode: 'strip' })
  buildWelcome(welcomeDir, winWelcomeBridge)
  const welcomeBundle = readFileSync(join(welcomeDir, DESKTOP.welcome.resources, DESKTOP.welcome.script), 'utf8')
  new Script(welcomeBundle)
  assert.match(macBuild, /buildWelcome\(resources\)/)
  assert.match(macBuild, /'PanelWelcome\.m'/)
  assert.match(winBuild, /buildWelcome\(res,/)
  assert.match(macNative, /\[PanelWelcome configure:config/)
  assert.match(winNative, /welcome\.Attach\(view,/)
  const macConfig = readFileSync(new URL('../../macos/native-plugin-config.mjs', import.meta.url), 'utf8')
  const { commands: workCommands } = await import('../../desktop/work/commands.ts')
  assert.ok(DESKTOP.work.composer.spells && workCommands.has('spells'))
  assert.match(macConfig, /WORK_SPELL_MAX_CHARS:\s*DESKTOP\.work\.composer\.spells\.maxChars/)
  assert.match(macConfig, /WORK_SPELL_MAX_FOCUS_CHARS:\s*DESKTOP\.work\.composer\.spells\.maxFocusChars/)
  assert.match(macNative, /ValidSpellsInput\(body\[@"input"\]\)/)
  assert.match(macNative, /BOOL readSpells = \[type isEqual:@"spells"\] && \[input\[@"action"\] isEqual:@"list"\];/)
  assert.match(macNative, /BOOL spellSettings = \[type isEqual:@"spells"\] && !\[input\[@"action"\] isEqual:@"forge"\];/)
  assert.match(winNative, /"memories" or "agentRoles" or "spells"/)
  assert.match(winNative, /ValidSpellsRequest\(msg\)/)
  assert.match(winNative, /overlayMode && msg\.GetProperty\("input"\)\.GetProperty\("action"\)\.GetString\(\) == "forge"/)
  assert.match(winNative, /"spells" => shutdown == null && \(msg\.GetProperty\("input"\)\.GetProperty\("action"\)\.GetString\(\) == "list" \|\| CanPromptSettings\)/)
  assert.match(winBuild, /composer:\s*work\.composer/)
  assert.match(winSession, /!enabled\(workWindow\) \|\| !commands\.has\(request\.type\)/)
  console.log('PASS 魔法书 spells RPC 双端校验、限额与 overlay 边界对等')
  const macWelcome = readFileSync(new URL('../../macos/Sources/Pet/PanelWelcome.m', import.meta.url), 'utf8')
  const winWelcome = readFileSync(new URL('../native/Welcome.cs', import.meta.url), 'utf8')
  const winPanel = readFileSync(new URL('../native/Panel.cs', import.meta.url), 'utf8')
  const welcomePreviewSrc = readFileSync(new URL('../../desktop/ui/welcome/art/' + DESKTOP.welcome.preview, import.meta.url))
  const welcomePreviewOut = readFileSync(join(welcomeDir, DESKTOP.welcome.resources, DESKTOP.welcome.preview))
  assert.ok(welcomePreviewOut.equals(welcomePreviewSrc), 'buildWelcome must copy preview artwork verbatim')
  assert.match(macConfig, /WELCOME_PREVIEW:\s*DESKTOP\.welcome\.preview/)
  assert.match(winCompanion, /record WelcomeConfig\([^)]*string Preview,/)
  assert.match(macWelcome, /!\[entry\.surface isEqualToString:@"work"\]\s*&&\s*workActive/)
  assert.match(winWelcome, /pageSurface\s*!=\s*"work"\s*&&\s*workAvailable\(\)/)
  assert.match(winPanel, /!Allowed\(source/)
  assert.match(winPanel, /Welcome\.CreatePreStage\(host\.Config\.Welcome,\s*host\.IsEnglish\)/)
  // Native pre-stage must render cover-cropped preview art with safe fallback and no blue gradient.
  for (const [label, source] of [['macOS', macWelcome], ['Windows', winWelcome]]) {
    assert.doesNotMatch(source, /NSGradient|LinearGradientBrush|0x37\s*\/\s*255|0xcf\s*\/\s*255|0x4c\s*\/\s*255|0x37,\s*0x9f|0xcf,\s*0xf7|0x4c,\s*0xc1|379fff|cff7ff|4cc1fe/i, label + ' pre-stage blue gradient regression')
  }
  assert.match(macWelcome, /CHONKYFISH_WELCOME_PREVIEW/)
  assert.match(macWelcome, /0\.665[\s\S]*0\.68/)
  assert.match(macWelcome, /正在启动大肥鱼…/)
  assert.match(macWelcome, /Starting ChonkyFish…/)
  assert.match(winWelcome, /spec\.Preview/)
  assert.match(winWelcome, /0\.665[\s\S]*0\.32/)
  assert.match(winWelcome, /正在启动大肥鱼…/)
  assert.match(winWelcome, /Starting ChonkyFish…/)
  assert.match(winWelcome, /IsHitTestVisible\s*=\s*false/)
  // Seeded generative property check for shared cover-crop math (matches surfStage 16:9 focal point).
  const { surfStage, surfFrame } = await import('../../desktop/ui/welcome/algorithms/surf.ts')
  let seed = 0x20261231
  const nextRand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000)
  const coverRect = (viewW, viewH, imgW, imgH) => {
    if (!(viewW > 0 && viewH > 0 && imgW > 0 && imgH > 0 && [viewW, viewH, imgW, imgH].every(Number.isFinite))) {
      return { x: 0, y: 0, w: 0, h: 0 }
    }
    const scale = Math.max(viewW / imgW, viewH / imgH)
    const w = imgW * scale, h = imgH * scale
    return { x: (viewW - w) * 0.665, y: (viewH - h) * 0.32, w, h }
  }
  for (let i = 0; i < 120; i++) {
    const viewW = 1 + nextRand() * 4000, viewH = 1 + nextRand() * 2500
    const imgW = i < 40 ? 1600 : 1 + nextRand() * 4000, imgH = i < 40 ? 900 : 1 + nextRand() * 2500
    const r = coverRect(viewW, viewH, imgW, imgH)
    assert.ok(r.w + 1e-6 >= viewW && r.h + 1e-6 >= viewH, 'cover must fill viewport')
    assert.ok(r.x <= 1e-6 && r.x + r.w + 1e-6 >= viewW && r.y <= 1e-6 && r.y + r.h + 1e-6 >= viewH, 'cover must leave no gap')
    assert.ok(Math.abs((r.w / r.h) - (imgW / imgH)) / (imgW / imgH) < 1e-9, 'cover must preserve aspect ratio')
    const yAppKit = (viewH - r.h) * 0.68
    assert.ok(Math.abs((viewH - (yAppKit + r.h)) - r.y) < 1e-6, 'AppKit bottom-up anchor matches top-down')
    if (i < 40) {
      const stage = surfStage(viewW, viewH, 1)
      const factor = viewH / 900
      assert.ok(Math.abs(stage.art[0] * factor - r.x) < 1e-6 && Math.abs(stage.art[1] * factor - r.y) < 1e-6, 'matches surfStage framing')
    }
  }
  for (const bad of [[0, 100, 1600, 900], [100, -1, 1600, 900], [100, 100, 0, 900], [NaN, 100, 1600, 900], [Infinity, 100, 1600, 900]]) {
    assert.deepEqual(coverRect(...bad), { x: 0, y: 0, w: 0, h: 0 })
  }
  // Early-start native runner animation & handoff parity checks (compatible with parallel shared updates).
  assert.match(winCompanion, /record WelcomeConfig\([^)]*string Preview,\s*string Stride,\s*string Motion,\s*int HandoffMs,/)
  assert.match(winWelcome, /Stopwatch\.GetTimestamp\(\)/, 'Windows pre-stage must use monotonic clock')
  assert.match(winWelcome, /ClientAreaAnimation/, 'Windows pre-stage must respect reduced motion')
  assert.match(winWelcome, /CroppedBitmap/, 'Windows pre-stage must crop sprite cells once without per-frame decode')
  assert.match(winWelcome, /CompositionTarget\.Rendering\s*\+=/)
  assert.match(winWelcome, /CompositionTarget\.Rendering\s*-=/)
  assert.match(winWelcome, /case "painted":[\s\S]*pageSurface != "work"/)
  assert.match(winWelcome, /elapsedMs/)
  assert.match(winPanel, /void ShowPreStage\(\)/)
  assert.match(winPanel, /BindWorkPreStage/)
  assert.match(winPanel, /ClosedDuringStartup/)
  assert.match(winPanel, /DispatcherTimer/)
  assert.match(winPanel, /PageFailed/)
  assert.match(winNative, /PageFailed\?\.Invoke\(\)/)
  // Program must create/show the single Panel pre-stage before awaiting PORT without reading user data early.
  const preStageIdx = winProgram.indexOf('panel.ShowPreStage()')
  const waitReadyIdx = winProgram.indexOf('await host.WaitUntilReady()')
  const newWelcomeIdx = winProgram.indexOf('new Welcome(')
  const newAppearanceIdx = winProgram.indexOf('new Appearance(')
  assert.ok(preStageIdx > 0 && waitReadyIdx > preStageIdx, 'Windows must start pre-stage before host.WaitUntilReady()')
  assert.ok(newWelcomeIdx > waitReadyIdx && newAppearanceIdx > waitReadyIdx, 'Windows must not read user state before PORT')
  assert.match(winProgram, /panel\.Initialize\([^)]*appearance,\s*welcome\)/, 'Windows must reuse the same Panel after PORT')
  {
    assert.equal(DESKTOP.welcome.stride, 'stride.webp')
    assert.equal(DESKTOP.welcome.motion, 'motion.json')
    assert.ok(Number.isFinite(DESKTOP.welcome.handoffMs) && DESKTOP.welcome.handoffMs > 0)
    const strideSrc = readFileSync(new URL('../../desktop/ui/welcome/art/' + DESKTOP.welcome.stride, import.meta.url))
    const strideOut = readFileSync(join(welcomeDir, DESKTOP.welcome.resources, DESKTOP.welcome.stride))
    assert.ok(strideOut.equals(strideSrc), 'buildWelcome must copy stride sprite sheet verbatim')
    const motion = JSON.parse(readFileSync(join(welcomeDir, DESKTOP.welcome.resources, DESKTOP.welcome.motion), 'utf8'))
    assert.ok(Number.isInteger(motion.stepMs) && motion.stepMs > 0, 'motion stepMs must be a positive integer')
    assert.ok(Array.isArray(motion.frames) && motion.frames.length > 0, 'motion frames must be non-empty')
    assert.ok((motion.frames.length - 1) * motion.stepMs >= DESKTOP.plugins.startupTimeoutMs)
    for (const row of motion.frames) {
      assert.ok(Array.isArray(row) && row.length === 4, 'motion row must be [frame, x, top, size]')
      const [frame, x, top, size] = row
      assert.ok(Number.isInteger(frame) && frame >= 0 && frame < 8, 'motion frame index out of range')
      assert.ok([x, top, size].every(Number.isFinite) && size > 0, 'motion row values must be finite with positive size')
    }
    const sampleRow = elapsedMs => {
      const idx = Math.floor(Math.max(0, elapsedMs) / motion.stepMs)
      return idx >= motion.frames.length ? motion.frames.length - 1 : idx
    }
    assert.equal(sampleRow(0), 0)
    assert.equal(sampleRow(motion.stepMs * 2.9), 2)
    assert.equal(sampleRow(1e9), motion.frames.length - 1)
    for (let i = 0; i < 40; i++) {
      const viewW = 320 + nextRand() * 2400, viewH = 240 + nextRand() * 1400
      const k = sampleRow(nextRand() * DESKTOP.plugins.startupTimeoutMs)
      const [frame, x, top, size] = motion.frames[k]
      const pose = surfFrame(k * motion.stepMs, null, DESKTOP.welcome, false)
      const factor = viewH / 900
      const span = surfStage(viewW, viewH, 1).span
      assert.equal(frame, pose.frame)
      assert.ok(Math.abs((x * viewW - size * viewH / 2) - factor * (span * pose.x - pose.size / 2)) < 0.003)
      assert.ok(Math.abs(top * viewH - factor * (pose.foot - pose.size * (0.98 + pose.lift))) < 0.002)
      assert.ok(Math.abs(size * viewH - factor * pose.size) < 0.002)
    }
  }
  console.log('PASS 启动欢迎与加载幕共享构建及双端主窗口桥接一致')

  const mac = await page('macOS', buildWorkPage, 1)
  const win = await page('Windows', buildWindowsWorkPage, 2)
  const [bridge, main] = win.script
  new Script(bridge)
  assert.match(bridge, /chrome\??\.webview/)
  assert.ok(main === mac.script[0], 'Windows 工作台主脚本与 macOS 不一致')
  assert.ok(win.style[0] === mac.style[0], 'Windows 工作台样式与 macOS 不一致')
  const inspector = readFileSync(new URL('../ui/inspector-adapter.css', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
  assert.ok(inspector.trim() && win.style[1] === inspector, 'Windows 工作台额外样式应仅包含检查器适配')
  const expected = mac.document.replace('</head>', '<style></style></head>')
    .replace('<script>', '<script></script><script>')
  assert.ok(win.document === expected, 'Windows 工作台文档或脚本加载顺序与 macOS 不一致')
  assert.deepEqual(win.policy, mac.policy)
  assert.ok(win.notices.startsWith(mac.notices), '工作台原有许可声明丢失')
  for (const name of ['@pierre/words', '@pierre/highlights', '@pierre/trees', '@dnd-kit/core',
    'lucide-react', 'react-dom', 'pele', 'katex', 'prosemirror-view', 'scheduler']) {
    assert.ok(win.notices.includes(name + '@'), '工作台缺少依赖许可 ' + name)
  }
  console.log('PASS Windows 工作台文档、样式、主脚本、CSP 和依赖许可')

  // Static native i18n & state-safety contract checks (supplement; native macOS/Windows runtime tests verify behavior).
  const winQuickChat = readFileSync(new URL('../native/QuickChat.cs', import.meta.url), 'utf8')
  const winTerminal = readFileSync(new URL('../native/WorkTerminal.cs', import.meta.url), 'utf8')
  const macBubble = readFileSync(new URL('../../macos/Sources/Pet/PetBubbleController.m', import.meta.url), 'utf8')
  const macMini = readFileSync(new URL('../../macos/Sources/Pet/WorkMiniPlayer.m', import.meta.url), 'utf8')
  assert.match(winQuickChat, /enum ReplyKind\s*\{[\s\S]*Idle,[\s\S]*TooLong,[\s\S]*Thinking,[\s\S]*NoReplyError,[\s\S]*RawMessage,/)
  assert.match(winQuickChat, /private string L\(string zh, string en\) => host\.IsEnglish \? en : zh;/)
  assert.match(winQuickChat, /public void ApplyLocale\(\)/)
  assert.match(winQuickChat, /ApplyLocale\(\);/)
  assert.doesNotMatch(winQuickChat, /reply\.Text\s*[!=]=\s*"(鱼鱼正在想…|ChonkyFish is thinking…)"/)
  for (const snippet of [
    'ChonkyFish · Quick Chat',
    'Quick Chat',
    'Open Full Chat  ↗',
    'Send',
    'Enter to send   Shift + Enter for newline',
    'Say something to ChonkyFish. Synced with whispers in the panel.',
    'Message is too long. Please split it into shorter messages.',
    'ChonkyFish is thinking…',
    'No reply received yet. Check progress in the full chat.',
  ]) {
    assert.ok(winQuickChat.includes(snippet), 'QuickChat.cs missing English string: ' + snippet)
  }
  const applyLocaleBody = winQuickChat.slice(winQuickChat.indexOf('public void ApplyLocale()'), winQuickChat.indexOf('public QuickChat('))
  assert.doesNotMatch(applyLocaleBody, /Submit\(/)
  assert.match(winQuickChat, /replyKind = ReplyKind\.RawMessage;\s*reply\.Text = result\.GetProperty/)
  assert.match(winQuickChat, /_ => reply\.Text,/)
  assert.match(winProgram, /quick\?\.ApplyLocale\(\);/)
  assert.match(winProgram, /WebView2RuntimeNotFoundException[\s\S]{0,240}L\("缺少 Microsoft Edge WebView2 Runtime[\s\S]{0,240}Microsoft Edge WebView2 Runtime is missing\./)
  assert.match(winProgram, /Unable to start ChonkyFish\./)
  assert.match(winProgram, /MessageBox\.Show\(message,\s*L\("大肥鱼",\s*"ChonkyFish"\),\s*MessageBoxButton\.OK,\s*MessageBoxImage\.Error\)/)
  assert.match(winProgram, /FallbackIsEnglish\(\)/)
  assert.match(winProgram, /host is \{ HasLocale: true \}/)
  assert.match(winCompanion, /public bool HasLocale => hasLocale;/)
  assert.match(winTerminal, /Close 1 terminal and end its running process\?/)
  assert.match(winTerminal, /Close \{count\} terminals and end their running processes\?/)
  assert.match(winTerminal, /CanPrompt && MessageBox\.Show\([\s\S]*L\("大肥鱼",\s*"ChonkyFish"\)[\s\S]*&& CanPrompt/)
  assert.match(winTerminal, /Terminal operation failed\. Check the project directory and runtime status\./)
  assert.match(winTerminal, /Guid\.TryParseExact\(tab, "D", out _\)/)
  assert.match(winTerminal, /ReparsePoint/)
  assert.match(macBubble, /PetBubbleContentThinking/)
  assert.match(macBubble, /PetBubbleContentStreamingReply/)
  assert.doesNotMatch(macBubble, /isEqualToString:@"思考中…"/)
  assert.match(macMini, /ChonkyFishLocaleChangedNotification/)
  assert.match(macMini, /setAccessibilityLabel:/)
  assert.match(macNative, /panel\.title = WorkL\(@"选择工作项目", @"Choose Work Project"\);/)
  assert.match(macNative, /panel\.prompt = WorkL\(@"打开项目", @"Open Project"\);/)
  assert.match(macNative, /Close %@ terminal\?/)
  assert.match(macNative, /Close %@ terminals\?/)
  console.log('PASS 双端原生国际化契约与语义状态静态补充断言')
} finally {
  rmSync(root, { recursive: true, force: true })
}
