import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script, createContext } from 'node:vm'
import { buildSync } from 'esbuild'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { buildAppearance } from '../../desktop/ui/appearance/build.mjs'
import { buildWelcome } from '../../desktop/ui/welcome/build.mjs'
import { buildWindowsWorkPage } from '../build-work.mjs'

// Deterministic PRNG (Mulberry32) so property runs are reproducible.
function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

const uiDir = new URL('../ui/', import.meta.url)
const readUi = name => readFileSync(new URL(name, uiDir), 'utf8')
const stripTs = source => stripTypeScriptTypes(source, { mode: 'strip' })
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const same = (actual, expected, message) => assert.deepEqual(clone(actual), clone(expected), message)
const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

function createFakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  let failGet = false
  let failSet = false
  return {
    storage: {
      getItem(key) {
        if (failGet) throw new Error('storage read failed')
        return map.has(key) ? map.get(key) : null
      },
      setItem(key, value) {
        if (failSet) throw new Error('storage write failed')
        map.set(key, String(value))
      },
    },
    raw: map,
    setFailGet(flag) { failGet = flag },
    setFailSet(flag) { failSet = flag },
  }
}

class FakeClassList {
  constructor() { this.set = new Set() }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force)
    if (next) this.set.add(name)
    else this.set.delete(name)
    return next
  }
  contains(name) { return this.set.has(name) }
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase()
    this.ownerDocument = doc
    this.nodeType = 1
    this.id = ''
    this.className = ''
    this.classList = new FakeClassList()
    this.style = {}
    this.dataset = {}
    this.attributes = new Map()
    this.children = []
    this.parentElement = null
    this.textContent = ''
    this.title = ''
    this.type = ''
    this.disabled = false
    this.hidden = false
    this.open = false
    this.popover = ''
    this.tabIndex = 0
    this.scrollTop = 0
    this.scrollHeight = 120
    this.offsetWidth = 160
    this.offsetHeight = 120
    this.rect = { left: 10, top: 20, bottom: 48, right: 90, width: 80, height: 28 }
    this.listeners = new Map()
    this.onclick = null
    this.onkeydown = null
    this.ontoggle = null
    this.selected = false
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node && typeof node === 'object') {
        if (node.parentElement) node.parentElement.removeChild(node)
        node.parentElement = this
        this.children.push(node)
      }
    }
  }
  removeChild(node) {
    const idx = this.children.indexOf(node)
    if (idx >= 0) this.children.splice(idx, 1)
    if (node.parentElement === this) node.parentElement = null
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this)
  }
  setAttribute(name, value) {
    const str = String(value)
    this.attributes.set(name, str)
    if (name === 'id') this.id = str
    else if (name === 'title') this.title = str
    else if (name === 'class') this.className = str
    else if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      this.dataset[camel] = str
    }
  }
  getAttribute(name) {
    if (name === 'title' && this.title) return this.title
    if (name === 'href' && this.attributes.has('href')) return this.attributes.get('href')
    return this.attributes.has(name) ? this.attributes.get(name) : null
  }
  hasAttribute(name) {
    return this.attributes.has(name)
  }
  removeAttribute(name) {
    this.attributes.delete(name)
    if (name === 'title') this.title = ''
  }
  addEventListener(type, fn, capture = false) {
    const key = type + ':' + (capture ? 'cap' : 'bub')
    let list = this.listeners.get(key)
    if (!list) { list = []; this.listeners.set(key, list) }
    list.push(fn)
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this
    for (const key of [event.type + ':cap', event.type + ':bub']) {
      for (const fn of this.listeners.get(key) ?? []) fn(event)
    }
    if (event.type === 'keydown' && typeof this.onkeydown === 'function') this.onkeydown(event)
    return !event.defaultPrevented
  }
  click() {
    if (this.disabled) return
    if (typeof this.onclick === 'function') this.onclick()
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
  select() {
    this.selected = true
  }
  showPopover() {
    this.popoverOpen = true
  }
  hidePopover() {
    this.popoverOpen = false
    if (typeof this.ontoggle === 'function') this.ontoggle({ newState: 'closed' })
  }
  getBoundingClientRect() {
    return this.rect
  }
  contains(node) {
    if (!node) return false
    if (node === this) return true
    for (const child of this.children) {
      if (child.contains?.(node)) return true
    }
    return false
  }
  matches(selector) {
    return selector.split(',').some(part => matchCompound(this, part.trim()))
  }
  closest(selector) {
    let cur = this
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    const walk = node => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function matchSimple(el, sel) {
  let rest = sel
  while (rest) {
    const attr = /^\[([a-z0-9-]+)(?:(\*?=)"?([^"\]]*)"?)?\]/i.exec(rest)
    if (attr) {
      const [, name, op, expected] = attr
      const val = name.startsWith('data-')
        ? el.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : el.getAttribute(name)
      const present = val !== undefined && val !== null
      if (!op && !present) return false
      if (op === '=' && String(val ?? '') !== expected) return false
      if (op === '*=' && !String(val ?? '').includes(expected)) return false
      rest = rest.slice(attr[0].length)
      continue
    }
    const notAttr = /^:not\(\[hidden\]\)/.exec(rest)
    if (notAttr) {
      if (el.hidden) return false
      rest = rest.slice(notAttr[0].length)
      continue
    }
    if (rest.startsWith(':modal')) {
      if (!el.modal) return false
      rest = rest.slice(6)
      continue
    }
    if (rest.startsWith(':enabled')) {
      if (el.disabled) return false
      rest = rest.slice(8)
      continue
    }
    const idMatch = /^#([a-z0-9_-]+)/i.exec(rest)
    if (idMatch) {
      if (el.id !== idMatch[1]) return false
      rest = rest.slice(idMatch[0].length)
      continue
    }
    const clsMatch = /^\.([a-z0-9_-]+)/i.exec(rest)
    if (clsMatch) {
      const classes = el.className.split(/\s+/).filter(Boolean)
      if (!classes.includes(clsMatch[1]) && !el.classList.contains(clsMatch[1])) return false
      rest = rest.slice(clsMatch[0].length)
      continue
    }
    const tagMatch = /^([a-z0-9]+)/i.exec(rest)
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false
      rest = rest.slice(tagMatch[0].length)
      continue
    }
    return false
  }
  return true
}

function matchCompound(el, sel) {
  const parts = sel.split(/\s+/).filter(Boolean)
  if (!parts.length) return false
  if (!matchSimple(el, parts.at(-1))) return false
  let cur = el.parentElement
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement
    if (!cur) return false
    cur = cur.parentElement
  }
  return true
}

function createFakeDom() {
  const observers = []
  const byId = new Map()
  const doc = {
    documentElement: { lang: 'zh-CN' },
    activeElement: null,
    listeners: new Map(),
    body: null,
    createElement(tag) { return new FakeElement(tag, doc) },
    getElementById(id) { return byId.get(id) ?? doc.body.querySelector('#' + id) },
    querySelector(sel) { return doc.body.querySelector(sel) },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel) },
    addEventListener(type, fn, capture = false) {
      const key = type + ':' + (capture ? 'cap' : 'bub')
      let list = doc.listeners.get(key)
      if (!list) { list = []; doc.listeners.set(key, list) }
      list.push(fn)
    },
    dispatchClick(target, init = {}) {
      let defaultPrevented = false
      const event = {
        type: 'click',
        target,
        isTrusted: init.isTrusted ?? true,
        button: init.button ?? 0,
        ctrlKey: Boolean(init.ctrlKey),
        metaKey: Boolean(init.metaKey),
        preventDefault() { defaultPrevented = true },
        get defaultPrevented() { return defaultPrevented },
      }
      for (const fn of doc.listeners.get('click:cap') ?? []) fn(event)
      return event
    },
    register(id, el) {
      el.id = id
      byId.set(id, el)
      doc.body.append(el)
      return el
    },
  }
  doc.body = new FakeElement('body', doc)

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = []
      observers.push(this)
    }
    observe(target, options) {
      this.targets.push({ target, options })
    }
    disconnect() {
      this.targets = []
    }
    trigger(records) {
      this.cb(records)
    }
  }

  return { doc, observers, MutationObserver: FakeMutationObserver, Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 } }
}

function createFakeWebView() {
  const sent = []
  const listeners = new Map()
  let postError = null
  let badThis = 0
  const channel = {
    addEventListener(type, fn) {
      if (this !== channel) badThis++
      let list = listeners.get(type)
      if (!list) { list = []; listeners.set(type, list) }
      list.push(fn)
    },
    postMessage(msg) {
      if (this !== channel) badThis++
      if (postError) throw postError
      sent.push(msg)
    },
  }
  return {
    channel,
    sent,
    badThis: () => badThis,
    setPostError(err) { postError = err },
    emitMessage(data) {
      const results = []
      for (const fn of listeners.get('message') ?? []) results.push(fn({ data }))
      return results
    },
  }
}

function createFakeWindow(doc, webview, extra = {}) {
  const listeners = new Map()
  const win = {
    innerWidth: 960,
    innerHeight: 720,
    chrome: webview ? { webview } : undefined,
    addEventListener(type, fn, capture = false) {
      const key = type + ':' + (capture ? 'cap' : 'bub')
      let list = listeners.get(key)
      if (!list) { list = []; listeners.set(key, list) }
      list.push(fn)
    },
    dispatchEvent(type, event, capture = true) {
      for (const fn of listeners.get(type + ':' + (capture ? 'cap' : 'bub')) ?? []) fn(event)
      for (const fn of listeners.get(type + ':bub') ?? []) fn(event)
      return event
    },
    ...extra,
  }
  return win
}

function bundleTs(relPath, define = {}) {
  const result = buildSync({
    entryPoints: [new URL(relPath, uiDir).pathname],
    platform: 'browser',
    format: 'esm',
    target: 'chrome120',
    charset: 'utf8',
    bundle: true,
    write: false,
    define,
  })
  return result.outputFiles[0].text
}

async function importBundledModule(code, context) {
  const wrapped = code.replace(/export\s+function\s+/g, 'function ')
    .replace(/export\s+const\s+/g, 'const ')
    .replace(/export\s*\{([^}]+)\};?/g, (_, names) => `globalThis.__exports = { ${names} };`)
  const names = [...code.matchAll(/export\s+(?:function|const)\s+([A-Za-z0-9_]+)/g)].map(m => m[1])
  const footer = names.length ? `\nglobalThis.__exports = { ...(globalThis.__exports || {}), ${names.join(', ')} };` : ''
  new Script(wrapped + footer).runInContext(context)
  return context.__exports
}

function testBuildAndPureJs() {
  for (const name of ['appearance', 'welcome', 'bridge', 'browser-automation', 'inspector-adapter', 'settings-adapter']) {
    assert.equal(existsSync(new URL(name + '.js', uiDir)), false, `old ${name}.js must be deleted`)
    assert.equal(existsSync(new URL(name + '.ts', uiDir)), true, `${name}.ts must exist`)
  }
  const rawAppearance = readUi('appearance.ts')
  const rawWelcome = readUi('welcome.ts')
  assert.throws(() => new Script(rawAppearance), 'raw appearance.ts must contain TS syntax')
  assert.throws(() => new Script(rawWelcome), 'raw welcome.ts must contain TS syntax')
  const strippedAppearance = stripTs(rawAppearance)
  const strippedWelcome = stripTs(rawWelcome)
  new Script(strippedAppearance)
  new Script(strippedWelcome)
  assert.doesNotMatch(strippedAppearance, /\binterface\s+\w+\b/)
  assert.doesNotMatch(strippedWelcome, /\binterface\s+\w+\b/)

  const dir = mkdtempSync(join(tmpdir(), 'cf-b11-winui-build-'))
  try {
    buildAppearance(dir, strippedAppearance)
    const appCode = readFileSync(join(dir, DESKTOP.appearance.resources, DESKTOP.appearance.script), 'utf8')
    new Script(appCode)
    assert.match(appCode, /fishAppearance/)
    assert.doesNotMatch(appCode, /\binterface\s+AppearancePendingEntry\b/)

    buildWelcome(dir, strippedWelcome)
    const welCode = readFileSync(join(dir, DESKTOP.welcome.resources, DESKTOP.welcome.script), 'utf8')
    new Script(welCode)
    assert.match(welCode, /fishWelcome/)
    assert.doesNotMatch(welCode, /\binterface\s+WelcomePendingEntry\b/)

    const workHtmlPath = join(dir, 'index.html')
    buildWindowsWorkPage(workHtmlPath)
    const html = readFileSync(workHtmlPath, 'utf8')
    const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1]
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1])
    assert.equal(scripts.length, 2)
    new Script(scripts[0])
    assert.match(scripts[0], /chrome\??\.webview/)
    assert.doesNotMatch(scripts[0], /\bexport\s+|\bimport\s+/)
    const hash = text => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'"
    assert.ok(policy.includes(hash(scripts[0])), 'CSP script-src must hash bundled bridge.ts')
    assert.ok(policy.includes(hash(scripts[1])), 'CSP script-src must hash main workbench script')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log('PASS build outputs deliver pure JS (no raw TS) with exact CSP hashes')
}

async function testStandaloneChannelBridge(fileName, handlerName, idField, typeName, withSnapshot) {
  const rng = makeRng(withSnapshot ? 0x11a01 : 0x11b02)
  const code = stripTs(readUi(fileName))

  // Missing chrome.webview fails closed without throwing.
  {
    const win = createFakeWindow(createFakeDom().doc, null)
    const ctx = createContext({ window: win, crypto: { randomUUID }, Map, Promise, Error, Reflect, Object })
    new Script(code).runInContext(ctx)
    assert.equal(win.webkit, undefined)
  }

  // Preserves pre-existing handlers and isolates pending/channel.
  const preExisting = { postMessage: async () => 'kept' }
  const wv = createFakeWebView()
  let snapshotThis = null
  const snapshots = []
  const win = createFakeWindow(createFakeDom().doc, wv.channel, {
    webkit: { messageHandlers: { existing: preExisting } },
    fishApplyAppearance(snap) {
      snapshotThis = this
      snapshots.push(snap)
    },
  })
  const ctx = createContext({ window: win, crypto: { randomUUID }, Map, Promise, Error, Reflect, Object })
  new Script(code).runInContext(ctx)
  assert.equal(win.webkit.messageHandlers.existing, preExisting)
  assert.equal(wv.badThis(), 0)
  const handler = win.webkit.messageHandlers[handlerName]
  assert.equal(Object.keys(handler).join(','), 'postMessage')

  const pending = new Map()
  let expectedSnapshots = 0
  for (let step = 0; step < 300; step++) {
    const r = rng()
    if (r < 0.35) {
      const shouldThrow = rng() < 0.2
      const input = { action: 'op-' + step, n: randInt(rng, 0, 999) }
      if (shouldThrow) {
        const boom = new Error('sync-' + step)
        wv.setPostError(boom)
        await assert.rejects(() => handler.postMessage(input), err => err === boom)
        wv.setPostError(null)
      } else {
        const before = wv.sent.length
        const promise = handler.postMessage(input)
        const frame = wv.sent[before]
        assert.equal(frame.type, typeName)
        same(frame.input, input)
        assert.equal(typeof frame[idField], 'string')
        pending.set(frame[idField], { promise, id: frame[idField] })
      }
    } else if (r < 0.5 && withSnapshot) {
      const activeId = pending.size ? [...pending.keys()][0] : randomUUID()
      const snap = { rev: step }
      wv.emitMessage({ type: typeName, snapshot: snap, [idField]: activeId })
      expectedSnapshots++
      assert.equal(snapshotThis, win)
      assert.equal(snapshots.length, expectedSnapshots)
    } else if (r < 0.65) {
      // Malformed / foreign / duplicate / unknown messages are ignored.
      wv.emitMessage(null)
      wv.emitMessage('bad')
      wv.emitMessage({ type: 'other', [idField]: randomUUID() })
      wv.emitMessage({ type: typeName, [idField]: randomUUID(), value: 1 })
      wv.emitMessage({ type: typeName, [idField]: 123, value: 1 })
    } else if (pending.size) {
      const ids = [...pending.keys()]
      const chosen = pick(rng, ids)
      const entry = pending.get(chosen)
      pending.delete(chosen)
      const mode = rng()
      if (mode < 0.3) {
        const msg = 'err-' + step
        wv.emitMessage({ type: typeName, [idField]: chosen, error: msg })
        await assert.rejects(() => entry.promise, err => err instanceof Error && err.message === msg)
      } else if (mode < 0.45) {
        const val = { emptyErr: step }
        wv.emitMessage({ type: typeName, [idField]: chosen, error: '', value: val })
        same(await entry.promise, val)
      } else {
        const val = { ok: true, step }
        wv.emitMessage({ type: typeName, [idField]: chosen, value: val })
        same(await entry.promise, val)
      }
      // Duplicate replay must be a no-op.
      wv.emitMessage({ type: typeName, [idField]: chosen, error: 'late-duplicate' })
    }
  }
  for (const [id, entry] of pending) {
    wv.emitMessage({ type: typeName, [idField]: id, value: { drain: id } })
    same(await entry.promise, { drain: id })
  }
  assert.equal(wv.badThis(), 0)
  console.log(`PASS ${fileName} generative sequence (300 steps, this-binding, isolation, snapshot, throw cleanup)`)
}

async function testSettingsAdapter() {
  const rng = makeRng(0x11c03)
  const code = bundleTs('settings-adapter.ts')
  const { storage, raw, setFailGet } = createFakeStorage()
  const ctx = createContext({ localStorage: storage, JSON, Set, Array, Object, Error, Map, encodeURIComponent })
  const { installWindowsSettings } = await importBundledModule(code, ctx)

  const forwarded = []
  let portThisOk = true
  const port = {
    async postMessage(input) {
      if (this !== port) portThisOk = false
      forwarded.push(input)
      return { forwarded: true }
    },
  }

  assert.equal(installWindowsSettings([], port), undefined)
  assert.equal(installWindowsSettings(['work.files'], port), undefined)

  for (const corrupt of ['{', 'null', '[]', '42', '"str"', 'true']) {
    raw.set('WorkThreadDetails', corrupt)
    const adapter = installWindowsSettings(['work.details'], port)
    const prefs = await adapter.postMessage({ action: 'settings' })
    same(prefs.settings, {})
    assert.equal(prefs.folderId, 'explorer')
    assert.equal(prefs.folderLabel, '在资源管理器中显示')
    assert.equal(prefs.editors.length, 2)
  }
  setFailGet(true)
  same((await installWindowsSettings(['work.details'], port).postMessage({ action: 'settings' })).settings, {})
  setFailGet(false)

  // Mutating editors on one instance must not poison subsequent instances.
  raw.clear()
  const firstAdapter = installWindowsSettings(['work.details'], port)
  const firstPrefs = await firstAdapter.postMessage({ action: 'settings' })
  firstPrefs.editors[0].label = 'mutated'
  const secondAdapter = installWindowsSettings(['work.details'], port)
  const secondPrefs = await secondAdapter.postMessage({ action: 'settings' })
  assert.equal(secondPrefs.editors[0].label, '资源管理器')

  const model = {}
  const uuids = Array.from({ length: 4 }, () => randomUUID())
  for (let step = 0; step < 300; step++) {
    const r = rng()
    if (r < 0.15) {
      const prefs = await secondAdapter.postMessage({ action: 'settings' })
      same(prefs.settings, model)
    } else if (r < 0.3) {
      const payload = { action: 'openEditor', id: 'explorer', step }
      same(await secondAdapter.postMessage(payload), { forwarded: true })
      same(forwarded.at(-1), payload)
    } else if (r < 0.38) {
      await assert.rejects(() => secondAdapter.postMessage(pick(rng, [null, undefined, 7, 'bad', []])), /无法保存显示偏好/)
    } else {
      const key = pick(rng, ['preferred', 'hidden', ...uuids, '__proto__', 'constructor', { toString: () => uuids[0] }, 123])
      const value = pick(rng, ['explorer', 'powershell', 'vscode', ['a', 'b'], ['a', 1], true, false, 'yes', null])
      const valid = typeof key === 'string' && (
        (key === 'preferred' && (value === 'explorer' || value === 'powershell')) ||
        (key === 'hidden' && Array.isArray(value) && value.every(v => typeof v === 'string')) ||
        (/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(key) && typeof value === 'boolean')
      )
      if (valid) {
        assert.equal(await secondAdapter.postMessage({ action: 'save', key, value }), true)
        model[key] = value
        assert.deepEqual(JSON.parse(raw.get('WorkThreadDetails')), model)
      } else {
        const before = raw.get('WorkThreadDetails')
        await assert.rejects(() => secondAdapter.postMessage({ action: 'save', key, value }), /无法保存显示偏好/)
        assert.equal(raw.get('WorkThreadDetails'), before)
      }
    }
  }
  assert.equal(portThisOk, true)
  console.log('PASS settings-adapter.ts generative sequence (300 steps, allowlist, storage fallback, this-binding)')
}

async function testBrowserAutomation() {
  const rng = makeRng(0x11d04)
  const { doc } = createFakeDom()
  const wv = createFakeWebView()
  const miniActions = []
  let targetThisOk = true
  let miniThisOk = true
  let targetResult = { tabId: 't1', done: true }
  const win = createFakeWindow(doc, wv.channel, {
    workMiniPlayerAction(tab, action) {
      if (this !== win) miniThisOk = false
      miniActions.push([tab, action])
    },
    async workBrowserTarget(payload, foreground) {
      if (this !== win) targetThisOk = false
      if (payload.command?.fail) throw new Error('boom')
      return { ...targetResult, payload, foreground }
    },
  })
  const ctx = createContext({
    window: win, document: doc, URL, Map, Set, Object, Promise, Error, Reflect, JSON, Math, Number, String, Array,
  })
  const { installAutomation } = await importBundledModule(bundleTs('browser-automation.ts'), ctx)

  const requests = []
  let nextReject = null
  const deferreds = []
  const request = (type, fields) => {
    const entry = { type, fields }
    requests.push(entry)
    if (nextReject === 'defer') {
      return new Promise((resolve, reject) => deferreds.push({ resolve, reject, entry }))
    }
    if (nextReject) {
      const err = nextReject
      nextReject = null
      return Promise.reject(err)
    }
    return Promise.resolve({ ok: true, data: fields })
  }

  const auto = installAutomation(request, wv.channel)
  assert.equal(auto.multiple, true)
  same(await auto.postMessage({ action: 'restore' }), [])
  assert.equal(requests.length, 0)

  // Invalid URL on floating show must reject AND leave zero orphan DOM elements.
  await assert.rejects(() => auto.postMessage({
    action: 'show', floating: true, tab: 'bad', url: 'not-a-url', x: 0, y: 0, width: 600, height: 500, owner: 'agent',
  }))
  assert.equal(doc.body.querySelectorAll('.win-web-stack').length, 0)
  assert.equal(doc.body.querySelectorAll('.win-web-player').length, 0)

  // Dedupe + shrink-to-hide resets bounds so re-expanding sends show again.
  const showBody = {
    action: 'show', floating: true, tab: 'a', url: 'https://example.test/a', owner: 'agent', x: 0, y: 0, width: 600, height: 500,
  }
  await auto.postMessage(showBody)
  const countAfterFirst = requests.length
  await auto.postMessage({ ...showBody })
  assert.equal(requests.length, countAfterFirst, 'identical layout must dedupe')
  await auto.postMessage({ ...showBody, width: 10 })
  assert.equal(requests.at(-1).fields.action, 'hide')
  await auto.postMessage({ ...showBody })
  assert.equal(requests.at(-1).fields.action, 'show', 're-expanding after hide must re-show')

  // Stale rejected request must not clobber newer bounds.
  nextReject = 'defer'
  const p1 = auto.postMessage({ ...showBody, width: 500 })
  const p2 = auto.postMessage({ ...showBody, width: 520 })
  assert.equal(deferreds.length, 2)
  deferreds[1].resolve({ ok: true })
  await p2
  deferreds[0].reject(new Error('stale'))
  await assert.rejects(() => p1, /stale/)
  nextReject = null
  const beforeDedupe = requests.length
  await auto.postMessage({ ...showBody, width: 520 })
  assert.equal(requests.length, beforeDedupe, 'stale reject must not clear newer bounds')

  // Matching rejected request clears bounds so retry sends again.
  nextReject = new Error('transient')
  await assert.rejects(() => auto.postMessage({ ...showBody, width: 540 }), /transient/)
  const afterFail = requests.length
  await auto.postMessage({ ...showBody, width: 540 })
  assert.equal(requests.length, afterFail + 1)

  // Control updates button without mutating caller body.
  const callerBody = { action: 'show', floating: true, tab: 'b', url: 'https://two.test/', owner: 'agent', x: 0, y: 0, width: 600, height: 500 }
  await auto.postMessage(callerBody)
  await auto.postMessage({ action: 'control', tab: 'b', owner: 'human' })
  assert.equal(callerBody.owner, 'agent', 'caller object must not be mutated')
  assert.equal(auto.isFront('b'), true)

  // browserChanged updates heading only when multiple players are visible.
  wv.emitMessage({ type: 'browserChanged', tab: 'a', title: 'Alpha Title' })
  wv.emitMessage({ type: 'browserChanged', tab: 'b', title: 'Beta Title' })
  const playersNow = doc.body.querySelectorAll('.win-web-player')
  assert.equal(playersNow.length, 2)
  assert.equal(playersNow[0].children[0].textContent, 'Alpha Title')
  assert.equal(playersNow[1].children[0].textContent, 'Beta Title')
  assert.equal(playersNow[0].classList.contains('is-covered'), true)
  assert.equal(playersNow[1].classList.contains('is-covered'), false)

  // Clicking covered heading promotes tab 'a' to front.
  playersNow[0].children[0].click()
  await flushMicrotasks()
  assert.equal(auto.isFront('a'), true)

  // Randomized lifecycle sequence over tabs.
  const tabIds = ['a', 'b', 'c', 'd']
  const live = new Set(['b', 'a'])
  for (let step = 0; step < 300; step++) {
    const tab = pick(rng, tabIds)
    const r = rng()
    if (r < 0.35) {
      await auto.postMessage({
        action: 'show', floating: true, tab, url: `https://${tab}.example/${step}`,
        owner: pick(rng, ['agent', 'human']), x: 0, y: 0, width: pick(rng, [10, 480, 700]), height: pick(rng, [10, 420, 600]),
      })
      live.add(tab)
    } else if (r < 0.5) {
      await auto.postMessage({ action: 'control', tab, owner: pick(rng, ['agent', 'human']) })
    } else if (r < 0.7) {
      await auto.postMessage({ action: pick(rng, ['close', 'hide']), floating: true, tab })
      live.delete(tab)
    } else if (r < 0.85) {
      wv.emitMessage({ type: 'browserChanged', tab, title: 'T-' + step })
    } else if (r < 0.92) {
      const cmd = { fail: rng() < 0.3, step }
      await Promise.all(wv.emitMessage({ type: 'browser', id: 'id-' + step, threadId: 'th', turnId: 'tu', command: cmd, foreground: true }))
      const reply = wv.sent.at(-1)
      assert.equal(reply.type, 'browserTarget')
      assert.equal(reply.id, 'id-' + step)
      if (cmd.fail) same(reply.state, { error: 'Browser not ready or unavailable.' })
      else assert.equal(reply.state.foreground, true)
    } else {
      const currentPlayers = doc.body.querySelectorAll('.win-web-player')
      if (currentPlayers.length) {
        const idx = randInt(rng, 0, currentPlayers.length - 1)
        const actionBtn = currentPlayers[idx].children[randInt(rng, 1, 3)]
        actionBtn.click()
      }
    }
    const rendered = doc.body.querySelectorAll('.win-web-player')
    assert.equal(rendered.length, live.size)
    if (live.size === 0) {
      assert.equal(doc.body.querySelectorAll('.win-web-stack').length, 0)
      assert.equal(auto.isFront('a'), false)
    } else if (live.size === 1) {
      assert.equal(rendered[0].children[0].textContent, '网页操作')
    }
  }
  assert.equal(targetThisOk, true)
  assert.equal(miniThisOk, true)
  assert.equal(wv.badThis(), 0)
  assert.ok(miniActions.length > 0)
  console.log('PASS browser-automation.ts generative sequence (300 steps, orphan-free URL fail, bounds dedupe/reset, z-order)')
}

async function testInspectorAdapter() {
  const rng = makeRng(0x11e05)
  const code = bundleTs('inspector-adapter.ts')

  // Hostile relativePath fuzzing + TOCTOU check + grant matrix.
  const makeHarness = grants => {
    const { doc, observers, MutationObserver, Node } = createFakeDom()
    const wv = createFakeWebView()
    const dirEl = doc.register('directory', doc.createElement('div'))
    dirEl.title = '/C:/proj'
    const inspector = doc.register('inspector', doc.createElement('div'))
    doc.register('inspectorTabs', doc.createElement('div'))
    doc.register('inspectorActions', doc.createElement('div'))
    const messages = doc.register('messages', doc.createElement('div'))
    const webInput = doc.createElement('input')
    const webWrap = doc.createElement('div')
    webWrap.className = 'web-address'
    webWrap.append(webInput)
    inspector.append(webWrap)

    const opened = []
    const copied = []
    let state = { projects: [{ id: 'p1', path: '/C:/proj' }], threads: [{ id: 't1', worktreePath: '/C:/wt' }] }
    const win = createFakeWindow(doc, wv.channel, {
      openWorkPreview(href, line) { opened.push([href, line]) },
    })
    class FakeKeyboardEvent {
      constructor(type, init = {}) {
        this.type = type
        Object.assign(this, init)
        this.defaultPrevented = false
      }
      preventDefault() { this.defaultPrevented = true }
      stopPropagation() {}
    }
    const ctx = createContext({
      window: win, document: doc, innerWidth: 800, innerHeight: 600,
      URL, Map, Set, Object, Promise, Error, Reflect, JSON, Math, Number, String, Array, RegExp,
      decodeURIComponent, MutationObserver, Node, KeyboardEvent: FakeKeyboardEvent,
      navigator: { clipboard: { async writeText(text) { copied.push(text) } } },
    })
    const requests = []
    let requestImpl = async (type, fields) => {
      requests.push({ type, fields })
      if (type === 'readFile') return { ok: true, text: 'hello' }
      if (type === 'listFiles') return { ok: true, entries: ['a.txt'] }
      return { ok: true, data: { fallback: fields } }
    }
    const modPromise = importBundledModule(code, ctx)
    return modPromise.then(mod => ({
      mod, doc, observers, dirEl, inspector, messages, webInput, win, wv, requests, opened, copied,
      setState(next) { state = next },
      setRequestImpl(fn) { requestImpl = fn },
      handlers: mod.createInspectorAdapter({
        request: (type, fields) => requestImpl(type, fields),
        getState: () => state,
        grants,
        webview: wv.channel,
      }),
    }))
  }

  // No grants: no files/browser handlers, no inline-code observer, clicks prevented.
  {
    const h = await makeHarness([])
    assert.equal(h.handlers.workFiles, undefined)
    assert.equal(h.handlers.workBrowser, undefined)
    assert.equal(h.handlers.workAutomation, undefined)
    assert.equal(h.observers.length, 0)
    const link = h.doc.createElement('a')
    link.setAttribute('href', 'file:///C:/proj/a.txt')
    h.messages.append(link)
    const ev = h.doc.dispatchClick(link)
    assert.equal(ev.defaultPrevented, true)
    assert.equal(h.opened.length, 0)
  }

  // Full grants: hostile URL fuzzing, TOCTOU, menu, links, shortcuts.
  const h = await makeHarness(['work.files', 'work.browser'])
  assert.equal(h.handlers.workAutomation, undefined, 'basic browser grant must not expose automation')
  for (const blockedOp of ['restore', 'control', 'prepare', 'evaluate', 'unknown']) {
    await assert.rejects(() => h.handlers.workBrowser.postMessage({ action: blockedOp, tab: 't1' }), /此浏览器操作不可用/)
  }
  for (const okOp of ['show', 'navigate', 'back', 'forward', 'reload', 'stop', 'hide', 'close']) {
    await h.handlers.workBrowser.postMessage({ action: okOp, tab: 't1', url: 'https://example.test' })
  }

  const hostile = [
    'file:///D:/proj/a.txt',
    'file:///C:/proj2/a.txt',
    'file:///C:/proj/../secret.txt',
    'file:///C:/proj/sub/../../secret.txt',
    'file:///C:/proj/%2e%2e/secret.txt',
    'file:///C:/proj/a%2fb.txt',
    'file:///C:/proj/a%2Fb.txt',
    'file:///C:/proj/a%5cb.txt',
    'file:///C:/proj/a%5Cb.txt',
    'file:///C:/proj/a\\b.txt',
    'file:///C:/proj/a\x00b.txt',
    'file:///C:/proj/a%00b.txt',
    'file:///C:/proj/a%1fb.txt',
    'file:///C:/proj/a:stream',
    'file:///C:/proj/a%3astream',
    'file://evil/C:/proj/a.txt',
    'file:///C:/proj/a.txt?q=1',
    'https://example.test/a.txt',
    'file:///C:/proj//a.txt',
    null,
    123,
  ]
  for (const badHref of hostile) {
    h.requests.length = 0
    await h.handlers.workFiles.postMessage({ action: 'read', href: badHref })
    assert.ok(!h.requests.some(r => r.type === 'readFile' || r.type === 'listFiles'), `hostile href leaked: ${String(badHref)}`)
    assert.equal(h.requests.at(-1).type, 'local')
    assert.equal(h.requests.at(-1).fields.input.action, 'selected')
  }

  // WHATWG URL normalizes in-project dot segments before relativePath inspects segments.
  h.requests.length = 0
  await h.handlers.workFiles.postMessage({ action: 'read', href: 'file:///C:/proj/./a.txt' })
  same(h.requests[0], { type: 'readFile', fields: { projectId: 'p1', path: 'a.txt' } })

  // Valid mixed-case drive URL with hash succeeds.
  h.requests.length = 0
  const okRead = await h.handlers.workFiles.postMessage({ action: 'read', href: 'file:///c:/proj/sub/readme.md#L12' })
  same(okRead, { kind: 'text', text: 'hello' })
  same(h.requests[0], { type: 'readFile', fields: { projectId: 'p1', path: 'sub/readme.md' } })

  // TOCTOU: switching active directory mid-read denies stale payload and falls back to local.selected.
  h.setRequestImpl(async (type, fields) => {
    h.requests.push({ type, fields })
    if (type === 'readFile') {
      h.dirEl.title = '/C:/wt'
      return { ok: true, text: 'STALE_SECRET' }
    }
    if (type === 'local') return { ok: true, data: { kind: 'localFallback' } }
    return { ok: true, entries: [] }
  })
  const toctouResult = await h.handlers.workFiles.postMessage({ action: 'read', href: 'file:///C:/proj/secret.txt' })
  same(toctouResult, { kind: 'localFallback' })
  h.dirEl.title = '/C:/proj'

  // Untrusted & non-primary clicks are blocked; trusted left click opens preview.
  const a = h.doc.createElement('a')
  a.setAttribute('href', 'https://example.test/doc')
  h.messages.append(a)
  assert.equal(h.doc.dispatchClick(a, { isTrusted: false }).defaultPrevented, true)
  assert.equal(h.doc.dispatchClick(a, { button: 1 }).defaultPrevented, true)
  assert.equal(h.opened.length, 0)
  h.doc.dispatchClick(a, { isTrusted: true, button: 0 })
  assert.deepEqual(h.opened, [['https://example.test/doc', 0]])

  // Inline code decorator escapes '%' and preserves #L line suffix, ignores <pre> & control chars.
  const codeEl = h.doc.createElement('code')
  codeEl.textContent = 'C:\\proj\\100% done\\file.ts#L42'
  h.messages.append(codeEl)
  const pre = h.doc.createElement('pre')
  const preCode = h.doc.createElement('code')
  preCode.textContent = 'C:\\proj\\inside-pre.ts'
  pre.append(preCode)
  h.messages.append(pre)
  h.observers[0].trigger([{ target: h.messages, addedNodes: [codeEl, pre] }])
  assert.equal(codeEl.dataset.winPreview, 'file:///C:/proj/100%25%20done/file.ts#L42')
  assert.equal(preCode.dataset.winPreview, undefined)

  // showInspectorMenu ignores prototype keys, clamps coords, navigates with arrows/Home/End.
  assert.equal(await h.mod.showInspectorMenu({ items: ['__proto__', 'constructor', 'toString', 'copy'], disabled: ['copy'], x: 50, y: 50 }), '')
  const menuPromise = h.mod.showInspectorMenu({ items: ['__proto__', 'browser', 'terminal', 'files'], disabled: ['terminal'], x: 9999, y: -50 })
  const menu = h.doc.body.querySelector('.win-inspector-menu')
  assert.equal(menu.children.length, 3)
  assert.equal(menu.style.left, '632px')
  assert.equal(menu.style.top, '8px')
  assert.equal(h.doc.activeElement, menu.children[0])
  for (let i = 0; i < 40; i++) {
    const key = pick(rng, ['ArrowDown', 'ArrowUp', 'Home', 'End'])
    menu.onkeydown({ key, preventDefault() {}, stopPropagation() {} })
    assert.ok(h.doc.activeElement === menu.children[0] || h.doc.activeElement === menu.children[2])
  }
  menu.onkeydown({ key: 'End', preventDefault() {}, stopPropagation() {} })
  h.doc.activeElement.click()
  assert.equal(await menuPromise, 'files')
  assert.equal(h.doc.body.querySelectorAll('.win-inspector-menu').length, 0)

  // Shortcut routing respects blocked() state.
  h.win.windowsBrowserShortcut('l')
  assert.equal(h.webInput.selected, true)
  h.webInput.selected = false
  h.inspector.hidden = true
  h.win.windowsBrowserShortcut('l')
  assert.equal(h.webInput.selected, false)
  console.log('PASS inspector-adapter.ts security fuzzing, TOCTOU, grant matrix, menu & shortcut properties')
}

async function testBundledBridge() {
  const rng = makeRng(0x11f06)
  const dir = mkdtempSync(join(tmpdir(), 'cf-b11-winui-bridge-'))
  try {
    const htmlPath = join(dir, 'index.html')
    buildWindowsWorkPage(htmlPath)
    const bridgeCode = [...readFileSync(htmlPath, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1]

    const createBridgeHarness = (grants, { smoke = false, initialSelection = null } = {}) => {
      const { doc, observers, MutationObserver, Node } = createFakeDom()
      const wv = createFakeWebView()
      const { storage, raw } = createFakeStorage(initialSelection ? { selection: initialSelection } : {})
      doc.register('send', doc.createElement('button'))
      const followUp = doc.createElement('div')
      followUp.id = 'followUpSetting'
      const small = doc.createElement('small')
      followUp.append(small)
      doc.body.append(followUp)
      doc.register('attach', doc.createElement('button'))
      const newBtn = doc.register('new', doc.createElement('button'))
      newBtn.title = '新建 (⌘N)'
      newBtn.setAttribute('aria-keyshortcuts', 'Meta+N')
      const picker = doc.register('newThreadPicker', doc.createElement('dialog'))
      const inspector = doc.register('inspector', doc.createElement('div'))
      doc.register('directory', doc.createElement('div'))
      doc.register('inspectorTabs', doc.createElement('div'))
      doc.register('inspectorActions', doc.createElement('div'))
      doc.register('messages', doc.createElement('div'))

      const received = []
      const browserChanges = []
      const speeches = []
      const terminals = []
      let flushResult = true
      let scheduledImpl = async target => ({ ok: true, reason: null, target })
      let workThisOk = true
      const win = createFakeWindow(doc, wv.channel, {
        windowsWorkbench: { grants, smoke },
        receiveWork(data) { if (this !== win) workThisOk = false; received.push(data) },
        flushWorkDrafts: async () => {
          if (flushResult instanceof Error) throw flushResult
          return flushResult
        },
        openScheduledWorkRun: async target => scheduledImpl(target),
        workBrowserChanged(change) { browserChanges.push(change) },
        workSpeechEvent(data) { speeches.push(data) },
        workTerminalOutput(tab, chunk) { terminals.push([tab, chunk]) },
      })
      const ctx = createContext({
        window: win, document: doc, localStorage: storage, innerWidth: 900, innerHeight: 700,
        crypto: { randomUUID }, URL, Map, Set, Object, Promise, Error, Reflect, JSON, Math, Number, String, Array, RegExp,
        decodeURIComponent, encodeURIComponent, MutationObserver, Node,
        navigator: { clipboard: { async writeText() {} } },
      })
      new Script(bridgeCode).runInContext(ctx)
      return {
        win, doc, wv, raw, observers, received, browserChanges, speeches, terminals,
        newBtn, small, picker, inspector,
        isWorkThisOk: () => workThisOk,
        setFlush(val) { flushResult = val },
        setScheduled(fn) { scheduledImpl = fn },
      }
    }

    // Minimal grants: deletes windowsWorkbench, keeps only base ports.
    {
      const h = createBridgeHarness([], { initialSelection: '{"projectId":"p-1","threadId":"bad id!"}' })
      assert.equal(Object.hasOwn(h.win, 'windowsWorkbench'), false)
      same(h.win.initialWorkSelection, { projectId: 'p-1', threadId: null })
      assert.ok(h.win.webkit.messageHandlers.work)
      assert.ok(h.win.webkit.messageHandlers.workCompanionSettings)
      assert.ok(h.win.webkit.messageHandlers.workThreadMenu)
      for (const gated of ['workTerminal', 'workVisual', 'workAttachments', 'workCua', 'workDictation', 'workMcp', 'workQuickDecision', 'workDetails', 'workFiles', 'workBrowser', 'workAutomation']) {
        assert.equal(h.win.webkit.messageHandlers[gated], undefined, `${gated} must be absent without grant`)
      }
      assert.equal(h.newBtn.title, '新建 (Ctrl+N)')
      assert.equal(h.newBtn.getAttribute('aria-keyshortcuts'), 'Control+N')
      assert.equal(h.small.textContent, 'Alt+Enter 使用另一种方式')
    }

    // Full grants generative lifecycle sequence.
    const allGrants = [
      'work.terminal', 'work.visual', 'work.attachments', 'work.cua', 'work.dictation',
      'work.mcp', 'work.browser.automation', 'work.details', 'work.files', 'work.browser',
    ]
    const h = createBridgeHarness(allGrants, { smoke: true })
    assert.ok(h.win.webkit.messageHandlers.workQuickDecision)
    assert.ok(h.win.webkit.messageHandlers.workAutomation)
    assert.ok(h.win.webkit.messageHandlers.workDetails)

    // First valid state transforms drive paths and emits 'loaded' exactly once.
    h.wv.emitMessage({
      ok: true,
      state: {
        projects: [{ id: 'p1', path: 'C:\\repo\\app' }],
        threads: [{ id: 't1', worktreePath: 'D:\\wt\\one' }],
      },
    })
    h.wv.emitMessage({ ok: true, state: { projects: 'malformed', threads: null } })
    same(await h.win.webkit.messageHandlers.workAttachments.postMessage({ action: 'suggest', root: '/C:/repo/app' }), [])
    h.wv.emitMessage({
      ok: true,
      state: {
        projects: [{ id: 'p1', path: 'C:\\repo\\app' }],
        threads: [{ id: 't1', worktreePath: 'D:\\wt\\one' }],
      },
    })
    assert.equal(h.received[0].state.projects[0].path, '/C:/repo/app')
    assert.equal(h.received[0].state.threads[0].worktreePath, '/D:/wt/one')
    assert.equal(h.wv.sent.filter(m => m.type === 'loaded').length, 1)

    // rememberSelection writes localStorage without sending to webview.
    const sentBefore = h.wv.sent.length
    h.win.webkit.messageHandlers.work.postMessage({ type: 'rememberSelection', projectId: 'ok.id:1', threadId: '../bad' })
    assert.equal(h.wv.sent.length, sentBefore)
    assert.deepEqual(JSON.parse(h.raw.get('selection')), { projectId: 'ok.id:1', threadId: null })

    // QuickDecision requires reply.quickDecision.
    const qdPromise = h.win.webkit.messageHandlers.workQuickDecision.postMessage({ action: 'status' })
    const qdReq = h.wv.sent.at(-1)
    h.wv.emitMessage({ requestId: qdReq.requestId, ok: true })
    await assert.rejects(() => qdPromise, /无法读取快速决策状态/)

    // Attachments suggest matches only active non-scratch project / active worktree.
    same(await h.win.webkit.messageHandlers.workAttachments.postMessage({ action: 'suggest', root: '/C:/unknown' }), [])
    const sugPromise = h.win.webkit.messageHandlers.workAttachments.postMessage({ action: 'suggest', root: '/C:/repo/app', trigger: '@', query: 'a' })
    const sugReq = h.wv.sent.at(-1)
    assert.equal(sugReq.projectId, 'p1')
    h.wv.emitMessage({ requestId: sugReq.requestId, ok: true, data: ['a.ts'] })
    same(await sugPromise, ['a.ts'])

    // Disconnected rejects in-flight, blocks new requests, resets only on ok:true + state.
    const inflight = h.win.webkit.messageHandlers.workTerminal.postMessage({ cmd: 'ls' })
    h.wv.emitMessage({ type: 'disconnected' })
    await assert.rejects(() => inflight, /工作台连接已断开/)
    await assert.rejects(() => h.win.webkit.messageHandlers.workTerminal.postMessage({ cmd: 'pwd' }), /工作台连接已断开/)
    h.wv.emitMessage({ ok: false, state: { projects: [], threads: [] } })
    await assert.rejects(() => h.win.webkit.messageHandlers.workTerminal.postMessage({ cmd: 'pwd' }), /工作台连接已断开/)
    h.wv.emitMessage({ ok: true, state: { projects: [], threads: [] } })
    const afterReconnect = h.win.webkit.messageHandlers.workTerminal.postMessage({ cmd: 'ok' })
    const reconReq = h.wv.sent.at(-1)
    h.wv.emitMessage({ requestId: reconReq.requestId, ok: true, data: 'done' })
    assert.equal(await afterReconnect, 'done')

    // Randomized message / scheduled jump / flush / shortcut sequence.
    for (let step = 0; step < 200; step++) {
      const r = rng()
      if (r < 0.25) {
        const mode = pick(rng, ['ok', 'fail', 'null', 'throw'])
        if (mode === 'ok') h.setScheduled(async () => ({ ok: true }))
        else if (mode === 'fail') h.setScheduled(async () => ({ ok: false, reason: 'missing' }))
        else if (mode === 'null') h.setScheduled(async () => null)
        else h.setScheduled(() => { throw new Error('boom') })
        await Promise.all(h.wv.emitMessage({
          type: 'openScheduledWorkRun', requestId: 'j-' + step, projectId: 'p', threadId: 't', turnId: 'u',
        }))
        const reply = h.wv.sent.at(-1)
        assert.equal(reply.type, 'scheduledWorkRunOpened')
        assert.equal(reply.requestId, 'j-' + step)
        assert.equal(reply.ok, mode === 'ok')
      } else if (r < 0.45) {
        const mode = pick(rng, [true, false, new Error('disk')])
        h.setFlush(mode)
        await Promise.all(h.wv.emitMessage({ type: 'flush' }))
        assert.equal(h.wv.sent.at(-1).type, mode === true ? 'flushed' : 'flushFailed')
      } else if (r < 0.6) {
        const msgType = pick(rng, ['browser', 'appearance'])
        const count = h.wv.sent.length
        const recvCount = h.received.length
        await Promise.all(h.wv.emitMessage({ type: msgType, id: 'b-' + step, payload: step }))
        assert.equal(h.received.length, recvCount, 'bridge must ignore ' + msgType)
        if (msgType === 'appearance') assert.equal(h.wv.sent.length, count)
        else {
          assert.equal(h.wv.sent.length, count + 1)
          assert.equal(h.wv.sent.at(-1).type, 'browserTarget')
        }
      } else if (r < 0.75) {
        h.wv.emitMessage({ type: 'browserChanged', tab: 't', title: 'X' })
        assert.equal(Object.hasOwn(h.browserChanges.at(-1), 'type'), false)
      } else {
        const inTerm = rng() < 0.5
        const ev = {
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
          isComposing: false,
          keyCode: 78,
          code: 'KeyN',
          key: 'n',
          target: { id: 'draft', closest: sel => sel === '.terminal-panel' && inTerm },
          getModifierState: () => false,
        }
        h.win.dispatchEvent('keydown', ev, true)
        assert.equal(ev.metaKey, !inTerm)
        assert.equal(ev.ctrlKey, inTerm)
      }
    }

    // Smoke error reporting truncates to 300 chars.
    h.win.dispatchEvent('error', { message: 'E'.repeat(500) }, false)
    assert.equal(h.wv.sent.at(-1).type, 'pageError')
    assert.equal(h.wv.sent.at(-1).message.length, 300)
    assert.equal(h.isWorkThisOk(), true)
    assert.equal(h.wv.badThis(), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log('PASS bridge.ts bundled IIFE generative sequence (grants, disconnect/reconnect, scheduled jump, flush, shortcuts)')
}

testBuildAndPureJs()
await testStandaloneChannelBridge('appearance.ts', 'fishAppearance', 'skinId', 'appearance', true)
await testStandaloneChannelBridge('welcome.ts', 'fishWelcome', 'welcomeId', 'welcome', false)
await testSettingsAdapter()
await testBrowserAutomation()
await testInspectorAdapter()
await testBundledBridge()
console.log('PASS b11 winui property suite')
