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

function createFakeNode(tag = 'div', id = '') {
  const attrs = new Map()
  const listeners = new Map()
  const classes = new Set()
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id,
    dataset: {},
    style: { setProperty() {} },
    hidden: false,
    disabled: false,
    readOnly: false,
    value: '',
    maxLength: -1,
    selectionStart: 0,
    selectionEnd: 0,
    scrollHeight: 0,
    clientHeight: 400,
    clientWidth: 800,
    offsetWidth: 400,
    _scrollTop: 0,
    get scrollTop() { return this._scrollTop },
    set scrollTop(v) { this._scrollTop = Math.max(0, Math.min(Number(v) || 0, Math.max(0, this.scrollHeight - this.clientHeight))) },
    children: [],
    parentNode: null,
    get firstChild() { return this.children[0] ?? null },
    get nextSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.children.indexOf(this)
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
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    dispatchEvent(event) {
      event.target = event.target ?? this
      event.currentTarget = this
      let prevented = false
      event.preventDefault = () => { prevented = true; event.defaultPrevented = true }
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event)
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
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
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
  const make = (tag, id) => {
    const node = createFakeNode(tag, id)
    byId.set(id, node)
    return node
  }
  const head = createFakeNode('head')
  const brandTitle = createFakeNode('div')
  brandTitle.className = 'cf-companion-brand-title'
  make('div', 'feed')
  make('div', 'messages')
  make('div', 'cf-conv-empty')
  make('strong', 'cf-companion-empty-title')
  make('div', 'cf-companion-composer-mount')
  make('button', 'latest').hidden = true
  make('div', 'chat-foot').hidden = true
  make('span', 'top-balance')
  make('button', 'feed-button')
  make('button', 'restart-button')
  make('div', 'toast')
  make('div', 'dfy-confirm').hidden = true
  make('p', 'dfy-confirm-text')
  make('button', 'dfy-confirm-ok')
  make('button', 'dfy-confirm-cancel')

  const docListeners = new Map()
  const winListeners = new Map()
  const chip = createFakeNode('button')
  chip.dataset.suggest = '今天怎么样？'

  const doc = {
    hidden: false,
    head,
    body: createFakeNode('body'),
    documentElement: createFakeNode('html'),
    getElementById: id => byId.get(id) || null,
    createElement: tag => createFakeNode(tag),
    createElementNS: (_ns, tag) => createFakeNode(tag),
    querySelector: sel => sel === '.cf-companion-brand-title' ? brandTitle : null,
    querySelectorAll: sel => sel === '[data-suggest]' ? [chip] : [],
    getSelection: () => null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
  }

  const win = {
    location: { href: 'http://127.0.0.1/page?view=chat' },
    __CHONKYFISH_STATE__: config.stateBridge || null,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
    emit(type, evt = {}) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(evt)
    },
  }

  const mod = { exports: {} }
  const code = await loadCompanionMountModule()
  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: () => { throw new Error('unexpected require') },
    window: win,
    globalThis: win,
    document: doc,
    console,
    setTimeout,
    clearTimeout,
    URL,
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Error,
    Promise,
    RegExp,
    parseFloat,
    isFinite,
    getComputedStyle: () => ({ getPropertyValue: () => '51' }),
    fetch: fetcher,
    EventSource: EventSourceCtor,
  })
  const page = mod.exports.mountCompanionPage(config, { fetcher, EventSourceCtor, voiceBundle })
  return { byId, win, doc, page, chip, head }
}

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

test('buildCompanionBundle 返回缓存的合法 IIFE，内含公共会话与桌宠样式，无工作台桥或演示回复', () => {
  const first = buildCompanionBundle()
  const second = buildCompanionBundle()
  assert.equal(first, second)
  assert.ok(first.length > 10_000)
  assert.doesNotThrow(() => new vm.Script(first))
  assert.match(first, /\.chat-markdown/)
  assert.match(first, /\.cf-conv-messages/)
  assert.match(first, /\.cf-conv-composer/)
  assert.match(first, /\.chat-markdown-codeblock/)
  assert.match(first, /\.chat-markdown-table-container/)
  assert.match(first, /\.cf-companion-root/)
  assert.match(first, /\.tool-icon/)
  assert.match(first, /stroke:\s*currentColor/)
  assert.match(first, /\.cf-conv-column/)
  assert.match(first, /\.cf-conv-send svg/)
  assert.match(first, /\.cf-conv-stop svg/)
  assert.match(first, /table-copy-menu/)
  assert.match(first, /data-pierre-icon/)
  assert.match(first, /t3-file-icon/)
  assert.match(first, /data-wrap/)
  assert.match(first, /chat-input/)
  assert.doesNotMatch(first, /cf-companion-stage|cf-companion-topbar|pet-avatar|pet-say|cf-companion-bubble|cf-companion-glow|cf-companion-sea-floor/)
  assert.doesNotMatch(first, /__COMPANION_CSS__|__COMPANION_ICONS__|__MARKDOWN_CACHE_CHARS__|__WORK_COMPOSER__|__TABLE_IMAGE_LIMIT__/)
  assert.doesNotMatch(first, /window\.webkit|messageHandlers|先用本地演示回复|fishReply/)
})

test('createCompanionChat 保留原始可见快照与 sourceRef，send/stop/reset 带 sessionId/epoch/executor', async () => {
  const calls = []
  let sseInstance = null
  class FakeSSE {
    constructor(url) { this.url = url; this.closed = false; sseInstance = this }
    close() { this.closed = true }
  }
  const initialSnapshot = {
    ok: true,
    sessionId: 'desktop',
    epoch: 'e1',
    running: false,
    executors: ['codex'],
    status: { phase: 'ready', error: null },
    messages: [
      { id: 'u1', role: 'user', text: 'hi' },
      { id: 'f1', role: 'fish', text: 'yo', sourceRef: { sessionId: 'desktop', seq: 1 } },
      { id: 'f2', role: 'fish', text: 'draft', streaming: true },
    ],
  }
  const fetcher = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null
    calls.push([init.method || 'GET', url, body])
    if (url === ROUTES_TEST.chat) return { ok: true, status: 200, json: async () => initialSnapshot }
    if (url === ROUTES_TEST.chatSend) return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true }) }
    if (url === ROUTES_TEST.chatStop) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    if (url === ROUTES_TEST.chatReset) return { ok: true, status: 200, json: async () => ({ ...initialSnapshot, epoch: 'e2', messages: [] }) }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const chat = createCompanionChat({
    routes: ROUTES_TEST,
    reportSession: true,
    sessionEndpoint: ROUTES_TEST.session,
    fetcher,
    EventSourceCtor: FakeSSE,
  })
  const sendUnready = await chat.send('too early').then(() => 'ok', err => err.code)
  assert.equal(sendUnready, 'CHAT_NOT_READY')
  await chat.ensure()
  assert.equal(sseInstance.url, ROUTES_TEST.chatStream)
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
  assert.equal(sseInstance.closed, true)
  assert.deepEqual(voiceSeen, [null, { id: 'v1' }, null])
})

const choice = (provider, model = '', effort = '') => ({ provider, model, effort, generation: 'v1' })
const ds = choice('ds', 'deepseek-chat'), glm = choice('glm', 'glm-4'), codex = choice('codex')
const modelValue = ({ provider, model }) => JSON.stringify([provider, model])
function selectorData(selection = ds, authorized = true) {
  return { ok: true, selection, unavailable: selection?.provider === 'codex' && !authorized, providers: [
    { id: 'ds', name: 'DeepSeek', generation: 'v1', executor: 'pi', models: [{ id: ds.model, name: ds.model }] },
    { id: 'glm', name: 'GLM', generation: 'v1', executor: 'pi', models: [{ id: glm.model, name: glm.model }] },
    ...(authorized ? [{ id: 'codex', name: 'Codex', generation: 'v1', executor: 'codex',
      models: [{ id: 'test', name: 'Test', efforts: ['low', 'high'], defaultEffort: 'low' }] }] : []),
  ] }
}

test('createModelSelector 按实例分组，持久化模型和档位，撤权和切换失败都不静默改选', async () => {
  const prevDoc = globalThis.document
  globalThis.document = { createElement: tag => createFakeNode(tag) }
  try {
    const select = createFakeNode('select'), effortSelect = createFakeNode('select')
    let authorized = false, current = ds, failPut = false
    const writes = [], errors = []
    const fetcher = async (url, init = {}) => {
      assert.equal(url, ROUTES_TEST.models)
      if (init.method === 'PUT') {
        if (failPut) return { ok: false, status: 500, json: async () => ({ ok: false, error: '切换失败' }) }
        current = JSON.parse(init.body).selection
        writes.push(current)
      }
      return { ok: true, json: async () => selectorData(current, authorized) }
    }
    const selector = createModelSelector({ select, effortSelect, routes: ROUTES_TEST, onError: msg => errors.push(msg), t, fetcher })
    const pick = async (node, value) => {
      node.value = value
      node.dispatchEvent({ type: 'change' })
      await new Promise(r => setImmediate(r))
    }
    await new Promise(r => setImmediate(r))
    assert.deepEqual(select.children.map(o => o.label), ['DeepSeek', 'GLM'])
    assert.equal(selector.getExecutor(), 'pi')
    assert.equal(effortSelect.hidden, true)
    authorized = true
    await selector.refresh()
    assert.deepEqual(select.children.map(o => o.label), ['DeepSeek', 'GLM', 'Codex'])
    assert.equal(select.children.at(-1).children.length, 2)
    await pick(select, modelValue(codex))
    assert.equal(selector.getExecutor(), 'codex')
    assert.deepEqual(writes.at(-1), codex)
    await pick(select, modelValue(choice('codex', 'test')))
    assert.equal(effortSelect.hidden, false)
    assert.equal(effortSelect.value, 'low')
    await pick(effortSelect, 'high')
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
    await pick(select, modelValue(glm))
    assert.deepEqual(selector.getSelection(), choice('codex', 'test', 'high'))
    assert.equal(errors.at(-1), '切换失败')
    failPut = false
    await pick(select, modelValue(glm))
    assert.equal(selector.getExecutor(), 'pi')
    assert.equal(effortSelect.hidden, true)
    selector.dispose()
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('桌宠页集成：86 条历史不截断、同长流式原位更新、IME/长按防重、失败保稿、语音不吞草稿与清理', async () => {
  let sse = null
  class FakeSSE {
    constructor(url) { this.url = url; this.closed = false; sse = this }
    close() { this.closed = true }
  }
  const history86 = Array.from({ length: 86 }, (_, i) => ({
    id: `m${i + 1}`,
    role: i % 2 === 0 ? 'user' : 'fish',
    text: `消息 #${i + 1}`,
    ...(i % 2 === 1 ? { sourceRef: { sessionId: 'desktop', seq: i } } : {}),
  }))
  const calls = []
  let failSend = false
  let pendingSendResolve = null
  const fetcher = async (url, init = {}) => {
    const method = init.method || 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    calls.push([method, url, body])
    if (url === ROUTES_TEST.chat) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          sessionId: 'desktop',
          epoch: 'ep1',
          running: false,
          executors: ['codex'],
          status: { phase: 'ready', error: null },
          messages: history86,
        }),
      }
    }
    if (url === ROUTES_TEST.models && method === 'GET') {
      return { ok: true, status: 200, json: async () => selectorData() }
    }
    if (url === ROUTES_TEST.state) {
      return { ok: true, status: 200, json: async () => ({ ok: true, state: { name: '小鲸鱼', balance: 200, ledger: [] }, stateRevision: 1 }) }
    }
    if (url === ROUTES_TEST.chatSend) {
      if (pendingSendResolve) {
        await new Promise(resolve => { pendingSendResolve = resolve })
      }
      if (failSend) return { ok: false, status: 503, json: async () => ({ ok: false, error: 'Pi 不可用' }) }
      return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true }) }
    }
    if (url === ROUTES_TEST.chatStop) return { ok: true, status: 200, json: async () => ({ ok: true }) }
    if (url === ROUTES_TEST.chatReset) {
      return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 'desktop', epoch: 'ep2', running: false, executors: ['codex'], status: { phase: 'ready' }, messages: [] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  let voiceDisposed = false
  let voiceControlDisposed = false
  let attachedChat = null
  const voiceBundle = {
    createDesktopVoiceController({ chat }) {
      attachedChat = chat
      return {
        getSnapshot: () => ({ call: { status: 'idle' } }),
        subscribe: () => () => {},
        dispose: async () => { voiceDisposed = true },
      }
    },
    createVoiceComposerControl({ button }) {
      button.disabled = false
      return { dispose: () => { voiceControlDisposed = true } }
    },
  }

  const { byId, win, page } = await installPageHarness({
    config: {
      view: 'chat',
      readOnly: false,
      voiceEnabled: true,
      modelsEnabled: true,
      reportSession: true,
      sessionId: 'desktop',
      assets: { avatar: 'data:image/png;base64,a', poses: { eat: 'data:image/png;base64,b', think: 'data:image/png;base64,c', happy: 'data:image/png;base64,d', blush: 'data:image/png;base64,e' } },
      routes: ROUTES_TEST,
      limits: { maxDraftChars: 4000 },
      stateBridge: { endpoint: ROUTES_TEST.state, sessionEndpoint: ROUTES_TEST.session, hostMode: { readOnly: false } },
    },
    fetcher,
    EventSourceCtor: FakeSSE,
    voiceBundle,
  })
  await new Promise(r => setImmediate(r))
  await new Promise(r => setImmediate(r))

  const messagesEl = byId.get('messages')
  assert.equal(page.composer.textarea.getAttribute('id'), 'chat-input')
  assert.ok(page.composer.tools.children.some(c => c.id === 'desktop-model-select'))
  assert.ok(page.composer.tools.children.some(c => c.id === 'voice-button'))
  assert.equal(byId.get('cf-conv-empty').hidden, true)
  assert.equal(byId.get('chat-foot').hidden, true)
  assert.equal(messagesEl.children.length, 86)
  assert.equal(messagesEl.children[0].children[1].textContent, '消息 #1')

  // Streaming same-length rewrite and in-place promotion to final ID.
  sse.onmessage({
    data: JSON.stringify({
      ok: true,
      sessionId: 'desktop',
      epoch: 'ep1',
      running: true,
      executors: ['codex'],
      status: { phase: 'ready' },
      messages: [...history86, { id: 'streaming', role: 'fish', text: 'abcd', streaming: true }],
    }),
  })
  const streamRow = messagesEl.children[86]
  assert.equal(streamRow.children[1].textContent, 'abcd')
  assert.equal(page.composer.sendButton.hidden, true)
  assert.equal(page.composer.stopButton.hidden, false)

  // Same-length rewrite keeps exact same row node.
  sse.onmessage({
    data: JSON.stringify({
      ok: true,
      sessionId: 'desktop',
      epoch: 'ep1',
      running: true,
      executors: ['codex'],
      status: { phase: 'ready' },
      messages: [...history86, { id: 'streaming', role: 'fish', text: 'wxyz', streaming: true }],
    }),
  })
  assert.equal(messagesEl.children[86], streamRow)
  assert.equal(streamRow.children[1].textContent, 'wxyz')

  // Stop button sends chatStop with sessionId & epoch.
  page.composer.stopButton.click()
  await new Promise(r => setImmediate(r))
  assert.ok(calls.some(([m, u, b]) => m === 'POST' && u === ROUTES_TEST.chatStop && b.sessionId === 'desktop' && b.epoch === 'ep1'))

  // Final message replaces 'streaming' ID in place without remounting row.
  sse.onmessage({
    data: JSON.stringify({
      ok: true,
      sessionId: 'desktop',
      epoch: 'ep1',
      running: false,
      executors: ['codex'],
      status: { phase: 'ready' },
      messages: [...history86, { id: 'm87', role: 'fish', text: '正式回复', sourceRef: { sessionId: 'desktop', seq: 86 } }],
    }),
  })
  assert.equal(messagesEl.children[86], streamRow)
  assert.equal(streamRow.children[1].textContent, '正式回复')
  assert.equal(streamRow.children[1].dataset.renderedId, 'm87')

  // IME composing and repeat Enter must not submit; plain Enter prevents default newline.
  const sendCallsBefore = calls.filter(c => c[1] === ROUTES_TEST.chatSend).length
  page.composer.textarea.value = '你好'
  page.composer.textarea.dispatchEvent({ type: 'compositionstart' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  page.composer.textarea.dispatchEvent({ type: 'compositionend' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter', repeat: true })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: true })
  await new Promise(r => setImmediate(r))
  assert.equal(calls.filter(c => c[1] === ROUTES_TEST.chatSend).length, sendCallsBefore)

  // Send failure keeps draft and shows error notice (no demo reply).
  failSend = true
  const enterEvt = { type: 'keydown', key: 'Enter' }
  page.composer.textarea.dispatchEvent(enterEvt)
  await new Promise(r => setImmediate(r))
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

  // Late send failure/resolution after session reset must not clear new draft.
  let resolveLateSend
  const lateFetcher = async (url, init = {}) => {
    const method = init.method || 'GET'
    if (url === ROUTES_TEST.chatSend) {
      await new Promise(resolve => { resolveLateSend = resolve })
      return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true }) }
    }
    if (url === ROUTES_TEST.chatReset) {
      return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 'desktop', epoch: 'ep2', running: false, executors: ['codex'], status: { phase: 'ready' }, messages: [] }) }
    }
    return fetcher(url, init)
  }
  const lateHarness = await installPageHarness({
    config: {
      view: 'chat', readOnly: false, voiceEnabled: false, modelsEnabled: false, reportSession: false,
      sessionId: 'desktop', assets: { avatar: '', poses: {} }, routes: ROUTES_TEST, limits: { maxDraftChars: 4000 },
    },
    fetcher: lateFetcher,
    EventSourceCtor: FakeSSE,
  })
  await new Promise(r => setImmediate(r))
  lateHarness.page.composer.textarea.value = '旧草稿'
  lateHarness.page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  await lateHarness.page.chat.reset()
  lateHarness.page.composer.textarea.value = '新会话草稿'
  resolveLateSend()
  await new Promise(r => setImmediate(r))
  assert.equal(lateHarness.page.composer.textarea.value, '新会话草稿')
  lateHarness.page.dispose()

  // Pagehide disposes voice controller, voice control, SSE, and reports panelFocused: false.
  win.emit('pagehide')
  assert.equal(voiceDisposed, true)
  assert.equal(voiceControlDisposed, true)
  assert.equal(sse.closed, true)
  assert.ok(calls.some(([m, u, b]) => m === 'PUT' && u === ROUTES_TEST.session && b.panelFocused === false))
})

test('只读模式不装配语音控制器，并禁用输入、发送、重置、喂食与模型切换', async () => {
  let voiceCreated = false
  const voiceBundle = {
    createDesktopVoiceController() { voiceCreated = true; return { dispose() {} } },
    createVoiceComposerControl() { voiceCreated = true; return { dispose() {} } },
  }
  const { byId, page } = await installPageHarness({
    config: {
      view: 'chat',
      readOnly: true,
      voiceEnabled: true,
      modelsEnabled: true,
      reportSession: false,
      sessionId: 'desktop',
      assets: { avatar: 'data:image/png;base64,a', poses: {} },
      routes: ROUTES_TEST,
      limits: { maxDraftChars: 4000 },
    },
    fetcher: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, sessionId: 'desktop', epoch: 'e1', running: false, status: { phase: 'ready' }, messages: [] }) }),
    EventSourceCtor: class { close() {} },
    voiceBundle,
  })
  await new Promise(r => setImmediate(r))
  assert.equal(voiceCreated, false)
  assert.equal(page.composer.textarea.readOnly, true)
  assert.equal(page.composer.sendButton.disabled, true)
  assert.equal(page.composer.stopButton, null)
  assert.equal(byId.get('restart-button').disabled, true)
  assert.equal(byId.get('feed-button').disabled, true)
  assert.equal(page.composer.tools.children.find(c => c.id === 'desktop-model-select').disabled, true)
  assert.equal(byId.get('chat-foot').hidden, false)
  assert.equal(byId.get('cf-conv-empty').hidden, false)
  page.dispose()
})

test('panel-state 真实协议：首次空对象按默认 128 扣款，保留人格字段，409 冲突重读不重复扣款，失败不覆盖', async () => {
  let disk = {}
  let failGet = false
  let nextPutStatus = null
  const puts = []
  const fetcher = async (url, init = {}) => {
    const method = init.method || 'GET'
    if (url === ROUTES_TEST.state && method === 'GET') {
      if (failGet) return { ok: false, status: 500, json: async () => ({ ok: false }) }
      return { ok: true, status: 200, json: async () => structuredClone(disk) }
    }
    if (url === ROUTES_TEST.state && method === 'PUT') {
      const body = JSON.parse(init.body)
      puts.push(body)
      if (nextPutStatus) {
        const status = nextPutStatus
        nextPutStatus = null
        return { ok: false, status, json: async () => ({ ok: false, error: { code: 'STALE_TARGET' } }) }
      }
      const expected = disk.generation ?? 0
      if ((body.generation ?? 0) !== expected) {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: { code: 'STALE_TARGET' } }) }
      }
      disk = { ...body, generation: expected + 1 }
      return { ok: true, status: 204, json: async () => null }
    }
    if (url === ROUTES_TEST.chat) {
      return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 'desktop', epoch: 'e1', running: false, status: { phase: 'ready' }, messages: [] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  // Case 1: failed initial GET must never PUT empty default state.
  failGet = true
  const failedHarness = await installPageHarness({
    config: {
      view: 'chat', readOnly: false, voiceEnabled: false, modelsEnabled: false, reportSession: false,
      sessionId: 'desktop', assets: { avatar: '', poses: {} }, routes: ROUTES_TEST, limits: { maxDraftChars: 4000 },
      stateBridge: { endpoint: ROUTES_TEST.state, hostMode: { readOnly: false } },
    },
    fetcher,
    EventSourceCtor: class { close() {} },
  })
  await new Promise(r => setImmediate(r))
  await failedHarness.page.feedFish()
  assert.equal(puts.length, 0)
  failedHarness.page.dispose()

  // Case 2: fresh empty {} starts at generation 0 with default balance 128, then preserves prompt on feed.
  failGet = false
  disk = {}
  const harness = await installPageHarness({
    config: {
      view: 'chat', readOnly: false, voiceEnabled: false, modelsEnabled: false, reportSession: false,
      sessionId: 'desktop', assets: { avatar: '', poses: {} }, routes: ROUTES_TEST, limits: { maxDraftChars: 4000 },
      stateBridge: { endpoint: ROUTES_TEST.state, hostMode: { readOnly: false } },
    },
    fetcher,
    EventSourceCtor: class { close() {} },
  })
  await new Promise(r => setImmediate(r))
  await harness.page.feedFish()
  assert.equal(puts.length, 1)
  assert.equal(puts[0].version, 1)
  assert.equal(puts[0].generation, 0)
  assert.equal(typeof puts[0].savedAt, 'string')
  assert.equal(puts[0].state.balance, 116)
  assert.equal(disk.generation, 1)
  assert.equal(harness.byId.get('top-balance').textContent, '116')

  // Simulate another tab updating prompt and bumping generation to 2.
  disk = { version: 1, generation: 2, state: { name: '小鲸鱼', prompt: '喜欢白饭', balance: 200, ledger: [] } }
  await harness.page.feedFish()
  // Conflict must re-read without auto-retrying or double-charging.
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
  const fetcher = async (url, init = {}) => {
    calls.push([init.method || 'GET', url, init.body ? JSON.parse(init.body) : null])
    if (url === ROUTES_TEST.chat) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          sessionId: 'desktop',
          epoch: 'e1',
          running: false,
          executors: ['codex'],
          status: { phase: 'ready', error: null },
          messages: [],
        }),
      }
    }
    if (url === ROUTES_TEST.chatSend) {
      return {
        ok: false,
        status: 503,
        json: async () => ({ ok: false, error: 'MODEL_UNAVAILABLE', code: 'MODEL_UNAVAILABLE', message: '模型当前不可用' }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const chat = createCompanionChat({
    routes: ROUTES_TEST,
    fetcher,
    EventSourceCtor: class { close() {} },
  })
  await chat.ensure()

  const sentBefore = calls.filter(c => c[1] === ROUTES_TEST.chatSend).length
  const badExec = await chat.send('hi', { executor: 'unknown' }).catch(err => err)
  assert.equal(badExec.code, 'INVALID_EXECUTOR')
  const emptyExec = await chat.send('hi', { executor: '' }).catch(err => err)
  assert.equal(emptyExec.code, 'INVALID_EXECUTOR')
  assert.equal(calls.filter(c => c[1] === ROUTES_TEST.chatSend).length, sentBefore)

  const rejected = await chat.send('你好', { executor: 'pi' }).catch(err => err)
  assert.equal(rejected.message, '模型当前不可用')
  assert.equal(rejected.code, 'MODEL_UNAVAILABLE')
  assert.equal(rejected.status, 503)
  chat.dispose()
})

test('模型切换时同步发送按钮与草稿，键盘与语音均传递当前 codex/pi，切回 Pi 仍可用', async () => {
  let sse = null
  class FakeSSE {
    constructor(url) { this.url = url; this.closed = false; sse = this }
    close() { this.closed = true }
  }
  const calls = []
  let resolvePut = null
  let failNextPut = false
  let activeProvider = ds, authorized = true
  const fetcher = async (url, init = {}) => {
    const method = init.method || 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    calls.push([method, url, body])
    if (url === ROUTES_TEST.chat) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          sessionId: 'desktop',
          epoch: 'ep1',
          running: false,
          executors: ['codex'],
          status: { phase: 'ready', error: null },
          messages: [],
        }),
      }
    }
    if (url === ROUTES_TEST.models && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => selectorData(activeProvider, authorized),
      }
    }
    if (url === ROUTES_TEST.models && method === 'PUT') {
      if (body.selection.provider !== 'codex') await new Promise(resolve => { resolvePut = resolve })
      if (failNextPut) {
        failNextPut = false
        return { ok: false, status: 500, json: async () => ({ ok: false, error: 'SWITCH_FAIL', message: '厂商切换失败' }) }
      }
      activeProvider = body.selection
      return { ok: true, status: 200, json: async () => selectorData(activeProvider, authorized) }
    }
    if (url === ROUTES_TEST.chatSend) {
      return {
        ok: true,
        status: 202,
        json: async () => ({
          ok: true,
          accepted: true,
          messageId: `m-${calls.length}`,
          sessionId: body.sessionId,
          epoch: body.epoch,
          executor: body.executor,
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  let attachedChat = null
  const voiceBundle = {
    createDesktopVoiceController({ chat }) {
      attachedChat = chat
      return { getSnapshot: () => ({ call: { status: 'idle' } }), subscribe: () => () => {}, dispose: async () => {} }
    },
    createVoiceComposerControl({ button }) {
      button.disabled = false
      return { dispose: () => {} }
    },
  }

  // First verify modelSelector notifies onChange only once after switching becomes false.
  const prevDoc = globalThis.document
  globalThis.document = { createElement: tag => createFakeNode(tag) }
  try {
    const rawSelect = createFakeNode('select')
    const events = []
    let rawExecs = ['codex']
    const sel = createModelSelector({
      select: rawSelect,
      routes: ROUTES_TEST,
      getExecutors: () => rawExecs,
      onChange: next => events.push(['onChange', next, sel.isSwitching()]),
      onSwitchingChange: val => events.push(['switching', val, sel.isSwitching()]),
      onError: msg => events.push(['error', msg, sel.isSwitching()]),
      t,
      fetcher,
    })
    await new Promise(r => setImmediate(r))
    events.length = 0
    rawSelect.value = modelValue(glm)
    rawSelect.dispatchEvent({ type: 'change' })
    await new Promise(r => setImmediate(r))
    assert.deepEqual(events[0], ['switching', true, true])
    resolvePut()
    await new Promise(r => setImmediate(r))
    assert.deepEqual(events.filter(e => e[0] === 'onChange'), [['onChange', 'pi', false]])
    assert.deepEqual(events.at(-1), ['switching', false, false])

    // Switch failure while Codex disappeared must NOT fall back to pi or emit onChange.
    rawSelect.value = modelValue(codex)
    rawSelect.dispatchEvent({ type: 'change' })
    await new Promise(r => setImmediate(r))
    rawExecs = []
    authorized = false
    await sel.refresh()
    events.length = 0
    failNextPut = true
    rawSelect.value = modelValue(ds)
    rawSelect.dispatchEvent({ type: 'change' })
    await new Promise(r => setImmediate(r))
    resolvePut()
    await new Promise(r => setImmediate(r))
    assert.equal(sel.getExecutor(), 'codex')
    assert.equal(sel.isExecutorAvailable(), false)
    assert.equal(events.filter(e => e[0] === 'onChange').length, 0)
    assert.equal(events.find(e => e[0] === 'error')[1], '厂商切换失败')
    assert.deepEqual(events.at(-1), ['switching', false, false])
    sel.dispose()
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }

  // Page-level integration: switching disables send during PUT, re-enables after success/failure, keeps draft.
  activeProvider = ds
  authorized = true
  resolvePut = null
  const { page } = await installPageHarness({
    config: {
      view: 'chat', readOnly: false, voiceEnabled: true, modelsEnabled: true, reportSession: false,
      sessionId: 'desktop', assets: { avatar: '' }, routes: ROUTES_TEST, limits: { maxDraftChars: 4000 },
    },
    fetcher,
    EventSourceCtor: FakeSSE,
    voiceBundle,
  })
  await new Promise(r => setImmediate(r))
  await new Promise(r => setImmediate(r))
  const select = page.composer.tools.children.find(c => c.id === 'desktop-model-select')
  page.composer.textarea.value = '待发送手写稿'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  assert.equal(page.composer.sendButton.disabled, false)

  // Switch to Codex -> keyboard send & voice send both pass executor: 'codex'.
  select.value = modelValue(codex)
  select.dispatchEvent({ type: 'change' })
  await new Promise(r => setImmediate(r))
  assert.equal(page.modelSelector.getExecutor(), 'codex')
  assert.equal(page.composer.sendButton.disabled, false)

  await attachedChat.send('语音 codex 测试')
  assert.equal(page.composer.textarea.value, '待发送手写稿')
  assert.deepEqual(calls.filter(c => c[1] === ROUTES_TEST.chatSend).at(-1)[2], {
    text: '语音 codex 测试', sessionId: 'desktop', epoch: 'ep1', executor: 'codex', selection: codex,
  })

  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(calls.filter(c => c[1] === ROUTES_TEST.chatSend).at(-1)[2], {
    text: '待发送手写稿', sessionId: 'desktop', epoch: 'ep1', executor: 'codex', selection: codex,
  })

  // Switch back to Pi vendor 'glm': while switching, send is disabled & draft kept; after done, send is enabled.
  page.composer.textarea.value = '切回 Pi 草稿'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  select.value = modelValue(glm)
  select.dispatchEvent({ type: 'change' })
  await new Promise(r => setImmediate(r))
  assert.equal(page.modelSelector.isSwitching(), true)
  assert.equal(page.composer.sendButton.disabled, true)
  assert.equal(page.composer.textarea.value, '切回 Pi 草稿')
  resolvePut()
  await new Promise(r => setImmediate(r))
  await new Promise(r => setImmediate(r))
  assert.equal(page.modelSelector.isSwitching(), false)
  assert.equal(page.modelSelector.getExecutor(), 'pi')
  assert.equal(page.composer.sendButton.disabled, false)
  assert.equal(page.composer.textarea.value, '切回 Pi 草稿')
  assert.equal(calls.filter(c => c[0] === 'PUT' && c[1] === ROUTES_TEST.models).at(-1)[2].selection.provider, 'glm')

  // Failure during switch also unlocks send button and keeps draft.
  failNextPut = true
  select.value = modelValue(ds)
  select.dispatchEvent({ type: 'change' })
  await new Promise(r => setImmediate(r))
  assert.equal(page.composer.sendButton.disabled, true)
  resolvePut()
  await new Promise(r => setImmediate(r))
  assert.equal(page.modelSelector.isSwitching(), false)
  assert.equal(page.composer.sendButton.disabled, false)
  assert.equal(page.composer.textarea.value, '切回 Pi 草稿')

  // Both keyboard and voice send now pass executor: 'pi'.
  await attachedChat.send('语音 pi 测试')
  assert.deepEqual(calls.filter(c => c[1] === ROUTES_TEST.chatSend).at(-1)[2].executor, 'pi')
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(calls.filter(c => c[1] === ROUTES_TEST.chatSend).at(-1)[2], {
    text: '切回 Pi 草稿', sessionId: 'desktop', epoch: 'ep1', executor: 'pi', selection: glm,
  })

  assert.ok(sse)
  page.dispose()
})

test('HTTP 202 异步失败草稿恢复：覆盖 202 先到/后到、编辑又删除、语音与旧会话隔离、拒绝优先用 message', async () => {
  let sse = null
  class FakeSSE {
    constructor(url) { this.url = url; this.closed = false; sse = this }
    close() { this.closed = true }
  }
  let sendCount = 0
  let nextSendHandler = null
  const fetcher = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null
    if (url === ROUTES_TEST.chat) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true, sessionId: 'desktop', epoch: 'ep1', running: false, executors: ['codex'],
          status: { phase: 'ready', error: null }, messages: [],
        }),
      }
    }
    if (url === ROUTES_TEST.chatSend) {
      sendCount += 1
      return nextSendHandler(body, sendCount)
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  const pushSse = (overrides = {}) => {
    sse.onmessage({
      data: JSON.stringify({
        ok: true, sessionId: 'desktop', epoch: 'ep1', running: false, executors: ['codex'],
        status: { phase: 'ready', error: null }, messages: [],
        ...overrides,
      }),
    })
  }

  const { page, byId } = await installPageHarness({
    config: {
      view: 'chat', readOnly: false, voiceEnabled: false, modelsEnabled: false, reportSession: false,
      sessionId: 'desktop', assets: { avatar: '' }, routes: ROUTES_TEST, limits: { maxDraftChars: 4000 },
    },
    fetcher,
    EventSourceCtor: FakeSSE,
  })
  await new Promise(r => setImmediate(r))

  // 1. Synchronous POST rejection prefers message and keeps draft.
  nextSendHandler = async () => ({
    ok: false, status: 429,
    json: async () => ({ ok: false, error: 'RATE_LIMIT', code: 'RATE_LIMIT', message: '请求太快，请稍后重试' }),
  })
  page.composer.textarea.value = '重试消息'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  assert.equal(page.composer.textarea.value, '重试消息')
  assert.match(page.composer.notice.textContent, /请求太快，请稍后重试/)
  assert.ok(!byId.get('toast').textContent, '发送失败只在输入区提示，不重复弹出浮层')

  // 2. 202 arrives first -> draft cleared; later SSE failure (phase still ready) restores draft with no auto-resend.
  nextSendHandler = async body => ({
    ok: true, status: 202,
    json: async () => ({ ok: true, accepted: true, messageId: 'm-1', sessionId: body.sessionId, epoch: body.epoch, executor: body.executor }),
  })
  const countBefore2 = sendCount
  page.composer.textarea.value = '先受理后失败'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  assert.equal(page.composer.textarea.value, '')
  pushSse({ status: { phase: 'ready', error: { message: '模型超时', messageId: 'm-1' } } })
  assert.equal(page.composer.textarea.value, '先受理后失败')
  assert.match(page.composer.notice.textContent, /模型超时/)
  assert.ok(!byId.get('toast').textContent)
  assert.equal(page.composer.sendButton.disabled, false)
  assert.equal(sendCount, countBefore2 + 1)

  // 3. SSE failure arrives BEFORE 202 -> draft kept/restored with error notice, no auto-resend.
  let resolveSlow202 = null
  nextSendHandler = async body => {
    await new Promise(resolve => { resolveSlow202 = resolve })
    return {
      ok: true, status: 202,
      json: async () => ({ ok: true, accepted: true, messageId: 'm-2', sessionId: body.sessionId, epoch: body.epoch, executor: body.executor }),
    }
  }
  const countBefore3 = sendCount
  page.composer.textarea.value = '先失败后受理'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  pushSse({ status: { phase: 'ready', error: { message: '提前失败', messageId: 'm-2' } } })
  resolveSlow202()
  await new Promise(r => setImmediate(r))
  assert.equal(page.composer.textarea.value, '先失败后受理')
  assert.match(page.composer.notice.textContent, /提前失败/)
  assert.ok(!byId.get('toast').textContent)
  assert.equal(page.composer.sendButton.disabled, false)
  assert.equal(sendCount, countBefore3 + 1)

  // 4. Typing and deleting back to empty still counts as an edit -> do NOT restore.
  nextSendHandler = async body => ({
    ok: true, status: 202,
    json: async () => ({ ok: true, accepted: true, messageId: 'm-3', sessionId: body.sessionId, epoch: body.epoch, executor: body.executor }),
  })
  page.composer.textarea.value = '会被忽略的旧稿'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  assert.equal(page.composer.textarea.value, '')
  page.composer.textarea.value = 'x'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  page.composer.textarea.value = ''
  page.composer.textarea.dispatchEvent({ type: 'input' })
  pushSse({ status: { phase: 'ready', error: { message: '不应恢复', messageId: 'm-3' } } })
  assert.equal(page.composer.textarea.value, '')

  // 5. Typing a new draft -> do NOT overwrite.
  nextSendHandler = async body => ({
    ok: true, status: 202,
    json: async () => ({ ok: true, accepted: true, messageId: 'm-4', sessionId: body.sessionId, epoch: body.epoch, executor: body.executor }),
  })
  page.composer.textarea.value = '消息四'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  page.composer.textarea.value = '新草稿'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  pushSse({ status: { phase: 'ready', error: { message: '不应覆盖', messageId: 'm-4' } } })
  assert.equal(page.composer.textarea.value, '新草稿')

  // 6. Voice / narration / other messageId error must NOT restore cleared handwritten draft.
  nextSendHandler = async body => ({
    ok: true, status: 202,
    json: async () => ({ ok: true, accepted: true, messageId: 'm-5', sessionId: body.sessionId, epoch: body.epoch, executor: body.executor }),
  })
  page.composer.textarea.value = '消息五'
  page.composer.textarea.dispatchEvent({ type: 'input' })
  page.composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  await new Promise(r => setImmediate(r))
  assert.equal(page.composer.textarea.value, '')
  pushSse({ status: { phase: 'ready', error: { message: '语音出错', messageId: 'voice-99' } } })
  assert.equal(page.composer.textarea.value, '')

  // 7. Old session / different epoch error must NOT restore cleared handwritten draft.
  pushSse({ epoch: 'ep2', status: { phase: 'ready', error: { message: '新会话错误', messageId: 'm-5' } } })
  assert.equal(page.composer.textarea.value, '')
  // Even switching back or replaying old error in new epoch won't restore m-5.
  pushSse({ epoch: 'ep2', status: { phase: 'ready', error: { message: '再次旧错', messageId: 'm-5' } } })
  assert.equal(page.composer.textarea.value, '')

  page.dispose()
})
