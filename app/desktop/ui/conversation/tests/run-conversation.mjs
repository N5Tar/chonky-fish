import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { buildSync } from 'esbuild'
import { conversationEsbuildOptions, readConversationLicense, readConversationStyles } from '../build.mjs'
import { messageSpeakerSignature, resolveConversationSpeakers, resolveMessageAvatarLayout } from '../algorithms/avatar-layout.ts'
import { classifyComposerKeydown, isComposingEvent, resolveComposerButtonState, shouldClearDraftAfterSend, willPasteOverflow } from '../algorithms/composer.ts'
import { captureScrollAnchor, computeAnchorScrollTop, findFirstVisibleRowIndex, isNearBottom } from '../algorithms/scroll.ts'
import { createScrollController, reconcileRows } from '../timeline.ts'
import { bindComposerInteractions, createComposerElement } from '../composer.ts'
import { applyMessageAvatar, createStandardMessageRow } from '../row.ts'
import { copyText } from '../actions.ts'

function createFakeEl(tag, className = '') {
  const attrs = new Map()
  const classes = new Set(String(className || '').split(/\s+/).filter(Boolean))
  const listeners = new Map()
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    dataset: {},
    style: { setProperty() {} },
    hidden: false,
    disabled: false,
    readOnly: false,
    value: '',
    maxLength: -1,
    selectionStart: 0,
    selectionEnd: 0,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    clientWidth: 0,
    offsetWidth: 0,
    children: [],
    parentNode: null,
    get firstChild() { return this.children[0] ?? null },
    get nextSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.children.indexOf(this)
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null
    },
    get textContent() { return this._text ?? '' },
    set textContent(v) { this._text = String(v ?? ''); this.children = [] },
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
    setAttribute: (k, v) => { attrs.set(k, String(v)); if (k === 'hidden') node.hidden = true; if (k === 'disabled') node.disabled = true; if (k === 'maxlength') node.maxLength = Number(v) },
    getAttribute: k => attrs.get(k) ?? null,
    hasAttribute: k => attrs.has(k),
    removeAttribute: k => attrs.delete(k),
    append(...xs) {
      for (const x of xs) {
        if (!x) continue
        if (typeof x === 'string') { this._text = (this._text || '') + x; continue }
        x.remove?.()
        x.parentNode = this
        this.children.push(x)
      }
    },
    insertBefore(child, ref) {
      child.remove?.()
      child.parentNode = this
      if (!ref) { this.children.push(child); return child }
      const idx = this.children.indexOf(ref)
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
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(event) {
      event.target = event.target ?? this
      event.currentTarget = this
      let prevented = false
      event.preventDefault = () => { prevented = true; event.defaultPrevented = true }
      for (const fn of listeners.get(event.type) ?? []) fn(event)
      return !prevented
    },
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: this.clientWidth, height: this.clientHeight } },
  }
  return node
}

function installFakeDocument(t) {
  const prev = globalThis.document
  globalThis.document = {
    createElement: tag => createFakeEl(tag),
    createElementNS: (_ns, tag) => createFakeEl(tag),
  }
  t.after(() => {
    if (prev === undefined) delete globalThis.document
    else globalThis.document = prev
  })
}

test('公共会话模块不依赖工作台全局、workspace 或原生桥，且满足安全扫描约束', () => {
  const root = new URL('../', import.meta.url)
  for (const rel of readdirSync(root, { recursive: true })) {
    const file = String(rel).replaceAll('\\', '/')
    if (!/\.(?:js|jsx|ts|tsx|mjs|css)$/.test(file) || file.startsWith('tests/')) continue
    const text = readFileSync(new URL(file, root), 'utf8')
    assert.doesNotMatch(text, /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|\bfetch\(|clipboard\??\.read|localStorage/, file)
    assert.doesNotMatch(text, /window\.webkit|messageHandlers|\bworkspace\.|getElementById\(['"](?:companion|draftBox|feed|messages|composer)['"]\)/, file)
    if (file !== 'build.mjs') {
      assert.doesNotMatch(text, /__MARKDOWN_CACHE_CHARS__|__WORK_COMPOSER__|__IMAGE_SCHEME__|__WORK_PATH_LIMIT__|__WORK_PREVIEW_LIMITS__/, file)
    }
  }
})

test('头像布局与连续发言人合并算法保持宽窄边界精确', t => {
  installFakeDocument(t)
  assert.equal(resolveMessageAvatarLayout(51, 51, 51), 'outside')
  assert.equal(resolveMessageAvatarLayout(51.9, 51, 51), 'outside')
  assert.equal(resolveMessageAvatarLayout(50.9, 51, 51), 'header')
  assert.equal(resolveMessageAvatarLayout(80, 40, 51), 'header')
  assert.equal(resolveMessageAvatarLayout(100, 100, 0), 'header')

  const speakers = resolveConversationSpeakers([
    { id: 'u1', role: 'user', turnId: 't1' },
    { id: 'u2', role: 'user', turnId: 't1' },
    { id: 'u3', role: 'user', turnId: 't2' },
    { id: 'a1', role: 'assistant', turnId: 't1' },
    { id: 'a2', role: 'assistant', turnId: 't1' },
    { id: 'a3', role: 'assistant', turnId: 't2' },
    { id: 's1', role: 'system' },
    { id: 'a4', role: 'assistant' },
    { id: 'a5', role: 'assistant' },
    { id: 'u4', role: 'user' },
    { id: 'u5', role: 'user' },
  ], { assistantCharacter: 'fish' })

  assert.deepEqual(speakers.map(s => s && [s.kind, s.showAvatar, s.continued, s.character]), [
    ['owner', true, false, ''],
    ['owner', false, true, ''],
    ['owner', true, false, ''],
    ['main', true, false, 'fish'],
    ['main', true, false, 'fish'],
    ['main', true, false, 'fish'],
    null,
    ['main', true, false, 'fish'],
    ['main', true, false, 'fish'],
    ['owner', true, false, ''],
    ['owner', false, true, ''],
  ])
  assert.notEqual(messageSpeakerSignature(speakers[0]), messageSpeakerSignature(speakers[1]))
  assert.equal(messageSpeakerSignature(speakers[3]), messageSpeakerSignature(speakers[4]))

  for (const idx of [7, 8]) {
    const row = createFakeEl('article', 'message')
    const slot = createFakeEl('span', 'msg-avatar')
    applyMessageAvatar(row, slot, speakers[idx])
    assert.equal(row.classList.contains('has-avatar'), true)
    assert.equal(row.classList.contains('is-continued'), false)
    assert.equal(slot.children.length, 1)
  }
  const contUserRow = createFakeEl('article', 'message user')
  const contUserSlot = createFakeEl('span', 'msg-avatar')
  applyMessageAvatar(contUserRow, contUserSlot, speakers[1])
  assert.equal(contUserRow.classList.contains('has-avatar'), true)
  assert.equal(contUserRow.classList.contains('is-continued'), true)
  assert.equal(contUserSlot.children.length, 0)
})

test('增量 reconcileRows 支持同长度改写、保留无关行、原地更新头像与销毁移除行', t => {
  installFakeDocument(t)
  const container = createFakeEl('div')
  const entries = new Map()
  const stats = { created: 0, updated: [], disposed: [], avatarUpdates: [], restored: [] }

  const makeRow = (item, speaker) => {
    stats.created++
    const row = createFakeEl('article', 'message')
    const slot = createFakeEl('span', 'msg-avatar')
    row.dataset.id = item.id
    if (speaker) {
      row.append(slot)
      applyMessageAvatar(row, slot, speaker)
    }
    return {
      row,
      hasAvatar: Boolean(speaker),
      updateAvatar(next) {
        stats.avatarUpdates.push([item.id, next?.showAvatar])
        applyMessageAvatar(row, slot, next)
      },
      update(next, streaming) {
        stats.updated.push([next.id, next.text, streaming])
        row.textContent = next.text
      },
      dispose() {
        stats.disposed.push(item.id)
      },
    }
  }

  const initial = [
    { id: 'm1', role: 'user', text: 'hello' },
    { id: 'm2', role: 'assistant', text: 'abcd' },
  ]
  const speakers1 = resolveConversationSpeakers(initial, { assistantCharacter: 'fish' })
  reconcileRows(container, entries, initial, {
    speakers: speakers1,
    live: true,
    locale: 'zh-CN',
    createRow: makeRow,
    beforeUpdate: (_row, item) => () => stats.restored.push(item.id),
  })
  const firstUserRow = entries.get('m1').row
  const firstAssistantRow = entries.get('m2').row
  assert.equal(stats.created, 2)
  assert.deepEqual(stats.updated, [['m1', 'hello', false], ['m2', 'abcd', true]])

  // Same-length rewrite on m2 must update m2 and restore selection without touching m1.
  stats.updated.length = 0
  const rewritten = [
    initial[0],
    { id: 'm2', role: 'assistant', text: 'wxyz' },
  ]
  reconcileRows(container, entries, rewritten, {
    speakers: speakers1,
    live: true,
    locale: 'zh-CN',
    createRow: makeRow,
    beforeUpdate: (_row, item) => () => stats.restored.push(item.id),
  })
  assert.equal(stats.created, 2)
  assert.equal(entries.get('m1').row, firstUserRow)
  assert.equal(entries.get('m2').row, firstAssistantRow)
  assert.deepEqual(stats.updated, [['m2', 'wxyz', true]])
  assert.deepEqual(stats.restored, ['m2'])

  // Removing m1 updates m2's continuation avatar in place and disposes m1.
  const narrowed = [
    { id: 'm2', role: 'assistant', text: 'wxyz' },
    { id: 'm3', role: 'assistant', text: 'next' },
  ]
  const speakers3 = resolveConversationSpeakers(narrowed, { assistantCharacter: 'fish' })
  reconcileRows(container, entries, narrowed, {
    speakers: [speakers3[0], { ...speakers3[1], showAvatar: false, continued: true }],
    live: false,
    locale: 'zh-CN',
    createRow: makeRow,
  })
  assert.deepEqual(stats.disposed, ['m1'])
  assert.equal(entries.get('m2').row, firstAssistantRow)

  // Updating speaker continuation updates avatar without recreating row.
  const beforeCreated = stats.created
  reconcileRows(container, entries, narrowed, {
    speakers: [{ ...speakers3[0], showAvatar: false, continued: true }, { ...speakers3[1], showAvatar: true, continued: false }],
    live: false,
    locale: 'zh-CN',
    createRow: makeRow,
  })
  assert.equal(stats.created, beforeCreated)
  assert.deepEqual(stats.avatarUpdates, [['m2', false], ['m3', true]])
})

test('标准消息行 createStandardMessageRow 支持用户、助手和系统提示且不依赖工作台 DOM', t => {
  installFakeDocument(t)
  const mountedCalls = []
  const mount = (_host, options) => ({
    update(item, streaming, context) { mountedCalls.push([item.id, streaming, context, options.lineBreaks]) },
    dispose() { mountedCalls.push(['dispose']) },
  })
  const sys = createStandardMessageRow({ id: 's1', role: 'system', text: '已重连' })
  sys.update({ id: 's1', role: 'system', text: '已重连' })
  assert.equal(sys.row.className, 'message system')
  assert.equal(sys.row.textContent, '已重连')

  const ownerRow = createStandardMessageRow(
    { id: 'u1', role: 'user', text: '你好' },
    { speaker: { kind: 'owner', showAvatar: true, continued: false }, mount, getOwnerAvatarSrc: () => 'data:image/png;base64,abc' },
  )
  assert.ok(ownerRow.row.classList.contains('user'))
  assert.ok(ownerRow.row.classList.contains('has-avatar'))
  assert.equal(ownerRow.row.children[0].children[0].tagName, 'IMG')
  ownerRow.update({ id: 'u1', role: 'user', text: '你好' }, false, '/cwd')
  ownerRow.dispose()
  assert.deepEqual(mountedCalls, [['u1', false, '/cwd', false], ['dispose']])
})

test('滚动锚点与阅读位置控制器在选中文本和上滑时保持位置不跳动', () => {
  assert.equal(isNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 581 }), true)
  assert.equal(isNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 579 }), false)
  const rects = [{ top: -100, bottom: -10 }, { top: -10, bottom: 80 }, { top: 80, bottom: 200 }]
  assert.equal(findFirstVisibleRowIndex(3, i => rects[i], { top: 0 }), 1)
  assert.deepEqual(captureScrollAnchor([{ id: 'a' }, { id: 'b' }, { id: 'c' }], i => rects[i], { top: 0 }), { id: 'b', offset: -10 })
  assert.equal(computeAnchorScrollTop(200, 120, 100, -10), 230)

  let selecting = false
  const feed = createFakeEl('div')
  const messages = createFakeEl('div')
  const latest = createFakeEl('button')
  let topValue = 600
  Object.assign(feed, { scrollHeight: 1000, clientHeight: 400 })
  Object.defineProperty(feed, 'scrollTop', {
    get: () => topValue,
    set: value => { topValue = Math.max(0, Math.min(value, Math.max(0, feed.scrollHeight - feed.clientHeight))) },
  })
  const rowB = createFakeEl('article')
  let rowBTop = 30
  rowB.getBoundingClientRect = () => ({ top: rowBTop, bottom: rowBTop + 100 })
  messages.append(rowB)
  const rows = new Map([['b', { row: rowB }]])
  const scroll = createScrollController({ feed, messages, latestButton: latest, isSelecting: () => selecting })

  // At bottom with active selection: do not jump to bottom when new output arrives.
  scroll.restore(rows)
  assert.equal(latest.hidden, true)
  selecting = true
  feed.scrollHeight = 1400
  scroll.restore(rows)
  assert.equal(feed.scrollTop, 600)
  assert.equal(latest.hidden, false)

  // User scrolled up: capture anchor and restore exact offset after layout growth.
  selecting = false
  feed.scrollTop = 200
  scroll.trackScroll()
  assert.equal(scroll.state.bottom, false)
  scroll.capture([{ id: 'b' }])
  assert.deepEqual(scroll.state.anchor, { id: 'b', offset: 30 })
  rowBTop = 90
  scroll.restore(rows)
  assert.equal(feed.scrollTop, 260)
})

test('Composer 按键、IME 组合、长按防重、粘贴超限、发送后草稿保护与按钮状态', t => {
  installFakeDocument(t)
  assert.equal(isComposingEvent({ isComposing: true }), true)
  assert.equal(isComposingEvent({ keyCode: 229 }), true)
  assert.equal(classifyComposerKeydown({ key: 'Enter' }).action, 'submit')
  assert.equal(classifyComposerKeydown({ key: 'Enter', metaKey: true }).alternate, true)
  assert.equal(classifyComposerKeydown({ key: 'Enter', shiftKey: true }).action, 'ignore')
  assert.equal(classifyComposerKeydown({ key: 'Enter' }, { composing: true }).action, 'ignore')
  assert.equal(classifyComposerKeydown({ key: 'Enter', keyCode: 229 }).action, 'ignore')
  assert.deepEqual(classifyComposerKeydown({ key: 'Enter', repeat: true }), { action: 'submit', alternate: false, repeat: true, preventDefault: true })
  assert.equal(classifyComposerKeydown({ key: 's', metaKey: true }).action, 'save')
  assert.equal(willPasteOverflow({ value: 'abcd', selectionStart: 4, selectionEnd: 4, maxLength: 5 }, 'ef'), true)
  assert.equal(willPasteOverflow({ value: 'abcd', selectionStart: 1, selectionEnd: 4, maxLength: 5 }, 'ef'), false)
  assert.equal(shouldClearDraftAfterSend('hello', 'hello'), true)
  assert.equal(shouldClearDraftAfterSend('hello new', 'hello'), false)
  assert.deepEqual(resolveComposerButtonState({ running: true, canSend: false, showStop: true }), { showSend: false, sendDisabled: true, showStop: true, stopDisabled: false })
  assert.deepEqual(resolveComposerButtonState({ running: true, canSend: true, showStop: true }), { showSend: true, sendDisabled: false, showStop: false, stopDisabled: false })

  const extraBtn = createFakeEl('button', 'voice-call')
  const composer = createComposerElement({ maxLength: 10, placeholder: '说点什么', toolsEnd: [extraBtn] })
  assert.ok(composer.tools.children.includes(extraBtn))
  composer.setNotice('发送失败，已保留草稿', true)
  assert.equal(composer.notice.hidden, false)
  assert.ok(composer.notice.classList.contains('problem'))

  const calls = []
  const binding = bindComposerInteractions(composer.textarea, {
    onSubmit: (alt) => calls.push(['submit', alt]),
    onSave: () => calls.push(['save']),
    onPasteOverflow: max => calls.push(['overflow', max]),
    onCompositionChange: value => calls.push(['ime', value]),
  })
  composer.textarea.value = '123456'
  composer.textarea.selectionStart = 6
  composer.textarea.selectionEnd = 6
  composer.textarea.dispatchEvent({ type: 'compositionstart' })
  composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  composer.textarea.dispatchEvent({ type: 'compositionend' })
  assert.equal(binding.isComposing(), false)
  composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter' })
  composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter', repeat: true })
  composer.textarea.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: true })
  composer.textarea.dispatchEvent({ type: 'paste', clipboardData: { getData: () => 'abcdef' } })
  binding.dispose()
  assert.deepEqual(calls, [['ime', true], ['ime', false], ['submit', false], ['overflow', 10]])
})

test('公共会话 esbuild 与样式装配 helper 可独立打包桌宠消费入口并包含流式块与基础样式', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chonky-conv-build-'))
  try {
    const entry = join(dir, 'pet-conv-entry.mjs')
    const blocksUrl = fileURLToPath(new URL('../algorithms/markdown-blocks.ts', import.meta.url)).replaceAll('\\', '/')
    const mdUrl = fileURLToPath(new URL('../markdown.tsx', import.meta.url)).replaceAll('\\', '/')
    const composerUrl = fileURLToPath(new URL('../composer.ts', import.meta.url)).replaceAll('\\', '/')
    writeFileSync(entry, `
      import { splitMarkdownBlocks, preserveBreaks } from '${blocksUrl}'
      import { mountMessage } from '${mdUrl}'
      import { createComposerElement, bindComposerInteractions } from '${composerUrl}'
      globalThis.__petConv = { splitMarkdownBlocks, preserveBreaks, mountMessage, createComposerElement, bindComposerInteractions }
    `)
    const result = buildSync({
      entryPoints: [entry],
      ...conversationEsbuildOptions(),
      bundle: true,
      write: false,
      minify: true,
      format: 'iife',
      platform: 'browser',
      target: 'safari16',
      charset: 'utf8',
    })
    const js = result.outputFiles[0].text
    assert.ok(js.length > 1000)
    assert.doesNotMatch(js, /__MARKDOWN_CACHE_CHARS__|__MARKDOWN_ENTRY_OVERHEAD__|__WORK_COMPOSER__|__IMAGE_SCHEME__|__WORK_PATH_LIMIT__|__WORK_PREVIEW_LIMITS__/)
    new vm.Script(js)

    // Verify bundled streaming block splitter, wrapAnonymousText, and preserveBreaks directly.
    const mdNodeEntry = join(dir, 'md-check.mjs')
    const actionsUrl = fileURLToPath(new URL('../actions.ts', import.meta.url)).replaceAll('\\', '/')
    writeFileSync(mdNodeEntry, `
      import { splitMarkdownBlocks, preserveBreaks, wrapAnonymousText } from '${blocksUrl}'
      import { copyText } from '${actionsUrl}'
      export { createMarkdownRenderer } from '${blocksUrl}'
      export { splitMarkdownBlocks, preserveBreaks, wrapAnonymousText, copyText }
    `)
    const nodeBuilt = buildSync({
      entryPoints: [mdNodeEntry],
      ...conversationEsbuildOptions(),
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node',
      target: 'node22',
    })
    const mod = { exports: {} }
    vm.runInNewContext(nodeBuilt.outputFiles[0].text, {
      module: mod,
      exports: mod.exports,
      require: () => { throw new Error('unexpected external require') },
      TextEncoder,
      TextDecoder,
      Uint8Array,
      atob,
      btoa,
      window: undefined,
      navigator: undefined,
      document: undefined,
      setTimeout,
      clearTimeout,
    })
    const { splitMarkdownBlocks, preserveBreaks, wrapAnonymousText } = mod.exports
    // A themed picture in an assistant reply must not break either chat surface.
    let picture
    const render = mod.exports.createMarkdownRenderer({}, { transformTree: tree => { picture = tree } })
    render('<picture><source media="(prefers-color-scheme: dark)" srcset="C:/dark.png">' +
      '<source media="(prefers-color-scheme: light)" srcset="https://example.org/day.png">' +
      '<img src="fallback.png" alt="示例"></picture>', false, true, true)
    const img = picture.children[0].children[0].children[0]
    assert.equal(img.tagName, 'img')
    assert.equal(img.properties.dataDarkSrc, 'file:///C:/dark.png')
    assert.equal(img.properties.dataLightSrc, 'https://example.org/day.png')
    assert.deepEqual(Array.from(splitMarkdownBlocks('第一段\n\n第二段')), ['第一段\n\n', '第二段'])
    assert.deepEqual(Array.from(splitMarkdownBlocks('```js\na\n\nb\n```')), ['```js\na\n\nb\n```'])
    assert.equal(preserveBreaks('hello\nworld', true), true)
    assert.equal(preserveBreaks('hello\nworld', false), false)
    const tree = { type: 'element', tagName: 'li', children: [{ type: 'text', value: '项' }, { type: 'element', tagName: 'ul', children: [] }] }
    wrapAnonymousText(tree)
    assert.equal(tree.children[0].tagName, 'span')
    assert.equal(tree.children[0].children[0].value, '项')

    const css = readConversationStyles({ includeCodeBlock: true, includeTable: true })
    assert.match(css, /\.chat-markdown\s*\{/)
    assert.match(css, /\.cf-conv-messages\[data-avatar-layout="outside"\]/)
    assert.match(css, /\.cf-conv-composer\s*\{/)
    assert.match(css, /\.chat-markdown-codeblock\s*\{/)
    assert.match(css, /\.chat-markdown-table-container\s*\{/)
    assert.ok(readConversationLicense().includes('T3 Tools Inc.'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('copyText 支持 clipboard API、execCommand 回退及失败安全返回 false', async t => {
  const prevWin = globalThis.window
  const prevNav = globalThis.navigator
  const prevDoc = globalThis.document
  t.after(() => {
    globalThis.window = prevWin
    if (prevNav === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true })
    globalThis.document = prevDoc
  })

  let written = ''
  globalThis.window = {}
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async text => { written = text } } },
    configurable: true,
  })
  assert.equal(await copyText('hello world'), true)
  assert.equal(written, 'hello world')

  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })
  const copiedData = {}
  const listeners = new Map()
  globalThis.document = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
    execCommand(cmd) {
      if (cmd !== 'copy') return false
      listeners.get('copy')?.({
        preventDefault() {},
        clipboardData: { setData: (k, v) => { copiedData[k] = v } },
      })
      return true
    },
  }
  assert.equal(await copyText('plain', '<b>plain</b>'), true)
  assert.deepEqual(copiedData, { 'text/plain': 'plain', 'text/html': '<b>plain</b>' })

  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => { throw new Error('denied') } } },
    configurable: true,
  })
  assert.equal(await copyText('fail'), false)
})
