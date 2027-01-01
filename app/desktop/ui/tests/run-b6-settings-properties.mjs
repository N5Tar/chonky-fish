import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import { DESKTOP, LIMITS, ROUTES } from '../../../../core/contracts/spec.ts'
import { validateOwnerAvatarDataUrl } from '../../algorithms/owner-avatar.ts'
import { ownerAvatarPresetsDefine, readDefaultOwnerAvatarPresets } from '../settings/companion-build.mjs'
import { companionSettingsRoutes } from '../../modules/companion-settings-routes.ts'
import { cuaRoutes } from '../../modules/cua-routes.ts'
import { mcpRoutes } from '../../modules/mcp-routes.ts'
import { mountCuaPanel, petCuaRequest } from '../cua-panel.ts'
import { mountMcpPanel, petMcpRequest } from '../mcp-panel.ts'
import { onLocaleChange, syncLocale, t } from '../i18n.ts'

const uiDir = new URL('../', import.meta.url)

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

async function flush(turns = 6) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

function createFakeDom() {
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

  class FakeNode extends EventTarget {
    constructor(nodeType = 1) {
      super()
      this.nodeType = nodeType
      this.parentNode = null
      this.parentElement = null
    }
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    remove() {
      const p = this.parentNode
      if (!p || !Array.isArray(p.childNodes)) return
      const idx = p.childNodes.indexOf(this)
      if (idx >= 0) p.childNodes.splice(idx, 1)
      const cIdx = p.children?.indexOf(this) ?? -1
      if (cIdx >= 0) p.children.splice(cIdx, 1)
      this.parentNode = null
      this.parentElement = null
    }
  }

  class FakeTextNode extends FakeNode {
    constructor(text = '') {
      super(3)
      this.data = String(text)
    }
    get textContent() { return this.data }
    set textContent(v) { this.data = String(v ?? '') }
  }

  function matchOne(el, selector) {
    if (!(el instanceof FakeElement)) return false
    let s = selector.trim()
    if (s === ':modal') return Boolean(el.open && el.modal)
    if (s === 'dialog:modal') return el.tagName === 'DIALOG' && Boolean(el.open && el.modal)
    if (s === '[contenteditable]') return el.attrs.has('contenteditable')
    const tagMatch = s.match(/^([a-zA-Z0-9-]+)/)
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false
      s = s.slice(tagMatch[1].length)
    }
    while (s.length) {
      if (s.startsWith('.')) {
        const m = s.match(/^\.([a-zA-Z0-9_-]+)/)
        if (!m || !el.classList.contains(m[1])) return false
        s = s.slice(m[0].length)
      } else if (s.startsWith('#')) {
        const m = s.match(/^#([a-zA-Z0-9_-]+)/)
        if (!m || el.id !== m[1]) return false
        s = s.slice(m[0].length)
      } else if (s.startsWith('[')) {
        const m = s.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/)
        if (!m) return false
        const attr = m[1]
        const expected = m[2] ?? m[3] ?? m[4]
        const actual = el.getAttribute(attr)
        if (actual === null) return false
        if (expected !== undefined && actual !== expected) return false
        s = s.slice(m[0].length)
      } else if (s.startsWith(':open')) {
        if (!el.open) return false
        s = s.slice(5)
      } else {
        return false
      }
    }
    return true
  }

  function matchSimple(el, selector) {
    if (!(el instanceof FakeElement)) return false
    const groups = selector.split(',').map(s => s.trim()).filter(Boolean)
    if (groups.length > 1) return groups.some(g => matchSimple(el, g))
    const chain = selector.trim().split(/\s+/).filter(Boolean)
    if (!chain.length) return false
    if (!matchOne(el, chain[chain.length - 1])) return false
    let cur = el.parentElement
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      while (cur && !matchOne(cur, chain[i])) cur = cur.parentElement
      if (!cur) return false
      cur = cur.parentElement
    }
    return true
  }

  class FakeElement extends FakeNode {
    constructor(tagName = 'div', ownerDoc = null) {
      super(1)
      this.tagName = String(tagName).toUpperCase()
      this.ownerDocument = ownerDoc
      this.attrs = new Map()
      this.dataset = new Proxy({}, {
        get: (_, key) => this.getAttribute('data-' + String(key).replace(/[A-Z]/g, ch => '-' + ch.toLowerCase())) ?? undefined,
        set: (_, key, val) => {
          this.setAttribute('data-' + String(key).replace(/[A-Z]/g, ch => '-' + ch.toLowerCase()), String(val))
          return true
        },
        deleteProperty: (_, key) => {
          this.removeAttribute('data-' + String(key).replace(/[A-Z]/g, ch => '-' + ch.toLowerCase()))
          return true
        },
      })
      this.classList = new FakeClassList()
      this.childNodes = []
      this.children = []
      this.style = {}
      this.hidden = false
      this.id = ''
      this.title = ''
      this.type = ''
      this.disabled = false
      this.checked = false
      this.value = ''
      this.placeholder = ''
      this.autocomplete = ''
      this.spellcheck = false
      this.rows = 0
      this.maxLength = 0
      this.autofocus = false
      this.open = false
      this.modal = false
      this.onclick = null
      this.onsubmit = null
      this.oninput = null
      this.onchange = null
      this.rect = { left: 100, top: 100, right: 500, bottom: 400 }
      this.scrollCalls = 0
      this.focusCalls = []
    }
    get className() { return this.classList.toString() }
    set className(v) {
      const next = String(v || '').split(/\s+/).filter(Boolean)
      this.classList = new FakeClassList()
      this.classList.add(...next)
    }
    get textContent() {
      return this.childNodes.map(n => n.textContent).join('')
    }
    set textContent(v) {
      for (const n of this.childNodes) { n.parentNode = null; n.parentElement = null }
      this.childNodes = []
      this.children = []
      const s = v == null ? '' : String(v)
      if (s !== '') this.append(new FakeTextNode(s))
    }
    setAttribute(name, value) {
      const s = String(value)
      this.attrs.set(name, s)
      if (name === 'id') this.id = s
      else if (name === 'class') this.className = s
      else if (name === 'value' && this.tagName === 'INPUT') this.value = s
      else if (name === 'open') this.open = true
    }
    getAttribute(name) {
      if (name === 'id' && this.id) return this.id
      if (name === 'class' && this.className) return this.className
      if (name === 'open') return this.open ? '' : null
      return this.attrs.has(name) ? this.attrs.get(name) : null
    }
    removeAttribute(name) {
      this.attrs.delete(name)
      if (name === 'open') this.open = false
    }
    hasAttribute(name) { return this.getAttribute(name) !== null }
    append(...nodes) {
      for (const raw of nodes) {
        if (raw == null || raw === false) continue
        const node = typeof raw === 'string' ? new FakeTextNode(raw) : raw
        if (node.parentNode) node.remove()
        node.parentNode = this
        node.parentElement = this
        this.childNodes.push(node)
        if (node instanceof FakeElement) this.children.push(node)
      }
    }
    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const raw = nodes[i]
        if (raw == null || raw === false) continue
        const node = typeof raw === 'string' ? new FakeTextNode(raw) : raw
        if (node.parentNode) node.remove()
        node.parentNode = this
        node.parentElement = this
        this.childNodes.unshift(node)
        if (node instanceof FakeElement) this.children.unshift(node)
      }
    }
    replaceChildren(...nodes) {
      this.textContent = ''
      this.append(...nodes)
    }
    matches(selector) { return matchSimple(this, selector) }
    closest(selector) {
      let cur = this
      while (cur) {
        if (cur instanceof FakeElement && cur.matches(selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = node => {
        for (const child of node.children) {
          if (matchSimple(child, selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    getBoundingClientRect() { return this.rect }
    focus(opts) {
      this.focusCalls.push(opts ?? null)
      if (this.ownerDocument) this.ownerDocument.activeElement = this
    }
    scrollIntoView() { this.scrollCalls += 1 }
    click() {
      if (this.disabled) return
      const ev = new Event('click', { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'target', { value: this })
      this.dispatchEvent(ev)
      if (!ev.defaultPrevented && typeof this.onclick === 'function') this.onclick(ev)
    }
    dispatchEvent(event) {
      const ok = super.dispatchEvent(event)
      if (event.type === 'change' && typeof this.onchange === 'function') this.onchange(event)
      if (event.type === 'input' && typeof this.oninput === 'function') this.oninput(event)
      if (event.type === 'submit' && typeof this.onsubmit === 'function') this.onsubmit(event)
      if (event.type === 'click' && !event.defaultPrevented && this.parentElement && event.bubbles) {
        return ok
      }
      return ok
    }
  }

  class FakeButtonElement extends FakeElement {}
  class FakeInputElement extends FakeElement {}
  class FakeTextAreaElement extends FakeElement {}
  class FakeFormElement extends FakeElement {}
  class FakeDetailsElement extends FakeElement {}
  class FakeDialogElement extends FakeElement {
    showModal() { this.open = true; this.modal = true }
    close() {
      this.open = false
      this.modal = false
      this.dispatchEvent(new Event('close'))
    }
  }
  class FakeOptionElement extends FakeElement {
    get text() { return this.textContent }
    set text(v) { this.textContent = v }
  }
  class FakeSelectElement extends FakeElement {
    get options() { return this.children.filter(c => c.tagName === 'OPTION') }
  }
  class FakeSvgElement extends FakeElement {}

  function createElement(tag, doc) {
    const t = String(tag).toLowerCase()
    if (t === 'button') return new FakeButtonElement(t, doc)
    if (t === 'input') return new FakeInputElement(t, doc)
    if (t === 'textarea') return new FakeTextAreaElement(t, doc)
    if (t === 'select') return new FakeSelectElement(t, doc)
    if (t === 'option') return new FakeOptionElement(t, doc)
    if (t === 'form') return new FakeFormElement(t, doc)
    if (t === 'details') return new FakeDetailsElement(t, doc)
    if (t === 'dialog') return new FakeDialogElement(t, doc)
    return new FakeElement(t, doc)
  }

  class FakeDocument extends EventTarget {
    constructor() {
      super()
      this.activeElement = null
      this.documentElement = new FakeElement('html', this)
      this.body = new FakeElement('body', this)
    }
    createElement(tag) { return createElement(tag, this) }
    createElementNS(_ns, tag) {
      return tag === 'svg' ? new FakeSvgElement(tag, this) : new FakeElement(tag, this)
    }
    createTextNode(text) { return new FakeTextNode(text) }
    querySelectorAll(sel) {
      return [...this.documentElement.querySelectorAll(sel), ...this.body.querySelectorAll(sel)]
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
    getElementById(id) { return this.querySelector('#' + id) }
  }

  return {
    doc: new FakeDocument(),
    globals: {
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLButtonElement: FakeButtonElement,
      HTMLInputElement: FakeInputElement,
      HTMLTextAreaElement: FakeTextAreaElement,
      HTMLSelectElement: FakeSelectElement,
      HTMLOptionElement: FakeOptionElement,
      HTMLFormElement: FakeFormElement,
      HTMLDetailsElement: FakeDetailsElement,
      HTMLDialogElement: FakeDialogElement,
      SVGSVGElement: FakeSvgElement,
      Event,
      CustomEvent,
    },
  }
}

async function bundleCjs(relPath, extraExternal = [], define = {}) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relPath, uiDir))],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', ...extraExternal],
    define,
  })
  return result.outputFiles[0].text
}

function loadBundled(code, extraGlobals = {}) {
  const mod = { exports: {} }
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    require: id => {
      if (id === '../i18n.ts') return { onLocaleChange, syncLocale, t }
      if (id === 'react' || id === 'react-dom' || id === 'react-dom/client' || id === 'react/jsx-runtime') {
        return {
          createRoot: () => ({ render() {}, unmount() {} }),
          flushSync: fn => fn(),
          useSyncExternalStore: () => ({}),
          jsx: () => null,
          jsxs: () => null,
          Fragment: Symbol('Fragment'),
        }
      }
      throw new Error('Unexpected require: ' + id)
    },
    URL,
    Set,
    Map,
    Array,
    Object,
    Error,
    SyntaxError,
    JSON,
    Boolean,
    String,
    Number,
    Promise,
    Date,
    RegExp,
    AbortController,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    console,
    navigator: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 Macintosh' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    Audio: class {
      constructor(src) { this.src = src; this.paused = false }
      play() { return Promise.resolve() }
      pause() { this.paused = true }
    },
    ...extraGlobals,
  })
  vm.runInContext(code, ctx)
  return mod.exports
}

function findButtonsByText(root, label) {
  return root.querySelectorAll('button').filter(b => b.textContent === label)
}

function fireKey(doc, target, key, opts = {}) {
  const ev = new Event('keydown', { cancelable: true, bubbles: true })
  ev.key = key
  ev.code = opts.code ?? ''
  ev.metaKey = Boolean(opts.metaKey)
  ev.ctrlKey = Boolean(opts.ctrlKey)
  ev.altKey = Boolean(opts.altKey)
  ev.repeat = Boolean(opts.repeat)
  ev.isComposing = Boolean(opts.isComposing)
  ev.stopImmediatePropagation = () => { ev.__stopped = true }
  ev.composedPath = () => opts.path ?? [target]
  Object.defineProperty(ev, 'target', { value: target })
  doc.dispatchEvent(ev)
  return ev
}

test('cua/mcp 内联函数字符串化后无 TS 残留、无自由变量、无 innerHTML，并可独立解析执行', async () => {
  const entries = [
    ['petCuaRequest', petCuaRequest],
    ['mountCuaPanel', mountCuaPanel],
    ['petMcpRequest', petMcpRequest],
    ['mountMcpPanel', mountMcpPanel],
  ]
  for (const [name, fn] of entries) {
    const src = fn.toString()
    assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|localStorage|\beval\(|new Function/, name)
    assert.doesNotMatch(src, /\binterface\s+\w+|\bsatisfies\b|\bas\s+[A-Z]|:\s*(?:string|number|boolean|unknown|void)\b/, name + ' leaked TS syntax')
  }

  const cuaScript = `(${mountCuaPanel})(document.getElementById('cuaPage'), (${petCuaRequest})(${JSON.stringify(cuaRoutes)}))()`
  const mcpScript = `(${mountMcpPanel})(document.getElementById('mcpPage'), (${petMcpRequest})(${JSON.stringify(mcpRoutes)}))()`
  new vm.Script(cuaScript)
  new vm.Script(mcpScript)

  const envCua = createFakeDom()
  const cuaRoot = envCua.doc.createElement('main')
  cuaRoot.id = 'cuaPage'
  envCua.doc.body.append(cuaRoot)
  const cuaFetches = []
  vm.runInNewContext(cuaScript, {
    ...envCua.globals,
    document: envCua.doc,
    navigator: { clipboard: null },
    fetch: async (url, init) => {
      cuaFetches.push([init.method, url])
      return {
        json: async () => ({
          ok: true,
          scope: 'pet',
          config: { deliveryMode: 'background', binaryPath: '', scopes: { pet: { enabled: true, disabledTools: [] } } },
          binary: { found: true, path: '/opt/bin/cua-driver', source: 'path' },
          doctor: { ok: true, installed: true, version: '1.0.0', daemon: 'ready', accessibility: 'granted', screenRecording: 'granted' },
          toolGroups: [{ id: 'interaction', label: '交互', tools: ['click'] }],
          installCommand: 'brew install cua',
        }),
      }
    },
  })
  await flush(8)
  assert.deepEqual(cuaFetches, [['GET', ROUTES.cua]])
  assert.match(cuaRoot.textContent, /桌面操控（Cua）/)
  assert.match(cuaRoot.textContent, /v1\.0\.0/)

  const envMcp = createFakeDom()
  const mcpRoot = envMcp.doc.createElement('main')
  mcpRoot.id = 'mcpPage'
  envMcp.doc.body.append(mcpRoot)
  const mcpFetches = []
  vm.runInNewContext(mcpScript, {
    ...envMcp.globals,
    document: envMcp.doc,
    URL,
    fetch: async (url, init) => {
      mcpFetches.push([init.method, url])
      return {
        json: async () => ({
          ok: true,
          scope: 'work',
          servers: [{
            id: 's1', name: 'Demo', transport: 'http', enabled: true, google: false, shared: false,
            url: 'https://example.com/mcp', command: '', args: [], secretKeys: [], disabledTools: [],
          }],
          google: { clientId: '', hasSecret: false, signedIn: [] },
          presets: [],
          native: [],
        }),
      }
    },
  })
  await flush(8)
  assert.deepEqual(mcpFetches, [['GET', ROUTES.mcp]])
  assert.match(mcpRoot.textContent, /MCP 服务/)
  assert.match(mcpRoot.textContent, /Demo/)

  const blocked = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async url => { blocked.push(url); return { json: async () => ({ ok: true }) } }
  try {
    const cuaReq = petCuaRequest(cuaRoutes)
    const mcpReq = petMcpRequest(mcpRoutes)
    for (const op of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'unknown']) {
      assert.equal((await cuaReq(op, {})).ok, false)
      assert.equal((await mcpReq(op, {})).ok, false)
    }
    assert.deepEqual(blocked, [])
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('dialog 固定种子独立 oracle：仅当按下与松开均在模态对话框外部且左键无取消时关闭', async () => {
  const code = await bundleCjs('./dialog.ts')
  const env = createFakeDom()
  const { showDialog, dismissOnBackdrop } = loadBundled(code, { ...env.globals, document: env.doc })
  const rng = mulberry32(0xb6d1a106)
  const dialog = env.doc.createElement('dialog')
  const invoker = env.doc.createElement('button')
  const child = env.doc.createElement('div')
  dialog.append(child)
  dialog.rect = { left: 100, top: 80, right: 400, bottom: 320 }

  showDialog(dialog, null)
  assert.equal(dialog.open, true)
  dialog.close()
  showDialog(dialog, invoker)
  assert.equal(invoker.focusCalls.length, 1)
  assert.deepEqual({ ...invoker.focusCalls[0] }, { preventScroll: true })
  assert.equal(dialog.modal, true)

  let closes = 0
  let expectedCloses = 0
  let pressed = false
  const detach = dismissOnBackdrop(dialog, () => { closes += 1 })

  for (let step = 0; step < 600; step += 1) {
    const modal = rng() > 0.15
    dialog.open = modal
    dialog.modal = modal
    const kind = pick(rng, ['pointerdown', 'pointercancel', 'click'])
    const target = rng() > 0.25 ? dialog : child
    const button = pick(rng, [0, 0, 0, 1, 2])
    const clientX = pick(rng, [50, 99, 100, 250, 399, 400, 450])
    const clientY = pick(rng, [20, 79, 80, 200, 319, 320, 420])
    const outside = target === dialog && button === 0 && modal &&
      (clientX < 100 || clientX >= 400 || clientY < 80 || clientY >= 320)
    const ev = new Event(kind, { bubbles: true, cancelable: true })
    ev.button = button
    ev.clientX = clientX
    ev.clientY = clientY
    Object.defineProperty(ev, 'target', { value: target })
    dialog.dispatchEvent(ev)
    if (kind === 'pointerdown') pressed = outside
    else if (kind === 'pointercancel') pressed = false
    else {
      if (pressed && outside) expectedCloses += 1
      pressed = false
    }
    assert.equal(closes, expectedCloses, `step ${step}`)
  }

  detach()
  dialog.open = true
  dialog.modal = true
  for (const kind of ['pointerdown', 'click']) {
    const ev = new Event(kind)
    ev.button = 0
    ev.clientX = 0
    ev.clientY = 0
    Object.defineProperty(ev, 'target', { value: dialog })
    dialog.dispatchEvent(ev)
  }
  assert.equal(closes, expectedCloses)
})

test('settings/shell 固定种子属性测试：搜索/分组/别名/快捷键/Pet 名清洗/历史回归与独立 oracle 一致', async () => {
  const code = await bundleCjs('./settings/shell.ts', ['../i18n.ts'])
  const env = createFakeDom()
  const { createSettingsShell } = loadBundled(code, { ...env.globals, document: env.doc })
  const rng = mulberry32(0xb65e1101)

  const builtinIds = [
    'general', 'appearance', 'providers', 'storage',
    'companionFeatures', 'companionVoice', 'companionTransfer', 'companionMcp', 'companionCua',
    'chat', 'agentRoles', 'spellbook', 'memories', 'mcp', 'cua', 'quickDecision', 'worktrees',
  ]
  const dialog = env.doc.createElement('dialog')
  const entry = env.doc.createElement('button')
  const panes = new Map()
  const selectedEvents = []
  for (const id of [...builtinIds, 'extraA', 'extraB']) {
    const pane = env.doc.createElement('section')
    pane.dataset.panel = id
    pane.dataset.available = rng() > 0.2 ? 'true' : 'false'
    pane.addEventListener('settings-selected', ev => selectedEvents.push([id, ev.detail]))
    panes.set(id, pane)
    dialog.append(pane)
  }
  assert.equal(panes.has('companionSchedule'), false)
  env.doc.body.append(entry, dialog)

  const onSelectCalls = []
  const shell = createSettingsShell({
    dialog,
    entry,
    onSelect: (id, requested) => onSelectCalls.push([id, requested]),
    extraSections: [
      ['extraA', 'settings.section.general', 'alpha custom'],
      ['extraB', 'shared', 'settings.section.storage', 'beta shared'],
      ['general', 'settings.section.chat', 'duplicate ignored'],
    ],
  })

  const navButtons = dialog.querySelectorAll('nav button')
  const groupHeaders = dialog.querySelectorAll('nav small')
  const searchInput = dialog.querySelector('input')
  const noneNode = dialog.querySelector('.prefs-none')
  const dupBtn = navButtons.filter(b => b.dataset.setting === 'general')
  assert.equal(dupBtn.length, 1, '重复 extraSections ID 必须被忽略')
  assert.equal(navButtons.some(b => b.dataset.setting === 'monitor'), false, '监控不再是设置入口')

  // Historical commit invariants in search index.
  for (const [id, query] of [
    ['spellbook', 'poteto'],
    ['chat', 'settled session cleanup'],
    ['quickDecision', 'vulkan'],
    ['memories', 'saved memories'],
    ['storage', 'disk usage'],
  ]) {
    panes.get(id).dataset.available = 'true'
    shell.sync()
    searchInput.value = query
    searchInput.dispatchEvent(new Event('input'))
    const visibleIds = navButtons.filter(b => !b.hidden).map(b => b.dataset.setting)
    assert.ok(visibleIds.includes(id), `query "${query}" should match ${id}`)
  }

  // Model aliases route to providers.
  panes.get('providers').dataset.available = 'true'
  shell.sync()
  shell.open('models')
  assert.equal(shell.isOpen(), true)
  assert.equal(navButtons.find(b => b.dataset.setting === 'providers').getAttribute('aria-current'), 'page')
  selectedEvents.length = 0
  shell.open('textGenerators')
  assert.equal(selectedEvents.at(-1)?.[0], 'providers')

  // Pet name sanitization removes control chars and truncates to 32 chars.
  const dirtyName = '  鱼\u0000鱼\u001f' + 'a'.repeat(40) + '\u007f  '
  shell.setCompanionName(dirtyName)
  const expectedSanitized = ('鱼鱼' + 'a'.repeat(40)).slice(0, 32)
  assert.ok(groupHeaders.find(h => h.dataset.group === 'companion').textContent.includes(expectedSanitized))

  // Randomized sequence checking availability, group visibility, none banner, and escape/navigation.
  const queries = ['', '   ', 'MCP', 'cua', 'alpha', 'beta', 'zzz-no-match', '语言', 'memory', 'git']
  for (let step = 0; step < 300; step += 1) {
    const op = pick(rng, ['togglePane', 'search', 'open', 'arrow', 'enter', 'escape', 'close', 'slash'])
    if (op === 'togglePane') {
      const id = pick(rng, [...panes.keys()])
      panes.get(id).dataset.available = rng() > 0.35 ? 'true' : 'false'
      shell.sync()
    } else if (op === 'search') {
      searchInput.value = pick(rng, queries)
      searchInput.dispatchEvent(new Event('input'))
    } else if (op === 'open') {
      shell.open(pick(rng, [undefined, 'general', 'providers', 'models', 'textGenerators', 'extraA']))
    } else if (op === 'arrow' && shell.isOpen()) {
      fireKey(env.doc, searchInput, pick(rng, ['ArrowDown', 'ArrowUp']))
    } else if (op === 'enter' && shell.isOpen()) {
      fireKey(env.doc, searchInput, 'Enter')
    } else if (op === 'escape' && shell.isOpen()) {
      fireKey(env.doc, searchInput, 'Escape')
    } else if (op === 'slash' && shell.isOpen()) {
      const inInput = rng() > 0.5
      const node = inInput ? searchInput : dialog
      const ev = fireKey(env.doc, node, '/')
      assert.equal(ev.defaultPrevented, !inInput)
    } else {
      shell.close()
    }

    const anyAvailable = [...panes.values()].some(p => p.dataset.available === 'true')
    assert.equal(entry.hidden, !anyAvailable)
    if (!anyAvailable) assert.equal(shell.isOpen(), false)

    const visibleBtns = navButtons.filter(b => !b.hidden)
    assert.equal(noneNode.hidden, visibleBtns.length > 0)
    for (const header of groupHeaders) {
      const g = header.dataset.group
      const hasVisible = visibleBtns.some(b => b.dataset.group === g)
      assert.equal(header.hidden, !hasVisible)
    }
    if (shell.isOpen()) {
      const activeBtns = navButtons.filter(b => b.getAttribute('aria-current') === 'page')
      assert.equal(activeBtns.length, 1)
      const activeId = activeBtns[0].dataset.setting
      assert.equal(panes.get(activeId).dataset.available, 'true')
      assert.equal(panes.get(activeId).hidden, false)
    }
  }

  // Escape respects open details menu first.
  panes.get('general').dataset.available = 'true'
  shell.sync()
  shell.open('general')
  const details = env.doc.createElement('details')
  details.setAttribute('data-prefs-menu', '')
  details.open = true
  const summary = env.doc.createElement('summary')
  details.append(summary)
  dialog.children[0].append(details)
  searchInput.value = 'mcp'
  searchInput.dispatchEvent(new Event('input'))
  fireKey(env.doc, dialog, 'Escape')
  assert.equal(details.open, false)
  assert.equal(shell.isOpen(), true)
  assert.equal(searchInput.value, 'mcp')
  fireKey(env.doc, dialog, 'Escape')
  assert.equal(searchInput.value, '')
  assert.equal(shell.isOpen(), true)
  fireKey(env.doc, dialog, 'Escape')
  assert.equal(shell.isOpen(), false)

  // Locale change refreshes labels and keywords.
  syncLocale({ resolvedLocale: 'en' })
  assert.equal(searchInput.getAttribute('aria-label'), 'Search settings')
  syncLocale({ resolvedLocale: 'zh-CN' })
  assert.equal(onSelectCalls.length > 0, true)
})

test('cua-panel 固定种子操作序列：双端作用域、工具分组、未知分组兜底与并发锁', async () => {
  const code = await bundleCjs('./cua-panel.ts')
  const env = createFakeDom()
  const { mountCuaPanel } = loadBundled(code, { ...env.globals, document: env.doc })
  const rng = mulberry32(0xb6c0a202)

  let serverCfg = { deliveryMode: 'background', codexPolicy: 'auto', binaryPath: '', scopes: { pet: { enabled: false, disabledTools: [] }, work: { enabled: true, disabledTools: ['screenshot'] } } }
  let scope = 'work'
  let windows = false
  let pendingResolve = null
  const calls = []
  const request = async (op, input) => {
    calls.push([op, input])
    if (op === 'read') {
      return {
        ok: true,
        scope,
        windows,
        config: structuredClone(serverCfg),
        binary: { found: true, path: '/bin/cua', source: 'custom' },
        doctor: { ok: false, installed: true, version: '0.9.0', daemon: 'ready', accessibility: 'granted', screenRecording: 'denied' },
        toolGroups: [{ id: 'read', label: '读取', tools: ['tree'] }, { id: 'interaction', label: '交互', tools: ['click'] }],
        installCommand: windows ? 'https://example.invalid/win' : 'brew install cua',
      }
    }
    if (op === 'save') {
      if (pendingResolve) return new Promise(r => { pendingResolve = r })
      if (input.deliveryMode) serverCfg.deliveryMode = input.deliveryMode
      if (input.codexPolicy) serverCfg.codexPolicy = input.codexPolicy
      if ('binaryPath' in input) serverCfg.binaryPath = input.binaryPath
      if (input.scopes?.[scope]) serverCfg.scopes[scope] = { ...serverCfg.scopes[scope], ...input.scopes[scope] }
      return { ok: true, config: structuredClone(serverCfg) }
    }
    if (op === 'doctor') {
      return { ok: true, doctor: { ok: true, installed: true, version: '0.9.1', binaryPath: '/bin/cua', source: 'path', daemon: 'ready', accessibility: 'granted', screenRecording: 'granted' } }
    }
    if (op === 'grant') return { ok: true }
    if (op === 'tools') {
      return {
        ok: true,
        tools: [
          { name: 'tree', description: 'Read tree', group: 'read' },
          { name: 'mystery_tool', description: 'Unknown group', group: 'future_group' },
        ],
      }
    }
    return { ok: false, error: 'unexpected' }
  }

  const root = env.doc.createElement('div')
  const refresh = mountCuaPanel(root, request)
  refresh()
  await flush(8)
  assert.match(root.textContent, /Codex 防冲突策略/)
  assert.match(root.textContent, /工作台作用域/)

  for (let i = 0; i < 40; i += 1) {
    const act = pick(rng, ['doctor', 'grant', 'tools', 'toggleTool', 'savePath', 'reloadWin'])
    if (act === 'doctor') findButtonsByText(root, '重新检测')[0]?.click()
    else if (act === 'grant') findButtonsByText(root, '权限授权引导')[0]?.click()
    else if (act === 'tools') findButtonsByText(root, '加载工具列表')[0]?.click()
    else if (act === 'toggleTool') {
      const boxes = root.querySelectorAll('input').filter(n => n.type === 'checkbox' && n.getAttribute('aria-label')?.startsWith('启用工具 '))
      const b = pick(rng, boxes)
      if (b) { b.checked = !b.checked; b.dispatchEvent(new Event('change')) }
    } else if (act === 'savePath') {
      const input = root.querySelectorAll('input').find(n => n.type === 'text')
      if (input) { input.value = '  /usr/local/bin/cua-driver  '; findButtonsByText(root, '保存路径')[0]?.click() }
    } else {
      windows = !windows
      scope = windows ? 'pet' : 'work'
      refresh()
    }
    await flush(8)
    assert.equal(root.textContent.includes('undefined'), false)
  }

  // Ensure unknown tool group fell back into interaction bucket without dropping mystery_tool.
  scope = 'pet'
  refresh()
  await flush(8)
  assert.equal(root.textContent.includes('Codex 防冲突策略'), false)
  findButtonsByText(root, '加载工具列表')[0].click()
  await flush(8)
  assert.ok(root.textContent.includes('mystery_tool'))

  // Busy guard prevents overlapping saves.
  let resolveSave
  let slowSaves = 0
  const slowReq = async (op, input) => {
    if (op === 'read') return request(op, input)
    slowSaves += 1
    return new Promise(r => { resolveSave = () => r({ ok: true, config: structuredClone(serverCfg) }) })
  }
  const root2 = env.doc.createElement('div')
  mountCuaPanel(root2, slowReq)()
  await flush(12)
  findButtonsByText(root2, '保存路径')[0].click()
  findButtonsByText(root2, '保存路径')[0].click()
  assert.equal(findButtonsByText(root2, '保存路径')[0].disabled, true)
  assert.equal(slowSaves, 1)
  resolveSave()
  await flush(12)
  assert.equal(findButtonsByText(root2, '保存路径')[0].disabled, false)
})

test('mcp-panel 属性测试：畸形 URL 容错、环境变量校验、Google 授权门控与工具禁用集合等价', async () => {
  const code = await bundleCjs('./mcp-panel.ts')
  const env = createFakeDom()
  const { mountMcpPanel } = loadBundled(code, { ...env.globals, document: env.doc })
  const calls = []
  let servers = [
    { id: 'bad-url', name: 'BadHttp', transport: 'http', enabled: true, google: false, shared: false, url: 'not-a-valid-url', command: '', args: [], secretKeys: ['TOKEN'], disabledTools: ['t1', 't3'] },
    { id: 'google-gmail', name: 'Gmail', transport: 'http', enabled: true, google: true, shared: false, url: 'https://gmail.googleapis.com/mcp', command: '', args: [], secretKeys: [], disabledTools: [] },
  ]
  let failRead = false
  const request = async (op, input) => {
    calls.push([op, input])
    if (op === 'read') {
      if (failRead) throw new Error('read failed')
      return {
        ok: true,
        scope: 'work',
        servers,
        google: { clientId: 'cid.apps.googleusercontent.com', hasSecret: false, signedIn: ['google-gmail'] },
        presets: [{ id: 'google-gmail', name: 'Gmail' }, { id: 'google-drive', name: 'Drive' }],
        native: [{ name: 'codex-native', provider: 'codex', enabled: true }],
      }
    }
    if (op === 'tools') {
      return { ok: true, tools: [{ name: 't1', description: 'one' }, { name: 't2', description: 'two' }, { name: 't3', description: 'three' }] }
    }
    if (op === 'change' && input.action === 'tool') {
      const s = servers.find(r => r.id === input.id)
      const set = new Set(s.disabledTools)
      if (input.enabled) set.delete(input.name)
      else set.add(input.name)
      s.disabledTools = [...set]
      return { ok: true }
    }
    if (op === 'google') return { ok: true }
    throw 'raw-string-error'
  }

  const root = env.doc.createElement('div')
  const refresh = mountMcpPanel(root, request)
  await refresh()
  assert.match(root.textContent, /not-a-valid-url/)
  assert.match(root.textContent, /CLI 已配置的服务/)

  // Probe & expand tool toggles match disabledTools Set oracle.
  findButtonsByText(root, '连接测试')[0].click()
  await flush(8)
  const switches = root.querySelectorAll('button').filter(b => b.getAttribute('role') === 'switch')
  const t1 = switches.find(b => b.getAttribute('aria-label') === 't1')
  const t2 = switches.find(b => b.getAttribute('aria-label') === 't2')
  assert.equal(t1.getAttribute('aria-checked'), 'false')
  assert.equal(t2.getAttribute('aria-checked'), 'true')
  t1.click()
  await flush(20)
  assert.deepEqual(servers[0].disabledTools, ['t3'])

  // A failed reload must not resurrect the previous row when another probe succeeds.
  const rng = mulberry32(0xb6ac0123)
  for (let i = 0; i < 40; i++) {
    failRead = i === 0 || rng() < 0.6
    await refresh()
    if (failRead) assert.match(root.querySelector('.mc-note').textContent, /read failed/)
    else assert.equal(root.querySelectorAll('.mc-tools').length, 0)
    failRead = false
    pick(rng, findButtonsByText(root, '连接测试')).click()
    await flush(20)
    assert.equal(root.querySelectorAll('.mc-tools').length, 1)
    assert.equal(findButtonsByText(root, '连接测试').length, 1)
    const current = calls.at(-1)[1].id
    const expanded = root.querySelectorAll('.mc-item').filter(item => item.querySelector('.mc-tools'))
    assert.ok(expanded[0].textContent.includes(servers.find(row => row.id === current).name))
  }

  // Malformed JSON import surfaces friendly syntax message.
  findButtonsByText(root, '导入 JSON')[0].click()
  const form = root.querySelector('form')
  form.querySelector('textarea').value = '{bad-json'
  form.dispatchEvent(new Event('submit', { cancelable: true }))
  assert.match(root.querySelector('.mc-note').textContent, /JSON 格式有误/)

  // Invalid KEY=value line surfaces validation message.
  findButtonsByText(root, '＋ 添加服务')[0].click()
  const editForm = root.querySelector('form')
  editForm.querySelectorAll('input')[0].value = 'Demo'
  editForm.querySelectorAll('input')[1].value = '/bin/demo'
  editForm.querySelectorAll('textarea')[1].value = 'NO_EQUALS_SIGN'
  editForm.dispatchEvent(new Event('submit', { cancelable: true }))
  assert.match(root.querySelector('.mc-note').textContent, /KEY=value/)

  // Google preset buttons are disabled when clientSecret is missing.
  findButtonsByText(root, 'Google')[0].click()
  const svcBtns = root.querySelectorAll('button').filter(b => b.classList.contains('mc-google-svc'))
  assert.equal(svcBtns.every(b => b.disabled), true)
})

test('companion-panels 与 companion-sections：CAS、竞态令牌、语音检索 oracle、迁移状态与 SECTION_ID 防护', async () => {
  const panelsCode = await bundleCjs('./settings/companion-panels.ts')
  const sectionsCode = await bundleCjs('./settings/companion-sections.ts')
  const env = createFakeDom()
  const {
    mountCompanionLocaleCard,
    mountKeepAwakeCard,
    mountCompanionFeatures,
    mountCompanionVoice,
    mountCompanionTransfer,
    mountCompanionStorage,
  } = loadBundled(panelsCode, { ...env.globals, document: env.doc })
  const { createCompanionSections } = loadBundled(sectionsCode, { ...env.globals, document: env.doc })

  // Locale card + keep awake rollback on error.
  const localeHost = env.doc.createElement('div')
  let changed = null
  const localeCtrl = mountCompanionLocaleCard(localeHost, {
    http: async op => op === 'localeRead'
      ? { ok: true, data: { locale: 'en' } }
      : { ok: false, data: { error: 'boom' } },
  }, { onChanged: d => { changed = d } })
  await localeCtrl.load()
  const langSel = localeHost.querySelector('select')
  assert.equal(langSel.value, 'en')
  langSel.value = 'zh-CN'
  langSel.dispatchEvent(new Event('change'))
  await flush(8)
  assert.equal(changed, null)
  assert.equal(langSel.disabled, false)
  assert.match(localeHost.querySelector('.cp-error').textContent, /boom/)

  const awakeHost = env.doc.createElement('div')
  const awakeCtrl = mountKeepAwakeCard(awakeHost, {
    http: async op => op === 'preferencesRead'
      ? { ok: true, data: { ok: true, preferences: { preventIdleSleep: false } } }
      : Promise.reject(new Error('offline')),
  })
  await awakeCtrl.load()
  const awakeSw = awakeHost.querySelector('input')
  awakeSw.checked = true
  awakeSw.dispatchEvent(new Event('change'))
  await flush(8)
  assert.equal(awakeSw.checked, false)
  assert.equal(awakeSw.disabled, false)

  // Feature switches pass expectedRevision CAS header and reload on stale error.
  const featPane = env.doc.createElement('div')
  const featCalls = []
  let readCount = 0
  const featCtrl = mountCompanionFeatures(featPane, {
    http: async (op, input, extra) => {
      featCalls.push([op, input, extra])
      if (op === 'configRead') {
        readCount += 1
        return { ok: true, data: { ok: true, configRevision: 'rev-' + readCount, config: { diary: { enabled: true }, memory: { enabled: false } } } }
      }
      return { ok: false, data: { ok: false, error: { code: 'STALE_TARGET' } } }
    },
  }, { active: { diary: true, memory: true } })
  await featCtrl.load()
  const diarySw = featPane.querySelectorAll('input').find(i => i.dataset.companionSwitch === 'diary')
  diarySw.checked = false
  diarySw.dispatchEvent(new Event('change'))
  await flush(8)
  assert.deepEqual({ ...featCalls[1][2] }, { expectedRevision: 'rev-1' })
  assert.equal(readCount, 2)

  // Voice panel: stale catalog token ignored + cross-field search oracle + data:audio/wav preview.
  const voicePane = env.doc.createElement('div')
  const catalogResolvers = []
  const synthInputs = []
  const voiceCtrl = mountCompanionVoice(voicePane, {
    http: async (op, input) => {
      if (op === 'voiceSettingsRead') {
        return { ok: true, data: { ok: true, data: { tts: { providerId: 'aliyun-qwen-tts', modelId: 'qwen-audio-3.1-tts-flash', region: 'cn-beijing', workspaceId: 'llm-1234', voiceId: 'v1', rate: 0 }, credentialConfigured: true } } }
      }
      if (op === 'voiceCapabilities') return { ok: true, data: { ok: true, synthesis: { voices: [] } } }
      if (op === 'voiceCredentialsRead') {
        return { ok: true, data: { ok: true, data: { regions: { 'cn-beijing': { configured: true, source: 'local' }, 'ap-southeast-1': { configured: false, source: null } } } } }
      }
      if (op === 'voicePreview') {
        return new Promise(resolve => catalogResolvers.push(resolve))
      }
      return { ok: true, data: { ok: true, data: { tts: input.tts } } }
    },
    voiceSynthesize: async input => {
      synthInputs.push(input)
      return { ok: true, wavBase64: 'UklGRg==' }
    },
  })
  const loadP = voiceCtrl.load()
  await flush(4)
  // Trigger a second catalog fetch before the first resolves.
  findButtonsByText(voicePane, '刷新音色')[0].click()
  await flush(2)
  catalogResolvers[1]({
    ok: true,
    data: {
      ok: true,
      data: {
        voices: [
          { voiceId: 'v-new', name: '晴风', language: 'zh-CN', description: 'Warm calm' },
          { voiceId: 'v-en', name: 'Breeze', language: 'en', description: 'Bright studio' },
        ],
      },
    },
  })
  await flush(4)
  catalogResolvers[0]({
    ok: true,
    data: { ok: true, data: { voices: [{ voiceId: 'v-stale', name: 'StaleVoice', language: 'zh', description: 'old' }] } },
  })
  await loadP
  await flush(4)
  assert.ok(voicePane.textContent.includes('晴风'))
  assert.equal(voicePane.textContent.includes('StaleVoice'), false)
  const searchEl = voicePane.querySelectorAll('input').find(i => i.type === 'search')
  searchEl.value = 'zh-cn warm'
  searchEl.dispatchEvent(new Event('input'))
  assert.ok(voicePane.textContent.includes('晴风'))
  assert.equal(voicePane.textContent.includes('Breeze'), false)
  const previewArea = voicePane.querySelector('textarea')
  previewArea.value = '你好'
  previewArea.dispatchEvent(new Event('input'))
  voicePane.querySelectorAll('button').find(b => b.dataset.companionVoicePreview === 'button').click()
  await flush(6)
  assert.equal(synthInputs.length, 1)
  voiceCtrl.stopPreview()

  // Transfer panel: stale statusToken ignored + import disabled without picker.
  const transferPane = env.doc.createElement('div')
  const statusResolvers = []
  const transferCtrl = mountCompanionTransfer(transferPane, {
    http: async op => {
      if (op === 'migrationStatus') return new Promise(r => statusResolvers.push(r))
      if (op === 'migrationExport') return { ok: true, data: { ok: true, data: { exportId: 'exp-1', bytes: 123, sections: { memory: 2 }, warnings: ['browser-profile-excluded'] } } }
      return { ok: true, data: { ok: true } }
    },
  })
  assert.equal(findButtonsByText(transferPane, '导入资料（.fishpack）')[0].disabled, true)
  const p1 = transferCtrl.load()
  const p2 = transferCtrl.load()
  statusResolvers[1]({ ok: true, data: { ok: true, data: { state: 'ready' } } })
  await p2
  statusResolvers[0]({ ok: false, data: { error: 'stale' } })
  await p1
  assert.match(transferPane.textContent, /已就绪|待替换/)
  findButtonsByText(transferPane, '导出资料')[0].click()
  await flush(6)
  assert.match(transferPane.textContent, /导出包已就绪/)
  assert.match(transferPane.textContent, /浏览器运行资料未包含/)

  // Storage panel SECTION_ID guard checks availability and rejects unsafe selectors.
  const storageDialog = env.doc.createElement('dialog')
  const storagePane = env.doc.createElement('section')
  storagePane.dataset.panel = 'storage'
  storagePane.dataset.available = 'true'
  storageDialog.append(storagePane)
  const storageCtrl = mountCompanionStorage(storagePane, { http: async () => ({ ok: true, data: { ok: true } }) })
  storageCtrl.load()
  storageCtrl.hide()

  // Companion sections never create companionSchedule and dispatch select/stopPreview safely.
  const sDialog = env.doc.createElement('dialog')
  const sections = createCompanionSections(sDialog, { http: async () => ({ ok: true, data: { ok: true } }) }, {
    mcpRequest: async () => ({ ok: true, servers: [], google: { clientId: '', hasSecret: false, signedIn: [] }, presets: [], native: [] }),
    cuaRequest: async () => ({ ok: true, scope: 'pet', config: { scopes: {} }, toolGroups: [] }),
    createMissing: true,
  })
  sections.sync({ diary: true, voice: true, mcp: true, cua: true, schedule: true })
  assert.equal(sDialog.querySelector('[data-panel="companionSchedule"]'), null)
  assert.equal(sDialog.querySelector('[data-panel="companionFeatures"]')?.dataset.available, 'true')
  assert.equal(sDialog.querySelector('[data-panel="companionMcp"]')?.dataset.available, 'true')
  assert.equal(sDialog.querySelector('[data-panel="companionCua"]')?.dataset.available, 'true')
  sections.stopPreview()
})

test('companion-client createHttpApi 拒绝原型属性越权、校验 UUIDv4 与 SSE 音频限额', async () => {
  const src = readFileSync(new URL('./settings/companion-client.ts', uiDir), 'utf8')
  const slice = src.slice(src.indexOf('function createHttpApi()'), src.indexOf('function readMeta('))
  let fetchMode = 'ok'
  const seen = []
  let cancelCalls = 0
  const makeReader = (chunks) => {
    let idx = 0
    return {
      getReader: () => ({
        read: async () => idx < chunks.length ? { done: false, value: chunks[idx++] } : { done: true },
        cancel: async () => { cancelCalls += 1 },
      }),
    }
  }
  const api = vm.runInNewContext(
    `${stripTypeScriptTypes(slice)}\ncreateHttpApi()`,
    {
      companionSettingsRoutes,
      ROUTES,
      LIMITS,
      TextDecoder,
      Uint8Array,
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      btoa: s => Buffer.from(s, 'binary').toString('base64'),
      fetch: async (url, init) => {
        seen.push([init.method, url, init.headers])
        if (fetchMode === 'sse-ok') {
          const payload = Buffer.from('RIFF').toString('base64')
          return {
            ok: true,
            status: 200,
            headers: { get: k => k.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null },
            body: makeReader([
              Buffer.from(`data: {"type":"audio","format":{"codec":"wav"},"data":"${payload}"}\r\n\r\n`),
              Buffer.from('data: {bad-json\n\n'),
            ]),
          }
        }
        if (fetchMode === 'sse-tail-no-blank') {
          const payload = Buffer.from('RIFF').toString('base64')
          return {
            ok: true,
            status: 200,
            body: makeReader([
              Buffer.from(`data: {"type":"audio","format":{"codec":"wav"},"data":"${payload}"}`),
            ]),
          }
        }
        if (fetchMode === 'sse-non-sse-200') {
          return {
            ok: true,
            status: 200,
            headers: { get: k => k.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null },
            body: makeReader([]),
            json: async () => ({ ok: false, error: { code: 'TTS_INVALID_RESPONSE', requestId: 'req-non-sse' } }),
          }
        }
        if (fetchMode === 'sse-pcm-only') {
          const payload = Buffer.from('1234').toString('base64')
          return {
            ok: true,
            status: 200,
            body: makeReader([
              Buffer.from(`data: {"type":"audio","format":{"codec":"pcm_s16le"},"data":"${payload}"}\n\n`),
            ]),
          }
        }
        if (fetchMode === 'sse-empty') {
          return {
            ok: true,
            status: 200,
            body: makeReader([Buffer.from('data: {"type":"complete","receipt":{}}\n\n')]),
          }
        }
        if (fetchMode === 'sse-bad-audio') {
          return {
            ok: true,
            status: 200,
            body: makeReader([
              Buffer.from('data: {"type":"audio","format":{"codec":"wav"},"data":"not-base64!!!"}\n\n'),
            ]),
          }
        }
        if (fetchMode === 'sse-error-safe') {
          return {
            ok: true,
            status: 200,
            body: makeReader([
              Buffer.from('data: {"type":"error","code":"TTS_INVALID_RESPONSE","requestId":"req-sse-1"}\n\n'),
            ]),
          }
        }
        if (fetchMode === 'sse-error-unsafe') {
          return {
            ok: true,
            status: 200,
            body: makeReader([
              Buffer.from('data: {"type":"error","code":"sk-secret-raw error","requestId":"bad id!"}\n\n'),
            ]),
          }
        }
        if (fetchMode === 'sse-huge') {
          const huge = Buffer.alloc(LIMITS.voiceWavBytes + 1).toString('base64')
          return {
            ok: true,
            status: 200,
            body: makeReader([
              Buffer.from(`data: {"type":"audio","format":{"codec":"wav"},"data":"${huge}"}\n\n`),
            ]),
          }
        }
        if (fetchMode === 'fetch-network') {
          throw new TypeError('Failed to fetch secret-endpoint')
        }
        if (fetchMode === 'fetch-abort') {
          const abortErr = new Error('aborted')
          abortErr.name = 'AbortError'
          throw abortErr
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      },
    },
  )

  for (const op of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'scheduleRead', 'state']) {
    await assert.rejects(() => api.http(op, {}), /Invalid settings operation/)
  }
  for (const bad of ['str', 42, [], { id: 'not-uuid' }, { id: 'cc661e24-d91c-469f-aecc-03475b704806', extra: 1 }]) {
    await assert.rejects(() => api.http('migrationStatus', bad), /Invalid migration id/)
  }
  assert.equal(seen.length, 0)

  const id = 'cc661e24-d91c-469f-aecc-03475b704806'
  await api.http('migrationStatus', { id })
  await api.http('configWrite', { diary: { enabled: false } }, { expectedRevision: 'rev-x' })
  assert.equal(seen[0][1], `${ROUTES.migrationStatus}?id=${id}`)
  assert.equal(seen[1][2]['x-config-revision'], 'rev-x')

  fetchMode = 'sse-ok'
  const okAudio = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(okAudio.ok, true)
  assert.equal(okAudio.wavBase64, Buffer.from('RIFF').toString('base64'))

  fetchMode = 'sse-tail-no-blank'
  const tailAudio = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(tailAudio.ok, true)
  assert.equal(tailAudio.wavBase64, Buffer.from('RIFF').toString('base64'))

  fetchMode = 'sse-non-sse-200'
  const nonSse = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(nonSse.ok, false)
  assert.equal(nonSse.status, 200)
  assert.equal(nonSse.data?.error?.code, 'TTS_INVALID_RESPONSE')

  fetchMode = 'sse-pcm-only'
  const pcmOnly = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(pcmOnly.ok, false)
  assert.equal(pcmOnly.error, 'TTS_FORMAT_UNSUPPORTED')

  fetchMode = 'sse-empty'
  const emptySse = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(emptySse.ok, false)
  assert.equal(emptySse.error, 'TTS_EMPTY_AUDIO')

  fetchMode = 'sse-bad-audio'
  const badAudio = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(badAudio.ok, false)
  assert.equal(badAudio.error, 'TTS_INVALID_AUDIO')

  fetchMode = 'sse-error-safe'
  const safeErr = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(safeErr.ok, false)
  assert.equal(safeErr.error, 'TTS_INVALID_RESPONSE')
  assert.equal(safeErr.data?.error?.requestId, 'req-sse-1')

  fetchMode = 'sse-error-unsafe'
  const unsafeErr = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(unsafeErr.ok, false)
  assert.equal(unsafeErr.error, 'TTS_FAILED')
  assert.equal(JSON.stringify(unsafeErr).includes('sk-secret-raw'), false)
  assert.equal(unsafeErr.data, undefined)

  fetchMode = 'sse-huge'
  const tooBig = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(tooBig.ok, false)
  assert.equal(tooBig.status, 413)
  assert.equal(tooBig.error, 'TTS_LIMIT_EXCEEDED')
  assert.equal(cancelCalls, 1)

  fetchMode = 'fetch-network'
  const netErr = await api.voiceSynthesize({ text: 'hi' })
  assert.equal(netErr.ok, false)
  assert.equal(netErr.status, 0)
  assert.equal(netErr.error, 'TTS_NETWORK_ERROR')
  assert.equal(JSON.stringify(netErr).includes('secret-endpoint'), false)

  fetchMode = 'fetch-abort'
  await assert.rejects(() => api.voiceSynthesize({ text: 'hi' }), err => err?.name === 'AbortError')
})

test('mountOwnerAvatarCard 与 encodeOwnerAvatarFile：无障碍、预设模型属性测试与竞态', async () => {
  const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const BAD = 'data:image/svg+xml;base64,PHN2Zz4='
  const [FAIL, BIG, INV] = ['保存头像失败，已保留原头像。', '图片过大，请换一张更小的图片。', '请选择有效的 PNG、JPEG 或 WebP 图片。']
  const [KEEP, REQ, okP] = [Symbol('keep'), Symbol('req'), p => ({ ok: true, data: { ok: true, preferences: p } })]
  const [ids, map] = [[...DESKTOP.ownerAvatar.presetIds], readDefaultOwnerAvatarPresets()]
  const bySrc = new Map(ids.map(id => [map[id], id]))
  const env = createFakeDom()
  const bundled = await bundleCjs('./settings/companion-panels.ts', ['../i18n.ts'], ownerAvatarPresetsDefine())
  const { mountOwnerAvatarCard, encodeOwnerAvatarFile } = loadBundled(bundled, { ...env.globals, document: env.doc })
  const bf = s => ({ size: s.length, arrayBuffer: async () => new TextEncoder().encode(s).buffer })
  const over = { size: DESKTOP.ownerAvatar.maxInputBytes + 1, arrayBuffer: async () => new ArrayBuffer(8) }
  for (const [f, re] of [
    [{ size: 0, arrayBuffer: async () => new ArrayBuffer(0) }, /invalid/],
    [over, /too_large/],
    [bf('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), /invalid/],
    [bf('hello world'), /invalid/],
  ]) await assert.rejects(() => encodeOwnerAvatarFile(f), re)
  const W = [
    ['echo', p => okP({ ownerAvatar: p.ownerAvatar }), REQ, ''],
    ['alt', () => okP({ ownerAvatar: PNG_B }), PNG_B, ''],
    ['null', () => okP({ ownerAvatar: null }), null, ''],
    ['missing', () => okP({}), KEEP, FAIL],
    ['bad', () => okP({ ownerAvatar: BAD }), KEEP, FAIL],
    ['413', () => ({ ok: false, status: 413, data: { ok: false, error: 'owner-avatar-too-large' } }), KEEP, BIG],
    ['inv', () => ({ ok: false, status: 400, data: { ok: false, error: 'invalid-owner-avatar' } }), KEEP, INV],
    ['disk', () => ({ ok: false, status: 500, data: { ok: false, error: 'disk-error' } }), KEEP, 'disk-error'],
    ['throw', () => Promise.reject(new Error('offline')), KEEP, FAIL],
  ]
  const R = [
    ['null', () => okP({ ownerAvatar: null }), null, ''],
    ['missing', () => okP({}), null, ''],
    ['bad', () => okP({ ownerAvatar: BAD }), null, ''],
    ['png', () => okP({ ownerAvatar: PNG_A }), PNG_A, ''],
    ['preset', () => okP({ ownerAvatar: map.seal }), map.seal, ''],
    ['fail', () => ({ ok: false, status: 500, data: { ok: false, error: 'read-boom' } }), KEEP, 'read-boom'],
    ['throw', () => Promise.reject(new Error('offline')), KEEP, '读取头像设置失败。'],
  ]
  const mkM = () => ({ saved: null, busy: false, err: '', note: '', writes: [], changed: [], reads: 0 })
  const mount = (defEnc = false) => {
    const host = env.doc.createElement('div')
    const st = { reads: 0, writes: [], changed: [], read: () => okP({}), write: W[0][1], encode: async () => PNG_A }
    const q = s => host.querySelector(s)
    const ctrl = mountOwnerAvatarCard(host, {
      http: async (op, p) => (op === 'preferencesRead' ? (st.reads += 1, st.read()) : (st.writes.push(p), st.write(p))),
    }, { onChanged: v => st.changed.push(v), ...(defEnc ? {} : { encodeFile: f => st.encode(f) }) })
    const btns = q('#ownerAvatarPresets').querySelectorAll('.cp-owner-avatar-preset')
    const byId = id => btns.find(b => b.dataset.ownerAvatarPreset === id)
    const check = (m, ctx) => {
      const [want, choose] = [bySrc.get(m.saved) ?? null, m.saved ? '更换图片' : '选择图片']
      const icon = q('#ownerAvatarGroup .cp-owner-avatar-preview').childNodes[0]
      assert.deepEqual(m.saved ? [icon.tagName, icon.src] : [icon.tagName], m.saved ? ['IMG', m.saved] : ['SVG'], ctx)
      assert.deepEqual(btns.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.ownerAvatarPreset), want ? [want] : [], ctx)
      assert.ok(btns.every(b => b.classList.contains('is-selected') === (b.dataset.ownerAvatarPreset === want) && b.disabled === m.busy), ctx)
      assert.deepEqual([q('#ownerAvatarChoose').textContent, q('#ownerAvatarInput').getAttribute('aria-label'), q('#ownerAvatarChoose').disabled, q('#ownerAvatarInput').disabled, q('#ownerAvatarReset').disabled], [choose, choose, m.busy, m.busy, m.busy || !m.saved], ctx)
      assert.deepEqual([q('.cp-error').hidden, q('.cp-note').hidden, q('.cp-error').textContent, q('.cp-note').textContent], [!m.err, !m.note, m.err, m.note], ctx)
      assert.deepEqual([st.writes.map(w => ({ ...w })), st.changed, st.reads], [m.writes, m.changed, m.reads], ctx)
    }
    const send = async (files, fn) => {
      if (fn) st.encode = fn
      q('#ownerAvatarInput').files = files
      q('#ownerAvatarInput').dispatchEvent(new Event('change'))
      await flush(10)
    }
    return { ctrl, st, q, btns, byId, check, send }
  }
  const reopen = async (stored, want, ctx) => {
    const r = mount()
    r.st.read = () => okP(stored === undefined ? {} : { ownerAvatar: stored })
    await r.ctrl.load()
    r.check({ ...mkM(), reads: 1, saved: want }, ctx)
  }
  const def = mount(true)
  await def.send([over])
  def.check({ ...mkM(), err: BIG }, 'default-encoder-too-large')
  const c = mount()
  assert.deepEqual([ids.length, bySrc.size, c.btns.map(b => b.dataset.ownerAvatarPreset)], [9, 9, ids])
  assert.deepEqual([c.q('#ownerAvatarPresets').getAttribute('role'), c.q('#ownerAvatarPresets').getAttribute('aria-labelledby')], ['group', 'ownerAvatarPresetsLabel'])
  for (const id of ids) {
    const url = `data:image/webp;base64,${readFileSync(new URL(`../../../../${DESKTOP.ownerAvatar.presetDir}/${id}.webp`, import.meta.url)).toString('base64')}`
    const btn = c.byId(id)
    assert.equal(validateOwnerAvatarDataUrl(url), url)
    assert.deepEqual([btn.querySelector('img').src, btn.getAttribute('aria-pressed')], [url, 'false'])
    assert.match(btn.getAttribute('aria-label'), /^使用默认头像：.+/)
  }
  syncLocale({ resolvedLocale: 'en' })
  try {
    assert.deepEqual([c.q('#ownerAvatarPresetsLabel').textContent, c.byId('tabby').getAttribute('aria-label'), c.byId('capybara').title], ['Default avatars', 'Use default avatar: Tabby cat', 'Capybara'])
  } finally { syncLocale({ resolvedLocale: 'zh-CN' }) }
  assert.deepEqual([c.q('#ownerAvatarPresetsLabel').textContent, c.byId('tabby').getAttribute('aria-label')], ['默认头像', '使用默认头像：狸花猫'])
  const runOn = (ui, m) => {
    let server = null
    const wire = wc => async p => {
      const r = await wc[1](p)
      if (wc[2] !== KEEP) server = wc[2] === REQ ? p.ownerAvatar : wc[2]
      return r
    }
    const apply = (req, [, , next, err]) => {
      m.writes.push({ ownerAvatar: req })
      if (next === KEEP) return Object.assign(m, { err, note: '' })
      m.changed.push(next === REQ ? req : next)
      return Object.assign(m, { saved: m.changed.at(-1), err: '', note: m.changed.at(-1) ? '已更新我的头像。' : '已恢复默认头像。' })
    }
    const write = async (target, wc, act) => {
      ui.st.write = wire(wc)
      await act()
      await flush(10)
      apply(target, wc)
    }
    const run = async (op, arg, wc, ctx) => {
      if (op === 'pick') {
        const [target, el] = arg ? [map[arg], ui.byId(arg)] : [null, ui.q('#ownerAvatarReset')]
        if (arg ? m.saved !== target : m.saved) await write(target, wc, () => el.click())
        else await (el.click(), flush(8))
      } else if (op === 'upload') {
        if (arg === 'cancel') await ui.send([])
        else if (arg === 'err' || arg === 'bad') {
          await ui.send([{ size: 64 }], arg === 'err' ? async () => { throw new Error('bad') } : async () => BAD)
          Object.assign(m, { err: INV, note: '' })
        } else await write(arg, wc, () => ui.send([{ size: 128 }], async () => arg))
      } else if (op === 'load') {
        m.reads += 1
        ui.st.read = arg[1]
        await ui.ctrl.load()
        Object.assign(m, { err: arg[3], note: '', ...(arg[2] === KEEP ? {} : { saved: arg[2] }) })
      } else if (op === 'late' || op === 'busy') {
        const gate = Promise.withResolvers()
        if (op === 'late') {
          m.reads += 1
          ui.st.read = () => gate.promise
          const stale = ui.ctrl.load()
          await flush(2)
          await write(map[arg], wc, () => ui.byId(arg).click())
          gate.resolve(okP({ ownerAvatar: m.saved === PNG_A ? PNG_B : PNG_A }))
          await stale
        } else {
          ui.st.write = () => gate.promise
          ui.byId(arg).click()
          await flush(2)
          ui.check({ ...m, busy: true, err: '', note: '', writes: [...m.writes, { ownerAvatar: map[arg] }] }, `${ctx}-busy`)
          for (const fn of [() => ui.ctrl.load(), () => ui.byId(ids[0]).click(), () => ui.q('#ownerAvatarReset').click()]) fn()
          gate.resolve(wire(wc)({ ownerAvatar: map[arg] }))
          await flush(10)
          apply(map[arg], wc)
        }
      } else return reopen(server, server, ctx)
      ui.check(m, ctx)
    }
    return { run, server: () => server }
  }
  const tour = runOn(c, mkM())
  for (const [op, arg, wc, tag] of [
    ['load', R[0], W[0], 'init'], ['pick', 'tabby', W[0], 'regress-tabby'], ['pick', 'penguin', W[3], 'regress-missing-keeps-tabby'],
    ...ids.flatMap(id => [['pick', id, W[0], id], ['pick', id, W[0], `rep-${id}`]]), ['pick', null, W[0], 'tour-reset'],
  ]) await tour.run(op, arg, wc, tag)
  for (const [s, want, tag] of [...ids.map(id => [map[id], map[id], id]), [null, null, 'null'], [undefined, null, 'missing'], [PNG_A, PNG_A, 'custom'], [BAD, null, 'bad']]) await reopen(s, want, `reopen-${tag}`)
  for (const seed of [0xb6a0a701, 0xb6a0a702, 0xb6a0a703, 0xb6a0a704, 0xb6a0a705, 0xb6a0a706]) {
    const [rng, trace, m, ui] = [mulberry32(seed), [], mkM(), mount()]
    const r = runOn(ui, m)
    for (let step = 0; step < 36; step += 1) {
      const [raw, wc, cur] = [pick(rng, ['pick', 'pick', 'upload', 'reset', 'load', 'late', 'busy', 'reopen']), pick(rng, W), bySrc.get(m.saved)]
      const alt = () => pick(rng, ids.filter(x => map[x] !== m.saved))
      const arg = {
        pick: () => (cur && rng() < 0.35 ? cur : pick(rng, ids)),
        upload: () => pick(rng, ['cancel', 'err', 'bad', PNG_A, PNG_B, map[pick(rng, ids)]]),
        load: () => pick(rng, R), late: alt, busy: alt,
      }[raw]?.() ?? null
      trace.push([raw, Array.isArray(arg) ? arg[0] : (typeof arg === 'string' && arg.startsWith('data:') ? 'img' : arg), wc[0]])
      await r.run(raw === 'reset' ? 'pick' : raw, arg, wc, `seed=0x${seed.toString(16)} step=${step} trace=${JSON.stringify(trace)}`)
    }
    await reopen(r.server(), r.server(), `seed=0x${seed.toString(16)}-final`)
  }
})
test('readDefaultOwnerAvatarPresets 按目录隔离缓存、感知文件更新并拒绝坏素材', async t => {
  const repoDir = fileURLToPath(new URL(`../../../../${DESKTOP.ownerAvatar.presetDir}`, import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'cf-owner-avatars-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [dirA, dirB, seal] = [join(root, 'a'), join(root, 'b'), join(root, 'a', 'seal.webp')]
  for (const dir of [dirA, dirB]) cpSync(repoDir, dir, { recursive: true })
  const [read, orig] = [(d, refresh) => readDefaultOwnerAvatarPresets({ presetsDir: d, refresh }), readFileSync(join(repoDir, 'seal.webp'))]
  const writeSeal = (buf, ms) => {
    rmSync(seal, { force: true })
    writeFileSync(seal, buf)
    utimesSync(seal, new Date(Date.now() + ms), new Date(Date.now() + ms))
  }
  const [repo, a1, b1] = [readDefaultOwnerAvatarPresets(), read(dirA), read(dirB)]
  assert.ok(Object.isFrozen(repo) && readDefaultOwnerAvatarPresets() === repo && a1 !== repo && a1 !== b1 && read(dirA) === a1)
  writeSeal(readFileSync(join(dirA, 'tabby.webp')), 5000)
  const a2 = read(dirA)
  assert.ok(a2 !== a1 && a2.seal === a2.tabby && read(dirB) === b1 && b1.seal !== b1.tabby)
  const b2 = read(dirB, true)
  assert.ok(b2 !== b1 && read(dirB) === b2)
  for (const [fn, re] of [
    [() => writeFileSync(seal, Buffer.from('not-a-webp')), /格式无效/],
    [() => writeFileSync(seal, Buffer.alloc(0)), /大小无效/],
    [() => writeFileSync(seal, Buffer.alloc(DESKTOP.ownerAvatar.maxBytes + 1, 0x52)), /大小无效/],
    [() => rmSync(seal), /missing-file/],
    [() => symlinkSync(join(dirA, 'tabby.webp'), seal), /symlink/],
  ]) {
    fn()
    assert.throws(() => read(dirA), re)
  }
  writeSeal(orig, 10000)
  assert.ok(read(dirA).seal === repo.seal && read(dirA) === read(dirA) && read(dirB) === b2)
  const env = createFakeDom()
  const def = { __OWNER_AVATAR_PRESETS__: JSON.stringify({ tabby: 'data:image/svg+xml;base64,PHN2Zz4=', constructor: repo.tabby }) }
  const { mountOwnerAvatarCard } = loadBundled(await bundleCjs('./settings/companion-panels.ts', [], def), { ...env.globals, document: env.doc })
  const host = env.doc.createElement('div')
  mountOwnerAvatarCard(host, { http: async () => ({ ok: true, data: { ok: true, preferences: {} } }) })
  assert.ok(host.querySelector('#ownerAvatarPresets') === null && host.querySelector('#ownerAvatarChoose').tagName === 'BUTTON')
})

test('mountCompanionVoice 百炼 API Key：地域隔离、不泄密、重绘保留、竞态保护、测试连接验证与系统语音分支', async () => {
  const panelsCode = await bundleCjs('./settings/companion-panels.ts', ['../i18n.ts'])
  const env = createFakeDom()
  const audioInstances = []
  let nextPlayReject = false
  class ControlledAudio {
    constructor(src) {
      this.src = src
      this.paused = false
      this.onended = null
      this.onerror = null
      audioInstances.push(this)
    }
    play() {
      if (nextPlayReject) {
        nextPlayReject = false
        return Promise.reject(new Error('autoplay-blocked'))
      }
      return Promise.resolve()
    }
    pause() { this.paused = true }
  }
  const { mountCompanionVoice } = loadBundled(panelsCode, {
    ...env.globals,
    document: env.doc,
    Audio: ControlledAudio,
  })
  const qCred = (root, name) => root.querySelector(`[data-companion-voice-credential="${name}"]`)
  const qPrev = (root, name) => root.querySelector(`[data-companion-voice-preview="${name}"]`)
  const findSelectByOptions = (root, optValue) =>
    root.querySelectorAll('select').find(sel => sel.options.some(o => o.value === optValue))
  const findWorkspaceInput = root =>
    root.querySelectorAll('input').find(i => i.placeholder === '例如：llm-xxxxxx')
  const findVoiceIdInput = root =>
    root.querySelectorAll('input').find(i => i.maxLength === 200)
  const setInput = (el, val) => {
    el.value = val
    el.dispatchEvent(new Event('input'))
  }
  const setSelect = (el, val) => {
    el.value = val
    el.dispatchEvent(new Event('change'))
  }

  // 1) Configured (local/env) vs verified, draft preservation, save clears, failures keep & never leak, region switch clears, no redundant reads.
  const pane = env.doc.createElement('div')
  const httpCalls = []
  const synthCalls = []
  const credentialReads = []
  let savedTts = {
    providerId: 'aliyun-qwen-tts',
    modelId: 'qwen-audio-3.1-tts-flash',
    region: 'cn-beijing',
    workspaceId: 'llm-beijing',
    voiceId: 'longanhuan_v3.1',
    rate: 0,
    credentialRef: 'DASHSCOPE_API_KEY',
  }
  let regionState = {
    'cn-beijing': { configured: true, source: 'environment' },
    'ap-southeast-1': { configured: false, source: null },
  }
  let nextWrite = null
  let nextSynth = async () => ({ ok: true, wavBase64: 'UklGRg==' })
  let pendingCredRead = null
  const ctrl = mountCompanionVoice(pane, {
    http: async (op, input) => {
      httpCalls.push([op, input])
      if (op === 'voiceSettingsRead') {
        return { ok: true, data: { ok: true, data: { tts: { ...savedTts }, credentialConfigured: true, capabilities: { audioOutput: 'stream' } } } }
      }
      if (op === 'voiceCapabilities') return { ok: true, data: { ok: true, synthesis: { voices: [] } } }
      if (op === 'voiceCredentialsRead') {
        credentialReads.push(op)
        if (pendingCredRead) return pendingCredRead()
        return { ok: true, data: { ok: true, data: { regions: structuredClone(regionState) } } }
      }
      if (op === 'voiceCredentialsWrite') {
        if (nextWrite) {
          const fn = nextWrite
          nextWrite = null
          return fn(input)
        }
        regionState[input.region] = { configured: true, source: 'local' }
        return { ok: true, data: { ok: true, data: { configured: true, source: 'local' } } }
      }
      if (op === 'voicePreview') {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              voices: [
                { voiceId: 'longanhuan_v3.1', name: '龙安欢', language: 'zh-CN', description: '女声' },
                { voiceId: 'xunanchuan_v3.1', name: '许南川', language: 'zh-CN', description: '男声' },
              ],
            },
          },
        }
      }
      if (op === 'voiceSettingsWrite') {
        savedTts = { ...input.tts }
        return { ok: true, data: { ok: true, data: { tts: { ...savedTts }, credentialConfigured: true, capabilities: { audioOutput: 'stream' } } } }
      }
      throw new Error('Unexpected op: ' + op)
    },
    voiceSynthesize: async (input, signal) => {
      synthCalls.push({ input, signal })
      return nextSynth(input, signal)
    },
  })

  await ctrl.load()
  await flush(8)
  assert.equal(credentialReads.length, 1, 'load reads voiceCredentialsRead once')
  const keyInput0 = qCred(pane, 'input')
  assert.ok(keyInput0 && keyInput0.type === 'password')
  assert.equal(keyInput0.getAttribute('autocomplete'), 'new-password')
  assert.equal(keyInput0.getAttribute('spellcheck'), 'false')
  assert.equal(keyInput0.value, '', 'saved credentials are never echoed')
  assert.equal(qCred(pane, 'save').disabled, true)
  assert.equal(qCred(pane, 'pill').textContent, '待验证')
  assert.match(qCred(pane, 'status').textContent, /DASHSCOPE_API_KEY/)
  assert.equal(pane.querySelector('.cp-voice-banner .cf-pill').textContent, '已配置 · 待验证')
  assert.equal(synthCalls.length, 0, 'loading never triggers billable synthesis')

  // Local check must NOT mark connection verified or invoke voiceSynthesize.
  findButtonsByText(pane, '检查本地配置')[0].click()
  await flush(4)
  assert.equal(synthCalls.length, 0)
  assert.equal(qCred(pane, 'pill').textContent, '待验证')
  assert.equal(pane.querySelector('.cp-voice-banner .cf-pill').textContent, '已配置 · 待验证')

  // Env-configured key can be verified via explicit click on 测试连接并试听 (with fresh: true, outputFormat: 'wav', and no apiKey).
  assert.equal(qPrev(pane, 'button').textContent, '测试连接并试听')
  qPrev(pane, 'button').click()
  await flush(8)
  assert.equal(synthCalls.length, 1)
  assert.equal(synthCalls[0].input.fresh, true)
  assert.equal(synthCalls[0].input.outputFormat, 'wav')
  assert.equal(synthCalls[0].input.binding.region, 'cn-beijing')
  assert.equal(synthCalls[0].input.binding.workspaceId, 'llm-beijing')
  assert.equal(Object.hasOwn(synthCalls[0].input, 'apiKey'), false)
  assert.equal(Object.hasOwn(synthCalls[0].input.binding, 'apiKey'), false)
  assert.equal(qCred(pane, 'pill').textContent, '已验证')
  assert.equal(pane.querySelector('.cp-voice-banner .cf-pill').textContent, '已验证连接')
  audioInstances.at(-1).onended()
  await flush(4)
  assert.match(qPrev(pane, 'status').textContent, /连接已验证/)

  // audio.onerror clears verified status.
  qPrev(pane, 'button').click()
  await flush(8)
  assert.equal(qCred(pane, 'pill').textContent, '已验证')
  audioInstances.at(-1).onerror()
  await flush(4)
  assert.equal(qCred(pane, 'pill').textContent, '待验证')

  // Autoplay block still keeps verified status.
  nextPlayReject = true
  qPrev(pane, 'button').click()
  await flush(8)
  assert.equal(qCred(pane, 'pill').textContent, '已验证')
  assert.match(qPrev(pane, 'status').textContent, /连接已验证/)

  // Empty, invalid base64, or error-accompanied wavBase64 does NOT mark verified and reports safe codes.
  for (const [resp, expectedCode] of [
    [{ ok: true, status: 200 }, 'TTS_EMPTY_AUDIO'],
    [{ ok: true, status: 200, wavBase64: '   ' }, 'TTS_EMPTY_AUDIO'],
    [{ ok: true, status: 200, wavBase64: 'not-base64!!!' }, 'TTS_INVALID_AUDIO'],
    [{ ok: true, status: 200, wavBase64: 'UklGRg==', error: 'TTS_INCOMPLETE' }, 'TTS_INCOMPLETE'],
  ]) {
    nextSynth = async () => resp
    qPrev(pane, 'button').click()
    await flush(8)
    assert.equal(qCred(pane, 'pill').textContent, '待验证')
    assert.equal(pane.querySelector('.cp-voice-banner .cf-pill').textContent, '已配置 · 待验证')
    assert.ok(qPrev(pane, 'status').textContent.includes(expectedCode), `missing ${expectedCode} in ${qPrev(pane, 'status').textContent}`)
  }

  // Locatable non-ok / status / bridge / exception branches in zh-CN and en (never leaking raw text or falling back to generic unavailable).
  const secretLeak = 'sk-native-secret-leak-42'
  const previewFailureCases = [
    [async () => null, /本地语音桥接/, /local voice bridge/, ''],
    [async () => ({ ok: false, status: 200, data: null }), /未返回完整的有效音频/, /complete, valid audio/, 'HTTP_200'],
    [async () => ({ ok: false, status: 0, error: `陪伴服务已变化 ${secretLeak}` }), /无法连接百炼/, /Cannot connect to Model Studio/, ''],
    [async () => ({ ok: false, status: 400, data: { error: { code: 'INVALID_ARGUMENT', message: secretLeak, requestId: 'req-arg-1' } } }), /合成参数/, /synthesis parameters/, 'INVALID_ARGUMENT'],
    [async () => ({ ok: false, status: 400, data: null }), /合成参数/, /synthesis parameters/, 'HTTP_400'],
    [async () => ({ ok: false, status: 401, error: `bad ${secretLeak}` }), /API Key 无效/, /Invalid API key/, 'HTTP_401'],
    [async () => ({ ok: false, status: 402, data: null }), /额度不足/, /quota/, 'HTTP_402'],
    [async () => ({ ok: false, status: 403, error: `语音插件未启用 ${secretLeak}` }), /没有访问权限/, /Access denied/, 'HTTP_403'],
    [async () => ({ ok: false, status: 409, data: null }), /暂不可用或正忙/, /unavailable or busy/, 'HTTP_409'],
    [async () => ({ ok: false, status: 413, error: `音频过大 ${secretLeak}` }), /大小限制/, /size limit/, 'HTTP_413'],
    [async () => ({ ok: false, status: 429, data: null }), /过于频繁/, /rate limit/, 'HTTP_429'],
    [async () => ({ ok: false, status: 501, data: null }), /暂不支持/, /not supported/, 'HTTP_501'],
    [async () => ({ ok: false, status: 502, error: 'TTS_PROVIDER_FAILED' }), /合成失败/, /failed to synthesize/, 'TTS_PROVIDER_FAILED'],
    [async () => ({ ok: false, status: 502, error: 'TTS_FORMAT_UNSUPPORTED' }), /未返回完整的有效音频/, /complete, valid audio/, 'TTS_FORMAT_UNSUPPORTED'],
    [async () => ({ ok: false, status: 502, error: 'TTS_INVALID_WAV' }), /未返回完整的有效音频/, /complete, valid audio/, 'TTS_INVALID_WAV'],
    [async () => ({ ok: false, status: 413, error: 'TTS_LIMIT_EXCEEDED' }), /大小限制/, /size limit/, 'TTS_LIMIT_EXCEEDED'],
    [async () => ({ ok: false, status: 409, error: 'TTS_CANCELLED' }), /已取消/, /cancelled/, 'TTS_CANCELLED'],
    [async () => ({ ok: false, status: 503, error: 'UNAVAILABLE' }), /暂不可用或正忙/, /unavailable or busy/, 'UNAVAILABLE'],
    [async () => ({ ok: false, status: 504, data: null }), /超时/, /timed out/, 'HTTP_504'],
    [async () => { throw new TypeError(`Failed to fetch ${secretLeak}`) }, /无法连接百炼/, /Cannot connect to Model Studio/, ''],
    [async () => { throw new Error(`工作台已断开 ${secretLeak}`) }, /本地语音桥接/, /local voice bridge/, ''],
    [async () => Promise.reject(`bridge-raw ${secretLeak}`), /本地语音桥接/, /local voice bridge/, ''],
  ]
  for (const [fn, zhRe, enRe, expectedCode] of previewFailureCases) {
    nextSynth = fn
    qPrev(pane, 'button').click()
    await flush(8)
    const zhStatus = qPrev(pane, 'status').textContent
    assert.match(zhStatus, zhRe, `zh status mismatch: ${zhStatus}`)
    assert.equal(zhStatus.includes(secretLeak), false, `secret leaked in zh: ${zhStatus}`)
    assert.equal(zhStatus.includes('陪伴服务已变化'), false)
    assert.equal(zhStatus.includes('语音插件未启用'), false)
    assert.equal(zhStatus.includes('工作台已断开'), false)
    if (expectedCode) assert.ok(zhStatus.includes(expectedCode), `missing ${expectedCode} in ${zhStatus}`)
    syncLocale({ resolvedLocale: 'en' })
    try {
      const enStatus = qPrev(pane, 'status').textContent
      assert.match(enStatus, enRe, `en status mismatch: ${enStatus}`)
      assert.equal(enStatus.includes('Preview is temporarily unavailable.'), false, `unexpected generic fallback: ${enStatus}`)
      assert.equal(enStatus.includes(secretLeak), false, `secret leaked in en: ${enStatus}`)
      if (expectedCode) assert.ok(enStatus.includes(expectedCode), `missing ${expectedCode} in ${enStatus}`)
    } finally {
      syncLocale({ resolvedLocale: 'zh-CN' })
    }
    assert.equal(qCred(pane, 'pill').textContent, '待验证')
  }
  // Safe requestId is preserved while unsafe requestId is dropped.
  nextSynth = async () => ({ ok: false, status: 400, data: { error: { code: 'INVALID_ARGUMENT', requestId: 'req-arg-1' } } })
  qPrev(pane, 'button').click()
  await flush(8)
  assert.ok(qPrev(pane, 'status').textContent.includes('req-arg-1'))
  nextSynth = async () => ({ ok: false, status: 400, data: { error: { code: 'INVALID_ARGUMENT', requestId: `bad ${secretLeak}` } } })
  qPrev(pane, 'button').click()
  await flush(8)
  assert.equal(qPrev(pane, 'status').textContent.includes(secretLeak), false)
  // AbortError (plain object or Error) stays non-error and does not overwrite with failure message.
  nextSynth = async () => Promise.reject({ name: 'AbortError', message: secretLeak })
  qPrev(pane, 'button').click()
  await flush(8)
  assert.equal(qPrev(pane, 'status').textContent.includes(secretLeak), false)
  assert.equal(qPrev(pane, 'status').textContent.includes('本地语音桥接'), false)
  nextSynth = async () => ({ ok: true, wavBase64: 'UklGRg==' })

  // Switching region clears unsaved key input, switches status without redundant read, and prevents wrong-region save.
  const secretBj = 'sk-beijing-secret-999999'
  setInput(qCred(pane, 'input'), secretBj)
  assert.equal(qCred(pane, 'save').disabled, false)
  setSelect(findSelectByOptions(pane, 'ap-southeast-1'), 'ap-southeast-1')
  await flush(6)
  assert.equal(credentialReads.length, 1, 'region switch reuses cached voiceCredentialsRead')
  assert.equal(qCred(pane, 'input').value, '', 'region switch clears unsaved key to prevent wrong-region save')
  assert.equal(qCred(pane, 'save').disabled, true)
  assert.equal(qCred(pane, 'pill').textContent, '未配置')
  // Trying to test unconfigured region refuses locally without calling voiceSynthesize.
  const synthCountBeforeMissing = synthCalls.length
  qPrev(pane, 'button').click()
  await flush(4)
  assert.equal(synthCalls.length, synthCountBeforeMissing)
  assert.match(qPrev(pane, 'status').textContent, /缺少 API Key/)

  // Unsaved key survives redraws (locale switch, voice pick, blocked test click, voiceSettingsWrite).
  const secretSg = 'sk-singapore-draft-123456'
  setInput(findWorkspaceInput(pane), 'llm-singapore-draft')
  setInput(findVoiceIdInput(pane), 'longanhuan_v3.1')
  setInput(qCred(pane, 'input'), secretSg)
  syncLocale({ resolvedLocale: 'en' })
  try {
    assert.equal(qCred(pane, 'input').value, secretSg, 'locale redraw preserves unsaved key')
    assert.equal(qPrev(pane, 'button').textContent, 'Test connection & preview')
  } finally {
    syncLocale({ resolvedLocale: 'zh-CN' })
  }
  assert.equal(qCred(pane, 'input').value, secretSg)
  findButtonsByText(pane, '选用')[0].click()
  await flush(4)
  assert.equal(qCred(pane, 'input').value, secretSg, 'voice selection redraw preserves unsaved key')
  // Clicking test while a new key is unsaved prompts saving first and keeps input.
  qPrev(pane, 'button').click()
  await flush(4)
  assert.equal(synthCalls.length, synthCountBeforeMissing)
  assert.equal(qCred(pane, 'input').value, secretSg)
  assert.match(qPrev(pane, 'status').textContent, /保存 API Key/)

  // Save failures keep input, do not mark configured/verified, and never leak secret or raw error body.
  const failureCases = [
    async () => ({ ok: false, status: 400, data: { ok: false, error: { code: 'VOICE_CREDENTIAL_INVALID', message: `bad ${secretSg}` } } }),
    async () => ({ ok: false, status: 503, data: { ok: false, error: { code: 'VOICE_CREDENTIAL_STORE_UNAVAILABLE' } } }),
    async () => ({ ok: false, status: 500, data: { ok: false, error: `echoed ${secretSg}` } }),
    async () => Promise.reject(new Error(`network ${secretSg}`)),
  ]
  for (const fn of failureCases) {
    nextWrite = fn
    qCred(pane, 'save').click()
    await flush(8)
    assert.equal(qCred(pane, 'input').value, secretSg, 'save failure keeps draft for retry')
    assert.equal(qCred(pane, 'pill').textContent, '未配置')
    assert.equal(qCred(pane, 'error').hidden, false)
    assert.equal(pane.textContent.includes(secretSg), false, 'secret must never appear in DOM or error')
  }

  // Successful save calls only voiceCredentialsWrite({region, apiKey}), clears input, preserves draft, does NOT switch saved settings or synthesize.
  const writesBefore = httpCalls.filter(c => c[0] === 'voiceSettingsWrite').length
  const synthBeforeSave = synthCalls.length
  qCred(pane, 'save').click()
  await flush(8)
  const credWrites = httpCalls.filter(c => c[0] === 'voiceCredentialsWrite')
  const lastWrite = credWrites.at(-1)[1]
  assert.equal(lastWrite.region, 'ap-southeast-1')
  assert.equal(lastWrite.apiKey, secretSg)
  assert.equal(qCred(pane, 'input').value, '', 'successful save clears password input')
  assert.equal(qCred(pane, 'save').disabled, true)
  assert.equal(qCred(pane, 'pill').textContent, '待验证', 'saved key is configured, not yet verified')
  assert.doesNotMatch(qPrev(pane, 'status').textContent, /保存 API Key/, 'saving clears the previous preview warning')
  assert.match(qCred(pane, 'status').textContent, /本机保存/)
  assert.equal(qCred(pane, 'notice').hidden, false)
  assert.equal(findWorkspaceInput(pane).value, 'llm-singapore-draft', 'saving key preserves draft')
  assert.equal(httpCalls.filter(c => c[0] === 'voiceSettingsWrite').length, writesBefore)
  assert.equal(synthCalls.length, synthBeforeSave)
  assert.equal(credentialReads.length, 1, 'saving key does not trigger redundant voiceCredentialsRead')
  assert.equal(pane.textContent.includes(secretSg), false, 'saved key never echoed')
  // Saving voiceSettingsWrite never includes apiKey.
  findButtonsByText(pane, '保存语音设置')[0].click()
  await flush(8)
  const settingsWritePayload = httpCalls.filter(c => c[0] === 'voiceSettingsWrite').at(-1)[1]
  assert.equal(JSON.stringify(settingsWritePayload).includes(secretSg), false)
  assert.equal(settingsWritePayload.tts.region, 'ap-southeast-1')

  // Stale voiceSynthesize finishing after region switch must not mark the new region verified.
  let resolveOldSynth
  nextSynth = () => new Promise(r => { resolveOldSynth = r })
  qPrev(pane, 'button').click()
  await flush(4)
  assert.equal(qCred(pane, 'notice').hidden, true, 'starting verification clears the pending verification prompt')
  setSelect(findSelectByOptions(pane, 'cn-beijing'), 'cn-beijing')
  await flush(4)
  resolveOldSynth({ ok: true, wavBase64: 'UklGRg==' })
  await flush(8)
  assert.equal(qCred(pane, 'pill').textContent, '待验证', 'stale synth from previous region ignored')
  assert.equal(qPrev(pane, 'button').textContent, '测试连接并试听', 'region switch stops active preview cleanly')

  // Verify cn-beijing, then save a new key -> verified state resets to configured/pending verify.
  nextSynth = async () => ({ ok: true, wavBase64: 'UklGRg==' })
  setInput(findWorkspaceInput(pane), 'llm-beijing')
  setInput(findVoiceIdInput(pane), 'longanhuan_v3.1')
  qPrev(pane, 'button').click()
  await flush(8)
  assert.equal(qCred(pane, 'pill').textContent, '已验证')
  setInput(qCred(pane, 'input'), 'sk-rotated-beijing-key-1234')
  qCred(pane, 'save').click()
  await flush(8)
  assert.equal(qCred(pane, 'input').value, '')
  assert.equal(qCred(pane, 'pill').textContent, '待验证', 'saving a rotated key clears prior verification')

  // Stale voiceCredentialsRead resolving after a newer key save must not overwrite newer credential status.
  const staleGate = Promise.withResolvers()
  pendingCredRead = () => staleGate.promise
  const staleLoad = ctrl.load()
  await flush(4)
  setInput(qCred(pane, 'input'), 'sk-newer-beijing-key-1234')
  qCred(pane, 'save').click()
  await flush(8)
  staleGate.resolve({ ok: true, data: { ok: true, data: { regions: { 'cn-beijing': { configured: false, source: null }, 'ap-southeast-1': { configured: false, source: null } } } } })
  await staleLoad
  await flush(6)
  assert.match(qCred(pane, 'status').textContent, /本机保存/)
  assert.equal(qCred(pane, 'input').value, '')
  pendingCredRead = null

  // Failed/missing voiceCredentialsRead renders unavailable safely without claiming verified or configured.
  const unavailablePane = env.doc.createElement('div')
  const unavailableCtrl = mountCompanionVoice(unavailablePane, {
    http: async op => {
      if (op === 'voiceSettingsRead') {
        return { ok: true, data: { ok: true, data: { tts: { providerId: 'aliyun-qwen-tts', modelId: 'qwen-audio-3.1-tts-flash', region: 'cn-beijing', workspaceId: 'llm-beijing', voiceId: 'longanhuan_v3.1', rate: 0 }, credentialConfigured: true, capabilities: { audioOutput: 'stream' } } } }
      }
      if (op === 'voiceCredentialsRead') return Promise.reject(new Error('route-not-wired'))
      return { ok: true, data: { ok: true, data: { voices: [] } } }
    },
    voiceSynthesize: async () => ({ ok: true, wavBase64: 'UklGRg==' }),
  })
  await unavailableCtrl.load()
  await flush(6)
  assert.equal(qCred(unavailablePane, 'pill').textContent, '不可用')
  assert.equal(unavailablePane.querySelector('.cp-voice-banner .cf-pill').textContent, '已配置 · 待验证')
  assert.equal(unavailablePane.textContent.includes('route-not-wired'), false)

  // Store error in voiceCredentialsRead renders unavailable safely.
  regionState = {
    'cn-beijing': { configured: false, source: null, error: 'VOICE_CREDENTIAL_STORE_UNAVAILABLE' },
    'ap-southeast-1': { configured: false, source: null, error: 'VOICE_CREDENTIAL_STORE_UNAVAILABLE' },
  }
  await ctrl.load()
  await flush(6)
  assert.equal(qCred(pane, 'pill').textContent, '不可用')
  assert.match(qCred(pane, 'status').textContent, /数据目录权限/)

  // System speech branch hides Bailian API key controls, preserves system preview (no fresh, no voiceId required) & saves credentialRef: null.
  pane.querySelectorAll('.cp-provider-btn').find(b => b.textContent.includes('本机系统语音')).click()
  await flush(6)
  assert.equal(qCred(pane, 'box'), null, 'system branch hides Bailian credential box')
  assert.equal(pane.querySelectorAll('input').some(i => i.type === 'password'), false)
  assert.equal(qPrev(pane, 'button').textContent, '生成试听')
  const sysSynthBefore = synthCalls.length
  qPrev(pane, 'button').click()
  await flush(4)
  assert.equal(synthCalls.length, sysSynthBefore, 'system preview still requires preview text')
  setInput(qPrev(pane, 'text'), '系统语音测试')
  qPrev(pane, 'button').click()
  await flush(8)
  assert.equal(synthCalls.length, sysSynthBefore + 1)
  assert.equal(Object.hasOwn(synthCalls.at(-1).input, 'fresh'), false, 'system preview keeps default caching')
  assert.equal(Object.hasOwn(synthCalls.at(-1).input, 'outputFormat'), false, 'system preview keeps default output format')
  assert.equal(synthCalls.at(-1).input.binding.providerId, 'windows-system-speech')
  findButtonsByText(pane, '保存语音设置')[0].click()
  await flush(8)
  assert.equal(httpCalls.filter(c => c[0] === 'voiceSettingsWrite').at(-1)[1].tts.credentialRef, null)
  assert.equal(pane.querySelector('.cp-voice-banner .cf-pill').textContent, '本地备选')

  // i18n symmetry check for voice error keys added for preview diagnostics.
  const zhMessages = JSON.parse(readFileSync(new URL('../../shared/i18n/messages/zh-CN.json', uiDir), 'utf8'))
  const enMessages = JSON.parse(readFileSync(new URL('../../shared/i18n/messages/en.json', uiDir), 'utf8'))
  for (const key of [
    'companion.settings.voice.errorInvalidRequest',
    'companion.settings.voice.errorUnsupported',
    'companion.settings.voice.errorTooLarge',
    'companion.settings.voice.errorUnavailable',
    'companion.settings.voice.errorProviderFailed',
    'companion.settings.voice.errorCancelled',
    'companion.settings.voice.errorBridge',
  ]) {
    assert.equal(typeof zhMessages[key], 'string', `missing zh-CN key ${key}`)
    assert.equal(typeof enMessages[key], 'string', `missing en key ${key}`)
    assert.ok(zhMessages[key].length > 0 && enMessages[key].length > 0, `empty translation for ${key}`)
  }
})
