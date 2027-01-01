import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import {
  normalizeSettledRetentionDays,
  parseSettledRetentionDaysInput,
} from '../algorithms/settled-retention.ts'
import { mountSettledRetentionSettings } from '../settled-retention-settings.ts'
import { parseCallMonitorData, parseTaskAnalysisData } from '../monitor-data.ts'
import { syncLocale } from '../../i18n.ts'

const workDir = new URL('../', import.meta.url)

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

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

async function bundleCjs(relPath, { externals = [], plugins = [], define = {} } = {}) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relPath, workDir))],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    external: externals,
    plugins,
    define,
  })
  return result.outputFiles[0].text
}

// Minimal independent fake DOM node covering EventTarget, attributes, classes, dataset, and options.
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

class FakeOption {
  constructor(text = '', value = text) {
    this.textContent = String(text)
    this.label = String(text)
    this.value = String(value)
  }
  cloneNode() { return new FakeOption(this.textContent, this.value) }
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
    this.classList = new FakeClassList()
    this.hidden = false
    this.disabled = false
    this.checked = false
    this.indeterminate = false
    this.value = ''
    this.type = ''
    this.id = ''
    this.title = ''
    this.tabIndex = 0
    this.maxLength = 0
    this.rows = 0
    this.required = false
    this.placeholder = ''
    this.htmlFor = ''
    this.max = 1
    this.position = 0
    this.scrollTop = 0
    this.offsetWidth = 80
    this.options = []
    this.open = false
    this.onclick = null
    this.onchange = null
    this._text = ''
    this.focused = false
    this.selected = false
    this.isConnected = true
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
  get valueAsNumber() { return Number(this.value) }
  setAttribute(name, value) {
    const str = String(value)
    this.attrs.set(name, str)
    if (name === 'id') this.id = str
    else if (name === 'class') this.className = str
    else if (name === 'type') this.type = str
    else if (name === 'value') {
      this.value = str
      if (this.tagName === 'PROGRESS' && this.max > 0) this.position = Number(str) / this.max
    }
  }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
  removeAttribute(name) {
    this.attrs.delete(name)
    if (name === 'value' && this.tagName === 'PROGRESS') { this.value = ''; this.position = -1 }
  }
  hasAttribute(name) { return this.attrs.has(name) }
  append(...nodes) {
    for (const raw of nodes) {
      if (raw == null) continue
      const list = raw.isFragment ? raw.children.splice(0) : [raw]
      for (const node of list) {
        if (typeof node === 'string') {
          this._text += node
          continue
        }
        node.parentElement = this
        this.children.push(node)
      }
    }
  }
  prepend(...nodes) {
    const flat = []
    for (const raw of nodes) if (raw != null) flat.push(raw)
    for (const node of flat) node.parentElement = this
    this.children.unshift(...flat)
  }
  replaceChildren(...nodes) {
    this.children = []
    this._text = ''
    this.options = []
    for (const node of nodes) {
      if (node && this.tagName === 'SELECT' && node.tagName === 'OPTION') this.options.push(node)
      this.append(node)
    }
  }
  add(opt) {
    this.options.push(opt)
    this.append(opt)
  }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children = this.parentElement.children.filter(c => c !== this)
    this.parentElement = null
  }
  focus() {
    this.focused = true
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
  select() { this.selected = true }
  cloneNode() {
    const copy = new FakeElement(this.tagName, this.ownerDocument)
    copy._text = this._text
    copy.value = this.value
    copy.className = this.className
    copy.attrs = new Map(this.attrs)
    copy.dataset = { ...this.dataset }
    copy.children = this.children.map(c => c.cloneNode())
    return copy
  }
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
    const parts = selector.split(/\s+/).filter(Boolean)
    const out = []
    const walk = node => {
      for (const child of node.children) {
        if (matchesChain(child, parts)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  click() {
    if (this.disabled) return
    if (typeof this.onclick === 'function') this.onclick({ target: this })
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
  }
}

class FakeDialogElement extends FakeElement {
  constructor(ownerDoc) { super('dialog', ownerDoc) }
}
class FakeButtonElement extends FakeElement {
  constructor(ownerDoc) { super('button', ownerDoc) }
}
class FakeTemplateElement extends FakeElement {
  constructor(ownerDoc) {
    super('template', ownerDoc)
    this.content = { isFragment: true, children: [], cloneNode: () => ({ isFragment: true, children: [] }) }
  }
}

function matchesSimple(el, part) {
  if (!el || typeof el !== 'object' || !el.tagName) return false
  if (part === ':scope') return true
  let rest = part
  if (rest.startsWith('[')) {
    const m = /^\[([a-zA-Z0-9-]+)(?:="?([^"\]]*)"?)?\]$/.exec(rest)
    if (!m) return false
    const [, attr, expected] = m
    const actual = attr.startsWith('data-')
      ? el.dataset?.[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
      : (el.getAttribute?.(attr) ?? (attr === 'type' ? el.type : null))
    return expected === undefined ? actual != null : String(actual) === expected
  }
  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest)
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false
    rest = rest.slice(tagMatch[1].length)
  }
  while (rest.length) {
    if (rest.startsWith('#')) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest)
      if (!m || el.id !== m[1]) return false
      rest = rest.slice(m[0].length)
    } else if (rest.startsWith('.')) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest)
      if (!m || !el.classList.contains(m[1])) return false
      rest = rest.slice(m[0].length)
    } else if (rest.startsWith('[')) {
      const end = rest.indexOf(']')
      if (end < 0 || !matchesSimple(el, rest.slice(0, end + 1))) return false
      rest = rest.slice(end + 1)
    } else if (rest === ':not([hidden])') {
      return !el.hidden
    } else {
      return false
    }
  }
  return true
}

function matchesChain(el, parts) {
  if (!parts.length) return false
  if (!matchesSimple(el, parts[parts.length - 1])) return false
  let idx = parts.length - 2
  let directOnly = false
  let cur = el.parentElement
  while (idx >= 0) {
    if (parts[idx] === '>') { directOnly = true; idx--; continue }
    if (!cur) return false
    if (parts[idx] === ':scope') return true
    if (matchesSimple(cur, parts[idx])) {
      idx--
      directOnly = false
      cur = cur.parentElement
      continue
    }
    if (directOnly) return false
    cur = cur.parentElement
  }
  return true
}

function createFakeEnv() {
  const byId = new Map()
  const docListeners = new EventTarget()
  const winListeners = new EventTarget()
  const doc = {
    activeElement: null,
    documentElement: new FakeElement('html'),
    createElement(tag) {
      const lower = String(tag).toLowerCase()
      if (lower === 'dialog') return new FakeDialogElement(doc)
      if (lower === 'button') return new FakeButtonElement(doc)
      if (lower === 'template') return new FakeTemplateElement(doc)
      return new FakeElement(lower, doc)
    },
    createElementNS(_ns, tag) { return new FakeElement(tag, doc) },
    createDocumentFragment() {
      return {
        isFragment: true,
        children: [],
        append(...nodes) { for (const n of nodes) if (n != null) this.children.push(n) },
      }
    },
    getElementById(id) { return byId.get(id) ?? null },
    register(id, el) { el.id = id; byId.set(id, el); return el },
    addEventListener: docListeners.addEventListener.bind(docListeners),
    removeEventListener: docListeners.removeEventListener.bind(docListeners),
    dispatchEvent: docListeners.dispatchEvent.bind(docListeners),
  }
  doc.documentElement.ownerDocument = doc
  const win = {
    document: doc,
    webkit: { messageHandlers: {} },
    ChonkyFishUI: null,
    addEventListener: winListeners.addEventListener.bind(winListeners),
    removeEventListener: winListeners.removeEventListener.bind(winListeners),
    dispatchEvent: winListeners.dispatchEvent.bind(winListeners),
  }
  return { doc, win, Option: FakeOption }
}

// ---------------------------------------------------------------------------
// 1. algorithms/settled-retention.ts property test (independent oracle)
// ---------------------------------------------------------------------------
test('property: settled-retention parse & normalize match independent oracle across default and custom policies', () => {
  const rng = mulberry32(0x5e771e01)
  const oracleValid = (days, p) =>
    typeof days === 'number' && Number.isInteger(days) && (days === p.disabledValue || (days >= p.minDays && days <= p.maxDays))
  const oracleParse = (raw, p) => {
    if (typeof raw === 'number') {
      if (!Number.isSafeInteger(raw)) return { ok: false, code: 'invalid' }
      return oracleValid(raw, p) ? { ok: true, days: raw } : { ok: false, code: 'range', min: p.minDays, max: p.maxDays }
    }
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (text.length === 0) return { ok: false, code: 'empty' }
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      if (code < 48 || code > 57) return { ok: false, code: 'invalid' }
    }
    const num = Number(text)
    if (!Number.isSafeInteger(num) || !oracleValid(num, p)) {
      return { ok: false, code: 'range', min: p.minDays, max: p.maxDays }
    }
    return { ok: true, days: num }
  }

  const policies = [DESKTOP.work.settledRetention]
  for (let i = 0; i < 20; i++) {
    const minDays = randInt(rng, 1, 10)
    const maxDays = minDays + randInt(rng, 0, 500)
    policies.push({ disabledValue: 0, minDays, maxDays, defaultDays: randInt(rng, minDays, maxDays) })
  }

  const corpus = [
    undefined, null, '', '   ', '\t\n', '0', '00', '007', '-0', '-1', '+7', '3.5', '1e2', '30d', '1 0',
    '999999999999999999', String(Number.MAX_SAFE_INTEGER), String(Number.MAX_SAFE_INTEGER + 1),
    0, -0, -1, 0.5, 1, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1,
    true, false, {}, [], Symbol('x'),
  ]

  for (const policy of policies) {
    const samples = [...corpus]
    for (let i = 0; i < 120; i++) {
      const kind = randInt(rng, 0, 4)
      if (kind === 0) samples.push(randInt(rng, -5, policy.maxDays + 20))
      else if (kind === 1) samples.push(`  ${randInt(rng, -5, policy.maxDays + 20)}  `)
      else if (kind === 2) samples.push('0'.repeat(randInt(rng, 1, 3)) + randInt(rng, 0, policy.maxDays + 5))
      else if (kind === 3) samples.push(`${randInt(rng, 0, 99)}.${randInt(rng, 1, 99)}`)
      else samples.push(pick(rng, ['+1', '1e3', '10天', ' 7 8 ', 'abc', '\u00a05\u00a0']))
    }
    for (const raw of samples) {
      const gotNorm = normalizeSettledRetentionDays(raw, policy)
      const expNorm = oracleValid(raw, policy) ? raw : policy.defaultDays
      assert.equal(gotNorm, expNorm)
      assert.equal(normalizeSettledRetentionDays(gotNorm, policy), gotNorm)

      const gotParse = parseSettledRetentionDaysInput(raw, policy)
      const expParse = oracleParse(raw, policy)
      assert.deepEqual(gotParse, expParse)
      if (gotParse.ok) {
        const canonical = gotParse.days === 0 ? 0 : gotParse.days
        assert.equal(normalizeSettledRetentionDays(gotParse.days, policy), gotParse.days)
        assert.deepEqual(parseSettledRetentionDaysInput(String(gotParse.days), policy), { ok: true, days: canonical })
      }
    }
  }
})

// ---------------------------------------------------------------------------
// 2. settled-retention-settings.ts state-machine property test
// ---------------------------------------------------------------------------
test('property: settled-retention-settings guards reset epoch, dirty draft, IME enter, locale switch, and dispose', async t => {
  t.after(() => syncLocale({ resolvedLocale: 'zh-CN' }))
  const policy = DESKTOP.work.settledRetention

  // Missing group / missing policy safe no-ops.
  const hiddenGroup = { hidden: false, textContent: '', className: '', setAttribute() {}, removeAttribute() {}, querySelector() { return null } }
  const noop1 = mountSettledRetentionSettings(null, { async setSettledRetentionDays() { throw new Error('boom') } }, policy)
  noop1.sync({ ready: true, busy: false, state: {} }); noop1.reset(); noop1.dispose()
  const noop2 = mountSettledRetentionSettings(hiddenGroup, { async setSettledRetentionDays() { throw new Error('boom') } }, null)
  assert.equal(hiddenGroup.hidden, true)
  noop2.sync({ ready: true, busy: false, state: {} }); noop2.reset(); noop2.dispose()

  const rng = mulberry32(0x5e771e02)
  const makeNode = id => {
    const attrs = new Map()
    const node = new EventTarget()
    Object.assign(node, {
      id, hidden: false, disabled: false, value: '', textContent: '', className: '', focused: false,
      focus() { this.focused = true },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
      removeAttribute(k) { attrs.delete(k) },
    })
    return node
  }
  const ids = [
    'settledRetentionHeading', 'settledRetentionLabel', 'settledRetentionStatus', 'settledRetentionHelp',
    'settledRetentionDays', 'settledRetentionUnit', 'saveSettledRetention', 'settledRetentionWarning',
    'settledRetentionFeedback',
  ]
  const nodes = Object.fromEntries(ids.map(id => [id, makeNode(id)]))
  const group = makeNode('settledRetentionGroup')
  group.querySelector = sel => nodes[sel.replace(/^#/, '')] ?? null

  const inflight = []
  const workspace = {
    setSettledRetentionDays(days) {
      const d = Promise.withResolvers()
      inflight.push({ days, ...d })
      return d.promise
    },
  }
  const ctrl = mountSettledRetentionSettings(group, workspace, policy)
  t.after(() => ctrl.dispose())

  let model = {
    savedDays: policy.defaultDays, ready: false, busy: false, saving: false, dirty: false,
    feedbackKind: 'none', resetEpoch: 0, activeEpoch: 0, locale: 'zh-CN', value: String(policy.defaultDays),
  }
  const checkInvariants = step => {
    assert.equal(nodes.settledRetentionDays.disabled, !model.ready || model.busy || model.saving, `${step}: input disabled`)
    assert.equal(nodes.saveSettledRetention.disabled, !model.ready || model.busy || model.saving || !model.dirty, `${step}: save disabled`)
    assert.equal(nodes.settledRetentionDays.value, model.value, `${step}: input value`)
    if (model.feedbackKind === 'none') assert.equal(nodes.settledRetentionFeedback.hidden, true, `${step}: feedback hidden`)
    else assert.equal(nodes.settledRetentionFeedback.hidden, false, `${step}: feedback visible`)
    if (model.feedbackKind === 'saved') assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'status')
    if (model.feedbackKind === 'error' || model.feedbackKind === 'validation') {
      assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'alert')
    }
    assert.equal(nodes.settledRetentionDays.getAttribute('aria-invalid'), model.feedbackKind === 'validation' ? 'true' : null)
  }

  for (let i = 0; i < 200; i++) {
    const action = pick(rng, ['sync', 'input', 'enter-ime', 'enter', 'click', 'reset', 'resolve', 'reject', 'locale'])
    if (action === 'sync') {
      const nextReady = rng() > 0.2
      const nextBusy = rng() > 0.8
      const nextDays = pick(rng, [undefined, -1, 0, 1, 7, 30, 3650, 9999])
      const supports = rng() > 0.1
      ctrl.sync({ ready: nextReady, busy: nextBusy, state: { supportsSettlement: supports, settledRetentionDays: nextDays } })
      model.ready = nextReady; model.busy = nextBusy
      model.savedDays = normalizeSettledRetentionDays(nextDays, policy)
      if (!model.saving && !model.dirty) model.value = String(model.savedDays)
      assert.equal(group.hidden, !supports)
    } else if (action === 'input' && !model.saving) {
      const nextVal = pick(rng, ['', '0', '7', '30', '3651', '-2', '3.5', '15'])
      nodes.settledRetentionDays.value = nextVal
      nodes.settledRetentionDays.dispatchEvent(new Event('input'))
      model.value = nextVal
      const parsed = parseSettledRetentionDaysInput(nextVal, policy)
      model.dirty = !(parsed.ok && parsed.days === model.savedDays)
      if (model.feedbackKind === 'saved' || model.feedbackKind === 'error') model.feedbackKind = 'none'
      else if (model.feedbackKind === 'validation') model.feedbackKind = parsed.ok ? 'none' : 'validation'
    } else if (action === 'enter-ime') {
      const ev = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing: true })
      const countBefore = inflight.length
      nodes.settledRetentionDays.dispatchEvent(ev)
      assert.equal(ev.defaultPrevented, false)
      assert.equal(inflight.length, countBefore)
    } else if (action === 'enter' || action === 'click') {
      if (action === 'enter') {
        const ev = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing: false })
        nodes.settledRetentionDays.dispatchEvent(ev)
        assert.equal(ev.defaultPrevented, true)
      } else {
        nodes.saveSettledRetention.dispatchEvent(new Event('click'))
      }
      if (!model.saving && model.ready && !model.busy) {
        const parsed = parseSettledRetentionDaysInput(model.value, policy)
        if (!parsed.ok) { model.dirty = true; model.feedbackKind = 'validation' }
        else if (parsed.days === model.savedDays) { model.value = String(model.savedDays); model.dirty = false; model.feedbackKind = 'none' }
        else { model.saving = true; model.activeEpoch = model.resetEpoch; model.feedbackKind = 'none' }
      }
    } else if (action === 'reset') {
      ctrl.reset()
      model.resetEpoch++
      if (!model.saving) { model.dirty = false; model.feedbackKind = 'none'; model.value = String(model.savedDays) }
    } else if ((action === 'resolve' || action === 'reject') && inflight.length) {
      const req = inflight.shift()
      if (action === 'resolve') {
        const ret = pick(rng, [req.days, 14, -5, undefined])
        req.resolve(ret)
        await flushMicrotasks()
        model.savedDays = normalizeSettledRetentionDays(ret, policy)
        model.value = String(model.savedDays)
        model.dirty = false
        model.feedbackKind = model.activeEpoch === model.resetEpoch ? 'saved' : 'none'
      } else {
        req.reject(pick(rng, [new Error('磁盘只读'), new Error('   '), null, 'boom']))
        await flushMicrotasks()
        if (model.activeEpoch === model.resetEpoch) {
          const parsed = parseSettledRetentionDaysInput(model.value, policy)
          model.dirty = !(parsed.ok && parsed.days === model.savedDays)
          model.feedbackKind = 'error'
        } else {
          model.dirty = false; model.feedbackKind = 'none'; model.value = String(model.savedDays)
        }
      }
      model.saving = false
    } else if (action === 'locale') {
      model.locale = model.locale === 'zh-CN' ? 'en' : 'zh-CN'
      syncLocale({ resolvedLocale: model.locale })
      assert.equal(nodes.settledRetentionHeading.textContent, model.locale === 'en' ? 'Archived Session Cleanup' : '收尾会话清理')
    }
    checkInvariants(`step-${i}-${action}`)
  }

  // Dispose stops in-flight resolution and locale changes from mutating DOM.
  ctrl.sync({ ready: true, busy: false, state: { supportsSettlement: true, settledRetentionDays: 30 } })
  nodes.settledRetentionDays.value = '9'
  nodes.settledRetentionDays.dispatchEvent(new Event('input'))
  nodes.saveSettledRetention.dispatchEvent(new Event('click'))
  assert.ok(inflight.length >= 1)
  const snapshotHeading = nodes.settledRetentionHeading.textContent
  const snapshotFeedback = nodes.settledRetentionFeedback.textContent
  const snapshotValue = nodes.settledRetentionDays.value
  ctrl.dispose()
  syncLocale({ resolvedLocale: model.locale === 'zh-CN' ? 'en' : 'zh-CN' })
  while (inflight.length) inflight.shift().resolve(9)
  await flushMicrotasks()
  assert.equal(nodes.settledRetentionHeading.textContent, snapshotHeading)
  assert.equal(nodes.settledRetentionFeedback.textContent, snapshotFeedback)
  assert.equal(nodes.settledRetentionDays.value, snapshotValue)
})

// ---------------------------------------------------------------------------
// 3. storage-settings.tsx external-store state machine + zero-useEffect React mount
// ---------------------------------------------------------------------------
async function loadStorageHarness() {
  let active = null
  const metrics = { subscriptions: 0, unsubscriptions: 0, effectCalls: 0, writesAfterUnmount: 0, renders: 0 }
  const jsxRuntime = {
    Fragment: Symbol('Fragment'),
    jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
    jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
  }
  const react = {
    Fragment: jsxRuntime.Fragment,
    useEffect() {
      metrics.effectCalls++
      throw new Error('StorageSettings must not call useEffect')
    },
    useLayoutEffect() {
      metrics.effectCalls++
      throw new Error('StorageSettings must not call useLayoutEffect')
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const target = active
      if (!target.subscribed) {
        target.subscribed = true
        metrics.subscriptions++
        target.unsubscribe = subscribe(() => {
          if (!target.mounted) { metrics.writesAfterUnmount++; return }
          render()
        })
      }
      return getSnapshot()
    },
  }
  const render = () => {
    if (!active || !active.mounted) return
    metrics.renders++
    pane.tree = active.type(active.props)
  }
  const pane = { tree: null }
  const reactDom = { flushSync: fn => fn() }
  const reactDomClient = {
    createRoot: () => ({
      render(el) {
        if (el == null) {
          if (active) { active.mounted = false; active.unsubscribe?.(); metrics.unsubscriptions++ }
          active = null; pane.tree = null; return
        }
        active = { type: el.type, props: el.props, mounted: true, subscribed: false, unsubscribe: null }
        render()
      },
      unmount() {
        if (active) {
          active.mounted = false
          active.unsubscribe?.()
          metrics.unsubscriptions++
          active = null
        }
        pane.tree = null
      },
    }),
  }
  const i18nStub = `export const currentLocale = () => 'zh-CN'
export const t = (k, p) => p ? k + ':' + JSON.stringify(p) : k
export const useLocale = () => 'zh-CN'`
  const bundle = await bundleCjs('./storage-settings.tsx', {
    externals: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
    plugins: [{
      name: 'stub-i18n',
      setup(b) {
        b.onResolve({ filter: /^\.\.\/i18n\.ts$/ }, () => ({ path: 'i18n', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: i18nStub, loader: 'js' }))
      },
    }],
  })
  const mod = { exports: {} }
  const deps = { react, 'react/jsx-runtime': jsxRuntime, 'react-dom': reactDom, 'react-dom/client': reactDomClient }
  vm.runInNewContext(bundle, {
    module: mod, exports: mod.exports,
    require: id => {
      if (!(id in deps)) throw new Error(`Unexpected import: ${id}`)
      return deps[id]
    },
  })
  const kids = n => n?.props?.children == null ? [] : [n.props.children].flat(Infinity).filter(c => c != null && typeof c !== 'boolean')
  const isEl = n => n != null && typeof n === 'object' && 'props' in n && 'type' in n
  const findAll = (n, pred, out = []) => {
    if (isEl(n)) { if (pred(n)) out.push(n); for (const c of kids(n)) findAll(c, pred, out) }
    return out
  }
  const textOf = n => isEl(n) ? kids(n).map(textOf).join('') : (n == null || typeof n === 'boolean' ? '' : String(n))
  return { ...mod.exports, pane, metrics, findAll, textOf }
}

test('property: storage-settings eliminates useEffect, enforces scan/cancel/reopen/clearCache ordering, and survives dispose', async () => {
  const h = await loadStorageHarness()
  // formatBytes edge & boundary cases.
  for (const [input, expected] of [
    [undefined, '0 B'], [NaN, '0 B'], [-Infinity, '0 B'], [-1, '0 B'], [0, '0 B'],
    [1023, '1023 B'], [1024, '1 KB'], [10 * 1024, '10 KB'], [100 * 1024, '100 KB'],
    [1024 ** 2 * 1.234, '1.23 MB'], [1024 ** 5, '1024 TB'],
  ]) assert.equal(h.formatBytes(input), expected)

  const reportOf = (tag, bytes = 1024) => ({
    totalBytes: bytes, totalFiles: 2, reclaimableBytes: bytes, reclaimableFiles: 1,
    partial: false, scannedAt: 1_700_000_000_000, durationMs: 5,
    segments: [{ id: 'worktrees', bytes, percent: 100, color: '#3b82f6' }],
    categories: [{
      id: tag, bytes, files: 1, exists: true, partial: false, manageSection: '', cleanable: true, color: '#3b82f6',
      percent: 100, topItems: [{ name: `${tag}.bin`, bytes }],
    }],
  })

  // Randomized async interleaving oracle on createStorageController.
  const rng = mulberry32(0x5e771e03)
  const pending = []
  const ctrl = h.createStorageController({
    storage(input) {
      const req = Promise.withResolvers()
      pending.push({ input, ...req })
      return req.promise
    },
  })
  let model = { live: true, scanning: false, cleaning: false, scanId: 0, report: null, error: '', notice: '', expanded: new Set() }
  let seenNotifications = 0
  ctrl.subscribe(() => { seenNotifications++ })

  for (let i = 0; i < 240; i++) {
    const op = pick(rng, ['scan', 'force', 'cancel', 'clear', 'toggle', 'resolve', 'reject'])
    if (op === 'scan' || op === 'force') {
      const force = op === 'force'
      void ctrl.scan(force)
      if (model.live && !model.cleaning && (!model.scanning || force)) {
        const id = ++model.scanId
        model.scanning = true; model.error = ''; if (force) model.notice = ''
        pending[pending.length - 1].meta = { kind: 'scan', id }
      }
    } else if (op === 'cancel') {
      void ctrl.cancel()
      if (model.live && model.scanning) {
        const id = ++model.scanId
        model.scanning = false
        pending[pending.length - 1].meta = { kind: 'cancel', id }
      }
    } else if (op === 'clear') {
      void ctrl.clearCache()
      if (model.live && !model.cleaning && !model.scanning) {
        model.cleaning = true; model.error = ''; model.notice = ''
        pending[pending.length - 1].meta = { kind: 'clear' }
      }
    } else if (op === 'toggle') {
      const key = pick(rng, ['worktrees', 'browserCache', '__proto__', 'constructor', 'toString'])
      ctrl.toggleCategory(key)
      if (model.expanded.has(key)) model.expanded.delete(key)
      else model.expanded.add(key)
    } else if (pending.length) {
      const idx = randInt(rng, 0, pending.length - 1)
      const [item] = pending.splice(idx, 1)
      const meta = item.meta
      if (op === 'resolve') {
        if (meta.kind === 'scan') {
          const rep = rng() > 0.25 ? reportOf(`s${meta.id}`, meta.id * 1024) : null
          item.resolve(rep ? { report: rep } : {})
          await flushMicrotasks()
          if (model.live && meta.id === model.scanId) {
            model.scanning = false
            if (rep) model.report = rep
          }
        } else if (meta.kind === 'cancel') {
          const rep = rng() > 0.4 ? reportOf(`c${meta.id}`, 512) : undefined
          item.resolve(rep ? { report: rep } : null)
          await flushMicrotasks()
          if (model.live && meta.id === model.scanId && rep) model.report = rep
        } else {
          const removedCount = pick(rng, [0, 2])
          const freedBytes = pick(rng, [0, 2048, NaN])
          const rep = rng() > 0.2 ? reportOf('after-clean', 0) : undefined
          item.resolve({ removedCount, freedBytes, report: rep })
          await flushMicrotasks()
          if (model.live) {
            model.cleaning = false
            if (rep) model.report = rep
            model.notice = removedCount > 0
              ? `settings.storage.cleaned:${JSON.stringify({ size: h.formatBytes(freedBytes), count: removedCount })}`
              : 'settings.storage.nothingToClean'
          }
        }
      } else {
        item.reject(pick(rng, [new Error(`err-${i}`), null]))
        await flushMicrotasks()
        if (meta.kind === 'scan' && model.live && meta.id === model.scanId) {
          model.scanning = false
          model.error = `err-${i}` && (i >= 0) ? (item.err ?? ctrl.getSnapshot().error) : ''
        } else if (meta.kind === 'clear' && model.live) {
          model.cleaning = false
        }
      }
    }
    const snap = ctrl.getSnapshot()
    assert.equal(snap.scanning, model.scanning, `step ${i} (${op}): scanning`)
    assert.equal(snap.cleaning, model.cleaning, `step ${i} (${op}): cleaning`)
    assert.equal(snap.report?.totalBytes ?? null, model.report?.totalBytes ?? null, `step ${i} (${op}): report`)
    assert.deepEqual([...snap.expanded].sort(), [...model.expanded].sort(), `step ${i} (${op}): expanded`)
  }
  ctrl.dispose()
  const notifiesAfterDispose = seenNotifications
  while (pending.length) pending.shift().resolve({ report: reportOf('late', 999999) })
  await flushMicrotasks()
  assert.equal(seenNotifications, notifiesAfterDispose)

  // parseStorageResponse preserves valid reports/counts and tolerates null, undefined, or missing optionals.
  assert.equal(h.parseStorageResponse(null), null)
  assert.equal(h.parseStorageResponse(undefined), null)
  assert.deepEqual(structuredClone(h.parseStorageResponse({ report: null, removedCount: 2, freedBytes: 512 })), { report: null, removedCount: 2, freedBytes: 512 })
  assert.deepEqual(structuredClone(h.parseStorageResponse({ report: { bad: true }, removedCount: 0 })), { removedCount: 0 })
  const optionalReport = {
    totalBytes: 100, totalFiles: 1, reclaimableBytes: 0, partial: false, scannedAt: 1,
    segments: [],
    categories: [{ id: 'worktrees', bytes: 100, files: 1, partial: false, color: '#3b82f6', percent: 100 }],
  }
  assert.deepEqual(structuredClone(h.parseStorageResponse({ report: optionalReport })), { report: optionalReport })

  // Real TSX mountStorageSettings close -> reopen race + zero useEffect + clean unmount.
  const reqs = []
  const view = h.mountStorageSettings({}, {
    storage(input) {
      const r = Promise.withResolvers()
      reqs.push({ input, ...r })
      return r.promise
    },
  })
  assert.equal(h.metrics.effectCalls, 0)
  assert.equal(h.metrics.subscriptions, 1)
  view.show(true) // scan #1
  assert.equal(reqs.length, 1)
  assert.deepEqual({ ...reqs[0].input }, { action: 'scan', force: false })
  view.show(true) // dedup while scanning
  assert.equal(reqs.length, 1)
  view.show(false) // cancel #2
  assert.equal(reqs.length, 2)
  assert.deepEqual({ ...reqs[1].input }, { action: 'cancel' })
  view.show(true) // reopen scan #3
  assert.equal(reqs.length, 3)
  assert.deepEqual({ ...reqs[2].input }, { action: 'scan', force: false })

  // Late scan #1 and cancel #2 with stale reports must not commit.
  reqs[0].resolve({ report: reportOf('stale-scan', 111) })
  reqs[1].resolve({ report: reportOf('stale-cancel', 222) })
  await flushMicrotasks()
  assert.equal(h.textOf(h.findAll(h.pane.tree, n => n.props.className === 'storage-total-value')[0]), '—')

  // Fresh scan #3 commits.
  reqs[2].resolve({ report: reportOf('fresh', 4096) })
  await flushMicrotasks()
  assert.equal(h.textOf(h.findAll(h.pane.tree, n => n.props.className === 'storage-total-value')[0]), '4 KB')

  // Dispose unsubscribes and ignores late clearCache / scan completions.
  view.show(true) // scan #4
  view.dispose()
  const rendersBefore = h.metrics.renders
  assert.equal(h.metrics.unsubscriptions, 1)
  reqs[3].resolve({ report: reportOf('after-dispose', 9999) })
  view.show(true)
  await flushMicrotasks()
  assert.equal(reqs.length, 4)
  assert.equal(h.metrics.renders, rendersBefore)
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.equal(h.metrics.effectCalls, 0)
})

// ---------------------------------------------------------------------------
// 4. agent-roles-settings.ts regression & property test
// ---------------------------------------------------------------------------
test('property: agent-roles-settings enforces concurrency bounds, draft preservation, keyboard nav, prototype safety, and dispose', async () => {
  const { doc, win } = createFakeEnv()
  const limits = { maxRoles: 6, minConcurrent: 1, maxConcurrent: 8 }
  const destroyed = []
  win.ChonkyFishUI = {
    enhanceSelect() {
      const handle = { sync() {}, destroy() { destroyed.push(handle) } }
      return handle
    },
  }
  let localeListener = () => {}
  const i18nStub = `export const onLocaleChange = fn => { globalThis.__arLocale = fn; return () => { globalThis.__arLocale = null } }
export const t = (k, p) => p ? k + ':' + JSON.stringify(p) : k`
  const bundle = await bundleCjs('./agent-roles-settings.ts', {
    define: { 'globalThis.__AGENT_ROLES_LIMITS__': JSON.stringify(limits) },
    plugins: [{
      name: 'stub-deps',
      setup(b) {
        b.onResolve({ filter: /^\.\.\/i18n\.ts$/ }, () => ({ path: 'i18n', namespace: 'stub' }))
        b.onLoad({ filter: /^i18n$/, namespace: 'stub' }, () => ({ contents: i18nStub, loader: 'js' }))
        b.onResolve({ filter: /^\.\/timeline\.ts$/ }, () => ({ path: 'timeline', namespace: 'stub' }))
        b.onLoad({ filter: /^timeline$/, namespace: 'stub' }, () => ({
          contents: `export const element = (tag, text = '', className = '') => { const n = document.createElement(tag); n.className = className; n.textContent = text; return n }`,
          loader: 'js',
        }))
      },
    }],
  })
  const mod = { exports: {} }
  const ctx = {
    module: mod, exports: mod.exports, window: win, document: doc,
    Element: FakeElement, HTMLTemplateElement: FakeTemplateElement, HTMLButtonElement: FakeButtonElement,
    Event, console, Math, Set, Map, Number, Object, Array, String, Boolean, JSON, Error, Promise,
    __arLocale: null,
  }
  vm.runInNewContext(bundle, ctx)
  localeListener = () => ctx.__arLocale?.()

  const root = doc.createElement('div')
  const calls = []
  const queue = []
  const baseRoles = [
    { id: 'coding', title: '编码', providerId: 'toString', model: 'm-unknown', effort: 'high', whenToUse: '写代码', avatarId: '' },
    { id: 'review', title: '审查', providerId: 'codex', model: 'gpt-5', effort: 'medium', whenToUse: '审查', avatarId: 'shark' },
  ]
  const providers = [
    { id: 'codex', driver: 'codex', name: 'Codex', enabled: true, available: true, models: [{ id: 'gpt-5', name: 'GPT-5', efforts: ['low', 'medium', 'high'] }] },
    { id: 'toString', driver: 'toString', enabled: true, available: true, models: [] },
  ]
  const ctrl = mod.exports.mountAgentRolesSettings(root, {
    agentRoles(input) {
      calls.push(input)
      const r = Promise.withResolvers()
      queue.push({ input, ...r })
      return r.promise
    },
  })

  // Empty state still exposes concurrency & add/reset controls.
  assert.ok(root.querySelector('.agent-role-empty'))
  assert.ok(root.querySelector('#agentRoleMaxConcurrent'))

  // Load with out-of-range concurrency & prototype-named driver.
  ctrl.show(true)
  assert.equal(queue.length, 1)
  queue.shift().resolve({ roles: baseRoles, providers, maxRoles: 6, minConcurrent: 2, maxConcurrentLimit: 5, maxConcurrent: 99 })
  await flushMicrotasks()
  const concSelect = root.querySelector('#agentRoleMaxConcurrent')
  assert.equal(concSelect.value, '5') // clamped to maxConcurrentLimit
  assert.deepEqual(concSelect.options.map(o => o.value), ['2', '3', '4', '5'])
  // Unknown model preserved on initial render for provider 'toString'.
  const modelSel = root.querySelector('select[aria-label="agentRoles.model"]')
  assert.equal(modelSel.value, 'm-unknown')
  // Provider driver 'toString' must not resolve to Object.prototype.toString.
  assert.ok(!root.textContent.includes('[native code]'))

  // Edit draft, trigger concurrent setMaxConcurrent, reject -> draft preserved & value reverted.
  const nameInput = root.querySelector('input.ar-input')
  nameInput.value = '草稿标题'
  nameInput.dispatchEvent(new Event('input'))
  concSelect.value = 'not-a-num'
  concSelect.dispatchEvent(new Event('change'))
  assert.equal(queue.length, 0)
  concSelect.value = '99'
  concSelect.dispatchEvent(new Event('change'))
  assert.equal(queue.length, 0)
  concSelect.value = '3'
  concSelect.dispatchEvent(new Event('change'))
  assert.equal(queue.length, 1)
  // Duplicate change ignored while in-flight.
  concSelect.value = '4'
  concSelect.dispatchEvent(new Event('change'))
  assert.equal(queue.length, 1)
  queue.shift().reject(new Error('save failed'))
  await flushMicrotasks()
  assert.equal(root.querySelector('#agentRoleMaxConcurrent').value, '5')
  assert.equal(root.querySelector('.ar-concurrency-error').textContent, 'save failed')
  assert.equal(root.querySelector('input.ar-input').value, '草稿标题')

  // Keyboard roving tabindex on avatar picker wraps and ignores modified/composing keys.
  const autoBtn = root.querySelector('.ar-avatar-option[data-avatar=""]')
  const sendKey = (target, key, extra = {}) => {
    const ev = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key, isComposing: false, metaKey: false, ctrlKey: false, altKey: false, ...extra })
    Object.defineProperty(ev, 'target', { value: target })
    win.dispatchEvent(ev)
  }
  sendKey(autoBtn, 'ArrowLeft', { metaKey: true })
  assert.equal(autoBtn.getAttribute('aria-checked'), 'true')
  sendKey(autoBtn, 'ArrowLeft', { isComposing: true })
  assert.equal(autoBtn.getAttribute('aria-checked'), 'true')
  sendKey(autoBtn, 'ArrowLeft')
  const pufferBtn = root.querySelector('.ar-avatar-option[data-avatar="puffer"]')
  assert.equal(pufferBtn.getAttribute('aria-checked'), 'true')
  assert.equal(doc.activeElement, pufferBtn)

  // Dispose removes window listener, destroys dropdowns, unsubscribes locale, drops late RPC.
  const refreshPromise = ctrl.refresh()
  const pendingRead = queue.shift()
  const destroyedBefore = destroyed.length
  ctrl.dispose()
  assert.ok(destroyed.length >= destroyedBefore)
  localeListener()
  pendingRead.resolve({ roles: [], providers: [], maxRoles: 6, maxConcurrent: 2, minConcurrent: 1, maxConcurrentLimit: 8 })
  await refreshPromise
  assert.ok(root.querySelector('.ar-detail'))
})

// ---------------------------------------------------------------------------
// 5. quick-decision.ts randomized ticket & polling timer oracle test
// ---------------------------------------------------------------------------
test('property: quick-decision never lets late polls overwrite newer actions or restart polling after hide', async () => {
  const { doc, Option } = createFakeEnv()
  const timers = new Map()
  let nextTimerId = 1
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++
    timers.set(id, { fn, delay })
    return id
  }
  const fakeClearTimeout = id => { timers.delete(id) }

  const bundle = await bundleCjs('./quick-decision.ts')
  const mod = { exports: {} }
  vm.runInNewContext(bundle, {
    module: mod, exports: mod.exports, Option,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    Object, Number, String, Boolean, Array, Math, Promise,
  })

  const pane = doc.createElement('section')
  const make = (tag, cls) => { const el = doc.createElement(tag); if (cls) el.className = cls; return el }
  const badge = make('span', 'cf-pill')
  const row = make('div', 'quick-row')
  const actionBtn = make('button')
  row.append(actionBtn)
  const toggle = make('input'); toggle.type = 'checkbox'
  const modesWrap = make('div', 'quick-modes')
  const modeBtns = ['auto', 'gpu', 'cpu'].map(m => { const b = make('button'); b.dataset.mode = m; modesWrap.append(b); return b })
  const idle = make('select', 'quick-idle')
  const parallelism = make('select', 'quick-parallelism')
  const progressWrap = make('div', 'quick-progress')
  const progress = make('progress')
  const detail = make('small')
  progressWrap.append(progress, detail)
  const download = make('small', 'quick-download'); download.append(make('span'))
  const hardware = make('small', 'quick-hardware')
  const runtime = make('small', 'quick-runtime')
  const fallback = make('small', 'quick-fallback')
  const error = make('small', 'quick-error')
  const permission = make('p', 'quick-permission')
  const routing = make('span', 'quick-state')
  pane.append(badge, row, toggle, modesWrap, idle, parallelism, progressWrap, download, hardware, runtime, fallback, error, permission, routing)

  const pending = []
  const ctrl = mod.exports.mountQuickDecision(pane, input => {
    const r = Promise.withResolvers()
    pending.push({ input, ...r })
    return r.promise
  })

  const rng = mulberry32(0x5e771e05)
  let revision = 0
  let visible = false
  let expectedDelay = null

  const stateOf = () => {
    const phase = pick(rng, ['absent', 'downloading', 'verifying', 'loading', 'ready', 'idle', 'sleeping', 'error'])
    const running = phase === 'ready' && rng() > 0.3
    const installed = phase !== 'absent' && !(phase === 'error' && rng() > 0.5)
    const enabled = installed && (phase === 'ready' || phase === 'sleeping') && rng() > 0.4
    const detecting = rng() > 0.8
    const total = phase === 'downloading' && rng() > 0.3 ? 100_000_000 : 0
    return {
      phase, running, installed, enabled, allowed: rng() > 0.15, detecting,
      gpu: rng() > 0.4 ? 'Apple M4' : null, gpuBackend: 'Metal',
      mode: pick(rng, ['auto', 'gpu', 'cpu']),
      backend: running ? pick(rng, ['gpu', 'cpu']) : null,
      fallback: rng() > 0.7, switching: rng() > 0.8, cancellable: phase === 'downloading',
      received: total ? randInt(rng, 0, total) : 5_000_000, total,
      idleOptions: [0, 5, 15], idleMinutes: pick(rng, [0, 5, 15]),
      maxTabs: 4, parallelism: randInt(rng, 1, 4),
      error: phase === 'error' ? 'boom' : '',
    }
  }

  for (let i = 0; i < 200; i++) {
    const op = pick(rng, ['show', 'hide', 'mode', 'idle', 'parallel', 'toggle', 'timer', 'resolve', 'reject'])
    if (op === 'show') {
      visible = true; expectedDelay = null
      ctrl.show(true)
      pending[pending.length - 1].ticket = ++revision
    } else if (op === 'hide') {
      visible = false; expectedDelay = null; revision++
      ctrl.show(false)
      assert.equal(timers.size, 0, 'hide must clear polling timer')
    } else if (op === 'mode' && visible) {
      const b = pick(rng, modeBtns)
      const prevLen = pending.length
      b.click()
      if (pending.length > prevLen) { pending[pending.length - 1].ticket = ++revision; expectedDelay = null }
    } else if (op === 'idle' && visible && idle.options.length) {
      idle.value = String(pick(rng, [0, 5, 15]))
      idle.onchange()
      pending[pending.length - 1].ticket = ++revision; expectedDelay = null
    } else if (op === 'parallel' && visible && parallelism.options.length) {
      parallelism.value = String(randInt(rng, 1, 4))
      parallelism.onchange()
      pending[pending.length - 1].ticket = ++revision; expectedDelay = null
    } else if (op === 'toggle' && visible && !toggle.disabled) {
      toggle.checked = !toggle.checked
      toggle.onchange()
      pending[pending.length - 1].ticket = ++revision; expectedDelay = null
    } else if (op === 'timer' && timers.size) {
      const [id, entry] = timers.entries().next().value
      timers.delete(id)
      entry.fn()
      pending[pending.length - 1].ticket = ++revision; expectedDelay = null
    } else if ((op === 'resolve' || op === 'reject') && pending.length) {
      const idx = randInt(rng, 0, pending.length - 1)
      const [req] = pending.splice(idx, 1)
      const timersBefore = timers.size
      const badgeBefore = badge.textContent
      if (op === 'resolve') {
        const s = stateOf()
        req.resolve(s)
        await flushMicrotasks()
        if (req.ticket === revision) {
          assert.equal(idle.options.length, 3, 'idle options populated once')
          assert.equal(parallelism.options.length, 4, 'parallelism options populated once')
          const busy = ['downloading', 'verifying', 'loading'].includes(s.phase)
          assert.equal(progressWrap.hidden, !busy)
          if (s.phase === 'downloading' && s.total > 0) assert.equal(progress.max, s.total)
          expectedDelay = (busy || s.running || s.enabled || s.detecting) ? (busy || s.detecting ? 800 : 5000) : null
          assert.equal(timers.size, expectedDelay ? 1 : 0)
          if (expectedDelay) assert.equal([...timers.values()][0].delay, expectedDelay)
        } else {
          assert.equal(timers.size, timersBefore, 'stale response must not restart or clear timer')
          assert.equal(badge.textContent, badgeBefore, 'stale response must not overwrite badge')
        }
      } else {
        req.reject(pick(rng, [new Error('offline err'), null, undefined]))
        await flushMicrotasks()
        if (req.ticket === revision) {
          assert.equal(badge.textContent, '状态未知')
          assert.equal(timers.size, 0)
        } else {
          assert.equal(timers.size, timersBefore)
          assert.equal(badge.textContent, badgeBefore)
        }
      }
    }
    if (!visible) assert.equal(timers.size, 0)
  }
})

// ---------------------------------------------------------------------------
// 6. settings.ts statusKey & createWorkSettings overlay/worktree lifecycle test
// ---------------------------------------------------------------------------
test('property: settings statusKey is prototype-safe and createWorkSettings guards overlay and worktree races', async () => {
  const { doc, win } = createFakeEnv()
  const reg = (id, tag = 'div') => doc.register(id, doc.createElement(tag))
  const entry = reg('settings', 'button')
  const dialog = reg('workSettings', 'dialog')
  const list = reg('treeList')
  const refreshBtn = reg('refreshWorktrees', 'button')
  const feedback = reg('treeFeedback')
  const allBox = reg('selectWorktrees', 'input')
  const cleanBtn = reg('cleanWorktrees', 'button')
  reg('menu', 'button')
  reg('new', 'button')
  reg('folder-icon', 'template')
  reg('worktree-icon', 'template')
  const noticeSrc = reg('notice', 'select')
  noticeSrc.options = [new FakeOption('Off', 'off'), new FakeOption('All', 'all')]
  reg('settingsNotice', 'select')
  reg('noticeSettingsGroup')
  reg('settingsLanguage', 'select')
  reg('followUpMode', 'select')
  reg('followUpSetting')
  reg('treeCount')
  reg('selectWorktreesLabel')
  reg('agentRolesSettings')
  reg('settledRetentionGroup')
  reg('memorySettings')
  reg('storageSettings')
  reg('ownerAvatarHost')
  reg('keepAwakeHost')

  for (const name of ['general', 'chat', 'memories', 'providers', 'agentRoles', 'spellbook', 'worktrees', 'storage', 'mcp', 'cua', 'quickDecision']) {
    const pane = doc.createElement('section')
    pane.dataset.panel = name
    dialog.append(pane)
  }

  const events = []
  let shellOpts = null
  const companionCalls = []
  const metaQueue = []
  win.webkit.messageHandlers.workCompanionSettings = {
    postMessage(msg) {
      companionCalls.push(msg)
      if (msg.action === 'meta') {
        const r = Promise.withResolvers()
        metaQueue.push(r)
        return r.promise
      }
      return Promise.resolve({ ok: true })
    },
  }

  const stubs = {
    '../mcp-panel.ts': `export const mountMcpPanel = () => () => {}`,
    '../cua-panel.ts': `export const mountCuaPanel = () => () => {}`,
    '../settings/shell.ts': `export function createSettingsShell(opts) {
      globalThis.__shellOpts = opts
      return {
        open(section) { globalThis.__events.push(['shell.open', section]); globalThis.__dialog.open = true; opts.onSelect(section || 'general') },
        close() { globalThis.__events.push(['shell.close']); globalThis.__dialog.open = false; opts.afterClose() },
        isOpen() { return globalThis.__dialog.open },
        setCompanionName(n) { globalThis.__events.push(['petName', n]) },
        sync() {},
      }
    }`,
    '../settings/companion-panels.ts': `export const mountKeepAwakeCard = () => ({ load() {} }); export const mountOwnerAvatarCard = () => ({ load() {} })`,
    '../settings/companion-sections.ts': `export const createCompanionSections = () => ({ sync() {}, select() {}, stopPreview() {} })`,
    '../i18n.ts': `export const onLocaleChange = () => () => {}; export const t = (k, p) => p ? k + ':' + JSON.stringify(p) : k`,
    './provider-panel.tsx': `export const providerPanel = () => ({ show(v) { globalThis.__events.push(['providers', v]) }, sync() {} })`,
    './memory-settings.tsx': `export const mountMemorySettings = () => ({ show(v) { globalThis.__events.push(['memories', v]) }, syncStatus() {} })`,
    './storage-settings.tsx': `export const mountStorageSettings = () => ({ show(v) { globalThis.__events.push(['storage', v]) } })`,
    './agent-roles-settings.ts': `export const mountAgentRolesSettings = () => ({ show(v) { globalThis.__events.push(['agentRoles', v]) } })`,
    './quick-decision.ts': `export const mountQuickDecision = () => ({ show(v) { globalThis.__events.push(['quick', v]) } })`,
    './settled-retention-settings.ts': `export const mountSettledRetentionSettings = () => ({ sync() {}, reset() { globalThis.__events.push(['retention.reset']) } })`,
    './spellbook.ts': `export const mountSpellbook = () => ({ show(v) { globalThis.__events.push(['spellbook', v]) }, sync() {} })`,
    './timeline.ts': `export const get = id => document.getElementById(id)
export const element = (tag, text = '', className = '') => { const n = document.createElement(tag); n.className = className; n.textContent = text; return n }`,
  }
  const bundle = await bundleCjs('./settings.ts', {
    plugins: [{
      name: 'stub-settings',
      setup(b) {
        b.onResolve({ filter: /.*/ }, args => {
          if (Object.hasOwn(stubs, args.path)) return { path: args.path, namespace: 'stub' }
        })
        b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
      },
    }],
  })
  const mod = { exports: {} }
  const ctx = {
    module: mod, exports: mod.exports, window: win, document: doc,
    HTMLElement: FakeElement, HTMLDialogElement: FakeDialogElement, HTMLButtonElement: FakeButtonElement,
    HTMLInputElement: FakeElement, HTMLSelectElement: FakeElement, HTMLTemplateElement: FakeTemplateElement,
    Event, console, Math, Set, Map, Array, Object, String, Boolean, JSON, Error, Promise,
    __events: events, __dialog: dialog, __shellOpts: null,
  }
  ctx.globalThis = ctx
  vm.runInNewContext(bundle, ctx)

  // parseCallMonitorData preserves full payloads (including null averages and optional context) and rejects malformed inputs.
  const monitorPayload = {
    tools: [{ name: 'Read', count: 2, timed: 0, total: null, average: null }],
    skills: [{ name: 'alpha', count: 1 }],
    context: {
      budgetChars: 4000, turns: 1, injectedTurns: 0, totalInjectedChars: 0, averageInjectedChars: null, maxInjectedChars: 0,
      blocks: [{ name: 'residentMemory', count: 0, totalChars: 0, averageChars: null, maxChars: 0 }],
      projects: [{
        projectId: 'p1', residentChars: 0, budgetChars: 4000, truncated: false, turns: 1, injectedResidentChars: 0,
        zones: { preferences: { count: 0, chars: 0 }, pitfalls: { count: 0, chars: 0 }, workflows: { count: 0, chars: 0 }, episodes: { count: 0 } },
      }],
    },
  }
  assert.deepEqual(structuredClone(parseCallMonitorData(monitorPayload)), monitorPayload)
  assert.deepEqual(structuredClone(parseCallMonitorData({ tools: [], skills: [] })), { tools: [], skills: [] })
  assert.throws(() => parseCallMonitorData(null), /Monitor unavailable/)
  assert.throws(() => parseCallMonitorData({ tools: [], skills: [], context: { bad: true } }), /Monitor unavailable/)

  // parseCallMonitorData validates optional taskAnalysis strictly without breaking existing views.
  const validTasks = [
    { taskId: 'task-1', projectId: 'p1', turns: 2, updatedAt: '2026-12-31T08:00:00Z', relation: 'new' },
    { taskId: 'task-2', projectId: 'p1', turns: 0, updatedAt: '2026-12-31T08:05:00Z', relation: 'continue' },
    { taskId: 'task-3', projectId: 'p1', turns: 1, updatedAt: '2026-12-31T08:06:00Z', relation: 'refine' },
    { taskId: 'task-4', projectId: 'p1', turns: 3, updatedAt: '2026-12-31T08:07:00Z', relation: 'review' },
    { taskId: 'task-5', projectId: 'p1', turns: 4, updatedAt: '2026-12-31T08:08:00Z', relation: 'rework' },
    { taskId: 'task-6', projectId: '', turns: 1, updatedAt: '', relation: 'unknown' },
  ]
  for (const status of ['ready', 'stopped', 'not-installed', 'unavailable']) {
    const withTasks = { ...monitorPayload, taskAnalysis: { status, pending: 2, tasks: validTasks } }
    assert.deepEqual(structuredClone(parseCallMonitorData(withTasks)), withTasks)
  }
  assert.deepEqual(parseTaskAnalysisData({ status: 'ready', pending: 1, tasks: validTasks.slice(0, 1) }), {
    status: 'ready', pending: 1, tasks: validTasks.slice(0, 1),
  })
  assert.deepEqual(structuredClone(parseCallMonitorData({ tools: [], skills: [], taskAnalysis: undefined })), { tools: [], skills: [] })

  const dirtyTaskPayload = {
    ...monitorPayload,
    taskAnalysis: {
      status: 'ready',
      pending: 1,
      rawPrompt: 'TOP_SECRET',
      tasks: [
        { taskId: ' t-clean ', projectId: ' p1 ', turns: 2, updatedAt: ' 2026-12-31T08:00:00Z ', relation: '<script>evil</script>', rawText: 'SECRET_INPUT', prompt: 'SECRET_PROMPT' },
        { taskId: 't-proto', projectId: 'constructor', turns: 1, updatedAt: '2026-12-31T08:01:00Z', relation: '__proto__' },
        { taskId: '   ', projectId: 'p1', turns: 1, updatedAt: '', relation: 'new' },
        { taskId: 't-neg', projectId: 'p1', turns: -1, updatedAt: '', relation: 'new' },
        { taskId: 't-nan', projectId: 'p1', turns: Number.NaN, updatedAt: '', relation: 'new' },
        { taskId: 't-float', projectId: 'p1', turns: 1.5, updatedAt: '', relation: 'new' },
        { taskId: 't-ctrl\n', projectId: 'p1', turns: 1, updatedAt: '', relation: 'new' },
        { taskId: 't-mid\u0000bad', projectId: 'p1', turns: 1, updatedAt: '', relation: 'new' },
        { taskId: 't-long', projectId: 'p'.repeat(257), turns: 1, updatedAt: '', relation: 'new' },
        null,
      ],
    },
  }
  assert.deepEqual(structuredClone(parseCallMonitorData(dirtyTaskPayload)), {
    ...monitorPayload,
    taskAnalysis: {
      status: 'ready',
      pending: 1,
      tasks: [
        { taskId: 't-clean', projectId: 'p1', turns: 2, updatedAt: '2026-12-31T08:00:00Z', relation: 'unknown' },
        { taskId: 't-proto', projectId: 'constructor', turns: 1, updatedAt: '2026-12-31T08:01:00Z', relation: 'unknown' },
      ],
    },
  })

  for (const badTaskAnalysis of [
    null,
    'bad',
    123,
    [],
    {},
    { status: '__proto__', pending: 0, tasks: [] },
    { status: 'evil', pending: 0, tasks: [] },
    { status: 'ready', pending: -1, tasks: [] },
    { status: 'ready', pending: Number.NaN, tasks: [] },
    { status: 'ready', pending: 1.5, tasks: [] },
    { status: 'ready', pending: '2', tasks: [] },
    { status: 'ready', pending: 0, tasks: 'not-array' },
  ]) {
    assert.deepEqual(
      structuredClone(parseCallMonitorData({ ...monitorPayload, taskAnalysis: badTaskAnalysis })),
      monitorPayload,
    )
  }

  // parseMemoryListChunk preserves date: null, arbitrary workTopics, nextOffset: null, and rejects cancelled/malformed payloads.
  const chunkPayload = {
    items: [{ id: 'm1', zone: 'episodes', date: null, workTopics: 'invalid-legacy', evidence: [{ quote: 'q', role: 'user' }], extra: 1 }],
    nextOffset: null,
  }
  assert.deepEqual(structuredClone(mod.exports.parseMemoryListChunk(chunkPayload)), chunkPayload)
  assert.throws(() => mod.exports.parseMemoryListChunk({ cancelled: true }), /memories\.requestFailed/)
  assert.throws(() => mod.exports.parseMemoryListChunk({ items: [], nextOffset: 'bad' }), /memories\.requestFailed/)

  // statusKey invariant across known, unknown, and prototype keys.
  const known = ['clean', 'linked', 'running', 'shared', 'draft', 'dirty', 'locked', 'unavailable', 'detached', 'project', 'changed']
  for (const s of known) assert.equal(mod.exports.statusKey(s), `settings.worktrees.status.${s}`)
  for (const bad of ['__proto__', 'constructor', 'toString', 'valueOf', '', 'unknown']) {
    assert.equal(mod.exports.statusKey(bad), 'settings.worktrees.status.other')
  }

  let listResolver = null
  let cleanResolver = null
  let listCalls = 0
  let cleanCalls = 0
  const state = { ready: true, busy: false, state: { supportsWorktrees: true, projects: [{ id: 'p1', name: 'P1', path: '/p1' }] } }
  const settings = mod.exports.createWorkSettings({
    action() {},
    view: () => state,
    listWorktrees() { listCalls++; listResolver = Promise.withResolvers(); return listResolver.promise },
    cleanWorktrees() { cleanCalls++; cleanResolver = Promise.withResolvers(); return cleanResolver.promise },
  })
  settings.sync(state)
  shellOpts = ctx.__shellOpts

  // Overlay cleared before meta resolves must NOT reopen dialog.
  ctx.openWorkSettingsOverlay('storage')
  ctx.closeWorkSettingsOverlay()
  assert.equal(doc.documentElement.dataset.settingsOverlay, undefined)
  while (metaQueue.length) metaQueue.shift().resolve({ ok: true, petName: '大肥鱼', active: { preferences: true } })
  await flushMicrotasks()
  assert.equal(dialog.open, false)
  assert.ok(!events.some(e => e[0] === 'shell.open'))

  // Worktree scan concurrency guard & close mid-scan must not mutate list.
  dialog.open = true
  shellOpts.onSelect('worktrees')
  refreshBtn.click()
  assert.equal(listCalls, 1)
  dialog.open = false
  listResolver.resolve({ ok: true, worktrees: [{ id: 'w1', projectId: 'p1', projectName: 'P1', path: '/wt1', status: 'clean', canClean: true }] })
  await flushMicrotasks()
  assert.ok(!list.textContent.includes('/wt1'))

  // Worktree cancelled clean keeps current inventory without rescanning.
  dialog.open = true
  shellOpts.onSelect('worktrees')
  listResolver.resolve({ ok: true, maxSelection: 1, worktrees: [{ id: 'w1', projectId: 'p1', projectName: 'P1', path: '/wt1', status: 'clean', canClean: true }] })
  await flushMicrotasks()
  allBox.checked = true
  allBox.dispatchEvent(new Event('change'))
  cleanBtn.click()
  assert.equal(cleanCalls, 1)
  const listBeforeCancel = listCalls
  cleanResolver.resolve({ ok: true, cancelled: true })
  await flushMicrotasks()
  assert.equal(listCalls, listBeforeCancel)
  assert.ok(list.textContent.includes('/wt1'))

  // Closing settings resets retention draft and hides storage & quick panels.
  events.length = 0
  shellOpts.afterClose()
  assert.deepEqual(events.filter(e => ['retention.reset', 'storage', 'quick'].includes(e[0])).map(e => [...e]), [
    ['retention.reset'], ['storage', false],
  ])
  // Quick panel was removed because workQuickDecision bridge wasn't registered.
  assert.equal(dialog.querySelector('[data-panel=quickDecision]'), null)
  assert.equal(entry.tagName, 'BUTTON')
  assert.ok(feedback)
  assert.ok(companionCalls.some(c => c.action === 'meta'))
})

test('regression: settings worktrees localize WORKTREE_CLEANUP_FAILED, legacy fallback, and preserve state across locale switches', async () => {
  const { doc, win } = createFakeEnv()
  const reg = (id, tag = 'div') => doc.register(id, doc.createElement(tag))
  reg('settings', 'button')
  const dialog = reg('workSettings', 'dialog')
  const list = reg('treeList')
  reg('refreshWorktrees', 'button')
  const feedback = reg('treeFeedback')
  const allBox = reg('selectWorktrees', 'input')
  const cleanBtn = reg('cleanWorktrees', 'button')
  reg('menu', 'button')
  reg('new', 'button')
  reg('folder-icon', 'template')
  reg('worktree-icon', 'template')
  const noticeSrc = reg('notice', 'select')
  noticeSrc.options = [new FakeOption('关', 'off'), new FakeOption('全部', 'all')]
  reg('settingsNotice', 'select')
  reg('noticeSettingsGroup')
  reg('settingsLanguage', 'select')
  reg('followUpMode', 'select')
  reg('followUpSetting')
  const treeCount = reg('treeCount')
  const selectLabel = reg('selectWorktreesLabel')
  reg('agentRolesSettings')
  reg('settledRetentionGroup')
  reg('memorySettings')
  reg('storageSettings')
  reg('ownerAvatarHost')
  reg('keepAwakeHost')

  for (const name of ['general', 'chat', 'memories', 'providers', 'agentRoles', 'spellbook', 'worktrees', 'storage', 'mcp', 'cua', 'quickDecision']) {
    const pane = doc.createElement('section')
    pane.dataset.panel = name
    dialog.append(pane)
  }

  let shellOpts = null
  const stubs = {
    '../mcp-panel.ts': `export const mountMcpPanel = () => () => {}`,
    '../cua-panel.ts': `export const mountCuaPanel = () => () => {}`,
    '../settings/shell.ts': `export function createSettingsShell(opts) {
      globalThis.__shellOpts = opts
      return {
        open(section) { globalThis.__dialog.open = true; opts.onSelect(section || 'general') },
        close() { globalThis.__dialog.open = false; opts.afterClose() },
        isOpen() { return globalThis.__dialog.open },
        setCompanionName() {},
        sync() {},
      }
    }`,
    '../settings/companion-panels.ts': `export const mountKeepAwakeCard = () => ({ load() {} }); export const mountOwnerAvatarCard = () => ({ load() {} })`,
    '../settings/companion-sections.ts': `export const createCompanionSections = () => ({ sync() {}, select() {}, stopPreview() {} })`,
    './provider-panel.tsx': `export const providerPanel = () => ({ show() {}, sync() {} })`,
    './memory-settings.tsx': `export const mountMemorySettings = () => ({ show() {}, syncStatus() {} })`,
    './storage-settings.tsx': `export const mountStorageSettings = () => ({ show() {} })`,
    './agent-roles-settings.ts': `export const mountAgentRolesSettings = () => ({ show() {} })`,
    './quick-decision.ts': `export const mountQuickDecision = () => ({ show() {} })`,
    './settled-retention-settings.ts': `export const mountSettledRetentionSettings = () => ({ sync() {}, reset() {} })`,
    './spellbook.ts': `export const mountSpellbook = () => ({ show() {}, sync() {} })`,
    './timeline.ts': `export const get = id => document.getElementById(id)
export const element = (tag, text = '', className = '') => { const n = document.createElement(tag); n.className = className; n.textContent = text; return n }`,
  }
  const reactStub = { useSyncExternalStore: (_sub, getSnap) => getSnap() }
  const makeCtx = () => {
    const mod = { exports: {} }
    const ctx = {
      module: mod, exports: mod.exports, window: win, document: doc,
      HTMLElement: FakeElement, HTMLDialogElement: FakeDialogElement, HTMLButtonElement: FakeButtonElement,
      HTMLInputElement: FakeElement, HTMLSelectElement: FakeElement, HTMLTemplateElement: FakeTemplateElement,
      Event, CustomEvent, console, Math, Set, Map, Array, Object, String, Boolean, JSON, Error, Promise,
      require: id => {
        if (id === 'react') return reactStub
        throw new Error(`Unexpected import: ${id}`)
      },
      __dialog: dialog, __shellOpts: null,
    }
    ctx.globalThis = ctx
    return ctx
  }
  const sharedCtx = makeCtx()
  const combinedBundle = await build({
    stdin: {
      contents: `import * as i18n from '../i18n.ts';\nimport * as settings from './settings.ts';\nexport { i18n, settings };`,
      resolveDir: fileURLToPath(workDir),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    external: ['react'],
    plugins: [{
      name: 'stub-settings-real-i18n-combined',
      setup(b) {
        b.onResolve({ filter: /.*/ }, args => {
          if (Object.hasOwn(stubs, args.path)) return { path: args.path, namespace: 'stub' }
        })
        b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
      },
    }],
  })
  vm.runInNewContext(combinedBundle.outputFiles[0].text, sharedCtx)
  const { i18n, settings: mod } = sharedCtx.module.exports

  // Direct unit checks for worktreeFailureText across zh-CN and en.
  const legacyMsg = '未能清理工作树，请检查 Git 状态。'
  const externalMsg = 'fatal: /tmp/repo locked by pid 42'
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  assert.equal(mod.worktreeFailureText({ id: 'a', code: 'WORKTREE_CLEANUP_FAILED', error: legacyMsg }), '未能清理工作树，请检查 Git 状态。')
  assert.equal(mod.worktreeFailureText({ id: 'b', code: 'WORKTREE_CLEANUP_FAILED', error: 'other fallback' }), '未能清理工作树，请检查 Git 状态。')
  assert.equal(mod.worktreeFailureText({ id: 'c', error: legacyMsg }), '未能清理工作树，请检查 Git 状态。')
  assert.equal(mod.worktreeFailureText({ id: 'd', error: externalMsg }), externalMsg)
  assert.equal(mod.worktreeFailureText({ id: 'e', code: 'OTHER_CODE', error: externalMsg }), externalMsg)

  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(mod.worktreeFailureText({ id: 'a', code: 'WORKTREE_CLEANUP_FAILED', error: legacyMsg }), 'Could not clean worktree. Check Git status.')
  assert.equal(mod.worktreeFailureText({ id: 'b', code: 'WORKTREE_CLEANUP_FAILED', error: '' }), 'Could not clean worktree. Check Git status.')
  assert.equal(mod.worktreeFailureText({ id: 'c', error: legacyMsg }), 'Could not clean worktree. Check Git status.')
  assert.equal(mod.worktreeFailureText({ id: 'd', error: externalMsg }), externalMsg)
  assert.equal(mod.worktreeFailureText({ id: 'e', code: 'OTHER_CODE', error: externalMsg }), externalMsg)

  // Integration check with createWorkSettings + dynamic locale switch.
  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  let listCalls = 0
  let cleanCalls = 0
  let nextClean = null
  const worktrees = [
    { id: 'w1', projectId: 'p1', projectName: 'Repo', branch: 'feat/alpha', path: '/wt/1', status: 'clean', threadCount: 0, canClean: true },
    { id: 'w2', projectId: 'p1', projectName: 'Repo', path: '/wt/2', status: 'dirty', threadCount: 2, canClean: true },
    { id: 'w3', projectId: 'p1', projectName: 'Repo', branch: 'feat/ext', path: '/wt/3', status: 'linked', threadCount: 1, canClean: true },
    { id: 'w4', projectId: 'p1', projectName: 'Repo', branch: 'feat/legacy', path: '/wt/4', status: 'locked', threadCount: 0, canClean: true },
  ]
  const state = { ready: true, busy: false, state: { supportsWorktrees: true, projects: [{ id: 'p1', name: 'Repo', path: '/repo' }] } }
  const ctrl = mod.createWorkSettings({
    action() {},
    view: () => state,
    listWorktrees: async () => {
      listCalls++
      return { ok: true, maxSelection: 4, skippedProjects: 1, worktrees }
    },
    cleanWorktrees: async () => {
      cleanCalls++
      return nextClean
    },
  })
  ctrl.sync(state)
  shellOpts = sharedCtx.__shellOpts
  dialog.open = true
  shellOpts.onSelect('worktrees')
  await flushMicrotasks()

  assert.equal(listCalls, 1)
  assert.equal(treeCount.textContent, '共 4 个 · 4 个可清理')
  assert.equal(selectLabel.textContent, '全选可清理项')
  assert.ok(list.textContent.includes('分离的 HEAD'))
  assert.ok(list.textContent.includes('有本地文件改动'))
  assert.ok(list.textContent.includes('2 个会话'))
  assert.ok(feedback.textContent.includes('1 个项目未能检查。'))

  // Select all 4 and trigger clean returning coded failure, legacy fallback, verbatim external error, and unknown id.
  allBox.checked = true
  allBox.dispatchEvent(new Event('change'))
  assert.equal(cleanBtn.textContent, '清理所选（4）')
  nextClean = {
    ok: true,
    removed: 1,
    failures: [
      { id: 'w1', code: 'WORKTREE_CLEANUP_FAILED', error: legacyMsg },
      { id: 'w4', error: legacyMsg },
      { id: 'w3', error: externalMsg },
      { id: 'unknown-id', code: 'WORKTREE_CLEANUP_FAILED', error: legacyMsg },
    ],
  }
  cleanBtn.click()
  await flushMicrotasks(8)
  assert.equal(cleanCalls, 1)
  assert.equal(listCalls, 2)
  assert.ok(feedback.textContent.includes('已清理 1 个工作树。'))
  assert.ok(feedback.textContent.includes('Repo / feat/alpha · 未能清理工作树，请检查 Git 状态。'))
  assert.ok(feedback.textContent.includes('Repo / feat/legacy · 未能清理工作树，请检查 Git 状态。'))
  assert.ok(feedback.textContent.includes(`Repo / feat/ext · ${externalMsg}`))
  assert.ok(feedback.textContent.includes('工作树 · 未能清理工作树，请检查 Git 状态。'))

  // Re-check 2 rows and set scrollTop, then dynamically switch locale zh-CN -> en -> zh-CN.
  const rowBoxes = () => list.querySelectorAll('input[type="checkbox"]')
  rowBoxes()[0].checked = true
  rowBoxes()[0].dispatchEvent(new Event('change'))
  rowBoxes()[1].checked = true
  rowBoxes()[1].dispatchEvent(new Event('change'))
  list.scrollTop = 148
  assert.equal(allBox.indeterminate, true)
  const listCallsBeforeSwitch = listCalls

  i18n.syncLocale({ resolvedLocale: 'en' })
  assert.equal(listCalls, listCallsBeforeSwitch)
  assert.equal(rowBoxes()[0].checked, true)
  assert.equal(rowBoxes()[1].checked, true)
  assert.equal(rowBoxes()[2].checked, false)
  assert.equal(allBox.indeterminate, true)
  assert.equal(list.scrollTop, 148)
  assert.equal(treeCount.textContent, '4 total · 4 cleanable')
  assert.equal(selectLabel.textContent, 'Select all cleanable')
  assert.equal(cleanBtn.textContent, 'Clean selected (2)')
  assert.ok(list.textContent.includes('Detached HEAD'))
  assert.ok(list.textContent.includes('Uncommitted changes'))
  assert.ok(list.textContent.includes('2 conversations'))
  assert.ok(list.querySelectorAll('button')[0].getAttribute('aria-label').startsWith('Clean '))
  assert.ok(feedback.textContent.includes('Cleaned 1 worktrees.'))
  assert.ok(feedback.textContent.includes('Repo / feat/alpha · Could not clean worktree. Check Git status.'))
  assert.ok(feedback.textContent.includes('Repo / feat/legacy · Could not clean worktree. Check Git status.'))
  assert.ok(feedback.textContent.includes(`Repo / feat/ext · ${externalMsg}`))
  assert.ok(feedback.textContent.includes('Worktrees · Could not clean worktree. Check Git status.'))
  assert.ok(feedback.textContent.includes('1 projects could not be inspected.'))

  // parseWorktreeCleanResult drops malformed failures entries (non-string code).
  nextClean = {
    ok: true,
    failures: [{ id: 'w1', code: 123, error: externalMsg }],
  }
  cleanBtn.click()
  await flushMicrotasks(8)
  assert.equal(feedback.textContent.includes(`Repo / feat/alpha · ${externalMsg}`), false)
  assert.equal(feedback.textContent.includes('Could not clean worktree. Check Git status.'), false)
  assert.equal(feedback.textContent.includes('123'), false)

  // Clean error with ok:false falls back to cleanFailed in en and updates on switch back to zh-CN.
  const boxesAfter = rowBoxes()
  boxesAfter[0].checked = true
  boxesAfter[0].dispatchEvent(new Event('change'))
  nextClean = { ok: false }
  cleanBtn.click()
  await flushMicrotasks(8)
  assert.ok(feedback.textContent.includes('Cleanup failed. Check worktree status.'))

  i18n.syncLocale({ resolvedLocale: 'zh-CN' })
  assert.ok(feedback.textContent.includes('清理失败，请检查工作树状态。'))
  assert.equal(treeCount.textContent, '共 4 个 · 4 个可清理')
  assert.equal(selectLabel.textContent, '全选可清理项')
})
