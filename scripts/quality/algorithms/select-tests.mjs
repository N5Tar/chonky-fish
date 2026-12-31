import manifest from '../../../package.json' with { type: 'json' }

// 只允许从仓库维护的映射选择套件，不能将文件名直接拼成 npm 命令。
const modules = new Map([
  'abs', 'avatar', 'cua', 'diary', 'hello', 'memory', 'migration', 'perception',
  'persona', 'proactive', 'schedule', 'skills', 'social', 'tasks', 'voice',
].map(name => [name, 'test:' + name]).concat([
  ['skills-file', 'test:skills'], ['computer', 'test:cua'], ['issues', 'test:desktop:work'],
]))

const childrenCache = new Map()
// 跟随 package.json 的组合关系并按 suite 缓存，如 test:desktop → test:desktop:work → test:parity。
function included(suite, seen) {
  if (!seen && childrenCache.has(suite)) return childrenCache.get(suite)
  const out = seen || new Set()
  const command = Object.hasOwn(manifest.scripts, suite) ? manifest.scripts[suite] : ''
  for (const part of command.split('&&')) {
    const child = part.trim().match(/^npm run (test:[\w:-]+)$/)?.[1]
    if (!child || out.has(child)) continue
    out.add(child)
    included(child, out)
  }
  if (!seen) childrenCache.set(suite, out)
  return out
}

const coreSuites = included('test')
// Only run individual suites that invoke node:test directly. Other runners can
// start native tools, paid providers or long experiments.
const directTests = new Map()
const testOwners = new Map()
for (const [name, command] of Object.entries(manifest.scripts)) {
  const file = command.match(/^node --test ([\w./-]+\.test\.mjs)$/)?.[1]
  if (file && /^test:memory:[\w-]+$/.test(name) && !/:(?:live|pi)$/.test(name)) directTests.set(file, name)
  for (const token of command.split(/\s+/)) {
    if (!token.includes('/tests/')) continue
    const owners = testOwners.get(token)
    if (!owners) testOwners.set(token, [name])
    else if (owners[owners.length - 1] !== name) owners.push(name)
  }
}
const modulePath = /^(?:core\/modules|app\/shared\/(?:adapters|storage|channels))\/([^/.]+)/
const typecheckPath = /^(?:app|core|scripts)\/.+\.(?:[cm]?ts|tsx)$/
const pathSuites = [
  [/^app\/shared\/(?:http|(?:storage|adapters)\/tests)\//, 'test:shared:io'],
  [/^tsconfig(?:\.browser)?\.json$/, 'typecheck'],
  [/^(?:scripts\/quality\/|\.oxlintrc\.json$|package(?:-lock)?\.json$)/, 'test:quality'],
  [/^scripts\/abs-iteration\//, 'test:abs-iteration'],
  [/^scripts\/voice\//, 'test:voice:aliyun'],
  [/^app\/shared\/(?:connections|models|mcp)\//, 'test:connections'],
  [/^(?:scripts\/avatar\/|assets\/avatar\/random\/)/, 'test:avatar'],
  [/^assets\/assets\.json$/, 'test:resources'],
  [/^app\/desktop\/tests\/run-abs-activity\.(?:mjs|[cm]?ts|tsx)$/, 'test:abs'],
  [/^app\/desktop\/ui\/tests\/run-social\.(?:mjs|[cm]?ts|tsx)$/, 'test:social'],
  [/^app\/desktop\/ui\/companion\/tests\/run-voice-composer\.(?:mjs|[cm]?ts|tsx)$/, 'test:voice'],
  [/^app\/shared\/(?:voice|audio|platform\/voice)\//, 'test:voice'],
  [/^app\/shared\/cua\//, 'test:cua'],
  [/^app\/shared\/i18n\//, 'test:i18n'],
  [/^core\/contracts\/spec\.(?:js|[cm]?ts|tsx)$/, 'test:parity'],
]

function desktopTests(path, suites, pr) {
  suites.add('test:parity')
  if (path.startsWith('app/desktop/ui/conversation/')) suites.add('test:work-ui')
  if (/^app\/desktop\/(?:ui\/work|work|storage)\//.test(path)) {
    suites.add('test:jev')
    if (/\/work\/cua[.-]/.test(path)) suites.add('test:cua')
    if (path.startsWith('app/desktop/work/jev/')) return
    if (pr) suites.add('test:desktop:work')
    else if (path.startsWith('app/desktop/ui/work/')) suites.add('test:work-ui')
    else if (path.startsWith('app/desktop/work/memories/')) suites.add('test:memory-pipeline')
    else suites.add('test:desktop:work')
  } else if (/^app\/desktop\/(?:ui\/(?:welcome|appearance|tests)\/|plugin-host\.|tests\/run-(?:hello-)?plugins\.)/.test(path)) {
    suites.add('test:desktop:plugins')
  } else suites.add(pr ? 'test:desktop' : 'test:desktop:local')
}

export function selectTests(paths, { pr = false, platform = process.platform, statuses } = {}) {
  const suites = new Set()
  const manual = new Set()
  const testPaths = []
  for (const path of paths) {
    if (path.includes('/tests/')) testPaths.push(path)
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
    const module = modules.get(modulePath.exec(path)?.[1])
    if (module) suites.add(module)
    if (typecheckPath.test(path)) suites.add('typecheck')

    const match = pathSuites.find(([pattern]) => pattern.test(path))
    if (match) suites.add(match[1])
    else if (path.startsWith('app/shared/platform/perception/')) {
      suites.add('test:perception')
      if (path.includes('/native/')) manual.add('在目标系统构建并验证原生感知采集器。')
    } else if (/^app\/(?:windows|macos)\//.test(path)) {
      suites.add('test:parity').add('test:jev')
      if (path.startsWith('app/windows/')) manual.add('在 Windows x64 运行 npm run test:windows 并核对原生行为。')
      else manual.add('在 macOS 运行 npm run test:macos:plugins 并核对原生窗口。')
    } else if (path.startsWith('app/desktop/')) desktopTests(path, suites, pr)
    else if (!module && !/^app\/shared\/(?:platform|resources)\//.test(path)) {
      if (statuses?.get(path) === 'D') manual.add('部分已删除文件未匹配专属套件，需核对剩余调用方。')
      else manual.add('未匹配专属套件，需核对变更范围并补测 ' + JSON.stringify(path))
    }
  }

  const business = [...suites].filter(name => coreSuites.has(name) && name !== 'test:platform' && name !== 'test:resources')
  if (pr && business.length > 1) suites.add('test')
  const covered = new Set()
  for (const suite of suites) {
    for (const child of included(suite)) covered.add(child)
  }
  // 此项在工作台套件中以 node 直接调用，不经过 npm run。
  if (suites.has('test:desktop:work') || covered.has('test:desktop:work')) covered.add('test:memory-pipeline')
  if (platform !== 'darwin' && (suites.has('test:desktop:plugins') || covered.has('test:desktop:plugins'))) {
    manual.add('macOS 原生插件宿主测试在本机跳过，需在 Mac 上验证。')
  }
  for (const path of testPaths) {
    const owners = testOwners.get(path)
    if (!owners || owners.some(name => suites.has(name) || covered.has(name))) continue
    manual.add('本次未执行该测试入口，请单独核对 ' + owners[0] + ' (' + path + ')')
  }
  return { scripts: [...suites].filter(suite => !covered.has(suite)), manual: [...manual] }
}
