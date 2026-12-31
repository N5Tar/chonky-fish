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
  assert.match(macWelcome, /!\[entry\.surface isEqualToString:@"work"\]\s*&&\s*workActive/)
  assert.match(winWelcome, /pageSurface\s*!=\s*"work"\s*&&\s*workAvailable\(\)/)
  assert.match(winPanel, /!Allowed\(source/)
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
} finally {
  rmSync(root, { recursive: true, force: true })
}
