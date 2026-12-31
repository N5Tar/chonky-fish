import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { pageId, workSlots } from '../algorithms/browser-slots.ts'
import {
  afterClosing,
  groupSorting,
  isWebTab,
  launcherIndex,
  moveTabs,
  nextTerminalNumber,
  scrollStep,
  tabRange,
  tabScroll,
  wheelDistance,
} from '../algorithms/inspector-tabs.ts'
import {
  INSPECTOR_MIN_WIDTH,
  THREAD_MIN_WIDTH,
  browserAddress,
  browserBounds,
  inspectorFocusWidth,
  inspectorWidth,
  resolveWorkZone,
  stepInspectorSpring,
} from '../algorithms/inspector.ts'
import { childHref, delimitedRows, sourcePages } from '../algorithms/preview-content.ts'

const SEED = 0x5b0a17e5
const BASELINE_PATH = fileURLToPath(new URL('../../../../../scripts/quality/use-effect-baseline.json', import.meta.url))
const resolveWork = file => fileURLToPath(new URL('../' + file, import.meta.url))

function makeRng(seed) {
  let s = seed | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    const t = Math.imul(s ^ (s >>> 15), 1 | s)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))
const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve))
}

// Independent character-by-character oracle for RFC-style delimitedRows.
function oracleDelimitedRows(text, delimiter, { tableCells, tableRows }) {
  const rows = []
  let line = [], value = '', quoted = false, closed = false, cells = 0
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i <= text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === undefined) return null
      if (char !== '"') value += char
      else if (text[i + 1] === '"') { value += '"'; i++ }
      else { quoted = false; closed = true }
    } else if (char === delimiter || char === '\n' || char === undefined) {
      if (char === undefined && !line.length && !value && !closed) break
      if (++cells > tableCells || rows.length === tableRows) {
        return rows.length ? { rows, truncated: true } : null
      }
      line.push(value)
      if (char !== delimiter) {
        rows.push(line)
        line = []
      }
      value = ''
      closed = false
    } else if (closed) return null
    else if (!value && char === '"') quoted = true
    else value += char
  }
  return rows.length ? { rows, truncated: false } : null
}

// Independent oracle for moveTabs using Array.prototype.includes / indexOf.
function oracleMoveTabs(tabs, moving, target) {
  if (!tabs.includes(target) || moving.includes(target)) return tabs
  const group = tabs.filter(t => moving.includes(t))
  if (!group.length) return tabs
  const rest = tabs.filter(t => !moving.includes(t))
  const right = tabs.indexOf(group[0]) < tabs.indexOf(target)
  rest.splice(rest.indexOf(target) + Number(right), 0, ...group)
  return rest
}

// Independent oracle for afterClosing using filter / slice / find / ??.
function oracleAfterClosing(tabs, active, removed) {
  const keep = tab => !removed.includes(tab)
  const next = tabs.filter(keep)
  const index = tabs.indexOf(active)
  const selected = keep(active) ? active : tabs.slice(index + 1).find(keep) ?? next.at(-1)
  return { tabs: next, active: selected }
}

// Independent oracle for sourcePages.
function oracleSourcePages(text, rows) {
  const parts = text.split('\n')
  if (parts.length > 1 && parts.at(-1) === '') parts.pop()
  const count = parts.length
  const pages = Math.ceil(count / rows)
  return {
    count,
    pages,
    locate(line) {
      const selected = Number.isSafeInteger(line) && line > 0 ? Math.min(line, count) : null
      return { selected, page: selected ? Math.ceil(selected / rows) : 1 }
    },
    read(page) {
      const first = (page - 1) * rows + 1
      return { first, lines: parts.slice(first - 1, first - 1 + rows) }
    },
  }
}

// Minimal deterministic React hook runtime (supports useState, useMemo, useRef,
// useCallback, useLayoutEffect, useSyncExternalStore, React 19 ref cleanups).
function createMiniReact() {
  let active = null
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key })
  function renderTree(node, prev) {
    if (node === null || node === undefined || typeof node === 'boolean') {
      if (prev) unmount(prev)
      return null
    }
    if (typeof node === 'string' || typeof node === 'number') return { kind: 'text', text: String(node) }
    if (Array.isArray(node)) {
      const prevKids = prev?.kind === 'list' ? prev.children : []
      const children = node.map((child, i) => renderTree(child, prevKids[i]))
      for (let i = node.length; i < prevKids.length; i++) unmount(prevKids[i])
      return { kind: 'list', children }
    }
    if (node.type === Fragment) return renderTree(node.props.children, prev)
    if (typeof node.type === 'function') {
      const reuse = prev?.kind === 'comp' && prev.type === node.type && prev.key === node.key
      if (prev && !reuse) unmount(prev)
      const inst = reuse ? prev : { kind: 'comp', type: node.type, key: node.key, hooks: [], cleanups: [], child: null }
      inst.props = node.props
      active = { inst, index: 0 }
      const out = node.type(node.props)
      active = null
      inst.child = renderTree(out, inst.child)
      return inst
    }
    const reuse = prev?.kind === 'host' && prev.type === node.type && prev.key === node.key
    if (prev && !reuse) unmount(prev)
    const host = reuse ? prev : { kind: 'host', type: node.type, key: node.key, props: node.props, ref: undefined, refCleanup: undefined, child: null }
    const nextRef = node.props.ref
    if (host.ref !== nextRef) {
      if (typeof host.refCleanup === 'function') { host.refCleanup(); host.refCleanup = undefined }
      host.ref = nextRef
      if (typeof nextRef === 'function') {
        const cleanup = nextRef({ tagName: String(node.type).toUpperCase() })
        if (typeof cleanup === 'function') host.refCleanup = cleanup
      } else if (nextRef && typeof nextRef === 'object') {
        nextRef.current = { tagName: String(node.type).toUpperCase(), querySelector: () => null, scrollTop: 0 }
      }
    }
    host.props = node.props
    host.child = renderTree(node.props.children, host.child)
    return host
  }
  function unmount(tree) {
    if (!tree) return
    if (tree.kind === 'list') { for (const c of tree.children) unmount(c); return }
    if (tree.kind === 'host') {
      unmount(tree.child)
      if (typeof tree.refCleanup === 'function') { tree.refCleanup(); tree.refCleanup = undefined }
      return
    }
    if (tree.kind === 'comp') {
      unmount(tree.child)
      for (const h of tree.hooks) {
        if (h?.kind === 'store' && h.unsub) { h.unsub(); h.unsub = null }
        if (h?.kind === 'layout' && h.cleanup) { h.cleanup(); h.cleanup = null }
      }
    }
  }
  const Fragment = Symbol('Fragment')
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  let scheduleRerender = () => {}
  const hooks = {
    Fragment,
    createElement: (type, props, ...children) => jsx(type, { ...props, children: children.length <= 1 ? children[0] : children }, props?.key),
    memo: fn => fn,
    createContext: value => ({ value, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useState(init) {
      const { inst, index } = active
      active.index++
      if (!inst.hooks[index]) inst.hooks[index] = { kind: 'state', value: typeof init === 'function' ? init() : init }
      const slot = inst.hooks[index]
      const set = next => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) { slot.value = value; scheduleRerender() }
      }
      return [slot.value, set]
    },
    useRef(init) {
      const { inst, index } = active
      active.index++
      if (!inst.hooks[index]) inst.hooks[index] = { kind: 'ref', current: init }
      return inst.hooks[index]
    },
    useMemo(fn, deps) {
      const { inst, index } = active
      active.index++
      const prev = inst.hooks[index]
      if (!prev || !sameDeps(prev.deps, deps)) inst.hooks[index] = { kind: 'memo', deps, value: fn() }
      return inst.hooks[index].value
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps)
    },
    useLayoutEffect(fn, deps) {
      const { inst, index } = active
      active.index++
      const prev = inst.hooks[index]
      if (!prev || !deps || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup()
        const cleanup = fn()
        inst.hooks[index] = { kind: 'layout', deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const { inst, index } = active
      active.index++
      let slot = inst.hooks[index]
      const value = getSnapshot()
      if (!slot) {
        slot = { kind: 'store', subscribe, value, unsub: null }
        inst.hooks[index] = slot
        slot.unsub = subscribe(() => scheduleRerender())
      } else if (slot.subscribe !== subscribe) {
        if (slot.unsub) slot.unsub()
        slot.subscribe = subscribe
        slot.value = value
        slot.unsub = subscribe(() => scheduleRerender())
      } else {
        slot.value = value
      }
      return slot.value
    },
  }
  function mount(getElement) {
    let root = null
    let mounted = true
    const render = () => {
      if (!mounted) return
      root = renderTree(getElement(), root)
    }
    scheduleRerender = render
    render()
    return {
      render,
      get tree() { return root },
      unmount() {
        mounted = false
        unmount(root)
        root = null
      },
    }
  }
  function findAll(tree, pred, out = []) {
    if (!tree) return out
    if (pred(tree)) out.push(tree)
    if (tree.kind === 'list') for (const c of tree.children) findAll(c, pred, out)
    else if (tree.kind === 'comp' || tree.kind === 'host') findAll(tree.child, pred, out)
    return out
  }
  function textOf(tree) {
    if (!tree) return ''
    if (tree.kind === 'text') return tree.text
    if (tree.kind === 'list') return tree.children.map(textOf).join('')
    return textOf(tree.child)
  }
  return { react: hooks, jsxRuntime: { jsx, jsxs: jsx, Fragment }, mount, findAll, textOf }
}

async function bundleModule(entry, plugins = [], define = {}) {
  const result = await build({
    entryPoints: [resolveWork(entry)],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      __WORK_BROWSER_TABS__: String(DESKTOP.work.browserMaxTabs),
      __WORK_BROWSER_URL__: String(DESKTOP.work.browserMaxUrl),
      __WORK_PREVIEW_LIMITS__: JSON.stringify(DESKTOP.work.previewLimits),
      __VISUAL_LAYOUT__: JSON.stringify(DESKTOP.work.visualLayout),
      __VISUAL_PREVIEW__: JSON.stringify(DESKTOP.work.visualPreview),
      __IMAGE_SCHEME__: JSON.stringify(DESKTOP.work.imageScheme),
      __WORK_PATH_LIMIT__: String(DESKTOP.work.maxPathChars),
      ...define,
    },
    plugins,
  })
  return result.outputFiles[0].text
}

function stubPlugin(stubs) {
  return {
    name: 'b5-panels-stubs',
    setup(build) {
      for (const [name, code] of Object.entries(stubs)) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        build.onResolve({ filter: new RegExp('^' + escaped + '$') }, () => ({ path: name, namespace: 'stub' }))
      }
      build.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }
}

test('use-effect baseline removes all panels group entries', () => {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  for (const key of [
    'app/desktop/ui/work/file-panel.jsx',
    'app/desktop/ui/work/file-panel.tsx',
    'app/desktop/ui/work/preview-content.jsx',
    'app/desktop/ui/work/preview-content.tsx',
  ]) {
    assert.equal(Object.hasOwn(baseline, key), false, 'unexpected baseline entry: ' + key)
  }
})

test('browser-slots preserves ownership, LRU reuse, exact match, and archive invariants', () => {
  const rng = makeRng(SEED ^ 0x11)
  const pool = workSlots()
  const urls = ['https://a.test/', 'https://b.test/', 'https://c.test/', 'https://d.test/']
  const tabs = []
  let nextKey = 0
  let clock = 0
  const oracleArchive = new Map()
  const oracleStats = { created: 0, reused: 0, matched: 0, restored: 0, peak: 0 }

  for (let step = 0; step < 300; step++) {
    const op = rng()
    if (tabs.length < 8 && (op < 0.25 || tabs.length === 0)) {
      const id = 'k' + nextKey++
      const tab = { key: id, url: pick(rng, urls), title: 't-' + id }
      const worker = rng() < 0.8
      const explicit = rng() < 0.2 ? 'p-' + id : undefined
      pool.assign(tab, worker, explicit)
      oracleStats.created++
      assert.equal(tab.worker, worker)
      assert.equal(tab.pageId, explicit || id)
      tabs.push(tab)
    } else if (op < 0.5) {
      const tab = pick(rng, tabs)
      pool.retire(tab)
      clock++
      assert.equal(tab.retired, true)
      assert.equal(tab.lastRead, clock)
    } else if (op < 0.72) {
      const tab = pick(rng, tabs)
      const flag = pick(rng, ['pinned', 'human', 'loading', 'error', 'mountError'])
      tab[flag] = flag.includes('rror') ? (rng() < 0.5 ? 'err' : '') : rng() < 0.5
    } else {
      const active = rng() < 0.4 ? pick(rng, tabs) : null
      const url = pick(rng, urls)
      const restoreId = rng() < 0.2 ? 'restored-' + step : undefined
      const eligible = tabs.filter(t => t.worker && t.retired && t !== active && !t.pinned && !t.human && !t.loading)
      const exact = !restoreId ? eligible.find(t => t.url === url && !t.error && !t.mountError) : undefined
      let expected
      if (exact) {
        oracleStats.matched++
        expected = exact
      } else if (eligible.length) {
        expected = eligible.reduce((best, cur) =>
          (cur.lastRead !== undefined && best.lastRead !== undefined && cur.lastRead < best.lastRead) ? cur : best,
        )
        oracleArchive.set(pageId(expected), { url: expected.url, title: expected.title })
        oracleStats.reused++
      }
      const prevPageId = expected ? pageId(expected) : undefined
      const got = pool.acquire(tabs, active, url, restoreId)
      assert.equal(got, expected)
      if (got) {
        assert.equal(got.retired, false)
        assert.notEqual(got, active)
        assert.equal(got.pinned || false, false)
        assert.equal(got.human || false, false)
        assert.equal(got.loading || false, false)
        if (!exact) {
          assert.notEqual(pageId(got), prevPageId)
          if (restoreId) assert.equal(pageId(got), restoreId)
        }
      }
      assert.deepEqual(pool.stats, oracleStats)
      assert.deepEqual(pool.archive, oracleArchive)
    }
  }
  assert.equal(pageId(null), undefined)
  assert.equal(pageId(undefined), undefined)
  assert.equal(pageId({ key: 'k' }), 'k')
  assert.equal(pageId({ key: 'k', pageId: 'p' }), 'p')
})

test('inspector-tabs algorithms match independent oracles across random and boundary cases', () => {
  const rng = makeRng(SEED ^ 0x22)
  assert.equal(isWebTab(null), false)
  assert.equal(isWebTab(undefined), false)
  assert.equal(isWebTab({ url: 123 }), false)
  assert.equal(isWebTab({ url: 'https://a.test', path: '/a' }), false)
  assert.equal(isWebTab({ url: 'https://a.test', tree: true }), false)
  assert.equal(isWebTab({ url: 'https://a.test', terminal: true }), false)
  assert.equal(isWebTab({ url: '' }), true)

  const a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' }, d = { id: 'd' }, e = { id: 'e' }
  const pool = [a, b, c, d, e, undefined, null, NaN, 'x']
  for (let i = 0; i < 400; i++) {
    const len = randInt(rng, 0, 10)
    const tabs = Array.from({ length: len }, () => pick(rng, pool))
    const moveLen = randInt(rng, 0, 5)
    const moving = Array.from({ length: moveLen }, () => pick(rng, pool))
    const target = pick(rng, [...pool, { id: 'missing' }])
    const active = pick(rng, [...pool, { id: 'missing' }])
    const removed = Array.from({ length: randInt(rng, 0, 5) }, () => pick(rng, pool))

    const expectedMove = oracleMoveTabs(tabs, moving, target)
    const gotMove = moveTabs(tabs, moving, target)
    assert.deepEqual(gotMove, expectedMove)
    if (expectedMove === tabs) assert.equal(gotMove, tabs)

    assert.deepEqual(afterClosing(tabs, active, removed), oracleAfterClosing(tabs, active, removed))

    const anchor = pick(rng, [...pool, { id: 'missing' }])
    const end = pick(rng, [...pool, { id: 'missing' }])
    assert.deepEqual(tabRange(tabs, anchor, end), tabRange(tabs, end, anchor))

    const termTabs = Array.from({ length: randInt(rng, 0, 12) }, () => ({
      terminal: rng() < 0.7,
      number: randInt(rng, -1, 10),
    }))
    const free = nextTerminalNumber(termTabs)
    assert.ok(free >= 1)
    assert.equal(termTabs.some(t => t.terminal && t.number === free), false)
    for (let k = 1; k < free; k++) {
      assert.equal(termTabs.some(t => t.terminal && t.number === k), true)
    }

    const count = randInt(rng, 0, 8)
    const index = randInt(rng, -1, count)
    const key = pick(rng, ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'])
    const nextIdx = launcherIndex(index, count, key)
    if (count === 0) assert.equal(nextIdx, -1)
    else assert.ok(nextIdx >= 0 && nextIdx < count)
  }

  const single = args => ({ x: args.index * 10, y: 0, scaleX: 1, scaleY: 1 })
  assert.equal(groupSorting(0, 1, single), single)
  const grouped = groupSorting(1, 2, single)
  const rects = [{ left: 0, right: 20 }, { left: 24, right: 54 }, { left: 58, right: 98 }, { left: 102, right: 132 }]
  assert.deepEqual(grouped({ activeIndex: 0, index: 3, overIndex: 3, rects }), single({ index: 3 }))
  assert.deepEqual(grouped({ activeIndex: 1, index: 3, overIndex: 3, rects }), { x: -78, y: 0, scaleX: 1, scaleY: 1 })
  assert.deepEqual(grouped({ activeIndex: 2, index: 0, overIndex: 0, rects }), { x: 78, y: 0, scaleX: 1, scaleY: 1 })
  assert.equal(grouped({ activeIndex: 1, index: 1, overIndex: 1, rects: [] }), null)

  assert.deepEqual(tabScroll({ clientWidth: 100, scrollWidth: 101, scrollLeft: 1 }, 100), { overflow: false, left: false, right: false })
  assert.deepEqual(tabScroll({ clientWidth: 100, scrollWidth: 102, scrollLeft: 1.5 }, 100), { overflow: true, left: true, right: false })
  assert.equal(scrollStep(100, 1), 120)
  assert.equal(scrollStep(400, -1), -300)
  assert.equal(wheelDistance({ ctrlKey: true, deltaX: 0, deltaY: 10, deltaMode: 0 }, 200), 0)
  assert.equal(wheelDistance({ deltaX: 0, deltaY: 3, deltaMode: 2 }, 200), 600)
})

test('inspector algorithms preserve URL policy, spring monotonicity, zone priority, and bounds', () => {
  const rng = makeRng(SEED ^ 0x33)
  for (const ok of [
    ['localhost:3000', 'http://localhost:3000/'],
    ['127.0.0.1:8080/x', 'http://127.0.0.1:8080/x'],
    ['[::1]:5173', 'http://[::1]:5173/'],
    ['0.0.0.0:9000', 'http://0.0.0.0:9000/'],
    ['example.com:8443/p', 'https://example.com:8443/p'],
    ['https://example.org/a?b=1', 'https://example.org/a?b=1'],
  ]) assert.equal(browserAddress(ok[0]), ok[1])
  for (const bad of [
    '', '   ', '/relative', 'a\\b', 'http://a b', 'a\x00b',
    'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi',
    'ftp://example.org', 'https://user:pass@example.org', 'http://localhost:0',
  ]) assert.equal(browserAddress(bad), undefined)

  for (let i = 0; i < 200; i++) {
    const available = randInt(rng, 650, 2400)
    const minW = inspectorFocusWidth('thread', available)
    const maxW = inspectorFocusWidth('inspector', available)
    const midW = inspectorFocusWidth(null, available)
    assert.equal(minW, INSPECTOR_MIN_WIDTH)
    assert.equal(maxW, available - THREAD_MIN_WIDTH)
    assert.ok(midW >= minW && midW <= maxW)
    assert.equal(inspectorWidth(-50, available), INSPECTOR_MIN_WIDTH)
    assert.equal(inspectorWidth(available + 999, available), available - THREAD_MIN_WIDTH)

    const start = randInt(rng, 300, 1200)
    const target = randInt(rng, 300, 1200)
    const response = 0.15 + rng() * 0.5
    let state = { value: start, velocity: 0, done: false }
    let prev = start
    const dir = Math.sign(target - start)
    for (let step = 0; step < 300 && !state.done; step++) {
      const dt = 0.005 + rng() * 0.03
      state = stepInspectorSpring({ value: state.value, velocity: state.velocity, target, dt, response })
      assert.ok(Number.isFinite(state.value) && Number.isFinite(state.velocity))
      if (dir > 0) {
        assert.ok(state.value <= target + 1e-9)
        assert.ok(state.value >= prev - 1e-9)
      } else if (dir < 0) {
        assert.ok(state.value >= target - 1e-9)
        assert.ok(state.value <= prev + 1e-9)
      }
      prev = state.value
    }
    assert.equal(state.done, true)
    assert.equal(state.value, target)
    assert.equal(state.velocity, 0)

    const l = rng() * 500, t = rng() * 500
    const r = l + rng() * 500, b = t + rng() * 500
    const rect = { left: l, top: t, right: r, bottom: b }
    const bounds = browserBounds(rect, 1280, 720)
    assert.ok(bounds.x >= rect.left && bounds.y >= rect.top)
    assert.ok(bounds.x + bounds.width <= rect.right)
    assert.ok(bounds.y + bounds.height <= rect.bottom)
  }

  assert.equal(stepInspectorSpring({ value: 300, target: 650, dt: -1 }).value, 300)
  assert.equal(stepInspectorSpring({ value: 300, target: 650, dt: 100 }).done, true)
  assert.equal(resolveWorkZone(null), null)
  assert.equal(resolveWorkZone({}), null)
  const grip = { contains: () => false, closest: () => null }
  assert.equal(resolveWorkZone(grip, { grip }), null)
  const overlay = { closest: sel => sel.includes('dialog') ? {} : null }
  assert.equal(resolveWorkZone(overlay, { panel: { contains: () => true } }), null)
})

test('preview-content algorithms match independent oracles across random and malformed inputs', () => {
  const rng = makeRng(SEED ^ 0x44)
  const alphabet = ['a', 'b', '😀', ',', '\t', ';', '"', '\n', ' ', '\uFEFF', '#']
  const delims = [',', '\t', ';', '', '\n', '"']

  for (let i = 0; i < 600; i++) {
    const len = randInt(rng, 0, 80)
    let text = rng() < 0.15 ? '\uFEFF' : ''
    for (let j = 0; j < len; j++) text += pick(rng, alphabet)
    const delim = pick(rng, delims)
    const limits = { tableCells: randInt(rng, 0, 20), tableRows: randInt(rng, 0, 10) }
    assert.deepEqual(delimitedRows(text, delim, limits), oracleDelimitedRows(text, delim, limits))
  }

  for (const [text, delim, limits] of [
    ['', ',', { tableCells: 10, tableRows: 10 }],
    ['\uFEFF', ',', { tableCells: 10, tableRows: 10 }],
    ['\uFEFF""', ',', { tableCells: 10, tableRows: 10 }],
    ['"a""b"\n"c\nd",e', ',', { tableCells: 10, tableRows: 10 }],
    ['"unclosed', ',', { tableCells: 10, tableRows: 10 }],
    ['"a"b,c', ',', { tableCells: 10, tableRows: 10 }],
    ['a"b,c', ',', { tableCells: 10, tableRows: 10 }],
    ['1,2,3\n4,5,6', ',', { tableCells: 4, tableRows: 5 }],
  ]) {
    assert.deepEqual(delimitedRows(text, delim, limits), oracleDelimitedRows(text, delim, limits))
  }

  for (let i = 0; i < 150; i++) {
    const linesCount = randInt(rng, 0, 60)
    const body = Array.from({ length: linesCount }, (_, k) => rng() < 0.2 ? '' : 'L' + k + '😀').join('\n')
    const text = body + (rng() < 0.5 ? '\n' : '')
    const rows = randInt(rng, 1, 13)
    const actual = sourcePages(text, rows)
    const expected = oracleSourcePages(text, rows)
    assert.equal(actual.count, expected.count)
    assert.equal(actual.pages, expected.pages)
    for (let p = 1; p <= actual.pages; p++) assert.deepEqual(actual.read(p), expected.read(p))
    for (const q of [undefined, null, 0, -3, 1.5, NaN, 1, actual.count, actual.count + 99]) {
      assert.deepEqual(actual.locate(q), expected.locate(q))
    }
  }

  const encoded = childHref('/tmp/a%b/', '页#面?%1.txt')
  assert.equal(encoded, 'file:///tmp/a%25b/%E9%A1%B5%23%E9%9D%A2%3F%251.txt')
})

test('FolderList drops out-of-order responses and validates native bridge errors', async () => {
  const mini = createMiniReact()
  const pending = []
  const handlers = {
    workFiles: {
      postMessage(body) {
        return new Promise((resolve, reject) => pending.push({ body, resolve, reject }))
      },
    },
  }
  const code = await bundleModule('file-panel.tsx', [stubPlugin({
    react: 'module.exports = globalThis.__react',
    'react-dom': 'module.exports = { createPortal: el => el }',
    'react/jsx-runtime': 'module.exports = globalThis.__jsx',
    'lucide-react': 'module.exports = new Proxy({}, { get: () => () => null })',
    './markdown/file-icon.tsx': 'exports.FileIcon = () => null',
    './preview-content.tsx': 'exports.mountPreviewContent = () => ({ dispose() {}, refresh() {}, goToLine() {} })',
  })])
  const mod = { exports: {} }
  const ctx = {
    module: mod,
    exports: mod.exports,
    require: createRequire(import.meta.url),
    window: { webkit: { messageHandlers: handlers } },
    document: { getElementById: () => ({}) },
    __react: mini.react,
    __jsx: mini.jsxRuntime,
    URL,
    Promise,
  }
  vm.runInNewContext(code, ctx)

  const state = { cwd: '/a', expanded: new Set() }
  const app = mini.mount(() => mini.react.createElement(mod.exports.FileExplorer, { state, open() {} }))
  assert.equal(pending.length, 1)
  assert.match(mini.textOf(app.tree), /读取中/)

  // Switch path before /a resolves; /a resolving late must never overwrite /b.
  state.cwd = '/b'
  app.render()
  assert.equal(pending.length, 2)
  pending[1].resolve({ entries: [{ name: 'fresh.ts', directory: 0 }], truncated: false })
  await flush()
  assert.match(mini.textOf(app.tree), /fresh\.ts/)
  pending[0].resolve({ entries: [{ name: 'stale.ts', directory: 0 }], truncated: false })
  await flush()
  assert.match(mini.textOf(app.tree), /fresh\.ts/)
  assert.doesNotMatch(mini.textOf(app.tree), /stale\.ts/)

  // Malformed bridge payload must degrade cleanly without throwing.
  state.cwd = '/bad'
  app.render()
  pending[2].resolve({ entries: 'not-an-array' })
  await flush()
  assert.match(mini.textOf(app.tree), /无法读取目录/)

  // Missing handler or sync throw must degrade cleanly.
  state.cwd = '/throws'
  handlers.workFiles = { postMessage() { throw new Error('boom') } }
  app.render()
  await flush()
  assert.match(mini.textOf(app.tree), /boom/)

  app.unmount()
})

test('preview-content cleans CopyButton timers and cancels stale highlight tasks', async () => {
  const mini = createMiniReact()
  const timers = new Map()
  let nextTimer = 1
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimer++
    timers.set(id, { fn, ms })
    return id
  }
  const fakeClearTimeout = id => timers.delete(id)

  const pendingCopy = []
  let copyThrows = false
  const highlightCalls = []
  let rootHandle = null
  const code = await bundleModule('preview-content.tsx', [stubPlugin({
    react: 'module.exports = globalThis.__react',
    'react-dom': 'module.exports = { createPortal: el => el }',
    'react/jsx-runtime': 'module.exports = globalThis.__jsx',
    'react-dom/client': 'exports.createRoot = () => ({ render(el) { globalThis.__setRoot(el) }, unmount() { globalThis.__unmount() } })',
    'lucide-react': 'module.exports = new Proxy({}, { get: () => () => null })',
    '@pierre/highlights/themes/pierre-light': 'module.exports = { name: "light", appearance: "light", style: { syntax: {} } }',
    '@pierre/highlights': 'module.exports = globalThis.__highlights()',
    './markdown/actions.ts': 'exports.copyText = text => globalThis.__copy(text)',
    './markdown/algorithms/code-theme.ts': 'exports.readableSyntaxTheme = t => t',
    './markdown/algorithms/visual-layout.ts': 'exports.visualZoom = s => ({ smaller: s, larger: s, percent: "100%" })',
    './markdown/code-block.tsx': 'exports.Line = () => null',
    './markdown/diagram.tsx': 'exports.Diagram = () => null',
    './markdown/file-icon.tsx': 'exports.FileIcon = () => null',
    './markdown/message.tsx': 'exports.FileMarkdown = () => null',
    './markdown/visual-frame.tsx': 'exports.VisualFrame = () => null',
    './native-viewport.ts': 'exports.trackViewport = () => () => {}',
  })])
  const mod = { exports: {} }
  let currentEl = null
  let app = null
  const ctx = {
    module: mod,
    exports: mod.exports,
    require: createRequire(import.meta.url),
    window: { webkit: { messageHandlers: {} } },
    document: { getElementById: () => null },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    __react: mini.react,
    __jsx: mini.jsxRuntime,
    __setRoot(el) {
      currentEl = el
      if (!app) app = mini.mount(() => currentEl)
      else app.render()
    },
    __unmount() { app?.unmount(); app = null },
    __copy() {
      if (copyThrows) throw new Error('sync copy failure')
      return new Promise(resolve => pendingCopy.push(resolve))
    },
    __highlights() {
      return {
        isSupportedLanguage: lang => lang === 'js',
        codeToTokens(codeText) {
          highlightCalls.push(codeText)
          return { tokens: codeText.split('\n').map(content => [{ content, offset: 0 }]) }
        },
      }
    },
    URL,
    Promise,
  }
  vm.runInNewContext(code, ctx)

  let finishRead
  rootHandle = mod.exports.mountPreviewContent({}, {
    path: '/p/a.js',
    read: () => new Promise(resolve => { finishRead = resolve }),
    open() {},
  })
  finishRead({ kind: 'text', text: 'const x = 1' })
  await flush()

  const copyBtn = () => mini.findAll(app.tree, n => n.kind === 'host' && n.props['aria-label'] === '复制文件内容')[0]
  assert.ok(copyBtn(), 'copy button mounted')
  // Unmount while copyText is still pending: resolving later must not leak a timer.
  const copyPromise = copyBtn().props.onClick()
  rootHandle.dispose()
  pendingCopy.shift()(true)
  await copyPromise
  assert.equal(timers.size, 0)

  // Rapid double-click: earlier rejected copy must not clobber newer succeeded copy.
  rootHandle = mod.exports.mountPreviewContent({}, {
    path: '/p/race.js',
    read: async () => ({ kind: 'text', text: 'const race = 1' }),
    open() {},
  })
  await flush()
  const firstClick = copyBtn().props.onClick()
  const secondClick = copyBtn().props.onClick()
  pendingCopy[1](true)
  await secondClick
  assert.ok(mini.findAll(app.tree, n => n.kind === 'host' && n.props['aria-label'] === '已复制')[0])
  pendingCopy[0](false)
  await firstClick
  assert.ok(mini.findAll(app.tree, n => n.kind === 'host' && n.props['aria-label'] === '已复制')[0])
  rootHandle.dispose()
  assert.equal(timers.size, 0)

  // Remount and test sync throw degradation + timer cleanup.
  copyThrows = true
  rootHandle = mod.exports.mountPreviewContent({}, {
    path: '/p/b.js',
    read: async () => ({ kind: 'text', text: 'let y = 2' }),
    open() {},
  })
  await flush()
  await copyBtn().props.onClick()
  const failedBtn = mini.findAll(app.tree, n => n.kind === 'host' && n.props['aria-label'] === '复制失败')[0]
  assert.ok(failedBtn, 'sync throw should show failed copy status')
  assert.equal(timers.size, 1)
  rootHandle.dispose()
  assert.equal(timers.size, 0)

  // Paged (>5000 lines) and ansi files must skip syntax highlighting.
  const before = highlightCalls.length
  rootHandle = mod.exports.mountPreviewContent({}, {
    path: '/p/big.js',
    read: async () => ({ kind: 'text', text: 'a\n'.repeat(5002) }),
    open() {},
  })
  await flush()
  rootHandle.dispose()
  rootHandle = mod.exports.mountPreviewContent({}, {
    path: '/p/out.ansi',
    read: async () => ({ kind: 'text', text: 'plain' }),
    open() {},
  })
  await flush()
  rootHandle.dispose()
  assert.equal(highlightCalls.length, before)

  // Switching/unmounting cancels pending highlight before tokenization runs.
  // Use a fresh sandbox object (do not spread ctx, which carries var highlightsPromise).
  const beforeDelayed = highlightCalls.length
  const delayedResolvers = []
  const mod2 = { exports: {} }
  let currentEl2 = null
  let app2 = null
  const code2 = await bundleModule('preview-content.tsx', [stubPlugin({
    react: 'module.exports = globalThis.__react',
    'react-dom': 'module.exports = { createPortal: el => el }',
    'react/jsx-runtime': 'module.exports = globalThis.__jsx',
    'react-dom/client': 'exports.createRoot = () => ({ render(el) { globalThis.__setRoot(el) }, unmount() { globalThis.__unmount() } })',
    'lucide-react': 'module.exports = new Proxy({}, { get: () => () => null })',
    '@pierre/highlights/themes/pierre-light': 'module.exports = { name: "light", appearance: "light", style: { syntax: {} } }',
    '@pierre/highlights': 'module.exports = { __esModule: true, then(resolve) { globalThis.__deferHighlight(resolve) } }',
    './markdown/actions.ts': 'exports.copyText = text => globalThis.__copy(text)',
    './markdown/algorithms/code-theme.ts': 'exports.readableSyntaxTheme = t => t',
    './markdown/algorithms/visual-layout.ts': 'exports.visualZoom = s => ({ smaller: s, larger: s, percent: "100%" })',
    './markdown/code-block.tsx': 'exports.Line = () => null',
    './markdown/diagram.tsx': 'exports.Diagram = () => null',
    './markdown/file-icon.tsx': 'exports.FileIcon = () => null',
    './markdown/message.tsx': 'exports.FileMarkdown = () => null',
    './markdown/visual-frame.tsx': 'exports.VisualFrame = () => null',
    './native-viewport.ts': 'exports.trackViewport = () => () => {}',
  })])
  vm.runInNewContext(code2, {
    module: mod2,
    exports: mod2.exports,
    require: createRequire(import.meta.url),
    window: { webkit: { messageHandlers: {} } },
    document: { getElementById: () => null },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    __react: mini.react,
    __jsx: mini.jsxRuntime,
    __setRoot(el) {
      currentEl2 = el
      if (!app2) app2 = mini.mount(() => currentEl2)
      else app2.render()
    },
    __unmount() { app2?.unmount(); app2 = null },
    __copy: async () => true,
    __deferHighlight(resolve) {
      delayedResolvers.push(() => resolve({
        isSupportedLanguage: lang => lang === 'js',
        codeToTokens(codeText) {
          highlightCalls.push(codeText)
          return { tokens: codeText.split('\n').map(content => [{ content, offset: 0 }]) }
        },
      }))
    },
    URL,
    Promise,
  })
  const h2 = mod2.exports.mountPreviewContent({}, {
    path: '/p/cancel.js',
    read: async () => ({ kind: 'text', text: 'const cancelMe = 1' }),
    open() {},
  })
  await flush()
  assert.equal(delayedResolvers.length, 1, 'highlight import should be in flight')
  h2.dispose()
  delayedResolvers[0]()
  await flush()
  assert.equal(highlightCalls.length, beforeDelayed)
})

test('startTerminals and startBrowserAutomation release resources and guard bridge payloads on dispose', async () => {
  let layoutStopped = 0
  let observerDisconnected = 0
  let surfaceDisposed = 0
  let resolveSurface
  const postedTerminal = []

  const termCode = await bundleModule('terminal/session.ts', [stubPlugin({
    './ghostty/surface.ts': 'exports.GhosttyTerminalSurface = { create: (...args) => globalThis.__createSurface(...args) }',
    './ghostty/keyboardLayout.ts': 'exports.trackKeyboardLayout = () => () => globalThis.__stopLayout()',
    './ghostty/asset.ts': 'exports.decodeAsset = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0))',
    './palette.ts': 'exports.TERMINAL_PALETTES = { light: [], dark: [] }',
    '../markdown/algorithms/destination.ts': 'exports.referenceHref = v => v',
    react: 'module.exports = {}',
    'react-dom': 'module.exports = {}',
    'react/jsx-runtime': 'module.exports = {}',
  })])
  const fakeNode = () => ({
    className: '',
    textContent: '',
    isConnected: true,
    children: [],
    append(...items) { this.children.push(...items) },
    remove() { this.isConnected = false },
    setAttribute() {},
    querySelector() { return null },
  })
  const termWindow = {
    webkit: {
      messageHandlers: {
        workTerminal: { async postMessage(body) { postedTerminal.push(body); return true } },
      },
    },
  }
  const termMod = { exports: {} }
  vm.runInNewContext(termCode, {
    module: termMod,
    exports: termMod.exports,
    require: createRequire(import.meta.url),
    window: termWindow,
    document: { documentElement: { dataset: {} }, createElement: fakeNode },
    getComputedStyle: () => ({ color: 'rgb(1, 2, 3)', backgroundColor: 'rgb(4, 5, 6)' }),
    MutationObserver: class {
      observe() {}
      disconnect() { observerDisconnected++ }
    },
    TextDecoder,
    atob,
    Promise,
    __stopLayout() { layoutStopped++ },
    __createSurface() {
      return new Promise(resolve => { resolveSurface = resolve })
    },
  })

  const manager = termMod.exports.startTerminals(() => {})
  assert.equal(typeof termWindow.workTerminalOutput, 'function')
  manager.mount({ key: 't1', terminal: true, number: 1, cwd: '/tmp', title: '终端 1' }, fakeNode())
  // Non-string keys and invalid chunks before surface is ready must not throw.
  termWindow.workTerminalOutput(123, 'abc')
  termWindow.workTerminalOutput('t1', '!!!')
  manager.dispose()
  assert.equal(observerDisconnected, 1)
  assert.equal(layoutStopped, 1)
  assert.equal(termWindow.workTerminalOutput, undefined)
  // Surface finishing after dispose must immediately dispose itself.
  resolveSurface({ dispose() { surfaceDisposed++ }, focus() {}, write() {}, setTheme() {}, setVisible() {}, fit() {} })
  await flush()
  assert.equal(surfaceDisposed, 1)

  // Browser automation: dispose while restore is in flight drops restored tabs cleanly.
  let resolveRestore
  let showCalls = 0
  const autoCode = await bundleModule('browser-automation.ts', [stubPlugin({
    react: 'module.exports = {}',
    'react-dom': 'module.exports = {}',
    'react/jsx-runtime': 'module.exports = {}',
    'lucide-react': 'module.exports = new Proxy({}, { get: () => () => null })',
    './native-viewport.ts': 'exports.trackViewport = () => () => {}',
  })])
  const autoWindow = {
    webkit: {
      messageHandlers: {
        workBrowser: { async postMessage() { return true } },
        workAutomation: {
          postMessage(body) {
            if (body.action === 'restore') return new Promise(resolve => { resolveRestore = resolve })
            return Promise.resolve(true)
          },
        },
      },
    },
  }
  const autoMod = { exports: {} }
  vm.runInNewContext(autoCode, {
    module: autoMod,
    exports: autoMod.exports,
    require: createRequire(import.meta.url),
    window: autoWindow,
    document: { hidden: false, getElementById: () => null },
    crypto,
    Promise,
  })
  const owner = { turn: 'turn-1', tabs: [], provider: 'Codex' }
  const auto = autoMod.exports.startBrowserAutomation({
    current: () => owner,
    session: id => id === 'thread-1' ? owner : null,
    show() { showCalls++ },
    select() {},
    add(values, _reveal, target) {
      const tab = { key: 'tab-' + target.tabs.length, ...values }
      target.tabs.push(tab)
      return tab
    },
  })
  const targetFn = autoWindow.workBrowserTarget
  auto.dispose()
  assert.equal(autoWindow.workBrowserTarget, undefined)
  assert.equal(autoWindow.workMiniPlayerAction, undefined)
  resolveRestore([{ threadId: 'thread-1', turnId: 'turn-1', key: 'saved', url: 'https://example.org/' }])
  await flush()
  assert.equal(owner.tabs.length, 0)
  assert.equal(showCalls, 0)
  assert.match((await targetFn(null)).error, /ended/)
  assert.match((await targetFn({ threadId: 'thread-1', turnId: 'turn-1', command: null })).error, /ended/)
})
