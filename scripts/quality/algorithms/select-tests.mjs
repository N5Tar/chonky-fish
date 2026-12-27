import manifest from '../../../package.json' with { type: 'json' }

// 只允许从仓库维护的映射选择套件，不能将文件名直接拼成 npm 命令。
const modules = new Map([
  'abs', 'avatar', 'cua', 'diary', 'hello', 'memory', 'migration', 'perception',
  'persona', 'proactive', 'schedule', 'skills', 'social', 'tasks', 'voice', 'work-tasks',
].map(name => [name, 'test:' + name]))
modules.set('event-engine', 'test:event-engine:all')
modules.set('skills-file', 'test:skills')
modules.set('computer', 'test:cua')
modules.set('issues', 'test:desktop:work')

// 跟随 package.json 的组合关系，如 test:desktop → test:desktop:work → test:parity。
function included(suite, seen = new Set()) {
  for (const command of (manifest.scripts[suite] || '').split('&&')) {
    const child = command.trim().match(/^npm run (test:[\w:-]+)$/)?.[1]
    if (!child || seen.has(child)) continue
    seen.add(child)
    included(child, seen)
  }
  return seen
}

const coreSuites = included('test')
// Only run individual suites that invoke node:test directly. Other runners can
// start native tools, paid providers or long experiments.
const directTests = new Map()
for (const [name, command] of Object.entries(manifest.scripts)) {
  const file = command.match(/^node --test ([\w./-]+\.test\.mjs)$/)?.[1]
  if (file && /^test:memory:[\w-]+$/.test(name) && !/:(?:live|pi)$/.test(name)) directTests.set(file, name)
}
const modulePath = /^(?:core\/modules|app\/shared\/(?:adapters|storage|channels)|app\/dsh\/(?:adapters|client|ui))\/([^/.]+)/
const pathSuites = [
  [/^(?:scripts\/quality\/|\.oxlintrc\.json$|package(?:-lock)?\.json$)/, 'test:quality'],
  [/^scripts\/abs-iteration\//, 'test:abs-iteration'],
  [/^scripts\/voice\//, 'test:voice:aliyun'],
  [/^app\/shared\/(?:connections|models|mcp)\//, 'test:connections'],
  [/^app\/dsh\/ui\/(?:connections-page|tests\/run-connections-page)/, 'test:connections'],
  [/^app\/dsh\/ui\/settings\//, 'test:migration', 'test:voice:aliyun'],
  [/^app\/shared\/(?:voice|audio|platform\/voice)\//, 'test:voice'],
  [/^app\/shared\/cua\//, 'test:cua'],
  [/^app\/shared\/i18n\//, 'test:i18n'],
  [/^app\/shared\/(?:task-adapters\/|platform\/(?:task-environment|github-login)\.js)/, 'test:work-tasks'],
  [/^core\/contracts\/spec\.js$/, 'test:parity'],
]

const clientFiles = new Set([
  'client.js', 'build.mjs', 'app/dsh/build.mjs', 'core/contracts/spec.js',
  'assets/assets.json', 'app/dsh/adapters/voice/conversation.js',
])
const clientDirs = [
  'app/dsh/ui/', 'app/dsh/client/', 'core/modules/avatar/', 'core/modules/voice/',
  'app/shared/audio/', 'assets/avatar/random/',
]

function desktopTests(path, suites, pr) {
  suites.add('test:parity')
  if (/^app\/desktop\/(?:ui\/work|work|storage)\//.test(path)) {
    suites.add('test:jev')
    if (/\/(?:tasks\/|task-bridge\.|tests\/run-task-schema\.|project\/tasks\.)/.test(path)) suites.add('test:work-tasks')
    if (/\/work\/cua[.-]/.test(path)) suites.add('test:cua')
    if (path.startsWith('app/desktop/work/jev/')) return
    if (pr) suites.add('test:desktop:work')
    else if (path.startsWith('app/desktop/ui/work/')) suites.add('test:work-ui')
    else if (path.startsWith('app/desktop/work/memories/')) suites.add('test:memory-pipeline')
    else if (!path.startsWith('app/desktop/work/tasks/')) suites.add('test:desktop:work')
  } else if (/^app\/desktop\/(?:ui\/(?:welcome|appearance|tests)\/|plugin-host\.|tests\/run-(?:hello-)?plugins\.)/.test(path)) {
    suites.add('test:desktop:plugins')
  } else suites.add(pr ? 'test:desktop' : 'test:desktop:local')
}

export function selectTests(paths, { pr = false, platform = process.platform } = {}) {
  const suites = new Set()
  const manual = new Set()
  let buildClient = false
  for (const path of paths) {
    if (path === 'docs/workbench-feature-parity.md') {
      suites.add('test:parity')
      continue
    }
    // 部分 Markdown 是运行时的提示词或技能，不能当作说明文档跳过。
    if (path.startsWith('docs/') || path === 'LICENSE' ||
      (path.endsWith('.md') && !/^app\/desktop\/work\/(?:AGENTS\.md|skills\/)|^core\/modules\/memory\/SKILL\.md$/.test(path))) continue

    suites.add('test:platform').add('test:resources')
    if (directTests.has(path)) {
      suites.add(directTests.get(path))
      continue
    }
    const client = clientFiles.has(path) || clientDirs.some(dir => path.startsWith(dir))
    if (client && !path.includes('/tests/')) buildClient = true
    const module = modules.get(modulePath.exec(path)?.[1])
    if (module) suites.add(module)

    const match = pathSuites.find(([pattern]) => pattern.test(path))
    if (match) {
      for (const suite of match.slice(1)) suites.add(suite)
    } else if (path.startsWith('app/shared/platform/perception/')) {
      suites.add('test:perception')
      if (path.includes('/native/')) manual.add('在目标系统构建并验证原生感知采集器。')
    } else if (/^app\/(?:windows|macos)\//.test(path)) {
      suites.add('test:parity').add('test:jev')
      if (path.startsWith('app/windows/')) manual.add('在 Windows x64 运行 npm run test:windows 并核对原生行为。')
      else manual.add('在 macOS 运行 npm run test:macos:plugins 并核对原生窗口。')
    } else if (path.startsWith('app/desktop/')) {
      desktopTests(path, suites, pr)
    } else if (path === 'index.js' || path.startsWith('app/dsh/host/')) {
      manual.add('在重载 DSH 后验证宿主装配和受影响的插件行为。')
    } else if (!module && !client && !/^app\/shared\/(?:platform|resources)\//.test(path)) {
      manual.add('未匹配专属套件，需核对变更范围并补测 ' + JSON.stringify(path))
    }
  }

  const business = [...suites].filter(name => coreSuites.has(name) && name !== 'test:platform' && name !== 'test:resources')
  if (pr && business.length > 1) suites.add('test')
  const covered = new Set()
  for (const suite of suites) included(suite, covered)
  // 此项在工作台套件中以 node 直接调用，不经过 npm run。
  if (suites.has('test:desktop:work') || covered.has('test:desktop:work')) covered.add('test:memory-pipeline')
  if (platform !== 'darwin' && (suites.has('test:desktop:plugins') || covered.has('test:desktop:plugins'))) {
    manual.add('macOS 原生插件宿主测试在本机跳过，需在 Mac 上验证。')
  }
  const commands = new Set([...suites, ...covered].flatMap(name => manifest.scripts[name]?.split(/\s+/) || []))
  for (const path of paths) {
    if (!path.includes('/tests/') || commands.has(path)) continue
    const entry = Object.entries(manifest.scripts).find(([, command]) => command.split(/\s+/).includes(path))
    if (entry) manual.add('本次未执行该测试入口，请单独核对 ' + entry[0] + ' (' + path + ')')
  }
  return { scripts: [...suites].filter(suite => !covered.has(suite)), manual: [...manual], buildClient }
}
