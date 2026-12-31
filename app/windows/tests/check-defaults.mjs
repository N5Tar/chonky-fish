/** Compare with a clean checkout with its own dependencies. No Mac SDK is required for this contract check. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

// Across JS/TS checkouts only the bootstrap source can differ, never the theme or limits.
function previewContract(head) {
  const match = /<script data-limits='([^']+)'>([\s\S]+)<\/script>$/.exec(head)
  assert.ok(match)
  const { maxConsoleMessages, maxConsoleChars } = JSON.parse(match[1])
  const messages = []
  const events = new Map()
  const window = { RTCPeerConnection: class {}, webkitRTCPeerConnection: class {} }
  class HTMLScriptElement { dataset = { limits: match[1] } }
  const root = { clientWidth: 640, clientHeight: 300, scrollHeight: 420 }
  const console = { warn() {}, error() {} }
  runInNewContext(match[2], {
    HTMLScriptElement, window, console,
    document: { currentScript: new HTMLScriptElement(), documentElement: root, body: {} },
    ResizeObserver: class { observe(node) { assert.equal(node, root) } },
    parent: { postMessage(message, origin) { messages.push([message.fishVisual, message.value, message.level, origin]) } },
    addEventListener: (key, handler) => events.set(key, handler),
  }, { timeout: 1000 })
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    assert.equal(window[key], undefined)
    assert.equal(Object.getOwnPropertyDescriptor(window, key).configurable, false)
  }
  events.get('load')()
  events.get('resize')()
  events.get('keydown')({ key: 'Escape', defaultPrevented: true })
  events.get('keydown')({ key: 'Escape' })
  assert.deepEqual(messages, [['height', 420, undefined, '*'], ['escape', undefined, undefined, '*']])
  events.get('securitypolicyviolation')({ violatedDirective: 'connect-src' })
  console.warn('x'.repeat(maxConsoleChars + 1))
  for (let i = 0; i <= maxConsoleMessages; i++) console.error(i)
  assert.equal(messages.length, maxConsoleMessages + 2)
  assert.equal(messages[3][1].length, maxConsoleChars)
  return { markup: head.slice(0, match.index) + match[1], messages }
}

async function defaults(root) {
  const load = path => import(pathToFileURL(join(root, path)))
  // A pre-migration baseline still exposes the original JavaScript entries.
  const loadSource = name => load(name + (existsSync(join(root, name + '.ts')) ? '.ts' : '.js'))
  const { DESKTOP } = await loadSource('core/contracts/spec')
  const { desktopPlugins } = await loadSource('app/desktop/modules/index')
  const { petBuildConfig } = await load('app/macos/native-plugin-config.mjs')
  const { createPluginHost } = await loadSource('app/desktop/plugin-host')
  const dir = mkdtempSync(join(tmpdir(), 'cf-defaults-'))
  const host = (name, data) => {
    const directory = join(dir, name)
    mkdirSync(directory)
    const path = join(directory, DESKTOP.files.pluginState)
    if (data) writeFileSync(path, data)
    const instance = createPluginHost({ directory, definitions: desktopPlugins })
    const selected = instance.catalog.plugins.map(p => [p.id, p.enabled, p.version, p.requires, p.permissions])
    const selection = name === 'corrupt' ? null : JSON.parse(readFileSync(path, 'utf8')).selection
    return { selected, selection, planned: [...instance.planned] }
  }
  try {
    const fresh = host('fresh')
    const selection = { ...fresh.selection, 'work.browser': false, 'work.codex': false }
    delete selection['work.cua']
    const upgrade = host('upgrade', JSON.stringify({ selection, revision: 'fixture', schema: DESKTOP.plugins.preCuaSchema }))
    assert.equal(upgrade.selection['work.codex'], false)
    const corrupt = host('corrupt', '{')
    assert.deepEqual(corrupt.planned, ['desktop.plugins'])
    const config = petBuildConfig().split('\n').filter(line => !/^#define CHONKYFISH_(NODE|PAGE_SERVER|WORK_SERVER) /.test(line))
    // Verify the exact embedded expression in each tree before comparing across source formats.
    const page = 'app/desktop/work/algorithms/browser-page'
    const typed = existsSync(join(root, page + '.ts'))
    const script = typed ? (await loadSource(page)).browserPage.toString() : readFileSync(join(root, page + '.js'), 'utf8')
    const prefix = '#define CHONKYFISH_WORK_BROWSER_SCRIPT '
    const embedded = config.find(line => line.startsWith(prefix))
    assert.ok(embedded)
    assert.equal(JSON.parse(embedded.slice(prefix.length).replaceAll('?\\?', '??')), script)
    return { fresh, upgrade, corrupt, config, typed }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const root = fileURLToPath(new URL('../../../', import.meta.url))
if (!process.argv[2] || resolve(process.argv[2]) === resolve(root)) throw new Error('请指定独立的基线检出目录')
const original = await defaults(resolve(process.argv[2]))
const now = await defaults(root)
// Compare the two migrated scripts separately. Preserve exact matching for same-format builds.
if (original.typed !== now.typed) {
  for (const [entry, dir] of [[original, resolve(process.argv[2])], [now, root]]) {
    entry.config = entry.config.filter(line => !line.startsWith('#define CHONKYFISH_WORK_BROWSER_SCRIPT '))
    const visual = '#define CHONKYFISH_VISUAL_HEAD '
    const { visualHead } = await import(pathToFileURL(join(dir, 'app/desktop/ui/work/visual-head.mjs')))
    const head = visualHead()
    const index = entry.config.findIndex(line => line.startsWith(visual))
    assert.ok(index >= 0)
    assert.equal(JSON.parse(entry.config[index].slice(visual.length).replaceAll('?\\?', '??')), head)
    entry.config[index] = previewContract(head)
  }
  console.log('Checked browser and preview scripts against their JS/TS sources and compared preview contracts.')
}
const { typed: _wasTyped, ...before } = original
const { typed: _isTyped, ...after } = now
assert.deepEqual(after, before)
console.log('Default desktop catalog (' + now.fresh.selected.length + '), grants, upgrade, recovery and Mac build configuration match baseline.')
