import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createCompanionChat } from '../companion/chat-bridge.ts'
import { createModelSelector } from '../companion/model-selector.ts'
import { createVoiceComposerControl } from '../companion/voice-composer.ts'
import { copyText } from '../conversation/actions.ts'
import {
  messageSpeakerSignature,
  resolveConversationSpeakers,
  resolveMessageAvatarLayout,
} from '../conversation/algorithms/avatar-layout.ts'
import {
  classifyComposerKeydown,
  isComposingEvent,
  resolveComposerButtonState,
  shouldClearDraftAfterSend,
  willPasteOverflow,
} from '../conversation/algorithms/composer.ts'
import {
  captureScrollAnchor,
  computeAnchorScrollTop,
  findFirstVisibleRowIndex,
  isNearBottom,
} from '../conversation/algorithms/scroll.ts'
import { createScrollController, defaultShouldUpdateRow, reconcileRows } from '../conversation/timeline.ts'
import { applyI18n, currentLocale, onLocaleChange, syncLocale, t, useLocale } from '../i18n.ts'
import { createI18n } from '../../../shared/i18n/index.ts'

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const BASELINE_PATH = fileURLToPath(new URL('../../../../scripts/quality/use-effect-baseline.json', import.meta.url))
const CHAT_FILES = [
  'app/desktop/ui/companion/chat-bridge.ts',
  'app/desktop/ui/companion/client.ts',
  'app/desktop/ui/companion/model-selector.ts',
  'app/desktop/ui/companion/voice-composer.ts',
  'app/desktop/ui/conversation/actions.ts',
  'app/desktop/ui/conversation/algorithms/avatar-layout.ts',
  'app/desktop/ui/conversation/algorithms/composer.ts',
  'app/desktop/ui/conversation/algorithms/markdown-blocks.ts',
  'app/desktop/ui/conversation/algorithms/scroll.ts',
  'app/desktop/ui/conversation/composer.ts',
  'app/desktop/ui/conversation/markdown.tsx',
  'app/desktop/ui/conversation/row.ts',
  'app/desktop/ui/conversation/timeline.ts',
  'app/desktop/ui/i18n.ts',
]

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 0x100000000
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

function stripCommentsAndStrings(src) {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, ' ')
}

function createFakeNode(tag = 'div') {
  const attrs = new Map()
  const classes = new Set()
  const listeners = new Map()
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    dataset: {},
    style: { setProperty() {} },
    hidden: false,
    disabled: false,
    value: '',
    title: '',
    placeholder: '',
    textContent: '',
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 400,
    clientWidth: 800,
    children: [],
    childNodes: [],
    parentNode: null,
    get firstChild() { return this.children[0] ?? null },
    get nextSibling() {
      const idx = this.parentNode ? this.parentNode.children.indexOf(this) : -1
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null
    },
    get className() { return [...classes].join(' ') },
    set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/)) if (c) classes.add(c) },
    classList: {
      add: (...cs) => cs.forEach(c => c && classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, f) => {
        const on = f === undefined ? !classes.has(c) : Boolean(f)
        if (on) classes.add(c)
        else classes.delete(c)
        return on
      },
      contains: c => classes.has(c),
    },
    setAttribute(k, v) { attrs.set(k, String(v)) },
    getAttribute(k) { return attrs.get(k) ?? null },
    hasAttribute(k) { return attrs.has(k) },
    removeAttribute(k) { attrs.delete(k) },
    append(...xs) {
      for (const x of xs) {
        if (!x) continue
        if (typeof x === 'string') { this.textContent += x; continue }
        x.remove?.()
        x.parentNode = this
        this.children.push(x)
      }
    },
    appendChild(x) { this.append(x); return x },
    insertBefore(child, ref) {
      child.remove?.()
      child.parentNode = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx < 0) this.children.push(child)
      else this.children.splice(idx, 0, child)
      return child
    },
    replaceChildren(...xs) {
      for (const c of this.children) c.parentNode = null
      this.children = []
      this.append(...xs)
    },
    remove() {
      const idx = this.parentNode ? this.parentNode.children.indexOf(this) : -1
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    listenerCount(type) { return listeners.get(type)?.size ?? 0 },
    dispatchEvent(event) {
      event.target ??= this
      event.currentTarget = this
      for (const fn of [...(listeners.get(typeOf(event)) ?? [])]) fn(event)
    },
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: this.clientWidth, height: this.clientHeight } },
  }
  return node
}
const typeOf = e => e.type

function withFakeDom(fn) {
  const prevDoc = globalThis.document
  const docListeners = new Map()
  globalThis.document = {
    createElement: tag => createFakeNode(tag),
    createElementNS: (_ns, tag) => createFakeNode(tag),
    addEventListener(t, f) { if (!docListeners.has(t)) docListeners.set(t, new Set()); docListeners.get(t).add(f) },
    removeEventListener(t, f) { docListeners.get(t)?.delete(f) },
    _listenerCount: t => docListeners.get(t)?.size ?? 0,
  }
  return Promise.resolve().then(fn).finally(() => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  })
}

const jsonRes = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const flushMicrotasks = async (n = 4) => { for (let i = 0; i < n; i++) await Promise.resolve() }

test('静态约束：chat 组 14 个 TS/TSX 文件已迁移、旧文件已删、零 any/ts-/双断言/useEffect 且存量登记为零', () => {
  for (const rel of CHAT_FILES) {
    const abs = new URL(`../../../../${rel}`, import.meta.url)
    assert.equal(existsSync(abs), true, `missing ${rel}`)
    const oldAbs = new URL(`../../../../${rel.replace(/\.tsx$/, '.jsx').replace(/\.ts$/, '.js')}`, import.meta.url)
    assert.equal(existsSync(oldAbs), false, `stale old file exists for ${rel}`)
    const src = readFileSync(abs, 'utf8')
    const stripped = stripCommentsAndStrings(src)
    assert.equal(/\bany\b/.test(stripped), false, `${rel} must not use any`)
    assert.equal(/@ts-(?:ignore|expect-error|nocheck)/.test(src), false, `${rel} must not use @ts-* directives`)
    assert.equal(/\bas\s+unknown\s+as\b/.test(stripped), false, `${rel} must not use double assertions`)
    assert.equal(/\buseEffect\b|\buseLayoutEffect\b/.test(stripped), false, `${rel} must not use useEffect/useLayoutEffect`)
  }

  // Conversation boundary: no workbench globals, native bridges, network, or localStorage.
  const convDir = new URL('../conversation/', import.meta.url)
  for (const entry of readdirSync(convDir, { recursive: true })) {
    const file = String(entry).replaceAll('\\', '/')
    if (!/\.(?:js|jsx|ts|tsx|mjs|css)$/.test(file) || file.startsWith('tests/')) continue
    const text = readFileSync(new URL(file, convDir), 'utf8')
    assert.doesNotMatch(text, /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|\bfetch\(|clipboard\??\.read|localStorage/, file)
    assert.doesNotMatch(text, /window\.webkit|messageHandlers|\bworkspace\./, file)
  }

  assert.deepEqual(JSON.parse(readFileSync(BASELINE_PATH, 'utf8')), {})
})

test('i18n（03290b9）：syncLocale 优先级、t 参数插值、监听器防重/容错、applyI18n 与 useLocale SSR/客户端一致性', () => {
  const prevDoc = globalThis.document
  const prevNav = globalThis.navigator
  try {
    const attrs = new Map()
    const events = []
    const textNode = { nodeType: 3, data: '旧文本' }
    const nodes = {
      '[data-i18n]': [
        { dataset: { i18n: 'app.title' }, childNodes: [], textContent: '', title: '', placeholder: '', setAttribute() {}, append() {} },
        { dataset: { i18n: 'composer.send', i18nTarget: 'text-node' }, childNodes: [{ nodeType: 3, data: '   ' }, textNode], textContent: '', title: '', placeholder: '', setAttribute() {}, append(s) { this.textContent += s } },
      ],
      '[data-i18n-aria]': [{ dataset: { i18nAria: 'composer.stop' }, childNodes: [], textContent: '', title: '', placeholder: '', setAttribute(k, v) { attrs.set(k, v) }, append() {} }],
      '[data-i18n-title]': [{ dataset: { i18nTitle: 'composer.send' }, childNodes: [], textContent: '', title: '', placeholder: '', setAttribute() {}, append() {} }],
      '[data-i18n-placeholder]': [{ dataset: { i18nPlaceholder: 'companion.chat.placeholder' }, childNodes: [], textContent: '', title: '', placeholder: '', setAttribute() {}, append() {} }],
      '[data-i18n-tooltip]': [{ dataset: { i18nTooltip: 'message.copyReply' }, childNodes: [], textContent: '', title: '', placeholder: '', setAttribute() {}, append() {} }],
    }
    const fakeDoc = {
      documentElement: { lang: '' },
      title: '',
      querySelectorAll: sel => nodes[sel] || [],
      dispatchEvent: ev => events.push(ev.detail.locale),
    }
    globalThis.document = fakeDoc
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })

    // Invalid listener returns no-op unsubscribe without breaking syncLocale.
    const badOff = onLocaleChange(null)
    assert.equal(typeof badOff, 'function')
    badOff()

    const seen = []
    const off = onLocaleChange(loc => seen.push(loc))
    syncLocale(null)
    assert.equal(currentLocale(), 'zh-CN')
    assert.equal(syncLocale({ resolvedLocale: 'en', locale: 'zh-CN' }), true)
    assert.equal(currentLocale(), 'en')
    assert.equal(fakeDoc.documentElement.lang, 'en')
    assert.equal(textNode.data, createI18n('en').t('composer.send'))
    assert.equal(attrs.get('aria-label'), createI18n('en').t('composer.stop'))
    assert.equal(t('composer.pasteOverflow', { max: 42 }), createI18n('en').t('composer.pasteOverflow', { max: 42 }))
    assert.equal(t('missing.key.xyz'), 'missing.key.xyz')
    assert.equal(syncLocale({ resolvedLocale: 'en' }), false)
    assert.equal(syncLocale({ locale: 'system' }), false) // system + en-US stays en
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
    assert.equal(syncLocale({ locale: 'system' }), true)
    assert.equal(currentLocale(), 'zh-CN')
    off()
    syncLocale({ resolvedLocale: 'en' })
    assert.deepEqual(seen, ['en', 'zh-CN'])
    assert.deepEqual(events, ['en', 'zh-CN', 'en'])

    // SSR compatibility (getServerSnapshot) required by MemoryList/MemoryRecords.
    function Probe() {
      return React.createElement('span', null, useLocale())
    }
    assert.equal(renderToStaticMarkup(React.createElement(Probe)), '<span>en</span>')
    syncLocale({ resolvedLocale: 'zh-CN' })
    assert.equal(renderToStaticMarkup(React.createElement(Probe)), '<span>zh-CN</span>')
    applyI18n(fakeDoc)
    assert.equal(nodes['[data-i18n]'][0].textContent, createI18n('zh-CN').t('app.title'))
  } finally {
    syncLocale(null)
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevNav === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true })
  }
})

test('CopyButton（178f1e9）：无 useEffect，回调 ref 卸载销毁、并发乱序覆盖保护与晚到定时器隔离', async () => {
  const entry = `
    import React from 'react'
    export { CopyButton } from './app/desktop/ui/conversation/markdown.tsx'
  `
  const built = (await build({
    stdin: { contents: entry, resolveDir: REPO_ROOT, loader: 'ts' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
    define: {
      __MARKDOWN_CACHE_CHARS__: '500000',
      __MARKDOWN_ENTRY_OVERHEAD__: '200',
      __TABLE_IMAGE_LIMIT__: '8',
      __WORK_PATH_LIMIT__: '4096',
      __WORK_PREVIEW_LIMITS__: JSON.stringify({ highlightChars: 200000 }),
    },
    plugins: [{
      name: 'stub-deps',
      setup(b) {
        b.onResolve({ filter: /^\.\/actions\.ts$/ }, () => ({ path: 'actions', namespace: 'stub-actions' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-actions' }, () => ({ contents: 'export const copyText = (...a) => globalThis.__copyMock(...a)', loader: 'js' }))
        b.onResolve({ filter: /@pierre\/words/ }, () => ({ path: 'words', namespace: 'stub-words' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-words' }, () => ({ contents: 'export function init() {} export function renderToHtml() { return "" } export default ""', loader: 'js' }))
        b.onResolve({ filter: /code-block\.tsx$/ }, () => ({ path: 'cb', namespace: 'stub-cb' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-cb' }, () => ({ contents: 'export const CodeBlock = () => null', loader: 'js' }))
        b.onResolve({ filter: /table\.tsx$/ }, () => ({ path: 'tbl', namespace: 'stub-tbl' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-tbl' }, () => ({ contents: 'export const MarkdownTable = () => null', loader: 'js' }))
      },
    }],
  })).outputFiles[0].text

  let writesAfterUnmount = 0
  let useEffectCalls = 0
  let timers = []
  let timerSeq = 1
  const pendingCopies = []
  const hooks = []
  let cursor = 0
  let mounted = true
  let cleanupRef = null
  let lastTree = null

  const jsxRuntime = {
    Fragment: Symbol('Fragment'),
    jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
    jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
  }
  const fakeReact = {
    Fragment: jsxRuntime.Fragment,
    Component: class {},
    createContext: v => ({ Provider: () => null, _default: v }),
    memo: fn => fn,
    useContext: c => c._default,
    useCallback: fn => fn,
    useRef: init => {
      const idx = cursor++
      return (hooks[idx] ??= { current: init })
    },
    useState: init => {
      const idx = cursor++
      const slot = (hooks[idx] ??= { value: typeof init === 'function' ? init() : init })
      return [slot.value, next => {
        if (!mounted) { writesAfterUnmount++; return }
        slot.value = typeof next === 'function' ? next(slot.value) : next
        rerender()
      }]
    },
    useSyncExternalStore: (_sub, get) => get(),
    useEffect: () => { useEffectCalls++; throw new Error('CopyButton must not call useEffect') },
    useLayoutEffect: () => { useEffectCalls++; throw new Error('CopyButton must not call useLayoutEffect') },
  }
  const fakeTimer = (fn, ms) => {
    const id = timerSeq++
    const rec = { id, fn, ms, cleared: false }
    timers.push(rec)
    return rec
  }
  const fakeClear = rec => { if (rec) rec.cleared = true }
  const mod = { exports: {} }
  vm.runInNewContext(built, {
    module: mod,
    exports: mod.exports,
    require: id => {
      if (id === 'react') return fakeReact
      if (id === 'react/jsx-runtime') return jsxRuntime
      if (id === 'react-dom' || id === 'react-dom/client') return { flushSync: fn => fn(), createRoot: () => ({}) }
      if (id === 'lucide-react') return new Proxy({}, { get: () => () => null })
      throw new Error('Unexpected require: ' + id)
    },
    __copyMock: () => new Promise(resolve => pendingCopies.push(resolve)),
    setTimeout: fakeTimer,
    clearTimeout: fakeClear,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    atob,
    btoa,
    URL,
    Object,
    Array,
    String,
    Boolean,
    Number,
    Date,
    RegExp,
    Map,
    Set,
    Promise,
    Error,
  })

  function rerender() {
    cursor = 0
    lastTree = mod.exports.CopyButton({ text: 'hello' })
    if (typeof lastTree.props.ref === 'function' && !cleanupRef) {
      cleanupRef = lastTree.props.ref({ tagName: 'BUTTON' })
    }
  }
  rerender()
  assert.equal(useEffectCalls, 0)
  assert.equal(typeof cleanupRef, 'function')

  // Case 1: out-of-order double click — older resolve (fail) must NOT overwrite newer (copied), and stale timer must not reset newer state.
  lastTree.props.onClick()
  lastTree.props.onClick()
  assert.equal(pendingCopies.length, 2)
  pendingCopies[1](true)
  await flushMicrotasks()
  assert.equal(lastTree.props['aria-label'], t('message.copied'))
  const timer2 = timers.at(-1)
  pendingCopies[0](false)
  await flushMicrotasks()
  assert.equal(lastTree.props['aria-label'], t('message.copied'))
  assert.equal(timers.length, 1)

  // Unmount clears pending timer and blocks late timer callback.
  mounted = false
  cleanupRef()
  assert.equal(timer2.cleared, true)
  timer2.fn()
  assert.equal(writesAfterUnmount, 0)

  // Case 2: unmount before in-flight copyText resolves writes zero state and allocates zero timers.
  mounted = true
  cleanupRef = null
  hooks.length = 0
  timers = []
  rerender()
  lastTree.props.onClick()
  mounted = false
  cleanupRef()
  pendingCopies.at(-1)(true)
  await flushMicrotasks()
  assert.equal(writesAfterUnmount, 0)
  assert.equal(timers.length, 0)

  // Case 3: legacy ref(null) call also cleans up timer.
  mounted = true
  cleanupRef = null
  hooks.length = 0
  timers = []
  rerender()
  lastTree.props.onClick()
  pendingCopies.at(-1)(true)
  await flushMicrotasks()
  const timer3 = timers.at(-1)
  mounted = false
  lastTree.props.ref(null)
  assert.equal(timer3.cleared, true)
  timer3.fn()
  assert.equal(writesAfterUnmount, 0)
  assert.equal(useEffectCalls, 0)
})

test('纯算法独立 oracle 属性测试：avatar-layout、composer、scroll（固定种子）', () => {
  const rng = makeRng(0x6c617465)

  // avatar-layout oracle
  for (let i = 0; i < 400; i++) {
    const left = (rng() - 0.1) * 120
    const right = (rng() - 0.1) * 120
    const gutter = i % 10 === 0 ? NaN : i % 10 === 1 ? -5 : i % 10 === 2 ? 0 : rng() * 80
    const need = Number.isFinite(gutter) && gutter > 0 ? gutter : 0
    const expected = need > 0 && Math.floor(left) >= need && Math.floor(right) >= need ? 'outside' : 'header'
    assert.equal(resolveMessageAvatarLayout(left, right, gutter), expected)
  }
  for (let t0 = 0; t0 < 200; t0++) {
    const n = randInt(rng, 0, 20)
    const msgs = Array.from({ length: n }, () => (rng() < 0.05 ? null : {
      role: pick(rng, ['user', 'assistant', 'system', 'notice', undefined]),
      turnId: pick(rng, [undefined, '', 't1', 't2']),
    }))
    const ctx = `seed=0x6c617465 case=${t0} msgs=${JSON.stringify(msgs)}`
    const speakers = resolveConversationSpeakers(msgs, { assistantCharacter: 'fish', ownerCharacter: 'me' })
    for (let i = 0; i < n; i++) {
      const m = msgs[i]
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) {
        assert.equal(speakers[i], null, ctx)
        assert.equal(messageSpeakerSignature(speakers[i]), '', ctx)
      } else {
        const prev = i > 0 ? msgs[i - 1] : null
        const cont = m.role === 'user' && prev?.role === 'user' && (!prev.turnId || !m.turnId || prev.turnId === m.turnId)
        assert.equal(speakers[i].continued, cont, ctx)
        assert.equal(speakers[i].showAvatar, !cont, ctx)
        assert.equal(speakers[i].kind, m.role === 'user' ? 'owner' : 'main', ctx)
        assert.equal(speakers[i].character, m.role === 'user' ? 'me' : 'fish', ctx)
        if (m.role === 'assistant' && prev?.role === 'assistant') assert.equal(messageSpeakerSignature(speakers[i]), messageSpeakerSignature(speakers[i - 1]), ctx)
        if (m.role === 'user' && prev?.role === 'user' && !speakers[i - 1].continued && cont) assert.notEqual(messageSpeakerSignature(speakers[i]), messageSpeakerSignature(speakers[i - 1]), ctx)
      }
    }
  }

  // composer oracle
  for (let i = 0; i < 400; i++) {
    const ev = {
      key: pick(rng, ['Enter', 's', 'S', 'a', 'Escape']),
      metaKey: rng() < 0.4,
      ctrlKey: rng() < 0.2,
      altKey: rng() < 0.2,
      shiftKey: rng() < 0.2,
      repeat: rng() < 0.3,
      defaultPrevented: rng() < 0.15,
      isComposing: rng() < 0.15,
      keyCode: rng() < 0.15 ? 229 : 13,
    }
    const opts = { composing: rng() < 0.2, busy: rng() < 0.3, readOnly: rng() < 0.2 }
    const got = classifyComposerKeydown(ev, opts)
    const composing = Boolean(opts.composing || ev.isComposing || ev.keyCode === 229)
    assert.equal(isComposingEvent(ev, opts.composing), composing)
    if (ev.defaultPrevented || composing || ev.altKey || ev.ctrlKey || ev.shiftKey) {
      assert.equal(got.action, 'ignore')
    } else if (ev.metaKey && ev.key.toLowerCase() === 's') {
      assert.deepEqual(got, { action: 'save', alternate: false, preventDefault: true, repeat: ev.repeat })
    } else if (ev.key === 'Enter') {
      assert.deepEqual(got, { action: 'submit', alternate: ev.metaKey, repeat: ev.repeat, preventDefault: ev.repeat || opts.busy || opts.readOnly })
    } else {
      assert.equal(got.action, 'ignore')
    }
    const value = 'x'.repeat(randInt(rng, 0, 20))
    const s = randInt(rng, 0, value.length)
    const e = randInt(rng, s, value.length)
    const maxLength = i % 5 === 0 ? -1 : randInt(rng, 0, 25)
    const paste = 'p'.repeat(randInt(rng, 0, 15))
    assert.equal(willPasteOverflow({ value, selectionStart: s, selectionEnd: e, maxLength }, paste), maxLength >= 0 && value.length + paste.length - (e - s) > maxLength)
    assert.equal(shouldClearDraftAfterSend(value, paste), value === paste)
    const btnState = { running: rng() < 0.5, canSend: rng() < 0.5, sending: rng() < 0.5, disabled: rng() < 0.3, showStop: rng() < 0.8 }
    const bs = resolveComposerButtonState(btnState)
    assert.equal(bs.showSend && bs.showStop, false, 'send and stop must never both show')
  }

  // scroll binary search vs linear oracle
  for (let i = 0; i < 300; i++) {
    const count = randInt(rng, 0, 40)
    const rects = []
    let y = -100 + rng() * 50
    for (let j = 0; j < count; j++) {
      const h = randInt(rng, 0, 80)
      rects.push({ top: y, bottom: y + h })
      y += h
    }
    const vp = { top: randInt(rng, -150, y + 50), bottom: 0 }
    let linear = count
    for (let j = 0; j < count; j++) {
      if (rects[j].bottom > vp.top) { linear = j; break }
    }
    const expected = linear < count ? linear : Math.max(0, count - 1)
    assert.equal(findFirstVisibleRowIndex(count, idx => rects[idx], vp), expected)
    const items = rects.map((_, idx) => ({ id: `r${idx}` }))
    const anchor = captureScrollAnchor(items, idx => rects[idx], vp)
    if (count === 0) assert.equal(anchor, null)
    else assert.deepEqual(anchor, { id: `r${expected}`, offset: rects[expected].top - vp.top })
    assert.equal(isNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 580 }, 20), false)
    assert.equal(isNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 580.1 }, 20), true)
    assert.equal(computeAnchorScrollTop(100, 250, 50, 30), 270)
  }
})

test('markdown-blocks：wrapAnonymousText 独立 oracle 等价与 LRU 缓存预算/不缓存未完成块', async () => {
  const entry = `
    export { wrapAnonymousText, createMarkdownRenderer, preserveBreaks, splitMarkdownBlocks } from './app/desktop/ui/conversation/algorithms/markdown-blocks.ts'
  `
  const built = (await build({
    stdin: { contents: entry, resolveDir: REPO_ROOT, loader: 'ts' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react/jsx-runtime'],
    plugins: [{
      name: 'stub-words',
      setup(b) {
        b.onResolve({ filter: /@pierre\/words/ }, () => ({ path: 'words', namespace: 'stub-words' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-words' }, () => ({ contents: 'export function init() {} export function renderToHtml() { return "" } export default ""', loader: 'js' }))
        b.onResolve({ filter: /hast-util-to-jsx-runtime/ }, () => ({ path: 'h2j', namespace: 'stub-h2j' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-h2j' }, () => ({ contents: 'let n = 0; export function toJsxRuntime(tree) { return { seq: ++n, tree } }', loader: 'js' }))
        b.onResolve({ filter: /wordsHast\.ts$/ }, () => ({ path: 'wh', namespace: 'stub-wh' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-wh' }, () => ({ contents: 'export function wordsHast(src, opts) { return { type: "root", children: [{ type: "element", tagName: "p", properties: {}, children: [{ type: "text", value: src + JSON.stringify(opts.extensions) }] }] } }', loader: 'js' }))
      },
    }],
  })).outputFiles[0].text

  const mod = { exports: {} }
  vm.runInNewContext(built, { module: mod, exports: mod.exports, require: () => ({ Fragment: Symbol(), jsx: () => null, jsxs: () => null }), Object, Array, Set, Map, String, RegExp })
  const { wrapAnonymousText, createMarkdownRenderer, preserveBreaks } = mod.exports

  const BLOCKS = new Set([
    'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt',
    'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul',
  ])
  const SKIP = new Set(['pre', 'code', 'script', 'style', 'svg'])
  const oracleWrap = node => {
    if (!node?.children?.length) return
    if (node.type === 'element' && SKIP.has(node.tagName)) return
    const isB = c => c?.type === 'element' && BLOCKS.has(c.tagName)
    const hasB = node.children.some(isB)
    for (let i = 0; i < node.children.length; i++) {
      const c = node.children[i]
      if (c.type === 'element') oracleWrap(c)
      else if (hasB && c.type === 'text') {
        const w = /\S/.test(c.value) || (c.value && !/[\r\n]/.test(c.value) && i > 0 && i + 1 < node.children.length && !isB(node.children[i - 1]) && !isB(node.children[i + 1]))
        if (w) node.children[i] = { type: 'element', tagName: 'span', properties: {}, children: [c] }
      }
    }
  }
  const rng = makeRng(0xabc123)
  const makeNode = depth => {
    const tag = pick(rng, ['li', 'div', 'span', 'pre', 'code', 'p', 'ul', 'svg'])
    const len = depth >= 3 ? 0 : randInt(rng, 0, 5)
    const children = Array.from({ length: len }, () => rng() < 0.45
      ? makeNode(depth + 1)
      : { type: 'text', value: pick(rng, ['', ' ', '\n', 'abc', '  \t  ', 'x']) })
    return { type: 'element', tagName: tag, properties: {}, children }
  }
  for (let i = 0; i < 200; i++) {
    const a = { type: 'root', children: [makeNode(0), makeNode(0)] }
    const b = structuredClone(a)
    wrapAnonymousText(a)
    oracleWrap(b)
    assert.equal(JSON.stringify(a), JSON.stringify(b))
  }

  // LRU budget: cacheChars=100, entryOverhead=10 -> max single entry cost 25 -> max src len 14.
  const render = createMarkdownRenderer({}, { cacheChars: 100, entryOverhead: 10 })
  const r1 = render('hello', false, false, false) // incomplete -> NOT cached
  const r2 = render('hello', false, false, true)  // complete -> cached
  assert.notEqual(r1.seq, r2.seq)
  const r3 = render('hello', false, false, true)  // hit
  assert.equal(r2.seq, r3.seq)
  const big1 = render('x'.repeat(30), false, false, true) // cost 41 > 25 -> NOT cached
  const big2 = render('x'.repeat(30), false, false, true)
  assert.notEqual(big1.seq, big2.seq)
  // Fill > 100 bytes to evict oldest ('hello').
  for (let i = 0; i < 6; i++) render(`item-${i}-abcdefg`, false, false, true)
  const r4 = render('hello', false, false, true)
  assert.notEqual(r2.seq, r4.seq)
  assert.equal(preserveBreaks('a\nb', true), true)
  assert.equal(preserveBreaks('★ Insight ──', false), true)
})

test('reconcileRows 生成式操作序列与独立模型等价（节点复用、顺序、dispose、头像签名与滚动锚点）', () => withFakeDom(() => {
  const rng = makeRng(0x20261230)
  const container = createFakeNode('div')
  const entries = new Map()
  const model = new Map()
  const stats = { created: 0, disposed: [] }

  const makeRow = (item, speaker) => {
    stats.created++
    const row = createFakeNode('article')
    row.dataset.id = item.id
    return {
      row,
      hasAvatar: Boolean(speaker),
      updateAvatar() {},
      update(next) { row.textContent = next.text ?? '' },
      dispose() { stats.disposed.push(item.id) },
    }
  }

  for (let step = 0; step < 120; step++) {
    const count = randInt(rng, 0, 12)
    const ids = []
    const used = new Set()
    for (let i = 0; i < count; i++) {
      const id = `m${randInt(rng, 1, 16)}`
      if (used.has(id)) continue
      used.add(id)
      ids.push(id)
    }
    const msgs = ids.map(id => ({
      id,
      role: pick(rng, ['user', 'assistant', 'system']),
      text: `s${step}-${id}-${randInt(rng, 0, 3)}`,
    }))
    const speakers = resolveConversationSpeakers(msgs, { assistantCharacter: 'fish' })
    const prevDisposed = stats.disposed.length
    reconcileRows(container, entries, msgs, {
      speakers,
      live: rng() < 0.5,
      locale: pick(rng, ['zh-CN', 'en']),
      createRow: makeRow,
    })

    // Verify exact DOM order, map keys, and disposal of removed IDs.
    assert.deepEqual(container.children.map(n => n.dataset.id), msgs.map(m => m.id))
    assert.equal(entries.size, msgs.length)
    for (const oldId of model.keys()) {
      if (!used.has(oldId)) assert.ok(stats.disposed.slice(prevDisposed).includes(oldId))
    }
    model.clear()
    for (const m of msgs) {
      model.set(m.id, m)
      assert.equal(entries.get(m.id).row.textContent, m.text)
    }
  }

  const fakeFeed = createFakeNode('div')
  fakeFeed.scrollHeight = 1000
  fakeFeed.clientHeight = 400
  fakeFeed.scrollTop = 600
  const scroll = createScrollController({ feed: fakeFeed, messages: container })
  scroll.restore(entries)
  assert.equal(scroll.restored, true)
  assert.equal(defaultShouldUpdateRow({ message: { id: '1', role: 'user', text: 'a' }, locale: 'zh-CN', streaming: false }, { id: '1', role: 'user', text: 'b' }, { streaming: false, locale: 'zh-CN' }), true)
}))

test('chat-bridge / model-selector / voice-composer 属性测试（乱序、撤权、失败保态、原型键安全与销毁隔离）', async () => {
  await withFakeDom(async () => {
    const routes = { chat: '/c', chatStream: '/cs', chatSend: '/send', chatStop: '/stop', chatReset: '/reset', models: '/m' }

    // 1. chat-bridge: malformed SSE, late post-dispose SSE, invalid executor, sourceRef intact
    let sseInst = null
    class FakeSSE {
      constructor() { this.closed = false; sseInst = this }
      close() { this.closed = true }
    }
    const chat = createCompanionChat({
      routes,
      fetcher: async url => {
        if (url === routes.chat) return jsonRes({ ok: true, sessionId: 's1', epoch: 0, executors: ['pi', 123, 'codex'], status: { phase: 'ready', error: null }, messages: [{ id: 'f1', role: 'fish', text: 'ok', sourceRef: { sessionId: 's1', seq: 7 } }] })
        if (url === routes.chatSend) return jsonRes({ ok: false, error: { code: 'E_BUSY', message: '忙' } }, 409)
        return jsonRes({ ok: true })
      },
      EventSourceCtor: FakeSSE,
    })
    assert.equal((await chat.send('early').catch(e => e)).code, 'CHAT_NOT_READY')
    await chat.ensure()
    assert.equal(chat.getEpoch(), '0')
    assert.deepEqual(chat.getExecutors(), ['pi', 'codex'])
    assert.deepEqual(chat.getMessages()[0].sourceRef, { sessionId: 's1', seq: 7 })
    sseInst.onmessage({ data: '{not-json' })
    assert.equal(chat.getMessages().length, 1)
    sseInst.onmessage({ data: 42 })
    assert.equal(chat.getMessages().length, 1)
    assert.equal((await chat.send('   ').catch(e => e)).code, 'EMPTY_TEXT')
    assert.equal((await chat.send('hi', { executor: 'bogus' }).catch(e => e)).code, 'INVALID_EXECUTOR')
    const err = await chat.send('hi').catch(e => e)
    assert.equal(err.code, 'E_BUSY')
    assert.equal(err.message, '忙')
    chat.dispose()
    assert.equal(sseInst.closed, true)
    sseInst.onmessage({ data: JSON.stringify({ ok: true, epoch: '9', messages: [] }) })
    assert.equal(chat.getEpoch(), '0')

    // 2. model-selector: stale GET dropped, effort with null selection ignored, late resolve after dispose ignored
    const select = createFakeNode('select')
    const effortSelect = createFakeNode('select')
    const pendingGets = []
    let changes = 0
    const selector = createModelSelector({
      select,
      effortSelect,
      routes,
      t: k => k,
      onChange: () => changes++,
      fetcher: () => new Promise(resolve => pendingGets.push(resolve)),
    })
    const p2 = selector.refresh() // stamp 2 supersedes stamp 1
    assert.equal(pendingGets.length, 2)
    effortSelect.value = 'high'
    effortSelect.dispatchEvent({ type: 'change' }) // selection is null -> must NOT send PUT
    assert.equal(pendingGets.length, 2)
    const body1 = { ok: true, selection: { provider: 'codex', model: '', effort: '' }, unavailable: false, providers: [{ id: 'codex', name: 'Codex', executor: 'codex', models: [] }] }
    const body2 = { ok: true, selection: { provider: 'ds', model: 'm1', effort: '' }, unavailable: false, providers: [{ id: 'ds', name: 'DS', executor: 'pi', models: [{ id: 'm1', name: 'M1' }] }] }
    pendingGets[1](jsonRes(body2))
    await p2
    pendingGets[0](jsonRes(body1)) // stale! must be ignored
    await flushMicrotasks()
    assert.equal(selector.getExecutor(), 'pi')
    assert.deepEqual(selector.getSelection(), body2.selection)
    assert.equal(changes, 1)
    selector.dispose()
    await selector.refresh()
    assert.equal(pendingGets.length, 2)

    // 3. voice-composer: prototype-safe code lookup, WeakMap dedup across remount, bounded set, unmount never hangs up
    const toasts = []
    let hangups = 0
    let listener = null
    let snap = { call: { status: 'connected', id: 'c1', inputEnabled: true }, inputs: [], error: { code: 'toString' } }
    const ctrl = {
      getSnapshot: () => snap,
      subscribe: fn => { listener = fn; fn(snap); return () => { listener = null } },
      start: async () => {},
      hangup: async () => { hangups++ },
    }
    const bridge = { onVoiceController: fn => { fn(ctrl); return () => {} } }
    const btn1 = createFakeNode('button')
    const vc1 = createVoiceComposerControl({ button: btn1, chat: bridge, toast: msg => toasts.push(msg) })
    assert.equal(toasts[0], 'toString') // NOT "function toString() { [native code] }"!
    vc1.dispose()
    assert.equal(hangups, 0)
    assert.equal(listener, null)
    const btn2 = createFakeNode('button')
    const vc2 = createVoiceComposerControl({ button: btn2, chat: bridge, toast: msg => toasts.push(msg) })
    assert.equal(toasts.length, 1) // deduped across remount via WeakMap
    for (let i = 0; i < 150; i++) {
      snap = { call: { status: 'connected', id: `c${i}` }, inputs: [], error: { code: 'VOICE_MIC_PERMISSION' } }
      listener(snap)
    }
    vc2.dispose()
    assert.equal(hangups, 0)
  })
})

test('copyText 边界：缺少全局安全返回 false，execCommand 抛错仍移除 copy 监听', async () => {
  const prevWin = globalThis.window
  const prevNav = globalThis.navigator
  const prevDoc = globalThis.document
  try {
    delete globalThis.window
    Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true })
    delete globalThis.document
    assert.equal(await copyText('abc'), false)

    const listeners = new Map()
    globalThis.document = {
      addEventListener: (t, f) => listeners.set(t, f),
      removeEventListener: t => listeners.delete(t),
      execCommand: () => { throw new Error('blocked') },
    }
    assert.equal(await copyText('abc'), false)
    assert.equal(listeners.size, 0)
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevNav === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true })
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})
