import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { extractPlaceholders } from '../../../../shared/i18n/algorithms/locale.ts'

const workDir = fileURLToPath(new URL('../', import.meta.url))
const flush = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

const OWNED_NEW_KEYS = [
  'settings.worktrees.cleanupItemFailed',
  'workspace.toolbarLabel',
  'workspace.mode.local',
  'workspace.mode.current',
  'workspace.mode.worktree',
  'workspace.localCopy',
  'workspace.pickerLabel',
  'branch.selectRef',
  'branch.listLabel',
  'branch.basedOn',
  'branch.basedOnRemote',
  'branch.createRef',
  'branch.badge.current',
  'branch.badge.worktree',
  'branch.badge.remote',
  'branch.badge.default',
  'branch.loading',
  'branch.empty',
  'branch.pickerLabel',
  'branch.worktreeUnavailable',
  'branch.stopTurnToSwitch',
  'branch.startFromOriginTitle',
  'branch.startFromOriginLabel',
  'browser.pluginDisabled',
  'browser.invalidUrl',
  'browser.ownerYou',
  'browser.ownerAgent',
  'browser.back',
  'browser.forward',
  'browser.stop',
  'browser.reload',
  'browser.addressLabel',
  'browser.addressPlaceholder',
  'browser.go',
  'browser.resetAppearance',
  'browser.takeOver',
  'browser.returnControl',
  'browser.ownerActionLabel',
  'browser.openExternal',
  'browser.emptyHint',
]

test('dictionary: owned worktree, workspace, branch, and browser keys match in zh-CN and en with identical placeholders', () => {
  const en = JSON.parse(readFileSync(new URL('../../../../shared/i18n/messages/en.json', import.meta.url), 'utf8'))
  const zh = JSON.parse(readFileSync(new URL('../../../../shared/i18n/messages/zh-CN.json', import.meta.url), 'utf8'))
  for (const key of [...OWNED_NEW_KEYS, 'header.browser', 'settings.worktrees.title', 'settings.worktrees.cleanFailed']) {
    assert.equal(typeof en[key], 'string', `missing en key: ${key}`)
    assert.equal(typeof zh[key], 'string', `missing zh-CN key: ${key}`)
    assert.ok(en[key].length > 0, `empty en key: ${key}`)
    assert.ok(zh[key].length > 0, `empty zh-CN key: ${key}`)
    assert.deepEqual([...extractPlaceholders(en[key])].sort(), [...extractPlaceholders(zh[key])].sort(), `placeholder mismatch: ${key}`)
  }
})

class FakeClassList {
  #set = new Set()
  add(...names) { for (const n of names) if (n) this.#set.add(n) }
  remove(...names) { for (const n of names) this.#set.delete(n) }
  contains(name) { return this.#set.has(name) }
  toggle(name, force) {
    const next = force === undefined ? !this.#set.has(name) : Boolean(force)
    if (next) this.#set.add(name)
    else this.#set.delete(name)
    return next
  }
  toString() { return [...this.#set].join(' ') }
}

class FakeElement extends EventTarget {
  constructor(tagName = 'div', ownerDoc = null) {
    super()
    this.tagName = String(tagName).toUpperCase()
    this.ownerDocument = ownerDoc
    this.attrs = new Map()
    this.dataset = {}
    this.children = []
    this.parentElement = null
    this.style = {}
    this.classList = new FakeClassList()
    this.hidden = false
    this.disabled = false
    this.checked = false
    this.value = ''
    this.type = ''
    this.id = ''
    this.title = ''
    this.tabIndex = 0
    this.offsetWidth = 180
    this.offsetHeight = 160
    this._text = ''
    this.focused = false
    this.scrolled = 0
  }
  get className() { return this.classList.toString() }
  set className(v) {
    this.classList = new FakeClassList()
    for (const part of String(v ?? '').split(/\s+/)) if (part) this.classList.add(part)
  }
  get textContent() {
    if (!this.children.length) return this._text
    return this._text + this.children.map(c => c.textContent ?? '').join('')
  }
  set textContent(v) {
    this.children = []
    this._text = v == null ? '' : String(v)
  }
  setAttribute(name, value) {
    const str = String(value)
    this.attrs.set(name, str)
    if (name === 'id') this.id = str
    else if (name === 'class') this.className = str
    else if (name === 'type') this.type = str
    else if (name.startsWith('data-')) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = str
    }
  }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
  removeAttribute(name) { this.attrs.delete(name) }
  hasAttribute(name) { return this.attrs.has(name) }
  append(...nodes) {
    for (const raw of nodes) {
      if (raw == null) continue
      const items = raw.isFragment ? raw.children.splice(0) : [raw]
      for (const node of items) {
        if (typeof node === 'string') { this._text += node; continue }
        node.parentElement = this
        this.children.push(node)
      }
    }
  }
  replaceChildren(...nodes) {
    this.children = []
    this._text = ''
    for (const node of nodes) this.append(node)
  }
  focus() {
    this.focused = true
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
  blur() {
    this.focused = false
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = null
  }
  scrollIntoView() { this.scrolled++ }
  getBoundingClientRect() { return { left: 40, right: 200, top: 300, bottom: 332, width: 160, height: 32 } }
  contains(target) {
    if (target === this) return true
    return this.children.some(c => typeof c.contains === 'function' && c.contains(target))
  }
  closest(selector) {
    let cur = this
    while (cur) {
      if (matchesSimple(cur, selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    const walk = node => {
      for (const child of node.children) {
        if (matchesSimple(child, selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  click() {
    if (this.disabled) return
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
  }
}

function matchesSimple(el, sel) {
  if (!el?.tagName) return false
  if (sel === 'button:enabled:not([hidden])') return el.tagName === 'BUTTON' && !el.disabled && !el.hidden
  if (sel === '[aria-checked="true"]:enabled') return el.getAttribute('aria-checked') === 'true' && !el.disabled
  if (sel === 'button:enabled') return el.tagName === 'BUTTON' && !el.disabled
  if (sel.startsWith('#')) return el.id === sel.slice(1)
  if (sel.startsWith('[')) {
    const m = /^\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/.exec(sel)
    if (!m) return false
    const [, attr, expected] = m
    const actual = attr.startsWith('data-')
      ? el.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
      : el.getAttribute(attr)
    return expected === undefined ? actual != null : String(actual) === expected
  }
  return el.tagName === sel.toUpperCase()
}

class FakeButtonElement extends FakeElement {
  constructor(ownerDoc) { super('button', ownerDoc) }
}
class FakeInputElement extends FakeElement {
  constructor(ownerDoc) { super('input', ownerDoc) }
}
class FakeTemplateElement extends FakeElement {
  constructor(ownerDoc) {
    super('template', ownerDoc)
    this.content = { isFragment: true, children: [], cloneNode: () => ({ isFragment: true, children: [] }) }
  }
}

function createBranchEnv() {
  const byId = new Map()
  const docListeners = new EventTarget()
  const winListeners = new EventTarget()
  const body = new FakeElement('body')
  const doc = {
    body,
    hidden: false,
    activeElement: null,
    documentElement: new FakeElement('html'),
    createElement(tag) {
      const lower = String(tag).toLowerCase()
      if (lower === 'button') return new FakeButtonElement(doc)
      if (lower === 'input') return new FakeInputElement(doc)
      if (lower === 'template') return new FakeTemplateElement(doc)
      return new FakeElement(lower, doc)
    },
    createDocumentFragment() {
      return { isFragment: true, children: [], append(...nodes) { for (const n of nodes) if (n != null) this.children.push(n) } }
    },
    getElementById(id) { return byId.get(id) ?? null },
    querySelectorAll() { return [] },
    register(id, el) { el.id = id; byId.set(id, el); return el },
    addEventListener: docListeners.addEventListener.bind(docListeners),
    removeEventListener: docListeners.removeEventListener.bind(docListeners),
    dispatchEvent: docListeners.dispatchEvent.bind(docListeners),
  }
  doc.documentElement.ownerDocument = doc
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    document: doc,
    addEventListener: winListeners.addEventListener.bind(winListeners),
    removeEventListener: winListeners.removeEventListener.bind(winListeners),
    dispatchEvent: winListeners.dispatchEvent.bind(winListeners),
  }
  const reg = (id, tag = 'div') => doc.register(id, doc.createElement(tag))
  const strip = reg('branchToolbar')
  const scope = reg('workspacePicker', 'button')
  reg('workspaceIcon', 'span')
  const workspaceLabel = reg('workspaceLabel', 'span')
  const branch = reg('branchPicker', 'button')
  const branchLabel = reg('branchLabel', 'span')
  const modes = reg('workspaceMenu', 'section')
  modes.hidden = true
  const localMode = doc.createElement('button')
  localMode.setAttribute('role', 'menuitemradio')
  localMode.dataset.mode = 'local'
  const worktreeMode = doc.createElement('button')
  worktreeMode.setAttribute('role', 'menuitemradio')
  worktreeMode.dataset.mode = 'worktree'
  const previousMode = doc.createElement('button')
  previousMode.setAttribute('role', 'menuitem')
  previousMode.dataset.mode = 'previous'
  const previousBranch = reg('previousBranch', 'small')
  previousMode.append(previousBranch)
  modes.append(localMode, worktreeMode, previousMode)
  const picker = reg('branchMenu', 'section')
  picker.hidden = true
  const search = reg('branchSearch', 'input')
  const list = reg('branchList')
  const notice = reg('branchNotice')
  const originOption = reg('originOption', 'label')
  const origin = reg('startFromOrigin', 'input')
  originOption.append(origin)
  picker.append(search, list, notice, originOption)
  reg('folder-icon', 'template')
  reg('worktree-icon', 'template')
  reg('new-worktree-icon', 'template')
  reg('check-icon', 'template')
  return {
    doc, win, strip, scope, workspaceLabel, branch, branchLabel,
    modes, localMode, worktreeMode, previousMode, picker, search, list, notice, originOption, origin,
  }
}

test('branch-toolbar: localizes menus, badges, empty/loading/hints/aria and keeps state across dynamic locale switches', async () => {
  const env = createBranchEnv()
  const result = await build({
    stdin: {
      contents: `import * as i18n from '../i18n.ts';\nimport * as bt from './branch-toolbar.ts';\nexport { i18n, bt };`,
      resolveDir: workDir,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    external: ['react'],
    plugins: [{
      name: 'stub-timeline',
      setup(b) {
        b.onResolve({ filter: /^\.\/timeline\.ts$/ }, () => ({ path: 'timeline', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const get = id => document.getElementById(id)
export const element = (tag, text = '', className = '') => { const n = document.createElement(tag); n.className = className; n.textContent = text; return n }`,
          loader: 'js',
        }))
      },
    }],
  })
  class FakeResizeObserver { observe() {} disconnect() {} }
  const ctx = {
    module: { exports: {} },
    window: env.win,
    document: env.doc,
    navigator: { platform: 'MacIntel', language: 'zh-CN' },
    innerWidth: 1200,
    innerHeight: 800,
    HTMLElement: FakeElement,
    HTMLButtonElement: FakeButtonElement,
    HTMLInputElement: FakeInputElement,
    HTMLTemplateElement: FakeTemplateElement,
    Element: FakeElement,
    Node: FakeElement,
    Event,
    CustomEvent,
    ResizeObserver: FakeResizeObserver,
    queueMicrotask,
    require: id => {
      if (id === 'react') return { useSyncExternalStore: (_sub, getSnap) => getSnap() }
      throw new Error(`Unexpected import: ${id}`)
    },
  }
  vm.runInNewContext(result.outputFiles[0].text, ctx)
  const { i18n, bt } = ctx.module.exports

  let loadCalls = 0
  let currentView = {
    ready: true,
    busy: false,
    running: false,
    project: { id: 'p1', name: 'Demo', path: '/tmp/demo' },
    thread: {
      id: 't1',
      projectId: 'p1',
      isDraft: true,
      envMode: 'worktree',
      branch: 'main',
      startFromOrigin: true,
    },
    state: {
      supportsWorktrees: true,
      threads: [
        { id: 't2', projectId: 'p1', isDraft: false, envMode: 'local', branch: 'feat/prev', worktreePath: '/tmp/wt-prev' },
      ],
    },
    git: {
      isRepo: true,
      currentBranch: 'main',
      defaultBranch: 'main',
      loading: false,
      busy: false,
      error: undefined,
      refs: [
        { name: 'main', isRemote: false, isDefault: true, worktreePath: '/tmp/demo' },
        { name: 'origin/main', isRemote: true, isDefault: true, worktreePath: null },
        { name: 'feat/wt', isRemote: false, isDefault: false, worktreePath: '/tmp/wt-other' },
      ],
      worktrees: [{ path: '/tmp/demo', branch: 'main' }],
    },
  }
  const toolbar = bt.createBranchToolbar({
    view: () => currentView,
    loadRefs() { loadCalls++ },
    action() {},
  }, { close() {} })

  // Initial zh-CN static ARIA & titles + draft worktree toolbar labels.
  assert.equal(env.strip.getAttribute('aria-label'), '工作区和分支')
  assert.equal(env.picker.getAttribute('aria-label'), '选择引用')
  assert.equal(env.list.getAttribute('aria-label'), '可选引用')
  assert.equal(env.origin.getAttribute('aria-label'), '从远端创建工作树')
  assert.ok(env.originOption.title.includes('基准分支'))

  toolbar.sync(currentView)
  assert.equal(env.workspaceLabel.textContent, '新工作树')
  assert.equal(env.branchLabel.textContent, '基于 main（远程）')
  assert.equal(env.scope.getAttribute('aria-label'), '工作区 新工作树')
  assert.equal(env.branch.getAttribute('aria-label'), '分支 基于 main（远程）')
  assert.ok(env.branch.title.includes('⌘⇧G'))

  // Open workspace menu, focus stays on selected mode across locale switch.
  toolbar.openWorkspace()
  assert.equal(env.modes.hidden, false)
  assert.equal(env.localMode.textContent, '当前工作副本')
  assert.equal(env.worktreeMode.textContent, '新工作树')
  assert.equal(env.doc.activeElement, env.worktreeMode)
  const loadsAtWorkspaceOpen = loadCalls

  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(loadCalls, loadsAtWorkspaceOpen)
  assert.equal(env.modes.hidden, false)
  assert.equal(env.doc.activeElement, env.worktreeMode)
  assert.equal(env.strip.getAttribute('aria-label'), 'Workspace and branch')
  assert.equal(env.picker.getAttribute('aria-label'), 'Select ref')
  assert.equal(env.list.getAttribute('aria-label'), 'Available refs')
  assert.equal(env.origin.getAttribute('aria-label'), 'Create worktree from remote')
  assert.ok(env.originOption.title.includes('tracked remote branch'))
  assert.equal(env.workspaceLabel.textContent, 'New worktree')
  assert.equal(env.branchLabel.textContent, 'Based on main (remote)')
  assert.equal(env.scope.getAttribute('aria-label'), 'Workspace New worktree')
  assert.equal(env.branch.getAttribute('aria-label'), 'Branch Based on main (remote)')
  assert.equal(env.localMode.textContent, 'Current checkout')
  assert.equal(env.worktreeMode.textContent, 'New worktree')
  assert.equal(env.worktreeMode.title, 'New worktree')

  // Switch to branch picker on a local checkout thread with search, create row, badges, and open menu.
  toolbar.close()
  currentView = {
    ...currentView,
    thread: { id: 't1', projectId: 'p1', isDraft: false, envMode: 'local', branch: 'main' },
  }
  toolbar.sync(currentView)
  toolbar.openBranch()
  assert.equal(env.picker.hidden, false)
  const badgeTextsEn = env.list.querySelectorAll('button').map(b => b.querySelector('small')?.textContent ?? '')
  assert.deepEqual(badgeTextsEn, ['Current', 'Remote', 'Worktree'])

  // Search for a new ref and highlight it, then switch locale en -> zh-CN.
  env.search.value = 'feature/new-ref'
  env.search.dispatchEvent(new Event('input'))
  const createRowEn = env.list.querySelectorAll('button')[0]
  assert.equal(createRowEn.textContent, 'Create new ref "feature/new-ref"')
  const activeBefore = env.search.getAttribute('aria-activedescendant')
  const loadsBeforeSwitch = loadCalls
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  assert.equal(loadCalls, loadsBeforeSwitch)
  assert.equal(env.picker.hidden, false)
  assert.equal(env.search.value, 'feature/new-ref')
  assert.equal(env.search.getAttribute('aria-activedescendant'), activeBefore)
  assert.equal(env.list.querySelectorAll('button')[0].textContent, '创建新引用“feature/new-ref”')

  // Verify default badge, loading, empty, verbatim git.error, unavailable, and locked titles across locales.
  env.search.value = ''
  currentView = {
    ...currentView,
    git: {
      ...currentView.git,
      currentBranch: null,
      worktrees: [{ path: '/tmp/demo', branch: null }],
      refs: [{ name: 'develop', isRemote: false, isDefault: true, worktreePath: null }],
    },
  }
  toolbar.sync(currentView)
  assert.equal(env.list.querySelectorAll('button')[0].querySelector('small').textContent, '默认')

  currentView = { ...currentView, git: { ...currentView.git, refs: [], loading: true } }
  toolbar.sync(currentView)
  assert.equal(env.notice.textContent, '正在加载引用…')
  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(env.notice.textContent, 'Loading refs…')

  currentView = { ...currentView, git: { ...currentView.git, refs: [], loading: false } }
  toolbar.sync(currentView)
  assert.equal(env.notice.textContent, 'No refs found.')
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  assert.equal(env.notice.textContent, '未找到引用。')

  currentView = { ...currentView, git: { ...currentView.git, error: 'git: permission denied' } }
  toolbar.sync(currentView)
  assert.equal(env.notice.textContent, 'git: permission denied')
  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(env.notice.textContent, 'git: permission denied')

  currentView = {
    ...currentView,
    running: true,
    thread: { ...currentView.thread, worktreeUnavailable: true, branch: '' },
    git: { ...currentView.git, error: undefined, refs: [] },
  }
  toolbar.sync(currentView)
  assert.equal(env.branchLabel.textContent, 'Select ref')
  assert.ok(env.branch.title.includes('Worktree unavailable'))
  currentView = { ...currentView, thread: { ...currentView.thread, worktreeUnavailable: false } }
  toolbar.sync(currentView)
  assert.ok(env.branch.title.includes('Stop the current turn to switch worktrees.'))
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  assert.equal(env.branchLabel.textContent, '选择引用')
  assert.ok(env.branch.title.includes('停止当前轮次后才能切换工作树。'))
  assert.equal(env.workspaceLabel.textContent, '本地工作副本')
})

test('browser-panel: localizes toolbar, disabled plugin, local errors, and preserves draft/external errors across locale switches', async () => {
  const jsxRuntime = {
    Fragment: Symbol('Fragment'),
    jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
    jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
  }
  let stateSlots = []
  let refSlots = []
  let layoutSlots = []
  let slotIdx = 0
  let refIdx = 0
  let layoutIdx = 0
  let layoutRuns = 0
  let renderFn = () => {}
  let subscribed = false
  let lastTree = null
  let pendingLayouts = []
  const depsEq = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const react = {
    Fragment: jsxRuntime.Fragment,
    useState(init) {
      const idx = slotIdx++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init
      const setState = next => {
        stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next
        renderFn()
      }
      return [stateSlots[idx], setState]
    },
    useRef(init) {
      const idx = refIdx++
      if (!(idx in refSlots)) refSlots[idx] = { current: init }
      return refSlots[idx]
    },
    useLayoutEffect(fn, deps) {
      const idx = layoutIdx++
      const prev = layoutSlots[idx]
      if (!prev || !depsEq(prev.deps, deps)) {
        pendingLayouts.push({ idx, fn, deps, prev })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      if (!subscribed) {
        subscribed = true
        subscribe(() => renderFn())
      }
      return getSnapshot()
    },
  }
  const reactDom = {
    createPortal: node => node,
  }
  const result = await build({
    stdin: {
      contents: `import * as i18n from '../i18n.ts';\nimport * as bp from './browser-panel.tsx';\nexport { i18n, bp };`,
      resolveDir: workDir,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    external: ['react', 'react/jsx-runtime', 'react-dom', 'lucide-react'],
    define: { __WORK_BROWSER_URL__: String(DESKTOP.work.browserMaxUrl) },
    plugins: [{
      name: 'stub-viewport',
      setup(b) {
        b.onResolve({ filter: /^\.\/native-viewport\.ts$/ }, () => ({ path: 'native-viewport', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export function trackViewport(_area, show, _hide, changed) {
            show({ x: 0, y: 0, width: 100, height: 100 }).catch(e => changed(e instanceof Error ? e.message : String(e)))
            return () => {}
          }`,
          loader: 'js',
        }))
      },
    }],
  })
  const win = { webkit: { messageHandlers: {} } }
  const doc = {
    documentElement: { lang: 'zh-CN' },
    title: '',
    getElementById: id => id === 'inspectorActions' ? { id } : null,
    querySelectorAll: () => [],
    dispatchEvent() {},
  }
  const ctx = {
    module: { exports: {} },
    window: win,
    document: doc,
    URL,
    Error,
    Promise,
    Object,
    String,
    Boolean,
    Symbol,
    WeakMap,
    WeakSet,
    Set,
    Map,
    CustomEvent,
    navigator: { language: 'zh-CN' },
    require: id => {
      if (id === 'react') return react
      if (id === 'react/jsx-runtime') return jsxRuntime
      if (id === 'react-dom') return reactDom
      if (id === 'lucide-react') return new Proxy({}, { get: () => () => null })
      throw new Error(`Unexpected import: ${id}`)
    },
  }
  ctx.globalThis = ctx
  vm.runInNewContext(result.outputFiles[0].text, ctx)
  const { i18n, bp } = ctx.module.exports

  const isEl = n => n != null && typeof n === 'object' && 'type' in n && 'props' in n
  const kids = n => n?.props?.children == null ? [] : [n.props.children].flat(Infinity).filter(c => c != null && typeof c !== 'boolean')
  const findAll = (n, pred, out = []) => {
    if (isEl(n)) {
      if (pred(n)) out.push(n)
      for (const c of kids(n)) findAll(c, pred, out)
    }
    return out
  }
  const textOf = n => isEl(n) ? kids(n).map(textOf).join('') : (n == null || typeof n === 'boolean' ? '' : String(n))

  // postBrowser reports BROWSER_PLUGIN_DISABLED_CODE with localized message in zh-CN and en.
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  await assert.rejects(
    bp.postBrowser({ action: 'reload', tab: 't1' }),
    err => bp.isPluginDisabledError(err) && err.message === '浏览器插件未启用',
  )
  i18n.syncLocale({ resolvedLocale: 'en' })
  await assert.rejects(
    bp.postBrowser({ action: 'reload', tab: 't1' }),
    err => bp.isPluginDisabledError(err) && err.message === 'Browser plugin disabled',
  )

  const mount = props => {
    stateSlots = []
    refSlots = []
    layoutSlots = []
    layoutRuns = 0
    subscribed = false
    renderFn = () => {
      slotIdx = 0
      refIdx = 0
      layoutIdx = 0
      pendingLayouts = []
      lastTree = bp.Browser(props)
      for (const node of findAll(lastTree, n => n.props.ref && typeof n.props.ref === 'object')) {
        if (node.props.ref.current === null) node.props.ref.current = { focus() {}, blur() {} }
      }
      const batch = pendingLayouts
      pendingLayouts = []
      for (const entry of batch) {
        entry.prev?.cleanup?.()
        layoutRuns++
        layoutSlots[entry.idx] = { deps: entry.deps, cleanup: entry.fn() }
      }
    }
    renderFn()
    return lastTree
  }

  // Empty browser tab in zh-CN -> en -> zh-CN, with dirty draft URL & invalid URL error preserved.
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  const emptyTab = { key: 'tab-empty', url: '' }
  mount({ tab: emptyTab, update() {} })
  assert.equal(textOf(findAll(lastTree, n => n.type === 'strong')[0]), '浏览器')
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-start')[0]), '浏览器在地址栏输入网址，或点击对话中的链接')
  const toolLabels = () => findAll(lastTree, n => typeof n.props.label === 'string').map(n => n.props.label)
  assert.deepEqual(toolLabels(), ['后退', '前进', '重新载入', '在默认浏览器中打开'])
  const urlInput = () => findAll(lastTree, n => n.type === 'input')[0]
  assert.equal(urlInput().props['aria-label'], '网页地址')
  assert.equal(urlInput().props.placeholder, '输入网址')

  urlInput().props.onChange({ target: { value: 'ftp://example.org' } })
  assert.deepEqual(toolLabels(), ['后退', '前进', '重新载入', '前往', '在默认浏览器中打开'])
  urlInput().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() {} })
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-error')[0]), '请输入有效的 HTTP 或 HTTPS 地址')
  const layoutRunsBeforeLocale = layoutRuns

  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(layoutRuns, layoutRunsBeforeLocale)
  assert.equal(urlInput().props.value, 'ftp://example.org')
  assert.equal(urlInput().props['aria-label'], 'Web address')
  assert.equal(urlInput().props.placeholder, 'Enter URL')
  assert.deepEqual(toolLabels(), ['Back', 'Forward', 'Reload', 'Go', 'Open in default browser'])
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-start')[0]), 'BrowserEnter a URL in the address bar, or click a link in the conversation')
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-error')[0]), 'Enter a valid HTTP or HTTPS URL')

  // Loaded tab with plugin-disabled mount error, agent control, and viewport reset.
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  const agentTab = {
    key: 'tab-agent',
    url: 'https://example.org/app',
    title: 'Example App',
    agent: 'Codex',
    loading: true,
    viewport: { mode: 'mobile', width: 390, height: 844 },
    colorScheme: 'dark',
  }
  mount({ tab: agentTab, update() {}, automation: true })
  await flush()
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-error')[0]), '浏览器插件未启用')
  assert.deepEqual(toolLabels(), ['后退', '前进', '停止载入', '恢复窗口大小和系统外观', '在默认浏览器中打开'])
  const resetToolZh = findAll(lastTree, n => n.props.label === '恢复窗口大小和系统外观')[0]
  assert.equal(resetToolZh.props.title, '390 × 844 · 恢复窗口大小和系统外观')
  const takeoverZh = findAll(lastTree, n => n.props.className === 'takeover')[0]
  assert.equal(takeoverZh.props.title, 'Codex 正在操作网页')
  assert.equal(takeoverZh.props['aria-label'], 'Codex 正在操作网页，接管')
  assert.equal(textOf(takeoverZh), '接管')
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'operator')[0]), 'Codex')

  const agentLayoutRuns = layoutRuns
  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(layoutRuns, agentLayoutRuns)
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-error')[0]), 'Browser plugin disabled')
  assert.deepEqual(toolLabels(), ['Back', 'Forward', 'Stop loading', 'Reset viewport size and system appearance', 'Open in default browser'])
  const resetToolEn = findAll(lastTree, n => n.props.label === 'Reset viewport size and system appearance')[0]
  assert.equal(resetToolEn.props.title, '390 × 844 · Reset viewport size and system appearance')
  const takeoverEn = findAll(lastTree, n => n.props.className === 'takeover')[0]
  assert.equal(takeoverEn.props.title, 'Codex is controlling this page')
  assert.equal(takeoverEn.props['aria-label'], 'Codex is controlling this page, Take over')
  assert.equal(textOf(takeoverEn), 'Take over')
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'operator')[0]), 'Codex')

  // Human control + external tab.error and command error stay verbatim across locale switches.
  agentTab.human = true
  agentTab.error = 'ERR_CONNECTION_REFUSED'
  mount({ tab: agentTab, update() {} })
  await flush()
  const returnEn = findAll(lastTree, n => n.props.className === 'takeover')[0]
  assert.equal(returnEn.props.title, 'You are controlling this page')
  assert.equal(returnEn.props['aria-label'], 'You are controlling this page, Return control')
  assert.equal(textOf(returnEn), 'Return control')
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  const returnZh = findAll(lastTree, n => n.props.className === 'takeover')[0]
  assert.equal(returnZh.props.title, '你正在操作网页')
  assert.equal(returnZh.props['aria-label'], '你正在操作网页，交还控制')
  assert.equal(textOf(returnZh), '交还控制')

  // Plugin enabled returning an external error keeps the external message verbatim.
  win.webkit.messageHandlers.workBrowser = { postMessage: () => Promise.reject(new Error('WKErrorDomain Code=99')) }
  mount({ tab: { key: 'tab-ext', url: 'https://example.org', canGoBack: true }, update() {} })
  await flush()
  findAll(lastTree, n => n.props.label === '后退')[0].props.onClick()
  await flush()
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-error')[0]), 'WKErrorDomain Code=99')
  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(textOf(findAll(lastTree, n => n.props.className === 'web-error')[0]), 'WKErrorDomain Code=99')
})
