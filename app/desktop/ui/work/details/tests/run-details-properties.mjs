import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import { buildSync } from 'esbuild'
import { DESKTOP } from '../../../../../../core/contracts/spec.ts'
import { cardLayout, gitOptions, groupAgents, keyChord } from '../../algorithms/details.ts'
import { createDetailsCache, makeSessionKeys } from '../cache.ts'

const LIMITS = DESKTOP.work.details
const INTERVAL = LIMITS.statusIntervalMs

const rng = seed => {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
}

// ---------------------------------------------------------------------------
// Minimal React 19-compatible runtime with callback ref cleanups & strict
// no-useEffect enforcement. Throws if useEffect is ever called.
// ---------------------------------------------------------------------------
function createReactHarness({ doc, win, nav, resizeObservers, timers, icons }) {
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key })
  const Fragment = Symbol('Fragment')
  const metrics = {
    renders: 0,
    writesAfterUnmount: 0,
    useEffectCalls: 0,
    cleanups: 0,
    refCleanups: 0,
    layoutCleanups: 0,
    portalCount: 0,
  }
  const elementsById = new Map()
  let activeRoot = null

  function createFakeNode(tag, id = '') {
    const attrs = new Map()
    const listeners = new Map()
    const classes = new Set()
    const styles = new Map()
    const node = {
      tagName: String(tag).toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      dataset: {},
      textContent: '',
      children: [],
      parentNode: null,
      clientWidth: 1200,
      clientHeight: 800,
      scrollHeight: 200,
      offsetWidth: 200,
      offsetHeight: 160,
      scrollTop: 0,
      focused: false,
      style: {
        setProperty(k, v) { styles.set(k, String(v)) },
        removeProperty(k) { styles.delete(k) },
        getPropertyValue(k) { return styles.get(k) ?? '' },
        set left(v) { styles.set('left', String(v)) },
        get left() { return styles.get('left') ?? '' },
        set top(v) { styles.set('top', String(v)) },
        get top() { return styles.get('top') ?? '' },
      },
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        contains: c => classes.has(c),
      },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.get(k) ?? null },
      addEventListener(type, fn, capture = false) {
        const key = `${type}:${capture ? 1 : 0}`
        if (!listeners.has(key)) listeners.set(key, new Set())
        listeners.get(key).add(fn)
      },
      removeEventListener(type, fn, capture = false) {
        const key = `${type}:${capture ? 1 : 0}`
        listeners.get(key)?.delete(fn)
      },
      listenerCount(type, capture = false) {
        return listeners.get(`${type}:${capture ? 1 : 0}`)?.size ?? 0
      },
      dispatchEvent(event) {
        const ev = {
          preventDefault() { ev.defaultPrevented = true },
          stopPropagation() {},
          defaultPrevented: false,
          currentTarget: node,
          target: event.target ?? node,
          ...event,
        }
        for (const cap of [1, 0]) {
          const list = listeners.get(`${ev.type}:${cap}`)
          if (list) for (const fn of [...list]) fn(ev)
        }
        return !ev.defaultPrevented
      },
      replaceChildren(...items) {
        node.children = items.map(it => typeof it === 'string' ? { text: it } : it)
        node.textContent = items.map(it => typeof it === 'string' ? it : (it?.textContent ?? '')).join('')
      },
      append(...items) {
        for (const it of items) {
          node.children.push(typeof it === 'string' ? { text: it } : it)
          node.textContent += typeof it === 'string' ? it : (it?.textContent ?? '')
        }
      },
      getBoundingClientRect: () => ({ left: 100, right: 200, top: 50, bottom: 80, width: 100, height: 30 }),
      querySelectorAll: () => [],
      querySelector: () => null,
      closest(sel) {
        return node._matches?.(sel) ? node : null
      },
      contains(target) {
        return target === node || node._contains?.(target) || false
      },
      focus() { node.focused = true },
      showModal() { node.open = true; node._modal = true },
      close() { node.open = false; node._modal = false },
    }
    if (id) elementsById.set(id, node)
    return node
  }

  class FakeElement {}
  class FakeNode {}
  function markNode(n) { Object.setPrototypeOf(n, FakeHTMLElement.prototype); return n }
  class FakeHTMLElement extends FakeElement {}
  Object.setPrototypeOf(FakeElement.prototype, FakeNode.prototype)

  const makeEl = (tag, id = '') => markNode(createFakeNode(tag, id))

  const depsChanged = (prev, next) =>
    !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]))

  let currentInstance = null
  let hookCursor = 0
  const instances = new Map()
  let pendingLayouts = []
  let pendingRefs = []
  let dirty = false
  let rendering = false

  function detachRef(slot) {
    if (slot.cleanup) {
      metrics.refCleanups++
      metrics.cleanups++
      const fn = slot.cleanup
      slot.cleanup = undefined
      slot.node = undefined
      fn()
    } else if (slot.ref && slot.node) {
      const prev = slot.ref
      slot.node = undefined
      if (typeof prev === 'function') prev(null)
      else prev.current = null
    }
  }

  function unmountInstance(inst) {
    inst.mounted = false
    for (const slot of inst.layoutSlots) {
      if (slot.cleanup) {
        metrics.layoutCleanups++
        metrics.cleanups++
        const fn = slot.cleanup
        slot.cleanup = undefined
        fn()
      }
    }
    for (const childPath of [...instances.keys()]) {
      if (childPath.startsWith(inst.path + '/')) {
        const child = instances.get(childPath)
        instances.delete(childPath)
        if (child) unmountInstance(child)
      }
    }
    for (const refSlot of inst.refSlots.values()) detachRef(refSlot)
    inst.refSlots.clear()
  }

  function renderVNode(vnode, path) {
    if (vnode == null || typeof vnode === 'boolean' || typeof vnode === 'string' || typeof vnode === 'number') {
      return vnode
    }
    if (Array.isArray(vnode)) {
      return vnode.map((item, idx) => renderVNode(item, `${path}[${item?.key ?? idx}]`))
    }
    if (vnode.type === Fragment) {
      return renderVNode(vnode.props.children, `${path}:F`)
    }
    if (vnode.type && typeof vnode.type === 'object' && vnode.type.$$memo) {
      return renderVNode(jsx(vnode.type.type, vnode.props, vnode.key), path)
    }
    if (typeof vnode.type === 'function') {
      const key = vnode.key != null ? `k:${String(vnode.key)}` : ''
      const instPath = `${path}/${vnode.type.name || 'anon'}${key}`
      let inst = instances.get(instPath)
      if (!inst || inst.type !== vnode.type) {
        if (inst) unmountInstance(inst)
        inst = {
          path: instPath,
          type: vnode.type,
          hooks: [],
          layoutSlots: [],
          refSlots: new Map(),
          mounted: true,
          subCleanups: new Map(),
          _seen: true,
          _seenRefs: new Set(),
          _layoutCursor: 0,
        }
        instances.set(instPath, inst)
      }
      inst._seen = true
      const prevInst = currentInstance
      const prevCursor = hookCursor
      currentInstance = inst
      hookCursor = 0
      const out = vnode.type(vnode.props)
      const rendered = renderVNode(out, instPath)
      currentInstance = prevInst
      hookCursor = prevCursor
      return rendered
    }
    // Host element
    const owner = currentInstance
    const refSlotKey = `${path}/${vnode.type}${vnode.key != null ? `:${String(vnode.key)}` : ''}`
    if (owner && 'ref' in vnode.props) {
      const refFn = vnode.props.ref
      owner._seenRefs.add(refSlotKey)
      const slot = owner.refSlots.get(refSlotKey)
      if (!slot || slot.ref !== refFn) {
        pendingRefs.push(() => {
          if (slot) detachRef(slot)
          if (typeof refFn === 'function') {
            const node = slot?.existingNode ?? makeEl(vnode.type)
            node.className = vnode.props.className ?? ''
            const cleanup = refFn(node)
            owner.refSlots.set(refSlotKey, {
              ref: refFn,
              node,
              existingNode: node,
              cleanup: typeof cleanup === 'function' ? cleanup : undefined,
            })
          } else if (refFn && typeof refFn === 'object') {
            const node = slot?.existingNode ?? makeEl(vnode.type)
            node.className = vnode.props.className ?? ''
            refFn.current = node
            owner.refSlots.set(refSlotKey, { ref: refFn, node, existingNode: node })
          }
        })
      }
    }
    const children = renderVNode(vnode.props.children, `${path}/${vnode.type}${vnode.key != null ? `:${String(vnode.key)}` : ''}`)
    return { type: vnode.type, props: { ...vnode.props, children }, key: vnode.key }
  }

  function scheduleRender() {
    if (rendering) { dirty = true; return }
    doRender()
  }

  function doRender() {
    if (!activeRoot) return
    rendering = true
    do {
      dirty = false
      metrics.renders++
      for (const inst of instances.values()) {
        inst._seen = false
        inst._seenRefs = new Set()
        inst._layoutCursor = 0
      }
      pendingLayouts = []
      pendingRefs = []
      activeRoot.tree = renderVNode(activeRoot.element, 'root')
      // Detach unrendered refs & unmount removed component instances.
      for (const inst of [...instances.values()]) {
        if (!inst._seen) {
          instances.delete(inst.path)
          unmountInstance(inst)
          for (const unsub of inst.subCleanups.values()) unsub()
          inst.subCleanups.clear()
        } else {
          for (const [k, slot] of [...inst.refSlots.entries()]) {
            if (!inst._seenRefs.has(k)) {
              inst.refSlots.delete(k)
              detachRef(slot)
            }
          }
        }
      }
      for (const attach of pendingRefs) attach()
      for (const runLayout of pendingLayouts) runLayout()
    } while (dirty && activeRoot)
    rendering = false
  }

  const react = {
    Fragment,
    memo: type => ({ $$memo: true, type }),
    useState(initial) {
      const inst = currentInstance
      const idx = hookCursor++
      const slot = inst.hooks[idx] ??= { value: typeof initial === 'function' ? initial() : initial }
      const setState = next => {
        if (!inst.mounted) { metrics.writesAfterUnmount++; return }
        const val = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(val, slot.value)) return
        slot.value = val
        scheduleRender()
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const inst = currentInstance
      const idx = hookCursor++
      return (inst.hooks[idx] ??= { current: initial })
    },
    useMemo(factory, deps) {
      const inst = currentInstance
      const idx = hookCursor++
      const slot = inst.hooks[idx]
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory()
        inst.hooks[idx] = { value, deps }
        return value
      }
      return slot.value
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps)
    },
    useLayoutEffect(fn, deps) {
      const inst = currentInstance
      const idx = inst._layoutCursor++
      const prev = inst.layoutSlots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        const slot = prev ?? { cleanup: undefined, deps: undefined }
        slot.deps = deps
        inst.layoutSlots[idx] = slot
        pendingLayouts.push(() => {
          if (!inst.mounted) return
          if (slot.cleanup) {
            metrics.layoutCleanups++
            metrics.cleanups++
            slot.cleanup()
            slot.cleanup = undefined
          }
          const cleanup = fn()
          if (typeof cleanup === 'function') slot.cleanup = cleanup
        })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const inst = currentInstance
      const idx = hookCursor++
      const prev = inst.hooks[idx]
      const snap = getSnapshot()
      if (!prev || prev.subscribe !== subscribe) {
        inst.subCleanups.get(idx)?.()
        const unsub = subscribe(() => {
          if (!inst.mounted) { metrics.writesAfterUnmount++; return }
          const nextSnap = getSnapshot()
          if (!Object.is(nextSnap, inst.hooks[idx].snap)) {
            inst.hooks[idx].snap = nextSnap
            scheduleRender()
          }
        })
        inst.subCleanups.set(idx, unsub)
        inst.hooks[idx] = { subscribe, snap }
      } else {
        prev.snap = snap
      }
      return snap
    },
    useEffect() {
      metrics.useEffectCalls++
      throw new Error('Forbidden useEffect call detected at runtime!')
    },
  }

  const reactDom = {
    createPortal(node) {
      metrics.portalCount++
      return node
    },
  }
  const reactDomClient = {
    createRoot: () => ({
      render(el) {
        if (el == null) {
          if (activeRoot) {
            for (const inst of [...instances.values()]) {
              instances.delete(inst.path)
              unmountInstance(inst)
              for (const unsub of inst.subCleanups.values()) unsub()
              inst.subCleanups.clear()
            }
            activeRoot = null
          }
          return
        }
        if (!activeRoot) activeRoot = { element: el, tree: null }
        else activeRoot.element = el
        doRender()
      },
    }),
  }

  const lucideStub = new Proxy({}, { get: (_, name) => icons?.[name] ?? (props => jsx('svg', { 'data-icon': String(name), ...props })) })
  const loadBundle = entryRel => {
    const out = buildSync({
      entryPoints: [new URL(entryRel, import.meta.url).pathname],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
      define: { __DETAILS__: JSON.stringify(LIMITS) },
    }).outputFiles[0].text
    const mod = { exports: {} }
    const req = id => ({
      react,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment },
      'react-dom': reactDom,
      'react-dom/client': reactDomClient,
      'lucide-react': lucideStub,
    })[id]
    class FakeResizeObserver {
      constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; resizeObservers.push(this) }
      observe(el) { this.targets.push(el) }
      disconnect() { this.disconnected = true }
      trigger() { if (!this.disconnected) this.cb() }
    }
    vm.runInNewContext(out, {
      module: mod,
      exports: mod.exports,
      require: id => {
        const hit = req(id)
        if (!hit) throw new Error(`Unexpected external import: ${id}`)
        return hit
      },
      window: win,
      document: doc,
      navigator: nav,
      Element: FakeElement,
      Node: FakeNode,
      HTMLElement: FakeHTMLElement,
      ResizeObserver: FakeResizeObserver,
      CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail } },
      innerWidth: 1200,
      innerHeight: 800,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      Date,
      console,
      Reflect,
      Promise,
      JSON,
      Map,
      Set,
      Object,
      Array,
      Math,
      Number,
      String,
      Boolean,
      Error,
      RegExp,
      Symbol,
      queueMicrotask,
    })
    return mod.exports
  }

  const isEl = n => n != null && typeof n === 'object' && 'props' in n && 'type' in n
  const kids = n => n?.props?.children == null ? [] : [n.props.children].flat(Infinity).filter(c => c != null && typeof c !== 'boolean')
  const findAll = (n, pred, out = []) => {
    if (Array.isArray(n)) { for (const c of n) findAll(c, pred, out); return out }
    if (isEl(n)) {
      if (pred(n)) out.push(n)
      for (const c of kids(n)) findAll(c, pred, out)
    }
    return out
  }
  const textOf = n => Array.isArray(n) ? n.map(textOf).join('') : isEl(n) ? kids(n).map(textOf).join('') : (n == null || typeof n === 'boolean' ? '' : String(n))
  const getRefNode = (predicate) => {
    for (const inst of instances.values()) {
      for (const [k, slot] of inst.refSlots.entries()) {
        if (predicate(k, slot)) return slot.node
      }
    }
    return null
  }

  return {
    jsx,
    makeEl,
    elementsById,
    metrics,
    instances,
    loadBundle,
    createRoot: () => reactDomClient.createRoot(),
    getTree: () => activeRoot?.tree ?? null,
    rerender: el => { if (activeRoot) { activeRoot.element = el; doRender() } },
    findAll,
    textOf,
    kids,
    getRefNode,
  }
}

function makeFakeEnv() {
  const docListeners = new Map()
  let modalOpen = false
  const doc = {
    hidden: false,
    activeElement: null,
    body: { _tag: 'BODY' },
    documentElement: { lang: 'zh-CN' },
    title: '',
    elements: new Map(),
    getElementById(id) { return doc.elements.get(id) ?? null },
    createElement(tag) {
      const n = {
        tagName: tag.toUpperCase(), className: '', textContent: '', tabIndex: 0, href: '', title: '', dataset: {}, children: [],
        append(...items) {
          for (const it of items) {
            n.children.push(it)
            n.textContent += typeof it === 'string' ? it : (it?.textContent ?? '')
          }
        },
        replaceChildren(...items) { n.children = []; n.textContent = ''; n.append(...items) },
      }
      return n
    },
    createTextNode(text) { return { textContent: String(text) } },
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${capture ? 1 : 0}`
      if (!docListeners.has(key)) docListeners.set(key, new Set())
      docListeners.get(key).add(fn)
    },
    removeEventListener(type, fn, capture = false) {
      docListeners.get(`${type}:${capture ? 1 : 0}`)?.delete(fn)
    },
    listenerCount(type, capture = false) {
      return docListeners.get(`${type}:${capture ? 1 : 0}`)?.size ?? 0
    },
    dispatchEvent(event) {
      const ev = {
        preventDefault() { ev.defaultPrevented = true },
        stopPropagation() {},
        defaultPrevented: false,
        ...event,
      }
      for (const cap of [1, 0]) {
        const list = docListeners.get(`${ev.type}:${cap}`)
        if (list) for (const fn of [...list]) fn(ev)
      }
      return !ev.defaultPrevented
    },
    querySelector(sel) {
      if (sel === 'dialog:modal') return modalOpen ? {} : null
      return null
    },
    querySelectorAll: () => [],
    setModalOpen(next) { modalOpen = next },
  }
  const resizeObservers = []
  let timerId = 0
  const activeTimers = new Map()
  const timers = {
    setTimeout(fn, ms) { const id = ++timerId; activeTimers.set(id, { fn, ms }); return id },
    clearTimeout(id) { activeTimers.delete(id) },
    active: activeTimers,
    async flushDue() {
      const entries = [...activeTimers.entries()]
      activeTimers.clear()
      for (const [, entry] of entries) entry.fn()
      await flushMicrotasks()
    },
  }
  const win = {
    webkit: { messageHandlers: {} },
    ChonkyFishUI: { enhanceSelect: () => ({ sync() {}, destroy() {} }) },
    openWorkPreview: () => {},
  }
  const nav = { platform: 'MacIntel', userAgent: 'Mac', language: 'zh-CN', clipboard: { writeText: async () => {} } }
  return { doc, win, nav, resizeObservers, timers }
}

// ---------------------------------------------------------------------------
// 1. Static & baseline hygiene check
// ---------------------------------------------------------------------------
test('details TS migration removes all 9 useEffect entries and leaves zero useEffect tokens', () => {
  const baseline = JSON.parse(readFileSync(new URL('../../../../../../scripts/quality/use-effect-baseline.json', import.meta.url), 'utf8'))
  assert.equal(Object.keys(baseline).some(k => k.includes('details/')), false)
  for (const rel of [
    '../../algorithms/details.ts',
    '../types.ts',
    '../cache.ts',
    '../dialogs.tsx',
    '../panel.tsx',
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /\buseEffect\b/, `${rel} must not reference useEffect`)
    assert.doesNotMatch(src, /\bany\b\s*[,;)>\]=]/, `${rel} should avoid any`)
  }
})

// ---------------------------------------------------------------------------
// 2. Algorithms: exhaustive + seeded generative equivalence & formal invariants
// ---------------------------------------------------------------------------
test('algorithms/details.ts: cardLayout, gitOptions, keyChord, groupAgents invariants and baseline equivalence', () => {
  // cardLayout exact threshold & inset invariant
  assert.deepEqual(cardLayout(986, 700, LIMITS), { inline: false, inset: 0 })
  assert.deepEqual(cardLayout(987, 700, LIMITS), { inline: true, inset: 301 })
  assert.deepEqual(cardLayout(1200, 183, LIMITS), { inline: false, inset: 0 })
  assert.deepEqual(cardLayout(1200, 184, LIMITS), { inline: true, inset: 301 })
  const r = rng(20261230)
  for (let i = 0; i < 200; i++) {
    const lim = {
      cardWidth: 100 + Math.floor(r() * 300),
      cardGap: Math.floor(r() * 40),
      clearance: Math.floor(r() * 60),
      minChatWidth: 200 + Math.floor(r() * 600),
      minCardHeight: 80 + Math.floor(r() * 240),
    }
    const w = Math.floor(r() * 1800) - 100
    const h = Math.floor(r() * 1000) - 50
    const res = cardLayout(w, h, lim)
    const space = lim.cardWidth + lim.cardGap + lim.clearance
    const expectedInline = w - space - 23 >= lim.minChatWidth && h - 2 * lim.cardGap >= lim.minCardHeight
    assert.equal(res.inline, expectedInline)
    assert.equal(res.inset, expectedInline ? space - 23 : 0)
  }

  // Exhaust all boolean combinations of the Git flags.
  const flags = ['repo', 'dirty', 'conflicts', 'remote', 'branch', 'behind', 'ahead', 'forge', 'pr', 'head', 'upstream', 'primary', 'outgoing']
  const statusOps = new Set(['clean', 'conflict', 'diverged', 'detached'])
  for (let mask = 0; mask < (1 << flags.length); mask++) {
    const g = {}
    for (let b = 0; b < flags.length; b++) g[flags[b]] = (mask & (1 << b)) !== 0
    const ops = gitOptions(g)
    assert.equal(new Set(ops).size, ops.length, `duplicate op for mask=${mask}`)
    for (const op of ops) assert.equal(statusOps.has(op), false)
    if (!g.repo) {
      assert.deepEqual(ops, ['init'])
      continue
    }
    assert.equal(ops.includes('init'), false)
    if (g.conflicts) assert.equal(ops.some(op => op.startsWith('commit')), false)
    if (g.behind) assert.equal(ops.some(op => op === 'commitPush' || op === 'commitPushPR' || op === 'push' || op === 'pushPR'), false)
    if (g.ahead) assert.equal(ops.includes('pull') || ops.includes('pr'), false)
    if (g.primary) assert.equal(ops.includes('pushPR') || ops.includes('pr'), false)
    if (g.pr) assert.equal(ops.some(op => op === 'commitPushPR' || op === 'pushPR' || op === 'pr'), false)
    if (!g.remote && g.head) {
      assert.equal(ops.includes('publish'), true)
      assert.equal(ops.some(op => op === 'commitPush' || op === 'commitPushPR' || op === 'push' || op === 'pushPR'), false)
    }
  }

  // keyChord exhaustive over all 16 modifier masks x diverse keys
  const baseChord = e => [e.metaKey && 'cmd', e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.key.toLowerCase()].filter(Boolean).join('+')
  for (const key of ['', 'a', 'B', 'Escape', 'Enter', ' ', '+', 'ArrowDown']) {
    for (let mask = 0; mask < 16; mask++) {
      const ev = { metaKey: !!(mask & 1), ctrlKey: !!(mask & 2), altKey: !!(mask & 4), shiftKey: !!(mask & 8), key }
      const got = keyChord(ev)
      assert.equal(got, baseChord(ev))
      assert.equal(got.endsWith('+'), key === '+')
    }
  }

  // groupAgents seeded partition & ordering invariants
  assert.deepEqual(groupAgents(null), { running: [], finished: [] })
  assert.deepEqual(groupAgents(undefined), { running: [], finished: [] })
  for (let seed = 1; seed <= 100; seed++) {
    const rand = rng(seed)
    const len = Math.floor(rand() * 25)
    const msgs = Array.from({ length: len }, (_, i) => {
      const roll = rand()
      if (roll < 0.1) return null
      if (roll < 0.5) return { id: `u${i}`, role: 'assistant', status: 'completed' }
      return { id: `a${i}`, role: 'agent', status: rand() < 0.4 ? 'running' : rand() < 0.7 ? 'completed' : 'failed' }
    })
    const snapshot = msgs.slice()
    const { running, finished } = groupAgents(msgs)
    assert.deepEqual(msgs, snapshot, 'input mutated')
    const expectedRun = msgs.filter(m => m?.role === 'agent' && m.status === 'running')
    const expectedFin = msgs.filter(m => m?.role === 'agent' && m.status !== 'running').reverse()
    assert.deepEqual(running, expectedRun)
    assert.deepEqual(finished, expectedFin)
  }
})

// ---------------------------------------------------------------------------
// 3. Cache additional invariants: key injectivity, clear hygiene, detached branch, terminalOnly
// ---------------------------------------------------------------------------
test('cache.ts: length-prefixed key injectivity, clear hygiene, detached branch invalidation, logOnly merge, negative skew', () => {
  const rand = rng(99173)
  const alphabet = ['a', ':', '0', '1', '"', '[', ']', '\0', '\n', '/', '中文', '']
  const randStr = () => Array.from({ length: Math.floor(rand() * 8) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('')
  const seenSessions = new Map()
  const seenGit = new Map()
  for (let i = 0; i < 600; i++) {
    const p = { id: randStr(), path: randStr() }
    const t = { id: randStr(), workspaceId: randStr() }
    const cwd = randStr()
    const term = rand() < 0.25
    const k = makeSessionKeys(p, t, cwd, term)
    const tuple = JSON.stringify([p.id, p.path, t.id, t.workspaceId, cwd, term])
    if (seenSessions.has(k.sessionKey)) assert.equal(seenSessions.get(k.sessionKey), tuple, 'sessionKey collision')
    else seenSessions.set(k.sessionKey, tuple)
    if (!term && cwd) {
      const gTuple = JSON.stringify([p.id, p.path, cwd])
      if (seenGit.has(k.gitKey)) assert.equal(seenGit.get(k.gitKey), gTuple, 'gitKey collision')
      else seenGit.set(k.gitKey, gTuple)
    } else assert.equal(k.gitKey, '')
  }

  let clock = 5000
  const events = []
  const cache = createDetailsCache({ maxGitCache: 2, maxScriptsCache: 2, maxThreadCache: 2, maxBranchCache: 2, now: () => clock })
  cache.subscribe(ev => events.push(ev))
  const p = { id: 'p1', path: '/p1' }
  const t = { id: 't1', projectId: 'p1', workspaceId: '', status: 'idle', turnId: 'u1' }
  const k = makeSessionKeys(p, t, '/p1', false)
  const kt = makeSessionKeys(p, t, '/p1', true)
  const view = { state: { details: true, panelRevision: 1, projects: [p], threads: [t] }, thread: t, git: { currentBranch: 'main' } }
  cache.sync(view, k)
  const tok = cache.begin('info', k, k.sessionKey, true)
  cache.finish(tok, { cwd: '/p1', git: { repo: true, branch: 'main' }, scripts: [{ name: 's', command: 'echo 1', icon: 'play' }] })
  assert.equal(cache.infoDelay(k, INTERVAL), INTERVAL)

  // Detached HEAD ('') is a real branch change from 'main'.
  cache.sync({ ...view, git: { currentBranch: '' } }, k)
  assert.equal(cache.infoDelay(k, INTERVAL), 0)

  // Negative clock skew yields 0 delay instead of inflating past intervalMs.
  const tok2 = cache.begin('info', k, k.sessionKey, true)
  cache.finish(tok2, { cwd: '/p1', git: { repo: true, branch: '' }, scripts: [] })
  clock = 1000
  assert.equal(cache.infoDelay(k, INTERVAL), 0)

  // logOnly preserves existing servers and does not advance runtimeScanAt.
  clock = 6000
  cache.finish(cache.begin('runtime', k, k.sessionKey, true), { servers: [{ port: 3000 }], jobs: [{ id: 'j1', log: 'a' }] })
  const scanAt = cache.lastScanAt(k)
  clock = 7000
  cache.finish(cache.begin('runtime', k, k.sessionKey, true), { jobs: [{ id: 'j1', log: 'ab' }], servers: undefined }, { logOnly: true })
  assert.equal(cache.lastScanAt(k), scanAt)
  assert.equal(cache.readRuntime(k).servers[0].port, 3000)
  assert.equal(cache.readRuntime(k).jobs[0].log, 'ab')

  // terminalOnly never applies or returns data.
  const termTok = cache.begin('info', kt, kt.sessionKey, true)
  assert.equal(cache.finish(termTok, { cwd: '/p1', scripts: [] }).applied, false)
  assert.equal(cache.readInfo(kt), null)
  assert.equal(cache.needsShortcuts(kt), false)

  // clear() invalidates live tokens and keeps subscribers active.
  const orphan = cache.begin('info', k, k.sessionKey, true)
  cache.clear()
  assert.equal(cache.stats().live, 0)
  assert.equal(cache.finish(orphan, { cwd: '/p1', scripts: [] }).applied, false)
  cache.invalidateAction(k, 'git', false)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'invalidate')
})

// ---------------------------------------------------------------------------
// 4. Dialogs: Changes, Terminal, Commit, Script, DetailsDialog lifecycle props
// ---------------------------------------------------------------------------
test('dialogs.tsx: Changes patch/compare ordering, unmount safety, Terminal scroll-to-bottom, Commit stale suggest', async () => {
  const env = makeFakeEnv()
  const h = createReactHarness(env)
  const { DetailsDialog } = h.loadBundle('../dialogs.tsx')
  const makeGit = (compare, files) => ({
    repo: true, quick: 'commit', dirty: files.length, entries: files.map(f => ({ path: f.path, status: ' M' })),
    files, branch: 'main', version: `v-${compare}`, compare, refs: ['origin/main', 'empty'], count: files.length, added: 1, deleted: 0,
  })
  const f1 = { path: 'a.js', added: 1, deleted: 0 }
  const f2 = { path: 'b.js', added: 2, deleted: 0 }
  const f3 = { path: 'c.js', added: 3, deleted: 0 }
  const patchReqs = []
  const compareReqs = []
  const suggestReqs = []
  const makeReq = () => input => {
    const d = Promise.withResolvers()
    if (input.action === 'patch') patchReqs.push({ input, ...d })
    else if (input.action === 'info') compareReqs.push({ input, ...d })
    else if (input.action === 'suggestCommit') suggestReqs.push({ input, ...d })
    return d.promise
  }

  const root = h.createRoot()
  const makeProps = (modal, extra = {}) => ({
    modal, info: { cwd: '/repo', scripts: [] }, execute() {}, busy: false, dismiss() {}, error: '',
    runtime: { servers: [], jobs: [] }, request: makeReq(), ...extra,
  })

  // 4a. Changes mount loads patch for f1; unrelated parent rerender with fresh request fn does NOT refetch.
  const baseModal = { type: 'changes', git: makeGit('HEAD', [f1, f2]) }
  root.render(h.jsx(DetailsDialog, makeProps(baseModal)))
  assert.equal(patchReqs.length, 1)
  assert.equal(patchReqs[0].input.path, 'a.js')
  const patchNode = h.getRefNode((_, s) => s.node?.className === 'dt-patch')
  assert.ok(patchNode)
  assert.equal(patchNode.textContent, '正在读取…')
  root.render(h.jsx(DetailsDialog, makeProps(baseModal)))
  assert.equal(patchReqs.length, 1, 'unrelated rerender with new request fn must not refetch patch')

  // Clicking the same file skips duplicate fetch.
  const fileBtn = path => h.findAll(h.getTree(), n => n.type === 'button' && n.props.title === path)[0]
  fileBtn('a.js').props.onClick()
  assert.equal(patchReqs.length, 1)

  // Clicking f2 cancels f1; late resolve and late reject of f1 cannot overwrite f2.
  fileBtn('b.js').props.onClick()
  assert.equal(patchReqs.length, 2)
  assert.equal(patchReqs[1].input.path, 'b.js')
  patchReqs[1].resolve({ text: '+b-fresh', truncated: true })
  await flushMicrotasks()
  assert.match(patchNode.textContent, /\+b-fresh/)
  assert.match(patchNode.textContent, /仅显示部分改动/)
  patchReqs[0].resolve({ text: '+a-stale' })
  await flushMicrotasks()
  assert.match(patchNode.textContent, /\+b-fresh/)
  assert.doesNotMatch(patchNode.textContent, /a-stale/)

  // Out-of-order compare(ref): refA starts, refB starts, refB wins, refA late resolve/reject ignored.
  const dropdown = () => h.findAll(h.getTree(), n => n.props['aria-label'] === '对比基准')[0]
  dropdown().props.onChange({ target: { value: 'origin/main' } })
  dropdown().props.onChange({ target: { value: 'empty' } })
  assert.equal(compareReqs.length, 2)
  compareReqs[1].resolve({ git: makeGit('empty', []) })
  await flushMicrotasks()
  assert.equal(h.findAll(h.getTree(), n => n.type === 'p' && h.textOf(n) === '没有改动').length, 1)
  compareReqs[0].reject(new Error('stale compare failure'))
  await flushMicrotasks()
  assert.equal(h.findAll(h.getTree(), n => n.props.role === 'alert').length, 0)

  // Switching back from empty to non-empty remounts patch host and auto-loads new patch.
  dropdown().props.onChange({ target: { value: 'origin/main' } })
  compareReqs[2].resolve({ git: makeGit('origin/main', [f3]) })
  await flushMicrotasks()
  assert.equal(patchReqs.length, 3)
  assert.equal(patchReqs[2].input.path, 'c.js')

  // Unmount during pending compare & patch writes nothing to DOM or state.
  dropdown().props.onChange({ target: { value: 'HEAD' } })
  const pendingPatch = patchReqs[2]
  const pendingCompare = compareReqs[3]
  const dialogNode = h.getRefNode((_, s) => s.node?.tagName === 'DIALOG')
  root.render(null)
  assert.equal(dialogNode.open, false)
  pendingPatch.resolve({ text: '+after-unmount' })
  pendingCompare.resolve({ git: makeGit('HEAD', [f1]) })
  await flushMicrotasks()
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.doesNotMatch(patchNode.textContent, /after-unmount/)

  // 4b. Terminal scrolls to bottom on mount & log change, NOT on typing or busy toggle.
  const executed = []
  const termModal = { type: 'terminal', id: 'j1', name: 'dev' }
  const termProps = (job, busy = false) => makeProps(termModal, {
    runtime: { servers: [], jobs: job ? [job] : [] },
    busy,
    execute: (input, keep) => executed.push({ input, keep }),
  })
  root.render(h.jsx(DetailsDialog, termProps(undefined)))
  assert.equal(h.textOf(h.findAll(h.getTree(), n => n.type === 'p')[0]), '正在获取输出…')
  root.render(h.jsx(DetailsDialog, termProps({ id: 'j1', name: 'dev', log: 'line1\n', finished: false })))
  const pre = h.getRefNode((_, s) => s.node?.tagName === 'PRE')
  pre.scrollHeight = 500
  pre.scrollTop = 123
  // Typing in stdin must NOT reset scrollTop.
  const termInput = () => h.findAll(h.getTree(), n => n.type === 'input')[0]
  termInput().props.onChange({ target: { value: 'hi' } })
  assert.equal(pre.scrollTop, 123)
  // IME composing Enter does not send stdin.
  termInput().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } })
  assert.equal(executed.length, 0)
  // Non-composing Enter sends stdin with keep=true and clears input.
  termInput().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false } })
  assert.deepEqual(JSON.parse(JSON.stringify(executed)), [{ input: { action: 'stdin', id: 'j1', text: 'hi' }, keep: true }])
  assert.equal(termInput().props.value, '')
  // Updating log scrolls to bottom.
  root.render(h.jsx(DetailsDialog, termProps({ id: 'j1', name: 'dev', log: 'line1\nline2\n', finished: false })))
  assert.equal(pre.scrollTop, 500)
  root.render(null)

  // 4c. Commit stale suggestCommit ignored on edit & unmount.
  const commitModal = { type: 'git', op: 'commitPushPR', git: { ...makeGit('HEAD', [f1]), primary: true } }
  root.render(h.jsx(DetailsDialog, makeProps(commitModal)))
  const genBtn = () => h.findAll(h.getTree(), n => n.type === 'button' && h.textOf(n).includes('生成提交信息'))[0]
  const textarea = () => h.findAll(h.getTree(), n => n.type === 'textarea')[0]
  genBtn().props.onClick()
  textarea().props.onChange({ target: { value: 'manual' } })
  suggestReqs[0].resolve({ text: 'stale auto msg' })
  await flushMicrotasks()
  assert.equal(textarea().props.value, 'manual')
  genBtn().props.onClick()
  root.render(null)
  suggestReqs[1].reject(new Error('late suggest err'))
  await flushMicrotasks()
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.equal(h.metrics.useEffectCalls, 0)
})

test('dialogs.tsx: seeded generative property test over Changes select/compare/patch/unmount sequences', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rand = rng(seed)
    const env = makeFakeEnv()
    const h = createReactHarness(env)
    const { DetailsDialog } = h.loadBundle('../dialogs.tsx')
    const root = h.createRoot()
    const filesPool = [0, 1, 2].map(i => ({ path: `f${i}.js`, added: i + 1, deleted: i }))
    const makeGit = (compare, count) => ({
      repo: true, quick: 'commit', dirty: count, entries: filesPool.slice(0, count).map(f => ({ path: f.path, status: ' M' })),
      files: filesPool.slice(0, count), branch: 'main', version: `v-${compare}-${seed}`, compare, refs: ['origin/main', 'dev'], count, added: count, deleted: 0,
    })
    const pendingPatches = []
    const pendingCompares = []
    let mounted = true
    let committed = { compare: 'HEAD', path: 'f0.js' }
    let latestPatchId = 0
    const request = input => {
      const d = Promise.withResolvers()
      if (input.action === 'patch') {
        const pid = ++latestPatchId
        pendingPatches.push({ pid, input, ...d })
      } else if (input.action === 'info') {
        pendingCompares.push({ input, ...d })
      }
      return d.promise
    }
    const renderModal = () => root.render(h.jsx(DetailsDialog, {
      modal: { type: 'changes', git: makeGit('HEAD', 3) }, info: { cwd: '/repo', scripts: [] },
      execute() {}, busy: false, dismiss() {}, error: '', runtime: { servers: [], jobs: [] }, request: input => request(input),
    }))
    renderModal()
    let expectedPatchText = null
    let currentPatchNode = h.getRefNode((_, s) => s.node?.className === 'dt-patch')
    for (let step = 0; step < 50; step++) {
      const op = rand()
      if (op < 0.2 && mounted) {
        const btns = h.findAll(h.getTree(), n => n.type === 'button' && filesPool.some(f => f.path === n.props.title))
        if (btns.length) {
          const btn = btns[Math.floor(rand() * btns.length)]
          if (btn.props.title !== committed.path) {
            committed = { ...committed, path: btn.props.title }
            expectedPatchText = '正在读取…'
          }
          btn.props.onClick()
        }
      } else if (op < 0.35 && mounted) {
        const dd = h.findAll(h.getTree(), n => n.props['aria-label'] === '对比基准')[0]
        const nextRef = ['HEAD', 'origin/main', 'dev'][Math.floor(rand() * 3)]
        dd.props.onChange({ target: { value: nextRef } })
      } else if (op < 0.55 && pendingPatches.length) {
        const idx = Math.floor(rand() * pendingPatches.length)
        const req = pendingPatches.splice(idx, 1)[0]
        const text = `+patch-${req.pid}-${req.input.path}`
        const beforeText = currentPatchNode?.textContent
        const shouldApply = mounted && req.pid === latestPatchId && currentPatchNode && h.getRefNode((_, s) => s.node?.className === 'dt-patch') === currentPatchNode
        if (rand() < 0.2) req.reject(new Error(`err-${req.pid}`))
        else req.resolve({ text })
        await flushMicrotasks(2)
        if (!shouldApply && currentPatchNode) {
          assert.equal(currentPatchNode.textContent, beforeText, `seed=${seed} step=${step} stale patch overwrote DOM`)
        } else if (shouldApply) {
          expectedPatchText = currentPatchNode.textContent
        }
      } else if (op < 0.72 && pendingCompares.length) {
        const req = pendingCompares.splice(Math.floor(rand() * pendingCompares.length), 1)[0]
        if (rand() < 0.25) req.reject(new Error('cmp-err'))
        else {
          const count = Math.floor(rand() * 4)
          const nextGit = makeGit(req.input.ref, count)
          req.resolve({ git: nextGit })
          await flushMicrotasks(2)
          if (mounted) {
            committed = { compare: req.input.ref, path: nextGit.files[0]?.path ?? null }
            currentPatchNode = h.getRefNode((_, s) => s.node?.className === 'dt-patch')
            if (currentPatchNode) expectedPatchText = currentPatchNode.textContent
          }
        }
      } else if (op < 0.85 && mounted) {
        const countBefore = pendingPatches.length
        renderModal()
        assert.equal(pendingPatches.length, countBefore, `seed=${seed} step=${step} unrelated rerender refetched patch`)
      } else {
        mounted = !mounted
        if (mounted) {
          renderModal()
          currentPatchNode = h.getRefNode((_, s) => s.node?.className === 'dt-patch')
          committed = { compare: 'HEAD', path: 'f0.js' }
        } else {
          root.render(null)
          currentPatchNode = null
        }
      }
      assert.equal(h.metrics.writesAfterUnmount, 0, `seed=${seed} step=${step} wrote after unmount`)
      assert.equal(h.metrics.useEffectCalls, 0)
    }
    void expectedPatchText
  }
})

// ---------------------------------------------------------------------------
// 5. Panel & Controller: full createThreadDetails lifecycle, polling, caching,
//    Repositories, Menu, shortcuts, visibilitychange, execute, unmount cleanup
// ---------------------------------------------------------------------------
test('panel.tsx: createThreadDetails session switching, warm return, invalidation, Repositories, Menu, keyboard, visibility, cleanup', async () => {
  const env = makeFakeEnv()
  const h = createReactHarness(env)
  const makeDom = id => {
    const el = h.makeEl('div', id)
    env.doc.elements.set(id, el)
    return el
  }
  const conversation = makeDom('conversation')
  const toggleBtn = makeDom('toggleDetails')
  makeDom('threadDetails')
  const branchLabel = makeDom('branchLabel'); branchLabel.textContent = 'main'
  const branchToolbar = makeDom('branchToolbar'); branchToolbar.hidden = false
  const branchPicker = makeDom('branchPicker'); branchPicker.disabled = false
  const workspacePicker = makeDom('workspacePicker'); workspacePicker.disabled = false
  const branchMenu = makeDom('branchMenu'); branchMenu.hidden = true
  const workspaceMenu = makeDom('workspaceMenu'); workspaceMenu.hidden = true

  const nativeCalls = []
  const prefsResp = {
    settings: { hidden: ['usage'] },
    editors: [
      { id: 'com.todesktop.230313mzl4w4u92', label: 'Cursor', icon: 'data:image/png;base64,a' },
      { id: 'com.apple.Terminal', label: 'Terminal', icon: 'data:image/png;base64,b', terminal: true },
    ],
  }
  env.win.webkit.messageHandlers.workDetails = {
    postMessage: async body => {
      nativeCalls.push(body)
      if (body.action === 'settings') return prefsResp
      return {}
    },
  }
  env.win.webkit.messageHandlers.workBrowser = {}

  const rpcCalls = []
  const hold = []
  let deferThread = ''
  const projects = [
    { id: 'p1', name: 'One', path: '/repo1' },
    { id: 'p2', name: 'Two', path: '/repo2' },
  ]
  const threads = [
    { id: 'a', projectId: 'p1', workspaceId: '', title: 'A', status: 'idle', turnId: 'u1', contextUsage: { used: 8100, size: 10000 }, messages: [{ id: 'agA', role: 'agent', title: 'AgentA', status: 'running', provider: 'codex' }] },
    { id: 'b', projectId: 'p1', workspaceId: '', title: 'B', status: 'idle', turnId: 'u2', messages: [{ id: 'agB', role: 'agent', title: 'AgentB', status: 'running', provider: 'agy' }] },
    { id: 'c', projectId: 'p2', workspaceId: '', title: 'C', status: 'idle', turnId: 'u3', messages: [{ id: 'agC', role: 'agent', title: 'AgentC', status: 'completed', provider: 'dsh' }] },
  ]
  let activeThread = threads[0]
  let state = { details: true, panelRevision: 1, deviceName: 'Mac', projects, threads }
  const makeGit = branch => ({
    repo: true, quick: 'commitPush', dirty: 1, entries: [{ path: 'a.js', status: ' M' }],
    files: [{ path: 'a.js', added: 2, deleted: 1 }], branch, primary: true, remote: 'origin',
    version: 'v1', compare: 'origin/' + branch, refs: ['origin/' + branch], count: 1, added: 2, deleted: 1,
  })
  const respond = (threadId, projectId, input) => {
    const cwd = projectId === 'p2' ? '/repo2' : '/repo1'
    const branch = projectId === 'p2' ? 'dev' : 'main'
    if (input.action === 'shortcuts') return { scripts: [{ id: 's-' + projectId, name: 'Run-' + projectId, command: 'echo ok', icon: 'play', shortcut: 'cmd+r' }] }
    if (input.action === 'info') {
      if (input.repository) return { cwd: cwd + '/' + input.repository, git: makeGit('sub-' + input.repository), scripts: [] }
      return {
        cwd, git: makeGit(branch), scripts: [{ id: 's-' + projectId, name: 'Run-' + projectId, command: 'echo ok', icon: 'play', shortcut: 'cmd+r' }],
        repositories: [{ name: 'sub1', branch: 'main', dirty: 1, pinned: threadId === 'a' }, { name: 'sub2', branch: 'main', dirty: 1, pinned: false }],
      }
    }
    if (input.action === 'runtime') {
      return { jobs: [], servers: [{ pid: 99, port: threadId === 'a' ? 4101 : threadId === 'b' ? 4102 : 4103, host: 'localhost', name: 'srv-' + threadId, source: 'Agent', url: 'http://localhost:4101' }] }
    }
    if (input.action === 'imports') return { scripts: [{ name: 'Imp', command: 'echo imp', icon: 'play' }] }
    if (input.action === 'run') return { id: 'job-1' }
    return {}
  }

  let refReloads = 0
  const openedAgents = []
  const workspace = {
    view: () => ({
      ready: true, persisted: true, disconnected: false,
      project: projects.find(p => p.id === activeThread.projectId),
      thread: activeThread,
      state,
      git: { currentBranch: activeThread.projectId === 'p2' ? 'dev' : 'main' },
    }),
    details(input) {
      const rec = { threadId: activeThread.id, projectId: activeThread.projectId, input, ...Promise.withResolvers() }
      rpcCalls.push(rec)
      if (deferThread === activeThread.id) hold.push(rec)
      else rec.resolve(respond(rec.threadId, rec.projectId, input))
      return rec.promise
    },
    loadRefs() { refReloads++ },
  }
  const branches = { close() {}, openWorkspace() {}, openBranch() {} }
  const timeline = { openAgent(trigger, item) { openedAgents.push(item.id) } }

  const { createThreadDetails } = h.loadBundle('../panel.tsx')
  const details = createThreadDetails(workspace, branches, timeline)

  details.sync(workspace.view())
  await flushMicrotasks()
  assert.equal(toggleBtn.hidden, false)
  assert.equal(env.doc.listenerCount('visibilitychange'), 1)
  assert.equal(env.doc.listenerCount('pointerdown', true), 1)
  assert.equal(env.doc.listenerCount('keydown', true), 1)
  assert.equal(toggleBtn.listenerCount('click'), 1)
  assert.equal(toggleBtn.listenerCount('contextmenu'), 1)
  assert.equal(env.resizeObservers.length, 1)

  const cardText = () => h.textOf(h.findAll(h.getTree(), n => n.type === 'aside')[0])
  assert.match(cardText(), /81%/)
  assert.match(cardText(), /4101/)
  assert.match(cardText(), /AgentA/)
  assert.match(cardText(), /Run-p1/)

  // Custom menu stays open when toggling a checkbox item.
  toggleBtn.dispatchEvent({ type: 'contextmenu', clientX: 10, clientY: 10 })
  const menuEl = () => h.findAll(h.getTree(), n => n.props.role === 'menu')[0]
  assert.ok(menuEl())
  menuEl().props.onClick({ target: Object.assign(h.makeEl('button'), { _matches: sel => sel === 'button' }) })
  assert.ok(menuEl(), 'custom menu must not dismiss on button click')
  // Escape closes menu first and focuses anchor.
  env.doc.dispatchEvent({ type: 'keydown', key: 'Escape', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false })
  assert.equal(menuEl(), undefined)
  assert.equal(toggleBtn.focused, true)

  // Streaming update with identical scalarSig & messages ref skips re-render.
  const rendersBefore = h.metrics.renders
  details.sync(workspace.view())
  assert.equal(h.metrics.renders, rendersBefore)

  // Repositories: expand sub1, then switch to sub2 before sub1 resolves (late sub1 ignored).
  const repoBtn = name => h.findAll(h.getTree(), n => n.type === 'button' && h.textOf(n).startsWith(name))[0]
  deferThread = 'a'
  repoBtn('sub1').props.onClick()
  repoBtn('sub2').props.onClick()
  const subReqs = hold.splice(0).filter(r => r.input.repository)
  assert.equal(subReqs.length, 2)
  subReqs[1].resolve({ cwd: '/repo1/sub2', git: makeGit('sub2-branch'), scripts: [] })
  await flushMicrotasks()
  assert.match(cardText(), /sub2-branch/)
  subReqs[0].resolve({ cwd: '/repo1/sub1', git: makeGit('sub1-stale'), scripts: [] })
  await flushMicrotasks()
  assert.doesNotMatch(cardText(), /sub1-stale/)
  deferThread = ''

  // Switch A -> sibling B (deferred): modal resets, shared git/scripts immediate, A's 4101 isolated!
  const commitRow = h.findAll(h.getTree(), n => n.type === 'button' && h.textOf(n).includes('提交并推送'))[0]
  commitRow.props.onClick()
  assert.ok(h.findAll(h.getTree(), n => n.type === 'dialog').length === 1)
  activeThread = threads[1]
  deferThread = 'b'
  details.sync(workspace.view())
  assert.equal(h.findAll(h.getTree(), n => n.type === 'dialog').length, 0)
  assert.match(cardText(), /AgentB/)
  assert.doesNotMatch(cardText(), /AgentA/)
  assert.match(cardText(), /Run-p1/)
  assert.doesNotMatch(cardText(), /4101/)

  // Cross-project switch B -> C (deferred), then flush late B: must NOT overwrite C!
  activeThread = threads[2]
  deferThread = 'c'
  details.sync(workspace.view())
  assert.match(cardText(), /已结束/)
  assert.doesNotMatch(cardText(), /Run-p1/)
  assert.doesNotMatch(cardText(), /4101|4102/)
  const bReqs = hold.filter(r => r.threadId === 'b')
  for (const r of bReqs) r.resolve(respond('b', 'p1', r.input))
  await flushMicrotasks()
  assert.doesNotMatch(cardText(), /4102|AgentB/)

  // Warm return to A: restores A immediately with 0 extra info/runtime RPCs!
  hold.length = 0
  deferThread = ''
  const mark = rpcCalls.length
  activeThread = threads[0]
  details.sync(workspace.view())
  await flushMicrotasks()
  assert.equal(rpcCalls.slice(mark).filter(r => r.threadId === 'a').length, 0, 'warm return issued redundant RPCs')
  assert.match(cardText(), /4101/)
  assert.match(cardText(), /AgentA/)

  // panelRevision bump forces fresh info fetch.
  const revMark = rpcCalls.length
  state = { ...state, panelRevision: 2 }
  details.sync(workspace.view())
  await flushMicrotasks()
  assert.equal(rpcCalls.slice(revMark).some(r => r.input.action === 'info'), true)

  // visibilitychange triggers refresh when visible and active.
  const visMark = rpcCalls.length
  env.doc.hidden = false
  env.doc.dispatchEvent({ type: 'visibilitychange' })
  await flushMicrotasks()
  assert.equal(rpcCalls.slice(visMark).some(r => r.input.action === 'info'), true)

  // repoSeq refresh while a repository is expanded re-fetches info without collapsing/clearing current.
  repoBtn('sub1').props.onClick()
  await flushMicrotasks()
  assert.match(cardText(), /sub-sub1/)
  const repoRefreshMark = rpcCalls.length
  state = { ...state, panelRevision: 3 }
  details.sync(workspace.view())
  await flushMicrotasks()
  assert.equal(rpcCalls.slice(repoRefreshMark).some(r => r.input.action === 'info' && r.input.repository === 'sub1'), true)

  // onOutside avoids spurious renders when menu/popup are already closed.
  const rendersOutside = h.metrics.renders
  env.doc.dispatchEvent({ type: 'pointerdown', target: h.makeEl('div') })
  assert.equal(h.metrics.renders, rendersOutside)

  // onKey ignores composing, repeat, defaultPrevented, and open modal dialogs.
  const keyMark = rpcCalls.length
  for (const extra of [{ isComposing: true }, { repeat: true }, { defaultPrevented: true }]) {
    env.doc.dispatchEvent({ type: 'keydown', key: 'r', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, ...extra })
  }
  env.doc.setModalOpen(true)
  env.doc.dispatchEvent({ type: 'keydown', key: 'r', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false })
  env.doc.setModalOpen(false)
  assert.equal(rpcCalls.slice(keyMark).length, 0)

  // Custom script shortcut executes run and opens terminal modal; git execute calls loadRefs(true).
  env.doc.dispatchEvent({ type: 'keydown', key: 'r', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false })
  await flushMicrotasks()
  assert.equal(rpcCalls.slice(keyMark).some(r => r.input.action === 'run' && r.input.id === 's-p1'), true)
  assert.equal(h.findAll(h.getTree(), n => n.type === 'dialog').length, 1)
  // Close terminal modal and execute a git action -> loadRefs(true) invoked.
  h.findAll(h.getTree(), n => n.type === 'button' && n.props['aria-label'] === '关闭')[0].props.onClick()
  const refBefore = refReloads
  h.findAll(h.getTree(), n => n.type === 'button' && h.textOf(n).includes('提交并推送'))[0].props.onClick()
  h.findAll(h.getTree(), n => n.type === 'button' && n.props.className === 'dt-primary')[0].props.onClick()
  await flushMicrotasks()
  assert.equal(refReloads, refBefore + 1)

  // Concurrent execute on same session is locked while busy; unmount during execute leaves zero writesAfterUnmount.
  deferThread = 'a'
  const execMark = rpcCalls.length
  h.findAll(h.getTree(), n => n.type === 'button' && h.textOf(n).includes('提交并推送'))[0].props.onClick()
  const primaryBtn = () => h.findAll(h.getTree(), n => n.type === 'button' && n.props.className === 'dt-primary')[0]
  primaryBtn().props.onClick()
  primaryBtn().props.onClick()
  assert.equal(rpcCalls.slice(execMark).filter(r => r.input.action === 'git').length, 1)
  const pendingGit = hold.pop()
  details.sync({ ...workspace.view(), ready: false })
  pendingGit.resolve({})
  await flushMicrotasks()
  assert.equal(h.metrics.writesAfterUnmount, 0)
  deferThread = ''
  details.sync(workspace.view())
  await flushMicrotasks()

  // terminalOnly never calls info/runtime/shortcuts and blocks cmd+o.
  const openEditorBefore = nativeCalls.filter(c => c.action === 'openEditor').length
  const termMark = rpcCalls.length
  activeThread = { ...threads[0], id: 'term-t', worktreeCleaned: true }
  state = { ...state, threads: [...threads, activeThread] }
  details.sync(workspace.view())
  await flushMicrotasks()
  assert.equal(rpcCalls.slice(termMark).length, 0)
  env.doc.dispatchEvent({ type: 'keydown', key: 'o', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false })
  assert.equal(nativeCalls.filter(c => c.action === 'openEditor').length, openEditorBefore)

  // Verify pinned messageHandlers survives WebKit recreating an empty wrapper object.
  const pinEnv = makeFakeEnv()
  pinEnv.win.webkit = { messageHandlers: { workDetails: { postMessage: async () => ({ settings: {}, editors: [] }) } } }
  const pinDialogs = createReactHarness(pinEnv).loadBundle('../dialogs.tsx')
  // Simulate JSC collecting & replacing window.webkit.messageHandlers with an empty namespace.
  pinEnv.win.webkit = { messageHandlers: {} }
  assert.notEqual(pinDialogs.workDetailsPort(), null)
  assert.equal(pinDialogs.workMessageHandler('workFiles'), undefined)
  const lateEnv = makeFakeEnv()
  lateEnv.win.webkit = undefined
  const lateDialogs = createReactHarness(lateEnv).loadBundle('../dialogs.tsx')
  assert.equal(lateDialogs.workDetailsPort(), null)
  lateEnv.win.webkit = { messageHandlers: { workDetails: { postMessage: async () => ({ settings: {}, editors: [] }) } } }
  assert.notEqual(lateDialogs.workDetailsPort(), null)

  // Hide panel (e.g. entering Issues page) unmounts everything and removes all listeners/timers/CSS var.
  details.sync({ ...workspace.view(), ready: false })
  assert.equal(toggleBtn.hidden, true)
  assert.equal(env.doc.listenerCount('visibilitychange'), 0)
  assert.equal(env.doc.listenerCount('pointerdown', true), 0)
  assert.equal(env.doc.listenerCount('keydown', true), 0)
  assert.equal(toggleBtn.listenerCount('click'), 0)
  assert.equal(toggleBtn.listenerCount('contextmenu'), 0)
  assert.equal(env.resizeObservers[0].disconnected, true)
  assert.equal(env.timers.active.size, 0)
  assert.equal(conversation.style.getPropertyValue('--details-inset'), '')
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.equal(h.metrics.useEffectCalls, 0)
  void refReloads
  void openedAgents
})

