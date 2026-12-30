import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import { build } from 'esbuild'
import { buildCompanionBundle } from '../build.mjs'
import { createCompanionChat } from '../chat-bridge.js'
import { createModelSelector } from '../model-selector.js'
import { createI18n } from '../../../../shared/i18n/index.js'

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

async function sendDraft(page, text) {
  typeText(page, text)
  const evt = pressEnter(page)
  await tick()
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
  const entry = fileURLToPath(new URL('../client.js', import.meta.url))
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
      __COMPANION_CSS__: JSON.stringify('/* test */'),
      __COMPANION_ICONS__: JSON.stringify(''),
    },
    plugins: [{
      name: 'stub-markdown',
      setup(b) {
        b.onResolve({ filter: /\.\.\/conversation\/markdown\.jsx$/ }, () => ({ path: 'markdown', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: stub, loader: 'js' }))
      },
    }],
  })
  cachedMountCode = built.outputFiles[0].text
  return cachedMountCode
}

async function installPageHarness({ config, fetcher, EventSourceCtor, voiceBundle }) {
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
    window: win, globalThis: win, document: doc, console, setTimeout, clearTimeout, URL,
    JSON, Math, Date, Number, String, Boolean, Array, Object, Set, Map, Error, Promise, RegExp, parseFloat, isFinite,
    getComputedStyle: () => ({ getPropertyValue: () => '51' }),
    fetch: fetcher, EventSource: EventSourceCtor,
  })
  const page = mod.exports.mountCompanionPage(config, { fetcher, EventSourceCtor, voiceBundle })
  return { byId, win, page }
}

test('buildCompanionBundle 返回缓存的合法 IIFE，内含公共会话与桌宠样式，无工作台桥或演示回复', () => {
  const first = buildCompanionBundle()
  assert.equal(first, buildCompanionBundle())
  assert.ok(first.length > 10_000)
  assert.doesNotThrow(() => new vm.Script(first))
  for (const pattern of [
    /\.chat-markdown/, /\.cf-conv-messages/, /\.cf-conv-composer/, /\.chat-markdown-codeblock/,
    /\.chat-markdown-table-container/, /\.cf-companion-root/, /\.tool-icon/, /stroke:\s*currentColor/,
    /\.cf-conv-column/, /\.cf-conv-send svg/, /\.cf-conv-stop svg/, /table-copy-menu/,
    /data-pierre-icon/, /t3-file-icon/, /data-wrap/, /chat-input/,
  ]) assert.match(first, pattern)
  for (const pattern of [
    /cf-companion-stage|cf-companion-topbar|pet-avatar|pet-say|cf-companion-bubble|cf-companion-glow|cf-companion-sea-floor/,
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
    assert.deepEqual(lastSend(), { text: draftText, sessionId: 'desktop', epoch: 'ep1', executor, selection: selection || glm })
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

test('HTTP 202 异步失败草稿恢复：覆盖 202 先到/后到、编辑又删除、语音与旧会话隔离、拒绝优先用 message', async () => {
  const sse = createSseSpy()
  let sendCount = 0, nextSendHandler = null
  const fetcher = routeFetcher({
    [ROUTES_TEST.chat]: () => jsonRes(chatSnapshot()),
    [ROUTES_TEST.chatSend]: body => nextSendHandler(body, ++sendCount),
  })
  const { page, byId } = await installPageHarness({
    config: pageConfig({ assets: { avatar: '' } }),
    fetcher,
    EventSourceCtor: sse.Ctor,
  })
  await tick()
  const acceptNext = id => { nextSendHandler = async body => acceptedRes(body, id) }
  const pushError = (message, messageId, epoch = 'ep1') =>
    sse.push({ epoch, status: { phase: 'ready', error: { message, messageId } } })
  const assertRestored = (text, pattern, countBefore) => {
    assert.equal(page.composer.textarea.value, text)
    assert.match(page.composer.notice.textContent, pattern)
    assert.ok(!byId.get('toast').textContent)
    assert.equal(page.composer.sendButton.disabled, false)
    assert.equal(sendCount, countBefore + 1)
  }

  // 1. Synchronous POST rejection prefers message and keeps draft.
  nextSendHandler = async () => jsonRes({ ok: false, error: 'RATE_LIMIT', code: 'RATE_LIMIT', message: '请求太快，请稍后重试' }, 429)
  await sendDraft(page, '重试消息')
  assert.equal(page.composer.textarea.value, '重试消息')
  assert.match(page.composer.notice.textContent, /请求太快，请稍后重试/)
  assert.ok(!byId.get('toast').textContent, '发送失败只在输入区提示，不重复弹出浮层')

  // 2. 202 arrives first -> draft cleared; later SSE failure restores draft with no auto-resend.
  acceptNext('m-1')
  const countBefore2 = sendCount
  await sendDraft(page, '先受理后失败')
  assert.equal(page.composer.textarea.value, '')
  pushError('模型超时', 'm-1')
  assertRestored('先受理后失败', /模型超时/, countBefore2)

  // 3. SSE failure arrives BEFORE 202 -> draft kept/restored with error notice, no auto-resend.
  let resolveSlow202 = null
  nextSendHandler = async body => {
    await new Promise(resolve => { resolveSlow202 = resolve })
    return acceptedRes(body, 'm-2')
  }
  const countBefore3 = sendCount
  await sendDraft(page, '先失败后受理')
  pushError('提前失败', 'm-2')
  resolveSlow202()
  await tick()
  assertRestored('先失败后受理', /提前失败/, countBefore3)

  // 4-5. Typing/deleting or replacing with a new draft must NOT be overwritten on late SSE error.
  for (const [initial, edits, errorMsg, id, expected] of [
    ['会被忽略的旧稿', ['x', ''], '不应恢复', 'm-3', ''],
    ['消息四', ['新草稿'], '不应覆盖', 'm-4', '新草稿'],
  ]) {
    acceptNext(id)
    await sendDraft(page, initial)
    assert.equal(page.composer.textarea.value, '')
    for (const draft of edits) typeText(page, draft)
    pushError(errorMsg, id)
    assert.equal(page.composer.textarea.value, expected)
  }

  // 6-7. Foreign messageId or different epoch error must NOT restore cleared handwritten draft.
  acceptNext('m-5')
  await sendDraft(page, '消息五')
  assert.equal(page.composer.textarea.value, '')
  pushError('语音出错', 'voice-99')
  assert.equal(page.composer.textarea.value, '')
  pushError('新会话错误', 'm-5', 'ep2')
  assert.equal(page.composer.textarea.value, '')
  pushError('再次旧错', 'm-5', 'ep2')
  assert.equal(page.composer.textarea.value, '')
  page.dispose()
})
