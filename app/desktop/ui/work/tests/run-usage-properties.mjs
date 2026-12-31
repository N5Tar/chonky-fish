import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import * as jsxRuntime from 'react/jsx-runtime'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { reportLint } from '../../../../../scripts/quality/lint.mjs'
import * as i18n from '../../i18n.ts'
import * as providerSettings from '../../../work/algorithms/provider-settings.ts'

const USAGE_PATH = fileURLToPath(new URL('../usage.tsx', import.meta.url))
const BASELINE_PATH = fileURLToPath(new URL('../../../../../scripts/quality/use-effect-baseline.json', import.meta.url))
const SEED = 0x20261230

function makeRng(seed) {
  let s = seed | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    const t = Math.imul(s ^ (s >>> 15), 1 | s)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0) / 4294967296
  }
}

const pick = (r, list) => list[Math.floor(r() * list.length)]
const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve))
}

function createFakeTimers() {
  let nextId = 1
  const intervals = new Map()
  return {
    get count() { return intervals.size },
    get list() { return [...intervals.values()] },
    setInterval(fn, ms) {
      const id = nextId++
      intervals.set(id, { id, fn, ms })
      return id
    },
    clearInterval(id) { intervals.delete(id) },
    tick(ms) {
      for (const entry of [...intervals.values()]) {
        if (ms === undefined || entry.ms === ms) entry.fn()
      }
    },
  }
}

class FakeNode {
  constructor(tag = 'DIV') {
    this.tagName = tag
    this.children = []
    this.parent = null
    this.listeners = new Map()
    this.open = false
    this.hidden = false
    this.isConnected = true
    this.focused = 0
    this.scrollTop = 100
    this.scrollCalls = []
  }
  contains(target) {
    if (target === this) return true
    for (const c of this.children) if (c instanceof FakeNode && c.contains(target)) return true
    return false
  }
  replaceChildren(...nodes) { this.children = nodes.filter(Boolean) }
  cloneNode() {
    const copy = new FakeNode(this.tagName)
    copy.children = this.children.map(c => c instanceof FakeNode ? c.cloneNode() : c)
    return copy
  }
  addEventListener(type, fn, capture = false) {
    const key = type + ':' + (capture ? '1' : '0')
    const set = this.listeners.get(key) ?? new Set()
    set.add(fn)
    this.listeners.set(key, set)
  }
  removeEventListener(type, fn, capture = false) {
    const key = type + ':' + (capture ? '1' : '0')
    this.listeners.get(key)?.delete(fn)
  }
  dispatch(type, event, capture = false) {
    const key = type + ':' + (capture ? '1' : '0')
    for (const fn of [...(this.listeners.get(key) ?? [])]) fn(event)
  }
  listenerCount(type, capture = false) {
    return this.listeners.get(type + ':' + (capture ? '1' : '0'))?.size ?? 0
  }
  focus() { this.focused++ }
  scrollTo(x, y) { this.scrollCalls.push([x, y]); this.scrollTop = y }
  closest() { return null }
  querySelector() { return null }
}

class FakeElement extends FakeNode {}

class FakeDialogElement extends FakeElement {
  constructor() {
    super('DIALOG')
    this.open = false
  }
  showModal() { this.open = true }
  close() {
    if (!this.open) return
    this.open = false
    this.dispatch('close', { type: 'close', target: this })
  }
}

class FakeKeyboardEvent {
  constructor(key, init = {}) {
    this.type = 'keydown'
    this.key = key
    this.code = init.code ?? ''
    this.ctrlKey = Boolean(init.ctrlKey)
    this.metaKey = Boolean(init.metaKey)
    this.shiftKey = Boolean(init.shiftKey)
    this.altKey = Boolean(init.altKey)
    this.isComposing = Boolean(init.isComposing)
    this.target = init.target ?? null
    this.prevented = false
    this.stopped = false
  }
  preventDefault() { this.prevented = true }
  stopImmediatePropagation() { this.stopped = true }
}

let cachedBundle = null
async function getBundle() {
  if (cachedBundle) return cachedBundle
  const out = await build({
    entryPoints: [USAGE_PATH],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    packages: 'external',
    define: {
      __USAGE_PERIODS__: JSON.stringify(DESKTOP.work.usage.periods),
      __USAGE_LIMITS_REFRESH_MS__: String(DESKTOP.work.usage.limitsRefreshMs),
    },
    plugins: [{
      name: 'stub-i18n',
      setup(b) {
        b.onResolve({ filter: /^\.\.\/i18n\.ts$/ }, () => ({ path: 'i18n', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = globalThis.__i18nStub', loader: 'js' }))
      },
    }],
  })
  return (cachedBundle = out.outputFiles[0].text)
}

function loadUsageHarness(bundleWithStubs) {

  const timers = createFakeTimers()
  const templates = new Map()
  const elements = new Map()
  const modalQuery = { active: null }
  const docTarget = new FakeNode('DOCUMENT')
  const winTarget = new FakeNode('WINDOW')
  const localeListeners = new Set()
  let activeLocale = 'zh-CN'

  const documentMock = {
    hidden: false,
    getElementById: id => elements.get(id) ?? templates.get(id) ?? null,
    querySelector: sel => sel === 'dialog:modal' ? modalQuery.active : null,
    addEventListener: (t, fn, cap) => docTarget.addEventListener(t, fn, cap),
    removeEventListener: (t, fn, cap) => docTarget.removeEventListener(t, fn, cap),
    dispatch: (t, e, cap) => docTarget.dispatch(t, e, cap),
    listenerCount: (t, cap) => docTarget.listenerCount(t, cap),
  }
  const windowMock = {
    addEventListener: (t, fn, cap) => winTarget.addEventListener(t, fn, cap),
    removeEventListener: (t, fn, cap) => winTarget.removeEventListener(t, fn, cap),
    dispatch: (t, e, cap) => winTarget.dispatch(t, e, cap),
    listenerCount: (t, cap) => winTarget.listenerCount(t, cap),
  }

  const metrics = {
    writesAfterUnmount: 0,
    refAttach: 0,
    refCleanup: 0,
    rootRenders: 0,
    barRenders: 0,
    dialogRenders: 0,
    localeSubs: 0,
    localeUnsubs: 0,
  }
  const roots = []
  let rendering = null
  let hookIdx = 0

  const isEl = n => n != null && typeof n === 'object' && 'props' in n && 'type' in n
  const kids = n => n?.props?.children == null ? [] : [n.props.children].flat(Infinity).filter(c => c != null && typeof c !== 'boolean')
  const depsChanged = (prev, next) =>
    !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]))

  const invokeRef = (ref, node) => {
    if (typeof ref === 'function') return ref(node)
    if (ref && typeof ref === 'object') ref.current = node
    return undefined
  }

  function renderNode(el, path, inst) {
    if (el == null || typeof el === 'boolean') return null
    if (typeof el === 'string' || typeof el === 'number') return String(el)
    if (Array.isArray(el)) return el.map((c, i) => renderNode(c, `${path}[${i}]`, inst))
    if (!isEl(el)) return el
    if (typeof el.type === 'function') {
      const key = `${path}:${el.type.name || 'anon'}:${el.key ?? ''}`
      let child = inst.children.get(key)
      if (!child || child.type !== el.type) {
        if (child) unmountInst(child)
        child = {
          type: el.type, props: el.props, hooks: [], children: new Map(), refs: new Map(),
          mounted: true, root: inst.root,
        }
        inst.children.set(key, child)
      } else {
        child.props = el.props
      }
      child.usedKeys = new Set()
      child.usedRefs = new Set()
      const prevRendering = rendering, prevIdx = hookIdx
      rendering = child
      hookIdx = 0
      const out = child.type(child.props)
      const rendered = renderNode(out, key, child)
      for (const [ck, cv] of [...child.children.entries()]) {
        if (!child.usedKeys.has(ck)) { unmountInst(cv); child.children.delete(ck) }
      }
      rendering = prevRendering
      hookIdx = prevIdx
      inst.usedKeys?.add(key)
      return { type: child.type, key, rendered }
    }
    const tag = String(el.type)
    const childOut = kids(el).map((c, i) => renderNode(c, `${path}/${tag}:${i}`, inst))
    if (el.props?.ref !== undefined) {
      const rkey = `${path}/${tag}:ref`
      const prevRef = inst.refs.get(rkey)
      if (!prevRef || prevRef.fn !== el.props.ref) {
        if (prevRef) {
          if (typeof prevRef.cleanup === 'function') { metrics.refCleanup++; prevRef.cleanup() }
          else invokeRef(prevRef.fn, null)
        }
        const domNode = new FakeElement(tag.toUpperCase())
        metrics.refAttach++
        const cleanup = invokeRef(el.props.ref, domNode)
        inst.refs.set(rkey, { fn: el.props.ref, cleanup, node: domNode })
      }
      inst.usedRefs?.add(rkey)
      return { type: el.type, props: el.props, children: childOut, domNode: inst.refs.get(rkey).node }
    }
    return { type: el.type, props: el.props, children: childOut }
  }

  function unmountInst(inst) {
    inst.mounted = false
    for (const child of inst.children.values()) unmountInst(child)
    inst.children.clear()
    for (const hook of inst.hooks) {
      if (hook.kind === 'store' && hook.unsub) { hook.unsub(); hook.unsub = null }
    }
    for (const ref of inst.refs.values()) {
      if (typeof ref.cleanup === 'function') { metrics.refCleanup++; ref.cleanup() }
      else invokeRef(ref.fn, null)
    }
    inst.refs.clear()
  }

  function sweepRefs(inst) {
    for (const [rk, rv] of [...inst.refs.entries()]) {
      if (!inst.usedRefs.has(rk)) {
        if (typeof rv.cleanup === 'function') { metrics.refCleanup++; rv.cleanup() }
        else invokeRef(rv.fn, null)
        inst.refs.delete(rk)
      }
    }
    for (const child of inst.children.values()) sweepRefs(child)
  }

  function rerenderRoot(r) {
    if (!r.element) return (r.tree = null)
    const rootInst = r.inst
    rootInst.usedKeys = new Set()
    rootInst.usedRefs = new Set()
    const prevRendering = rendering, prevIdx = hookIdx
    rendering = rootInst
    hookIdx = 0
    r.tree = renderNode(r.element, 'root', rootInst)
    for (const [ck, cv] of [...rootInst.children.entries()]) {
      if (!rootInst.usedKeys.has(ck)) { unmountInst(cv); rootInst.children.delete(ck) }
    }
    sweepRefs(rootInst)
    rendering = prevRendering
    hookIdx = prevIdx
    metrics.rootRenders++
    if (r.kind === 'bar') metrics.barRenders++
    if (r.kind === 'dialog') metrics.dialogRenders++
    // Mirror React useSyncExternalStore subscribe + checkIfSnapshotChanged after commit.
    for (const inst of collectInsts(rootInst)) {
      for (const hook of inst.hooks) {
        if (hook.kind === 'store' && (!hook.subscribed || hook.subscribeFn !== hook.lastSubscribeFn)) {
          if (hook.unsub) { hook.unsub(); hook.unsub = null }
          hook.lastSubscribeFn = hook.subscribeFn
          hook.subscribed = true
          hook.unsub = hook.subscribeFn(() => {
            if (!inst.mounted) { metrics.writesAfterUnmount++; return }
            rerenderRoot(r)
          })
          const latest = hook.getSnapshot()
          if (!Object.is(latest, hook.value)) {
            hook.value = latest
            rerenderRoot(r)
            return
          }
        }
      }
    }
  }

  function collectInsts(inst, out = []) {
    out.push(inst)
    for (const c of inst.children.values()) collectInsts(c, out)
    return out
  }

  const react = {
    Fragment: jsxRuntime.Fragment,
    useState(init) {
      const target = rendering
      const slot = target.hooks[hookIdx++] ??= { kind: 'state', value: typeof init === 'function' ? init() : init }
      return [slot.value, next => {
        if (!target.mounted) { metrics.writesAfterUnmount++; return }
        slot.value = typeof next === 'function' ? next(slot.value) : next
        rerenderRoot(target.root)
      }]
    },
    useMemo(factory, deps) {
      const target = rendering
      const idx = hookIdx++
      const prev = target.hooks[idx]
      if (prev && !depsChanged(prev.deps, deps)) return prev.value
      const value = factory()
      target.hooks[idx] = { kind: 'memo', deps, value }
      return value
    },
    useCallback(fn, deps) {
      const target = rendering
      const idx = hookIdx++
      const prev = target.hooks[idx]
      if (prev && !depsChanged(prev.deps, deps)) return prev.value
      target.hooks[idx] = { kind: 'callback', deps, value: fn }
      return fn
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const target = rendering
      const idx = hookIdx++
      const value = getSnapshot()
      const slot = target.hooks[idx] ??= { kind: 'store', subscribed: false, unsub: null }
      slot.subscribeFn = subscribe
      slot.getSnapshot = getSnapshot
      slot.value = value
      return value
    },
    useEffect() { throw new Error('useEffect is forbidden in usage.tsx') },
    useLayoutEffect() { throw new Error('useLayoutEffect is forbidden in usage.tsx') },
  }

  const reactDomClient = {
    createRoot(container) {
      const kind = container?.tagName === 'DIALOG' ? 'dialog' : 'bar'
      const rootObj = {
        container, kind, element: null, tree: null,
        inst: { type: 'ROOT', children: new Map(), hooks: [], refs: new Map(), mounted: true },
      }
      rootObj.inst.root = rootObj
      roots.push(rootObj)
      return {
        render(el) {
          if (el == null) {
            rootObj.element = null
            unmountInst(rootObj.inst)
            rootObj.inst.mounted = true
            rootObj.tree = null
            return
          }
          rootObj.element = el
          rerenderRoot(rootObj)
        },
      }
    },
  }

  const i18nStub = {
    ...i18n,
    currentLocale: () => activeLocale,
    onLocaleChange(fn) {
      metrics.localeSubs++
      localeListeners.add(fn)
      return () => {
        if (localeListeners.delete(fn)) metrics.localeUnsubs++
      }
    },
    t: (key, params) => `[${activeLocale}] ${i18n.t(key, params)}`,
  }

  const lucideStub = new Proxy({}, { get: (_, name) => props => ({ type: 'svg', props: { ...props, 'data-icon': String(name) }, children: [] }) })
  const req = id => ({
    react,
    'react/jsx-runtime': jsxRuntime,
    'react-dom/client': reactDomClient,
    'lucide-react': lucideStub,
  })[id]

  // Note: relative imports inside usage.tsx are bundled by esbuild; only react/lucide remain external.
  const mod = { exports: {} }
  const context = {
    module: mod,
    exports: mod.exports,
    require: id => {
      const hit = req(id)
      if (!hit) throw new Error('Unexpected require: ' + id)
      return hit
    },
    document: documentMock,
    window: windowMock,
    Node: FakeNode,
    Element: FakeElement,
    HTMLDialogElement: FakeDialogElement,
    KeyboardEvent: FakeKeyboardEvent,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Date, Math, Intl, Map, Set, Object, Array, JSON, Number, String, Boolean, Error, Promise, RegExp, FormData: globalThis.FormData,
  }
  context.__i18nStub = i18nStub
  context.globalThis = context
  vm.runInNewContext(bundleWithStubs, context)

  const mountComponent = (Component, props, kind = 'bar') => {
    const root = reactDomClient.createRoot(kind === 'dialog' ? new FakeDialogElement() : new FakeElement())
    const entry = roots.at(-1)
    return {
      render: nextProps => root.render(jsxRuntime.jsx(Component, nextProps ?? props)),
      unmount: () => root.render(null),
      get tree() { return entry.tree },
    }
  }

  const findAll = (n, pred, out = []) => {
    if (!n || typeof n !== 'object') return out
    if (Array.isArray(n)) { for (const c of n) findAll(c, pred, out); return out }
    if (pred(n)) out.push(n)
    if (n.rendered) findAll(n.rendered, pred, out)
    if (n.children) findAll(n.children, pred, out)
    return out
  }

  return {
    mod: mod.exports,
    timers,
    templates,
    elements,
    modalQuery,
    documentMock,
    windowMock,
    metrics,
    roots,
    mountComponent,
    findAll,
    setLocale(next) {
      activeLocale = next
      for (const fn of [...localeListeners]) fn(next)
    },
    localeListenerCount: () => localeListeners.size,
  }
}

function makeWorkspace(handler) {
  let state = { deviceName: 'Test Mac', usage: true, providers: {} }
  const calls = []
  return {
    calls,
    setState(next) { state = next },
    view: () => ({ state }),
    providers(input) {
      calls.push(input)
      return handler(input)
    },
  }
}

test('静态约束：usage.tsx 零 useEffect / 零 useLayoutEffect，基线已清理且架构/lint 零错误', () => {
  const src = readFileSync(USAGE_PATH, 'utf8')
  const stripped = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  assert.equal(/\buseEffect\b/.test(stripped), false)
  assert.equal(/\buseLayoutEffect\b/.test(stripped), false)
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  assert.equal(Object.hasOwn(baseline, 'app/desktop/ui/work/usage.jsx'), false)
  assert.equal(Object.hasOwn(baseline, 'app/desktop/ui/work/usage.tsx'), false)
  const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
  const files = ['app/desktop/ui/work/usage.tsx', 'app/desktop/ui/work/client.ts']
  assert.deepEqual(reportLint(files, { arch: true, cwd: repoRoot }), [])
  assert.deepEqual(reportLint(files, { cwd: repoRoot }), [])
})

test('运行时校验与 providerSignature 属性（固定种子）', async () => {
  const h = loadUsageHarness(await getBundle())
  const { parsePreferences, parseProvidersResponse, parseHistoryResponse, providerSignature } = h.mod
  const r = makeRng(SEED)

  const plain = v => JSON.parse(JSON.stringify(v))
  assert.deepEqual(plain(parsePreferences(null)), { metric: 'limits', days: 30, hidden: [], prices: {} })
  assert.deepEqual(plain(parsePreferences({ metric: 'bad', days: NaN, hidden: ['a', 1, null], prices: { m: { inputCostPerMillionTokens: -1 } } })), {
    metric: 'limits', days: 30, hidden: ['a'], prices: {},
  })
  assert.throws(() => parseProvidersResponse(null))
  assert.deepEqual(plain(parseProvidersResponse(null, true)), [])
  assert.throws(() => parseHistoryResponse('bad', 7))

  const history = parseHistoryResponse({
    providers: [{ id: 'codex', driver: 'codex', access: true, plugin: true }, { id: 123 }],
    rows: [
      { id: 'codex', model: 'm1', time: 100, sessions: ['s1', null, 2], requests: 1 },
      { id: 'codex', model: 99, time: 100, sessions: [] },
    ],
    prices: { m1: [1, null, 2, 3], bad: 'x' },
    warnings: ['codex', 42],
    now: 500,
    since: 100,
    refreshing: true,
  }, 7)
  assert.equal(history.providers.length, 1)
  assert.equal(history.rows.length, 1)
  assert.equal(history.rows[0].cost, 0)
  assert.equal(history.rows[0].total, 0)
  assert.deepEqual(plain(history.rows[0].sessions), ['s1', 2])
  assert.deepEqual(plain(history.warnings), ['codex'])
  assert.equal(history.refreshing, true)

  for (let i = 0; i < 60; i++) {
    const ids = ['codex', 'agy', 'dsh', 'cursor'].filter(() => r() < 0.75)
    const entries = ids.map(id => [id, {
      enabled: r() < 0.5, available: r() < 0.5, checking: r() < 0.5,
      name: r() < 0.5 ? 'P-' + id : '', usageEnabled: r() < 0.5, extra: Math.random(),
    }])
    const a = Object.fromEntries(entries)
    const b = Object.fromEntries([...entries].reverse().map(([id, v]) => [id, { ...v, extra: 'ignored' }]))
    assert.equal(providerSignature(a), providerSignature(b), `seed=${SEED} trial=${i}`)
    if (entries.length) {
      const [firstId, firstVal] = entries[0]
      const c = { ...a, [firstId]: { ...firstVal, enabled: !firstVal.enabled } }
      assert.notEqual(providerSignature(a), providerSignature(c), `seed=${SEED} trial=${i}`)
    }
  }
  assert.notEqual(
    providerSignature({ 'a:1': { name: 'x\x1fy' } }),
    providerSignature({ a: { name: '1:x\x1fy' } }),
  )
  assert.notEqual(
    providerSignature({ 'a"b': { name: 'c' } }),
    providerSignature({ a: { name: 'b"c' } }),
  )
})

test('Filter 稳定回调 ref 仅绑定一次且卸载清理；Logo 切换驱动和卸载时清理旧节点', async () => {
  const h = loadUsageHarness(await getBundle())
  const { Filter, Logo } = h.mod

  const filter = h.mountComponent(Filter, { title: '筛选', children: null })
  filter.render({ title: '筛选 1', children: null })
  assert.equal(h.documentMock.listenerCount('pointerdown'), 1)
  assert.equal(h.metrics.refAttach, 1)
  assert.equal(h.metrics.refCleanup, 0)
  filter.render({ title: '筛选 2', children: null })
  assert.equal(h.documentMock.listenerCount('pointerdown'), 1)
  assert.equal(h.metrics.refAttach, 1)
  assert.equal(h.metrics.refCleanup, 0)

  const detailsNode = h.findAll(filter.tree, n => n.type === 'details')[0].domNode
  detailsNode.open = true
  h.documentMock.dispatch('pointerdown', { target: detailsNode })
  assert.equal(detailsNode.open, true)
  h.documentMock.dispatch('pointerdown', { target: new FakeElement('DIV') })
  assert.equal(detailsNode.open, false)

  filter.unmount()
  assert.equal(h.documentMock.listenerCount('pointerdown'), 0)
  assert.equal(h.metrics.refCleanup, 1)

  const codexIcon = new FakeElement('IMG')
  const agyIcon = new FakeElement('IMG')
  const makeTpl = img => { const frag = new FakeNode('FRAG'); frag.replaceChildren(img); return { content: frag } }
  h.templates.set('sidebar-codex', makeTpl(codexIcon))
  h.templates.set('sidebar-agy', makeTpl(agyIcon))

  const logo = h.mountComponent(Logo, { p: { driver: 'codex' } })
  logo.render({ p: { driver: 'codex' } })
  const span = h.findAll(logo.tree, n => n.type === 'span')[0].domNode
  assert.equal(span.children.length, 1)
  logo.render({ p: { driver: 'unknown' } })
  const span2 = h.findAll(logo.tree, n => n.type === 'span')[0].domNode
  assert.equal(span2.children.length, 0)
  logo.render({ p: { driver: 'agy' } })
  const span3 = h.findAll(logo.tree, n => n.type === 'span')[0].domNode
  assert.equal(span3.children.length, 1)
  logo.unmount()
  assert.equal(h.timers.count, 0)
})

test('Limits 30s 时钟订阅仅在挂载时存在，切换/卸载立即清理', async () => {
  const h = loadUsageHarness(await getBundle())
  const { Limits, createClockStore } = h.mod
  let now = 1_000_000
  const clock = createClockStore(30_000, () => now)
  const providers = [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true, windows: [{ label: '5h', remaining: 50, resetsAt: now + 3_600_000, minutes: 300 }] }]

  assert.equal(h.timers.count, 0)
  const limits = h.mountComponent(Limits, { providers, clock })
  limits.render({ providers, clock })
  assert.equal(h.timers.count, 1)
  now += 60_000
  h.timers.tick(30_000)
  assert.equal(clock.getSnapshot(), 1_060_000)

  limits.unmount()
  assert.equal(h.timers.count, 0)
  now += 30_000
  limits.render({ providers, clock })
  assert.equal(h.timers.count, 1)
  assert.equal(clock.getSnapshot(), 1_090_000)
  clock.dispose()
  assert.equal(h.timers.count, 0)
})

test('Page 生命周期：不重发请求、initialMetric 覆盖、two-phase history、force 标志与键盘优先级', async () => {
  const h = loadUsageHarness(await getBundle())
  const { createPageController, Page } = h.mod
  const queue = []
  const updated = []
  const ws = makeWorkspace(input => {
    const d = Promise.withResolvers()
    queue.push({ input, ...d })
    return d.promise
  })
  const dialog = new FakeDialogElement()
  dialog.open = true
  const filterEl = { open: true }
  dialog.querySelector = sel => sel === 'details[open]' ? (filterEl.open ? filterEl : null) : null
  const ctrl = createPageController({ workspace: ws, dialog, initialMetric: 'limits', onUpdated: () => updated.push(ctrl.getSnapshot().prefs?.metric ?? 'limits') })
  const page = h.mountComponent(Page, { controller: ctrl, dialog }, 'dialog')
  page.render({ controller: ctrl, dialog })
  const scrollEl = h.findAll(page.tree, n => n.type === 'div' && n.props?.className === 'u-scroll')[0].domNode
  assert.equal(h.windowMock.listenerCount('keydown', true), 0)
  ctrl.start()
  assert.equal(h.windowMock.listenerCount('keydown', true), 1)
  assert.equal(ws.calls.length, 1)
  assert.equal(ws.calls[0].mode, 'preferences')

  // Initial prefs say cost, but initialMetric='limits' overrides it.
  queue.shift().resolve({ metric: 'cost', days: 30, hidden: [], prices: {} })
  await flush()
  assert.equal(ws.calls.length, 2)
  assert.equal(ws.calls[1].mode, 'index')
  queue.shift().resolve({
    providers: [
      { id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true },
      { id: 'cursor', driver: 'cursor', name: 'Cursor', access: true, plugin: true, pending: false, windows: [{ label: '', remaining: 90 }] },
    ],
  })
  await flush()
  // Only pending codex should be queried; cached cursor is reused!
  assert.equal(ws.calls.length, 3)
  assert.deepEqual([ws.calls[2].mode, ws.calls[2].instance, ws.calls[2].refresh], ['limits', 'codex', false])
  queue.shift().resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true, windows: [{ label: '5h', remaining: 70 }] }] })
  await flush()
  assert.equal(updated.length, 1)
  assert.equal(h.windowMock.listenerCount('keydown', true), 1)

  // Keydown blocked inside input / IME; Cmd+Shift+2 ignored while in limits mode.
  const inputTarget = { closest: sel => sel.includes('input') ? {} : null }
  const blockedInput = new FakeKeyboardEvent('c', { target: inputTarget })
  h.windowMock.dispatch('keydown', blockedInput, true)
  assert.equal(blockedInput.prevented, false)
  const blockedIme = new FakeKeyboardEvent('c', { isComposing: true })
  h.windowMock.dispatch('keydown', blockedIme, true)
  assert.equal(blockedIme.prevented, false)
  const blockedDays = new FakeKeyboardEvent('2', { metaKey: true, shiftKey: true, code: 'Digit2' })
  h.windowMock.dispatch('keydown', blockedDays, true)
  assert.equal(blockedDays.prevented, false)
  const nonElementKey = new FakeKeyboardEvent('x', { target: {} })
  h.windowMock.dispatch('keydown', nonElementKey, true)
  assert.equal(nonElementKey.prevented, false)

  // Switching metric to 'cost' clears viewMetric and triggers provisional history (refreshing: true).
  const keyC = new FakeKeyboardEvent('c')
  h.windowMock.dispatch('keydown', keyC, true)
  assert.equal(keyC.prevented, true)
  const historyReq = queue.find(q => q.input.mode === 'history')
  const prefSave = queue.find(q => q.input.mode === 'preferences')
  assert.equal(historyReq.input.provisional, true)
  assert.equal(historyReq.input.refresh, false)
  historyReq.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true }], rows: [], prices: {}, since: 0, now: 10, refreshing: true })
  prefSave.resolve(null)
  await flush()
  const followUp = queue.filter(q => q.input.mode === 'history').at(-1)
  assert.equal(followUp.input.provisional, undefined)
  followUp.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true }], rows: [], prices: {}, since: 0, now: 20, refreshing: false })
  await flush()

  // Switching cost -> tokens or toggling hidden must NOT reload history!
  const beforeSwitch = ws.calls.filter(c => c.mode === 'history').length
  ctrl.change({ metric: 'tokens' })
  ctrl.change({ hidden: ['codex'] })
  ctrl.setDevice(true)
  await flush()
  assert.equal(ws.calls.filter(c => c.mode === 'history').length, beforeSwitch)

  // Escape order: close details[open] -> clear detail -> close dialog.
  ctrl.select({ key: 'k', id: 'codex', model: 'm' })
  const esc1 = new FakeKeyboardEvent('Escape')
  h.windowMock.dispatch('keydown', esc1, true)
  assert.equal(filterEl.open, false)
  assert.ok(ctrl.getSnapshot().detail !== null)
  const esc2 = new FakeKeyboardEvent('Escape')
  h.windowMock.dispatch('keydown', esc2, true)
  assert.equal(ctrl.getSnapshot().detail, null)
  assert.ok(scrollEl.scrollCalls.length >= 2)
  const esc3 = new FakeKeyboardEvent('Escape')
  h.windowMock.dispatch('keydown', esc3, true)
  assert.equal(dialog.open, false)

  // Cleanup: keydown listener removed and late save responses ignored.
  ctrl.dispose()
  page.unmount()
  assert.equal(h.windowMock.listenerCount('keydown', true), 0)
  assert.equal(h.timers.count, 0)
  const updatedBeforeLate = updated.length
  for (const pending of queue) pending.resolve({ ok: true })
  await flush()
  assert.equal(updated.length, updatedBeforeLate)
  assert.equal(h.metrics.writesAfterUnmount, 0)
})

test('Page 并发/乱序/卸载属性测试（固定种子 60 条随机操作序列）', async () => {
  const bundle = await getBundle()
  const r = makeRng(SEED)
  for (let trial = 0; trial < 60; trial++) {
    const h = loadUsageHarness(bundle)
    const { createPageController, Page } = h.mod
    const pending = []
    let disposed = false
    let updatesAfterDispose = 0
    let writesAfterDispose = 0
    let expectedLatestTag = 0
    const seqLog = []
    const ws = makeWorkspace(input => {
      const d = Promise.withResolvers()
      const tag = input.mode === 'history' || input.mode === 'index' ? ++expectedLatestTag : null
      pending.push({ input, tag, settled: false, resolve: d.resolve, reject: d.reject })
      return d.promise
    })
    const dialog = new FakeDialogElement()
    dialog.open = true
    const ctrl = createPageController({
      workspace: ws,
      dialog,
      initialMetric: pick(r, [null, 'limits', 'cost', 'tokens']),
      onUpdated() {
        if (disposed) updatesAfterDispose++
      },
    })
    const page = h.mountComponent(Page, { controller: ctrl, dialog }, 'dialog')
    page.render({ controller: ctrl, dialog })
    ctrl.start()
    ctrl.subscribe(() => { if (disposed) writesAfterDispose++ })

    const steps = 14 + Math.floor(r() * 14)
    for (let s = 0; s < steps; s++) {
      const action = pick(r, ['resolve', 'reject', 'metric', 'days', 'hidden', 'prices', 'refresh', 'enable', 'dispose'])
      const callsBefore = ws.calls.length
      seqLog.push(action)
      if (action === 'dispose' && !disposed) {
        disposed = true
        ctrl.dispose()
        page.unmount()
      } else if (action === 'resolve' || action === 'reject') {
        const livePending = pending.filter(p => !p.settled)
        if (!livePending.length) continue
        const chosen = pick(r, livePending)
        chosen.settled = true
        if (action === 'reject') {
          chosen.reject(new Error('err-' + chosen.tag))
        } else if (chosen.input.mode === 'preferences') {
          chosen.resolve(chosen.input.value ?? { metric: pick(r, ['cost', 'tokens', 'limits']), days: pick(r, [1, 7, 30, 90]), hidden: [], prices: {} })
        } else if (chosen.input.mode === 'index') {
          chosen.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true }] })
        } else if (chosen.input.mode === 'limits') {
          chosen.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true, windows: [{ label: '5h', remaining: Math.floor(r() * 100) }] }] })
        } else if (chosen.input.mode === 'history') {
          chosen.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true }], rows: [], prices: {}, since: 0, now: chosen.tag || 1, refreshing: false })
        } else if (chosen.input.action === 'read') {
          chosen.resolve([{ ...providerSettings.defaults('codex'), id: 'codex', usageAccess: false }])
        } else {
          chosen.resolve({})
        }
        await flush(2)
        if (!disposed && chosen.tag !== null && chosen.tag < expectedLatestTag && action === 'resolve') {
          const snap = ctrl.getSnapshot()
          if (snap.data && !snap.data.limits) {
            assert.notEqual(snap.data.now, chosen.tag, `stale overwrite seed=${SEED} trial=${trial} seq=${seqLog.join(',')}`)
          }
        }
      } else if (!disposed) {
        if (action === 'metric') ctrl.change({ metric: pick(r, ['cost', 'tokens', 'limits']) })
        else if (action === 'days') ctrl.change({ days: pick(r, [1, 7, 30, 90]) })
        else if (action === 'hidden') ctrl.change({ hidden: r() < 0.5 ? [] : ['codex'] })
        else if (action === 'prices') ctrl.change({ prices: { m: { inputCostPerMillionTokens: 1, cacheReadCostPerMillionTokens: 1, cacheWriteCostPerMillionTokens: 1, outputCostPerMillionTokens: 1 } } })
        else if (action === 'refresh') ctrl.requestRefresh()
        else if (action === 'enable') void ctrl.enable('codex')
      }
      // Verify force flag invariant: only manual refresh or enable completion sends refresh: true.
      if (action !== 'refresh' && action !== 'enable' && action !== 'resolve' && !disposed) {
        for (const call of ws.calls.slice(callsBefore)) {
          if (call.mode === 'history' || call.mode === 'limits') {
            assert.equal(Boolean(call.refresh), false, `unexpected force seed=${SEED} trial=${trial} seq=${seqLog.join(',')}`)
          }
        }
      }
    }

    if (!disposed) {
      disposed = true
      ctrl.dispose()
      page.unmount()
    }
    for (const p of pending.filter(x => !x.settled)) {
      p.settled = true
      if (r() < 0.5) p.resolve({ providers: [] })
      else p.reject(new Error('late'))
    }
    await flush(3)
    const ctx = `seed=${SEED} trial=${trial} seq=${seqLog.join(',')}`
    assert.equal(updatesAfterDispose, 0, ctx)
    assert.equal(writesAfterDispose, 0, ctx)
    assert.equal(h.metrics.writesAfterUnmount, 0, ctx)
    assert.equal(h.windowMock.listenerCount('keydown', true), 0, ctx)
    assert.equal(h.documentMock.listenerCount('pointerdown'), 0, ctx)
    assert.equal(h.timers.count, 0, ctx)
  }
})

test('QuotaBar 生命周期与乱序/隐藏/语言切换/定时刷新属性测试（固定种子 60 条序列）', async () => {
  const bundle = await getBundle()
  const h0 = loadUsageHarness(bundle)
  const { createQuotaBarController, QuotaBar } = h0.mod
  const bar0 = { hidden: true }
  const ws0 = makeWorkspace(() => Promise.resolve({ providers: [] }))
  const ctrl0 = createQuotaBarController({ workspace: ws0, bar: bar0, refreshIntervalMs: 300_000, defaultDays: 1 })
  const view0 = h0.mountComponent(QuotaBar, { controller: ctrl0, openLimits() {} }, 'bar')
  view0.render({ controller: ctrl0, openLimits() {} })
  // Disabled -> zero requests, zero timers, bar stays hidden.
  assert.equal(ws0.calls.length, 0)
  assert.equal(h0.timers.count, 0)
  assert.equal(bar0.hidden, true)
  assert.equal(h0.localeListenerCount(), 1)
  // Locale switch triggers zero workspace requests.
  h0.setLocale('en')
  await flush()
  assert.equal(ws0.calls.length, 0)
  // Enable -> starts timer & loads visible pending providers only.
  const queue0 = []
  ws0.providers = input => {
    ws0.calls.push(input)
    const d = Promise.withResolvers()
    queue0.push({ input, ...d })
    return d.promise
  }
  ctrl0.updateSignal({ enabled: true, ready: true, version: 1, providerSig: 'a' })
  assert.equal(h0.timers.count, 1)
  queue0.shift().resolve({ hidden: ['hiddenP'] })
  queue0.shift().resolve({
    providers: [
      { id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true },
      { id: 'hiddenP', driver: 'grok', name: 'Grok', access: true, plugin: true },
      { id: 'agy', driver: 'agy', name: 'AGY', access: true, plugin: true, notice: '上次结果' },
      { id: 'off', driver: 'dsh', name: 'DSH', access: false, plugin: true },
    ],
  })
  await flush()
  const queriedIds = ws0.calls.filter(c => c.mode === 'limits').map(c => c.instance).sort()
  assert.deepEqual(queriedIds, ['agy', 'codex'])
  assert.equal(bar0.hidden, false)
  // agy rejects -> keeps existing notice; codex rejects -> falls back to usage.bar.warning.
  for (const q of queue0.splice(0)) q.reject(new Error('boom'))
  await flush()
  const snap0 = ctrl0.getSnapshot()
  assert.equal(snap0.providers.find(p => p.id === 'agy').notice, '上次结果')
  assert.equal(snap0.providers.find(p => p.id === 'codex').notice, '[en] ' + i18n.t('usage.bar.warning'))
  // Hidden document skips periodic tick; visible document triggers non-forced refresh.
  const countBeforeHidden = ws0.calls.length
  h0.documentMock.hidden = true
  h0.timers.tick(300_000)
  await flush()
  assert.equal(ws0.calls.length, countBeforeHidden)
  h0.documentMock.hidden = false
  h0.timers.tick(300_000)
  await flush(1)
  assert.equal(ws0.calls.length, countBeforeHidden + 2)
  // Unmount cleans timer and locale listener.
  view0.unmount()
  assert.equal(h0.timers.count, 0)
  assert.equal(h0.localeListenerCount(), 0)
  ctrl0.dispose()

  // Seeded random interleavings on QuotaBar.
  const r = makeRng(SEED ^ 0x55aa)
  for (let trial = 0; trial < 60; trial++) {
    const h = loadUsageHarness(bundle)
    const pending = []
    let latestSeq = 0
    const bar = { hidden: true }
    const seqLog = []
    const ws = makeWorkspace(input => {
      const d = Promise.withResolvers()
      const gen = input.mode === 'index' ? ++latestSeq : latestSeq
      pending.push({ input, gen, settled: false, resolve: d.resolve, reject: d.reject })
      return d.promise
    })
    const ctrl = h.mod.createQuotaBarController({ workspace: ws, bar, refreshIntervalMs: 300_000, defaultDays: 1 })
    const view = h.mountComponent(h.mod.QuotaBar, { controller: ctrl, openLimits() {} }, 'bar')
    view.render({ controller: ctrl, openLimits() {} })
    let version = 0
    let enabled = false
    let ready = false

    for (let s = 0; s < 16; s++) {
      const act = pick(r, ['toggle', 'bump', 'refresh', 'tick', 'locale', 'resolve', 'reject', 'hidden'])
      seqLog.push(act)
      if (act === 'toggle') {
        enabled = r() < 0.7; ready = r() < 0.8
        ctrl.updateSignal({ enabled, ready, version: ++version, providerSig: 's' + version })
      } else if (act === 'bump') {
        ctrl.updateSignal({ enabled, ready, version: ++version, providerSig: 's' + version })
      } else if (act === 'refresh') {
        ctrl.refresh()
      } else if (act === 'tick') {
        h.timers.tick(300_000)
      } else if (act === 'locale') {
        h.setLocale(pick(r, ['zh-CN', 'en']))
      } else if (act === 'hidden') {
        h.documentMock.hidden = r() < 0.5
      } else {
        const live = pending.filter(p => !p.settled)
        if (!live.length) continue
        const chosen = pick(r, live)
        chosen.settled = true
        if (act === 'reject') chosen.reject(new Error('x'))
        else if (chosen.input.mode === 'preferences') chosen.resolve({ hidden: r() < 0.3 ? ['codex'] : [] })
        else if (chosen.input.mode === 'index') chosen.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true }] })
        else chosen.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true, windows: [{ remaining: Math.floor(r() * 100) }] }] })
      }
      await flush(1)
      const snap = ctrl.getSnapshot()
      assert.equal(bar.hidden, !snap.show, `bar.hidden desync seed=${SEED} trial=${trial} seq=${seqLog.join(',')}`)
      if (!enabled || !ready) {
        assert.equal(snap.show, false, `shown when disabled seed=${SEED} trial=${trial} seq=${seqLog.join(',')}`)
        assert.equal(h.timers.count, 0, `timer leak when disabled seed=${SEED} trial=${trial} seq=${seqLog.join(',')}`)
      }
    }
    view.unmount()
    ctrl.dispose()
    for (const p of pending.filter(x => !x.settled)) {
      p.settled = true
      p.resolve({ providers: [] })
    }
    await flush(2)
    assert.equal(h.timers.count, 0)
    assert.equal(h.localeListenerCount(), 0)
    assert.equal(h.metrics.writesAfterUnmount, 0)
  }
})

test('createUsage 集成：modal 守卫、焦点恢复、sync 去重与禁用先同步信号', async () => {
  const h = loadUsageHarness(await getBundle())
  const dialog = new FakeDialogElement()
  const settings = new FakeDialogElement()
  const bar = new FakeElement('FOOTER')
  h.elements.set('workUsage', dialog)
  h.elements.set('workSettings', settings)
  h.elements.set('quotaBar', bar)

  const ws = makeWorkspace(input => {
    if (input.mode === 'preferences') return Promise.resolve({ metric: 'cost', days: 7, hidden: [], prices: {} })
    if (input.mode === 'index') return Promise.resolve({ providers: [{ id: 'codex', driver: 'codex', name: 'Codex', access: true, plugin: true, pending: false, windows: [{ remaining: 50 }] }] })
    return Promise.resolve({ providers: [], rows: [], prices: {}, since: 0, now: 1 })
  })
  let beforeOpened = 0
  const usage = h.mod.createUsage(ws, () => { beforeOpened++ })

  const state = { usage: true, providers: { codex: { enabled: true, available: true, name: 'Codex' }, agy: { enabled: false, available: false } } }
  usage.sync({ state, ready: true })
  await flush()
  const barRendersAfterInit = h.metrics.barRenders
  const callsAfterInit = ws.calls.length
  // Same state with reordered keys must trigger zero reloads and zero barRoot.render calls.
  usage.sync({ state: { usage: true, providers: { agy: { available: false, enabled: false }, codex: { name: 'Codex', available: true, enabled: true } } }, ready: true })
  await flush()
  assert.equal(ws.calls.length, callsAfterInit)
  assert.equal(h.metrics.barRenders, barRendersAfterInit)

  // Modal guard blocks open when another dialog:modal is present.
  const trigger = h.findAll(h.roots[1].tree, n => n.type === 'button' && n.props.className === 'u-strip-item')[0]
  const connectedTrigger = new FakeElement('BUTTON')
  h.modalQuery.active = settings
  trigger.props.onClick({ currentTarget: connectedTrigger })
  assert.equal(dialog.open, false)
  assert.equal(beforeOpened, 0)

  // Opening works when no modal is open; closing restores focus only if connected.
  h.modalQuery.active = null
  trigger.props.onClick({ currentTarget: connectedTrigger })
  assert.equal(dialog.open, true)
  assert.equal(beforeOpened, 1)
  await flush()
  connectedTrigger.isConnected = false
  const focusedBefore = connectedTrigger.focused
  dialog.close()
  assert.equal(connectedTrigger.focused, focusedBefore)

  // Disabling usage while dialog is open updates signal BEFORE closing so no spurious reload runs.
  trigger.props.onClick({ currentTarget: Object.assign(new FakeElement('BUTTON'), { isConnected: true }) })
  assert.equal(dialog.open, true)
  await flush()
  const callsBeforeDisable = ws.calls.length
  usage.sync({ state: { usage: false, providers: {} }, ready: true })
  await flush()
  assert.equal(dialog.open, false)
  assert.equal(ws.calls.length, callsBeforeDisable)
  assert.equal(bar.hidden, true)

  // Closing settings dialog while disabled must NOT trigger bumpBar reload.
  settings.open = true
  settings.close()
  await flush()
  assert.equal(ws.calls.length, callsBeforeDisable)

  // Re-enable and close settings dialog -> triggers reload.
  usage.sync({ state, ready: true })
  await flush()
  const callsBeforeSettings = ws.calls.length
  settings.open = true
  settings.close()
  await flush()
  assert.ok(ws.calls.length > callsBeforeSettings)

  usage.dispose()
  assert.equal(h.windowMock.listenerCount('keydown', true), 0)
  assert.equal(h.documentMock.listenerCount('pointerdown'), 0)
  assert.equal(h.timers.count, 0)
  assert.equal(h.localeListenerCount(), 0)
  assert.equal(h.metrics.writesAfterUnmount, 0)
})
