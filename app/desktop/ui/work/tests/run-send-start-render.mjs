import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { currentLocale, syncLocale } from '../../i18n.ts'
import { isPendingFollowUpVisible, isPendingStartCommitted, isSendStartLayoutOnly, pendingUserBubble } from '../algorithms/send-start-render.ts'
import { createFollowUpControls } from '../follow-ups.ts'
import { createWorkspace } from '../workspace.ts'

const makeSnapshot = (overrides = {}) => {
  const messages = overrides.messages ?? []
  const thread = overrides.thread ?? { id: 't1', status: 'completed', turnId: 'r1', messages }
  return {
    fromWorkspace: true,
    reason: undefined,
    ready: true,
    disconnected: false,
    sending: false,
    thread,
    threads: [thread],
    messages,
    pendingMessage: null,
    status: thread.status,
    turnId: thread.turnId,
    issues: [],
    providers: { agy: { name: 'AGY' } },
    cwd: '/repo',
    locale: 'zh-CN',
    forking: undefined,
    canRetry: false,
    ...overrides,
  }
}

function mulberry32(seed) {
  return () => {
    let t = (seed += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('仅从未发送到 sending 且全部时间线输入保持一致时允许仅刷新布局', () => {
  const prev = makeSnapshot()
  const pending = { id: 'pending/u1', role: 'user', text: 'hi', pending: true }
  assert.equal(isSendStartLayoutOnly(null, { ...prev, sending: true }), false)
  assert.equal(isSendStartLayoutOnly(prev, { ...prev, sending: true }), true)
  assert.equal(isSendStartLayoutOnly(prev, { ...prev, sending: true, pendingMessage: pending }), false)
  assert.equal(isSendStartLayoutOnly({ ...prev, pendingMessage: pending }, { ...prev, sending: true, pendingMessage: pending }), true)
  // scopedState 会重建 providers 对象，非分叉线程不读取它，仍允许命中；分叉线程要求同引用。
  assert.equal(isSendStartLayoutOnly(prev, { ...prev, sending: true, providers: { agy: { name: 'AGY' } } }), true)
  const forked = { id: 't2', status: 'completed', turnId: 'r2', forkedFrom: { threadId: 't1', turnId: 'r1' }, messages: prev.messages }
  const prevForked = makeSnapshot({ thread: forked, threads: [forked] })
  assert.equal(isSendStartLayoutOnly(prevForked, { ...prevForked, sending: true }), true)
  assert.equal(isSendStartLayoutOnly(prevForked, { ...prevForked, sending: true, providers: { agy: { name: 'AGY' } } }), false)
})

test('非发送起始、非 workspace 触发或任意输入变化均走原完整流程', () => {
  const prev = makeSnapshot()
  const base = { ...prev, sending: true }
  const cases = [
    ['未进入 sending', prev],
    ['已经在 sending', { ...base, sending: true }, base],
    ['sending 回落到 false', prev, base],
    ['非 workspace.changed 调用', { ...base, fromWorkspace: false }],
    ['带 reason 的 render', { ...base, reason: 'focus' }],
    ['ready 变化', { ...base, ready: false }],
    ['disconnected 变化', { ...base, disconnected: true }],
    ['thread 引用变化', { ...base, thread: { ...prev.thread } }],
    ['threads 引用变化', { ...base, threads: [...prev.threads] }],
    ['messages 引用变化（原地历史加载）', { ...base, messages: [...prev.messages] }],
    ['pendingMessage 变化（出现待发送气泡）', { ...base, pendingMessage: { id: 'pending/1', role: 'user', text: 'x', pending: true } }],
    ['status 变化（流式/运行）', { ...base, status: 'running' }],
    ['turnId 变化', { ...base, turnId: 'r2' }],
    ['issues 引用变化', { ...base, issues: [] }],
    ['cwd 变化', { ...base, cwd: '/other' }],
    ['locale 变化', { ...base, locale: 'en' }],
    ['forking 变化', { ...base, forking: 'u1' }],
    ['canRetry 变化', { ...base, canRetry: true }],
  ]
  for (const [label, next, before = prev] of cases) {
    assert.equal(isSendStartLayoutOnly(before, next), false, label)
  }
})

test('生成式属性测试：按 inputId 精确接替，区分多窗口同文、历史前插、steer(id) 与队列转正(inputId)', () => {
  const rand = mulberry32(20261230)
  const drafts = ['hi', '/bloodlust\nkeep', '回复\x1efish-files:[{"path":"/a.txt","kind":"file"}]']
  for (let trial = 0; trial < 200; trial++) {
    const draft = drafts[Math.floor(rand() * drafts.length)]
    const inputId = 'winA-' + trial
    const otherId = 'winB-' + trial
    const row = { id: 'pending/' + inputId, role: 'user', text: draft, pending: true }
    const task = { inputId, row }

    // 旧历史、另一窗口同文 startTurn、同 turn.inputId 的 steer 行、非 user 角色均不得消隐 winA。
    const unrelated = [
      { id: 'old-' + trial, inputId: 'old-' + trial, role: 'user', text: draft },
      { id: 'msgB-' + trial, inputId: otherId, role: 'user', text: draft },
      { id: 'steer-' + trial, inputId, role: 'user', text: draft, steeredAt: '2026-12-30T00:00:00Z' },
      { id: inputId, inputId, role: 'assistant', text: draft },
    ]
    assert.equal(isPendingStartCommitted(inputId, unrelated), false)
    assert.equal(pendingUserBubble(task, { messages: unrelated }), row)

    // 正式 startTurn（message.inputId === turn.inputId）在任何位置均精确接替。
    const real = { id: 'real-' + trial, inputId, role: 'user', text: draft }
    const at = Math.floor(rand() * (unrelated.length + 1))
    const merged = [...unrelated.slice(0, at), real, ...unrelated.slice(at)]
    assert.equal(isPendingStartCommitted(inputId, merged), true)
    assert.equal(pendingUserBubble(task, { messages: merged }), null)

    // followUp：区分等待区(id)、steer(message.id=inputId) 与队列转正(message.inputId=inputId)。
    const fId = 'fu-' + trial
    const followTask = { type: 'followUp', body: { inputId: fId, draft, mode: rand() < 0.5 ? 'steer' : 'queue' } }
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: unrelated }), true)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [{ id: fId, text: draft, state: 'queued' }], messages: unrelated }), false)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: [...unrelated, { id: fId, inputId: otherId, role: 'user', text: draft, steeredAt: '2026-12-30T00:00:00Z' }] }), false)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: [...unrelated, { id: 'promoted-' + trial, inputId: fId, role: 'user', text: draft }] }), false)
    assert.equal(isPendingFollowUpVisible(followTask, { followUps: [], messages: [...unrelated, { id: 'other-steer-' + trial, inputId: fId, role: 'user', text: draft, steeredAt: '2026-12-30T00:00:00Z' }] }), true)
  }
})

let cachedTimeline
async function loadTimeline() {
  if (cachedTimeline) return cachedTimeline
  const dir = mkdtempSync(join(tmpdir(), 'fish-send-start-'))
  const stubs = {
    'markdown/message.tsx': `export function mountMessage(host) {
  const body = document.createElement('div')
  body.className = 'body'
  host.append(body)
  return { update(item) { body.textContent = item.text || '' }, dispose() {} }
}`,
    'timeline-minimap.ts': `export function createTimelineMinimap() {
  return { update() {}, refresh() {}, revealRow() {}, navigating: () => false }
}`,
    'agents.ts': `export function createAgentView() {
  return { sync() {}, open() {}, close() {}, card: () => ({ row: document.createElement('div'), update() {} }) }
}`,
    'selection-toolbar.ts': `export function selectionToolbar() {
  return { selecting: false, dismiss() {}, beforeUpdate() {}, syncPublication() {} }
}`,
    'fork-divider.tsx': `export function forkDivider() { return { row: document.createElement('div'), update() {} } }`,
    'viewed-images.tsx': `export function createViewedImages() { return { update() {}, dispose() {} } }`,
    'computer.ts': `export function showComputer() {}`,
  }
  const built = await build({
    entryPoints: [fileURLToPath(new URL('../timeline.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'node',
    define: {
      __WORK_COMPOSER__: JSON.stringify(DESKTOP.work.composer),
      __WORK_APP_ICONS__: String(DESKTOP.work.maxAppIcons),
      __THOUGHT_PREVIEW_CHARS__: String(DESKTOP.work.thoughtPreviewSourceChars),
      __MINIMAP_PREVIEW_CHARS__: String(DESKTOP.work.minimapPreviewChars),
    },
    plugins: [{
      name: 'stub-timeline-leaves',
      setup(b) {
        const sharedI18n = pathToFileURL(fileURLToPath(new URL('../../i18n.ts', import.meta.url))).href
        b.onResolve({ filter: /\/i18n\.ts$/ }, () => ({ path: sharedI18n, external: true }))
        for (const name of Object.keys(stubs)) {
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          b.onResolve({ filter: new RegExp(`^\\.\\/${escaped}$`) }, () => ({ path: name, namespace: 'stub' }))
        }
        b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
      },
    }],
  })
  const out = join(dir, 'timeline.mjs')
  writeFileSync(out, built.outputFiles[0].text)
  try {
    return (cachedTimeline = await import(pathToFileURL(out).href))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function createFakeNode(tag, className = '') {
  const attrs = new Map()
  const listeners = new Map()
  const classes = new Set(String(className || '').split(/\s+/).filter(Boolean))
  const node = {
    tagName: tag.toUpperCase(),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    hidden: false,
    disabled: false,
    title: '',
    value: '',
    placeholder: '',
    clientWidth: 800,
    clientHeight: 600,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 1000,
    parentNode: null,
    children: [],
    get firstChild() { return this.children[0] || null },
    get firstElementChild() { return this.children[0] || null },
    get lastElementChild() { return this.children.at(-1) || null },
    get nextSibling() {
      if (!this.parentNode) return null
      const i = this.parentNode.children.indexOf(this)
      return i >= 0 ? this.parentNode.children[i + 1] || null : null
    },
    get textContent() {
      if (this._text !== undefined) return this._text
      return this.children.map(child => child.textContent).join('')
    },
    set textContent(value) {
      this._text = String(value)
      this.children = []
    },
    get className() { return [...classes].join(' ') },
    set className(value) {
      classes.clear()
      for (const c of String(value || '').split(/\s+/)) if (c) classes.add(c)
    },
    classList: {
      add: (...cs) => cs.forEach(c => c && classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, force) => ((force === undefined ? !classes.has(c) : force) ? classes.add(c) : classes.delete(c)),
      contains: c => classes.has(c),
    },
    setAttribute(k, v) {
      if (k === 'class') this.className = String(v)
      else attrs.set(k, String(v))
    },
    getAttribute(k) { return k === 'class' ? this.className : attrs.get(k) ?? null },
    removeAttribute(k) {
      if (k === 'class') this.className = ''
      else attrs.delete(k)
    },
    hasAttribute(k) { return k === 'class' ? Boolean(this.className) : attrs.has(k) },
    getBoundingClientRect() { return { left: 120, right: 680, top: 0, bottom: 600, width: 560, height: 600 } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type)
      if (!list) return
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    append(...nodes) {
      delete this._text
      for (const item of nodes) {
        if (!item) continue
        if (item.parentNode) item.remove()
        item.parentNode = this
        this.children.push(item)
      }
    },
    insertBefore(item, ref) {
      delete this._text
      if (item.parentNode) item.remove()
      item.parentNode = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i < 0) this.children.push(item)
      else this.children.splice(i, 0, item)
    },
    replaceChildren(...nodes) {
      delete this._text
      for (const child of this.children) child.parentNode = null
      this.children = []
      this.append(...nodes)
    },
    remove() {
      if (!this.parentNode) return
      const i = this.parentNode.children.indexOf(this)
      if (i >= 0) this.parentNode.children.splice(i, 1)
      this.parentNode = null
    },
    cloneNode() {
      const copy = createFakeNode(this.tagName, this.className)
      copy.dataset = { ...this.dataset }
      if (this._text !== undefined) copy._text = this._text
      for (const [k, v] of attrs) copy.setAttribute(k, v)
      for (const child of this.children) copy.append(child.cloneNode())
      return copy
    },
    querySelector(sel) {
      const match = el => {
        if (sel === 'svg') return el.tagName === 'SVG'
        if (sel === 'path') return el.tagName === 'PATH'
        if (sel === 'span') return el.tagName === 'SPAN'
        if (sel === 'img') return el.tagName === 'IMG'
        if (sel.startsWith('.')) return el.classList.contains(sel.slice(1))
        return false
      }
      for (const child of this.children) {
        if (match(child)) return child
        const hit = child.querySelector(sel)
        if (hit) return hit
      }
      return null
    },
    querySelectorAll() { return [] },
  }
  return node
}

function installTimelineDom() {
  const nodes = new Map()
  for (const id of ['feed', 'messages', 'changes', 'agentFeed', 'attention', 'timelineMinimap',
    'layouts', 'latest', 'empty', 'review', 'conversation', 'return', 'agentPane', 'issuePage',
    'companion', 'draft', 'send', 'followUps']) {
    nodes.set(id, createFakeNode('div'))
  }
  const sendSvg = createFakeNode('svg')
  sendSvg.append(createFakeNode('path'))
  nodes.get('send').append(sendSvg)

  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    ResizeObserver: globalThis.ResizeObserver,
    getComputedStyle: globalThis.getComputedStyle,
    CSS: globalThis.CSS,
  }
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '51px' })
  globalThis.CSS = { supports: () => false }
  globalThis.window = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
  }
  globalThis.document = {
    body: createFakeNode('body'),
    documentElement: createFakeNode('html'),
    getElementById: id => nodes.get(id) || null,
    createElement: tag => createFakeNode(tag),
    createElementNS: (ns, tag) => Object.assign(createFakeNode(tag), { namespaceURI: ns }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  return {
    nodes,
    restore() {
      syncLocale({ locale: 'zh-CN' })
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
      }
    },
  }
}

function createHarness(dom, state, options = {}) {
  const sent = [], triggered = [], layoutOnlyLog = []
  let lastTimeline = null
  const { createTimeline } = options.mod
  const timeline = createTimeline(() => render(undefined, true), () => Promise.resolve(null), () => Promise.resolve(null), () => {}, {}, {})
  const workspace = createWorkspace({
    post: cmd => sent.push(cmd),
    prefix: 'ui',
    maxDraftChars: DESKTOP.work.maxDraftChars,
    maxRequestBytes: DESKTOP.work.maxRequestBytes,
    maxRequestIdChars: DESKTOP.work.maxRequestIdChars,
    settledRetention: DESKTOP.work.settledRetention,
    changed: reason => render(reason, true),
    onBloodlust: event => triggered.push(event),
  })
  const followUps = createFollowUpControls(workspace, () => false, view => followUps.render(view), () => ({ start: 0, end: 0 }))
  function render(reason, fromWorkspace = false) {
    const view = workspace.view()
    syncLocale(view.state)
    if (reason === 'status') { followUps.render(view); return }
    followUps.render(view)
    const nextTimeline = {
      fromWorkspace, reason, ready: view.ready, disconnected: view.disconnected, sending: view.sending,
      thread: view.thread, threads: view.state.threads, messages: view.thread?.messages,
      pendingMessage: view.pendingMessage, status: view.thread?.status, turnId: view.thread?.turnId,
      issues: view.state.issues, providers: view.state.providers, cwd: '/project',
      locale: currentLocale(), forking: view.forking, canRetry: view.canRetry,
    }
    const layoutOnly = isSendStartLayoutOnly(lastTimeline, nextTimeline)
    layoutOnlyLog.push(layoutOnly)
    timeline.show(view.thread, view.state, '/project', view.forking, view.canRetry, layoutOnly, view.pendingMessage)
    lastTimeline = nextTimeline
  }
  const reply = (cmd, fields) => workspace.receive({ requestId: cmd.requestId, ok: true, state: structuredClone(state), ...fields })
  const push = () => {
    state.revision++
    workspace.receive({ type: 'update', state: structuredClone(state) })
  }
  workspace.action('snapshot')
  reply(sent.shift())
  return {
    workspace, followUps, sent, state, triggered, layoutOnlyLog, reply, push, render,
    dispose: () => timeline.show(null, { projects: [], threads: [] }),
    messagesEl: dom.nodes.get('messages'), emptyEl: dom.nodes.get('empty'),
    followUpsEl: dom.nodes.get('followUps'), feedEl: dom.nodes.get('feed'),
  }
}

test('空闲首发与续聊同次渲染用户气泡与 thinkingRow 等待动画，并验证交接、语言切换与所有清理边界', async t => {
  const mod = await loadTimeline()
  const dom = installTimelineDom()
  const project = { id: 'p', name: '项目', path: '/project' }
  const providers = { codex: { available: true }, agy: { available: true }, offline: { available: false } }
  const state = { projects: [project], threads: [], providers, followUpMode: 'steer', revision: 1 }
  const h = createHarness(dom, state, { mod })
  t.after(() => { h.dispose(); dom.restore() })

  // 1. 空白 draft 且无效输入（仅空白或不可用执行器）不得出现气泡或等待动画。
  assert.equal(h.emptyEl.hidden, false)
  assert.equal(h.messagesEl.hidden, true)
  h.workspace.editDraft('   ')
  h.followUps.submit(false)
  assert.equal(h.sent.length, 0)
  assert.equal(h.messagesEl.hidden, true)
  assert.equal(h.messagesEl.children.length, 0)

  state.providers.codex.available = false
  h.push()
  h.workspace.editDraft('/bloodlust')
  h.followUps.submit(false)
  assert.equal(h.sent.length, 0)
  assert.equal(h.messagesEl.hidden, true)
  state.providers.codex.available = true
  h.push()

  // 2. 空白会话首发：saveSessionDraft 回执前用户气泡与 thinkingRow 同次同步出现，不伪造运行状态或提前触发嗜血。
  h.feedEl.scrollTop = 0
  h.workspace.editDraft('/bloodlust')
  h.followUps.submit(false)
  const save = h.sent.shift()
  assert.equal(save.type, 'saveSessionDraft')
  assert.equal(h.workspace.view().thread.status, 'idle')
  assert.equal(h.triggered.length, 0)
  assert.equal(h.layoutOnlyLog.at(-1), false)
  assert.equal(h.emptyEl.hidden, true)
  assert.equal(h.messagesEl.hidden, false)
  assert.equal(h.feedEl.scrollTop, h.feedEl.scrollHeight)
  assert.equal(h.messagesEl.children.length, 2)
  const [pendingNode, thinkingNode] = h.messagesEl.children
  assert.equal(pendingNode.classList.contains('is-pending'), true)
  assert.equal(pendingNode.dataset.pending, 'true')
  assert.equal(pendingNode.dataset.pendingLabel, '正在发送…')
  assert.equal(pendingNode.getAttribute('aria-busy'), 'true')
  assert.equal(thinkingNode.className, 'message activity work-line')
  assert.equal(thinkingNode.dataset.status, 'running')
  assert.equal(thinkingNode.getAttribute('role'), 'status')
  assert.equal(thinkingNode.querySelector('svg').classList.contains('active'), true)
  assert.equal(thinkingNode.textContent, '正在发送…')

  // 3. saveSessionDraft 回执到达且 startTurn 仍在途：复用同一对 DOM 节点，不重建不闪烁。
  const formal = { id: save.threadId, projectId: 'p', provider: 'codex', model: '', effort: '', isDraft: true, status: 'idle', draft: '', messages: [] }
  state.threads.push(formal)
  h.reply(save)
  const start = h.sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(h.messagesEl.children.length, 2)
  assert.equal(h.messagesEl.children[0], pendingNode)
  assert.equal(h.messagesEl.children[1], thinkingNode)

  // 4. pending 期间切换语言：原位更新文案为 Sending…，不重建节点。
  state.locale = 'en'
  h.push()
  assert.equal(h.messagesEl.children[0], pendingNode)
  assert.equal(h.messagesEl.children[1], thinkingNode)
  assert.equal(pendingNode.dataset.pendingLabel, 'Sending…')
  assert.equal(thinkingNode.textContent, 'Sending…')
  state.locale = 'zh-CN'
  h.push()
  assert.equal(thinkingNode.textContent, '正在发送…')

  // 5. 宿主先进入 starting（尚无正式用户消息）：由真实 working + thinking('正在连接执行器') 接替，无重复 thinking。
  Object.assign(formal, { isDraft: false, status: 'starting', turnId: 't1', startedAt: '2026-12-30T00:00:00Z' })
  h.push()
  assert.deepEqual(h.messagesEl.children.map(n => n.className), ['message user has-avatar is-pending', 'message work-timer has-avatar', 'message activity work-line'])
  assert.equal(h.messagesEl.children[2].textContent, '正在连接执行器')

  // 6. 正式用户消息（匹配 inputId）到达：替换 pending 气泡，不重复、不闪空、不提前触发嗜血。
  formal.messages = [{ id: 'u-1', inputId: start.inputId, turnId: 't1', role: 'user', text: '/bloodlust' }]
  h.push()
  assert.equal(h.emptyEl.hidden, true)
  assert.equal(h.messagesEl.hidden, false)
  assert.equal(h.messagesEl.children.length, 3)
  assert.equal(h.messagesEl.children[0].classList.contains('is-pending'), false)
  assert.equal(h.messagesEl.children[2].textContent, '正在连接执行器')
  assert.equal(h.triggered.length, 0)

  // 7. running -> startTurn 回执 -> Steer/Queue 仍走 layoutOnly 且保持语义 -> 首段回复。
  formal.status = 'running'
  h.push()
  assert.equal(h.messagesEl.children[2].textContent, '正在思考')
  assert.equal(h.triggered.length, 0)
  h.reply(start)
  assert.deepEqual(h.triggered, [{ threadId: formal.id, inputId: start.inputId, type: 'startTurn' }])
  h.workspace.editDraft('补充')
  h.followUps.submit(false)
  const steer = h.sent.shift()
  assert.equal(steer.type, 'followUp')
  assert.equal(steer.mode, 'steer')
  assert.equal(h.layoutOnlyLog.at(-1), true)
  assert.equal(h.workspace.view().pendingMessage, null)
  assert.equal(h.followUpsEl.hidden, false)
  assert.equal(h.followUpsEl.children[0].dataset.pending, 'true')
  assert.equal(h.messagesEl.children[2].textContent, '正在思考')
  formal.followUps = [{ id: steer.inputId, text: '补充', state: 'steering' }]
  h.reply(steer)
  h.workspace.editDraft('排队项')
  h.followUps.submit(true)
  const queued = h.sent.shift()
  assert.equal(queued.type, 'followUp')
  assert.equal(queued.mode, 'queue')
  assert.equal(h.layoutOnlyLog.at(-1), true)
  assert.equal(h.workspace.view().pendingMessage, null)
  formal.followUps = [...formal.followUps, { id: queued.inputId, text: '排队项', state: 'queued' }]
  h.reply(queued)
  formal.messages = [...formal.messages, { id: 'a-1', turnId: 't1', role: 'assistant', text: '首段回复' }]
  h.push()
  assert.equal(h.messagesEl.children.length, 3)
  assert.equal(h.messagesEl.children[2].textContent, '首段回复')

  // 8. 空闲续聊（含 completedTurns 折叠）：用户气泡与 thinkingRow 同次出现，失败/取消/断连/切会话均正确清理或隔离。
  formal.status = 'completed'
  formal.followUps = []
  formal.completedTurns = { t1: { startedAt: '2026-12-30T00:00:00Z', completedAt: '2026-12-30T00:00:02Z' } }
  const other = { id: 'b', projectId: 'p', provider: 'codex', title: 'B', status: 'idle', draft: '', messages: [] }
  state.threads.push(other)
  h.push()
  const baseCount = h.messagesEl.children.length
  h.workspace.editDraft('续聊失败')
  h.followUps.submit(false)
  const failCmd = h.sent.shift()
  assert.equal(failCmd.type, 'startTurn')
  assert.equal(h.messagesEl.children.length, baseCount + 2)
  assert.equal(h.messagesEl.children.at(-2).classList.contains('is-pending'), true)
  assert.equal(h.messagesEl.children.at(-1).textContent, '正在发送…')
  // 失败清理（保留当前内存输入）
  h.reply(failCmd, { ok: false, error: '失败' })
  assert.equal(h.messagesEl.children.length, baseCount)
  assert.equal(h.workspace.view().draft, '续聊失败')

  // 取消清理
  h.followUps.submit(false)
  const cancelCmd = h.sent.shift()
  assert.equal(h.messagesEl.children.length, baseCount + 2)
  h.reply(cancelCmd, { ok: false, cancelled: true })
  assert.equal(h.messagesEl.children.length, baseCount)

  // 切会话隔离，切回后仍在途则恢复，随后断连清理
  h.followUps.submit(false)
  assert.equal(h.sent.shift().type, 'startTurn')
  assert.equal(h.messagesEl.children.length, baseCount + 2)
  h.workspace.select('p', 'b')
  assert.equal(h.messagesEl.hidden, true)
  assert.equal(h.messagesEl.children.length, 0)
  h.workspace.select('p', formal.id)
  assert.equal(h.messagesEl.children.length, baseCount + 2)
  assert.equal(h.messagesEl.children.at(-1).textContent, '正在发送…')
  h.workspace.receive({ type: 'disconnected' })
  assert.equal(h.messagesEl.children.length, baseCount)
  assert.equal(h.workspace.view().pendingMessage, null)

  // saveSessionDraft 失败（空白草稿回到空态）
  h.workspace.action('snapshot')
  h.reply(h.sent.shift())
  h.workspace.select('p', 'b')
  h.workspace.action('newSession', 'p')
  h.workspace.editDraft('首发失败')
  h.followUps.submit(false)
  const badSave = h.sent.shift()
  assert.equal(badSave.type, 'saveSessionDraft')
  assert.equal(h.messagesEl.hidden, false)
  assert.equal(h.messagesEl.children.length, 2)
  h.reply(badSave, { ok: false, error: '磁盘不可写' })
  assert.equal(h.messagesEl.hidden, true)
  assert.equal(h.emptyEl.hidden, false)
  assert.equal(h.messagesEl.children.length, 0)
  assert.equal(h.workspace.view().draft, '首发失败')
})

function installRichTimelineDom() {
  class FakeElement {
    constructor(tag, className = '') {
      this.tagName = String(tag).toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
      this.dataset = {}
      this.style = { setProperty() {}, removeProperty() {} }
      this.hidden = false
      this.disabled = false
      this.open = false
      this.title = ''
      this.value = ''
      this.tabIndex = 0
      this.href = ''
      this.clientWidth = 800
      this.clientHeight = 600
      this.scrollTop = 0
      this.scrollLeft = 0
      this.scrollHeight = 1000
      this.parentNode = null
      this.children = []
      this._attrs = new Map()
      this._listeners = new Map()
      this._classes = new Set(String(className || '').split(/\s+/).filter(Boolean))
      this.classList = {
        add: (...cs) => cs.forEach(c => c && this._classes.add(c)),
        remove: (...cs) => cs.forEach(c => this._classes.delete(c)),
        toggle: (c, force) => ((force === undefined ? !this._classes.has(c) : force) ? this._classes.add(c) : this._classes.delete(c)),
        contains: c => this._classes.has(c),
      }
    }
    get isConnected() {
      let cur = this
      while (cur.parentNode) cur = cur.parentNode
      return Boolean(cur._root)
    }
    get firstChild() { return this.children[0] || null }
    get firstElementChild() { return this.children.find(c => c instanceof FakeElement) || null }
    get lastElementChild() {
      for (let i = this.children.length - 1; i >= 0; i--) if (this.children[i] instanceof FakeElement) return this.children[i]
      return null
    }
    get nextSibling() {
      if (!this.parentNode) return null
      const i = this.parentNode.children.indexOf(this)
      return i >= 0 ? this.parentNode.children[i + 1] || null : null
    }
    get textContent() {
      if (this._text !== undefined) return this._text
      return this.children.map(child => child.textContent).join('')
    }
    set textContent(value) {
      this._text = String(value)
      this.children = []
    }
    get className() { return [...this._classes].join(' ') }
    set className(value) {
      this._classes.clear()
      for (const c of String(value || '').split(/\s+/)) if (c) this._classes.add(c)
    }
    setAttribute(k, v) {
      if (k === 'class') this.className = String(v)
      else this._attrs.set(k, String(v))
    }
    getAttribute(k) { return k === 'class' ? this.className : this._attrs.get(k) ?? null }
    removeAttribute(k) {
      if (k === 'class') this.className = ''
      else this._attrs.delete(k)
    }
    hasAttribute(k) { return k === 'class' ? Boolean(this.className) : this._attrs.has(k) }
    getBoundingClientRect() { return { left: 120, right: 680, top: 0, bottom: 600, width: 560, height: 600 } }
    matches(selector) {
      return selector.split(',').some(part => {
        const sel = part.trim()
        if (sel === '[hidden]') return Boolean(this.hidden)
        if (sel.startsWith('.')) return this._classes.has(sel.slice(1))
        return this.tagName === sel.toUpperCase()
      })
    }
    closest(selector) {
      let cur = this
      while (cur instanceof FakeElement) {
        if (cur.matches(selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, [])
      this._listeners.get(type).push(fn)
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type)
      if (!list) return
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    }
    dispatchEvent(event) {
      event.target ??= this
      event.preventDefault ??= () => {}
      for (const fn of this._listeners.get(event.type) ?? []) fn(event)
    }
    click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }) }
    append(...nodes) {
      delete this._text
      for (const raw of nodes) {
        if (raw == null || raw === '') continue
        const item = typeof raw === 'string' ? { textContent: raw, parentNode: null, remove() {} } : raw
        if (item.parentNode) item.remove()
        item.parentNode = this
        this.children.push(item)
      }
    }
    insertBefore(raw, ref) {
      delete this._text
      const item = typeof raw === 'string' ? { textContent: raw, parentNode: null, remove() {} } : raw
      if (item.parentNode) item.remove()
      item.parentNode = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i < 0) this.children.push(item)
      else this.children.splice(i, 0, item)
    }
    replaceChildren(...nodes) {
      delete this._text
      for (const child of this.children) child.parentNode = null
      this.children = []
      this.append(...nodes)
    }
    remove() {
      if (!this.parentNode) return
      const i = this.parentNode.children.indexOf(this)
      if (i >= 0) this.parentNode.children.splice(i, 1)
      this.parentNode = null
    }
    cloneNode() {
      const copy = new FakeElement(this.tagName, this.className)
      copy.dataset = { ...this.dataset }
      if (this._text !== undefined) copy._text = this._text
      for (const [k, v] of this._attrs) copy.setAttribute(k, v)
      for (const child of this.children) copy.append(child.cloneNode ? child.cloneNode() : child.textContent)
      return copy
    }
    querySelector(sel) {
      for (const child of this.children) {
        if (!(child instanceof FakeElement)) continue
        if (child.matches(sel)) return child
        const hit = child.querySelector(sel)
        if (hit) return hit
      }
      return null
    }
    querySelectorAll(sel) {
      const out = []
      for (const child of this.children) {
        if (!(child instanceof FakeElement)) continue
        if (child.matches(sel)) out.push(child)
        out.push(...child.querySelectorAll(sel))
      }
      return out
    }
  }
  class FakeDetailsElement extends FakeElement {}
  const makeEl = tag => (String(tag).toLowerCase() === 'details' ? new FakeDetailsElement(tag) : new FakeElement(tag))

  const root = makeEl('html')
  root._root = true
  const body = makeEl('body')
  root.append(body)
  const nodes = new Map()
  for (const id of ['feed', 'messages', 'changes', 'agentFeed', 'attention', 'timelineMinimap',
    'layouts', 'latest', 'empty', 'review', 'conversation', 'return', 'agentPane', 'issuePage',
    'companion']) {
    const node = makeEl('div')
    nodes.set(id, node)
    body.append(node)
  }
  for (const layout of ['inline', 'split', 'full']) {
    const btn = makeEl('button')
    btn.dataset.layout = layout
    nodes.get('layouts').append(btn)
  }

  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    Element: globalThis.Element,
    HTMLDetailsElement: globalThis.HTMLDetailsElement,
    ResizeObserver: globalThis.ResizeObserver,
    getComputedStyle: globalThis.getComputedStyle,
    CSS: globalThis.CSS,
  }
  globalThis.Element = FakeElement
  globalThis.HTMLDetailsElement = FakeDetailsElement
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '51px' })
  globalThis.CSS = { supports: () => false }
  globalThis.window = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    webkit: { messageHandlers: { workFiles: { postMessage() {} } } },
  }
  globalThis.document = {
    body,
    documentElement: root,
    getElementById: id => nodes.get(id) || null,
    createElement: makeEl,
    createElementNS: (ns, tag) => Object.assign(makeEl(tag), { namespaceURI: ns }),
    createTextNode: text => ({ textContent: String(text), parentNode: null, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  return {
    nodes,
    restore() {
      syncLocale({ locale: 'zh-CN' })
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
      }
    },
  }
}

test('同一会话 zh-CN→en→zh-CN 覆盖进行中、完成、追问、取消、等待、失败、历史、审批 pending 与控制行为', async t => {
  const mod = await loadTimeline()
  const dom = installRichTimelineDom()
  const messagesEl = dom.nodes.get('messages')
  const changesEl = dom.nodes.get('changes')
  const layoutsEl = dom.nodes.get('layouts')
  const returnEl = dom.nodes.get('return')
  const readCalls = []
  let readResult = null
  let currentThread
  let currentState
  const timeline = mod.createTimeline(
    () => timeline.show(currentThread, currentState, '/repo'),
    id => { readCalls.push(id); return Promise.resolve(readResult) },
    () => Promise.resolve(null),
    () => {},
    {},
    { cite: () => false },
  )
  t.after(() => { timeline.show(null, { threads: [] }); dom.restore() })

  const showIn = (locale, thread, state = { threads: [thread] }) => {
    currentThread = thread
    currentState = { ...state, locale }
    syncLocale(currentState)
    timeline.show(currentThread, currentState, '/repo')
  }

  const singleDiff = '--- a/src/one.ts\n+++ b/src/one.ts\n-old\n+new\n'
  const multiDiff = '--- a/src/a.ts\n+++ b/src/a.ts\n-1\n+2\n--- a/src/b.ts\n+++ b/src/b.ts\n-3\n+4\n'
  const baseStarted = '2026-12-30T00:00:00.000Z'

  // 1. 历史（含 Codex 旧步骤兼容）+ 完成 + 追问折叠 + 失败压缩 + 计划清单 + 延迟读取失败/重试 + 伪造待确认标题的非 pending diff
  const historyThread = {
    id: 'same-thread',
    provider: 'codex',
    status: 'completed',
    turnId: 't2',
    startedAt: baseStarted,
    completedTurns: {
      t1: { startedAt: baseStarted, completedAt: '2026-12-30T00:01:05.000Z' },
    },
    messages: [
      { id: 'u-hist', role: 'user', turnId: 't1', text: '历史提问原文' },
      { id: 'old-skip', role: 'step', turnId: 't1', provider: 'codex', title: '分析', text: '' },
      { id: 'old-cmd', role: 'step', turnId: 't1', provider: 'codex', title: '执行命令', status: 'completed', text: '', summary: 'ls' },
      { id: 'old-cmp', role: 'step', turnId: 't1', provider: 'codex', kind: 'tool', title: '压缩上下文', status: 'failed', text: 'RAW_CMP_ERR' },
      { id: 'u-steer', role: 'user', turnId: 't1', text: '追问原文', steeredAt: '2026-12-30T00:00:10.000Z' },
      { id: 'read-pair', role: 'step', turnId: 't1', kind: 'read', status: 'completed', summary: 'src/a.ts、src/b.ts', text: 'ok' },
      { id: 'fail-step', role: 'step', turnId: 't1', kind: 'command', status: 'failed', title: '原始命令标题', summary: 'npm test', exitCode: 2, text: '' },
      { id: 'lazy-step', role: 'step', turnId: 't1', kind: 'tool', status: 'completed', title: '', summary: '', text: null },
      { id: 'plan-step', role: 'step', turnId: 't1', kind: 'plan', status: 'completed', title: '计划原文', text: '- [>] 正在做的项\n- [x] 完成的项\n- [ ] 待办的项' },
      { id: 'spoof-diff', role: 'diff', turnId: 't1', title: '待确认 · 伪造标题', text: singleDiff },
      { id: 'multi-diff', role: 'diff', turnId: 't1', title: '', text: multiDiff },
      { id: 'a-final', role: 'assistant', turnId: 't1', text: '最终答复原文' },
    ],
  }

  // Inline: check fold, spoofed non-pending diff link, failed compaction, plan labels, lazy read error & retry, and zh-CN -> en -> zh-CN.
  showIn('zh-CN', historyThread)
  const foldsZh = messagesEl.querySelectorAll('.turn-fold-toggle')
  assert.deepEqual(foldsZh.map(b => b.textContent), ['工作了 1 分 5 秒', '继续工作了 55 秒'])
  foldsZh[0].click()
  foldsZh[1].click()
  const foldToggleZh = foldsZh[0]
  assert.equal(foldToggleZh.getAttribute('aria-expanded'), 'true')

  // Expand lazy step and fail readStep once, and expand failed command step to inspect outputPanel.
  const lazyDetails = messagesEl.querySelectorAll('details').find(d => d.dataset.kind === 'tool')
  assert.ok(lazyDetails)
  lazyDetails.querySelector('summary').click()
  const failDetails = messagesEl.querySelectorAll('details').find(d => d.dataset.kind === 'command')
  assert.ok(failDetails)
  failDetails.querySelector('summary').click()
  const planDetails = messagesEl.querySelectorAll('details').find(d => d.dataset.kind === 'plan')
  assert.ok(planDetails)
  planDetails.querySelector('summary').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(lazyDetails.textContent, /无法读取输出，重新展开可重试。/)
  assert.ok(failDetails.textContent.includes('无输出'))
  assert.equal(readCalls.length, 1)

  // Switch to en: everything re-renders in English while keeping DOM identity, expanded states and raw text.
  showIn('en', historyThread)
  assert.equal(messagesEl.querySelectorAll('.turn-fold-toggle')[0], foldToggleZh)
  assert.equal(foldToggleZh.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(messagesEl.querySelectorAll('.turn-fold-toggle').map(b => b.textContent), ['Worked for 1m 5s', 'Continued working for 55 s'])
  assert.match(lazyDetails.textContent, /Unable to load output\. Reopen to retry\./)
  assert.equal(readCalls.length, 1, '语言切换不得重复触发失败步骤的读取请求')
  assert.ok(messagesEl.textContent.includes('历史提问原文'))
  assert.ok(messagesEl.textContent.includes('追问原文'))
  assert.ok(messagesEl.textContent.includes('最终答复原文'))
  assert.ok(messagesEl.textContent.includes('RAW_CMP_ERR'))
  assert.ok(messagesEl.textContent.includes('Context compaction failed'))
  assert.ok(messagesEl.textContent.includes('View details'))
  assert.ok(messagesEl.textContent.includes('No output'))
  assert.ok(messagesEl.textContent.includes('Exit 2'))
  assert.ok(messagesEl.textContent.includes('src/a.ts, src/b.ts'))
  const planMarksEn = messagesEl.querySelectorAll('.task-mark').map(m => m.getAttribute('aria-label'))
  assert.deepEqual(planMarksEn, ['In progress', 'Completed', 'To do'])
  const spoofRowEn = messagesEl.querySelectorAll('details').find(d => d.classList.contains('change') && d.textContent.includes('src/one.ts'))
  assert.ok(spoofRowEn.querySelector('a'), '标题含“待确认”但无 pending 状态时应按普通文件链接渲染')
  const multiRowEn = messagesEl.querySelectorAll('details').find(d => d.classList.contains('change') && d.textContent.includes('files changed'))
  assert.ok(multiRowEn.textContent.includes('2 files changed'))

  // Reopen lazy step after failure: should retry and succeed without altering content.
  readResult = 'LAZY_OUTPUT_原文'
  lazyDetails.querySelector('summary').click()
  lazyDetails.querySelector('summary').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readCalls.length, 2)
  assert.ok(lazyDetails.textContent.includes('LAZY_OUTPUT_原文'))

  // Switch back to zh-CN.
  showIn('zh-CN', historyThread)
  assert.deepEqual(messagesEl.querySelectorAll('.turn-fold-toggle').map(b => b.textContent), ['工作了 1 分 5 秒', '继续工作了 55 秒'])
  assert.ok(messagesEl.textContent.includes('上下文压缩失败'))
  assert.ok(messagesEl.textContent.includes('查看详情'))
  assert.ok(messagesEl.textContent.includes('2 个文件改动'))
  assert.deepEqual(messagesEl.querySelectorAll('.task-mark').map(m => m.getAttribute('aria-label')), ['进行中', '已完成', '待办'])

  // 2. 进行中（preparingWorktree -> running live step -> running waiting subagent）+ 取消 + 等待审批 pending diff（单/多文件）
  const liveThread = {
    id: 'same-thread',
    provider: 'codex',
    status: 'running',
    turnId: 't3',
    startedAt: baseStarted,
    preparingWorktree: true,
    messages: [
      { id: 'u3', role: 'user', turnId: 't3', text: 'LIVE_USER_原文' },
      { id: 's3a', role: 'step', turnId: 't3', kind: 'command', status: 'running', title: 'Run', summary: 'npm test', text: '' },
      { id: 's3b', role: 'step', turnId: 't3', kind: 'read', status: 'completed', summary: 'a.ts', text: 'ok' },
    ],
  }
  showIn('zh-CN', liveThread)
  assert.ok(messagesEl.textContent.includes('正在准备工作树…'))
  assert.ok(messagesEl.textContent.includes('正在运行'))
  const liveGroupToggle = messagesEl.querySelector('.work-toggle')
  assert.ok(liveGroupToggle)
  liveGroupToggle.click()
  const liveCmdDetails = messagesEl.querySelectorAll('details').find(d => d.dataset.kind === 'command')
  assert.ok(liveCmdDetails)
  liveCmdDetails.querySelector('summary').click()
  assert.ok(liveCmdDetails.textContent.includes('等待命令输出…'))
  showIn('en', liveThread)
  assert.ok(messagesEl.textContent.includes('Preparing worktree…'))
  assert.ok(messagesEl.textContent.includes('Running'))
  assert.ok(liveCmdDetails.textContent.includes('Waiting for command output…'))

  // Running subagents waiting state (1 vs 2)
  const waitSubagentThread = {
    ...liveThread,
    preparingWorktree: false,
    messages: [
      { id: 'u3', role: 'user', turnId: 't3', text: 'LIVE_USER_原文' },
      { id: 'ag-1', role: 'agent', turnId: 't3', status: 'running', title: 'RAW_AGENT_1' },
    ],
  }
  showIn('en', waitSubagentThread)
  assert.equal(messagesEl.querySelectorAll('.work-line').at(-1).textContent, 'Waiting for 1 subagent')
  showIn('zh-CN', waitSubagentThread)
  assert.equal(messagesEl.querySelectorAll('.work-line').at(-1).textContent, '正在等待 1 个子智能体')
  const waitTwoSubagents = {
    ...waitSubagentThread,
    messages: [...waitSubagentThread.messages, { id: 'ag-2', role: 'agent', turnId: 't3', status: 'running', title: 'RAW_AGENT_2' }],
  }
  showIn('en', waitTwoSubagents)
  assert.equal(messagesEl.querySelectorAll('.work-line').at(-1).textContent, 'Waiting for 2 subagents')
  showIn('zh-CN', waitTwoSubagents)
  assert.equal(messagesEl.querySelectorAll('.work-line').at(-1).textContent, '正在等待 2 个子智能体')

  // Cancelling state
  const cancellingThread = { ...liveThread, status: 'cancelling', preparingWorktree: false, messages: [{ id: 'u3', role: 'user', turnId: 't3', text: 'LIVE_USER_原文' }] }
  showIn('en', cancellingThread)
  assert.equal(messagesEl.querySelectorAll('.work-line').at(-1).textContent, 'Stopping')
  showIn('zh-CN', cancellingThread)
  assert.equal(messagesEl.querySelectorAll('.work-line').at(-1).textContent, '正在停止')

  // Waiting approval in split review layout: single-file & multi-file pending diffs keep Pending prefix and never turn into links.
  const waitingThread = {
    id: 'same-thread',
    provider: 'codex',
    status: 'waiting',
    turnId: 't3',
    startedAt: baseStarted,
    messages: [{ id: 'u3', role: 'user', turnId: 't3', text: 'APPROVAL_RAW' }],
    approvals: [
      { id: 'ap1', title: 'Edit one.ts', detail: singleDiff },
      { id: 'ap2', title: '', detail: multiDiff },
      { id: 'ap3', title: '', detail: singleDiff },
    ],
  }
  showIn('zh-CN', waitingThread)
  layoutsEl.querySelectorAll('button').find(b => b.dataset.layout === 'full').click()
  assert.equal(returnEl.textContent, '返回确认')
  const summariesZh = changesEl.querySelectorAll('summary')
  assert.deepEqual(summariesZh.map(s => s.querySelector('.work-subject').textContent), [
    '待确认 · Edit one.ts',
    '待确认 · 2 个文件改动',
    '待确认 · src/one.ts',
  ])
  for (const s of summariesZh) assert.equal(s.querySelector('a'), null, '待审批 diff 不得渲染成文件链接')

  showIn('en', waitingThread)
  assert.equal(returnEl.textContent, 'Back to approval')
  const summariesEn = changesEl.querySelectorAll('summary')
  assert.deepEqual(summariesEn.map(s => s.querySelector('.work-subject').textContent), [
    'Pending · Edit one.ts',
    'Pending · 2 files changed',
    'Pending · src/one.ts',
  ])
  for (const s of summariesEn) assert.equal(s.querySelector('a'), null, '英文待审批 diff 不得丢失 Pending 或变成文件链接')

  showIn('zh-CN', waitingThread)
  assert.deepEqual(changesEl.querySelectorAll('summary').map(s => s.querySelector('.work-subject').textContent), [
    '待确认 · Edit one.ts',
    '待确认 · 2 个文件改动',
    '待确认 · src/one.ts',
  ])
})

test('内置系统步骤标题在单步、展开历史、分组与 tooltip 下随 zh-CN→en→zh-CN 翻译，外部标题/错配 kind/未知 provider 保持原样', async t => {
  const mod = await loadTimeline()
  const dom = installRichTimelineDom()
  const messagesEl = dom.nodes.get('messages')
  const timeline = mod.createTimeline(
    () => {},
    () => Promise.resolve(null),
    () => Promise.resolve(null),
    () => {},
    {},
    { cite: () => false },
  )
  t.after(() => { timeline.show(null, { threads: [] }); dom.restore() })

  const showIn = (locale, thread) => {
    const state = { threads: [thread], locale }
    syncLocale(state)
    timeline.show(thread, state, '/repo')
  }

  // Completed history turn containing real codex & agy protocol titles plus external/mismatched/unknown-provider steps.
  const historyThread = {
    id: 'step-title-thread',
    provider: 'codex',
    status: 'completed',
    turnId: 't1',
    messages: [
      { id: 'u1', role: 'user', turnId: 't1', text: 'USER_RAW_保留' },
      { id: 's-codex-cmd', role: 'step', turnId: 't1', provider: 'codex', kind: 'command', status: 'completed', title: '执行命令', summary: 'pwd', text: '/repo' },
      { id: 's-codex-read', role: 'step', turnId: 't1', provider: 'codex', kind: 'read', status: 'completed', title: '读取文件', summary: 'src/a.ts', text: 'code' },
      { id: 's-agy-edit', role: 'step', turnId: 't1', provider: 'agy', kind: 'edit', status: 'completed', title: '修改文件', summary: 'src/b.ts', text: 'diff' },
      { id: 's-codex-web', role: 'step', turnId: 't1', provider: 'codex', kind: 'web', status: 'completed', title: '搜索网页', summary: 'query 词', text: 'res' },
      { id: 's-codex-plan', role: 'step', turnId: 't1', provider: 'codex', kind: 'plan', status: 'completed', title: '制定计划', summary: '', text: '- [x] 完成原文' },
      { id: 's-codex-reason', role: 'step', turnId: 't1', provider: 'codex', kind: 'reasoning', status: 'completed', title: '分析', summary: '', text: '思考原文' },
      { id: 's-mismatch', role: 'step', turnId: 't1', provider: 'codex', kind: 'read', status: 'completed', title: '执行命令', summary: 'x.ts', text: 'ok' },
      { id: 's-unknown-prov', role: 'step', turnId: 't1', provider: 'external-mcp', kind: 'command', status: 'completed', title: '执行命令', summary: 'ext', text: 'ok' },
      { id: 's-external-title', role: 'step', turnId: 't1', provider: 'codex', kind: 'tool', status: 'completed', title: '自定义外部步骤', summary: 'raw-arg', text: 'ok' },
      { id: 's-empty-title', role: 'step', turnId: 't1', provider: 'codex', kind: 'tool', status: 'completed', title: '工具步骤', summary: '', text: '' },
    ],
  }

  const readSteps = () => messagesEl.querySelectorAll('.step').map(step => {
    const label = step.querySelector('.work-label')
    return {
      action: label?.querySelector('.work-action')?.textContent ?? '',
      tooltip: label?.title ?? '',
      text: label?.textContent ?? '',
    }
  })

  // Expand all grouped activity rows before checking expanded history items.
  showIn('zh-CN', historyThread)
  for (const toggle of messagesEl.querySelectorAll('.work-toggle')) toggle.click()
  const zhSteps = readSteps()
  assert.equal(zhSteps.find(s => s.text.includes('pwd'))?.action, '执行命令')
  assert.equal(zhSteps.find(s => s.text.includes('src/b.ts'))?.action, '修改文件')

  // Switch to en: built-in system titles & tooltips translate; mismatched kind / unknown provider / external titles stay intact.
  showIn('en', historyThread)
  const enSteps = readSteps()
  const byText = needle => enSteps.find(s => s.text.includes(needle))
  assert.equal(byText('pwd').action, 'Run command')
  assert.ok(byText('pwd').tooltip.includes('Run command') && !/[\u4e00-\u9fff]/.test(byText('pwd').tooltip))
  assert.equal(byText('src/a.ts').action, 'Read file')
  assert.ok(byText('src/a.ts').tooltip.includes('Read file') && !/[\u4e00-\u9fff]/.test(byText('src/a.ts').tooltip))
  assert.equal(byText('src/b.ts').action, 'Modify file')
  assert.ok(byText('src/b.ts').tooltip.includes('Modify file') && !/[\u4e00-\u9fff]/.test(byText('src/b.ts').tooltip))
  assert.equal(byText('query 词').action, 'Web search')
  assert.ok(byText('query 词').tooltip.includes('Web search') && !byText('query 词').tooltip.includes('搜索网页'))
  const planStep = enSteps.find(s => s.action === 'Create plan')
  assert.ok(planStep && planStep.tooltip.includes('Create plan') && !/[\u4e00-\u9fff]/.test(planStep.tooltip))
  const reasonStep = enSteps.find(s => s.action === 'Analysis')
  assert.ok(reasonStep && reasonStep.tooltip.includes('Analysis') && !/[\u4e00-\u9fff]/.test(reasonStep.tooltip))
  assert.equal(byText('x.ts').action, '执行命令')
  assert.equal(byText('ext').action, '执行命令')
  assert.equal(byText('raw-arg').action, '自定义外部步骤')
  assert.equal(enSteps.find(s => s.action === 'Tool step')?.tooltip, 'Tool step')

  // Switch back to zh-CN.
  showIn('zh-CN', historyThread)
  const backSteps = readSteps()
  assert.equal(backSteps.find(s => s.text.includes('pwd'))?.action, '执行命令')
  assert.equal(backSteps.find(s => s.text.includes('src/b.ts'))?.action, '修改文件')
  assert.equal(backSteps.find(s => s.action === '制定计划')?.tooltip, '制定计划')

  // Live grouped activity row (active tooltip & action) + non-active running step label/tooltip.
  const liveGrouped = {
    id: 'step-title-thread',
    provider: 'codex',
    status: 'running',
    turnId: 't2',
    startedAt: '2026-12-30T00:00:00.000Z',
    messages: [
      { id: 'u2', role: 'user', turnId: 't2', text: 'LIVE_RAW' },
      { id: 'l1', role: 'step', turnId: 't2', provider: 'codex', kind: 'plan', status: 'running', title: '制定计划', summary: '', text: '- [>] 正在执行原文' },
      { id: 'l2', role: 'step', turnId: 't2', provider: 'agy', kind: 'edit', status: 'running', title: '修改文件', summary: 'app.ts', text: 'diff' },
    ],
  }
  showIn('en', liveGrouped)
  const progressEn = messagesEl.querySelectorAll('.work-progress').at(-1)
  assert.ok(progressEn.title.includes('Modify file') && !/[\u4e00-\u9fff]/.test(progressEn.title))
  assert.equal(progressEn.querySelector('.work-action')?.textContent, 'Editing')
  assert.equal(progressEn.querySelector('.work-subject')?.textContent, 'app.ts')
  showIn('zh-CN', liveGrouped)
  assert.ok(messagesEl.querySelectorAll('.work-progress').at(-1).title.includes('修改文件'))

  // Grouped row without `current.live` (tail is an agent running after a running step group -> falls into `!active` branch).
  const nonActiveLive = {
    id: 'step-title-thread',
    provider: 'codex',
    status: 'running',
    turnId: 't3',
    startedAt: '2026-12-30T00:00:00.000Z',
    messages: [
      { id: 'u3', role: 'user', turnId: 't3', text: 'LIVE_RAW_3' },
      { id: 'n1', role: 'step', turnId: 't3', provider: 'codex', kind: 'command', status: 'running', title: '执行命令', summary: 'cargo test', text: '' },
      { id: 'n2', role: 'step', turnId: 't3', provider: 'codex', kind: 'search', status: 'completed', title: '搜索', summary: 'foo', text: '' },
      { id: 'ag', role: 'agent', turnId: 't3', provider: 'codex', status: 'running', title: 'Worker' },
    ],
  }
  showIn('en', nonActiveLive)
  const nonActiveSubjectEn = messagesEl.querySelectorAll('.work-progress').at(-1).querySelector('.work-subject')
  assert.equal(nonActiveSubjectEn.textContent, 'Run command  cargo test')
  assert.equal(nonActiveSubjectEn.title, 'Run command  cargo test')
  showIn('zh-CN', nonActiveLive)
  const nonActiveSubjectZh = messagesEl.querySelectorAll('.work-progress').at(-1).querySelector('.work-subject')
  assert.equal(nonActiveSubjectZh.textContent, '执行命令  cargo test')
  assert.equal(nonActiveSubjectZh.title, '执行命令  cargo test')
})
