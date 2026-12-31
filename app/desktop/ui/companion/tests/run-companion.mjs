import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import { build } from 'esbuild'
import { buildCompanionBundle } from '../build.mjs'
import { readConversationStyles } from '../../conversation/build.mjs'
import { embeddedPageHtml } from '../../../embedded-page.ts'
import { createCompanionChat } from '../chat-bridge.ts'
import { createModelSelector } from '../model-selector.ts'
import { createI18n } from '../../../../shared/i18n/index.ts'

const { t } = createI18n('zh-CN')
const ROUTES_TEST = {
  chat: '/desktop/chat',
  chatStream: '/desktop/chat/stream',
  chatSend: '/desktop/chat/send',
  chatReset: '/desktop/chat/reset',
  chatStop: '/desktop/chat/stop',
  models: '/chonkyfish/models',
  modelsPage: '/chonkyfish/models/page',
  state: '/chonkyfish/state',
  session: '/chonkyfish/session',
}
const choice = (provider, model = '', effort = '') => ({ provider, model, effort, generation: 'v1' })
const ds = choice('ds', 'deepseek-chat'), glm = choice('glm', 'glm-4'), codex = choice('codex')
const modelValue = ({ provider, model }) => JSON.stringify([provider, model])

async function tick(times = 1) {
  for (let i = 0; i < times; i++) await new Promise(resolve => setImmediate(resolve))
}

const jsonRes = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const parseBody = init => (init.body ? JSON.parse(init.body) : null)
const noopSSE = class { close() {} }
const chatSnapshot = (overrides = {}) => ({
  ok: true, sessionId: 'desktop', epoch: 'ep1', running: false, executors: ['codex'],
  status: { phase: 'ready', error: null }, messages: [], ...overrides,
})
const acceptedRes = (body, messageId) => jsonRes({
  ok: true, accepted: true, messageId, sessionId: body.sessionId, epoch: body.epoch, executor: body.executor,
}, 202)
const pageConfig = (overrides = {}) => ({
  view: 'chat', voiceEnabled: false, modelsEnabled: false, reportSession: false, sessionId: 'desktop',
  assets: { avatar: '', poses: {} }, routes: ROUTES_TEST, limits: { maxDraftChars: 4000 }, ...overrides,
})

function createSseSpy() {
  const spy = {
    current: null,
    push(overrides = {}) {
      spy.current.onmessage({ data: JSON.stringify(chatSnapshot(overrides)) })
    },
  }
  spy.Ctor = class {
    constructor(url) { this.url = url; this.closed = false; spy.current = this }
    close() { this.closed = true }
  }
  return spy
}

function routeFetcher(handlers, calls = []) {
  return async (url, init = {}) => {
    const method = init.method || 'GET'
    const body = parseBody(init)
    calls.push([method, url, body])
    const handler = handlers[`${method} ${url}`] ?? handlers[url]
    return handler ? handler(body, method, init) : jsonRes({ ok: true })
  }
}

function fakeVoiceBundle({ onChat, onDispose = () => {}, onControlDispose = () => {} } = {}) {
  return {
    createDesktopVoiceController({ chat }) {
      onChat?.(chat)
      return {
        getSnapshot: () => ({ call: { status: 'idle' } }),
        subscribe: () => () => {},
        dispose: async () => { onDispose() },
      }
    },
    createVoiceComposerControl({ button }) {
      button.disabled = false
      return { dispose: onControlDispose }
    },
  }
}

async function withFakeDocument(fn) {
  const prevDoc = globalThis.document
  globalThis.document = { createElement: tag => createFakeNode(tag) }
  try {
    return await fn()
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
}

function listenerHub() {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    emit(type, evt = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(evt)
    },
  }
}

function typeText(page, value) {
  page.composer.textarea.value = value
  page.composer.textarea.dispatchEvent({ type: 'input' })
}

function pressEnter(page, extra = {}) {
  const evt = { type: 'keydown', key: 'Enter', ...extra }
  page.composer.textarea.dispatchEvent(evt)
  return evt
}

async function chooseOption(node, value) {
  node.value = value
  node.dispatchEvent({ type: 'change' })
  await tick()
}

function selectorData(selection = ds, authorized = true) {
  return {
    ok: true,
    selection,
    unavailable: selection?.provider === 'codex' && !authorized,
    providers: [
      { id: 'ds', name: 'DeepSeek', generation: 'v1', executor: 'pi', models: [{ id: ds.model, name: ds.model }] },
      { id: 'glm', name: 'GLM', generation: 'v1', executor: 'pi', models: [{ id: glm.model, name: glm.model }] },
      ...(authorized ? [{
        id: 'codex', name: 'Codex', generation: 'v1', executor: 'codex',
        models: [{ id: 'test', name: 'Test', efforts: ['low', 'high'], defaultEffort: 'low' }],
      }] : []),
    ],
  }
}

function createFakeNode(tag = 'div', id = '') {
  const attrs = new Map()
  const classes = new Set()
  const hub = listenerHub()
  const node = {
    nodeType: 1, tagName: String(tag).toUpperCase(), id, dataset: {},
    style: { setProperty() {} }, hidden: false, disabled: false, value: '', maxLength: -1,
    selectionStart: 0, selectionEnd: 0, scrollHeight: 0, clientHeight: 400, clientWidth: 800,
    offsetWidth: 400, _scrollTop: 0, children: [], parentNode: null,
    get scrollTop() { return this._scrollTop },
    set scrollTop(v) { this._scrollTop = Math.max(0, Math.min(Number(v) || 0, Math.max(0, this.scrollHeight - this.clientHeight))) },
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
        on ? classes.add(c) : classes.delete(c)
        return on
      },
      contains: c => classes.has(c),
    },
    get textContent() { return this._text ?? '' },
    set textContent(v) { this._text = String(v ?? ''); this.children = [] },
    setAttribute(k, v) {
      attrs.set(k, String(v))
      if (k === 'hidden') this.hidden = true
      if (k === 'disabled') this.disabled = true
      if (k === 'maxlength') this.maxLength = Number(v)
    },
    getAttribute(k) { return attrs.get(k) ?? null },
    hasAttribute(k) { return attrs.has(k) },
    removeAttribute(k) { attrs.delete(k) },
    append(...xs) {
      for (const x of xs) {
        if (!x) continue
        if (typeof x === 'string') { this._text = (this._text || '') + x; continue }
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
      idx < 0 ? this.children.push(child) : this.children.splice(idx, 0, child)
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
    addEventListener: hub.addEventListener,
    removeEventListener: hub.removeEventListener,
    dispatchEvent(event) {
      event.target = event.target ?? this
      event.currentTarget = this
      let prevented = false
      event.preventDefault = () => { prevented = true; event.defaultPrevented = true }
      hub.emit(event.type, event)
      return !prevented
    },
    click() { this.dispatchEvent({ type: 'click' }) },
    focus() {},
    contains(target) { return target === this || this.children.some(c => c.contains?.(target)) },
    getBoundingClientRect() { return { top: 0, bottom: 100, left: 0, right: this.clientWidth, width: this.clientWidth, height: this.clientHeight } },
    querySelector(sel) {
      if (sel.startsWith('#')) return this.children.find(c => c.id === sel.slice(1)) || null
      if (sel.startsWith('.')) {
        const cls = sel.slice(1)
        for (const c of this.children) {
          if (c.classList?.contains(cls)) return c
          const hit = c.querySelector?.(sel)
          if (hit) return hit
        }
      }
      return null
    },
    querySelectorAll() { return [] },
  }
  return node
}

let cachedMountCode = null
async function loadCompanionMountModule() {
  if (cachedMountCode) return cachedMountCode
  const entry = fileURLToPath(new URL('../client.ts', import.meta.url))
  const stub = `export function mountMessage(host) {
    return {
      update(item, streaming) {
        host.dataset.renderedId = item.id
        host.dataset.streaming = streaming ? '1' : '0'
        host.textContent = item.text
      },
      dispose() { host.dataset.disposed = '1' },
    }
  }`
  const built = await build({
    entryPoints: [entry], bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
    define: {
      'process.env.NODE_ENV': '"production"',
      __COMPANION_ICONS__: JSON.stringify(''),
    },
    plugins: [{
      name: 'stub-markdown',
      setup(b) {
        b.onResolve({ filter: /\.\.\/conversation\/markdown\.tsx$/ }, () => ({ path: 'markdown', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: stub, loader: 'js' }))
      },
    }],
  })
  cachedMountCode = built.outputFiles[0].text
  return cachedMountCode
}

async function installPageHarness({ config, fetcher, EventSourceCtor, voiceBundle, sessionStorage, timers }) {
  const byId = new Map()
  for (const [tag, id, hidden] of [
    ['div', 'feed'], ['div', 'messages'], ['div', 'cf-conv-empty'], ['strong', 'cf-companion-empty-title'],
    ['div', 'cf-companion-composer-mount'], ['button', 'latest', true], ['div', 'chat-foot', true],
    ['span', 'top-balance'], ['button', 'feed-button'], ['button', 'restart-button'], ['div', 'toast'],
    ['div', 'dfy-confirm', true], ['p', 'dfy-confirm-text'], ['button', 'dfy-confirm-ok'], ['button', 'dfy-confirm-cancel'],
  ]) {
    const node = createFakeNode(tag, id)
    if (hidden) node.hidden = true
    byId.set(id, node)
  }
  const head = createFakeNode('head')
  const brandTitle = createFakeNode('div')
  brandTitle.className = 'cf-companion-brand-title'
  const chip = createFakeNode('button')
  chip.dataset.suggest = '今天怎么样？'
  const docHub = listenerHub()
  const winHub = listenerHub()
  const doc = {
    hidden: false, head, body: createFakeNode('body'), documentElement: createFakeNode('html'),
    getElementById: id => byId.get(id) || null,
    createElement: tag => createFakeNode(tag),
    createElementNS: (_ns, tag) => createFakeNode(tag),
    querySelector: sel => (sel === '.cf-companion-brand-title' ? brandTitle : null),
    querySelectorAll: sel => (sel === '[data-suggest]' ? [chip] : []),
    getSelection: () => null,
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
    dispatchEvent: evt => docHub.emit(evt.type, evt),
  }
  const win = {
    location: { href: 'http://127.0.0.1/page?view=chat' },
    __CHONKYFISH_STATE__: config.stateBridge || null,
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
    emit: winHub.emit,
  }
  const mod = { exports: {} }
  vm.runInNewContext(await loadCompanionMountModule(), {
    module: mod, exports: mod.exports, require: () => { throw new Error('unexpected require') },
    window: win, globalThis: win, document: doc, console,
    setTimeout: timers?.setTimeout ?? setTimeout,
    clearTimeout: timers?.clearTimeout ?? clearTimeout,
    ...(sessionStorage ? { sessionStorage } : {}),
    URL, crypto: globalThis.crypto, atob: globalThis.atob, btoa: globalThis.btoa,
    JSON, Math, Date, Number, String, Boolean, Array, Object, Set, Map, Error, Promise, RegExp, parseFloat, isFinite,
    getComputedStyle: () => ({ getPropertyValue: () => '51' }),
    fetch: fetcher, EventSource: EventSourceCtor,
  })
  const page = mod.exports.mountCompanionPage(config, { fetcher, EventSourceCtor, voiceBundle })
  assert.equal(head.children.length, 0)
  return { byId, doc, win, chip, page }
}

const companionStyle = `<style id="cf-companion-style">${readConversationStyles({ includeDiagram: true })}\n${readFileSync(new URL('../companion.css', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')}</style>`
const chatHead = embeddedPageHtml({ view: 'chat' }).split('</head>', 1)[0]

test('buildCompanionBundle 返回缓存的合法 IIFE，样式位于首帧 head，保留图标逻辑且无注入器或演示回复', () => {
  const first = buildCompanionBundle()
  assert.equal(first, buildCompanionBundle())
  assert.ok(first.length > 10_000)
  assert.doesNotThrow(() => new vm.Script(first))
  assert.ok(chatHead.includes(companionStyle))
  for (const pattern of [
    /\.chat-markdown/, /\.cf-conv-messages/, /\.cf-conv-composer/, /\.chat-markdown-codeblock/,
    /\.chat-markdown-table-container/, /\.cf-companion-root/, /\.tool-icon/, /stroke:\s*currentColor/,
    /\.cf-conv-column/, /\.cf-conv-send svg/, /\.cf-conv-stop svg/, /table-copy-menu/,
  ]) assert.match(chatHead, pattern)
  for (const pattern of [/table-copy-menu/, /data-pierre-icon/, /t3-file-icon/, /data-wrap/, /chat-input/]) assert.match(first, pattern)
  for (const pattern of [
    /cf-companion-stage|cf-companion-topbar|pet-avatar|pet-say|cf-companion-bubble|cf-companion-glow|cf-companion-sea-floor/,
    /cf-companion-style|document\.createElement\(["']style["']\)|cf-companion-spin|cf-companion-pulse/,
    /__COMPANION_CSS__|__COMPANION_ICONS__|__MARKDOWN_CACHE_CHARS__|__WORK_COMPOSER__|__TABLE_IMAGE_LIMIT__/,
    /window\.webkit|messageHandlers|先用本地演示回复|fishReply/,
  ]) assert.doesNotMatch(first, pattern)
})

test('createCompanionChat 保留原始可见快照与 sourceRef，send/stop/reset 带 sessionId/epoch/executor', async () => {
  const calls = []
  const sse = createSseSpy()
  const initialSnapshot = chatSnapshot({
    epoch: 'e1',
    messages: [
      { id: 'u1', role: 'user', text: 'hi' },
      { id: 'f1', role: 'fish', text: 'yo', sourceRef: { sessionId: 'desktop', seq: 1 } },
      { id: 'f2', role: 'fish', text: 'draft', streaming: true },
    ],
  })
  const fetcher = routeFetcher({
    [ROUTES_TEST.chat]: () => jsonRes(initialSnapshot),
    [ROUTES_TEST.chatSend]: () => jsonRes({ ok: true, accepted: true }, 202),
    [ROUTES_TEST.chatReset]: () => jsonRes({ ...initialSnapshot, epoch: 'e2', messages: [] }),
  }, calls)
  const chat = createCompanionChat({
    routes: ROUTES_TEST, reportSession: true, sessionEndpoint: ROUTES_TEST.session,
    fetcher, EventSourceCtor: sse.Ctor,
  })
  assert.equal(await chat.send('too early').then(() => 'ok', err => err.code), 'CHAT_NOT_READY')
  await chat.ensure()
  assert.equal(sse.current.url, ROUTES_TEST.chatStream)
  assert.equal(chat.getSessionId(), 'desktop')
  assert.equal(chat.getEpoch(), 'e1')
  assert.deepEqual(chat.getExecutors(), ['codex'])
  assert.deepEqual(chat.getMessages(), initialSnapshot.messages)
  assert.equal(chat.getMessages()[2].sourceRef, undefined)

  await chat.send('你好', { executor: 'codex' })
  await chat.stop()
  await chat.reset()
  assert.equal(chat.getEpoch(), 'e2')
  assert.deepEqual(calls.slice(1), [
    ['POST', ROUTES_TEST.chatSend, { text: '你好', sessionId: 'desktop', epoch: 'e1', executor: 'codex' }],
    ['POST', ROUTES_TEST.chatStop, { sessionId: 'desktop', epoch: 'e1' }],
    ['POST', ROUTES_TEST.chatReset, { sessionId: 'desktop', epoch: 'e1' }],
  ])

  const voiceSeen = []
  chat.onVoiceController(ctrl => voiceSeen.push(ctrl))
  chat.setVoiceController({ id: 'v1' })
  chat.dispose()
  assert.equal(sse.current.closed, true)
  assert.deepEqual(voiceSeen, [null, { id: 'v1' }, null])
})

test('createModelSelector 按实例分组，持久化模型和档位，撤权和切换失败都不静默改选', async () => {
  await withFakeDocument(async () => {
    const select = createFakeNode('select'), effortSelect = createFakeNode('select')
    let authorized = false, current = ds, failPut = false
    const writes = [], errors = []
    const fetcher = async (url, init = {}) => {
      assert.equal(url, ROUTES_TEST.models)
      if (init.method === 'PUT') {
        if (failPut) return jsonRes({ ok: false, error: '切换失败' }, 500)
        current = parseBody(init).selection
        writes.push(current)
      }
      return jsonRes(selectorData(current, authorized))
    }
    const selector = createModelSelector({ select, effortSelect, routes: ROUTES_TEST, onError: msg => errors.push(msg), t, fetcher })
    await tick()
    assert.deepEqual(select.children.map(o => o.label), ['DeepSeek', 'GLM'])
    assert.equal(selector.getExecutor(), 'pi')
    assert.equal(effortSelect.hidden, true)
    authorized = true
    await selector.refresh()
    assert.deepEqual(select.children.map(o => o.label), ['DeepSeek', 'GLM', 'Codex'])
    assert.equal(select.children.at(-1).children.length, 2)
    await chooseOption(select, modelValue(codex))
    assert.equal(selector.getExecutor(), 'codex')
    assert.deepEqual(writes.at(-1), codex)
    await chooseOption(select, modelValue(choice('codex', 'test')))
    assert.equal(effortSelect.hidden, false)
    assert.equal(effortSelect.value, 'low')
    await chooseOption(effortSelect, 'high')
    assert.deepEqual(writes.at(-1), choice('codex', 'test', 'high'))
    authorized = false
    await selector.refresh()
    assert.equal(selector.getExecutor(), 'codex')
    assert.equal(selector.isExecutorAvailable(), false)
    assert.equal(select.value, '')
    assert.match(select.children[0].textContent, /不可用/)
    authorized = true
    await selector.refresh()
    assert.equal(selector.isExecutorAvailable(), true)
    failPut = true
    await chooseOption(select, modelValue(glm))
    assert.deepEqual(selector.getSelection(), choice('codex', 'test', 'high'))
    assert.equal(errors.at(-1), '切换失败')
    failPut = false
    await chooseOption(select, modelValue(glm))
    assert.equal(selector.getExecutor(), 'pi')
    assert.equal(effortSelect.hidden, true)
    selector.dispose()
  })
})

test('桌宠页集成：86 条历史不截断、同长流式原位更新、IME/长按防重、失败保稿、语音不吞草稿与清理', async () => {
  const sse = createSseSpy()
  const history86 = Array.from({ length: 86 }, (_, i) => ({
    id: `m${i + 1}`,
    role: i % 2 === 0 ? 'user' : 'fish',
    text: `消息 #${i + 1}`,
    ...(i % 2 === 1 ? { sourceRef: { sessionId: 'desktop', seq: i } } : {}),
  }))
  const calls = []
  let failSend = false
  const fetcher = routeFetcher({
    [ROUTES_TEST.chat]: () => jsonRes(chatSnapshot({ messages: history86 })),
    [`GET ${ROUTES_TEST.models}`]: () => jsonRes(selectorData()),
    [ROUTES_TEST.state]: () => jsonRes({ ok: true, state: { name: '小鲸鱼', balance: 200, ledger: [] }, stateRevision: 1 }),
    [ROUTES_TEST.chatSend]: () => (failSend
      ? jsonRes({ ok: false, error: 'Pi 不可用' }, 503)
      : jsonRes({ ok: true, accepted: true }, 202)),
    [ROUTES_TEST.chatReset]: () => jsonRes(chatSnapshot({ epoch: 'ep2' })),
  }, calls)

  let voiceDisposed = false, voiceControlDisposed = false, attachedChat = null
  const { byId, win, page } = await installPageHarness({
    config: pageConfig({
      voiceEnabled: true,
      modelsEnabled: true,
      reportSession: true,
      assets: { avatar: 'data:image/png;base64,a', poses: { eat: 'data:image/png;base64,b', think: 'data:image/png;base64,c', happy: 'data:image/png;base64,d', blush: 'data:image/png;base64,e' } },
      stateBridge: { endpoint: ROUTES_TEST.state, sessionEndpoint: ROUTES_TEST.session },
    }),
    fetcher,
    EventSourceCtor: sse.Ctor,
    voiceBundle: fakeVoiceBundle({
      onChat: chat => { attachedChat = chat },
      onDispose: () => { voiceDisposed = true },
      onControlDispose: () => { voiceControlDisposed = true },
    }),
  })
  await tick(2)

  const messagesEl = byId.get('messages')
  assert.equal(page.composer.textarea.getAttribute('id'), 'chat-input')
  assert.ok(page.composer.tools.children.some(c => c.id === 'desktop-model-select'))
  assert.ok(page.composer.tools.children.some(c => c.id === 'voice-button'))
  assert.equal(byId.get('cf-conv-empty').hidden, true)
  assert.equal(byId.get('chat-foot').hidden, true)
  assert.equal(messagesEl.children.length, 86)
  assert.equal(messagesEl.children[0].children[1].textContent, '消息 #1')

  // Streaming same-length rewrite and in-place promotion to final ID.
  sse.push({ running: true, messages: [...history86, { id: 'streaming', role: 'fish', text: 'abcd', streaming: true }] })
  const streamRow = messagesEl.children[86]
  assert.equal(streamRow.children[1].textContent, 'abcd')
  assert.equal(page.composer.sendButton.hidden, true)
  assert.equal(page.composer.stopButton.hidden, false)

  sse.push({ running: true, messages: [...history86, { id: 'streaming', role: 'fish', text: 'wxyz', streaming: true }] })
  assert.equal(messagesEl.children[86], streamRow)
  assert.equal(streamRow.children[1].textContent, 'wxyz')

  page.composer.stopButton.click()
  await tick()
  assert.ok(calls.some(([m, u, b]) => m === 'POST' && u === ROUTES_TEST.chatStop && b.sessionId === 'desktop' && b.epoch === 'ep1'))

  sse.push({ messages: [...history86, { id: 'm87', role: 'fish', text: '正式回复', sourceRef: { sessionId: 'desktop', seq: 86 } }] })
  assert.equal(messagesEl.children[86], streamRow)
  assert.equal(streamRow.children[1].textContent, '正式回复')
  assert.equal(streamRow.children[1].dataset.renderedId, 'm87')

  // IME composing and repeat/shift Enter must not submit; plain Enter prevents default newline.
  const sendCallsBefore = calls.filter(c => c[1] === ROUTES_TEST.chatSend).length
  page.composer.textarea.value = '你好'
  page.composer.textarea.dispatchEvent({ type: 'compositionstart' })
  pressEnter(page)
  page.composer.textarea.dispatchEvent({ type: 'compositionend' })
  pressEnter(page, { repeat: true })
  pressEnter(page, { shiftKey: true })
  await tick()
  assert.equal(calls.filter(c => c[1] === ROUTES_TEST.chatSend).length, sendCallsBefore)

  failSend = true
  const enterEvt = pressEnter(page)
  await tick()
  assert.equal(enterEvt.defaultPrevented, true)
  assert.equal(page.composer.textarea.value, '你好')
  assert.equal(page.composer.notice.hidden, false)
  assert.match(page.composer.notice.textContent, /Pi 不可用/)
  assert.equal(messagesEl.children.length, 87)

  // Voice send uses same chat.send path without clearing handwritten draft.
  failSend = false
  assert.ok(attachedChat)
  await attachedChat.send('语音说的话')
  assert.equal(page.composer.textarea.value, '你好')

  // Late send resolution after session reset must not clear new draft.
  let resolveLateSend
  const lateSse = createSseSpy()
  const lateHarness = await installPageHarness({
    config: pageConfig(),
    fetcher: async (url, init = {}) => {
      if (url === ROUTES_TEST.chatSend) {
        await new Promise(resolve => { resolveLateSend = resolve })
        return jsonRes({ ok: true, accepted: true }, 202)
      }
      if (url === ROUTES_TEST.chatReset) return jsonRes(chatSnapshot({ epoch: 'ep2' }))
      return fetcher(url, init)
    },
    EventSourceCtor: lateSse.Ctor,
  })
  await tick()
  lateHarness.page.composer.textarea.value = '旧草稿'
  pressEnter(lateHarness.page)
  await tick()
  await lateHarness.page.chat.reset()
  lateHarness.page.composer.textarea.value = '新会话草稿'
  resolveLateSend()
  await tick()
  assert.equal(lateHarness.page.composer.textarea.value, '新会话草稿')
  lateHarness.page.dispose()

  win.emit('pagehide')
  assert.equal(voiceDisposed, true)
  assert.equal(voiceControlDisposed, true)
  assert.equal(sse.current.closed, true)
  assert.ok(calls.some(([m, u, b]) => m === 'PUT' && u === ROUTES_TEST.session && b.panelFocused === false))
})

test('panel-state 真实协议：首次空对象按默认 128 扣款，保留人格字段，409 冲突重读不重复扣款，失败不覆盖', async () => {
  let disk = {}, failGet = false
  const puts = []
  const fetcher = routeFetcher({
    [`GET ${ROUTES_TEST.state}`]: () => (failGet ? jsonRes({ ok: false }, 500) : jsonRes(structuredClone(disk))),
    [`PUT ${ROUTES_TEST.state}`]: body => {
      puts.push(body)
      const expected = disk.generation ?? 0
      if ((body.generation ?? 0) !== expected) return jsonRes({ ok: false, error: { code: 'STALE_TARGET' } }, 409)
      disk = { ...body, generation: expected + 1 }
      return jsonRes(null, 204)
    },
    [ROUTES_TEST.chat]: () => jsonRes(chatSnapshot({ epoch: 'e1', executors: undefined })),
  })
  const stateConfig = pageConfig({ stateBridge: { endpoint: ROUTES_TEST.state } })

  // Case 1: failed initial GET must never PUT empty default state.
  failGet = true
  const failedHarness = await installPageHarness({ config: stateConfig, fetcher, EventSourceCtor: noopSSE })
  await tick()
  await failedHarness.page.feedFish()
  assert.equal(puts.length, 0)
  failedHarness.page.dispose()

  // Case 2: fresh empty {} starts at generation 0 with default balance 128.
  failGet = false
  disk = {}
  const harness = await installPageHarness({ config: stateConfig, fetcher, EventSourceCtor: noopSSE })
  await tick()
  await harness.page.feedFish()
  assert.equal(puts.length, 1)
  assert.equal(puts[0].version, 1)
  assert.equal(puts[0].generation, 0)
  assert.equal(typeof puts[0].savedAt, 'string')
  assert.equal(puts[0].state.balance, 116)
  assert.equal(disk.generation, 1)
  assert.equal(harness.byId.get('top-balance').textContent, '116')

  // Conflict must re-read without auto-retrying or double-charging.
  disk = { version: 1, generation: 2, state: { name: '小鲸鱼', prompt: '喜欢白饭', balance: 200, ledger: [] } }
  await harness.page.feedFish()
  assert.equal(puts.length, 2)
  assert.equal(disk.state.balance, 200)
  assert.equal(harness.byId.get('top-balance').textContent, '200')

  // Next feed uses refreshed generation 2 -> 3 and preserves prompt & name.
  await harness.page.feedFish()
  assert.equal(puts.length, 3)
  assert.equal(puts[2].generation, 2)
  assert.equal(puts[2].state.balance, 188)
  assert.equal(puts[2].state.prompt, '喜欢白饭')
  assert.equal(puts[2].state.name, '小鲸鱼')
  assert.equal(disk.generation, 3)
  harness.page.dispose()
})

test('chat-bridge 拒绝优先取 message 并保留 code，未知 executor 直接拒绝', async () => {
  const calls = []
  const fetcher = routeFetcher({
    [ROUTES_TEST.chat]: () => jsonRes(chatSnapshot({ epoch: 'e1' })),
    [ROUTES_TEST.chatSend]: () => jsonRes({ ok: false, error: 'MODEL_UNAVAILABLE', code: 'MODEL_UNAVAILABLE', message: '模型当前不可用' }, 503),
  }, calls)
  const chat = createCompanionChat({ routes: ROUTES_TEST, fetcher, EventSourceCtor: noopSSE })
  await chat.ensure()

  const sentBefore = calls.filter(c => c[1] === ROUTES_TEST.chatSend).length
  for (const executor of ['unknown', '']) {
    const err = await chat.send('hi', { executor }).catch(e => e)
    assert.equal(err.code, 'INVALID_EXECUTOR')
  }
  assert.equal(calls.filter(c => c[1] === ROUTES_TEST.chatSend).length, sentBefore)

  const rejected = await chat.send('你好', { executor: 'pi' }).catch(err => err)
  assert.equal(rejected.message, '模型当前不可用')
  assert.equal(rejected.code, 'MODEL_UNAVAILABLE')
  assert.equal(rejected.status, 503)
  chat.dispose()
})

test('模型切换时同步发送按钮与草稿，键盘与语音均传递当前 codex/pi，切回 Pi 仍可用', async () => {
  const sse = createSseSpy()
  const calls = []
  let resolvePut = null, failNextPut = false, activeProvider = ds, authorized = true
  const lastSend = () => calls.filter(c => c[1] === ROUTES_TEST.chatSend).at(-1)[2]
  const fetcher = routeFetcher({
    [ROUTES_TEST.chat]: () => jsonRes(chatSnapshot()),
    [`GET ${ROUTES_TEST.models}`]: () => jsonRes(selectorData(activeProvider, authorized)),
    [`PUT ${ROUTES_TEST.models}`]: async body => {
      if (body.selection.provider !== 'codex') await new Promise(resolve => { resolvePut = resolve })
      if (failNextPut) {
        failNextPut = false
        return jsonRes({ ok: false, error: 'SWITCH_FAIL', message: '厂商切换失败' }, 500)
      }
      activeProvider = body.selection
      return jsonRes(selectorData(activeProvider, authorized))
    },
    [ROUTES_TEST.chatSend]: body => acceptedRes(body, `m-${calls.length}`),
  }, calls)

  // First verify modelSelector notifies onChange only once after switching becomes false.
  await withFakeDocument(async () => {
    const rawSelect = createFakeNode('select')
    const events = []
    let rawExecs = ['codex']
    const sel = createModelSelector({
      select: rawSelect, routes: ROUTES_TEST, getExecutors: () => rawExecs,
      onChange: next => events.push(['onChange', next, sel.isSwitching()]),
      onSwitchingChange: val => events.push(['switching', val, sel.isSwitching()]),
      onError: msg => events.push(['error', msg, sel.isSwitching()]),
      t, fetcher,
    })
    await tick()
    events.length = 0
    await chooseOption(rawSelect, modelValue(glm))
    assert.deepEqual(events[0], ['switching', true, true])
    resolvePut()
    await tick()
    assert.deepEqual(events.filter(e => e[0] === 'onChange'), [['onChange', 'pi', false]])
    assert.deepEqual(events.at(-1), ['switching', false, false])

    // Switch failure while Codex disappeared must NOT fall back to pi or emit onChange.
    await chooseOption(rawSelect, modelValue(codex))
    rawExecs = []
    authorized = false
    await sel.refresh()
    events.length = 0
    failNextPut = true
    await chooseOption(rawSelect, modelValue(ds))
    resolvePut()
    await tick()
    assert.equal(sel.getExecutor(), 'codex')
    assert.equal(sel.isExecutorAvailable(), false)
    assert.equal(events.filter(e => e[0] === 'onChange').length, 0)
    assert.equal(events.find(e => e[0] === 'error')[1], '厂商切换失败')
    assert.deepEqual(events.at(-1), ['switching', false, false])
    sel.dispose()
  })

  // Page-level integration: switching disables send during PUT, re-enables after success/failure, keeps draft.
  activeProvider = ds
  authorized = true
  resolvePut = null
  let attachedChat = null
  const { page } = await installPageHarness({
    config: pageConfig({ voiceEnabled: true, modelsEnabled: true, assets: { avatar: '' } }),
    fetcher,
    EventSourceCtor: sse.Ctor,
    voiceBundle: fakeVoiceBundle({ onChat: chat => { attachedChat = chat } }),
  })
  await tick(2)
  const select = page.composer.tools.children.find(c => c.id === 'desktop-model-select')
  const assertSwitch = (switching, disabled, text) => {
    assert.equal(page.modelSelector.isSwitching(), switching)
    assert.equal(page.composer.sendButton.disabled, disabled)
    assert.equal(page.composer.textarea.value, text)
  }
  const assertSend = async (voiceText, executor, selection, draftText) => {
    await attachedChat.send(voiceText)
    assert.equal(page.composer.textarea.value, draftText)
    assert.deepEqual(lastSend().executor, executor)
    if (selection) assert.deepEqual(lastSend(), { text: voiceText, sessionId: 'desktop', epoch: 'ep1', executor, selection })
    pressEnter(page)
    await tick()
    const typedBody = lastSend()
    assert.match(typedBody.clientMessageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    const { clientMessageId: _clientId, ...restTyped } = typedBody
    assert.deepEqual(restTyped, { text: draftText, sessionId: 'desktop', epoch: 'ep1', executor, selection: selection || glm })
  }
  typeText(page, '待发送手写稿')
  assert.equal(page.composer.sendButton.disabled, false)

  await chooseOption(select, modelValue(codex))
  assert.equal(page.modelSelector.getExecutor(), 'codex')
  assert.equal(page.composer.sendButton.disabled, false)
  await assertSend('语音 codex 测试', 'codex', codex, '待发送手写稿')

  // Switch back to Pi vendor 'glm': while switching, send is disabled & draft kept; after done, send is enabled.
  typeText(page, '切回 Pi 草稿')
  await chooseOption(select, modelValue(glm))
  assertSwitch(true, true, '切回 Pi 草稿')
  resolvePut()
  await tick(2)
  assertSwitch(false, false, '切回 Pi 草稿')
  assert.equal(page.modelSelector.getExecutor(), 'pi')
  assert.equal(calls.filter(c => c[0] === 'PUT' && c[1] === ROUTES_TEST.models).at(-1)[2].selection.provider, 'glm')

  // Failure during switch also unlocks send button and keeps draft.
  failNextPut = true
  await chooseOption(select, modelValue(ds))
  assert.equal(page.composer.sendButton.disabled, true)
  resolvePut()
  await tick()
  assertSwitch(false, false, '切回 Pi 草稿')

  await assertSend('语音 pi 测试', 'pi', null, '切回 Pi 草稿')
  assert.ok(sse.current)
  page.dispose()
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const waitingRows = el => el.children.filter(r => r?.classList?.contains('cf-companion-waiting'))
const stripState = ({ sendState: _s, ...rest }) => rest
const PHASE_TEXT = { sending: t('composer.sending'), accepted: t('companion.chat.waitingReply'), running: t('companion.presence.thinking') }
const deferred = () => {
  let resolve, reject
  return { promise: new Promise((res, rej) => { resolve = res; reject = rej }), resolve, reject }
}
const mulberry32 = seed => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}

async function setupPendingHarness({ messages = [], voiceEnabled = false } = {}) {
  const sse = createSseSpy(), sends = [], target = { sessionId: 'desktop', epoch: 'ep1' }
  let attachedChat = null
  const fetcher = routeFetcher({
    [ROUTES_TEST.chat]: () => jsonRes(chatSnapshot({ ...target, messages })),
    [ROUTES_TEST.chatSend]: body => {
      const gate = deferred()
      sends.push({ body, gate })
      return gate.promise
    },
    [ROUTES_TEST.chatReset]: () => {
      target.epoch = `ep${(Number(target.epoch.replace(/\D+/g, '')) || 1) + 1}`
      return jsonRes(chatSnapshot({ ...target, messages: [] }))
    },
  })
  const h = await installPageHarness({
    config: pageConfig({ voiceEnabled }), fetcher, EventSourceCtor: sse.Ctor,
    ...(voiceEnabled ? { voiceBundle: fakeVoiceBundle({ onChat: chat => { attachedChat = chat } }) } : {}),
  })
  await tick()
  return {
    ...h, sse, sends, target, messagesEl: h.byId.get('messages'), emptyEl: h.byId.get('cf-conv-empty'),
    getAttachedChat: () => attachedChat,
    pushSnap(overrides = {}) {
      if (overrides.sessionId) target.sessionId = overrides.sessionId
      if (overrides.epoch !== undefined) target.epoch = String(overrides.epoch)
      sse.push({ ...target, ...overrides })
    },
  }
}

function assertPageState(h, { raw = [], running = false, sending = false, expectIds, waits = [], draft, notice, ctx = '' }) {
  const rows = h.messagesEl.children
  const msgRows = rows.filter(r => !r?.classList?.contains('cf-companion-waiting'))
  const ids = msgRows.map(r => r?.dataset?.messageId)
  assert.deepEqual(h.page.chat.getMessages(), raw, `${ctx}: raw`)
  assert.equal(h.emptyEl.hidden, rows.length > 0, `${ctx}: empty`)
  assert.equal(h.messagesEl.hidden, rows.length === 0, `${ctx}: msgs`)
  assert.equal(h.byId.get('toast').textContent, '', `${ctx}: toast`)
  assert.equal(new Set(ids).size, ids.length, `${ctx}: dup id ${ids}`)
  if (expectIds) assert.deepEqual(ids, expectIds, `${ctx}: ids`)
  for (const row of msgRows) {
    if (!row?.classList?.contains('user')) continue
    const pending = waits.some(w => w.localId === row.dataset.messageId && w.phase === 'sending')
    assert.equal(row.classList.contains('is-pending'), pending, `${ctx}: pending`)
    assert.equal(row.getAttribute('aria-busy'), pending ? 'true' : null, `${ctx}: busy`)
    assert.equal(row.dataset.pending, pending ? 'true' : undefined, `${ctx}: data-pending`)
  }
  assert.equal(waitingRows(h.messagesEl).length, waits.length, `${ctx}: wait count`)
  for (const w of waits) {
    const row = rows[rows.findIndex(r => r?.dataset?.messageId === w.afterId && !r?.classList?.contains('cf-companion-waiting')) + 1]
    assert.ok(row?.classList?.contains('cf-companion-waiting'), `${ctx}: wait@${w.afterId}`)
    assert.equal(row.getAttribute('role'), 'status', `${ctx}: role`)
    assert.equal(row.dataset.phase, w.phase, `${ctx}: phase`)
    assert.equal(row.querySelector?.('.cf-companion-waiting-text')?.textContent || '', PHASE_TEXT[w.phase], `${ctx}: label`)
    if (w.node) assert.equal(row, w.node, `${ctx}: wait reused`)
  }
  if (draft !== undefined) assert.equal(h.page.composer.textarea.value, draft, `${ctx}: draft`)
  if (notice !== undefined) assert.match(h.page.composer.notice.textContent, notice, `${ctx}: notice`)
  assert.equal(h.page.composer.sendButton.hidden, running, `${ctx}: send hidden`)
  assert.equal(h.page.composer.sendButton.disabled, running || sending || !h.page.composer.textarea.value.trim(), `${ctx}: send disabled`)
  assert.equal(h.page.composer.stopButton.hidden, !running, `${ctx}: stop hidden`)
}

const assertDupSse = (h, snap) => {
  const before = h.messagesEl.children.slice(), phases = waitingRows(h.messagesEl).map(r => r.dataset.phase)
  h.pushSnap(snap)
  assert.deepEqual(h.messagesEl.children, before, 'dup SSE keeps nodes')
  assert.deepEqual(waitingRows(h.messagesEl).map(r => r.dataset.phase), phases, 'dup SSE keeps phases')
}

async function sendResolve(h, text, res) {
  if (text !== null) typeText(h.page, text)
  pressEnter(h.page)
  const req = h.sends.at(-1)
  if (res !== undefined) {
    req.gate.resolve(typeof res === 'function' ? res(req.body) : res)
    await tick()
  }
  return req
}

function hostFrame(ev, u, prev, replyId = 'f1') {
  const i = prev.findIndex(m => m.id === u.id)
  const put = row => (i >= 0 ? prev.with(i, row) : [...prev, row])
  if (ev === 'queued') return [false, put({ ...u, sendState: 'queued' }), null]
  if (ev === 'running' || ev === 'toolGap') return [true, put({ ...u, sendState: 'running' }), null]
  if (ev === 'whitespace') return [true, put({ ...u, sendState: 'running' }), { id: 'streaming', role: 'fish', text: '  ', streaming: true }]
  if (ev === 'chunk') return [true, put({ ...u, sendState: 'running' }), { id: 'streaming', role: 'fish', text: '首段', streaming: true }]
  if (ev === 'reply') return [false, [...put(u), { id: replyId, role: 'fish', text: '回', turnMessageId: u.id }], null]
  if (ev === 'stopped' || ev === 'error') return [false, put(u), null]
  return [false, prev.slice(), null]
}

test('首帧聊天样式包含等待提示与 reduced-motion 规则', () => {
  for (const re of [/\.cf-companion-waiting/, /\.message\.user\.is-pending/, /prefers-reduced-motion:\s*no-preference/, /prefers-reduced-motion:\s*reduce/, /cf-companion-spin/, /cf-companion-pulse/]) {
    assert.match(chatHead, re)
  }
})

test('pending-turn 笛卡尔交错与随机组合：21 组全排列 + 120 组种子 + 边界回归（含转正正式 ID 唯一）', async () => {
  const history = [
    { id: 'h1', role: 'user', text: '早安' },
    { id: 'h2', role: 'fish', text: '旧回', sourceRef: { sessionId: 'desktop', seq: 1 } },
  ]
  const seqByOutcome = {
    reply: ['queued', 'running', 'whitespace', 'chunk', 'toolGap', 'reply'],
    fast: ['reply'],
    stop: ['queued', 'running', 'stopped'],
    err: ['queued', 'running', 'error', 'clearError'],
    errNoRow: ['errorNoRow', 'clearError'],
    reject: ['queued'],
    acceptedFalse: ['queued'],
    mismatch: ['queued'],
  }
  const cases = []
  for (const outcome of ['reply', 'fast', 'stop', 'err', 'errNoRow']) {
    const events = seqByOutcome[outcome]
    for (let pos = 0; pos <= events.length; pos++) {
      cases.push({ label: `${outcome}@${pos}`, draft0: '  早安  ', outcome, pos, editMode: 'none', foreign: 'none', life: 'none', viaBtn: false, history, checkNodes: true })
    }
  }
  const texts = ['早安', '  空格稿  ', '你好']
  const outcomes = ['reply', 'stop', 'err', 'errNoRow', 'reject', 'acceptedFalse', 'mismatch']
  const editModes = ['none', 'clear', 'replace', 'same', 'chip']
  const foreigns = ['none', 'voice', 'sameTextStream', 'deliver', 'report', 'foreignErr']
  const lifecycles = ['none', 'reset', 'switch']
  for (let seed = 1; seed <= 120; seed++) {
    const rand = mulberry32(seed)
    const pick = list => list[Math.floor(rand() * list.length)]
    const outcome = pick(outcomes)
    const draft0 = pick(texts)
    cases.push({
      label: `seed=${seed}`,
      draft0,
      outcome,
      pos: Math.floor(rand() * (seqByOutcome[outcome].length + 1)),
      editMode: pick(editModes),
      foreign: pick(foreigns),
      life: pick(lifecycles),
      viaBtn: rand() < 0.4,
      voiceFail: rand() < 0.5,
      history: rand() < 0.5 ? history : [],
      checkNodes: false,
    })
  }
  for (const c of cases) {
    const baseEvents = seqByOutcome[c.outcome]
    const seq = [...baseEvents.slice(0, c.pos), 'http', ...baseEvents.slice(c.pos)]
    const h = await setupPendingHarness({ messages: c.history, voiceEnabled: true })
    const initNodes = c.history.map((_, i) => h.messagesEl.children[i])
    let req = null
    let sending = true
    try {
      typeText(h.page, c.draft0)
      if (c.viaBtn) h.page.composer.sendButton.click()
      else pressEnter(h.page)
      req = h.sends.at(-1)
      assert.match(req.body.clientMessageId, UUID_RE)
      const [userNode, waitNode] = h.messagesEl.children.slice(c.history.length)
      const localId = userNode.dataset.messageId
      assertPageState(h, {
        raw: c.history, sending: true, draft: c.draft0, ctx: `${c.label}:submit`,
        expectIds: [...c.history.map(m => m.id), localId],
        waits: [{ afterId: localId, localId, phase: 'sending', node: waitNode }],
      })
      const u = { id: 'u1', role: 'user', text: c.draft0.trim(), clientMessageId: req.body.clientMessageId }
      let raw = c.history.slice(), stream = null, running = false, calls = 1
      let accepted = false, visible = false, exited = false, failed = false, msgId = '', edited = false, draft = c.draft0
      if (c.foreign === 'voice') {
        const vp = h.getAttachedChat().send('语音并发')
        const vr = h.sends.at(-1)
        assert.equal(vr.body.clientMessageId, undefined)
        vr.gate.resolve(c.voiceFail ? jsonRes({ ok: false, message: '语音错' }, 503) : acceptedRes(vr.body, 'v1'))
        await vp.catch(() => {})
        calls += 1
      } else if (c.foreign === 'sameTextStream') {
        const fu = { id: 'fu1', role: 'user', text: u.text, clientMessageId: crypto.randomUUID(), sendState: 'running' }
        h.pushSnap({ running: true, messages: [...raw, fu, { id: 'streaming', role: 'fish', text: '他流', streaming: true }] })
        raw = [...raw, stripState(fu), { id: 'ff1', role: 'fish', text: '他回', turnMessageId: 'fu1' }]
        h.pushSnap({ running: false, messages: raw })
      } else if (c.foreign === 'report') {
        raw = [...raw, { id: 'r1', role: 'fish', text: '汇报' }]
        h.pushSnap({ running: false, messages: raw })
      } else if (c.foreign === 'foreignErr') {
        h.pushSnap({ running: false, status: { phase: 'ready', error: { message: '他错', messageId: 'other' } }, messages: raw })
      } else if (c.foreign === 'deliver') {
        h.pushSnap({ running: true, messages: [...raw, { id: 'streaming', role: 'fish', text: '旁白', streaming: true }] })
        h.pushSnap({ running: false, messages: raw })
      }
      if (c.life === 'none') {
        const rejectRes = {
          reject: jsonRes({ ok: false, error: 'RATE_LIMIT', code: 'RATE_LIMIT', message: '请求太快' }, 429),
          acceptedFalse: jsonRes({ ok: true, accepted: false, message: '未受理' }, 200),
          mismatch: jsonRes({ ok: true, accepted: true, messageId: 'u1', sessionId: 'desktop', epoch: 'ep9' }, 202),
        }
        for (const ev of seq) {
          if (ev === 'http') {
            req.gate.resolve(rejectRes[c.outcome] ?? acceptedRes(req.body, 'u1'))
            await tick()
            sending = false
            if (c.outcome in rejectRes) {
              exited = true
              failed = true
            } else {
              msgId = 'u1'
              if (failed) exited = true
              else if (!exited) accepted = true
              if (!edited && !failed) draft = ''
            }
          } else {
            if (c.outcome in rejectRes) continue
            if (ev !== 'clearError') [running, raw, stream] = hostFrame(ev, u, raw)
            if (ev !== 'clearError' && ev !== 'errorNoRow') visible = true
            if (ev === 'error' || ev === 'errorNoRow') failed = true
            if (['chunk', 'stopped', 'reply', 'error'].includes(ev) || (ev === 'errorNoRow' && (msgId || visible))) exited = true
            const err = ev === 'error' || ev === 'errorNoRow' ? { message: ev === 'error' ? '超时' : '提前失败', messageId: 'u1' } : null
            const live = stream ? [...raw, stream] : raw
            h.pushSnap({ running, status: { phase: 'ready', error: err }, messages: live })
            assertDupSse(h, { running, status: { phase: 'ready', error: err }, messages: live })
            if ((ev === 'error' || ev === 'errorNoRow') && msgId && !edited) draft = c.draft0
          }
          if (ev === 'http' && c.editMode !== 'none' && !edited) {
            edited = true
            if (c.editMode === 'clear') draft = ''
            else if (c.editMode === 'replace') draft = '改稿'
            else if (c.editMode === 'chip') draft = '建议'
            if (c.editMode === 'same') typeText(h.page, `${draft}x`)
            if (c.editMode === 'chip') {
              h.chip.dataset.suggest = '建议'
              h.chip.click()
            } else typeText(h.page, draft)
          }
          const live = stream ? [...raw, stream] : raw
          const phase = exited ? null : visible ? (raw.find(m => m.id === 'u1')?.sendState === 'running' ? 'running' : 'accepted') : (accepted ? 'accepted' : 'sending')
          const expectNotice = edited || sending ? undefined
            : c.outcome === 'reject' ? /请求太快/
              : c.outcome === 'acceptedFalse' ? /未受理/
                : failed && msgId ? /超时|提前失败/ : undefined
          assertPageState(h, {
            raw: live, running, sending, draft, ctx: `${c.label}:${ev}`,
            expectIds: [...live.map(m => m.id), ...(!exited && !visible ? [localId] : [])],
            waits: exited ? [] : [{ afterId: visible ? 'u1' : localId, localId, phase, node: waitNode }],
            notice: expectNotice,
          })
          if (c.checkNodes) {
            assert.deepEqual(h.messagesEl.children.slice(0, initNodes.length), initNodes)
            if (visible) assert.equal(h.messagesEl.children[initNodes.length], userNode, `${c.label}: user reused`)
          }
        }
        // Counterexample regression: after streaming->final promotion (f1/ff1), a 2nd streaming row must have a unique formal dataset.messageId.
        if (c.outcome === 'reply' || c.outcome === 'fast' || c.foreign === 'sameTextStream') {
          const live = [...raw, { id: 'streaming', role: 'fish', text: '二段流', streaming: true }]
          h.pushSnap({ running: true, messages: live })
          assertPageState(h, { raw: live, running: true, sending, draft, ctx: `${c.label}:2nd-stream` })
        }
      } else {
        if (c.life === 'reset') await h.page.chat.reset()
        else h.pushSnap({ sessionId: 'other', epoch: 'ep2', running: false, messages: [] })
        assert.equal(h.messagesEl.children.length, 0, c.label)
        typeText(h.page, '新会话草稿')
        req.gate.resolve(acceptedRes(req.body, 'u1'))
        await tick()
        sending = false
        assertPageState(h, { raw: [], expectIds: [], waits: [], draft: '新会话草稿', ctx: `${c.label}:${c.life}` })
      }
      assert.equal(h.sends.length, calls, `${c.label}: no auto-resend`)
    } catch (error) {
      throw new Error(`case=${JSON.stringify({ label: c.label, outcome: c.outcome, pos: c.pos, editMode: c.editMode, foreign: c.foreign, life: c.life, viaBtn: c.viaBtn, seq })}\n${error.message}`, { cause: error })
    } finally {
      h.page.dispose()
      if (sending && req) req.gate.resolve(acceptedRes(req.body, 'u1'))
      await tick()
      assert.equal(h.sse.current.closed, true)
    }
  }
  assert.equal(cases.length, 141)

  // Multi-turn & legacy edge cases: acceptNoId, edit-after-202 before error, foreign/ep2 error, double-send same text, nonRunningChunk.
  const h = await setupPendingHarness({ messages: history, voiceEnabled: true })
  const rNoId = await sendResolve(h, '重试', jsonRes({ ok: true, accepted: true, sessionId: 'desktop', epoch: 'ep1' }, 202))
  const baseDone = [...history, { id: 'u-n', role: 'user', text: '重试', clientMessageId: rNoId.body.clientMessageId }, { id: 'f-n', role: 'fish', text: '回', turnMessageId: 'u-n' }]
  h.pushSnap({ messages: baseDone })
  assertPageState(h, { raw: baseDone, expectIds: ['h1', 'h2', 'u-n', 'f-n'], waits: [], draft: '' })
  for (const [init, edit, expected, id] of [
    ['旧稿', () => typeText(h.page, ''), '', 'e1'],
    ['二', () => typeText(h.page, '新草稿'), '新草稿', 'e2'],
    ['三', () => { typeText(h.page, '三x'); typeText(h.page, '三') }, '三', 'e3'],
    ['四', () => { h.chip.dataset.suggest = '建议'; h.chip.click() }, '建议', 'e4'],
  ]) {
    await sendResolve(h, init, body => acceptedRes(body, id))
    edit()
    h.pushSnap({ status: { phase: 'ready', error: { message: '旧错', messageId: id } }, messages: baseDone })
    assert.equal(h.page.composer.textarea.value, expected)
  }
  await sendResolve(h, '五', body => acceptedRes(body, 'm5'))
  for (const [epoch, messageId] of [['ep1', 'voice-99'], ['ep2', 'm5'], ['ep2', 'm5']]) {
    h.pushSnap({ epoch, status: { phase: 'ready', error: { message: '隔离错', messageId } }, messages: baseDone })
    assert.equal(h.page.composer.textarea.value, '')
  }
  const reqA = await sendResolve(h, '早安', body => acceptedRes(body, 'u-a'))
  const uA = { id: 'u-a', role: 'user', text: '早安', clientMessageId: reqA.body.clientMessageId, sendState: 'queued' }
  const report = { id: 'r1', role: 'fish', text: '汇报' }
  h.pushSnap({ running: true, messages: [...baseDone, uA, { id: 'streaming', role: 'fish', text: '旁白', streaming: true }] })
  assert.equal(waitingRows(h.messagesEl)[0].dataset.phase, 'accepted')
  h.pushSnap({ running: false, messages: [...baseDone, uA, report] })
  const reqB = await sendResolve(h, '早安')
  assert.notEqual(reqB.body.clientMessageId, reqA.body.clientMessageId)
  h.pushSnap({ running: false, messages: [...baseDone, { ...uA, sendState: 'running' }, report, { id: 'streaming', role: 'fish', text: '闲流', streaming: true }] })
  assert.deepEqual(waitingRows(h.messagesEl).map(r => r.dataset.phase), ['running', 'sending'])
  reqB.gate.resolve(acceptedRes(reqB.body, 'u-b'))
  await tick()
  const doneBoth = [...baseDone, stripState(uA), { id: 'f-a', role: 'fish', text: '回A', turnMessageId: 'u-a' }, report, { id: 'u-b', role: 'user', text: '早安', clientMessageId: reqB.body.clientMessageId }, { id: 'f-b', role: 'fish', text: '回B', turnMessageId: 'u-b' }]
  h.pushSnap({ running: false, messages: doneBoth })
  assertPageState(h, { raw: doneBoth, expectIds: ['h1', 'h2', 'u-n', 'f-n', 'u-a', 'f-a', 'r1', 'u-b', 'f-b'], waits: [], draft: '' })
  const late = await sendResolve(h, '销毁前')
  h.page.dispose()
  late.gate.resolve(acceptedRes(late.body, 'late'))
  await tick()
  assert.equal(h.sse.current.closed, true)
  assert.equal(h.page.composer.textarea.value, '销毁前')
})

function createFakeTimers() {
  let seq = 1
  const records = []
  return {
    records,
    setTimeout(fn, ms) {
      const rec = { id: seq++, fn, ms, cleared: false, fired: false }
      records.push(rec)
      return rec
    },
    clearTimeout(rec) {
      if (rec && typeof rec === 'object') rec.cleared = true
    },
    fire(rec) {
      if (!rec || rec.cleared || rec.fired) return false
      rec.fired = true
      rec.fn()
      return true
    },
    active(ms) {
      return records.filter(rec => !rec.cleared && !rec.fired && (ms === undefined || rec.ms === ms))
    },
  }
}

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: key => { store.delete(key) },
  }
}

test('toast 与 jumpHighlightTimer 互不干扰（固定种子属性回归）', async () => {
  const rand = mulberry32(0x6b6101)
  const pick = list => list[Math.floor(rand() * list.length)]
  for (let i = 0; i < 40; i++) {
    const timers = createFakeTimers()
    const useTrigger = rand() < 0.5
    const toastCount = 1 + Math.floor(rand() * 4)
    const fireToastFirst = rand() < 0.5
    const disposeMidway = rand() < 0.35
    const targetMsg = useTrigger
      ? { id: 'f-jump', role: 'fish', text: '提醒回复', turnMessageId: 'u-trig' }
      : { id: 'u-jump', role: 'user', text: '触发消息' }
    const payload = {
      sessionId: 'desktop',
      epoch: 'ep1',
      at: Date.now(),
      ...(useTrigger ? { triggerMessageId: 'u-trig' } : { targetMessageId: 'u-jump' }),
    }
    const storage = createMemoryStorage({ 'cf.scheduledTasks.jumpTurn': JSON.stringify(payload) })
    const harness = await installPageHarness({
      config: pageConfig(),
      fetcher: routeFetcher({
        [ROUTES_TEST.chat]: () => jsonRes(chatSnapshot({ running: true, messages: [targetMsg] })),
        [ROUTES_TEST.chatStop]: () => jsonRes({ ok: false, message: '停止失败' }, 500),
      }),
      EventSourceCtor: noopSSE,
      sessionStorage: storage,
      timers,
    })
    await tick(2)

    const targetRow = harness.byId.get('messages').children[0]
    assert.ok(targetRow?.classList?.contains('is-jump-highlight'), `case=${i}: highlight applied`)
    const jumpTimers = timers.active(2400)
    assert.equal(jumpTimers.length, 1, `case=${i}: single jump timer`)
    const jumpTimer = jumpTimers[0]
    assert.equal(timers.active(2600).length, 0, `case=${i}: no toast timer initially`)

    // Repeated toasts (via feedFish without stateBridge or stopButton failure) must replace toastTimer only.
    for (let k = 0; k < toastCount; k++) {
      const mode = pick(['feedUnavailable', 'stopFail'])
      if (mode === 'feedUnavailable') {
        await harness.page.feedFish()
      } else {
        harness.page.composer.stopButton.click()
        await tick(2)
      }
      assert.equal(jumpTimer.cleared, false, `case=${i}, toast=${k}: toast must not clear jumpHighlightTimer`)
      assert.equal(targetRow.classList.contains('is-jump-highlight'), true, `case=${i}, toast=${k}: highlight intact`)
      assert.equal(timers.active(2600).length, 1, `case=${i}, toast=${k}: exactly one live toast timer`)
      assert.equal(harness.byId.get('toast').classList.contains('show'), true)
    }

    const latestToastTimer = timers.active(2600)[0]
    if (disposeMidway) {
      const totalBefore = timers.records.length
      harness.page.dispose()
      assert.equal(jumpTimer.cleared, true, `case=${i}: dispose clears jump timer`)
      assert.equal(latestToastTimer.cleared, true, `case=${i}: dispose clears toast timer`)
      await harness.page.feedFish()
      assert.equal(timers.records.length, totalBefore, `case=${i}: disposed toast starts no timer`)
      continue
    }

    if (fireToastFirst) {
      assert.equal(timers.fire(latestToastTimer), true)
      assert.equal(harness.byId.get('toast').classList.contains('show'), false)
      assert.equal(targetRow.classList.contains('is-jump-highlight'), true, `case=${i}: toast expiry keeps highlight`)
      assert.equal(timers.fire(jumpTimer), true)
      assert.equal(targetRow.classList.contains('is-jump-highlight'), false, `case=${i}: jump timer clears highlight`)
    } else {
      assert.equal(timers.fire(jumpTimer), true)
      assert.equal(targetRow.classList.contains('is-jump-highlight'), false, `case=${i}: jump timer clears highlight`)
      assert.equal(harness.byId.get('toast').classList.contains('show'), true, `case=${i}: highlight expiry keeps toast`)
      assert.equal(timers.fire(latestToastTimer), true)
      assert.equal(harness.byId.get('toast').classList.contains('show'), false)
    }
    harness.page.dispose()
  }
})

test('feedFish/hydrateState 在 dispose 后零 DOM/请求/定时器副作用并保持 204/409 语义（固定种子属性回归）', async () => {
  const rand = mulberry32(0x6b6102)
  const pick = list => list[Math.floor(rand() * list.length)]
  const domSnapshot = byId => ({
    balance: byId.get('top-balance').textContent,
    emptyTitle: byId.get('cf-companion-empty-title').textContent,
    toast: byId.get('toast').textContent,
    toastShow: byId.get('toast').classList.contains('show'),
    feedDisabled: byId.get('feed-button').disabled,
  })
  const statePayload = (kind, gen = 1) => {
    if (kind === 'http500') return jsonRes({ ok: false }, 500)
    if (kind === 'okEmpty') return jsonRes({})
    if (kind === 'okLow') return jsonRes({ generation: gen, state: { name: '小胖', balance: 8, ledger: [] } })
    return jsonRes({ generation: gen, state: { name: '小鲸鱼', balance: 200, ledger: [] } })
  }
  const putPayload = kind => {
    if (kind === '204') return jsonRes(null, 204)
    if (kind === '409') return jsonRes({ ok: false, error: { code: 'STALE_TARGET' } }, 409)
    return jsonRes({ ok: false, error: { code: 'WRITE_FAIL' } }, 500)
  }

  const cases = [
    // Explicit deterministic coverage of every dispose point and server outcome.
    { disposePoint: 'duringGet', preload: false, getOutcome: 'okState', putOutcome: '204', conflictOutcome: 'okState' },
    { disposePoint: 'duringPut', preload: true, getOutcome: 'okState', putOutcome: '204', conflictOutcome: 'okState' },
    { disposePoint: 'duringPut', preload: true, getOutcome: 'okState', putOutcome: '409', conflictOutcome: 'okState' },
    { disposePoint: 'duringPut', preload: true, getOutcome: 'okState', putOutcome: '500', conflictOutcome: 'okState' },
    { disposePoint: 'duringPut', preload: true, getOutcome: 'okState', putOutcome: 'reject', conflictOutcome: 'okState' },
    { disposePoint: 'duringConflictGet', preload: true, getOutcome: 'okState', putOutcome: '409', conflictOutcome: 'okState' },
    { disposePoint: 'duringConflictGet', preload: true, getOutcome: 'okState', putOutcome: '409', conflictOutcome: 'http500' },
    { disposePoint: 'beforeCall', preload: true, getOutcome: 'okState', putOutcome: '204', conflictOutcome: 'okState' },
    { disposePoint: 'none', preload: true, getOutcome: 'okState', putOutcome: '204', conflictOutcome: 'okState' },
    { disposePoint: 'none', preload: true, getOutcome: 'okState', putOutcome: '409', conflictOutcome: 'okState' },
  ]
  for (let i = 0; i < 70; i++) {
    const disposePoint = pick(['none', 'beforeCall', 'duringGet', 'duringPut', 'duringConflictGet'])
    const putOutcome = disposePoint === 'duringConflictGet' ? '409' : pick(['204', '409', '500', 'reject'])
    cases.push({
      disposePoint,
      preload: disposePoint === 'duringGet' ? false : (disposePoint === 'duringPut' || disposePoint === 'duringConflictGet' ? true : rand() < 0.7),
      getOutcome: disposePoint === 'duringGet' ? pick(['okState', 'okEmpty', 'okLow', 'http500', 'reject']) : 'okState',
      putOutcome,
      conflictOutcome: pick(['okState', 'http500', 'reject']),
    })
  }

  for (const [idx, c] of cases.entries()) {
    const timers = createFakeTimers()
    const requests = []
    let diskGen = 1
    let diskBalance = 200
    let putCount = 0
    let mountGetGate = null
    let feedGetGate = null
    let putGate = null
    let conflictGetGate = null
    let stateGetCalls = 0
    const fetcher = async (url, init = {}) => {
      const method = init.method || 'GET'
      const body = parseBody(init)
      requests.push([method, url, body])
      if (url === ROUTES_TEST.chat) return jsonRes(chatSnapshot({ epoch: 'e1' }))
      if (url !== ROUTES_TEST.state) return jsonRes({ ok: true })
      if (method === 'GET') {
        stateGetCalls += 1
        if (stateGetCalls === 1) {
          if (c.preload) return jsonRes({ generation: 1, state: { name: '小鲸鱼', balance: 200, ledger: [] } })
          mountGetGate = deferred()
          return mountGetGate.promise
        }
        if (c.disposePoint === 'duringGet' && !feedGetGate) {
          feedGetGate = deferred()
          return feedGetGate.promise
        }
        if (c.disposePoint === 'duringConflictGet' && !conflictGetGate) {
          conflictGetGate = deferred()
          return conflictGetGate.promise
        }
        if (c.conflictOutcome === 'reject') throw new Error('conflict read failed')
        if (c.conflictOutcome === 'okState') return jsonRes({ generation: 3, state: { name: '重读鱼', balance: 180, ledger: [] } })
        return statePayload(c.conflictOutcome, 3)
      }
      putCount += 1
      if (c.disposePoint === 'duringPut' || c.disposePoint === 'duringConflictGet') {
        putGate = deferred()
        return putGate.promise
      }
      if (c.putOutcome === 'reject') throw new Error('put failed')
      if (c.putOutcome === '204') {
        diskGen += 1
        diskBalance = body.state.balance
      }
      return putPayload(c.putOutcome)
    }

    const harness = await installPageHarness({
      config: pageConfig({ stateBridge: { endpoint: ROUTES_TEST.state } }),
      fetcher,
      EventSourceCtor: noopSSE,
      timers,
    })
    await tick(2)

    const settle = (gate, kind, gen) => {
      if (!gate) return
      if (kind === 'reject') gate.reject(new Error('network fail'))
      else gate.resolve(kind === '204' || kind === '409' || kind === '500' ? putPayload(kind) : statePayload(kind, gen))
    }
    const assertFrozenAfterDispose = async label => {
      const reqsAtDispose = requests.length
      const timersAtDispose = timers.records.length
      const domAtDispose = domSnapshot(harness.byId)
      harness.page.dispose()
      settle(mountGetGate, 'okState', 1)
      settle(feedGetGate, c.getOutcome, 1)
      settle(putGate, c.putOutcome, 2)
      settle(conflictGetGate, c.conflictOutcome, 3)
      await tick(4)
      await harness.page.feedFish()
      await harness.page.hydrateState()
      harness.byId.get('feed-button').click()
      await tick(4)
      assert.equal(requests.length, reqsAtDispose, `${label}: no new requests after dispose`)
      assert.equal(timers.records.length, timersAtDispose, `${label}: no new timers after dispose`)
      assert.deepEqual(domSnapshot(harness.byId), domAtDispose, `${label}: no DOM mutation after dispose`)
    }

    if (c.disposePoint === 'beforeCall') {
      await assertFrozenAfterDispose(`case=${idx}:beforeCall`)
      assert.equal(putCount, 0)
      continue
    }

    if (c.disposePoint === 'duringGet') {
      // Mount GET fails first so stateLoaded stays false, then feedFish starts the deferred GET.
      mountGetGate.resolve(jsonRes({ ok: false }, 500))
      await tick(2)
      const feedPromise = harness.page.feedFish()
      await tick()
      assert.ok(feedGetGate, `case=${idx}: feed GET started`)
      assert.equal(putCount, 0)
      await assertFrozenAfterDispose(`case=${idx}:duringGet`)
      await feedPromise
      assert.equal(putCount, 0, `case=${idx}: no PUT started after dispose during GET`)
      continue
    }

    if (c.disposePoint === 'duringPut') {
      const feedPromise = harness.page.feedFish()
      await tick()
      assert.ok(putGate, `case=${idx}: PUT started`)
      assert.equal(putCount, 1)
      await assertFrozenAfterDispose(`case=${idx}:duringPut:${c.putOutcome}`)
      await feedPromise
      assert.equal(putCount, 1, `case=${idx}: already-sent PUT neither retried nor double-charged`)
      continue
    }

    if (c.disposePoint === 'duringConflictGet') {
      const feedPromise = harness.page.feedFish()
      await tick()
      assert.ok(putGate)
      putGate.resolve(putPayload('409'))
      await tick(2)
      assert.ok(conflictGetGate, `case=${idx}: conflict re-read GET started`)
      await assertFrozenAfterDispose(`case=${idx}:duringConflictGet:${c.conflictOutcome}`)
      await feedPromise
      assert.equal(putCount, 1, `case=${idx}: conflict never retries PUT`)
      continue
    }

    // Non-disposed control: preserve exact 204 / 409 / error semantics.
    if (!c.preload && mountGetGate) {
      mountGetGate.resolve(jsonRes({ generation: 1, state: { name: '小鲸鱼', balance: 200, ledger: [] } }))
      await tick(2)
    }
    await harness.page.feedFish()
    if (c.putOutcome === '204') {
      assert.equal(putCount, 1)
      assert.equal(diskGen, 2)
      assert.equal(diskBalance, 188)
      assert.equal(harness.byId.get('top-balance').textContent, '188')
      assert.equal(harness.byId.get('toast').textContent, t('companion.pet.feedDone'))
    } else if (c.putOutcome === '409') {
      assert.equal(putCount, 1, `case=${idx}: 409 never auto-retries PUT`)
      assert.equal(harness.byId.get('toast').textContent, t('companion.pet.feedConflict'))
      if (c.conflictOutcome === 'okState') assert.equal(harness.byId.get('top-balance').textContent, '180')
    } else {
      assert.equal(putCount, 1)
      assert.equal(harness.byId.get('top-balance').textContent, '200')
      assert.equal(harness.byId.get('toast').classList.contains('show'), true)
    }
    harness.page.dispose()
  }
})

test('陪伴聊天个人头像：SSR、实时刷新、连续独立消息、ETag/304、反例回归与销毁清理', async () => {
  const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const FISH = 'data:image/png;base64,fish', SVG_BAD = 'data:image/svg+xml;base64,PHN2Zz4=', PREFS = '/desktop/preferences'
  const mediaOf = row => row.children.find(c => c.classList?.contains('msg-avatar'))?.firstChild ?? null
  const userRows = el => el.children.filter(r => r.classList?.contains('user'))
  const fishRows = el => el.children.filter(r => r.dataset?.speaker === 'main')
  const prefRes = (status, etag, ownerAvatar) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: k => (k.toLowerCase() === 'etag' ? etag : null) },
    json: async () => (status === 304 ? null : { ok: true, preferences: { preventIdleSleep: true, ownerAvatar } }),
  })
  const assertAvatars = (el, roles, owner, ctx) => {
    assert.equal(el.children.length, roles.length, `${ctx}: len`)
    roles.forEach((role, i) => {
      const row = el.children[i], media = mediaOf(row)
      if (role === 'fish') {
        assert.equal(row.classList.contains('is-continued'), false, `${ctx}[${i}]: fish cont`)
        assert.equal(media?.src, FISH, `${ctx}[${i}]: fish src`)
      } else if (i > 0 && roles[i - 1] === 'user') assert.equal(media, null, `${ctx}[${i}]: user cont`)
      else {
        assert.equal(media?.tagName, owner ? 'IMG' : 'SVG', `${ctx}[${i}]: user tag`)
        if (owner) assert.equal(media?.src, owner, `${ctx}[${i}]: user src`)
      }
    })
  }
  const initMsgs = [{ id: 'u1', role: 'user', text: 'first' }, { id: 'f1', role: 'fish', text: 'reply' }, { id: 'u2', role: 'user', text: 'second' }]
  const sse = createSseSpy(), calls = [], pending = []
  let mode = 'auto', serverAvatar = PNG_B, serverEtag = '"v2"'
  const fetcher = async (url, init = {}) => {
    const inm = init.headers?.['if-none-match'] ?? null
    calls.push([url, inm])
    if (url === ROUTES_TEST.chat) return jsonRes(chatSnapshot({ messages: initMsgs }))
    if (url !== PREFS) return jsonRes({ ok: true })
    if (mode === 'defer') { const gate = deferred(); pending.push({ gate, inm }); return gate.promise }
    return inm && inm === serverEtag ? prefRes(304, serverEtag) : prefRes(200, serverEtag, serverAvatar)
  }
  const prefCalls = () => calls.filter(([u]) => u === PREFS)
  const mount = async assets => {
    const h = await installPageHarness({ config: pageConfig({ assets, routes: { ...ROUTES_TEST, preferences: PREFS } }), fetcher, EventSourceCtor: sse.Ctor })
    await tick(3)
    return h
  }

  const h = await mount({ avatar: FISH, ownerAvatar: null })
  const el = h.byId.get('messages')
  assert.equal(prefCalls().length, 0)
  assertAvatars(el, ['user', 'fish', 'user'], '', 'ssr-null')

  const SEED = 0x61766174, rand = mulberry32(SEED)
  const pick = list => list[Math.floor(rand() * list.length)]
  const validOf = v => (v === PNG_A || v === PNG_B ? v : '')
  let raw = initMsgs.slice(), owner = '', etag = '', seq = 0, inFlight = 0, msgSeq = 3
  const inflight = [], trace = []
  const push = next => { raw = next; sse.push({ running: false, messages: raw }) }
  const startPref = async (trigger, label) => {
    const n0 = prefCalls().length
    const dedup = trigger !== 'cf-preferences-changed' && inFlight !== 0 && inFlight === seq
    if (trigger === 'focus') h.win.emit('focus')
    else if (trigger === 'vis') { h.doc.hidden = false; h.doc.dispatchEvent({ type: 'visibilitychange' }) }
    else h.doc.dispatchEvent({ type: 'cf-preferences-changed' })
    await tick()
    if (dedup) return assert.equal(prefCalls().length, n0, `${label}: dedup`)
    assert.equal(prefCalls().length, n0 + 1, `${label}: sent`)
    const req = pending.at(-1)
    assert.equal(req.inm, etag || null, `${label}: inm`)
    inFlight = ++seq
    inflight.push({ ...req, seq })
  }
  const settle = async (req, status, nextEtag, avatar) => {
    req.gate.resolve(prefRes(status, nextEtag, avatar))
    await tick(2)
    if (inFlight === req.seq) inFlight = 0
    if (req.seq === seq && status === 200) { etag = nextEtag; owner = validOf(avatar) }
  }
  const emitLocal = (detail, valid, label) => {
    const prevFish = fishRows(el).map(mediaOf), prevUser = userRows(el).map(mediaOf)
    h.doc.dispatchEvent({ type: 'cf-owner-avatar-changed', detail })
    assert.deepEqual(fishRows(el).map(mediaOf), prevFish, `${label}: fish untouched`)
    if (!valid) return assert.deepEqual(userRows(el).map(mediaOf), prevUser, `${label}: invalid noop`)
    const next = validOf(detail.ownerAvatar)
    seq += 1
    etag = ''
    if (next === owner) assert.deepEqual(userRows(el).map(mediaOf), prevUser, `${label}: same reuse`)
    owner = next
  }

  try {
    h.doc.dispatchEvent({ type: 'cf-preferences-changed' }); await tick(3)
    owner = PNG_B; etag = '"v2"'
    const before304 = userRows(el).map(mediaOf), nVis = prefCalls().length
    h.doc.hidden = true; h.doc.dispatchEvent({ type: 'visibilitychange' }); await tick()
    assert.equal(prefCalls().length, nVis)
    h.win.emit('focus'); await tick(3)
    assert.equal(prefCalls().at(-1)[1], '"v2"')
    assert.deepEqual(userRows(el).map(mediaOf), before304)

    mode = 'defer'
    // Deterministic A/B prefix (bypass dedup, same-value block, invalid no-side-effect & ETag keep) + seeded ops.
    const ops = [
      ['focus'], ['vis'], ['pref'], ['settle', -1, PNG_A, '"vp"'], ['settle', 0, PNG_B, '"vold"'],
      ['focus'], ['local', PNG_A], ['settle', 0, PNG_B, '"vsame"'],
      ['focus'], ['invalid', { ownerAvatar: SVG_BAD }], ['invalid', {}], ['invalid', Object.create({ ownerAvatar: PNG_B })], ['invalid', null],
      ['settle', 0, PNG_B, '"vkept"'], ['invalid', { ownerAvatar: SVG_BAD }], ['focus'], ['local', null], ['settle', 0, PNG_A, '"vreset"'],
      ...Array.from({ length: 48 }, () => [pick(['fishPair', 'userPair', 'remove', 'stream', 'local', 'invalid', 'pref', 'focus', 'settle'])]),
    ]
    for (let i = 0; i < ops.length; i++) {
      const [op, a, b, c] = ops[i], label = `${i}:${op}`
      trace.push(label)
      if (op === 'fishPair') push([...raw, { id: `f${msgSeq++}`, role: 'fish', text: 'a' }, { id: `f${msgSeq++}`, role: 'fish', text: 'b' }])
      else if (op === 'userPair') push([...raw, { id: `u${msgSeq++}`, role: 'user', text: 'a' }, { id: `u${msgSeq++}`, role: 'user', text: 'b' }])
      else if (op === 'remove' && raw.length > 1) push(raw.filter((_, j) => j !== Math.floor(rand() * raw.length)))
      else if (op === 'stream') {
        const prevFish = fishRows(el).map(mediaOf)
        sse.push({ running: true, messages: [...raw, { id: 'streaming', role: 'fish', text: '流', streaming: true }] })
        const streamRow = el.children.at(-1), streamMedia = mediaOf(streamRow)
        emitLocal({ ownerAvatar: pick([PNG_A, PNG_B, null, '']) }, true, label)
        assert.equal(mediaOf(streamRow), streamMedia)
        assert.deepEqual(fishRows(el).slice(0, -1).map(mediaOf), prevFish)
        push([...raw, { id: `f${msgSeq++}`, role: 'fish', text: '定' }])
      } else if (op === 'local') emitLocal({ ownerAvatar: a === undefined ? pick([PNG_A, PNG_B, null, '']) : a }, true, label)
      else if (op === 'invalid') emitLocal(a !== undefined ? a : pick([{ ownerAvatar: SVG_BAD }, {}, Object.create({ ownerAvatar: PNG_B }), null]), false, label)
      else if (op === 'pref' || op === 'focus' || op === 'vis') await startPref(op === 'pref' ? 'cf-preferences-changed' : op, label)
      else if (op === 'settle' && a !== undefined) await settle(a < 0 ? inflight.pop() : inflight.shift(), 200, c, b)
      else if (inflight.length) {
        const req = inflight.splice(Math.floor(rand() * inflight.length), 1)[0]
        await settle(req, pick([200, 200, 304]), pick([`"g${i}"`, '']), pick([PNG_A, PNG_B, null, 'https://evil.example/x.png']))
      }
      assertAvatars(el, raw.map(m => m.role), owner, label)
    }
    while (inflight.length) await settle(inflight.pop(), 200, '"end"', PNG_A)
    assertAvatars(el, raw.map(m => m.role), owner, 'drained')
  } catch (error) {
    throw new Error(`seed=0x${SEED.toString(16)} owner=${owner || 'default'} trace=${JSON.stringify(trace.slice(-12))}\n${error.message}`, { cause: error })
  }

  mode = 'defer'
  h.doc.dispatchEvent({ type: 'cf-preferences-changed' }); await tick()
  const late = pending.at(-1), callsAtDispose = calls.length
  h.page.dispose()
  late.gate.resolve(prefRes(200, '"late"', PNG_B))
  h.doc.dispatchEvent({ type: 'cf-owner-avatar-changed', detail: { ownerAvatar: null } })
  h.doc.dispatchEvent({ type: 'cf-preferences-changed' })
  h.win.emit('focus'); await tick(3)
  assert.equal(calls.length, callsAtDispose)
  assertAvatars(el, raw.map(m => m.role), owner, 'post-dispose')

  mode = 'auto'; serverAvatar = PNG_A; serverEtag = '"v4"'
  const invalidSsr = await mount({ avatar: '', ownerAvatar: 'https://evil.example/a.png' })
  assert.ok(userRows(invalidSsr.byId.get('messages')).every(r => mediaOf(r)?.tagName === 'SVG'))
  invalidSsr.page.dispose()
  const noSsrCalls = prefCalls().length
  const noSsr = await mount({ avatar: '' })
  assert.equal(prefCalls().length, noSsrCalls + 1)
  assert.ok(userRows(noSsr.byId.get('messages')).every(r => mediaOf(r)?.src === PNG_A))
  noSsr.page.dispose()
})
