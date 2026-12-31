// Permanent fixed-seed property-based tests for app/desktop/work/algorithms/browser-page.ts.
// Runs the serialized isolated-world arrow expression inside node:vm against realistic DOM simulations.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { petBuildConfig } from '../../../macos/native-plugin-config.mjs'
import { shellConfig } from '../../../windows/build.mjs'
import { browserPage } from '../algorithms/browser-page.ts'
import { compressAccessibilityTree } from '../algorithms/jev-compress.ts'

const SEED = 0xb11a9e01
const limits = DESKTOP.work.browserControl
const source = browserPage.toString()

function makeRng(seed = SEED) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const int = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

// Minimal CSS selector matcher supporting the selectors emitted by browser-page.ts.
function parseSingleAtom(atom) {
  const notParts = []
  const core = atom.replace(/:not\(([^)]+)\)/g, (_, inner) => { notParts.push(inner); return '' })
  const attrs = []
  const withoutAttrs = core.replace(/\[([^\]=~*^$|]+)(?:([*^$]?=)(?:"([^"]*)"|'([^']*)'|([^\s\]]+))(?:\s+(i))?)?\]/g,
    (_, key, op, dq, sq, bare, flag) => {
      attrs.push({ key, op: op || '', value: dq ?? sq ?? bare ?? '', ci: Boolean(flag) })
      return ''
    })
  const pseudos = []
  const tag = withoutAttrs.replace(/:([a-z-]+)/g, (_, p) => { pseudos.push(p); return '' })
  return { tag, attrs, pseudos, notParts }
}

function matchAtom(el, atom) {
  const { tag, attrs, pseudos, notParts } = parseSingleAtom(atom.trim())
  if (tag && tag !== '*' && el.localName !== tag) return false
  for (const { key, op, value, ci } of attrs) {
    if (!el.hasAttribute(key)) return false
    if (!op) continue
    const actual = String(el.getAttribute(key) ?? '')
    const a = ci ? actual.toLowerCase() : actual
    const v = ci ? value.toLowerCase() : value
    if (op === '=' && a !== v) return false
    if (op === '*=' && !a.includes(v)) return false
    if (op === '^=' && !a.startsWith(v)) return false
    if (op === '$=' && !a.endsWith(v)) return false
  }
  for (const p of pseudos) {
    if (p === 'disabled' && !el.disabled && !el.hasAttribute('disabled')) return false
    if (p === 'focus' && !el.focused) return false
  }
  for (const n of notParts) {
    if (matchAtom(el, n)) return false
  }
  return true
}

function matchSelector(el, selector) {
  return selector.split(',').some(part => matchAtom(el, part))
}

function createDomWorld({
  elements = [],
  bodyText = 'page body',
  url = 'https://example.org/start',
  standardClosest = true,
  withPointer = true,
  mutationDriver = null,
  resourceDriver = null,
  readyState = 'complete',
  scriptSource = source,
  innerWidth = 1280,
  innerHeight = 800,
  seedStart = 0,
} = {}) {
  let seed = seedStart
  const events = []
  const pointerCalls = []
  const counters = { qsa: 0, gcs: 0, gcr: 0, matches: 0, closest: 0, setAttr: 0 }
  const rectsOverride = new Map()

  class BaseEvent {
    constructor(type, init = {}) {
      Object.assign(this, { type, defaultPrevented: false, cancelable: false, ...init })
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true }
  }
  class ElementBase {}
  ElementBase.prototype.closest = function closest(sel) {
    counters.closest++
    for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.matches(sel)) return cur
    }
    return null
  }
  class InputProtoHost {}
  Object.defineProperty(InputProtoHost.prototype, 'value', {
    get() { return this._value ?? '' },
    set(v) { this._value = String(v) },
    configurable: true,
  })
  class TextAreaProtoHost {}
  Object.defineProperty(TextAreaProtoHost.prototype, 'value', {
    get() { return this._value ?? '' },
    set(v) { this._value = String(v) },
    configurable: true,
  })

  function createDoc(rootElements, text, frameElement = null) {
    const all = []
    const byId = new Map()
    const view = {
      innerWidth,
      innerHeight,
      frameElement,
      Element: standardClosest ? ElementBase : undefined,
      HTMLInputElement: InputProtoHost,
      HTMLTextAreaElement: TextAreaProtoHost,
      Event: BaseEvent,
      MouseEvent: BaseEvent,
      PointerEvent: BaseEvent,
      InputEvent: BaseEvent,
      KeyboardEvent: BaseEvent,
      DragEvent: BaseEvent,
      DataTransfer: class { constructor() { this.items = [] } },
      scrollBy(opts) { events.push({ kind: 'viewScroll', doc, opts }) },
      getComputedStyle(el) {
        counters.gcs++
        return {
          visibility: el.visibility || 'visible',
          overflowY: el.style?.overflowY || 'visible',
          overflowX: el.style?.overflowX || 'visible',
          pointerEvents: el.style?.pointerEvents || 'auto',
        }
      },
    }
    const doc = {
      body: { innerText: text },
      readyState,
      documentElement: null,
      activeElement: null,
      defaultView: view,
      getElementById: id => byId.get(id) || null,
      querySelectorAll(sel) {
        counters.qsa++
        return all.filter(el => el.matches(sel))
      },
      querySelector(sel) { return all.find(el => el.matches(sel)) || null },
      elementFromPoint(x, y) {
        return rectsOverride.get(`${x},${y}`) ?? all.find(el => {
          const b = el.getBoundingClientRect()
          return el.isConnected && el.getClientRects().length && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom
        }) ?? null
      },
    }
    doc.documentElement = {
      nodeType: 1, localName: 'html', isConnected: true, ownerDocument: doc, parentElement: null,
      getAttribute: () => null, hasAttribute: () => false, matches: () => false,
      closest: () => null, getRootNode: () => doc, getClientRects: () => [1],
      getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: innerWidth, bottom: innerHeight, width: innerWidth, height: innerHeight }),
      scrollIntoView() {}, dispatchEvent() { return true },
    }
    function install(el, parentElement, rootNode, ownerDoc) {
      if (el.localName === 'shadow-host') {
        const shadowAll = []
        const shadowById = new Map()
        const sr = {
          host: el,
          ownerDocument: ownerDoc,
          getElementById: id => shadowById.get(id) || null,
          querySelectorAll(sel) { counters.qsa++; return shadowAll.filter(n => n.matches(sel)) },
        }
        el.shadowRoot = sr
        el.localName = el.hostTag || 'div'
        const shadowChildren = el.shadowChildren || []
        for (const sc of shadowChildren) installInto(sc, null, sr, ownerDoc, shadowAll, shadowById)
      }
      installInto(el, parentElement, rootNode, ownerDoc, all, byId)
    }
    function installInto(el, parentElement, rootNode, ownerDoc, bucket, idMap) {
      bucket.push(el)
      const attrs = el.attrs || {}
      if (attrs.id) idMap.set(attrs.id, el)
      const children = el.children || []
      const origClosest = el.closest
      if (el.localName === 'input' || el.localName === 'textarea') {
        el._value = el.value ?? ''
        Object.defineProperty(el, 'value', {
          get() { return this._value },
          set(v) { this._value = String(v) },
          configurable: true,
        })
      }
      Object.assign(el, {
        nodeType: 1,
        children,
        parentElement: parentElement ?? null,
        ownerDocument: ownerDoc,
        isConnected: el.isConnected ?? true,
        getClientRects: el.getClientRects || (() => { counters.gcr++; return el.hiddenRect ? [] : [1] }),
        getBoundingClientRect: el.getBoundingClientRect || (() => ({
          x: 10, y: 10, left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20,
        })),
        scrollIntoView(opts) { events.push({ kind: 'scrollIntoView', el, opts }) },
        scrollBy: el.scrollBy || (opts => events.push({ kind: 'elScroll', el, opts })),
        focus() { ownerDoc.activeElement = el; el.focused = true; events.push({ kind: 'focus', el }) },
        click() { events.push({ kind: 'click', el }); el.onClick?.() },
        setSelectionRange(start, end) { el.selectionStart = start; el.selectionEnd = end },
        dispatchEvent(ev) {
          events.push({ kind: 'event', el, type: ev.type, ev })
          if (el.onEvent) el.onEvent(ev)
          return !ev.defaultPrevented
        },
        matches(sel) { counters.matches++; return matchSelector(el, sel) },
        closest: origClosest || (standardClosest
          ? ElementBase.prototype.closest
          : function closest(sel) {
              counters.closest++
              if (el.matches(sel) || sel.split(',').includes(el.ancestor)) return el
              return parentElement?.closest(sel) || null
            }),
        getAttribute: k => (Object.hasOwn(attrs, k) ? attrs[k] : null),
        setAttribute: () => { counters.setAttr++; throw new Error('DOM attribute mutation forbidden') },
        hasAttribute: k => Object.hasOwn(attrs, k),
        getRootNode: () => rootNode,
      })
      if (el.localName === 'iframe' && el.frameElements) {
        el.contentDocument = createDoc(el.frameElements, el.frameText ?? '', el)
      }
      if (el.shadowChildren && !el.shadowRoot) {
        const shadowAll = []
        const shadowById = new Map()
        const sr = {
          host: el,
          ownerDocument: ownerDoc,
          getElementById: id => shadowById.get(id) || null,
          querySelectorAll(sel) { counters.qsa++; return shadowAll.filter(n => n.matches(sel)) },
        }
        el.shadowRoot = sr
        for (const sc of el.shadowChildren) installInto(sc, null, sr, ownerDoc, shadowAll, shadowById)
      }
      for (const child of children) installInto(child, el, rootNode, ownerDoc, bucket, idMap)
      el.innerText ??= children.map(c => c.innerText || '').join(' ')
    }
    for (const el of rootElements) install(el, null, doc, doc)
    return doc
  }

  const document = createDoc(elements, bodyText)
  const location = new URL(url)
  const perf = {
    now: () => performance.now(),
    getEntriesByType: type => (type === 'resource' ? (resourceDriver ? resourceDriver() : []) : []),
  }
  const observers = []
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this) }
    observe() { mutationDriver?.(this.cb, this) }
    disconnect() { this.disconnected = true }
  }
  const window = {
    innerWidth,
    innerHeight,
    scrollBy(opts) { events.push({ kind: 'windowScroll', opts }) },
    ...(withPointer ? {
      webkit: {
        messageHandlers: {
          agentPointer: {
            async postMessage(payload) {
              pointerCalls.push(payload)
              if (payload.phase === 'move' || payload.phase === 'click') {
                await globalThis.__pointerHook?.(payload)
              }
            },
          },
        },
      },
    } : {}),
  }
  let pointerHook = null
  if (withPointer) {
    window.webkit.messageHandlers.agentPointer.postMessage = async payload => {
      pointerCalls.push(payload)
      if (pointerHook) await pointerHook(payload)
    }
  }
  const world = {
    document,
    location,
    URL,
    TextEncoder,
    performance: perf,
    setTimeout,
    MutationObserver: mutationDriver ? FakeMutationObserver : undefined,
    crypto: { getRandomValues: arr => { arr[0] = ++seed; return arr } },
    window,
    innerWidth,
    innerHeight,
  }
  const exec = vm.runInNewContext(scriptSource, world)
  return {
    exec,
    world,
    document,
    events,
    pointerCalls,
    counters,
    observers,
    rectsOverride,
    setPointerHook: fn => { pointerHook = fn },
    resetCounters: () => { counters.qsa = counters.gcs = counters.gcr = counters.matches = counters.closest = counters.setAttr = 0 },
    snapshot: (localControls = true, extra = {}, gen = 1) => exec({ operation: 'snapshot', localControls, ...extra }, limits, gen),
    wait: (cmd, gen = 1) => exec({ operation: 'wait_for', ...cmd }, limits, gen),
    act: (cmd, gen = 1) => exec({ operation: 'act', ...cmd }, limits, gen),
    refNode: ref => world.fishReferences?.refs.get(ref),
  }
}

test('property: browserPage.toString() is a standalone single arrow expression with zero free variables and matching build wiring', () => {
  assert.ok(source.startsWith('async ('), 'must serialize as async arrow expression')
  assert.ok(source.endsWith('}'), 'must end cleanly at closing brace')
  // Must parse standalone AND as parenthesized expression (WebKit / WebView2 wrapping).
  new vm.Script(source)
  new vm.Script('(' + source + ')')
  assert.equal(typeof vm.runInNewContext(source, {}), 'function')
  assert.equal(shellConfig().work.browserScript, source)
  const macCfg = petBuildConfig()
  const escaped = JSON.stringify(source).replace(/\?\?(?=[=/'()!<>-])/g, '?\\?')
  assert.ok(macCfg.includes('#define CHONKYFISH_WORK_BROWSER_SCRIPT ' + escaped))
  // Negative check: reject TypeScript annotations leaking into runtime string.
  assert.doesNotMatch(source, /\b(?:interface|satisfies)\b|:\s*(?:BrowserPageCommand|PageElement|AccessibilityNode)\b|\bas\s+[A-Z]/)
})

test('property: ref isolation, generation invalidation, zero DOM attribute writes, and cross-tab isolation (f618d92/ffd8767)', async () => {
  const rng = makeRng(SEED + 1)
  for (let trial = 0; trial < 20; trial++) {
    const count = int(rng, 2, 8)
    const mkButtons = prefix => Array.from({ length: count }, (_, i) => ({
      localName: 'button', innerText: `${prefix} ${i}`, attrs: {},
    }))
    const tabA = createDomWorld({ elements: mkButtons('A'), seedStart: 100 })
    const tabB = createDomWorld({ elements: mkButtons('B'), seedStart: 200 })
    const snapA1 = await tabA.snapshot(true, {}, 1)
    const snapB1 = await tabB.snapshot(true, {}, 1)
    assert.equal(tabA.counters.setAttr, 0)
    assert.equal(tabB.counters.setAttr, 0)
    const refA = pick(rng, snapA1.nodes).ref
    const refB = pick(rng, snapB1.nodes).ref
    assert.ok(tabA.refNode(refA))
    assert.ok(!tabB.refNode(refA), 'ref from tab A must not exist in tab B')
    assert.equal((await tabA.wait({ locator: 'aria-ref=' + refA }, 1)).pending, false)
    await assert.rejects(tabA.wait({ locator: 'aria-ref=' + refA }, 2), /Stale reference/)
    // Same-tab re-snapshot with same generation invalidates old snapshot prefix.
    const snapA2 = await tabA.snapshot(true, {}, 1)
    const refA2 = pick(rng, snapA2.nodes).ref
    assert.notEqual(refA2.split('-')[0], refA.split('-')[0])
    await assert.rejects(tabA.wait({ locator: 'aria-ref=' + refA }, 1), /Stale reference/)
    assert.equal((await tabA.wait({ locator: 'aria-ref=' + refA2 }, 1)).pending, false)
    // Disconnect / hide target invalidates ref immediately.
    const targetNode = tabB.refNode(refB)
    targetNode.isConnected = false
    await assert.rejects(tabB.act({ action: 'click', locator: 'aria-ref=' + refB }, 1), /Stale reference/)
    // Missing pointer bridge fails closed.
    const noBridge = createDomWorld({ elements: mkButtons('C'), withPointer: false })
    const snapC = await noBridge.snapshot(true)
    await assert.rejects(noBridge.act({ action: 'click', locator: 'aria-ref=' + snapC.nodes[0].ref }), /Pointer bridge unavailable/)
  }
})

test('property: randomized snapshot matches independent oracle, masks secrets, respects maxBytes/maxControls and UTF-8 bytes (21c8265)', async () => {
  const rng = makeRng(SEED + 2)
  const encoder = new TextEncoder()
  const regionTags = ['main', 'aside', 'nav', 'header', 'footer', 'dialog']
  const inputTypes = ['text', 'search', 'password', 'file', 'checkbox', 'radio', 'submit', 'button', 'hidden', 'reset', 'image', 'range']
  const autos = ['', 'username', 'one-time-code', 'current-password', 'section-a NEW-PASSWORD', 'my-one-time-code']
  const sampleTexts = ['保存 Save', '🚀 Launch', '中文标题', 'line1\n  line2\t!', 'a'.repeat(50), '\ud83d lone']

  const isSensitive = el => el.type === 'password' || el.type === 'file' ||
    /(?:^|\s)(?:one-time-code|current-password|new-password)(?:\s|$)/i.test(el.autocomplete || '')

  for (let trial = 0; trial < 80; trial++) {
    const els = []
    const expectedSecretValues = []
    const nContainers = int(rng, 1, 3)
    for (let c = 0; c < nContainers; c++) {
      const rTag = pick(rng, regionTags)
      const rAttrs = rTag === 'dialog' ? { open: '' } : rng() < 0.25 ? { class: pick(rng, ['my-drawer', 'navigation-drawer', 'spreadsheet-panel']) } : {}
      const listTag = pick(rng, ['ul', 'ol', 'div'])
      const items = []
      const nItems = int(rng, 3, 12)
      for (let i = 0; i < nItems; i++) {
        const k = int(rng, 0, 6)
        const hiddenAttr = rng() < 0.15 ? { 'aria-hidden': 'true' } : rng() < 0.05 ? { inert: '' } : {}
        if (k === 0) {
          const mode = int(rng, 0, 4)
          const href = mode === 0 ? 'https://x:y@example.org/' + i
            : mode === 1 ? 'javascript:alert(1)'
            : mode === 2 ? 'https://example.org/' + 'a'.repeat(2050)
            : 'https://example.org/p/' + i
          const attrs = { ...hiddenAttr, ...(mode === 3 ? { download: '' } : {}) }
          const parsed = href.startsWith('javascript:') ? { protocol: 'javascript:', username: '', password: '', href } : new URL(href)
          items.push({ localName: 'a', href: parsed.href, protocol: parsed.protocol, username: parsed.username, password: parsed.password, innerText: pick(rng, sampleTexts), attrs })
        } else if (k === 1) {
          const type = pick(rng, inputTypes)
          const autocomplete = pick(rng, autos)
          const val = 'tok_' + trial + '_' + c + '_' + i
          const el = { localName: 'input', type, autocomplete, value: val, readOnly: rng() < 0.2, disabled: rng() < 0.15, checked: rng() < 0.5, name: 'f' + i, attrs: hiddenAttr }
          if (isSensitive(el) && !Object.keys(hiddenAttr).length && !el.disabled) expectedSecretValues.push(val)
          items.push(el)
        } else if (k === 2) {
          items.push({ localName: 'button', innerText: pick(rng, sampleTexts), disabled: rng() < 0.15, attrs: { ...hiddenAttr, ...(rng() < 0.3 ? { role: 'tab' } : {}) } })
        } else if (k === 3) {
          const options = Array.from({ length: int(rng, 0, 24) }, (_, j) => ({ label: 'Opt ' + j, value: 'v' + j, disabled: j % 5 === 0 }))
          items.push({ localName: 'select', options, attrs: { ...hiddenAttr, 'aria-label': 'Sel ' + i } })
        } else if (k === 4) {
          items.push({ localName: 'time', innerText: 'date', attrs: { ...hiddenAttr, datetime: pick(rng, ['2026-12-31', '2026-02-30', '2026-12-31T10:20:30Z', 'not-a-date']) } })
        } else if (k === 5) {
          items.push({ localName: 'h2', innerText: 'Heading ' + i, attrs: hiddenAttr })
        } else {
          items.push({ localName: 'div', innerText: 'Role ' + i, isContentEditable: rng() < 0.4, attrs: { ...hiddenAttr, role: pick(rng, ['combobox', 'treeitem', 'switch', 'region', 'progressbar']) } })
        }
      }
      els.push({ localName: rTag, attrs: rAttrs, children: [{ localName: listTag, children: items }] })
    }
    const world = createDomWorld({ elements: els, standardClosest: trial % 2 === 0 })
    const customLimits = trial % 5 === 0 ? { ...limits, maxBytes: 700, maxControls: 8 } : limits
    const snap = await world.exec({ operation: 'snapshot', localControls: true }, customLimits, 1)
    assert.ok(snap.nodes.length <= customLimits.maxControls)
    assert.ok(Buffer.byteLength(JSON.stringify(snap.nodes)) <= customLimits.maxBytes)
    assert.equal(new Set(snap.nodes.map(n => n.ref)).size, snap.nodes.length)
    const serialized = JSON.stringify(snap)
    for (const secret of expectedSecretValues) {
      assert.equal(serialized.includes(secret), false, 'sensitive input leaked: ' + secret)
    }
    // Check UTF-8 exact budget accounting and live ref mapping.
    let byteSum = 0
    for (const n of snap.nodes) {
      byteSum += encoder.encode(JSON.stringify(n)).length + 1
      assert.ok(world.refNode(n.ref), 'every node ref must map to live element')
      if (n.href) {
        assert.match(n.href, /^https?:/)
        assert.ok(n.href.length <= 2048)
      }
      if (n.options) assert.ok(n.options.length <= 20)
    }
    assert.ok(byteSum <= Math.floor(customLimits.maxBytes * 0.75))
  }

  // Prototype-key tags/types and maxNodeBytes continue-not-break check.
  const protoWorld = createDomWorld({
    elements: [
      { localName: 'input', type: 'toString', value: 'x', attrs: { 'aria-label': 'proto' } },
      { localName: 'button', innerText: 'B'.repeat(180), attrs: {} },
      { localName: 'button', innerText: 'ok', attrs: {} },
    ],
  })
  const protoSnap = await protoWorld.exec({ operation: 'snapshot', localControls: true }, { ...limits, maxBytes: 260 }, 1)
  assert.equal(protoSnap.nodes[0].role, 'textbox', 'prototype type must not return Object.prototype.toString')
  assert.ok(protoSnap.nodes.some(n => n.name === 'ok'), 'oversized node must continue so smaller later node fits')
  assert.equal(protoSnap.truncated, true)
})

test('property: ordinary snapshot respects maxControls/snapshotChars truncation and exposes hidden/calendar metadata', async () => {
  const world = createDomWorld({
    elements: [
      { localName: 'time', innerText: 'Dec 31', attrs: { datetime: '2026-12-31' } },
      { localName: 'time', innerText: 'Bad', attrs: { datetime: '2026-02-30' } },
      { localName: 'time', innerText: 'Hidden', attrs: { datetime: '2026-12-31', 'aria-hidden': 'true' } },
      { localName: 'input', type: 'file', value: 'secret-path', attrs: { 'aria-label': 'Upload' } },
      ...Array.from({ length: 12 }, (_, i) => ({ localName: 'button', innerText: 'Btn ' + i })),
    ],
  })
  const snap = await world.exec({ operation: 'snapshot', localControls: false }, { ...limits, maxControls: 6 }, 1)
  assert.equal(snap.nodes, undefined)
  assert.equal(snap.truncated, true)
  assert.match(snap.accessibilityTree, /datetime="2026-12-31"/)
  assert.doesNotMatch(snap.accessibilityTree, /datetime="2026-02-30"/)
  assert.equal((snap.accessibilityTree.match(/datetime="2026-12-31"/g) || []).length, 1, 'aria-hidden time must omit datetime')
  assert.doesNotMatch(snap.accessibilityTree, /secret-path/)
})

test('property: nested iframe coordinate transform terminates and shadow DOM labels/scroll cross boundaries (396cf46)', async () => {
  const deepBtn = {
    localName: 'button',
    innerText: 'Deep iframe button',
    getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, right: 50, bottom: 40, width: 40, height: 20 }),
  }
  const innerFrame = {
    localName: 'iframe',
    clientLeft: 2, clientTop: 3, offsetWidth: 100, offsetHeight: 50,
    getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, right: 210, bottom: 120, width: 200, height: 100 }),
    frameText: 'inner text',
    frameElements: [deepBtn],
  }
  const outerFrame = {
    localName: 'iframe',
    clientLeft: 1, clientTop: 4, offsetWidth: 200, offsetHeight: 100,
    getBoundingClientRect: () => ({ x: 50, y: 60, left: 50, top: 60, right: 450, bottom: 260, width: 400, height: 200 }),
    frameText: 'outer text',
    frameElements: [innerFrame],
  }
  const hiddenFrame = {
    localName: 'iframe',
    attrs: { 'aria-hidden': 'true' },
    frameText: 'hidden frame text',
    frameElements: [{ localName: 'button', innerText: 'Should be skipped' }],
  }
  const shadowBtn = {
    localName: 'button',
    attrs: { 'aria-labelledby': 'lbl-1 lbl-2' },
    innerText: '',
  }
  const shadowHost = {
    localName: 'div',
    innerText: 'shadow host',
    shadowChildren: [
      { localName: 'span', attrs: { id: 'lbl-1' }, textContent: 'Shadow' },
      { localName: 'span', attrs: { id: 'lbl-2' }, textContent: 'Label' },
      shadowBtn,
    ],
  }
  let lightScrolled = 0
  const lightScroll = {
    localName: 'section',
    scrollHeight: 900, clientHeight: 300,
    style: { overflowY: 'auto' },
    scrollBy: ({ top }) => { lightScrolled += top },
    children: [shadowHost],
  }
  const world = createDomWorld({ elements: [outerFrame, hiddenFrame, lightScroll] })
  const localSnap = await world.snapshot(true)
  assert.ok(localSnap.nodes.some(n => n.name === 'Deep iframe button'))
  assert.ok(!localSnap.nodes.some(n => n.name === 'Should be skipped'))
  assert.equal(localSnap.text.includes('hidden frame text'), false)
  assert.ok(localSnap.text.includes('inner text'))
  const sNode = localSnap.nodes.find(n => n.name === 'Shadow Label')
  assert.ok(sNode, 'aria-labelledby must resolve inside ShadowRoot')

  // Nested iframe coordinate math (would infinite-loop on pre-fix base!).
  const fNode = localSnap.nodes.find(n => n.name === 'Deep iframe button')
  await world.act({ action: 'click', locator: 'aria-ref=' + fNode.ref })
  // deepBtn center: (30, 30) -> inner: (10 + (2+30)*200/100, 20 + (3+30)*100/50) = (74, 86)
  // outer: (50 + (1+74)*400/200, 60 + (4+86)*200/100) = (200, 240)
  assert.deepEqual(structuredClone(world.pointerCalls.at(-1)), { phase: 'click', x: 200, y: 240 })

  // Shadow DOM scroll climbs across shadow host into light DOM container.
  await world.act({ action: 'scroll', locator: 'aria-ref=' + sNode.ref, deltaY: 180 })
  assert.equal(lightScrolled, 180)

  // Non-localControls still visits hidden iframe.
  const fullSnap = await world.snapshot(false)
  assert.match(fullSnap.accessibilityTree, /Should be skipped/)
  assert.equal(fullSnap.text.includes('hidden frame text'), true)

  // Zero-size iframe rejects invalid coordinates using a fresh ref.
  const freshSnap = await world.snapshot(true)
  const freshFNode = freshSnap.nodes.find(n => n.name === 'Deep iframe button')
  innerFrame.offsetWidth = 0
  await assert.rejects(world.act({ action: 'hover', locator: 'aria-ref=' + freshFNode.ref }), /Invalid target position/)
})

test('property: region priority and listKey match across standard closest fast path and fallback path (11bc2f1)', async () => {
  const rng = makeRng(SEED + 3)
  const makeTree = () => [
    {
      localName: 'footer',
      children: [{
        localName: 'aside',
        children: [{
          localName: 'nav',
          children: [{ localName: 'ul', children: [
            { localName: 'button', innerText: 'Nested Sidebar' },
            { localName: 'button', innerText: 'Nested Sidebar 2' },
          ] }],
        }],
      }],
    },
    {
      localName: 'div',
      attrs: { class: 'my-slideover' },
      children: [{ localName: 'button', innerText: 'Drawer Btn' }],
    },
    {
      localName: 'div',
      attrs: { class: 'navigation-drawer' },
      children: [{ localName: 'button', innerText: 'NavDrawer Btn' }],
    },
    {
      localName: 'div',
      attrs: { role: 'dialog' },
      children: [
        { localName: 'h2', innerText: 'Dialog Head' },
        { localName: 'div', attrs: { role: 'status' }, innerText: 'Status Msg' },
        { localName: 'aside', children: [{ localName: 'button', innerText: 'Modal Wins' }] },
      ],
    },
    {
      localName: 'main',
      children: [{ localName: 'ul', children: Array.from({ length: 12 }, (_, i) => ({
        localName: 'a', href: 'https://example.org/item/' + i, protocol: 'https:', username: '', password: '',
        innerText: i === 7 ? 'Target Report' : 'Row ' + i,
        attrs: { href: 'https://example.org/item/' + i },
      })) }],
    },
  ]
  const fastWorld = createDomWorld({ elements: makeTree(), standardClosest: true })
  const slowWorld = createDomWorld({ elements: makeTree(), standardClosest: false })
  const fast = await fastWorld.snapshot(true)
  const slow = await slowWorld.snapshot(true)
  const stripRef = snap => {
    const cloned = structuredClone(snap)
    return { ...cloned, nodes: cloned.nodes.map(({ ref: _ref, ...rest }) => rest) }
  }
  assert.deepEqual(stripRef(fast), stripRef(slow))
  const byName = Object.fromEntries(fast.nodes.map(n => [n.name, n]))
  assert.equal(byName['Nested Sidebar'].region, 'sidebar')
  assert.equal(byName['Nested Sidebar'].listKey, byName['Nested Sidebar 2'].listKey)
  assert.equal(byName['Drawer Btn'].region, 'drawer')
  assert.equal(byName['NavDrawer Btn'].region, 'sidebar')
  assert.equal(byName['Modal Wins'].region, 'modal')
  assert.equal(fast.hasModal, true)
  assert.ok(fast.headings.some(h => h.region === 'modal' && h.text === 'Status Msg'))

  // Integrate directly with compressAccessibilityTree and verify live ref mapping.
  const compressed = compressAccessibilityTree(fast, { goal: '打开 Target Report', limits: limits.jev })
  assert.ok(compressed.foldedSummaries.length > 0, 'listKey must enable folding')
  assert.ok(compressed.nodes.some(n => n.name === 'Target Report'))
  for (const node of compressed.nodes) assert.ok(fastWorld.refNode(node.ref))

  // Also ensure random mock ancestor overrides (only in fallback closest) still exclude hidden items.
  const overrideWorld = createDomWorld({
    standardClosest: false,
    elements: [
      { localName: 'button', innerText: 'HiddenByAncestor', ancestor: '[aria-hidden=true]' },
      { localName: 'button', innerText: 'Visible' },
      { localName: 'div', ancestor: '[role=dialog]', innerText: 'x', attrs: { role: 'status' } },
    ],
  })
  const ovSnap = await overrideWorld.snapshot(true)
  assert.deepEqual(structuredClone(ovSnap.nodes.map(n => n.name)), ['Visible'])
  assert.ok(rng() >= 0)
})

test('property: act operations enforce guards, event ordering, and smart settle ignores overlay pointer nodes', async () => {
  const input = { localName: 'input', type: 'text', value: 'hello', selectionStart: 5, selectionEnd: 5, attrs: { 'aria-label': 'Name' } }
  let submitted = 0
  input.form = { requestSubmit() { submitted++ } }
  const area = { localName: 'textarea', value: 'a', selectionStart: 1, selectionEnd: 1, attrs: { 'aria-label': 'Notes' } }
  const sel = {
    localName: 'select',
    options: [
      { label: 'One', value: '1', disabled: false, selected: false },
      { label: 'Two', value: '2', disabled: true, selected: false },
      { label: 'Three', value: '3', disabled: false, selected: false },
    ],
    attrs: { 'aria-label': 'Pick' },
  }
  const btn = { localName: 'button', innerText: 'Run', attrs: {} }
  const file = { localName: 'input', type: 'file', multiple: false, hiddenRect: true, attrs: { type: 'file' } }
  const sensitiveBtn = { localName: 'input', type: 'button', value: 'otp-999', autocomplete: 'one-time-code', attrs: { type: 'button', autocomplete: 'one-time-code' } }
  const world = createDomWorld({ elements: [input, area, sel, btn, file, sensitiveBtn] })
  const snap = await world.snapshot(true)
  assert.equal(JSON.stringify(snap).includes('otp-999'), false, 'sensitive button input must mask value in label/name')
  const ref = name => 'aria-ref=' + snap.nodes.find(n => n.name === name).ref

  // clickCount clamped to 3 + dblclick on n===2 + right click emits contextmenu.
  await world.act({ action: 'click', locator: ref('Run'), clickCount: 5 })
  const evTypes = world.events.filter(e => e.kind === 'event' && e.el === btn).map(e => e.type)
  assert.equal(evTypes.filter(t => t === 'click').length, 3)
  assert.equal(evTypes.filter(t => t === 'dblclick').length, 1)
  world.events.length = 0
  await world.act({ action: 'click', locator: ref('Run'), button: 'right' })
  assert.ok(world.events.some(e => e.kind === 'event' && e.type === 'contextmenu'))

  // type clear / insert / beforeinput preventDefault.
  await world.act({ action: 'type', locator: ref('Name'), text: ' world', clear: false })
  assert.equal(input.value, 'hello world')
  await world.act({ action: 'type', locator: ref('Name'), text: 'fresh', clear: true })
  assert.equal(input.value, 'fresh')
  input.onEvent = ev => { if (ev.type === 'beforeinput') ev.preventDefault() }
  await assert.rejects(world.act({ action: 'type', locator: ref('Name'), text: 'nope' }), /Input prevented/)
  input.onEvent = null

  // select validates disabled / multiple and updates selected flags.
  await assert.rejects(world.act({ action: 'select', locator: ref('Pick'), values: ['Two'] }), /Option unavailable/)
  await assert.rejects(world.act({ action: 'select', locator: ref('Pick'), values: ['One', 'Three'] }), /Option unavailable/)
  await world.act({ action: 'select', locator: ref('Pick'), values: ['Three'] })
  assert.equal(sel.options[2].selected, true)

  // press Enter on input submits form; Enter on textarea inserts newline; Tab wraps focus.
  await world.act({ action: 'press', locator: ref('Name'), key: 'Enter' })
  assert.equal(submitted, 1)
  await world.act({ action: 'press', locator: ref('Notes'), key: 'Enter' })
  assert.equal(area.value, 'a\n')
  btn.tabIndex = 0; input.tabIndex = 0; area.tabIndex = 0; sel.tabIndex = 0
  await world.act({ action: 'press', locator: ref('Run'), key: 'Tab' })
  assert.equal(world.document.activeElement, input)

  // drag dispatches dragend even if drop handler throws.
  btn.onEvent = ev => { if (ev.type === 'drop') throw new Error('boom') }
  world.events.length = 0
  await assert.rejects(world.act({ action: 'drag', source: ref('Name'), target: ref('Run') }), /boom/)
  assert.ok(world.events.some(e => e.kind === 'event' && e.el === input && e.type === 'dragend'))
  btn.onEvent = null

  // upload matches hidden file input via CSS selector and clears when paths=[].
  await world.act({ action: 'upload', selector: 'input[type=file]', paths: [] })
  assert.equal(file.value, '')
  await assert.rejects(world.act({ action: 'upload', selector: 'input[type=file]', paths: ['/a', '/b'] }), /compatible file input/)

  // Point shift during pointer postMessage throws Target changed.
  world.rectsOverride.set('20,20', btn)
  world.setPointerHook(() => { world.rectsOverride.set('20,20', input) })
  await assert.rejects(world.act({ action: 'click', x: 20, y: 20 }), /Target changed/)
  world.setPointerHook(null)

  // Unknown operation / action / ambiguous CSS selector.
  await assert.rejects(world.exec({ operation: 'nope' }, limits, 1), /Unknown operation/)
  await assert.rejects(world.act({ action: 'nope', locator: ref('Run') }), /Unknown browser action/)
  await assert.rejects(world.act({ action: 'click', selector: 'input' }), /Multiple matches/)

  // waitForSettle ignores overlay pointer nodes and disconnects observer.
  let cbRef = null
  const settleWorld = createDomWorld({
    elements: [btn],
    mutationDriver: cb => { cbRef = cb },
  })
  const overlayNode = { nodeType: 1, getAttribute: k => (k === 'aria-hidden' ? 'true' : null), style: { pointerEvents: 'none' } }
  const timer = setTimeout(() => {
    cbRef?.([{ type: 'childList', target: settleWorld.document.body, addedNodes: [overlayNode], removedNodes: [] }])
  }, 15)
  const t0 = performance.now()
  await settleWorld.snapshot(true, { settle: { quietMs: 80, maxMs: 600 } })
  clearTimeout(timer)
  assert.ok(performance.now() - t0 < 400, 'overlay pointer mutation must not delay settle to maxMs')
  assert.equal(settleWorld.observers[0].disconnected, true)
})

test('property: aria-ref wait_for and scroll execute zero full-DOM scans and local snapshot uses one scan per root', async () => {
  const rows = Array.from({ length: 400 }, (_, i) => ({
    localName: 'li',
    children: [{ localName: 'a', href: 'https://example.org/' + i, protocol: 'https:', username: '', password: '', innerText: 'Item ' + i, attrs: { href: 'https://example.org/' + i } }],
  }))
  const world = createDomWorld({ elements: [{ localName: 'ul', children: rows }] })
  world.resetCounters()
  const snap = await world.snapshot(true)
  assert.equal(world.counters.qsa, 1, 'localControls snapshot must scan each root exactly once')
  assert.ok(world.counters.gcs <= limits.maxControls + 5, 'must not call getComputedStyle on controls beyond maxControls')
  const ref = 'aria-ref=' + snap.nodes[10].ref
  world.resetCounters()
  assert.equal((await world.wait({ locator: ref })).pending, false)
  assert.equal(world.counters.qsa, 0)
  world.resetCounters()
  await world.act({ action: 'scroll', locator: ref, deltaY: 120 })
  assert.equal(world.counters.qsa, 0)
})

test('property: 18000-ancestor deep DOM runs iteratively without stack overflow and defaultView=null is rejected', async () => {
  const depth = 18000
  const all = []
  class ElementBase {}
  ElementBase.prototype.closest = function closest(sel) {
    for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.matches(sel)) return cur
    }
    return null
  }
  const doc = {
    body: { innerText: 'deep' },
    readyState: 'complete',
    defaultView: {
      innerWidth: 1280,
      innerHeight: 800,
      Element: ElementBase,
      getComputedStyle: () => ({ visibility: 'visible' }),
    },
    querySelectorAll: sel => (sel === '*' ? all : all.filter(el => el.matches(sel))),
  }
  const mkNode = (localName, parentElement, attrs = {}, extra = {}) => {
    const el = {
      nodeType: 1,
      localName,
      isConnected: true,
      parentElement,
      ownerDocument: doc,
      getAttribute: k => (Object.hasOwn(attrs, k) ? attrs[k] : null),
      hasAttribute: k => Object.hasOwn(attrs, k),
      hasAttributes: () => Object.keys(attrs).length > 0,
      matches: sel => matchSelector(el, sel),
      closest: ElementBase.prototype.closest,
      getClientRects: () => [1],
      getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 }),
      ...extra,
    }
    all.push(el)
    return el
  }
  // Build deepest node FIRST so snapshot visits deepButton before any ancestor is cached.
  let cur = mkNode('aside', null)
  const listRoot = mkNode('ul', cur)
  cur = listRoot
  for (let i = 0; i < depth; i++) cur = mkNode('div', cur)
  const deepBtn = mkNode('button', cur, {}, { innerText: 'Deep Visible' })
  const hiddenRoot = mkNode('div', null, { 'aria-hidden': 'true' })
  let hCur = hiddenRoot
  for (let i = 0; i < depth; i++) hCur = mkNode('div', hCur)
  const deepHidden = mkNode('button', hCur, {}, { innerText: 'Deep Hidden' })
  // Reverse order so the deepest leaves are visited first (worst-case uncached chain walk).
  all.reverse()
  // Place a detached/defaultView=null button that must be rejected by visible().
  const detachedDoc = { defaultView: null }
  const noViewBtn = mkNode('button', null, {}, { innerText: 'No View', ownerDocument: detachedDoc })
  assert.ok(deepHidden && noViewBtn)

  let seed = 0
  const exec = vm.runInNewContext(source, {
    document: doc,
    location: new URL('https://example.org/deep'),
    URL,
    TextEncoder,
    performance,
    setTimeout,
    crypto: { getRandomValues: arr => { arr[0] = ++seed; return arr } },
    window: { innerWidth: 1280, innerHeight: 800, scrollBy() {} },
  })
  const snap = await exec({ operation: 'snapshot', localControls: true }, limits, 1)
  assert.deepEqual(structuredClone(snap.nodes.map(n => n.name)), ['Deep Visible'])
  assert.equal(snap.nodes[0].region, 'sidebar')
  assert.equal(snap.nodes[0].listKey, 'L0')
  // Verify find('aria-ref=...') also rejects when ownerDocument.defaultView becomes null.
  deepBtn.ownerDocument = detachedDoc
  await assert.rejects(exec({ operation: 'wait_for', locator: 'aria-ref=' + snap.nodes[0].ref }, limits, 1), /Stale reference/)
})
