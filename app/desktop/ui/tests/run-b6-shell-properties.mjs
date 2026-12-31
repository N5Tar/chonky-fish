/**
 * Batch 6 shell group permanent property & regression tests.
 * Fixed-seed deterministic generator + independent oracles; no dependency on .ai/.
 *
 *   node app/desktop/ui/tests/run-b6-shell-properties.mjs
 */
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { DESKTOP, ROUTES } from '../../../../core/contracts/spec.ts'
import { startPageServer } from '../../page-server.ts'
import {
  compileBrowserScriptSource,
  handleDesktopRuntimeAsset,
  handleDesktopUiAsset,
  readDesktopBrowserScript,
  readUiAsset,
} from '../../pages/ui-assets.ts'
import { uiKitPageHtml } from '../../pages/ui-kit-page.ts'
import {
  desktopUiHeadTags,
  escapeHtml,
  readAvatarSrc,
  renderDesktopDocument,
  renderDesktopSidebar,
  renderDesktopToolbar,
  safeJsonScript,
} from '../../pages/ui-shell.ts'
import { sectionHtml } from '../sections/page.ts'

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1))
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)]
}

function randText(rng, maxLen = 28) {
  const alphabet = ['a', 'B', '0', ' ', '&', '<', '>', '"', "'", '/', '\\', '\n', '鱼', '🐟', '__proto__', 'toString', 'constructor']
  const n = randInt(rng, 0, maxLen)
  let out = ''
  for (let i = 0; i < n; i += 1) out += pick(rng, alphabet)
  return out
}

function oracleEscapeHtml(value) {
  const s = String(value || '')
  let out = ''
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '&') out += '&amp;'
    else if (ch === '<') out += '&lt;'
    else if (ch === '>') out += '&gt;'
    else if (ch === '"') out += '&quot;'
    else out += ch
  }
  return out
}

function oracleSafeJsonScript(value) {
  const s = JSON.stringify(value)
  let out = ''
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '<') out += '\\u003c'
    else if (ch === '>') out += '\\u003e'
    else if (ch === '&') out += '\\u0026'
    else out += ch
  }
  return out
}

function createFakeResponse() {
  return {
    status: 0,
    headers: {},
    body: undefined,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers || {}
    },
    end(chunk) {
      this.body = chunk
    },
  }
}

function createFakeDom({ manual = false, reducedMotion = false } = {}) {
  const docListeners = new Map()
  const winListeners = new Map()
  const rafQueue = []
  let nowMs = 1000
  let nextTimerId = 1
  const timers = new Map()
  let observers = []

  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, [])
    map.get(type).push(fn)
  }
  const removeListener = (map, type, fn) => {
    const arr = map.get(type)
    if (!arr) return
    const idx = arr.indexOf(fn)
    if (idx >= 0) arr.splice(idx, 1)
  }
  const emit = (map, type, event = {}) => {
    let stopped = false
    const evt = {
      type,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() { stopped = true },
      ...event,
    }
    for (const fn of [...(map.get(type) || [])]) {
      fn(evt)
      if (stopped) break
    }
    return evt
  }

  function makeNode(tag) {
    const attrs = new Map()
    const listeners = new Map()
    const classes = new Set()
    const node = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      id: '',
      label: '',
      textContent: '',
      _innerHTML: '',
      disabled: false,
      hidden: false,
      open: false,
      inert: false,
      tabIndex: 0,
      offsetWidth: 180,
      offsetHeight: 360,
      offsetLeft: 10,
      scrollHeight: 240,
      parentNode: null,
      children: [],
      dataset: {},
      style: {},
      popoverOpen: false,
      get firstChild() { return this.children[0] || null },
      get className() { return [...classes].join(' ') },
      set className(v) {
        classes.clear()
        for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c)
      },
      get innerHTML() { return this._innerHTML },
      set innerHTML(v) {
        this._innerHTML = String(v || '')
        if (!v) {
          for (const c of this.children) c.parentNode = null
          this.children = []
        } else {
          // Support dialog() inner markup lookup.
          if (this._innerHTML.includes('cf-dialog-title')) {
            this.children = []
            const title = makeNode('h3'); title.className = 'cf-dialog-title'
            const body = makeNode('p'); body.className = 'cf-dialog-body'
            const cancel = makeNode('button'); cancel.setAttribute('data-cf-cancel', '')
            const ok = makeNode('button'); ok.setAttribute('data-cf-ok', '')
            this.appendChild(title); this.appendChild(body); this.appendChild(cancel); this.appendChild(ok)
          }
        }
      },
      classList: {
        add(...cs) { cs.forEach(c => classes.add(c)) },
        remove(...cs) { cs.forEach(c => classes.delete(c)) },
        contains(c) { return classes.has(c) },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force)
          if (on) classes.add(c); else classes.delete(c)
          return on
        },
      },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
      hasAttribute(k) { return attrs.has(k) },
      removeAttribute(k) { attrs.delete(k) },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        this.children.push(child)
        return child
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') this.appendChild(item)
          else this.textContent += String(item)
        }
      },
      replaceChildren(...items) {
        this.children = []
        this.textContent = ''
        this.append(...items)
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        const idx = ref ? this.children.indexOf(ref) : -1
        if (idx >= 0) this.children.splice(idx, 0, child)
        else this.children.push(child)
        return child
      },
      removeChild(child) {
        const idx = this.children.indexOf(child)
        if (idx >= 0) this.children.splice(idx, 1)
        child.parentNode = null
        return child
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this)
      },
      contains(target) {
        if (target === this) return true
        return this.children.some(c => typeof c === 'object' && c?.contains?.(target))
      },
      matches(selector) {
        if (selector === ':popover-open') return this.popoverOpen
        if (selector === 'dialog[open]') return this.tagName === 'DIALOG' && this.open
        if (selector.startsWith('.')) return classes.has(selector.slice(1))
        return this.tagName === selector.toUpperCase()
      },
      closest(selector) {
        let cur = this
        while (cur) {
          if (selector === 'dialog[open]' && cur.tagName === 'DIALOG' && cur.open) return cur
          if (selector.includes('button') && ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(cur.tagName)) return cur
          cur = cur.parentNode
        }
        return null
      },
      showPopover() { this.popoverOpen = true },
      addEventListener(type, fn) { addListener(listeners, type, fn) },
      removeEventListener(type, fn) { removeListener(listeners, type, fn) },
      dispatchEvent(event) {
        const evt = {
          preventDefault() { this.defaultPrevented = true },
          stopPropagation() {},
          target: this,
          ...event,
        }
        for (const fn of [...(listeners.get(evt.type) || [])]) fn(evt)
        return true
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null },
      querySelectorAll(selector) {
        const matches = []
        const visit = el => {
          for (const child of el.children) {
            if (typeof child !== 'object' || !child) continue
            let hit = false
            if (selector === '.cf-seg-thumb') hit = child.classList.contains('cf-seg-thumb')
            else if (selector === '.cf-seg-btn') hit = child.classList.contains('cf-seg-btn')
            else if (selector === '.cf-seg-btn.is-active') hit = child.classList.contains('cf-seg-btn') && child.classList.contains('is-active')
            else if (selector === '.cf-sheet') hit = child.classList.contains('cf-sheet')
            else if (selector === '.cf-dialog-title') hit = child.classList.contains('cf-dialog-title')
            else if (selector === '.cf-dialog-body') hit = child.classList.contains('cf-dialog-body')
            else if (selector === '[data-cf-cancel]') hit = child.hasAttribute('data-cf-cancel')
            else if (selector === '[data-cf-ok]') hit = child.hasAttribute('data-cf-ok')
            else if (selector === 'select:not([data-cf-native])') hit = child.tagName === 'SELECT' && !child.hasAttribute('data-cf-native')
            else if (selector.startsWith('#')) hit = child.id === selector.slice(1)
            else if (selector.startsWith('.')) hit = child.classList.contains(selector.slice(1))
            if (hit) matches.push(child)
            visit(child)
          }
        }
        visit(this)
        return matches
      },
      getBoundingClientRect() { return { left: 24, top: 80, bottom: 116, width: 220, height: 36 } },
      focus() { doc.activeElement = this },
      click() { this.dispatchEvent({ type: 'click', target: this }) },
      scrollIntoView() {},
      setPointerCapture() {},
      listenerCount(type) { return (listeners.get(type) || []).length },
    }
    return node
  }

  function makeSelect(items, { id = '', label = '' } = {}) {
    const select = makeNode('select')
    select.id = id
    if (label) select.setAttribute('aria-label', label)
    const options = []
    let selectedIndex = 0
    for (const item of items) {
      if (item.group) {
        const grp = makeNode('optgroup')
        grp.label = item.group
        grp.disabled = Boolean(item.disabled)
        for (const opt of item.options) {
          const o = makeNode('option')
          o.value = opt.value
          o.textContent = opt.text
          o.disabled = Boolean(opt.disabled)
          grp.appendChild(o)
          options.push(o)
        }
        select.appendChild(grp)
      } else {
        const o = makeNode('option')
        o.value = item.value
        o.textContent = item.text
        o.disabled = Boolean(item.disabled)
        select.appendChild(o)
        options.push(o)
      }
    }
    Object.defineProperties(select, {
      options: { get: () => options, configurable: true },
      selectedIndex: {
        get: () => selectedIndex,
        set: i => { selectedIndex = Number(i) },
        configurable: true,
      },
      value: {
        get: () => options[selectedIndex]?.value ?? '',
        set: v => {
          const idx = options.findIndex(o => o.value === v)
          if (idx >= 0) selectedIndex = idx
        },
        configurable: true,
      },
    })
    return { select, options }
  }

  const body = makeNode('body')
  if (manual) body.dataset.cfControls = 'manual'
  const byId = new Map()
  const doc = {
    readyState: 'complete',
    body,
    activeElement: null,
    documentElement: { clientWidth: 1024, clientHeight: 768 },
    createElement: makeNode,
    getElementById(id) { return byId.get(id) || body.querySelector('#' + id) },
    querySelectorAll(selector) { return body.querySelectorAll(selector) },
    addEventListener(type, fn) { addListener(docListeners, type, fn) },
    removeEventListener(type, fn) { removeListener(docListeners, type, fn) },
    registerId(node) { if (node.id) byId.set(node.id, node) },
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.target = null
      this.active = false
      observers.push(this)
    }
    observe(target) { this.target = target; this.active = true }
    disconnect() { this.active = false }
    trigger(records) { if (this.active) this.callback(records) }
  }

  const sandbox = {
    Event: class FakeEvent {
      constructor(type, init) { this.type = type; this.bubbles = Boolean(init?.bubbles) }
    },
    MutationObserver: FakeMutationObserver,
    ResizeObserver: class FakeResizeObserver {
      constructor(cb) { this.cb = cb; this.disconnected = false }
      observe() {}
      disconnect() { this.disconnected = true }
    },
    innerWidth: 1024,
    innerHeight: 768,
    performance: { now: () => nowMs },
    matchMedia: () => ({ matches: reducedMotion }),
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame() {},
    setTimeout(fn, delay) { const id = nextTimerId++; timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    addEventListener(type, fn) { addListener(winListeners, type, fn) },
    removeEventListener(type, fn) { removeListener(winListeners, type, fn) },
    document: doc,
  }
  sandbox.window = sandbox
  return {
    sandbox, doc, body, makeNode, makeSelect, docListeners, winListeners, observers, timers,
    emitDoc: (type, event) => emit(docListeners, type, event),
    emitWin: (type, event) => emit(winListeners, type, event),
    flushRaf(stepMs = 16, maxFrames = 120) {
      let ran = 0
      while (rafQueue.length && ran < maxFrames) {
        const batch = rafQueue.splice(0, rafQueue.length)
        nowMs += stepMs
        for (const fn of batch) fn(nowMs)
        ran += 1
      }
      return ran
    },
    flushTimers() {
      const pending = [...timers.values()]
      timers.clear()
      for (const item of pending) item.fn()
    },
  }
}

test('property: ui-assets serves compiled scripts with exact MIME/HEAD/405/cache and rejects traversal', async () => {
  const routes = [
    [DESKTOP.routes.uiTokens, 'text/css; charset=utf-8', 'no-cache'],
    [DESKTOP.routes.uiComponentsCss, 'text/css; charset=utf-8', 'no-cache'],
    [DESKTOP.routes.uiComponentsJs, 'text/javascript; charset=utf-8', 'no-cache'],
  ]
  for (const [route, mime, cacheControl] of routes) {
    const getRes = createFakeResponse()
    assert.equal(handleDesktopUiAsset(route, 'GET', getRes), true)
    assert.equal(getRes.status, 200)
    assert.equal(getRes.headers['content-type'], mime)
    assert.equal(getRes.headers['cache-control'], cacheControl)
    assert.ok(Buffer.isBuffer(getRes.body) && getRes.body.length > 100)

    const getRes2 = createFakeResponse()
    handleDesktopUiAsset(route, 'GET', getRes2)
    if (route === DESKTOP.routes.uiComponentsJs) {
      assert.equal(getRes2.body, getRes.body, 'compiled TS script reuses cached Buffer when unchanged')
    } else {
      assert.deepEqual(getRes2.body, getRes.body, 'CSS asset returns identical bytes')
    }

    const headRes = createFakeResponse()
    assert.equal(handleDesktopUiAsset(route, 'HEAD', headRes), true)
    assert.equal(headRes.status, 200)
    assert.equal(headRes.body, undefined)

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const badRes = createFakeResponse()
      assert.equal(handleDesktopUiAsset(route, method, badRes), true)
      assert.equal(badRes.status, 405)
      assert.equal(badRes.headers.allow, 'GET, HEAD')
    }
  }
  assert.equal(handleDesktopUiAsset('/desktop/ui/unknown.js', 'GET', createFakeResponse()), false)

  const rtGet = createFakeResponse()
  assert.equal(handleDesktopRuntimeAsset('GET', rtGet), true)
  assert.equal(rtGet.status, 200)
  assert.equal(rtGet.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.equal(rtGet.headers['cache-control'], undefined)
  const rtHead = createFakeResponse()
  handleDesktopRuntimeAsset('HEAD', rtHead)
  assert.equal(rtHead.status, 200)
  assert.equal(rtHead.body, undefined)
  const rtPost = createFakeResponse()
  handleDesktopRuntimeAsset('POST', rtPost)
  assert.equal(rtPost.status, 405)

  for (const badPath of ['../package.json', 'sections/../../pages/ui-assets.ts', '/etc/passwd']) {
    assert.throws(() => readUiAsset(badPath), /Invalid desktop UI asset path/)
  }

  // Compiled classic scripts parse cleanly and expose expected globals without module syntax.
  const componentsJs = readDesktopBrowserScript('components.ts', { sourceUrl: DESKTOP.routes.uiComponentsJs })
  const runtimeJs = readDesktopBrowserScript('sections/runtime.ts', { sourceUrl: DESKTOP.routes.runtime })
  for (const [name, src] of [['components.ts', componentsJs], ['runtime.ts', runtimeJs]]) {
    assert.doesNotThrow(() => new vm.Script(src), name + ' compiles as classic script')
    assert.doesNotMatch(src, /^(?:import|export)\s/m, name + ' must not emit ESM import/export')
    assert.doesNotMatch(src, /^\s*interface\s+\w+/m, name + ' must strip interface declarations')
  }
  assert.equal(readDesktopBrowserScript('components.ts', { sourceUrl: DESKTOP.routes.uiComponentsJs, refresh: true }), componentsJs)

  // Standalone compileBrowserScriptSource equivalence oracle.
  const stripped = compileBrowserScriptSource('function add(a: number, b: number): number { return a + b }', '/oracle.js')
  const fn = vm.runInNewContext(stripped + '\nadd')
  assert.equal(fn(17, 25), 42)
  assert.match(stripped, /\/\/# sourceURL=\/oracle\.js$/)

  // Real loopback page server serves compiled scripts with unchanged URLs/MIME/HEAD/405.
  const home = mkdtempSync(join(tmpdir(), 'cf-b6-shell-srv-'))
  const server = await startPageServer({ homeRoot: home, sendTurn: async () => ({ text: 'ok' }) })
  try {
    const base = `http://127.0.0.1:${server.port}`
    for (const [path, marker] of [
      [DESKTOP.routes.uiComponentsJs, 'ChonkyFishUI'],
      [DESKTOP.routes.runtime, 'function mountDesktopSection'],
    ]) {
      const res = await fetch(base + path)
      assert.equal(res.status, 200)
      assert.match(res.headers.get('content-type') || '', /text\/javascript/)
      const text = await res.text()
      assert.ok(text.includes(marker), path + ' exposes ' + marker)
      new vm.Script(text)
      const head = await fetch(base + path, { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(await head.text(), '')
      const post = await fetch(base + path, { method: 'POST' })
      assert.equal(post.status, 405)
    }
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('property: ui-assets unified cache tracks same-size edits, refresh, atomic swaps, preserved mtime, and deletions', async () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'cf-b6-ui-assets-cache-'))
  try {
    mkdirSync(join(fixtureRoot, 'app/desktop/pages'), { recursive: true })
    mkdirSync(join(fixtureRoot, 'app/desktop/ui/sections'), { recursive: true })
    cpSync(new URL('../../pages/ui-assets.ts', import.meta.url), join(fixtureRoot, 'app/desktop/pages/ui-assets.ts'))
    cpSync(new URL('../../../../core', import.meta.url), join(fixtureRoot, 'core'), { recursive: true })

    const mod = await import(pathToFileURL(join(fixtureRoot, 'app/desktop/pages/ui-assets.ts')).href)
    const componentsPath = join(fixtureRoot, 'app/desktop/ui/components.ts')
    const runtimePath = join(fixtureRoot, 'app/desktop/ui/sections/runtime.ts')
    const tokensPath = join(fixtureRoot, 'app/desktop/ui/tokens.css')

    const callUi = (route, method = 'GET') => {
      const res = createFakeResponse()
      assert.equal(mod.handleDesktopUiAsset(route, method, res), true)
      return res
    }
    const callRuntime = (method = 'GET') => {
      const res = createFakeResponse()
      assert.equal(mod.handleDesktopRuntimeAsset(method, res), true)
      return res
    }

    // Exact regression reproduction for 10 -> 20 -> 30 same-size writes.
    for (const n of [10, 20, 30]) {
      writeFileSync(componentsPath, 'const i:number = ' + n)
      const first = callUi(DESKTOP.routes.uiComponentsJs, 'GET')
      assert.equal(first.status, 200)
      assert.match(first.body.toString('utf8'), new RegExp(`const i\\s*= ${n}`))
      const refreshed = mod.readDesktopBrowserScript('components.ts', {
        refresh: true,
        sourceUrl: DESKTOP.routes.uiComponentsJs,
      })
      assert.match(refreshed, new RegExp(`const i\\s*= ${n}`))
      const after = callUi(DESKTOP.routes.uiComponentsJs, 'GET')
      assert.equal(after.body.toString('utf8'), refreshed, 'GET after refresh matches refreshed output')
    }

    // Fixed-seed operation sequence across components.ts, runtime.ts, and tokens.css.
    const rng = mulberry32(0xcac4e102)
    const fixedTime = new Date('2026-01-01T00:00:00.000Z')
    const expected = new Map()
    const paths = {
      components: componentsPath,
      runtime: runtimePath,
      tokens: tokensPath,
    }
    const writeTarget = (target, content, atomic, preserveMtime) => {
      const p = paths[target]
      if (atomic) {
        const tmp = p + '.tmp'
        writeFileSync(tmp, content)
        renameSync(tmp, p)
      } else {
        writeFileSync(p, content)
      }
      if (preserveMtime) utimesSync(p, fixedTime, fixedTime)
      expected.set(target, content)
    }

    writeTarget('components', 'const v:number = 10', false, true)
    writeTarget('runtime', 'const r:number = 10', false, true)
    writeTarget('tokens', ':root{--v:10;}', false, true)

    let seq = 10
    for (let step = 0; step < 60; step += 1) {
      const target = pick(rng, ['components', 'runtime', 'tokens'])
      const op = pick(rng, ['same-size', 'resize', 'atomic', 'delete', 'read', 'refresh', 'head'])
      if (op === 'same-size' || op === 'atomic' || op === 'resize') {
        seq = op === 'same-size' ? (seq >= 99 ? 10 : seq + 1) : seq + 100
        const value = op === 'same-size' ? String(seq).padStart(2, '0') : String(seq)
        const content = target === 'tokens'
          ? `:root{--v:${value};}`
          : target === 'components'
            ? `const v:number = ${value}`
            : `const r:number = ${value}`
        writeTarget(target, content, op === 'atomic', rng() > 0.3)
      } else if (op === 'delete') {
        if (expected.has(target)) {
          unlinkSync(paths[target])
          expected.delete(target)
        }
      } else if (op === 'read' || op === 'refresh' || op === 'head') {
        const isCss = target === 'tokens'
        const isRuntime = target === 'runtime'
        const rel = isCss ? 'tokens.css' : isRuntime ? 'sections/runtime.ts' : 'components.ts'
        const sourceUrl = isRuntime ? DESKTOP.routes.runtime : DESKTOP.routes.uiComponentsJs
        const expectedRaw = expected.get(target)

        if (expectedRaw === undefined) {
          assert.throws(() => isRuntime ? callRuntime(op === 'head' ? 'HEAD' : 'GET') : callUi(isCss ? DESKTOP.routes.uiTokens : DESKTOP.routes.uiComponentsJs, op === 'head' ? 'HEAD' : 'GET'), { code: 'ENOENT' })
          if (!isCss) {
            assert.throws(() => mod.readDesktopBrowserScript(rel, { sourceUrl, refresh: op === 'refresh' }), { code: 'ENOENT' })
          }
          continue
        }

        if (op === 'refresh' && !isCss) {
          const refreshed = mod.readDesktopBrowserScript(rel, { sourceUrl, refresh: true })
          const got = isRuntime ? callRuntime('GET') : callUi(DESKTOP.routes.uiComponentsJs, 'GET')
          assert.equal(got.body.toString('utf8'), refreshed)
          assert.ok(refreshed.includes(expectedRaw.replace(':number', '       ')))
        } else if (op === 'head') {
          const headRes = isRuntime ? callRuntime('HEAD') : callUi(isCss ? DESKTOP.routes.uiTokens : DESKTOP.routes.uiComponentsJs, 'HEAD')
          assert.equal(headRes.status, 200)
          assert.equal(headRes.body, undefined)
        } else {
          const getRes = isRuntime ? callRuntime('GET') : callUi(isCss ? DESKTOP.routes.uiTokens : DESKTOP.routes.uiComponentsJs, 'GET')
          assert.equal(getRes.status, 200)
          const text = getRes.body.toString('utf8')
          if (isCss) assert.equal(text, expectedRaw)
          else {
            assert.equal(text, mod.compileBrowserScriptSource(expectedRaw, sourceUrl))
            // Unchanged read returns cached compiled Buffer instance.
            const getRes2 = isRuntime ? callRuntime('GET') : callUi(DESKTOP.routes.uiComponentsJs, 'GET')
            assert.equal(getRes2.body, getRes.body)
          }
        }
      }
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test('property: ui-shell escaping, safeJsonScript, chrome metadata, ui-kit, and sections/page invariants', () => {
  const rng = mulberry32(0xb654e11)
  for (let i = 0; i < 400; i += 1) {
    const sample = randText(rng, 40)
    assert.equal(escapeHtml(sample), oracleEscapeHtml(sample))
    const jsonVal = { a: sample, n: i, nested: [sample, null, true, { '</script>': '&<>' }] }
    const encoded = safeJsonScript(jsonVal)
    assert.equal(encoded, oracleSafeJsonScript(jsonVal))
    assert.doesNotMatch(encoded, /[<>&]/)
    assert.deepEqual(JSON.parse(encoded), jsonVal)
  }
  for (const falsy of [null, undefined, 0, false, '']) {
    assert.equal(escapeHtml(falsy), '')
  }

  const head = desktopUiHeadTags()
  for (const r of [DESKTOP.routes.uiTokens, DESKTOP.routes.uiComponentsCss, DESKTOP.routes.uiComponentsJs, DESKTOP.routes.uiSettingsJs]) {
    assert.ok(head.includes(r), 'head tags include ' + r)
  }
  assert.equal(typeof readAvatarSrc(), 'string')
  assert.equal(readAvatarSrc(), readAvatarSrc())

  const expectedMetaKeys = ['state', 'preferences', 'proactive', 'diary', 'skills', 'perception', 'memory', 'voice', 'migration', 'models', 'mcp', 'cua']
  for (let i = 0; i < 60; i += 1) {
    const active = []
    if (rng() > 0.4) active.push('work.workspace')
    if (rng() > 0.3) active.push('companion.chat')
    if (rng() > 0.5) active.push('desktop.home')
    if (rng() > 0.5) active.push('companion.diary')
    const locale = pick(rng, ['zh-CN', 'en'])
    const hostContext = {
      catalog: {
        active,
        plugins: [
          { id: 'work.workspace', views: [] },
          { id: 'companion.chat', views: ['chat'] },
          { id: 'desktop.home', views: ['home'] },
          { id: 'companion.diary', views: ['diary'] },
        ],
      },
      localeState: () => ({ locale, resolvedLocale: locale }),
      shell: {
        noticeLabel: '<script>x</script>',
        webview2: rng() > 0.5,
        sleepDescription: 'keep "awake" & cool',
      },
    }
    const activeId = pick(rng, ['home', 'chat', 'diary', DESKTOP.scheduledTasks.view, 'ui-kit'])
    const sidebar = renderDesktopSidebar({ activeId, hostContext, railOnly: rng() > 0.5 })
    const metaRaw = sidebar.match(/data-cf-settings-meta="([^"]+)"/)?.[1]
    assert.ok(metaRaw)
    const meta = JSON.parse(metaRaw.replaceAll('&quot;', '"').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>'))
    assert.equal(meta.workActive, active.includes('work.workspace'))
    assert.equal(meta.locale, locale)
    assert.deepEqual(Object.keys(meta.active), expectedMetaKeys)

    const toolbar = renderDesktopToolbar({ activeId, hostContext, title: '<img src=x>', notice: '<b>n</b>' })
    assert.equal(toolbar.includes('<script>x</script>'), false)
    assert.equal(toolbar.includes('<img src=x>'), false)
    assert.equal(toolbar.includes('<b>n</b>'), false)

    const doc = renderDesktopDocument({
      activeId, hostContext, title: 'T<1>', notice: 'N&2', chrome: rng() > 0.3,
      bodyHtml: '<main>ok</main>',
    })
    assert.match(doc, /^<!doctype html>/)
    assert.ok(doc.includes(`<html lang="${locale}">`))
  }

  const kitHtml = uiKitPageHtml({ notice: '<script>bad</script>' })
  assert.equal(kitHtml.includes('<script>bad</script>'), false)
  assert.ok(kitHtml.includes('kit-segmented') && kitHtml.includes('kit-sheet-backdrop') && kitHtml.includes('ChonkyFishUI'))
  const kitScript = kitHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1]
  assert.ok(kitScript)
  assert.doesNotThrow(() => new vm.Script(kitScript))

  for (const view of ['wallet', 'settings', 'diary', 'social']) {
    const html = sectionHtml(view)
    assert.equal(html, sectionHtml(view))
    assert.deepEqual(html.match(/class="cf-section" id="\w+-panel"/g), [`class="cf-section" id="${view}-panel"`])
  }
  for (const invalid of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'chat', '', 'WALLET', '../social']) {
    assert.throws(() => sectionHtml(invalid), /Unknown desktop section/)
  }
})

test('property: compiled components.ts physics, popover, segmented, sheet, dropdown sequences, and bridges', () => {
  const componentsJs = readDesktopBrowserScript('components.ts', { sourceUrl: DESKTOP.routes.uiComponentsJs })
  const rng = mulberry32(0xc0a1ce5)
  const env = createFakeDom({ manual: true, reducedMotion: false })
  vm.runInNewContext(componentsJs, env.sandbox)
  const ui = env.sandbox.ChonkyFishUI
  assert.ok(ui)
  for (const key of ['spring', 'project', 'rubberband', 'toast', 'dialog', 'attachPopover', 'attachSegmented', 'attachSheet', 'enhanceSelect', 'enhanceAllSelects']) {
    assert.equal(typeof ui[key], 'function', 'ChonkyFishUI.' + key)
  }

  // Physics oracles.
  for (let i = 0; i < 120; i += 1) {
    const v = (rng() - 0.5) * 4000
    const d = pick(rng, [undefined, 0, 0.996, 0.998, 0.99])
    const effD = d || 0.998
    assert.equal(ui.project(v, d), (v / 1000) * effD / (1 - effD))
    const dim = rng() > 0.1 ? 100 + rng() * 600 : 0
    const overshoot = (rng() - 0.5) * 1000
    const c = pick(rng, [undefined, 0.35, 0.55, 0.8])
    const effC = c == null ? 0.55 : c
    const rb = ui.rubberband(overshoot, dim, c)
    if (!dim) {
      assert.equal(rb, 0)
    } else {
      assert.equal(rb, (overshoot * dim * effC) / (dim + effC * Math.abs(overshoot)))
      assert.ok(Math.abs(ui.rubberband(overshoot, dim, c) + ui.rubberband(-overshoot, dim, c)) < 1e-9, 'odd symmetry')
      assert.ok(Math.abs(rb) < dim, 'bounded by dimension')
    }
  }

  // Spring convergence & interruptibility.
  const samples = []
  let completed = 0
  const s = ui.spring(0, 100, { response: 0.3, onUpdate: x => samples.push(x), onComplete: () => { completed += 1 } })
  const frames = env.flushRaf(16, 120)
  assert.ok(frames > 0 && completed === 1 && s.value() === 100 && s.velocity() === 0)
  let stoppedCount = 0
  const s2 = ui.spring(0, 200, { onUpdate: () => { stoppedCount += 1 } })
  s2.stop()
  env.flushRaf(16, 10)
  assert.equal(stoppedCount, 0)

  // Reduced motion snaps synchronously.
  const rmEnv = createFakeDom({ manual: true, reducedMotion: true })
  vm.runInNewContext(componentsJs, rmEnv.sandbox)
  let rmVal = -1, rmDone = 0
  rmEnv.sandbox.ChonkyFishUI.spring(0, 88, { onUpdate: v => { rmVal = v }, onComplete: () => { rmDone += 1 } })
  assert.equal(rmVal, 88)
  assert.equal(rmDone, 1)

  // Popover WeakSet idempotency & destroy cleanup.
  const details = env.makeNode('details')
  const outside = env.makeNode('div')
  details.open = true
  const p1 = ui.attachPopover(details)
  const p2 = ui.attachPopover(details)
  env.emitDoc('click', { target: details })
  assert.equal(details.open, true)
  env.emitDoc('click', { target: outside })
  assert.equal(details.open, false)
  details.open = true
  env.emitDoc('keydown', { key: 'Escape' })
  assert.equal(details.open, false)
  p1.destroy()
  p2.destroy()
  details.open = true
  env.emitDoc('click', { target: outside })
  assert.equal(details.open, true, 'after destroy, outside click no longer closes')
  const p3 = ui.attachPopover(details)
  env.emitDoc('click', { target: outside })
  assert.equal(details.open, false, 're-attach works after destroy')
  p3.destroy()

  // Segmented control.
  const seg = env.makeNode('div')
  const b1 = env.makeNode('button'); b1.className = 'cf-seg-btn is-active'; b1.setAttribute('data-seg-value', 'a'); b1.offsetLeft = 3
  const b2 = env.makeNode('button'); b2.className = 'cf-seg-btn'; b2.textContent = 'Beta'; b2.offsetLeft = 90
  seg.appendChild(b1); seg.appendChild(b2)
  const seenSeg = []
  const segHandle = ui.attachSegmented(seg, val => seenSeg.push(val))
  b2.click()
  assert.deepEqual(seenSeg, ['Beta'])
  assert.equal(b2.classList.contains('is-active'), true)
  assert.equal(b1.getAttribute('aria-selected'), 'false')
  segHandle.destroy()
  b1.click()
  assert.deepEqual(seenSeg, ['Beta'])

  // Sheet open, upward rubberband drag, downward fling dismiss.
  const backdrop = env.makeNode('div')
  const sheetEl = env.makeNode('div'); sheetEl.className = 'cf-sheet'
  backdrop.appendChild(sheetEl)
  const sheet = ui.attachSheet(backdrop)
  sheet.open()
  env.flushRaf(16, 120)
  assert.equal(backdrop.hidden, false)
  sheetEl.dispatchEvent({ type: 'pointerdown', clientY: 100, pointerId: 1, target: sheetEl })
  sheetEl.dispatchEvent({ type: 'pointermove', clientY: 20, pointerId: 1 })
  assert.match(sheetEl.style.transform, /^translateY\(-\d+\.\d{2}px\)$/)
  sheetEl.dispatchEvent({ type: 'pointermove', clientY: 360, pointerId: 1 })
  sheetEl.dispatchEvent({ type: 'pointerup', pointerId: 1 })
  env.flushRaf(16, 120)
  assert.equal(backdrop.hidden, true)
  sheet.destroy()

  // Dropdown generated operation sequences + modal host + mutual exclusion.
  const modal = env.makeNode('dialog'); modal.open = true
  env.body.appendChild(modal)
  const hostA = env.makeNode('div'), hostB = env.makeNode('div')
  modal.appendChild(hostA); env.body.appendChild(hostB)
  const { select: selA, options: optsA } = env.makeSelect([
    { group: 'G1', options: [{ value: 'alpha', text: 'Alpha' }, { value: 'beta', text: 'Beta', disabled: true }] },
    { value: 'gamma', text: 'Gamma' },
    { value: '__manage__', text: 'Manage...' },
  ], { id: 'sel-a', label: 'Select A' })
  const { select: selB } = env.makeSelect([
    { value: 'x', text: 'Xray' },
    { value: 'y', text: 'Yankee' },
  ], { id: 'sel-b', label: 'Select B' })
  hostA.appendChild(selA); hostB.appendChild(selB)
  const handleA = ui.enhanceSelect(selA)
  const handleB = ui.enhanceSelect(selB)
  assert.equal(ui.enhanceSelect(selA), handleA, 'WeakMap returns same handle')

  let changesA = 0
  selA.addEventListener('change', () => { changesA += 1 })
  const enabledIndices = optsA.map((o, i) => (o.disabled ? -1 : i)).filter(i => i >= 0)
  const wrapA = hostA.children[0]
  const triggerA = wrapA.children[1]
  handleA.open()
  const menuA = modal.querySelector('.cf-dropdown-menu')
  assert.ok(menuA && menuA.popoverOpen, 'modal dialog hosts dropdown with popover')

  handleB.open()
  assert.equal(triggerA.getAttribute('aria-expanded'), 'false', 'only one dropdown open at once')
  handleA.open()

  // Attribute-only mutation on <select> must not rebuild menu options mid-navigation.
  const beforeBtns = menuA.children.filter(c => c.classList.contains('cf-dropdown-option'))
  env.observers[0]?.trigger([{ target: selA, type: 'attributes' }])
  const afterBtns = menuA.children.filter(c => c.classList.contains('cf-dropdown-option'))
  assert.equal(afterBtns[0], beforeBtns[0])

  const keyOps = ['ArrowDown', 'ArrowUp', 'Home', 'End', 'g', 'Escape']
  for (let i = 0; i < 40; i += 1) {
    const key = pick(rng, keyOps)
    if (triggerA.getAttribute('aria-expanded') !== 'true') handleA.open()
    const evt = env.emitWin('keydown', { key, isComposing: false })
    if (key === 'Escape') assert.equal(triggerA.getAttribute('aria-expanded'), 'false')
    else {
      if (key !== 'g') assert.equal(evt.defaultPrevented, true)
      const activeId = triggerA.getAttribute('aria-activedescendant')
      const idx = Number(activeId.split('-').pop())
      assert.ok(enabledIndices.includes(idx), 'keyboard nav never lands on disabled option')
    }
  }
  // Committing __manage__ fires change even when already selected.
  selA.selectedIndex = 3
  handleA.open()
  const menuBtns = menuA.children.filter(c => c.classList.contains('cf-dropdown-option'))
  menuBtns[3].click()
  assert.equal(changesA, 1, 'special __ action always emits change')

  // Destroy restores original select cleanly and clears WeakMap entry.
  handleA.destroy()
  handleB.destroy()
  assert.equal(hostA.children[0], selA)
  assert.equal(selA.classList.contains('cf-select-native'), false)
  const reA = ui.enhanceSelect(selA)
  assert.notEqual(reA, handleA)
  reA.destroy()
  env.flushTimers()

  // Manual mode never auto-enhances on boot.
  assert.equal(env.observers.length > 0, true)
  const manualEnv = createFakeDom({ manual: true })
  const unEnhanced = manualEnv.makeSelect([{ value: 'a', text: 'A' }]).select
  manualEnv.body.appendChild(unEnhanced)
  vm.runInNewContext(componentsJs, manualEnv.sandbox)
  assert.equal(unEnhanced.classList.contains('cf-select-native'), false)
})

test('property: compiled sections/runtime.ts socialConnections oracle, prototype safety, wallet bounds, and stale guards', async () => {
  const runtimeJs = readDesktopBrowserScript('sections/runtime.ts', { sourceUrl: DESKTOP.routes.runtime })
  const socialScript = runtimeJs.match(/function mountSocial\(\) \{([\s\S]*?)\n    renderSocial\(\)\n  \}/)?.[1]
  assert.ok(socialScript, 'mountSocial body extractable after stripTypeScriptTypes')

  // Independent baseline O(S*L) reference oracle for socialConnections.
  function oracleSocialConnections(payload, platform) {
    const live = payload?.connections || []
    const saved = payload?.config?.connections || []
    const rows = saved.map(item => {
      const status = live.filter(row => row.connectionId === item.id)[0]
      return Object.assign({}, item, { connectionId: item.id, status: item.enabled === false ? 'disabled' : 'disconnected' }, status || {})
    })
    live.forEach(item => {
      if (!rows.some(row => row.connectionId === item.connectionId)) rows.push(item)
    })
    return rows.filter(item => item.platform === platform)
  }

  class MiniEl {
    constructor() { this.children = []; this.listeners = {}; this.hidden = false; this.value = ''; this.options = [] }
    appendChild(child) { this.children.push(child); return child }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1) }
    get firstChild() { return this.children[0] }
    addEventListener(name, cb) { this.listeners[name] = cb }
    setAttribute() {}
    focus() {}
    querySelector() { return this.children[0] }
  }
  const nodes = new Map()
  const getNode = id => { if (!nodes.has(id)) nodes.set(id, new MiniEl()); return nodes.get(id) }
  const ctx = vm.createContext({
    setInterval: () => 1,
    clearInterval() {},
    $: getNode,
    document: { createElement: () => new MiniEl(), hidden: false, addEventListener() {} },
    clearNode: node => { node.children = [] },
    toast() {},
    ask: async () => true,
    endpoint: ROUTES.social,
  })
  vm.runInContext(socialScript, ctx)

  const rng = mulberry32(0x50c1a1)
  const ids = ['a', 'b', 'c', 'd', 'toString', 'constructor', '__proto__']
  const platforms = ['dingtalk', 'discord']
  const statuses = ['connected', 'error', 'starting', 'disconnected', 'identity_changed', 'toString']
  for (let trial = 0; trial < 120; trial += 1) {
    const saved = Array.from({ length: randInt(rng, 0, 8) }, () => ({
      id: pick(rng, ids),
      platform: pick(rng, platforms),
      provider: 'dingtalk-stream',
      enabled: rng() > 0.3,
    }))
    const live = Array.from({ length: randInt(rng, 0, 8) }, () => ({
      connectionId: pick(rng, ids),
      platform: pick(rng, platforms),
      status: pick(rng, statuses),
      reason: pick(rng, ['SOCIAL_NO_MAIN_SESSION', 'constructor', '__proto__', 'toString', undefined]),
    }))
    ctx.trialPayload = { config: { version: 1, connections: saved }, connections: live }
    for (const p of platforms) {
      ctx.trialPlatform = p
      const actual = vm.runInContext('socialPayload = trialPayload; socialConnections(trialPlatform)', ctx)
      const expected = oracleSocialConnections(ctx.trialPayload, p)
      assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)))
    }
  }

  // Prototype-key safety in socialErrorMessage and renderSocialView.
  for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    ctx.badKey = key
    assert.equal(vm.runInContext('socialErrorMessage(new Error(badKey))', ctx), key)
  }
  ctx.protoPayload = {
    config: { version: 1, connections: [{ id: 'toString', platform: 'dingtalk', provider: 'dingtalk-stream' }] },
    connections: [{ connectionId: 'toString', platform: 'dingtalk', status: 'toString', reason: 'constructor', inbound: { callback: 1, reasons: { constructor: 2 } } }],
    bridge: { replies: [{ status: 'toString', errorCode: 'valueOf' }] },
    identities: [{ identity: { connectionId: 'constructor' }, pending: { protocolUserId: 'u' } }],
    notices: [],
  }
  vm.runInContext("socialPayload = protoPayload; socialPlatform = 'dingtalk'; socialScreen = 'detail'; renderSocialView()", ctx)
  const textOf = node => (node.textContent || '') + node.children.map(textOf).join(' ')
  assert.equal(textOf(getNode('social-status')).includes('function '), false)
  assert.equal(textOf(getNode('social-list')).includes('function '), false)

  // Wallet random operation sequence oracle (balance non-negative, ledger cap 40).
  const walletNodes = new Map()
  const wNode = () => {
    const handlers = new Map()
    return {
      children: [], dataset: {}, options: [], value: '', textContent: '', hidden: false,
      _innerHTML: '',
      get innerHTML() { return this._innerHTML },
      set innerHTML(v) { this._innerHTML = String(v || ''); if (!v) this.children = [] },
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, fn) { handlers.set(type, fn) },
      click() { handlers.get('click')?.() },
      setAttribute() {},
      querySelectorAll() { return [] },
      appendChild(c) { this.children.push(c) },
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = items },
    }
  }
  for (const id of ['cf-content-host', 'wallet-big', 'ledger-list', 'custom-money', 'custom-add', 'clear-ledger', 'toast', 'dfy-confirm', 'dfy-confirm-text', 'dfy-confirm-ok', 'dfy-confirm-cancel']) {
    walletNodes.set(id, wNode())
  }
  const addBtns = [10, 30, 50].map(amount => {
    const b = wNode(); b.dataset.add = String(amount); return b
  })
  const spendBtns = [12, 25, 40].map(amount => {
    const b = wNode(); b.dataset.spend = String(amount); b.dataset.item = 'Item-' + amount; return b
  })
  walletNodes.get('cf-content-host').querySelector = sel => walletNodes.get(sel.slice(1))
  walletNodes.get('cf-content-host').querySelectorAll = sel => (sel === '[data-add]' ? addBtns : sel === '[data-spend]' ? spendBtns : [])
  const wCtx = vm.createContext({
    window: wNode(),
    document: { ...wNode(), createElement: wNode, getElementById: id => walletNodes.get(id) },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1,
  })
  vm.runInContext(runtimeJs, wCtx)
  wCtx.mountDesktopSection(walletNodes.get('cf-content-host'), {
    view: 'wallet', panelStateKey: 'k', defaultPanelPrompt: 'p', profileOverviewFile: 'overview.md',
  })
  let balance = 128
  let ledgerLen = 1
  for (let i = 0; i < 80; i += 1) {
    const op = randInt(rng, 0, 2)
    if (op === 0) {
      const idx = randInt(rng, 0, 2)
      addBtns[idx].click()
      balance += [10, 30, 50][idx]
      ledgerLen = Math.min(40, ledgerLen + 1)
    } else if (op === 1) {
      const idx = randInt(rng, 0, 2)
      const cost = [12, 25, 40][idx]
      spendBtns[idx].click()
      if (balance >= cost) { balance -= cost; ledgerLen = Math.min(40, ledgerLen + 1) }
    } else {
      const raw = pick(rng, ['0', '-5', '10001', '3.5', 'abc', '25', '10000'])
      walletNodes.get('custom-money').value = raw
      walletNodes.get('custom-add').click()
      const num = Number(raw)
      if (Number.isInteger(num) && num >= 1 && num <= 10000) {
        balance += num
        ledgerLen = Math.min(40, ledgerLen + 1)
        assert.equal(walletNodes.get('custom-money').value, '')
      } else {
        assert.equal(walletNodes.get('custom-money').value, raw)
      }
    }
    assert.ok(balance >= 0)
    assert.equal(walletNodes.get('wallet-big').children[0], balance.toLocaleString('zh-CN') + ' ')
    assert.equal(walletNodes.get('ledger-list').children.length, Math.min(15, ledgerLen))
  }
})
