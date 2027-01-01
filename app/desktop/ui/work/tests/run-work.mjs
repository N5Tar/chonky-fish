import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build, buildSync } from 'esbuild'
import React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { validateOwnerAvatarDataUrl } from '../../../algorithms/owner-avatar.ts'
import { homePageHtml } from '../../../home-page.ts'
import { renderDesktopSidebar } from '../../../pages/ui-shell.ts'
import { RAIL_ITEMS } from '../../rail.ts'
import { workWindow } from '../../../work/manifest.ts'
import { contextMonitorView, formatChars, formatDuration, monitorView } from '../algorithms/monitor.ts'
import { memoryView, normalizeWorkTopicFilter, workTopicFilterValue, workTopicInfoOf, workTopicKey, zoneOf } from '../algorithms/memory-list.ts'
import { projectIdentity, sidebarSections, sidebarTime } from '../algorithms/sidebar.ts'
import { buildWorkPage } from '../build.mjs'
import { createWorkspace } from '../workspace.ts'
import { createComposerMenu } from '../composer-menu.ts'
import { encodeDraft } from '../../../work/algorithms/composer.ts'
import { BLOODLUST_NORMAL_MS, BLOODLUST_REDUCED_MOTION_MS, BLOODLUST_TEXT, createBloodlustEffect } from '../bloodlust.ts'
import { createFollowUpControls } from '../follow-ups.ts'
import { createIntake } from '../composer-files.ts'
import { localImagePath } from '../../../work/algorithms/image-path.ts'
import { viewedImages } from '../algorithms/viewed-images.ts'
import { activityRows, liveStepLabel, workingTime } from '../algorithms/activity.ts'
import { resolveTimelineMinimapAvailableGutter, resolveTimelineMinimapCurrentIndex,
  isTimelineMinimapTurnVisible, resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapIndexFromPointer, resolveTimelineMinimapHitStrip,
  resolveTimelineMinimapNavigationInteractive } from '../algorithms/timeline-minimap.ts'
import { isWebTab, nextTerminalNumber, tabRange, moveTabs, groupSorting, afterClosing, scrollStep, wheelDistance } from '../algorithms/inspector-tabs.ts'
import { inspectorFocusWidth, resolveWorkZone, stepInspectorSpring } from '../algorithms/inspector.ts'
import { extractIssueHeadings, summarizeIssueNote } from '../algorithms/issue-digest.ts'
import { foldTurns } from '../algorithms/turn-fold.ts'
import { isValidSettledRetentionDays } from '../../../work/algorithms/settled-retention.ts'
import { normalizeSettledRetentionDays, parseSettledRetentionDaysInput } from '../algorithms/settled-retention.ts'
import { mountSettledRetentionSettings } from '../settled-retention-settings.ts'
import { AGENT_AVATAR_IDS, normalizeAgentAvatarId, resolveAgentGroupRoster, resolveAgentPersona, resolveThreadAvatar } from '../algorithms/agent-persona.ts'
import { messageSpeaker, messageSpeakerSignature, resolveMessageAvatarLayout, resolveMessageSpeakers } from '../algorithms/message-speaker.ts'
import { syncLocale } from '../../i18n.ts'
import { cachedWorktreeMatches, isReusableWorktreeThread, normalizeThreadMenuRequest, resolveThreadWorktreeTarget, threadContextMenuSpec } from '../algorithms/worktree-session.ts'
import '../details/tests/run-cache-props.mjs'

test('记忆列表按项目、会话、来源和证据筛选，分页保留编号，未标注记录不猜发言者', () => {
  const user = { projectId: 'p', project: 'Fish', threadId: 't', thread: '设置', topic: '颜色',
    id: 'first', sourceRole: 'user', body: '主题用海蓝' }
  const reply = { ...user, sourceRole: 'assistant', body: '用天蓝', id: 'second' }
  const rows = [user, { ...reply, confirmation: '这样可以' }, { ...reply, id: 'third', kind: 'result', threadId: 'b' },
    { ...reply, projectId: 'q', threadId: 'x', id: 'fourth' }, { ...user, sourceRole: undefined, id: 'fifth' }]
  const view = (filter = {}, page = 0) => memoryView(rows, { source: 'all', query: '', ...filter }, page, 2)
  assert.deepEqual(view().totals, { all: 5, user: 1, confirmed: 1, result: 1, assistant: 1, unknown: 1 })
  assert.deepEqual(view({}, 2).rows.map(row => row.number), [5])
  assert.deepEqual(view({ project: 'p', thread: 'b' }).rows.map(row => row.number), [3])
  assert.deepEqual([...view({ project: 'q' }).threads.keys()], ['x'])
  assert.deepEqual(view({ query: 'fish 这样可以' }).rows.map(row => row.number), [2])
  assert.deepEqual(view({ query: '#003' }).rows.map(row => row.number), [3])
  assert.equal(view({ source: 'user', query: '天蓝' }).total, 0)
  assert.equal(view({ source: 'result', query: 'third' }).rows[0].number, 3)
})

test('附件批量拖入、连续追加、失败隔离与切换会话', async t => {
  globalThis.__WORK_COMPOSER__ = DESKTOP.work.composer
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = 'data:,YQ=='
      queueMicrotask(() => this.onload())
    }
  }
  t.after(() => { delete globalThis.FileReader; delete globalThis.__WORK_COMPOSER__ })
  const box = new EventTarget(), pick = {}, files = []
  box.querySelector = () => new EventTarget()
  box.classList = { toggle() {}, remove() {} }
  let message, intake
  intake = createIntake({ async postMessage({ name }) {
    if (name === 'bad.txt') throw new Error('导入失败')
    return { path: '/tmp/' + name, kind: 'file' }
  } }, {
    box, pick, current: () => files, refresh() { pick.disabled = intake.busy },
    notice(text) { message = text }, add(batch) { files.push(...batch); return true },
  })
  function drop(...names) {
    const event = new Event('drop', { cancelable: true })
    event.dataTransfer = { types: ['Files'], items: [], files: names.map(name => new File(['a'], name)) }
    box.dispatchEvent(event)
    assert.ok(event.defaultPrevented)
  }
  drop('a.txt', 'bad.txt', 'b.txt')
  drop('c.txt')
  assert.ok(intake.busy)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(files.map(f => f.path), ['/tmp/a.txt', '/tmp/b.txt', '/tmp/c.txt'])
  assert.match(message, /bad\.txt/)
  assert.equal(intake.busy, false)
  drop('d.txt')
  drop('e.txt')
  intake.reset()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(files.length, 3)
})

test('读取图片按组去重，失败不展示，运行中不加载，摘要仅兼容读取步骤', () => {
  const read = { kind: 'read', status: 'completed' }
  assert.equal(localImagePath('file:///work/a%20b.avif'), '/work/a b.avif')
  assert.equal(localImagePath('file://server/share/x.png'), undefined)
  assert.equal(localImagePath('file:///work/x%0a.png'), undefined)
  assert.equal(localImagePath('file:///work/a%2Fb.png'), undefined)
  assert.equal(localImagePath('https://assets.example.org/image.svg'), undefined)
  const first = { ...read, viewedImagePath: '/tmp/中文  1%23#?.PNG' }
  const images = viewedImages([
    { ...first, status: 'running' }, { ...read, summary: 'assets/logo.jpg' }, first,
    { ...first, status: 'running' }, { ...read, summary: '/work/assets/logo.jpg' },
    { ...read, summary: 'pending.webp', status: 'running' }, { ...read, summary: 'failed.png', status: 'failed' },
    { ...read, summary: 'https://example.com/a.png' }, { ...read, summary: 'data:image/png;base64,x.png' },
    { ...read, summary: 'foo\\nbar.png' }, { ...read, kind: 'command', summary: 'cat hidden.png' },
    { ...read, kind: 'tool', summary: '/tmp/never.png' }, { ...read, summary: 'note.md' },
  ], '/work')
  assert.deepEqual(images.map(i => [i.path, i.pending, i.viewed]), [
    [first.viewedImagePath, false, true], ['/work/assets/logo.jpg', false, false], ['/work/pending.webp', true, false],
  ])
  assert.equal(decodeURIComponent(new URL(images[0].href).pathname), first.viewedImagePath)
  assert.deepEqual(liveStepLabel(first), { action: '已读取', subject: first.viewedImagePath })
})

const project = { id: 'p', name: '项目', path: '/project' }
const thread = (id, provider = 'codex') => ({ id, projectId: 'p', provider, title: id, draft: '', messages: [] })
const fixture = (state = { projects: [project], threads: [thread('a'), thread('b', 'agy')] }, initialSelection, options = {}) => {
  const sent = []
  const post = options.post ? command => options.post(command, sent) : command => sent.push(command)
  const model = createWorkspace({
    post, prefix: options.prefix ?? 'page', changed: options.changed ?? (() => {}), initialSelection,
    maxDraftChars: DESKTOP.work.maxDraftChars, maxRequestBytes: DESKTOP.work.maxRequestBytes,
    maxRequestIdChars: DESKTOP.work.maxRequestIdChars, settledRetention: DESKTOP.work.settledRetention,
    onBloodlust: options.onBloodlust,
  })
  const reply = (command, fields) => model.receive({ requestId: command.requestId, ok: true, state: structuredClone(state), ...fields })
  model.action('snapshot')
  reply(sent.shift())
  return { model, sent, reply, state }
}
function take(sent, type, expected) {
  const cmd = sent.shift()
  assert.ok(cmd, `expected ${type}`)
  assert.equal(cmd.type, type)
  if (expected) {
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(cmd[key], value, `${type}.${key}`)
  }
  return cmd
}
function expectSaveThen(ctx, { saveType = 'saveDraft', save = {}, apply, nextType = 'startTurn', next = {} }) {
  const saved = take(ctx.sent, saveType, save)
  apply?.(saved)
  ctx.reply(saved)
  return { saved, next: take(ctx.sent, nextType, next) }
}
const updateState = (ctx, mutate) => {
  mutate?.()
  ctx.state.revision++
  ctx.model.receive({ type: 'update', state: structuredClone(ctx.state) })
}
const addDraft = (state, command) => {
  const row = savedDraft(command)
  state.threads.unshift(row)
  return row
}
function loadMemoryRecords(pageSize, includeLocale = false) {
  const exports = includeLocale
    ? "export { MemoryList, MemoryRecords } from './memory-list.tsx'\nexport { syncLocale } from '../i18n.ts'\n"
    : "export { MemoryRecords } from './memory-list.tsx'\n"
  const bundle = buildSync({
    stdin: { contents: exports, resolveDir: fileURLToPath(new URL('../', import.meta.url)), sourcefile: 'memory-list-test.js' },
    platform: 'node', packages: 'external', format: 'cjs', bundle: true, write: false,
    define: { __MEMORY_PAGE_SIZE__: String(pageSize) },
  }).outputFiles[0].text
  const mod = { exports: {} }
  vm.runInNewContext(bundle, { module: mod, exports: mod.exports, require: createRequire(import.meta.url) })
  return mod.exports
}
function followUpEdit(ctx, row, id = 'f-1') {
  ctx.model.action('manageFollowUp', { id, action: 'edit' })
  const cmd = take(ctx.sent, 'manageFollowUp', { inputId: id, action: 'edit' })
  const item = row.followUps.find(f => f.id === id)
  item.savedDraft = row.draft
  row.draft = item.text
  ctx.reply(cmd)
}
function expectView(model, expected) {
  const view = model.view()
  const fields = {
    thread: view.thread?.id, project: view.project?.id, isDraft: view.thread?.isDraft,
    model: view.thread?.model, effort: view.thread?.effort, provider: view.thread?.provider,
    worktree: view.thread?.worktreePath, threadDraft: view.thread?.draft,
    draft: view.draft, error: view.error, canSend: view.canSend, busy: view.busy,
    persisted: view.persisted, drafts: view.drafts, conflict: view.conflict,
  }
  for (const [k, v] of Object.entries(expected)) {
    if (v instanceof RegExp) assert.match(fields[k], v, `view.${k}`)
    else assert.deepEqual(fields[k], v, `view.${k}`)
  }
}
function followUpFinish(ctx, row, action, nextText, id = 'f-1') {
  const item = row.followUps.find(f => f.id === id)
  if (action === 'update') {
    ctx.model.editDraft(nextText)
    ctx.model.action('manageFollowUp', { id, action })
    const saveEdit = take(ctx.sent, 'saveDraft', { draft: nextText })
    row.draft = nextText
    ctx.reply(saveEdit)
  } else {
    ctx.model.action('manageFollowUp', { id, action })
  }
  const cmd = take(ctx.sent, 'manageFollowUp', { action })
  row.draft = item.savedDraft
  item.savedDraft = null
  if (action === 'update') item.text = nextText
  ctx.reply(cmd)
}

test('主页仅在工作台已加载时展示双入口，切换页面的消息不携带数据', () => {
  const catalog = { active: [], plugins: [{ ...workWindow, views: [], enabled: true, pendingRestart: true }] }
  const render = () => homePageHtml({ hostContext: { catalog } })
  assert.doesNotMatch(render(), /id="open-work"|openWork\.postMessage/)
  catalog.active.push(workWindow.id)
  const html = render()
  assert.match(html, /宠物陪伴/)
  assert.match(html, /工作台/)
  assert.match(html, /id="open-work" disabled/)
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const button = { disabled: true, addEventListener(type, fn) { this[type] = fn } }
  const document = { getElementById: () => button }
  vm.runInNewContext(script, { document, window: {} })
  assert.equal(button.disabled, true)
  const calls = []
  vm.runInNewContext(script, { document, window: { webkit: { messageHandlers: { openWork: { postMessage(body) { calls.push({ ...body }) } } } } } })
  assert.equal(button.disabled, false)
  button.click()
  assert.deepEqual(calls, [{}])
})

test('侧栏支持跨类型选区拖动，关闭后优先激活右邻，终端不参与网页自动化', () => {
  const a = { tree:true }, b = { path:'/file' }, c = { terminal:true }, d = { url:'' }, e = { url:'https://example.org' }
  const tabs = [a,b,c,d,e]
  assert.deepEqual(tabs.filter(isWebTab), [d,e])
  assert.equal(nextTerminalNumber([{terminal:true,number:3},{terminal:true,number:1}]), 2)
  const group = tabRange(tabs,c,b)
  assert.deepEqual(group,[b,c])
  assert.deepEqual(tabRange(tabs, c, {}), [])
  assert.deepEqual(moveTabs(tabs,group,d), [a,d,b,c,e])
  assert.deepEqual(moveTabs(tabs,group,a), [b,c,a,d,e])
  assert.equal(moveTabs(tabs,group,b),tabs)
  assert.deepEqual(afterClosing(tabs,c,group), {tabs:[a,d,e],active:d})
  assert.equal(afterClosing(tabs,e,[d,e]).active,c)
  assert.equal(afterClosing(tabs,a,[d,e]).active,a)
  const sort = groupSorting(0,2,() => null)
  const rects = [{ left:0, right:32 }, { left:36, right:76 }]
  assert.equal(sort({ activeIndex:0, index:2, overIndex:2, rects }).x, -80)
  assert.equal(wheelDistance({deltaX:0, deltaY:2, deltaMode:1}, 190),32)
  assert.equal(wheelDistance({deltaX:100, deltaY:1}, 190),0)
  assert.equal(scrollStep(320,-1),-240)
})

test('工作页使用本机资源和严格 CSP，审阅与发送仅经专有桥接', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chonky-work-ui-')))
  try {
    const path = join(dir, 'work.html')
    buildWorkPage(path)
    const html = readFileSync(path, 'utf8')
    assert.ok(html.includes('.bloodlust-overlay') && html.includes('嗜血已开启'))
    const notices = readFileSync(join(dir, DESKTOP.files.workNotices), 'utf8')
    for (const name of ['T3 Tools Inc.', '@pierre/words@', '@pierre/highlights@', '@pierre/trees@', 'lucide-react@', '@dnd-kit/core@', 'react-dom@', 'pele@', 'katex@']) {
      assert.ok(notices.includes(name), 'missing license for ' + name)
    }
    const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1]
    for (const key of ['default-src', 'connect-src', 'base-uri', 'form-action', 'object-src']) assert.ok(policy.includes(key + " 'none'"))
    assert.equal(policy.split('; ').find(rule => rule.startsWith('frame-src ')), 'frame-src ' + DESKTOP.work.visualScheme + ':')
    for (const tag of ['script', 'style']) {
      const block = html.slice(html.indexOf('<' + tag + '>') + tag.length + 2, html.lastIndexOf('</' + tag + '>'))
      const hash = createHash('sha256').update(block).digest('base64')
      const wasm = tag === 'script' ? "'wasm-unsafe-eval' " : ''
      assert.ok(policy.includes(tag + "-src " + wasm + "'sha256-" + hash + "';"))
      if (tag === 'script') new vm.Script(block)
    }
    assert.ok(html.includes(`maxlength="${DESKTOP.work.maxDraftChars}"`))
    assert.match(html, /使用本机 CLI 登录状态/)
    assert.doesNotMatch(html, /暂时不能发送或执行|执行器尚未通过|隔离登录|写入需确认|npm run|navigator\.clipboard\??\.read/)
    for (const id of ['send', 'cancel', 'notice', 'approvals', 'review', 'refreshModels', 'agentAvatar']) assert.ok(html.includes('id="' + id + '"'), id)
    assert.doesNotMatch(html, /--cf-main-avatar/)
    assert.doesNotMatch(html, /\.msg-avatar-art/)
    assert.match(html, /id="companion"[\s\S]*?<img src="data:image\/(?:webp|png);base64,[A-Za-z0-9+/=]+"/)
    for (const avatarId of AGENT_AVATAR_IDS) {
      assert.match(html, new RegExp(`--agent-avatar-${avatarId}\\s*:`), 'missing theme avatar variable ' + avatarId)
    }
    assert.match(html, /--fish-avatar-surface/)
    const roleSettingsSource = readFileSync(new URL('../agent-roles-settings.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(roleSettingsSource, /assets\/agent-avatars|\.webp|\.png|data:image\//i)
    assert.match(html, /\.message\.user\s*>\s*\.body,\s*\.message\.user\s*>\s*\.msg-main\s*>\s*\.body/)
    assert.match(html, /\.msg-avatar\.is-owner/)
    assert.match(html, /\.msg-avatar\.is-owner\s+img\s*\{[^}]*object-fit:\s*cover/)
    assert.match(html, /\.cp-owner-avatar-preset\s*\{/)
    const workScript = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'))
    for (const id of DESKTOP.ownerAvatar.presetIds) {
      const bytes = readFileSync(new URL(`../../../../../${DESKTOP.ownerAvatar.presetDir}/${id}.webp`, import.meta.url))
      const chunk = bytes.subarray(12, 16).toString('ascii')
      const width = chunk === 'VP8X' ? 1 + bytes.readUIntLE(24, 3) : chunk === 'VP8L' ? 1 + (bytes.readUInt32LE(21) & 0x3fff) : chunk === 'VP8 ' ? bytes.readUInt16LE(26) & 0x3fff : 0
      const height = chunk === 'VP8X' ? 1 + bytes.readUIntLE(27, 3) : chunk === 'VP8L' ? 1 + ((bytes.readUInt32LE(21) >> 14) & 0x3fff) : chunk === 'VP8 ' ? bytes.readUInt16LE(28) & 0x3fff : 0
      assert.equal(width, DESKTOP.ownerAvatar.maxDimension, id)
      assert.equal(height, DESKTOP.ownerAvatar.maxDimension, id)
      const expectedUrl = `data:image/webp;base64,${bytes.toString('base64')}`
      assert.equal(validateOwnerAvatarDataUrl(expectedUrl), expectedUrl, id)
      assert.ok(workScript.includes(expectedUrl), `work bundle missing owner avatar preset ${id}`)
    }
    assert.match(html, /\.msg-avatar\.is-main/)
    assert.match(html, /\.msg-avatar\.is-agent/)
    assert.match(html, /--column-limit,\s*744px/)
    assert.match(html, /--msg-avatar-size:\s*39px/)
    assert.match(html, /--msg-avatar-gutter:\s*51px/)
    assert.match(html, /--msg-avatar-size:\s*36px/)
    assert.match(html, /--msg-avatar-size:\s*33px/)
    assert.match(html, /id="messages"\s+class="cf-conv-messages cf-conv-column"/)
    assert.match(html, /class="composer cf-conv-composer cf-conv-column"/)
    assert.match(html, /\.cf-conv-messages\[data-avatar-layout="outside"\]/)
    assert.match(html, /\.cf-conv-messages:not\(\[data-avatar-layout="outside"\]\)/)
    assert.match(html, /#messages\[data-avatar-layout="outside"\]/)
    assert.match(html, /#messages:not\(\[data-avatar-layout="outside"\]\)/)
    assert.doesNotMatch(html, /#agentFeed\[data-avatar-layout/)
    assert.match(html, /\.message\.turn-fold\.has-avatar/)
    assert.match(html, /\.turn-fold-main/)
    assert.match(html, /\.message\.work-timer\.has-avatar/)
    assert.match(html, /\.work-timer-main/)
    assert.match(html, /@media\s*\(max-width:\s*1040px\)\s*\{\s*#agentPane\s*\{[^}]*z-index:\s*5;/)
    const personaSource = readFileSync(new URL('../algorithms/agent-persona.ts', import.meta.url), 'utf8')
    const threadFnBody = personaSource.slice(personaSource.indexOf('export function resolveThreadAvatar'))
    assert.doesNotMatch(threadFnBody, /AGENT_AVATAR_IDS/)
    const timelineSource = readFileSync(new URL('../timeline.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(timelineSource, /Math\.random/)
    assert.match(timelineSource, /get\('companion'\)\?\.querySelector\('img'\)\?\.getAttribute\('src'\)/)
    assert.match(timelineSource, /\.\.\/conversation\/timeline\.ts/)
    assert.match(timelineSource, /\.\.\/conversation\/row\.ts/)
    const chatPanel = html.match(/<section data-panel="chat"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? ''
    for (const id of ['settledRetentionGroup', 'settledRetentionDays', 'saveSettledRetention', 'settledRetentionWarning']) {
      assert.equal(html.split('id="' + id + '"').length - 1, 1, id)
      assert.ok(chatPanel.includes('id="' + id + '"'), id + ' 应在工作台聊天设置中')
    }
    assert.match(chatPanel, /保留天数/)
    assert.match(html, /默认开启，开启或缩短保留天数后，已有且到期的收尾会话也会被永久删除/)
    assert.match(html, /保留项目文件及 Git 工作树/)
    assert.doesNotMatch(html, /__SETTLED_RETENTION__/)
    assert.doesNotMatch(html, /__WORK_MAX_REQUEST_(?:BYTES|ID_CHARS)__/, '请求限额未注入会导致发送前多写一次草稿')
    const toolsOrder = ['id="attach"', 'id="voiceLevel"', 'id="modelPicker"', 'id="dictate"', 'id="send"']
      .map(marker => html.indexOf(marker))
    assert.ok(toolsOrder.every((pos, idx) => pos >= 0 && (idx === 0 || pos > toolsOrder[idx - 1])), 'composer toolbar order')
    assert.doesNotMatch(html, /agyPermission|permissionMenu|setAgyPermission/)
    assert.match(html, /#modelPicker\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/)
    assert.match(html, /#modelPicker\s*\{\s*margin-left:\s*auto;\s*\}/)
    for (const layout of ['inline', 'split', 'full']) assert.ok(html.includes('data-layout="' + layout + '"'))
    assert.doesNotMatch(html, /id="save"|composer\.retrySave|composer\.draftSaved|重试保存|草稿已保存/)
    assert.match(html, /window\.flushWorkDrafts/)
    assert.match(html, /本机 CLI · 默认全权限/)
    assert.match(policy, /; script-src 'wasm-unsafe-eval' 'sha256-[\w+/=]+';/)
    assert.ok(policy.includes("img-src data: " + DESKTOP.work.imageScheme + ": " + DESKTOP.appearance.scheme + ":;"))
    assert.doesNotMatch(html, /unsafe-inline|'unsafe-eval'|<script src=|<link |localStorage|desktopPlugins|__CHONKYFISH_STATE__/)
    // React DOM and Pele contain their own DOM/network helpers. Check our sources
    // separately and enforce isolation of the whole bundle through the CSP above.
    const root = new URL('../', import.meta.url)
    for (const source of readdirSync(root, { recursive: true })) {
      if (!/\.(?:js|jsx|ts|tsx)$/.test(source) || source.startsWith('tests/')) continue
      assert.doesNotMatch(readFileSync(new URL(source, root), 'utf8'),
        /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|\bfetch\(|clipboard\??\.read/, source)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const providers = { codex: { available: true }, agy: { available: true } }
const secondProject = { id: 'q', name: '新项目', path: '/another' }
function savedDraft(command) {
  return { ...thread(command.threadId, command.provider), projectId: command.projectId, model: command.model || '',
    effort: command.effort || '', isDraft: true, status: 'idle', draft: command.draft }
}

test('项目缩写稳定，运行时长与最近活动时间分开显示', () => {
  for (const [name, label] of [['chonkyFish', 'CH'], ['corint-cognition', 'CC'], ['OpenMetadata', 'OA'], ['A2UI', 'A2'], ['大肥鱼', '大']]) {
    assert.equal(projectIdentity(name).text, label)
  }
  assert.deepEqual(projectIdentity(' Ａ２ｕｉ '), projectIdentity('a2ui'))
  const time = '2026-12-14T00:00:00Z'
  const elapsed = (seconds, running) => sidebarTime(time, running, Date.parse(time) + seconds * 1000)
  assert.equal(elapsed(59, true), '59 秒')
  assert.equal(elapsed(59, false), '刚刚')
  assert.equal(elapsed(60, true), '1 分钟')
  assert.equal(elapsed(3660, true), '1 小时 1 分')
  assert.equal(elapsed(86400, false), '1 天')
  assert.equal(sidebarTime(null, true, Date.parse(time)), '')
})

test('跨项目会话列表按待处理、运行中、最近会话、已收尾排序，支持项目范围和组合搜索', () => {
  const early = '2026-12-14T01:00:00Z', late = '2026-12-14T02:00:00Z'
  const draft = { ...thread('d'), isDraft: true }
  const view = { drafts: [draft], state: { projects: [project, secondProject], deviceName: 'My Mac', threads: [
    draft, { ...thread('done'), status: 'completed', title: '整理 CLI 报告', branch: 'fix/sidebar' },
    { ...thread('ask'), projectId: 'q', status: 'waiting' },
    { ...thread('unread'), status: 'completed', unread: 1 },
    { ...thread('fail'), status: 'failed' },
    { ...thread('r1'), status: 'running', startedAt: early, updatedAt: late },
    { ...thread('r2'), status: 'starting', startedAt: late, updatedAt: early },
    { ...thread('s1'), status: 'completed', settledAt: early, updatedAt: late },
    { ...thread('s2'), status: 'completed', settledAt: late, updatedAt: early },
  ] } }
  const ids = list => list.map(row => row.item.id)
  const all = sidebarSections(view, new Set(), '')
  assert.deepEqual(Object.keys(all), ['drafts', 'attention', 'running', 'active', 'settled'])
  assert.deepEqual(ids(all.drafts), ['d'])
  assert.deepEqual(ids(all.attention), ['ask', 'unread', 'fail'])
  assert.deepEqual(ids(all.running), ['r2', 'r1'])
  assert.deepEqual(ids(all.active), ['done'])
  assert.deepEqual(ids(all.settled), ['s2', 's1'])
  const search = scope => sidebarSections(view, new Set(scope), '"ＣＬＩ 报告" SIDEBAR mac').active
  assert.deepEqual(ids(search(['p'])), ['done'])
  assert.deepEqual(ids(search(['q'])), [])
})

test('收尾和恢复以点击的会话为准，保留当前选择及内存输入，拒绝草稿和执行中的会话', () => {
  const b = { ...thread('b'), projectId: 'q', status: 'completed' }
  const blocked = ['running', 'waiting'].map(status => ({ ...thread(status), status }))
  const { model, sent, reply } = fixture({ supportsSettlement: true, projects: [project, secondProject],
    threads: [thread('a'), b, { ...thread('d'), isDraft: true }, ...blocked] })
  for (const threadId of ['missing', 'd', ...blocked.map(row => row.id)]) model.action('setSettled', { threadId, settled: true })
  model.action('setSettled', { threadId: 'b', settled: 'true' })
  assert.deepEqual(sent, [])
  model.editDraft('继续写当前问题')
  model.action('setSettled', { threadId: 'b', settled: true })
  const settle = take(sent, 'setSettled')
  assert.deepEqual(settle, { type: 'setSettled', threadId: 'b', settled: true, requestId: 'page-2' })
  b.settledAt = '2026-12-14T01:00:00Z'
  reply(settle)
  expectView(model, { thread: 'a', draft: '继续写当前问题' })
  assert.equal(sidebarSections(model.view(), new Set(), '').settled[0].item.id, 'b')
  model.action('setSettled', { threadId: 'b', settled: false })
  const restore = take(sent, 'setSettled', { settled: false })
  b.settledAt = null
  reply(restore)
  assert.deepEqual(sidebarSections(model.view(), new Set(), '').settled, [])
  assert.deepEqual(sent, [])
})

test('收尾不触发草稿保存，旧草稿不回填到 Composer 也不进入侧栏草稿列表', () => {
  const legacy = { ...thread('d'), projectId: 'q', isDraft: true, draft: '遗留旧草稿' }
  const formal = { ...thread('a'), status: 'completed', draft: '正式会话旧草稿' }
  const state = { projects: [project, secondProject], threads: [formal, legacy], providers, supportsSettlement: true }
  const { model, sent, reply } = fixture(state, { projectId: 'q', threadId: 'd' })
  expectView(model, { thread: 'd', draft: '', drafts: [] })
  model.select('p', 'a')
  assert.equal(model.view().draft, '')
  model.editDraft('当前输入不落盘')
  model.action('setSettled', { threadId: 'a', settled: true })
  const settle = sent.shift()
  assert.equal(settle.type, 'setSettled')
  formal.settledAt = '2026-12-14T01:00:00Z'
  reply(settle)
  assert.equal(model.view().draft, '当前输入不落盘')
  assert.deepEqual(sent, [])
})

test('首次快照不自动恢复旧草稿内容，未传位置时优先进入正式会话，重连不回退', () => {
  const draft = { ...thread('d'), projectId: 'q', isDraft: true, draft: '稍后再写' }
  const state = { projects: [project, secondProject], threads: [draft, thread('a')], providers }
  const { model, sent, reply } = fixture(state)
  expectView(model, { thread: 'a', draft: '', drafts: [] })
  model.select('q', 'd')
  expectView(model, { thread: 'd', draft: '' })
  model.select('p', 'a')
  model.receive({ type: 'disconnected' })
  model.action('snapshot')
  const snapshot = sent.shift()
  assert.equal(snapshot.type, 'snapshot')
  reply(snapshot)
  expectView(model, { thread: 'a', draft: '' })
  assert.deepEqual(sent, [])
})

test('可恢复空白输入页，缓存指向已删除或其他项目的会话时回退到可用记录', () => {
  const state = { projects: [project, secondProject], threads: [thread('a'), { ...thread('b'), projectId: 'q' }], providers }
  const { model, sent } = fixture(state, { projectId: 'q', threadId: null })
  expectView(model, { project: 'q', isDraft: true, persisted: false })
  assert.deepEqual(sent, [])
  for (const threadId of ['missing', 'a']) {
    assert.equal(fixture(state, { projectId: 'q', threadId }).model.view().thread.id, 'b')
  }
  assert.equal(fixture(state, { projectId: 'missing', threadId: 'b' }).model.view().thread.id, 'a')
})

test('AGY 发送不再为旧权限字段额外保存草稿', () => {
  const item = { ...thread('a', 'agy'), status: 'idle', agyPermission: 'ask' }
  const ctx = fixture({ projects: [project], threads: [item], providers })
  ctx.model.editDraft('hello')
  ctx.model.action('startTurn')
  const command = take(ctx.sent, 'startTurn', { draft: 'hello', expectedDraft: '' })
  assert.ok(!Object.hasOwn(command, 'agyPermission'))
  assert.equal(ctx.sent.length, 0)
})

test('添加项目即进入空白输入，可切换执行器，切换或反复新建不写入草稿也不回填旧内容', () => {
  const { model, sent, state, reply } = fixture({ projects: [], threads: [], providers })
  model.action('openProject', '/project')
  model.action('chooseProject')
  const choose = sent.shift()
  assert.deepEqual(choose, { type: 'chooseProject', requestId: 'page-2' })
  state.projects.push(project)
  reply(choose, { projectId: project.id })
  const id = model.view().thread.id
  expectView(model, { isDraft: true, persisted: false })
  model.action('setModel', { provider: 'arbitrary', model: '' })
  model.action('execute')
  assert.equal(model.view().thread.provider, 'codex')
  model.action('setModel', { provider: 'agy', model: '' })
  model.action('newSession')
  expectView(model, { thread: id, provider: 'agy' })
  assert.equal(sent.length, 0)
  model.editDraft('整理报告\n范围待定')
  model.action('newSession', project.id)
  assert.equal(sent.length, 0)
  const next = model.view().thread.id
  assert.notEqual(next, id)
  expectView(model, { provider: 'agy', draft: '', drafts: [] })
  model.action('startTurn')
  assert.equal(sent.length, 0)
  model.editDraft('首发内容')
  model.action('startTurn')
  const save = take(sent, 'saveSessionDraft')
  assert.deepEqual(save, { type: 'saveSessionDraft', requestId: 'page-3', threadId: next,
    projectId: project.id, provider: 'agy', draft: '' })
  addDraft(state, save)
  reply(save)
  take(sent, 'startTurn', { draft: '首发内容', expectedDraft: '' })
})

test('新建会话不再提供单会话记忆模式开关，直接沿用全局记忆设置', () => {
  const { model, sent } = fixture({ projects: [project], threads: [], providers })
  const id = model.view().thread.id
  assert.equal(model.setThreadMemoryMode, undefined)
  assert.equal(model.view().thread.memoryMode, undefined)
  model.editDraft('第一条')
  assert.equal(model.view().canSend, true)
  model.action('startTurn')
  assert.equal(sent[0].type, 'saveSessionDraft')
  assert.equal(sent[0].threadId, id)
  assert.equal(sent[0].draft, '')
})

test('从标题切换项目保留当前本地输入，从侧栏重选已有项目恢复最近正式会话', () => {
  const { model, sent, state, reply } = fixture({ projects: [project, secondProject], threads: [thread('a')], providers })
  model.action('newSession')
  model.action('setModel', { provider: 'agy', model: '' })
  const original = model.view().thread.id
  model.action('moveSessionDraft', 'q')
  expectView(model, { thread: original, project: 'q', provider: 'agy' })
  assert.equal(sent.length, 0)
  model.editDraft('换个项目')
  model.action('moveSessionDraft', 'p')
  assert.equal(sent.length, 0)
  expectView(model, { thread: original, project: 'p', draft: '换个项目' })
  model.action('chooseProject')
  reply(sent.shift(), { projectId: 'p' })
  expectView(model, { thread: 'a', draft: '' })
  model.action('setModel', { provider: 'agy', model: '' })
  assert.equal(model.view().thread.provider, 'agy')
  assert.equal(sent.length, 0)
  model.editDraft('切回后新输入')
  model.action('startTurn')
  assert.equal(sent.length, 0)
})

test('可用的本机执行器无需额外准备，切换到未启用的执行器时禁止发送且不存草稿', () => {
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [],
    providers: { agy: { available: true }, codex: { available: false } } })
  assert.equal(model.view().thread.provider, 'agy')
  model.editDraft('写周报')
  assert.equal(model.view().canSend, true)
  model.action('setModel', { provider: 'codex', model: '' })
  assert.equal(model.view().canSend, false)
  model.action('startTurn')
  assert.equal(sent.length, 0)
  model.action('setModel', { provider: 'agy', model: '' })
  assert.equal(model.view().canSend, true)
  model.action('startTurn')
  expectSaveThen({ model, sent, state, reply }, {
    saveType: 'saveSessionDraft',
    save: { provider: 'agy', draft: '' },
    apply: save => state.threads.push(savedDraft(save)),
    next: { draft: '写周报', expectedDraft: '' },
  })
  assert.ok(state.threads[0].id)
})

test('模型和 CLI 仅在发送前随空白元数据落库，切换分组不能串用同名 ID，未确认时阻止发送并保留输入', () => {
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [], providers: {
    codex: { available: true, modelsStatus: 'ready', models: [{ id: 'pro' }] },
    agy: { available: true, modelsStatus: 'ready', models: [{ id: 'pro' }, { id: 'fast' }] },
  } })
  model.action('setModel', { provider: 'codex', model: 'fast' })
  assert.equal(model.view().thread.model, 'fast')
  model.action('setModel', { provider: 'agy', model: 'pro' })
  assert.equal(sent.length, 0)
  model.editDraft('处理文档，补充摘要')
  model.action('startTurn')
  const first = take(sent, 'saveSessionDraft', { provider: 'agy', model: 'pro', draft: '' })
  state.threads = [{ ...savedDraft(first), model: 'fast' }]
  reply(first)
  assert.equal(sent.length, 0)
  expectView(model, { model: 'pro', draft: '处理文档，补充摘要', error: /未能确认会话设置已保存/ })
  model.action('startTurn')
  expectSaveThen({ model, sent, state, reply }, {
    saveType: 'saveSessionDraft',
    save: { model: 'pro', draft: '' },
    apply: retry => { state.threads = [savedDraft(retry)] },
    next: { draft: '处理文档，补充摘要', expectedDraft: '' },
  })
})

test('快速调整强度时保留最新选择，旧回执不能覆盖，发送后新建会话继承原档位', () => {
  const entry = { id: 'pro', efforts: ['low', 'medium', 'high'] }
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [], providers: {
    codex: { available: true, modelsStatus: 'ready', models: [entry, { ...entry, id: 'other' }] },
  } })
  const pick = (effort, id = 'pro') => model.action('setModel', { provider: 'codex', model: id, effort })
  pick('low')
  pick('medium')
  pick('unsupported')
  assert.equal(model.view().thread.effort, 'unsupported')
  pick('high')
  model.editDraft('起草')
  assert.equal(sent.length, 0)
  model.action('startTurn')
  const { next: start } = expectSaveThen({ model, sent, state, reply }, {
    saveType: 'saveSessionDraft',
    save: { model: 'pro', effort: 'high', draft: '' },
    apply: first => { state.threads = [savedDraft(first)] },
    next: { draft: '起草' },
  })
  Object.assign(state.threads[0], { isDraft: false, status: 'completed', turnId: 't-1' })
  reply(start)
  pick('high', 'other')
  model.action('newSession')
  expectView(model, { effort: 'high', model: 'other' })
})

test('缓存里缺少所选档位且有遗留旧草稿时，打开为空不回填，新输入发送前仅保存强度元数据', () => {
  const row = { ...thread('a'), status: 'completed', model: 'pro', effort: 'high', draft: '继续' }
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [row], providers: {
    codex: { available: true, modelsStatus: 'ready', models: [{ id: 'pro', efforts: ['medium'] }] },
  } })
  expectView(model, { draft: '', canSend: false, effort: 'high' })
  model.editDraft('新指令')
  assert.equal(model.view().canSend, true)
  model.action('setModel', { provider: 'codex', model: 'pro', effort: 'medium' })
  model.action('startTurn')
  expectSaveThen({ model, sent, state, reply }, {
    save: { effort: 'medium', draft: '继续' },
    apply: save => { state.threads[0].effort = save.effort },
    next: { draft: '新指令', expectedDraft: '继续' },
  })
})

test('可重选现有会话的模型，刷新发现模型下线时保留文字并禁止静默替换', () => {
  const row = { ...thread('a'), status: 'completed', model: 'old' }
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [row], providers: {
    codex: { available: true, modelsStatus: 'idle' }, agy: { available: true, models: [{ id: 'fast' }] },
  } })
  model.editDraft('继续写')
  model.action('refreshModels')
  model.action('refreshModels')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'refreshModels')
  assert.equal(model.view().busy, false)
  state.providers.codex = { available: true, modelsStatus: 'ready', models: [{ id: 'new' }] }
  reply(sent.shift())
  expectView(model, { canSend: true, model: 'old' })
  model.action('setModel', { provider: 'agy', model: 'fast' })
  assert.equal(model.view().thread.provider, 'agy')
  assert.equal(sent.length, 0)
  model.action('setModel', { provider: 'codex', model: 'new' })
  assert.equal(model.view().draft, '继续写')
  model.action('startTurn')
  expectSaveThen({ model, sent, state, reply }, {
    save: { model: 'new', draft: '' },
    apply: save => { row.model = save.model },
    next: { draft: '继续写' },
  })
})

test('首发取消保留当前内存输入且不写入草稿，重试沿用新会话 ID，受理期间的新输入仅保留在当前会话', () => {
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [], providers })
  model.editDraft('第一条')
  model.action('startTurn')
  model.action('startTurn')
  const save = take(sent, 'saveSessionDraft', { draft: '' })
  assert.equal(sent.length, 0)
  state.threads.push(savedDraft(save))
  reply(save)
  const cancelled = take(sent, 'startTurn', { draft: '第一条' })
  reply(cancelled, { ok: false, cancelled: true })
  expectView(model, { draft: '第一条', isDraft: true })
  model.action('startTurn')
  const retry = sent.shift()
  assert.equal(retry.threadId, save.threadId)
  assert.notEqual(retry.inputId, cancelled.inputId)
  model.editDraft('下一条')
  Object.assign(state.threads[0], { isDraft: false, draft: '', status: 'running', turnId: 'accepted' })
  reply(retry)
  expectView(model, { isDraft: false, draft: '下一条', drafts: [] })
  assert.equal(sent.length, 0)
})

test('切换线程不串入输入、切回不自动恢复，且无后台保存请求', () => {
  const { model, sent } = fixture()
  model.editDraft('会话 A 未发内容')
  model.select('p', 'b')
  expectView(model, { thread: 'b', draft: '' })
  model.editDraft('会话 B 未发内容')
  model.select('p', 'a')
  expectView(model, { thread: 'a', draft: '' })
  model.select('p', 'b')
  expectView(model, { thread: 'b', draft: '' })
  assert.deepEqual(sent, [])
})

test('失效目录仍允许查看现有线程并编辑当前输入，不触发保存请求', async () => {
  const { model, sent } = fixture({ projects: [{ ...project, unavailable: true }], threads: [thread('a')] })
  model.action('newSession')
  assert.equal(model.view().thread.id, 'a')
  model.editDraft('保留在内存')
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(sent.length, 0)
  expectView(model, { draft: '保留在内存', canSend: false })
})

test('新增回执不抢走当前选择，取消删除不移除线程', () => {
  const { model, sent, state, reply } = fixture()
  model.action('chooseProject')
  model.select('p', 'b')
  state.projects.push(secondProject)
  reply(sent.shift(), { projectId: secondProject.id })
  assert.equal(model.view().thread.id, 'b')
  model.action('deleteThread')
  const remove = sent.shift()
  assert.equal(remove.threadId, 'b')
  reply(remove, { ok: false, cancelled: true, error: '已取消选择' })
  expectView(model, { thread: 'b', error: '' })
  model.select('p')
  model.action('removeProject')
  assert.deepEqual(sent.shift(), { type: 'removeProject', requestId: 'page-4', projectId: 'p' })
})

function execution() {
  const current = { ...thread('a'), status: 'idle' }
  const other = { ...thread('b', 'agy'), status: 'idle' }
  const context = fixture({
    projects: [project], threads: [current, other], revision: 1,
    providers: { codex: { available: true }, agy: { available: false, reason: '执行器未启用' } },
    noticeEnabled: true, noticeLevel: 'off',
  })
  const push = fields => {
    Object.assign(current, fields)
    context.state.revision++
    context.model.receive({ type: 'update', state: structuredClone(context.state) })
  }
  return { ...context, current, other, push }
}

test('同目录发送独立受理，旧回执不能覆盖新状态，新会话继承未加载到的模型', () => {
  const { model, state, sent, reply } = execution()
  state.providers.agy.available = true
  Object.assign(state.threads[0], { model: 'saved' })
  model.receive({ type: 'update', state: structuredClone(state) })
  model.editDraft('一')
  model.action('startTurn')
  const a = sent.shift()
  model.action('newSession')
  assert.equal(model.view().thread.model, 'saved')
  model.select('p', 'b')
  model.editDraft('二')
  assert(model.view().canSend)
  model.action('startTurn')
  const b = sent.shift()
  assert.equal(a.threadId, 'a')
  assert.equal(b.threadId, 'b')
  const earlier = structuredClone(state)
  earlier.revision = 2
  state.revision = 3
  for (const row of state.threads) Object.assign(row, { status: 'running', draft: '', turnId: row.id + '-turn' })
  reply(b)
  reply(a, { state: earlier })
  assert.equal(model.view().thread.id, 'b')
  assert.equal(model.view().thread.status, 'running')
  assert.equal(model.view().draft, '')
})

test('直发不写草稿且带唯一输入标识，在途新输入不被旧回执清空', () => {
  const { model, reply, sent, push } = execution()
  model.editDraft('最终稿')
  model.action('startTurn')
  model.action('startTurn')
  model.editDraft('下一条')
  const start = sent.shift()
  assert.match(start.inputId, /^[a-f0-9]{8}-[a-f0-9-]{27}$/)
  assert.deepEqual(start, { requestId: 'page-2', type: 'startTurn', inputId: start.inputId, threadId: 'a', draft: '最终稿', expectedDraft: '' })
  push({ draft: '', turnId: 'turn-1', status: 'running' })
  assert.equal(model.view().draft, '下一条')
  reply(start)
  assert.equal(model.view().draft, '下一条')
  assert.equal(model.view().canSend, false)
  assert.equal(sent.length, 0)
})

test('用户取消发送及启动失败时保留当前输入，不触发草稿保存', () => {
  const { model, reply, sent } = execution()
  model.editDraft('发送失败保留')
  model.action('startTurn')
  const start = sent.shift()
  reply(start, { ok: false, cancelled: true })
  assert.equal(model.view().error, '')
  assert.equal(model.view().draft, '发送失败保留')
  model.action('startTurn')
  const retry = sent.shift()
  assert.notEqual(retry.inputId, start.inputId)
  reply(retry, { ok: false, error: '登录已过期' })
  assert.equal(model.view().draft, '发送失败保留')
  assert.equal(model.view().error, '登录已过期')
  assert.equal(sent.length, 0)
})

test('工作快照只按版本前进，响应与过期审批不能覆盖新一轮或再次回答', () => {
  const { current, state, sent, model, push, reply } = execution()
  const approval = { id: 'r', title: '继续吗', options: [{ id: 'allow', label: '仅本次' }] }
  const identity = { threadId: 'a', turnId: 'turn-1', approvalId: 'r', optionId: 'allow' }
  push({ status: 'waiting', turnId: 'turn-1', approvals: [approval] })
  model.action('answer', { ...identity, threadId: 'b' })
  model.action('answer', { ...identity, optionId: 'other' })
  model.action('answer', { ...identity, approvalId: 'old' })
  assert.equal(sent.length, 0)
  model.action('answer', identity)
  model.action('answer', identity)
  const answer = sent.shift()
  assert.deepEqual(answer, { ...identity, requestId: 'page-2', type: 'answer' })
  const response = structuredClone(state)
  push({ status: 'running', turnId: 'turn-2', approvals: [], messages: [{ id: 'a', role: 'assistant', text: '新回复' }] })
  model.receive({ type: 'update', state: response })
  reply(answer, { state: response })
  assert.deepEqual(model.view().thread, current)
  model.action('answer', identity)
  model.action('cancel', identity)
  model.action('deleteThread')
  assert.equal(sent.length, 0)
  model.action('cancel', { threadId: 'a', turnId: 'turn-2' })
  const cancel = sent.shift()
  assert.deepEqual(cancel, { type: 'cancel', threadId: 'a', turnId: 'turn-2', requestId: 'page-3' })
  push({ status: 'cancelling' })
  reply(cancel)
  model.action('cancel', { threadId: 'a', turnId: 'turn-2' })
  assert.equal(sent.length, 0)
  assert.equal(model.view().running, true)
})

test('结果未知时可直接重试，未就绪的线程不发送也不存草稿，提醒选择只发送级别', () => {
  const { model, sent, state, push, reply } = execution()
  push({ status: 'unknown', turnId: 'turn-1' })
  model.editDraft('继续')
  assert.equal(model.view().canRemove, true)
  assert.equal(model.view().canSend, true)
  model.action('startTurn')
  const retry = sent.shift()
  assert.equal(retry.type, 'startTurn')
  assert.equal(retry.threadId, 'a')
  push({ status: 'running', turnId: 'turn-2', draft: '' })
  reply(retry)
  model.select('p', 'b')
  model.editDraft('保留')
  model.action('startTurn')
  assert.equal(sent.length, 0)
  assert.equal(model.view().canSend, false)
  model.action('setNotice', 'raw')
  model.action('setNotice', 'attention')
  const notice = sent.shift()
  assert.deepEqual(notice, { type: 'setNotice', level: 'attention', requestId: 'page-3' })
  state.noticeEnabled = false
  reply(notice)
  model.action('setNotice', 'all')
  assert.equal(sent.length, 0)
})

test('连接中断立即撤销旧审批和执行队列，手动刷新不会重放工作且保留当前输入', () => {
  const { model, sent, state, push, reply } = execution()
  model.editDraft('断线前')
  model.action('startTurn')
  const old = sent.shift()
  model.receive({ type: 'disconnected' })
  reply(old)
  push({ status: 'running', turnId: 'lost' })
  assert.equal(model.view().disconnected, true)
  assert.equal(model.view().canSend, false)
  model.action('startTurn')
  model.action('snapshot')
  const snapshot = sent.shift()
  assert.equal(snapshot.type, 'snapshot')
  state.threads[0].status = 'unknown'
  reply(snapshot)
  assert.equal(model.view().thread.status, 'unknown')
  assert.equal(model.view().draft, '断线前')
  assert.equal(sent.length, 0)
})

test('收起已完成的轮次，保留结果、异步通知、失败和仍在工作的子智能体', () => {
  const reply = (id, text, phase) => ({ id, role: 'assistant', turnId: 'a', text, phase })
  const rows = [reply('p', '处理中'.repeat(100), 'commentary'),
    { id: 'err', turnId: 'a', role: 'activity', steps: [{ kind: 'command', status: 'failed' }] },
    { id: 'miss-read', turnId: 'a', role: 'activity', steps: [{ kind: 'read', status: 'failed' }] },
    { id: 'miss-search', turnId: 'a', role: 'activity', steps: [{ kind: 'search', status: 'failed' }] },
    { id: 'miss-list', turnId: 'a', role: 'activity', steps: [{ kind: 'list', status: 'failed' }] },
    { id: 'agent', turnId: 'a', role: 'agents', agents: [{ status: 'running' }] },
    { id: 'done', turnId: 'a', role: 'agents', agents: [{ status: 'completed' }] },
    reply('page', '<html><body>成果</body></html>'),
    reply('report', '一份完整报告'.repeat(40)), reply('last', '完成'), reply('async', '提醒', 'async'),
    { id: 'new', turnId: 'b', role: 'activity', steps: [{ kind: 'read', status: 'failed' }] }]
  const turns = { a: { startedAt: null, completedAt: '2026-12-15T01:00:00Z' } }
  const result = foldTurns(rows, turns, new Map())
  assert.equal(result[0].text, '工作过程')
  assert.deepEqual(result.slice(1).map(row => row.id), ['err', 'agent', 'page', 'report', 'last', 'async', 'new'])
  assert.deepEqual(foldTurns(rows, turns, new Map([[result[0].id, true]])).slice(1), rows)
  assert.deepEqual(foldTurns([rows[9]], turns, new Map()), [rows[9]])
})

test('多次插话保留各自的工作段，分秒按 T3 的进位规则显示', () => {
  const rows = ['user', 'diff', 'user', 'diff', 'user', 'diff', 'assistant'].map((role, id) =>
    ({ id: String(id), turnId: 't', role, text: '正文' }))
  rows[2].steeredAt = '2026-12-15T01:00:10.000Z'
  rows[4].steeredAt = '2026-12-15T01:01:09.500Z'
  const turns = { t: { startedAt: '2026-12-15T01:00:00.000Z', completedAt: '2026-12-15T01:01:10.750Z' } }
  const folded = foldTurns(rows, turns, new Map())
  assert.deepEqual(folded.filter(row => row.role === 'turn-fold').map(row => row.text),
    ['工作了 1 分 11 秒', '继续工作了 1 分 0 秒', '继续工作了 1.3 秒'])
  const opened = foldTurns(rows, turns, new Map([[folded[3].id, true]]))
  assert.deepEqual(opened.filter(row => row.role !== 'turn-fold').map(row => row.id), ['0', '2', '3', '4', '6'])
})

test('加载前页绑定原线程和首条消息，增量快照不覆盖已读历史', () => {
  const { model, sent, push } = execution()
  const message = id => ({ id, role: 'assistant', text: id })
  push({ historyTruncated: true, messages: [message('b'), message('c')] })
  model.action('history')
  const load = sent.shift()
  assert.deepEqual(load, { type: 'history', before: 'b', requestId: 'page-2', threadId: 'a' })
  model.select('p', 'b')
  const old = { startedAt: null, completedAt: '2026-12-15T01:00:00Z' }
  model.receive({ ok: true, requestId: load.requestId, messages: [message('a'), message('b')], historyTruncated: false,
    completedTurns: { old } })
  assert.deepEqual(model.view().thread.messages, [])
  model.select('p', 'a')
  assert.deepEqual(model.view().thread.messages.map(m => m.id), ['a', 'b', 'c'])
  push({ messages: [message('c'), message('d')], completedTurns: { latest: old } })
  assert.deepEqual(model.view().thread.completedTurns, { old, latest: old })
  assert.deepEqual(model.view().thread.messages.map(m => m.id), ['a', 'b', 'c', 'd'])
  model.action('history')
  assert.equal(sent.length, 0)
})

test('旧会话复用本机执行器，确认前清空草稿的推送不视为发送回执', () => {
  const { model, sent, push, reply } = execution()
  model.editDraft('写周报')
  assert.equal(model.view().canSend, true)
  model.action('startTurn')
  const command = sent.shift()
  assert.equal(command.type, 'startTurn')
  push({ draft: '', status: 'starting' })
  assert.equal(model.view().draft, '写周报')
  reply(command)
  assert.equal(model.view().draft, '')
})

test('快照未携带任何历史时允许从 latest 分页，重复推送保留已加载页面', () => {
  const { model, sent, push } = execution()
  push({ messages: [], historyTruncated: true })
  model.action('history')
  const load = sent.shift()
  assert.equal(load.before, 'latest')
  const latest = { id: 'last', role: 'assistant', text: '最近的消息' }
  model.receive({ ok: true, requestId: load.requestId, messages: [latest], historyTruncated: true })
  push({ messages: [], historyTruncated: true })
  assert.deepEqual(model.view().thread.messages, [latest])
  model.action('history')
  assert.equal(sent.shift().before, latest.id)
})

test('仅展开已结束的长步骤时加载内容，不阻塞输入和切换，掉线释放请求', async () => {
  const message = { id: 'log', role: 'step', status: 'completed', text: null }
  const a = { ...thread('a'), messages: [message, { id: 'small', role: 'step', text: 'short' }] }
  const { model, sent, reply } = fixture({ projects: [project], threads: [a, thread('b')] }, { projectId: 'p', threadId: 'a' })
  assert.equal(await model.readStep('small'), null)
  assert.equal(await model.readStep('other'), null)
  assert.equal(sent.length, 0)
  const read = model.readStep('log')
  assert.equal(model.view().busy, false)
  const command = sent.shift()
  assert.equal(command.type, 'stepOutput')
  assert.equal(command.threadId, 'a')
  assert.equal(command.messageId, 'log')
  model.select('p', 'b')
  reply(command, { text: 'thread a' })
  assert.equal(await read, 'thread a')
  assert.equal(model.view().thread.id, 'b')
  assert.equal(model.view().thread.messages.length, 0)
  model.select('p', 'a')
  const pending = model.readStep('log')
  model.receive({ type: 'disconnected' })
  assert.equal(await pending, null)
})

test('实时计时向下取整，插话后保留整轮起点，只有本轮最后一组步骤显示当前操作', () => {
  const startedAt = '2026-12-15T11:00:00.000Z'
  const at = elapsed => workingTime(startedAt, Date.parse(startedAt) + elapsed).text
  assert.equal(at(-1000), '已工作 0 秒')
  assert.equal(at(59999), '已工作 59 秒')
  assert.equal(at(60000), '已工作 1 分 0 秒')
  assert.equal(at(3666555), '已工作 1 小时 1 分 6 秒')
  const thread = { turnId: 't', status: 'running', startedAt }
  const step = { role: 'step', kind: 'command', summary: '/bin/zsh -lc "pwd"', turnId: 't', status: 'running' }
  const messages = [
    { role: 'user', turnId: 't' }, { ...step, id: 'a', status: 'completed' },
    { role: 'user', turnId: 't', steeredAt: '2026-12-15T11:00:12.000Z' },
    { role: 'assistant', turnId: 't', text: '准备检查目录。', phase: 'commentary' },
    { ...step, id: 'b' }, { ...step, id: 'c', kind: 'read', status: 'completed', summary: 'file.txt' },
  ]
  const rows = activityRows(messages, thread)
  assert.deepEqual(rows.map(row => row.role), ['user', 'activity', 'user', 'working', 'assistant', 'activity'])
  assert.equal(rows[3].startedAt, startedAt)
  assert.equal(rows[1].live, undefined)
  assert.deepEqual(liveStepLabel(rows.at(-1).live), { action: '正在运行', subject: 'pwd' })
  messages[4].status = 'completed'
  assert.deepEqual(liveStepLabel(activityRows(messages, thread).at(-1).live), { action: '正在读取', subject: 'file.txt' })
  assert.equal(activityRows(messages, { ...thread, status: 'completed' }).some(row => row.role === 'working' || row.live), false)

  // 运行中的子智能体即使之后有进度播报或已完成工具步骤，底部仍展示等待状态。
  const withAssistant = [
    { role: 'user', turnId: 't' },
    { role: 'agent', id: 'ag1', turnId: 't', title: 'Frontend Coder', status: 'running' },
    { role: 'assistant', id: 'as1', turnId: 't', text: '现已派发修复，完成后审查。' },
  ]
  const waitingAfterReply = activityRows(withAssistant, thread)
  assert.deepEqual(waitingAfterReply.at(-1), { role: 'thinking', id: 'thinking/t', text: '正在等待 1 个子智能体' })
  const withCompletedStep = [
    { role: 'user', turnId: 't' },
    { role: 'agent', id: 'ag1', turnId: 't', title: 'Frontend Coder', status: 'running' },
    { role: 'agent', id: 'ag2', turnId: 't', title: 'Backend Coder', status: 'running' },
    { role: 'step', id: 'st1', kind: 'tool', summary: 'Run update_steps', turnId: 't', status: 'completed' },
  ]
  const waitingAfterStep = activityRows(withCompletedStep, thread)
  assert.deepEqual(waitingAfterStep.at(-1), { role: 'thinking', id: 'thinking/t', text: '正在等待 2 个子智能体' })
  withAssistant[1].status = 'completed'
  assert.equal(activityRows(withAssistant, thread).some(row => row.role === 'thinking'), false)

  // pending 用户气泡在空闲、草稿、完成、失败、取消或无 turnId 时同次产出 thinking 占位，不与宿主运行态重复。
  const pending = { id: 'pending/u1', role: 'user', text: '你好', pending: true }
  for (const idle of [
    { status: 'idle', isDraft: true, messages: [] },
    { status: 'completed', turnId: 'prev', messages: [{ id: 'm0', role: 'user', turnId: 'prev' }] },
    { status: 'failed', turnId: 'prev' },
    { status: 'cancelled', turnId: 'prev' },
    { status: 'starting' },
  ]) {
    const out = activityRows([pending], idle)
    assert.deepEqual(out.at(-1), { role: 'thinking', id: 'thinking/pending/u1', text: '正在发送…' })
  }
  assert.deepEqual(activityRows([pending], { status: 'idle' }, 'Sending…').at(-1),
    { role: 'thinking', id: 'thinking/pending/u1', text: 'Sending…' })
  assert.deepEqual(activityRows([pending], { status: 'starting', turnId: 't1' }).map(r => [r.role, r.id, r.text]), [
    ['user', 'pending/u1', '你好'],
    ['working', 'working/t1', ''],
    ['thinking', 'thinking/t1', '正在连接执行器'],
  ])
  assert.equal(activityRows([pending], { status: 'running', turnId: 't1', backgroundHolding: true }).some(r => r.role === 'thinking'), false)
  assert.equal(activityRows([pending], { status: 'waiting', turnId: 't1' }).some(r => r.role === 'thinking'), false)
  assert.equal(activityRows([{ id: 'm1', inputId: 'u1', turnId: 't1', role: 'user', text: '你好' },
    { id: 'a1', turnId: 't1', role: 'assistant', text: '首段' }], { status: 'running', turnId: 't1' }).some(r => r.role === 'thinking'), false)
})

test('索引按可见轮次高亮，长回答沿用提问位置，窄边栏不会挡住正文', () => {
  const rowIndices = [0, 5, 9, 15]
  const current = (visibleStart, visibleEnd) => resolveTimelineMinimapCurrentIndex({ rowIndices, visibleStart, visibleEnd })
  assert.equal(current(6, 8), 1)
  assert.equal(current(6, 12), 2)
  assert.deepEqual(rowIndices.map((row, i) => isTimelineMinimapTurnVisible(row, rowIndices[i + 1], 6, 12)),
    [false, true, true, false])
  assert.deepEqual(resolveTimelineMinimapHitStrip(23), { left: 0, width: 8 })
  assert.deepEqual(resolveTimelineMinimapHitStrip(70), { left: 32, width: 38 })
  // 外置头像（51px）与左侧索引避让边界：60/85/100px 保留外置并退回 compact 非常显索引；>=107px（1280px）恢复常显。
  for (const [gap, avail, persistent, strip, interactive] of [
    [60, 8, false, { left: 0, width: 8 }, false],
    [85, 8, false, { left: 0, width: 8 }, false],
    [100, 8, false, { left: 0, width: 8 }, false],
    [107, 56, true, { left: 32, width: 24 }, true],
    [125, 74, true, { left: 32, width: 40 }, true],
  ]) {
    assert.equal(resolveMessageAvatarLayout(gap, gap === 125 ? 108 : gap, 51), 'outside')
    const available = resolveTimelineMinimapAvailableGutter(gap, 51)
    assert.equal(available, avail)
    assert.equal(resolveTimelineMinimapHasPersistentGutter(available), persistent)
    const hit = resolveTimelineMinimapHitStrip(available)
    assert.deepEqual(hit, strip)
    assert.equal(resolveTimelineMinimapNavigationInteractive(hit.width), interactive)
  }
  assert.equal(resolveMessageAvatarLayout(51, 51, 51), 'outside')
  assert.deepEqual(resolveTimelineMinimapHitStrip(resolveTimelineMinimapAvailableGutter(51, 51)), { left: 0, width: 0 })
  for (const [left, right, gutter] of [[50.9, 60, 51], [60, 50.9, 51], [16, 16, 51], [85, 85, 0], [NaN, 85, 51]]) {
    assert.equal(resolveMessageAvatarLayout(left, right, gutter), 'header')
  }
  // 非外置状态保持原索引边距算法不变。
  assert.equal(resolveTimelineMinimapAvailableGutter(50, 0), 50)
  assert.equal(resolveTimelineMinimapHasPersistentGutter(50), true)
  assert.deepEqual(resolveTimelineMinimapHitStrip(50), { left: 32, width: 18 })
  assert.equal(resolveTimelineMinimapAvailableGutter(16, 0), 16)
  assert.equal(resolveTimelineMinimapAvailableGutter(NaN, 51), 0)
  const index = pointerY => resolveTimelineMinimapIndexFromPointer({ pointerY, railTop: 120, railHeight: 56, itemCount: 8 })
  assert.deepEqual([115, 126, 161, 180].map(index), [0, 1, 5, 7])
})

test('索引跨页跳转只拼接一次，切换会话会丢弃延迟返回的旧页面', async () => {
  const { model, sent, push } = execution()
  const entry = id => ({ role: 'user', id, text: id })
  push({ historyTruncated: true, messages: [entry('c')] })
  const load = () => model.history.loadThrough('a', new AbortController().signal)
  const receive = (id, more) => model.receive({ ok: true, requestId: sent.shift().requestId,
    messages: [entry(id)], historyTruncated: more })
  const aborted = load()
  model.select('p', 'b')
  receive('b', true)
  assert.equal(await aborted, false)
  model.select('p', 'a')
  const jump = load()
  receive('b', true)
  await Promise.resolve()
  assert.equal(sent[0].before, 'b')
  assert.deepEqual(model.view().thread.messages.map(m => m.id), ['c'])
  receive('a', false)
  assert.equal(await jump, true)
  assert.deepEqual(model.view().thread.messages.map(m => m.id), ['a', 'b', 'c'])
})

test('议题摘要卡片提取可读标题与要点，章节速览跳过代码块内的伪标题', () => {
  const excerpt = summarizeIssueNote({ kind: 'selection', text: '  只保留关键结论  \n第二行  ' }, 300)
  assert.deepEqual(excerpt, { isExcerpt: true, headline: '', summary: '只保留关键结论  \n第二行' })

  const report = [
    '三模型总计 636 轮评测已完成。',
    '---',
    '### 一、**核心实测对比** (`636` 轮)',
    '| 指标 | `gpt-6`<br/>对照 → 实验 |',
    '| --- | ---: |',
    '| **正确率** | 90.9% → 97.5% |',
    '```bash',
    '# 代码注释不应被识别为章节标题',
    '```',
    '## 二、[失败与翻盘](src/eval.js)',
  ].join('\n')
  const digest = summarizeIssueNote({ kind: 'answer', text: report }, 300)
  assert.equal(digest.isExcerpt, false)
  assert.equal(digest.headline, '一、核心实测对比 (636 轮)')
  assert.match(digest.summary, /三模型总计 636 轮评测已完成/)
  assert.match(digest.summary, /正确率 90\.9% → 97\.5%/)

  const headings = extractIssueHeadings(report, 8)
  assert.deepEqual(headings, [
    { index: 0, level: 3, title: '一、核心实测对比 (636 轮)' },
    { index: 1, level: 2, title: '二、失败与翻盘' },
  ])
})

test('子智能体仅合并紧邻派发，后续经过步骤或回复后新启动或复用独立展示在新位置', () => {
  const messages = [
    { role: 'user', id: 'u1', turnId: 't1', text: '分阶段执行' },
    { role: 'agent', id: 'a1', turnId: 't1', provider: 'agy', title: 'Ops Config Coder', status: 'completed' },
    { role: 'agent', id: 'a2', turnId: 't1', provider: 'agy', title: 'WebUI Coder', status: 'completed' },
    { role: 'assistant', id: 'as1', turnId: 't1', provider: 'agy', text: '已并行启动第一阶段开发' },
    { role: 'step', id: 's1', turnId: 't1', provider: 'agy', kind: 'reasoning', title: '分析', status: 'completed' },
    { role: 'step', id: 's2', turnId: 't1', provider: 'agy', kind: 'tool', title: '调用工具', status: 'completed' },
    { role: 'assistant', id: 'as2', turnId: 't1', provider: 'agy', text: '现已启动后端重构。' },
    { role: 'agent', id: 'a3', turnId: 't1', provider: 'agy', title: 'Gateway Coder', status: 'running' },
  ]
  const rows = activityRows(messages, { turnId: 't1', status: 'running', startedAt: new Date().toISOString() })
  const agentGroups = rows.filter(row => row.role === 'agents')
  assert.equal(agentGroups.length, 2)
  assert.deepEqual(agentGroups[0].agents.map(a => a.id), ['a1', 'a2'])
  assert.deepEqual(agentGroups[1].agents.map(a => a.id), ['a3'])
  assert.equal(rows.indexOf(agentGroups[0]) < rows.findIndex(r => r.id === 'as1'), true)
  assert.equal(rows.indexOf(agentGroups[1]) > rows.findIndex(r => r.id === 'as2'), true)
  assert.deepEqual(rows.at(-1), { role: 'thinking', id: 'thinking/t1', text: '正在等待 1 个子智能体' })
})

test('右侧边栏焦点自适应宽度算法计算精确，弹簧临界阻尼平滑收敛无过冲且支持中途折返', () => {
  assert.equal(inspectorFocusWidth('thread', 1000), 300)
  assert.equal(inspectorFocusWidth('inspector', 1000), 650)
  assert.equal(inspectorFocusWidth(null, 1000), 470)

  // Critically damped spring progresses monotonically without overshoot.
  let state = { value: 300, velocity: 0, target: 650, done: false }
  const samples = []
  for (let i = 0; i < 60 && !state.done; i++) {
    state = { ...state, ...stepInspectorSpring({ ...state, dt: 1 / 60 }) }
    samples.push(state.value)
    assert.ok(state.value <= 650, 'should not overshoot target')
  }
  assert.equal(state.done, true)
  assert.equal(state.value, 650)
  assert.ok(samples.length > 8 && samples.length < 55, 'expected smooth multi-frame transition')
  assert.ok(samples[0] > 300 && samples[0] < 360, 'should not snap instantaneously')

  // Mid-flight interruption inherits velocity and smoothly reverses.
  const mid = stepInspectorSpring({ value: 420, velocity: 1200, target: 300, dt: 1 / 60 })
  assert.equal(mid.done, false)
  assert.ok(mid.velocity < 1200)

  const node = (within = new Set(), match = '') => ({
    contains: target => target === node || within.has(target),
    closest: sel => (match && sel.split(',').some(part => part.trim() === match)) ? {} : null,
  })
  const grip = node(), panel = node(), threadArea = node(), inspectButtons = node()
  const linkInThread = node(new Set(), 'a[href]')
  const draftInThread = node()
  const modalNode = node(new Set(), 'dialog')
  const threadCtx = {
    panel: { contains: t => t === panel },
    threadArea: { contains: t => t === threadArea || t === linkInThread || t === draftInThread },
    issuePage: { contains: () => false },
    grip: { contains: t => t === grip },
    inspectButtons: { contains: t => t === inspectButtons },
  }
  assert.equal(resolveWorkZone(draftInThread, threadCtx), 'thread')
  assert.equal(resolveWorkZone(linkInThread, threadCtx), 'inspector')
  assert.equal(resolveWorkZone(panel, threadCtx), 'inspector')
  assert.equal(resolveWorkZone(inspectButtons, threadCtx), 'inspector')
  assert.equal(resolveWorkZone(grip, threadCtx), null)
  assert.equal(resolveWorkZone(modalNode, threadCtx), null)
})

test('跨平台快捷键与文件管理器文案在 macOS 和 Windows 上均正确格式化', async () => {
  const { shortcutLabel, fileManagerLabel, isWindowsPlatform } = await import('../algorithms/shortcut.ts')
  assert.equal(isWindowsPlatform({ platform: 'Win32' }), true)
  assert.equal(isWindowsPlatform({ platform: 'MacIntel' }), false)
  for (const [label, isWin, expected] of [
    ['⌘⇧G', false, '⌘⇧G'], ['⌘⇧G', true, 'Ctrl+Shift+G'], ['⌘O', true, 'Ctrl+O'],
    ['⌘点击', true, 'Ctrl+点击'], ['⌘Enter', true, 'Alt+Enter'], ['⇧Enter', true, 'Shift+Enter'],
  ]) assert.equal(shortcutLabel(label, isWin), expected)
  assert.equal(fileManagerLabel(false), '在访达中显示')
  assert.equal(fileManagerLabel(true), '在资源管理器中显示')
})

test('监控搜索保留总数，未计时排在末尾，技能没有耗时列', () => {
  const data = { tools: [
    { name: 'Read', count: 3, timed: 0, total: null, average: null },
    { name: 'web', count: 1, timed: 1, total: 0, average: 0 },
  ], skills: [{ name: 'pdf', count: 2 }] }
  const view = monitorView(data, false, '', 'total', 1)
  assert.equal(view.rows[0].name, 'web')
  assert.equal(view.time, 0)
  const filtered = monitorView(data, false, 'READ', 'count', -1)
  assert.equal(filtered.rows.length, 1)
  assert.equal(filtered.calls, 4)
  assert.deepEqual(monitorView(data, true, '', 'count', -1).rows, [{ name: 'pdf', count: 2, width: '100%' }])
  assert.equal(formatDuration(null), '—')
  assert.equal(formatDuration(0), '0 ms')
  assert.equal(formatDuration(62000, '分', '秒'), '1 分 2 秒')
})

test('记忆列表支持四区分区筛选、常驻项无会话兼容、证据来源推导与多字段检索', () => {
  const items = [
    {
      id: 'pref-1', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish',
      topic: '代码风格', body: '默认使用 ESM，不引入多余依赖',
      revision: 2, updatedAt: '2026-12-20', evidence: [{ quote: '不要加额外库' }],
    },
    {
      id: 'pit-1', zone: 'pitfalls', projectId: 'p1', project: 'ChonkyFish',
      topic: 'WKWebView 注入', body: 'fallback body',
      mistake: '直接拼接 innerHTML 触发 CSP 拦截', fix: '使用 React 或安全 DOM 构造',
      evidence: [{ quote: '千万别用 innerHTML', role: 'user' }],
    },
    {
      id: 'wf-1', zone: 'workflows', projectId: 'p2', project: 'OtherApp',
      topic: '发布前检查', body: '按步骤验证',
      steps: ['运行 npm run test:i18n', '运行 npm run test:work-ui'],
      evidence: [{ quote: '每次提交前跑这两组测试', role: 'assistant' }],
    },
    {
      id: 'ep-legacy', projectId: 'p1', project: 'ChonkyFish',
      threadId: 't-1', thread: '调试会话', topic: '旧事件记录',
      body: '没有 zone 字段的历史条目', sourceRole: 'user',
    },
  ]

  assert.equal(zoneOf(items[3]), 'episodes')
  assert.equal(zoneOf({ zone: 'unknown-zone' }), 'episodes')

  const all = memoryView(items, { project: '', thread: '', source: 'all', query: '', zone: 'all' }, 0, 10)
  assert.deepEqual(all.zones, { all: 4, preferences: 1, pitfalls: 1, workflows: 1, episodes: 1 })
  assert.equal(all.total, 4)
  assert.deepEqual([...all.threads.keys()], ['t-1'])
  assert.deepEqual(all.rows.map(r => [r.item.id, r.zone, r.source, r.number]), [
    ['pref-1', 'preferences', 'user', 1],
    ['pit-1', 'pitfalls', 'user', 2],
    ['wf-1', 'workflows', 'assistant', 3],
    ['ep-legacy', 'episodes', 'user', 4],
  ])

  // Selecting a specific zone keeps total counts for all zones and preserves original #number.
  const pitfalls = memoryView(items, { zone: 'pitfalls', source: 'all', query: '' }, 0, 10)
  assert.deepEqual(pitfalls.zones, { all: 4, preferences: 1, pitfalls: 1, workflows: 1, episodes: 1 })
  assert.deepEqual(pitfalls.rows.map(r => [r.item.id, r.number]), [['pit-1', 2]])

  // Selecting a specific thread filters out resident items without threadId.
  const threaded = memoryView(items, { thread: 't-1', source: 'all', query: '' }, 0, 10)
  assert.deepEqual(threaded.rows.map(r => r.item.id), ['ep-legacy'])

  // Search matches mistake, fix, steps, and evidence.quote.
  for (const [query, expected] of [
    ['CSP', ['pit-1']], ['安全 DOM', ['pit-1']], ['test:work-ui', ['wf-1']], ['不要加额外库', ['pref-1']],
  ]) assert.deepEqual(memoryView(items, { query }, 0, 10).rows.map(r => r.item.id), expected)
  assert.deepEqual(memoryView(items, { zone: 'workflows', query: '#3' }, 0, 10).rows.map(r => r.item.id), ['wf-1'])
})

test('上下文注入监控汇总常驻容量预算、项目名映射与注入块排序比例', () => {
  const payload = {
    tools: [],
    skills: [],
    context: {
      budgetChars: 4000,
      turns: 12,
      injectedTurns: 10,
      totalInjectedChars: 24500,
      averageInjectedChars: 2450,
      maxInjectedChars: 4200,
      blocks: [
        { name: 'residentMemory', count: 10, totalChars: 12000, averageChars: 1200, maxChars: 1800 },
        { name: 'memoryTools', count: 10, totalChars: 6000, averageChars: 600, maxChars: 600 },
        { name: 'workbenchInstructions', count: 0, totalChars: 0, averageChars: null, maxChars: 0 },
        { name: 'otherTools', count: 8, totalChars: 6500, averageChars: 812.5, maxChars: 900 },
      ],
      projects: [
        {
          projectId: 'proj-alpha', residentChars: 4320, budgetChars: 4000, truncated: true,
          zones: { preferences: { count: 3, chars: 1200 }, pitfalls: { count: 4, chars: 1820 }, workflows: { count: 2, chars: 1300 }, episodes: { count: 15 } },
          turns: 6, injectedResidentChars: 24000,
        },
        {
          projectId: 'unmapped-project-identifier-9999', residentChars: 1000, budgetChars: 4000, truncated: false,
          zones: { preferences: { count: 2, chars: 600 }, pitfalls: { count: 1, chars: 400 }, workflows: { count: 0, chars: 0 }, episodes: { count: 4 } },
          turns: 4, injectedResidentChars: 4000,
        },
      ],
    },
  }

  const projectsMap = new Map([['proj-alpha', 'ChonkyFish']])
  const view = contextMonitorView(payload, projectsMap, '', 'totalChars', -1)
  assert.equal(view.totalResidentChars, 5320)
  assert.equal(view.averageInjectedChars, 2450)
  assert.equal(view.maxInjectedChars, 4200)
  assert.equal(view.projects.length, 2)
  assert.equal(view.projects[0].name, 'ChonkyFish')
  assert.equal(view.projects[0].ratio, 100)
  assert.equal(view.projects[0].overBudget, true)
  assert.equal(view.projects[0].truncated, true)
  assert.equal(view.projects[0].zones.episodes.count, 15)
  assert.equal(view.projects[1].name, 'unmapped…')
  assert.equal(view.projects[1].ratio, 25)
  assert.equal(view.projects[1].overBudget, false)

  assert.deepEqual(view.blocks.map(b => [b.name, b.width]), [
    ['residentMemory', '100%'],
    ['otherTools', (100 * 6500 / 12000) + '%'],
    ['memoryTools', '50%'],
    ['workbenchInstructions', '0%'],
  ])

  // Null averageChars always sorts last even in ascending order.
  const byAverageAsc = contextMonitorView(payload, projectsMap, '', 'averageChars', 1)
  assert.deepEqual(byAverageAsc.blocks.map(b => b.name), [
    'memoryTools', 'otherTools', 'residentMemory', 'workbenchInstructions',
  ])

  // Search filters projects and blocks while keeping totalResidentChars intact.
  const searched = contextMonitorView(payload, projectsMap, 'chonky', 'totalChars', -1)
  assert.equal(searched.totalResidentChars, 5320)
  assert.deepEqual(searched.projects.map(p => p.name), ['ChonkyFish'])

  assert.equal(formatChars(null, '字', 'zh-CN'), '—')
  assert.equal(formatChars(4320, '字', 'zh-CN'), '4,320 字')
  assert.equal(formatChars(1250.6, 'chars', 'en'), '1,251 chars')
})

test('监控与上下文注入计算覆盖兼容边界、缺值、排序及生成式回归', () => {
  for (const empty of [{}, null, undefined, { tools: [], skills: [] }]) {
    const view = contextMonitorView(empty, null)
    assert.deepEqual([view.budgetChars, view.totalResidentChars, view.averageInjectedChars, view.projects, view.blocks], [4000, 0, null, [], []])
  }
  const mapInput = {
    budgetChars: 0, averageInjectedChars: Number.NaN,
    projects: [
      { projectId: 'p-map', residentChars: 1000, budgetChars: 0 }, { projectId: 'p-arr', residentChars: 500 },
      { projectId: 'p-obj', residentChars: 200 }, { projectId: 'p-blank', residentChars: 100 },
      { projectId: 'hasOwnProperty', residentChars: 50 }, { projectId: '', residentChars: 10 }, null,
    ],
    blocks: [
      { name: 'alpha', count: 2, totalChars: 100, averageChars: Number.POSITIVE_INFINITY, maxChars: 60 },
      { name: 'beta', label: '自定义标签', count: 1, totalChars: 200, averageChars: 200, maxChars: 200 },
    ],
  }
  const nameOf = (projectsMap, id) => contextMonitorView(mapInput, projectsMap).projects.find(item => item.projectId === id)?.name
  assert.equal(nameOf(new Map([['p-map', 'Mapped']]), 'p-map'), 'Mapped')
  assert.equal(nameOf(new Map([['p-blank', '  ']]), 'p-blank'), 'p-blank')
  assert.equal(nameOf([{ projectId: 'p-arr', name: 'Arr' }], 'p-arr'), 'Arr')
  assert.equal(nameOf([{ id: 'p-arr', name: 'ArrId' }], 'p-arr'), 'ArrId')
  assert.equal(nameOf({ 'p-obj': { name: 'Obj' } }, 'p-obj'), 'Obj')
  assert.equal(nameOf({}, 'hasOwnProperty'), 'hasOwnProperty')
  assert.equal(nameOf({}, ''), '—')
  assert.ok(Number.isNaN(monitorView({ tools: [{ name: 't', count: 1, timed: 1, average: null }], skills: [] }, false, '', 'count', -1).time))
  assert.equal(contextMonitorView(mapInput, {}, '', 'invalidKey', -1).blocks[0].name, 'beta')
  assert.equal(contextMonitorView(mapInput, {}, '自定义').totalResidentChars, 1860)
  assert.deepEqual([formatDuration(undefined), formatChars(Number.NaN), formatChars(Number.POSITIVE_INFINITY)], ['—', '—', '—'])

  let seed = 0x5f3759df
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000
  const int = max => Math.floor(next() * max)
  const assertSorted = (rows, key, dir, tag) => rows.slice(1).forEach((curr, i) => {
    const prev = rows[i]
    if (prev[key] == null) assert.equal(curr[key], null, tag)
    else if (curr[key] != null) assert.ok(dir * (prev[key] - curr[key]) < 0 || (prev[key] === curr[key] && prev.name.localeCompare(curr.name) <= 0), tag)
  })
  const toolKeys = ['count', 'total', 'average'], ctxKeys = ['count', 'totalChars', 'averageChars', 'maxChars']
  for (let trial = 0; trial < 32; trial++) {
    const tag = `seed=0x5f3759df trial=${trial}`, dir = next() < 0.5 ? -1 : 1
    const query = ['', 'a', 'READ', 'none'][int(4)]
    const tools = Array.from({ length: int(7) }, (_, i) => {
      const timed = next() < 0.35 ? 0 : 1 + int(3)
      const total = timed === 0 ? null : (next() < 0.35 ? 0 : int(5000))
      return { name: `${i % 2 ? 'Read' : 'Tool'}-${int(3)}`, count: int(10), timed, total, average: timed ? total / timed : null }
    })
    const skills = Array.from({ length: int(5) }, (_, i) => ({ name: `skill-${i}-${int(2)}`, count: int(8) }))
    const data = { tools, skills }, toolKey = toolKeys[int(3)], ctxKey = ctxKeys[int(4)]
    const base = monitorView(data, false, '', toolKey, dir), filtered = monitorView(data, false, query, toolKey, dir)
    assert.deepEqual([filtered.calls, filtered.uses, filtered.time], [base.calls, base.uses, base.time], tag)
    if (tools.some(row => row.timed) && tools.every(row => !row.timed || row.total === 0)) assert.equal(filtered.time, 0, tag)
    assertSorted(filtered.rows, toolKey, dir, tag)
    const skillRows = monitorView(data, true, query, 'count', dir).rows
    assertSorted(skillRows, 'count', dir, tag)
    for (const row of skillRows) assert.deepEqual(Object.keys(row).sort(), ['count', 'name', 'width'], tag)

    const context = {
      budgetChars: next() < 0.25 ? 0 : 500 + int(3500),
      blocks: ctxKeys.map((name, i) => ({ name, count: i, totalChars: i * 300, averageChars: next() < 0.4 ? null : i * 150, maxChars: i * 300 })),
      projects: Array.from({ length: int(4) }, (_, i) => ({ projectId: `p-${i}`, residentChars: int(5000), budgetChars: next() < 0.3 ? 0 : 1000, truncated: next() < 0.3 })),
    }
    const baseCtx = contextMonitorView({ ...data, context }, {}, '', ctxKey, dir)
    const filteredCtx = contextMonitorView(context, {}, query, ctxKey, dir)
    assert.equal(filteredCtx.totalResidentChars, baseCtx.totalResidentChars, tag)
    assertSorted(filteredCtx.blocks, ctxKey, dir, tag)
    for (const p of filteredCtx.projects) assert.ok(p.ratio <= 100 && p.overBudget === (p.truncated || p.residentChars > p.budgetChars), tag)
  }
})

test('收尾保留天数校验与规范化直接消费 DESKTOP.work.settledRetention，接受 0 和 1..3650 整数并拒绝非法输入', () => {
  const policy = DESKTOP.work.settledRetention
  for (const [input, expected] of [
    [undefined, policy.defaultDays], [null, policy.defaultDays], [-1, policy.defaultDays],
    [policy.maxDays + 1, policy.defaultDays], [String(policy.defaultDays), policy.defaultDays],
    [policy.disabledValue, policy.disabledValue], [policy.minDays, policy.minDays], [policy.maxDays, policy.maxDays],
  ]) assert.equal(normalizeSettledRetentionDays(input, policy), expected)

  for (const valid of [policy.disabledValue, policy.minDays, policy.defaultDays, policy.maxDays]) {
    assert.equal(isValidSettledRetentionDays(valid, policy), true)
  }
  for (const invalid of [-1, 0.5, policy.maxDays + 1, NaN, Infinity, String(policy.defaultDays), null, undefined]) {
    assert.equal(isValidSettledRetentionDays(invalid, policy), false)
  }

  const rangeErr = { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays }
  for (const [input, expected] of [
    [String(policy.disabledValue), { ok: true, days: policy.disabledValue }],
    [` ${policy.minDays} `, { ok: true, days: policy.minDays }],
    [String(policy.maxDays), { ok: true, days: policy.maxDays }],
    ['', { ok: false, code: 'empty' }], ['   ', { ok: false, code: 'empty' }],
    [String(policy.maxDays + 1), rangeErr], ['999999999999999999', rangeErr],
  ]) assert.deepEqual(parseSettledRetentionDaysInput(input, policy), expected)
  for (const bad of ['-1', '3.5', '1e2', '30d', '+7', '1 0']) {
    assert.deepEqual(parseSettledRetentionDaysInput(bad, policy), { ok: false, code: 'invalid' })
  }

  // Custom policy bounds propagate without hardcoded fallbacks.
  const custom = { defaultDays: 14, disabledValue: 0, minDays: 2, maxDays: 60 }
  assert.equal(normalizeSettledRetentionDays(1, custom), 14)
  assert.deepEqual(parseSettledRetentionDaysInput('1', custom), { ok: false, code: 'range', min: 2, max: 60 })
  assert.deepEqual(parseSettledRetentionDaysInput('61', custom), { ok: false, code: 'range', min: 2, max: 60 })
  assert.deepEqual(parseSettledRetentionDaysInput('60', custom), { ok: true, days: 60 })
})

test('工作台命令 setSettledRetentionDays 发送精确数字参数，保存后刷新快照，失败与断线返回明确错误', async () => {
  const policy = DESKTOP.work.settledRetention
  const expired = { ...thread('old'), status: 'completed', settledAt: '2026-01-01T00:00:00Z' }
  const { model, sent, state } = fixture({
    revision: 1,
    supportsSettlement: true,
    settledRetentionDays: policy.defaultDays,
    projects: [project],
    threads: [thread('a'), expired],
  })

  const rangePattern = new RegExp(`${policy.disabledValue}.*${policy.minDays}.*${policy.maxDays}`)
  for (const bad of [-1, policy.maxDays + 1, '7']) await assert.rejects(() => model.setSettledRetentionDays(bad), rangePattern)
  assert.equal(sent.length, 0)
  const ackWith = (cmd, days, threads) => {
    state.revision++
    state.settledRetentionDays = days
    if (threads) state.threads = threads
    model.receive({ requestId: cmd.requestId, ok: true, state: structuredClone(state) })
  }

  // Save with snapshot refresh removes expired settled threads and updates top-level settledRetentionDays.
  const saving = model.setSettledRetentionDays(7)
  const command = take(sent, 'setSettledRetentionDays')
  assert.deepEqual(command, { type: 'setSettledRetentionDays', days: 7, requestId: 'page-2' })
  assert.equal(typeof command.days, 'number')
  ackWith(command, 7, [thread('a')])
  assert.equal(await saving, 7)
  assert.equal(model.view().state.settledRetentionDays, 7)
  assert.deepEqual(model.view().state.threads.map(item => item.id), ['a'])

  // If backend responds ok without state, workspace triggers a snapshot refresh.
  const fallback = model.setSettledRetentionDays(policy.disabledValue)
  const disableCmd = take(sent, 'setSettledRetentionDays')
  assert.deepEqual(disableCmd, { type: 'setSettledRetentionDays', days: policy.disabledValue, requestId: 'page-3' })
  model.receive({ requestId: disableCmd.requestId, ok: true })
  assert.equal(await fallback, policy.disabledValue)
  ackWith(take(sent, 'snapshot'), policy.disabledValue)
  assert.equal(model.view().state.settledRetentionDays, policy.disabledValue)

  // Backend error propagates without mutating snapshot.
  const failing = model.setSettledRetentionDays(14)
  model.receive({ requestId: sent.shift().requestId, ok: false, error: '写入设置失败' })
  await assert.rejects(() => failing, /写入设置失败/)
  assert.equal(model.view().state.settledRetentionDays, policy.disabledValue)

  // action() compatibility validates days and sends identical payload.
  model.action('setSettledRetentionDays', policy.maxDays + 1)
  assert.equal(sent.length, 0)
  model.action('setSettledRetentionDays', 90)
  const actionCmd = take(sent, 'setSettledRetentionDays')
  assert.deepEqual(actionCmd, { type: 'setSettledRetentionDays', days: 90, requestId: 'page-6' })
  ackWith(actionCmd, 90)
  assert.equal(model.view().state.settledRetentionDays, 90)

  // Disconnect settles pending save with failure instead of hanging.
  const pendingSave = model.setSettledRetentionDays(15)
  sent.shift()
  model.receive({ type: 'disconnected' })
  await assert.rejects(() => pendingSave, /保存收尾会话清理设置失败/)
  await assert.rejects(() => model.setSettledRetentionDays(15), /重新连接工作台/)
})

test('收尾会话清理设置面板支持校验、风险提示、保存刷新、失败重试、防覆盖与中英文切换', async t => {
  t.after(() => syncLocale({ resolvedLocale: 'zh-CN' }))
  const policy = DESKTOP.work.settledRetention
  function fakeNode(id = '') {
    const attrs = new Map()
    const node = new EventTarget()
    Object.assign(node, {
      id,
      hidden: false,
      disabled: false,
      value: '',
      textContent: '',
      className: '',
      focused: false,
      focus() { this.focused = true },
      setAttribute(name, value) { attrs.set(name, String(value)) },
      getAttribute(name) { return attrs.get(name) ?? null },
      removeAttribute(name) { attrs.delete(name) },
    })
    return node
  }
  const ids = [
    'settledRetentionHeading', 'settledRetentionLabel', 'settledRetentionStatus', 'settledRetentionHelp',
    'settledRetentionDays', 'settledRetentionUnit', 'saveSettledRetention', 'settledRetentionWarning',
    'settledRetentionFeedback',
  ]
  const nodes = Object.fromEntries(ids.map(id => [id, fakeNode(id)]))
  const group = fakeNode('settledRetentionGroup')
  group.querySelector = selector => nodes[selector.replace(/^#/, '')] ?? null

  const calls = []
  let resolver = null
  const workspace = {
    setSettledRetentionDays(days) {
      calls.push(days)
      return new Promise((resolve, reject) => { resolver = { resolve, reject } })
    },
  }

  const control = mountSettledRetentionSettings(group, workspace, policy)
  t.after(() => control.dispose())
  const typeDays = value => {
    nodes.settledRetentionDays.value = value
    nodes.settledRetentionDays.dispatchEvent(new Event('input'))
  }
  const flush = async () => { await Promise.resolve(); await Promise.resolve() }

  // Default from policy when snapshot omits settledRetentionDays; label and risk notice match requirements.
  control.sync({ ready: true, busy: false, state: { supportsSettlement: true } })
  assert.equal(group.hidden, false)
  assert.equal(nodes.settledRetentionLabel.textContent, '保留天数')
  assert.equal(nodes.settledRetentionDays.getAttribute('aria-label'), '保留天数')
  assert.equal(nodes.settledRetentionDays.value, String(policy.defaultDays))
  assert.equal(nodes.saveSettledRetention.disabled, true)
  assert.match(nodes.settledRetentionStatus.textContent, new RegExp(String(policy.defaultDays)))
  assert.match(nodes.settledRetentionHelp.textContent, new RegExp(`${policy.disabledValue}.*${policy.minDays}–${policy.maxDays}.*${policy.defaultDays}`))
  assert.match(nodes.settledRetentionWarning.textContent, /默认开启，开启或缩短保留天数后，已有且到期的收尾会话也会被永久删除/)
  assert.match(nodes.settledRetentionWarning.textContent, /保留项目文件及 Git 工作树/)

  // Invalid inputs fail validation client-side without calling workspace.
  for (const [bad, pattern] of [
    ['', /请输入保留天数/], ['3.5', /有效整数/], ['-2', /有效整数/],
    [String(policy.maxDays + 1), new RegExp(`${policy.minDays} 至 ${policy.maxDays}`)],
  ]) {
    typeDays(bad)
    assert.equal(nodes.saveSettledRetention.disabled, false)
    nodes.saveSettledRetention.dispatchEvent(new Event('click'))
    assert.equal(calls.length, 0)
    assert.equal(nodes.settledRetentionDays.getAttribute('aria-invalid'), 'true')
    assert.equal(nodes.settledRetentionFeedback.hidden, false)
    assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'alert')
    assert.match(nodes.settledRetentionFeedback.textContent, pattern)
  }

  // Valid input clears validation error, submits via Enter, disables controls while saving, then refreshes on resolve.
  typeDays('7')
  assert.equal(nodes.settledRetentionFeedback.hidden, true)
  assert.equal(nodes.settledRetentionDays.getAttribute('aria-invalid'), null)
  const enter = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing: false })
  nodes.settledRetentionDays.dispatchEvent(enter)
  assert.equal(enter.defaultPrevented, true)
  assert.deepEqual(calls, [7])
  assert.equal(nodes.settledRetentionDays.disabled, true)
  assert.equal(nodes.saveSettledRetention.disabled, true)
  assert.match(nodes.saveSettledRetention.textContent, /保存中/)
  resolver.resolve(7)
  await flush()
  assert.equal(nodes.settledRetentionDays.disabled, false)
  assert.equal(nodes.settledRetentionDays.value, '7')
  assert.equal(nodes.saveSettledRetention.disabled, true)
  assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'status')
  assert.match(nodes.settledRetentionFeedback.textContent, /7 天/)

  // Failed save keeps user draft, displays backend error, and allows immediate retry.
  typeDays(String(policy.disabledValue))
  // Background snapshot push must not overwrite user's unsaved draft.
  control.sync({ ready: true, busy: false, state: { supportsSettlement: true, settledRetentionDays: 7 } })
  assert.equal(nodes.settledRetentionDays.value, String(policy.disabledValue))
  nodes.saveSettledRetention.dispatchEvent(new Event('click'))
  assert.deepEqual(calls, [7, policy.disabledValue])
  resolver.reject(new Error('磁盘只读，保存失败'))
  await flush()
  assert.equal(nodes.settledRetentionDays.value, String(policy.disabledValue))
  assert.equal(nodes.settledRetentionDays.getAttribute('aria-invalid'), null)
  assert.equal(nodes.saveSettledRetention.disabled, false)
  assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'alert')
  assert.equal(nodes.settledRetentionFeedback.textContent, '磁盘只读，保存失败')

  // Retry succeeds and reflects disabled state (0).
  nodes.saveSettledRetention.dispatchEvent(new Event('click'))
  assert.deepEqual(calls, [7, policy.disabledValue, policy.disabledValue])
  resolver.resolve(policy.disabledValue)
  await flush()
  assert.equal(nodes.settledRetentionStatus.textContent, '已关闭')
  assert.match(nodes.settledRetentionFeedback.textContent, /已关闭/)

  // Locale change refreshes copy including label, risk notice and status.
  syncLocale({ resolvedLocale: 'en' })
  assert.equal(nodes.settledRetentionHeading.textContent, 'Archived Session Cleanup')
  assert.equal(nodes.settledRetentionLabel.textContent, 'Retention days')
  assert.match(nodes.settledRetentionWarning.textContent, /Enabled by default.*already-expired archived sessions/)
  assert.match(nodes.settledRetentionWarning.textContent, /Project files and Git worktrees are preserved/)
  assert.equal(nodes.settledRetentionStatus.textContent, 'Disabled')

  // Unsaved draft resets when settings dialog closes; supportsSettlement=false hides group.
  typeDays('15')
  control.reset()
  assert.equal(nodes.settledRetentionDays.value, String(policy.disabledValue))
  assert.equal(nodes.settledRetentionFeedback.hidden, true)
  control.sync({ ready: true, busy: false, state: { supportsSettlement: false, settledRetentionDays: policy.disabledValue } })
  assert.equal(group.hidden, true)
})

const fishItem = (id, zone, topic, extra) => ({ id, zone, projectId: 'p1', project: 'ChonkyFish', topic, ...extra })

test('记忆归属算法支持通用、多工作主题、未归属旧记录、去重计数、边界及异常值隔离', () => {
  for (const [input, expected] of [
    [null, { scope: 'unassigned', topics: [], invalid: false }],
    [{}, { scope: 'unassigned', topics: [], invalid: false }],
    [{ workTopics: null }, { scope: 'unassigned', topics: [], invalid: false }],
    [{ workTopics: [] }, { scope: 'general', topics: [], invalid: false }],
    [{ workTopics: ['记忆系统'] }, { scope: 'topics', topics: ['记忆系统'], invalid: false }],
    [{ workTopics: [' 记忆系统 ', '记忆系统', '智能体编排'] }, { scope: 'topics', topics: ['记忆系统', '智能体编排'], invalid: false }],
    // Non-array or blank/corrupt entries must fall back to unassigned, never masquerade as general.
    ...['记忆系统', {}, 42, true, ['', '   '], [null, undefined, 123]].map(workTopics => [
      { workTopics }, { scope: 'unassigned', topics: [], invalid: true },
    ]),
    [{ workTopics: [null, 42, '', '记忆系统', '  ', '智能体编排'] }, { scope: 'topics', topics: ['记忆系统', '智能体编排'], invalid: true }],
  ]) assert.deepEqual(workTopicInfoOf(input), expected)

  // Prefixed topic keys avoid collisions with reserved scopes.
  for (const [input, expected] of [['general', 'topic:general'], [' 记忆系统 ', 'topic:记忆系统'], ['   ', 'all']]) {
    assert.equal(workTopicFilterValue(input), expected)
  }
  for (const [input, expected] of [
    ['general', 'general'], ['unassigned', 'unassigned'], ['topic:general', 'topic:general'],
    ['topic: 记忆系统 ', 'topic:记忆系统'], ['topic:', 'all'], ['unknown', 'all'], [null, 'all'],
  ]) assert.equal(normalizeWorkTopicFilter(input), expected)

  const items = [
    fishItem('g1', 'preferences', '先复述对齐需求', { body: '先复述再动手', workTopics: [], evidence: [{ quote: '每次先复述', role: 'user' }] }),
    fishItem('m1', 'preferences', '全局记忆开关策略', { body: '统一跟随全局设置', workTopics: ['记忆系统'] }),
    fishItem('m2', 'pitfalls', '记忆保存错误提示', { mistake: '吞掉错误', fix: '提示重试', workTopics: ['记忆系统', '记忆系统'] }),
    fishItem('a1', 'workflows', '智能体分工与角色头像', { steps: ['按角色分配头像'], workTopics: ['智能体编排'] }),
    fishItem('ma1', 'preferences', '跨模块协作约定', { body: '编排读取记忆前先检查开关', workTopics: ['记忆系统', '智能体编排'], evidence: [{ quote: '保持职责正交', role: 'user' }] }),
    fishItem('legacy-pref', 'preferences', '旧常驻偏好', { body: '没有 workTopics 字段' }),
    fishItem('ep1', undefined, '历史事件', { threadId: 't1', thread: '调试会话', body: '旧事件可无归属', sourceRole: 'user' }),
  ]
  const options = {
    locale: 'zh-CN',
    scopeTerms: { general: ['通用'], residentUnassigned: ['待整理', '未归属', '旧记录'], episodeUnassigned: ['未归属'] },
  }

  // Multi-topic entry counts once in unique totals and once under each topic.
  const all = memoryView(items, { zone: 'all', workTopic: 'all' }, 0, 20, options)
  assert.equal(all.total, 7)
  assert.deepEqual(all.zones, { all: 7, preferences: 4, pitfalls: 1, workflows: 1, episodes: 1 })
  assert.equal(all.workTopics.all, 7)
  assert.equal(all.workTopics.general, 1)
  assert.equal(all.workTopics.scoped, 4)
  assert.equal(all.workTopics.unassigned, 2)
  assert.equal(all.workTopics.general + all.workTopics.scoped + all.workTopics.unassigned, all.workTopics.all)
  assert.deepEqual([...all.workTopics.topics.entries()], [['记忆系统', 3], ['智能体编排', 2]])
  // Existing topic title and zone stay intact.
  assert.equal(all.rows[0].item.topic, '先复述对齐需求')
  assert.equal(all.rows[4].zone, 'preferences')
  assert.deepEqual(all.rows[4].workTopic.topics, ['记忆系统', '智能体编排'])

  // Filtering by either work topic includes the multi-topic entry without duplicating rows or totals.
  const memTopic = memoryView(items, { workTopic: 'topic:记忆系统' }, 0, 2, options)
  assert.equal(memTopic.total, 3)
  assert.equal(memTopic.pages, 2)
  assert.deepEqual(memTopic.zones, { all: 3, preferences: 2, pitfalls: 1, workflows: 0, episodes: 0 })
  assert.deepEqual(memTopic.rows.map(r => [r.item.id, r.number]), [['m1', 2], ['m2', 3]])
  const memPage2 = memoryView(items, { workTopic: 'topic:记忆系统' }, 1, 2, options)
  assert.deepEqual(memPage2.rows.map(r => [r.item.id, r.number]), [['ma1', 5]])
  assert.equal(memPage2.rows[0].item.evidence[0].quote, '保持职责正交')
  assert.deepEqual(memoryView(items, { workTopic: 'topic:智能体编排' }, 0, 10, options).rows.map(r => r.item.id), ['a1', 'ma1'])

  // General preferences can be viewed independently; facet counts stay consistent.
  const generalPref = memoryView(items, { zone: 'preferences', workTopic: 'general' }, 0, 10, options)
  assert.deepEqual(generalPref.rows.map(r => [r.item.id, r.number]), [['g1', 1]])
  assert.deepEqual(generalPref.zones, { all: 1, preferences: 1, pitfalls: 0, workflows: 0, episodes: 0 })
  assert.equal(generalPref.workTopics.all, 4)
  assert.equal(generalPref.workTopics.general, 1)
  assert.equal(generalPref.workTopics.scoped, 2)
  assert.equal(generalPref.workTopics.unassigned, 1)
  assert.deepEqual([...generalPref.workTopics.topics.entries()], [['记忆系统', 2], ['智能体编排', 1]])

  // Unassigned filter locates both legacy resident and episode entries.
  assert.deepEqual(memoryView(items, { workTopic: 'unassigned' }, 0, 10, options).rows.map(r => [r.item.id, r.number]), [['legacy-pref', 6], ['ep1', 7]])

  // Search matches work topics and localized scope terms without corrupting reference lookup.
  for (const [query, expected] of [
    ['记忆系统', ['m1', 'm2', 'ma1']], ['记忆系统 智能体编排', ['ma1']], ['通用', ['g1']],
    ['待整理', ['legacy-pref']], ['未归属', ['legacy-pref', 'ep1']], ['#5', ['ma1']],
  ]) assert.deepEqual(memoryView(items, { query }, 0, 10, options).rows.map(r => r.item.id), expected)
  assert.equal(memoryView(items, { workTopic: 'general', query: '#5' }, 0, 10, options).total, 0)

  // Reserved / prototype topic names do not collide with scopes or Object.prototype.
  const special = [
    { id: 's-real-general', zone: 'preferences', topic: '通用偏好', workTopics: [] },
    { id: 's-topic-general', zone: 'preferences', topic: '同名主题', workTopics: ['general'] },
    { id: 's-topic-all', zone: 'preferences', topic: 'all 主题', workTopics: ['all'] },
    { id: 's-topic-proto', zone: 'preferences', topic: '原型主题', workTopics: ['__proto__', 'constructor', 'toString'] },
  ]
  const specialAll = memoryView(special, {}, 0, 10, { scopeTerms: 'invalid' })
  assert.equal(specialAll.workTopics.all, 4)
  assert.equal(specialAll.workTopics.general, 1)
  assert.equal(specialAll.workTopics.scoped, 3)
  assert.equal(specialAll.workTopics.topics.get('general'), 1)
  assert.equal(specialAll.workTopics.topics.get('__proto__'), 1)
  assert.deepEqual(memoryView(special, { workTopic: 'general' }).rows.map(r => r.item.id), ['s-real-general'])
  assert.deepEqual(memoryView(special, { workTopic: 'topic:general' }).rows.map(r => r.item.id), ['s-topic-general'])

  // Quick topic bar caps visible topics, retains active overflow or missing topic without skewing hiddenTopicCount.
  const many = Array.from({ length: 8 }, (_, idx) => ({
    id: `t-${idx}`, zone: 'preferences', topic: `条目 ${idx}`, workTopics: [`主题-${idx}`],
  }))
  many.push({ id: 't-extra', zone: 'preferences', topic: '补充', workTopics: ['主题-0'] })
  const capped = memoryView(many, { workTopic: 'all' }, 0, 20, { quickTopicLimit: 6, locale: 'zh-CN' })
  assert.equal(capped.workTopics.quickTopics.length, 6)
  assert.equal(capped.workTopics.quickTopics[0][0], '主题-0')
  assert.equal(capped.workTopics.hiddenTopicCount, 2)

  const activeOverflow = memoryView(many, { workTopic: 'topic:主题-7' }, 0, 20, { quickTopicLimit: 6, locale: 'zh-CN' })
  assert.equal(activeOverflow.workTopics.quickTopics.length, 7)
  assert.deepEqual(activeOverflow.workTopics.quickTopics.at(-1), ['主题-7', 1])
  assert.equal(activeOverflow.workTopics.hiddenTopicCount, 1)
  assert.equal(activeOverflow.workTopics.activeMissingTopic, null)

  const activeMissing = memoryView(many, { zone: 'episodes', workTopic: 'topic:主题-7' }, 0, 20, { quickTopicLimit: 6 })
  assert.equal(activeMissing.workTopics.activeMissingTopic, '主题-7')
  assert.deepEqual(activeMissing.workTopics.quickTopics, [['主题-7', 0]])
  assert.equal(activeMissing.workTopics.hiddenTopicCount, 0)

  const zeroCap = memoryView(many, { workTopic: 'all' }, 0, 20, { quickTopicLimit: 0 })
  assert.equal(zeroCap.workTopics.quickTopics.length, 0)
  assert.equal(zeroCap.workTopics.hiddenTopicCount, 8)
})

test('记忆列表组件渲染通用、多工作主题、未归属旧记录、转义防护、溢出下拉与中英文切换', t => {
  t.after(() => syncLocale({ resolvedLocale: 'zh-CN' }))
  const { MemoryList, MemoryRecords, syncLocale: syncBundleLocale } = loadMemoryRecords(2, true)
  const items = [
    fishItem('g1', 'preferences', '先复述对齐需求', { body: '通用协作规则', workTopics: [], evidence: [{ quote: '先复述再执行', role: 'user' }] }),
    fishItem('m1', 'preferences', '跨模块约定', { body: '共享状态约束', workTopics: ['记忆系统', '智能体编排'] }),
    fishItem('m2', 'pitfalls', '记忆保存错误提示', { mistake: '未提示错误', fix: '展示重试提示', workTopics: ['记忆系统', '<b>注入</b>'] }),
    fishItem('legacy', 'workflows', '旧发布流程', { steps: ['先跑测试'] }),
    fishItem('ep1', undefined, '历史事件', { threadId: 't1', thread: '调试会话', body: '事件正文', sourceRole: 'user' }),
    ...['C', 'D', 'E', 'F', 'G'].map((ch, i) => fishItem(`x${i + 1}`, 'preferences', `主题${'三四五六七'[i]}`, { workTopics: [`主题${ch}`] })),
  ]
  const render = initialFilters => renderToStaticMarkup(React.createElement(MemoryRecords, { items, initialFilters }))

  // Loading state on initial mount.
  assert.match(renderToStaticMarkup(React.createElement(MemoryList, { workspace: {}, back() {} })), /正在读取记忆…/)

  // Default page shows unique total (10), capped quick strip (6 topics + 2 more), full dropdown optgroup, pagination.
  const fullHtml = render()
  for (const pattern of [
    /aria-label="记忆归属"/, /data-work-scope="all"[^>]*><span>全部归属<\/span><b>10<\/b>/,
    /data-work-scope="general"[^>]*><span>通用<\/span><b>1<\/b>/, /data-work-scope="unassigned"[^>]*><span>未归属<\/span><b>2<\/b>/,
    /另有 2 个主题/, /<optgroup label="工作主题">/, /value="topic:主题g"/, /<strong>先复述对齐需求<\/strong>/,
    /data-work-scope="general"[^>]*>通用<\/button>/, /data-work-scope="topic"[^>]*>记忆系统<\/button>/,
    /data-work-scope="topic"[^>]*>智能体编排<\/button>/, /先复述再执行/, /1 \/ 5/,
  ]) assert.match(fullHtml, pattern)

  // Escaping and legacy resident vs episode badges.
  const pitfallHtml = render({ zone: 'pitfalls' })
  assert.match(pitfallHtml, /&lt;b&gt;注入&lt;\/b&gt;/)
  assert.doesNotMatch(pitfallHtml, /<b>注入<\/b>/)

  const unassignedHtml = render({ workTopic: 'unassigned' })
  for (const pattern of [/待整理/, /待整理（旧记录）/, /未归属/, /共 2 条/]) assert.match(unassignedHtml, pattern)

  // General preferences view & invalid filter fallback.
  const generalPrefHtml = render({ zone: 'preferences', workTopic: 'general' })
  assert.match(generalPrefHtml, /<strong>先复述对齐需求<\/strong>/)
  assert.doesNotMatch(generalPrefHtml, /<strong>跨模块约定<\/strong>/)
  assert.match(generalPrefHtml, /共 1 条/)
  assert.match(render({ workTopic: 'bogus-scope' }), /共 10 条/)

  // Empty match state offers clear filters.
  const emptyMatchHtml = render({ zone: 'episodes', workTopic: 'general' })
  assert.match(emptyMatchHtml, /没有符合条件的记忆/)
  assert.match(emptyMatchHtml, /清除筛选/)

  // English locale updates scope labels and overflow text.
  syncBundleLocale({ resolvedLocale: 'en' })
  const enHtml = render()
  for (const pattern of [
    /aria-label="Memory scope"/, /<span>All scopes<\/span><b>10<\/b>/, /<span>General<\/span><b>1<\/b>/,
    /Unassigned \/ Legacy/, /2 more topics/, /<dt>Scope<\/dt><dd>General<\/dd>/,
  ]) assert.match(enHtml, pattern)
})

test('工作主题按 NFKC、trim、toLowerCase 与服务统一身份，保留可读显示名并避免同条目/跨条目重复分组', t => {
  t.after(() => syncLocale({ resolvedLocale: 'zh-CN' }))
  // Single entry deduplicates case/fullwidth/whitespace variants and preserves readable casing.
  assert.equal(workTopicKey(' ｍａｃＯＳ '), 'macos')
  assert.deepEqual(workTopicInfoOf({ workTopics: ['macOS', 'MacOS', ' ｍａｃＯＳ '] }), {
    scope: 'topics', topics: ['macOS'], invalid: false,
  })
  assert.deepEqual(workTopicInfoOf({ workTopics: ['ｍａｃＯＳ', 'MacOS'] }), {
    scope: 'topics', topics: ['macOS'], invalid: false,
  })
  assert.equal(workTopicFilterValue('MacOS'), 'topic:macos')
  assert.equal(workTopicFilterValue('ｍａｃＯＳ'), 'topic:macos')
  assert.equal(normalizeWorkTopicFilter('topic:MacOS'), 'topic:macos')
  assert.equal(normalizeWorkTopicFilter('topic: ｍａｃＯＳ '), 'topic:macos')

  // Cross-entry grouping merges macOS / MacOS / ｍａｃＯＳ into one canonical group.
  const variants = [
    { id: 'v1', zone: 'preferences', projectId: 'p1', project: 'Fish', topic: '签名规范', workTopics: ['macOS'] },
    { id: 'v2', zone: 'pitfalls', projectId: 'p1', project: 'Fish', topic: '权限弹窗', workTopics: ['MacOS'] },
    { id: 'v3', zone: 'workflows', projectId: 'p1', project: 'Fish', topic: '打包步骤', workTopics: ['ｍａｃＯＳ'] },
    { id: 'v4', zone: 'preferences', projectId: 'p1', project: 'Fish', topic: '重复写法', workTopics: ['MacOS', 'ｍａｃＯＳ'] },
  ]
  const all = memoryView(variants, { zone: 'all', workTopic: 'all' }, 0, 20)
  assert.equal(all.workTopics.all, 4)
  assert.equal(all.workTopics.scoped, 4)
  assert.deepEqual([...all.workTopics.topics.entries()], [['macOS', 4]])
  assert.deepEqual(all.workTopics.quickTopics, [['macOS', 4]])
  assert.deepEqual(all.rows.map(r => r.workTopic.topics), [['macOS'], ['macOS'], ['macOS'], ['macOS']])

  // Selection, counts, and search match identically across macOS / MacOS / macos / ｍａｃＯＳ.
  for (const selected of ['topic:macos', 'topic:macOS', 'topic:MacOS', 'topic:ｍａｃＯＳ']) {
    const filtered = memoryView(variants, { workTopic: selected }, 0, 20)
    assert.equal(filtered.total, 4, selected)
    assert.deepEqual([...filtered.workTopics.topics.entries()], [['macOS', 4]], selected)
    assert.deepEqual(filtered.workTopics.quickTopics, [['macOS', 4]], selected)
    assert.equal(filtered.workTopics.activeMissingTopic, null, selected)
  }
  for (const query of ['macOS', 'MacOS', 'macos', 'ｍａｃＯＳ']) {
    assert.deepEqual(memoryView(variants, { query }, 0, 20).rows.map(r => r.item.id), ['v1', 'v2', 'v3', 'v4'], query)
  }
  // Missing in active zone retains readable display label from dataset (not lowercased key).
  const missingInEpisodes = memoryView(variants, { zone: 'episodes', workTopic: 'topic:ｍａｃＯＳ' }, 0, 20)
  assert.equal(missingInEpisodes.total, 0)
  assert.equal(missingInEpisodes.workTopics.activeMissingTopic, 'macOS')
  assert.deepEqual(missingInEpisodes.workTopics.quickTopics, [['macOS', 0]])

  // UI renders one chip group, one dropdown option, consistent labels and pressed state for any variant filter.
  const { MemoryRecords } = loadMemoryRecords(20)
  const html = renderToStaticMarkup(React.createElement(MemoryRecords, {
    items: variants,
    initialFilters: { workTopic: 'topic:ｍａｃＯＳ' },
  }))
  assert.equal((html.match(/data-work-scope="topic" data-topic=/g) || []).length, 1)
  assert.match(html, /data-work-scope="topic" data-topic="macOS" aria-pressed="true"[^>]*><span>macOS<\/span><b>4<\/b>/)
  assert.equal((html.match(/<option value="topic:macos"[^>]*>/g) || []).length, 1)
  assert.match(html, /<option value="topic:macos" selected="">macOS（4）<\/option>/)
  assert.equal((html.match(/class="memory-topic-chip" data-work-scope="topic" aria-pressed="true"[^>]*>macOS<\/button>/g) || []).length, 4)
  assert.doesNotMatch(html, /ｍａｃＯＳ/)
})

test('子智能体形象算法优先按真实角色选独立形象，无已知角色按模型/提供方回落，不猜任务文案且兼容历史多子项', () => {
  // 截图主场景：agy 无角色运行任务稳定映射紫发海星，不凭任务文案猜角色徽标。
  const hero = resolveAgentPersona({
    id: 'a-hero', role: 'agent', provider: 'agy', status: 'running',
    title: '移除会话级记忆读写开关，所有会话跟随全局设置',
  })
  assert.equal(hero.character, 'starfish')
  assert.equal(hero.source, 'provider')
  assert.equal(hero.role, null)

  // 同提供方、同模型下不同真实 agentRole 优先映射各自独立形象，同时保留提供方和模型信息。
  const roleCases = [
    ['ui', 'starfish', 'ui'],
    ['coding', 'headphones', 'coding'],
    ['review', 'shark', 'review'],
    ['research', 'whale', 'research'],
    ['fast', 'whale', 'research'],
    ['test', 'puffer', 'test'],
    ['ops', 'shell', 'ops'],
  ]
  for (const [agentRole, expectedChar, expectedRole] of roleCases) {
    const persona = resolveAgentPersona({
      id: 'role-' + agentRole,
      provider: 'agy',
      agentInstanceId: 'agy',
      agentModel: 'gemini-2.5-pro',
      agentRole,
      title: '普通任务描述',
      status: 'running',
    })
    assert.equal(persona.character, expectedChar, agentRole)
    assert.equal(persona.source, 'role', agentRole)
    assert.equal(persona.role, expectedRole, agentRole)
    assert.equal(persona.provider, 'agy', agentRole)
    assert.equal(persona.model, 'gemini-2.5-pro', agentRole)
  }

  // 无已知角色时按模型/提供方识别，agentInstanceId 未识别时回落到 provider 与 fallbackProvider，
  // item.name 直接生效且兼顾历史明确 /root/<角色名>，非已知角色 /root/helper 不误判。
  for (const [input, opts, expected] of [
    [{ provider: 'dsh', title: '梳理历史记忆索引与检索性能报告' }, undefined, { character: 'whale', role: null }],
    [{ provider: 'agy', agentInstanceId: 'agy', agentModel: 'claude-sonnet-4-5', title: 'UI 与前端重构' }, undefined, { character: 'shell', source: 'model', role: null }],
    [{ provider: 'grok', title: '独立审查 · 核对并发边界回归' }, undefined, { character: 'shark', role: null }],
    [{ provider: 'codex.lab', agentModel: 'gpt-5.4' }, undefined, { character: 'headphones' }],
    [{ provider: 'cursor', title: '微调' }, undefined, { character: 'puffer' }],
    [{ provider: 'unknown-local', title: '实验任务' }, undefined, { character: 'puffer', source: 'fallback' }],
    [{ provider: 'agy', agentInstanceId: 'custom-proxy', title: '常规任务' }, undefined, { character: 'starfish', source: 'provider' }],
    [{ agentInstanceId: 'custom-proxy', name: '子任务' }, { fallbackProvider: 'dsh' }, { character: 'whale', source: 'provider' }],
    [{ name: '/root/review' }, { fallbackProvider: 'agy' }, { character: 'shark', role: 'review' }],
    [{ name: '/root/coding' }, { fallbackProvider: 'agy' }, { character: 'headphones' }],
    [{ name: '/root/helper' }, { fallbackProvider: 'codex' }, { character: 'headphones', role: null }],
  ]) {
    const persona = resolveAgentPersona(input, opts)
    for (const [key, value] of Object.entries(expected)) assert.equal(persona[key], value)
  }

  // 历史多子项列表（known）与侧栏详情（resolved）解析完全一致，不泄漏父项 summary。
  const legacyParent = {
    id: 'child-0', role: 'agent', agentHistory: true, provider: 'codex', summary: '/root/review', status: 'completed',
  }
  const known = [
    { id: 'k1', name: '/root/ui', status: 'completed' },
    { id: 'k2', name: '旧任务二', status: 'completed' },
  ]
  const legacyRoster = resolveAgentGroupRoster(known, { fallbackProvider: 'codex' })
  assert.deepEqual(
    legacyRoster.members.map(m => [m.persona.character, m.persona.role, m.persona.variant]),
    known.map(child => {
      const panePersona = resolveAgentPersona(legacyParent, { fallbackProvider: 'codex', resolved: child })
      return [panePersona.character, panePersona.role, panePersona.variant]
    }),
  )
  assert.equal(legacyRoster.members[0].persona.character, 'starfish')
  assert.equal(legacyRoster.members[1].persona.character, 'headphones')
  assert.equal(legacyRoster.members[1].persona.role, null)

  // 同 agy 同模型多角色编排折叠头像展示各自不同形象，不出现重复海星脸。
  const sameProviderRoles = resolveAgentGroupRoster([
    { id: 'r1', provider: 'agy', agentInstanceId: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'ui', title: '调整卡片布局', status: 'running' },
    { id: 'r2', provider: 'agy', agentInstanceId: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'coding', title: '投影角色字段', status: 'running' },
    { id: 'r3', provider: 'agy', agentInstanceId: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'review', title: '核对边界回归', status: 'completed' },
    { id: 'r4', provider: 'agy', agentInstanceId: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'fast', title: '收集调用路径', status: 'completed' },
  ])
  assert.equal(sameProviderRoles.sameCharacter, false)
  assert.equal(sameProviderRoles.overflow, 1)
  assert.deepEqual(sameProviderRoles.stack.map(item => item.persona.character), ['starfish', 'headphones', 'shark'])

  // 共享头像池校验与快照优先级：合法 resolved.agentAvatar > item.agentAvatar > 旧规则回退。
  assert.deepEqual([...AGENT_AVATAR_IDS], ['starfish', 'headphones', 'whale', 'shell', 'shark', 'puffer'])
  for (const id of AGENT_AVATAR_IDS) {
    assert.equal(normalizeAgentAvatarId(id), id)
    assert.equal(normalizeAgentAvatarId(' ' + id.toUpperCase() + ' '), id)
  }
  for (const bad of ['', '   ', 'unknown', '__proto__', null, undefined, 42]) {
    assert.equal(normalizeAgentAvatarId(bad), '')
  }

  const snapItem = resolveAgentPersona({
    id: 'snap-1', provider: 'agy', agentInstanceId: 'agy', agentModel: 'gemini-2.5-pro',
    agentRole: 'coding', agentAvatar: 'whale', title: '编码任务', status: 'running',
  })
  assert.equal(snapItem.character, 'whale')
  assert.equal(snapItem.source, 'avatar')
  assert.equal(snapItem.role, 'coding')
  assert.equal(snapItem.provider, 'agy')
  assert.equal(snapItem.model, 'gemini-2.5-pro')

  const snapResolved = resolveAgentPersona(
    { id: 'snap-2', provider: 'agy', agentRole: 'coding', agentAvatar: 'whale', title: '编码任务' },
    { resolved: { id: 'snap-2', name: '/root/review', agentAvatar: 'puffer', status: 'completed' } },
  )
  assert.equal(snapResolved.character, 'puffer')
  assert.equal(snapResolved.source, 'avatar')
  assert.equal(snapResolved.role, 'coding')
  assert.equal(snapResolved.status, 'completed')

  const snapResolvedLegacyRole = resolveAgentPersona(
    { id: 'snap-2b', provider: 'codex', agentHistory: true, agentAvatar: 'whale' },
    { resolved: { id: 'snap-2b', name: '/root/review', agentAvatar: 'puffer', status: 'completed' } },
  )
  assert.equal(snapResolvedLegacyRole.character, 'puffer')
  assert.equal(snapResolvedLegacyRole.source, 'avatar')
  assert.equal(snapResolvedLegacyRole.role, 'review')

  const invalidResolvedFallsBackToItem = resolveAgentPersona(
    { id: 'snap-3', provider: 'agy', agentRole: 'coding', agentAvatar: 'shell' },
    { resolved: { agentAvatar: 'not-an-avatar' } },
  )
  assert.equal(invalidResolvedFallsBackToItem.character, 'shell')
  assert.equal(invalidResolvedFallsBackToItem.source, 'avatar')

  const invalidBothFallsBackLegacy = resolveAgentPersona(
    { id: 'snap-4', provider: 'codex', agentRole: 'review', agentAvatar: 'invalid' },
    { resolved: { agentAvatar: '' } },
  )
  assert.equal(invalidBothFallsBackLegacy.character, 'shark')
  assert.equal(invalidBothFallsBackLegacy.source, 'role')
  assert.equal(invalidBothFallsBackLegacy.role, 'review')

  const autoAssignedRoster = resolveAgentGroupRoster([
    { id: 'd1', provider: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'coding', agentAvatar: 'starfish', status: 'running' },
    { id: 'd2', provider: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'coding', agentAvatar: 'whale', status: 'running' },
    { id: 'd3', provider: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'coding', agentAvatar: 'shell', status: 'running' },
    { id: 'd4', provider: 'agy', agentModel: 'gemini-2.5-pro', agentRole: 'coding', agentAvatar: 'shark', status: 'completed' },
  ])
  assert.equal(autoAssignedRoster.sameCharacter, false)
  assert.deepEqual(autoAssignedRoster.stack.map(item => item.persona.character), ['starfish', 'whale', 'shell'])
  assert.equal(autoAssignedRoster.members[3].persona.character, 'shark')

  const agentsSource = readFileSync(new URL('../agents.ts', import.meta.url), 'utf8')
  assert.match(agentsSource, /item\.agentAvatar \|\| ''/)
  assert.match(agentsSource, /next\.agentAvatar !== active\.item\.agentAvatar/)
  assert.match(agentsSource, /view\.item\.agentAvatar !== item\.agentAvatar/)
  assert.doesNotMatch(agentsSource, /first\?\.agentAvatar/)
  const panelSource = readFileSync(new URL('../details/panel.tsx', import.meta.url), 'utf8')
  assert.match(panelSource, /m\.agentRole,m\.agentAvatar\]/)
})

test('对话消息头像按真实协议区分主人、会话绑定主智能体与子智能体，连续同发言人合并且复用既有角色解析', t => {
  globalThis.__THOUGHT_PREVIEW_CHARS__ = DESKTOP.work.thoughtPreviewSourceChars
  t.after(() => { delete globalThis.__THOUGHT_PREVIEW_CHARS__ })
  const speakersOf = (rows, context) => resolveMessageSpeakers(rows, context)

  // 会话 UUID 稳定映射到原有 6 款头像（不受头像池顺序变更或扩充影响），大小写归一且覆盖全部 6 款。
  const golden = [
    ['11111111-1111-4111-8111-111111111111', 'shark'],
    ['33333333-3333-4333-8333-333333333333', 'shell'],
    ['55555555-5555-4555-8555-555555555555', 'headphones'],
    ['7f3c8e2a-4b91-4d6f-a012-9c8b7a6d5e4f', 'starfish'],
    ['d92a4c10-8e33-4f19-b702-1a2b3c4d5e6f', 'puffer'],
  ]
  for (const [uuid, expected] of golden) {
    assert.equal(resolveThreadAvatar(uuid), expected)
    assert.equal(resolveThreadAvatar(uuid.toUpperCase()), expected)
  }
  const seen = new Set()
  for (let i = 0; i < 64; i++) seen.add(resolveThreadAvatar(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`))
  assert.deepEqual([...seen].sort(), [...AGENT_AVATAR_IDS].sort())
  assert.equal(resolveThreadAvatar(''), 'puffer')

  // 主时间线：主人与主智能体各自连续发言仅首条展示头像；主智能体使用所属会话绑定头像，不随消息/模型变动。
  const threadAvatar = resolveThreadAvatar('33333333-3333-4333-8333-333333333333')
  const shape = (list, withChar = true) => list.map(s => (
    s ? (withChar ? [s.kind, s.character, s.showAvatar, s.continued] : [s.kind, s.showAvatar, s.continued]) : null
  ))
  const u = (id, text, extra) => ({ id, role: 'user', text, ...extra })
  const a = (id, text, extra) => ({ id, role: 'assistant', provider: 'agy', text, ...extra })
  const act = (id, turnId) => ({ id, ...(turnId ? { turnId } : {}), role: 'activity', steps: [] })
  const fold = (id, text, extra) => ({ id, role: 'turn-fold', text, ...extra })
  const work = (id, text) => ({ id, role: 'working', text })
  const owner = (show = true) => ['owner', '', show, !show]
  const main = (show = true, ch = threadAvatar) => ['main', ch, show, !show]

  const mainRows = [
    u('u1', '第一条'), u('u2', '连续第二条'),
    a('a1', '主回复 1', { model: 'gemini-2.5-pro' }),
    a('a2', '主回复 2', { model: 'claude-sonnet-4-5' }),
    act('act1'), a('a3', '工具后回复'),
    { id: 'ag1', role: 'agents', agents: [] }, a('a4', '分派后回复'),
    a('a5', '切换执行器后回复', { provider: 'codex' }),
    fold('fold1', '工作了 2 秒'),
    a('a6', '折叠后回复', { provider: 'codex' }),
    { id: 'sys1', role: 'system', text: '提示' }, u('u3', '提示后追问'),
  ]
  const mainSpeakers = speakersOf(mainRows, { threadAvatar })
  assert.deepEqual(shape(mainSpeakers), [
    owner(), owner(false), main(), main(false), null, main(), null, main(), main(), main(), main(false), null, owner(),
  ])

  // turn-fold 收起/展开（前面有若干步骤或过程行）、继续工作、跨 user/turn-fold/轮次、流式切换与孤立行。
  const collapsedTurn = speakersOf([
    fold('turn-fold/t1', '工作了 28 秒', { expanded: false }),
    a('tf-r1', '最终回复', { turnId: 't1' }), a('tf-r2', '紧跟连续回复', { turnId: 't1' }),
  ], { threadAvatar })
  assert.deepEqual(shape(collapsedTurn), [main(), main(false), main(false)])
  const expandedActivityFirst = speakersOf([
    fold('turn-fold/t1', '工作了 28 秒', { expanded: true }),
    act('tf-act1', 't1'), { id: 'tf-diff', turnId: 't1', role: 'diff', text: '' },
    a('tf-r1', '最终回复', { turnId: 't1' }), a('tf-r2', '紧跟连续回复', { turnId: 't1' }),
  ], { threadAvatar })
  assert.deepEqual(shape(expandedActivityFirst), [main(), null, null, main(false), main(false)])
  assert.equal(messageSpeakerSignature(collapsedTurn[0]), messageSpeakerSignature(expandedActivityFirst[0]))
  assert.equal(messageSpeakerSignature(collapsedTurn[1]), messageSpeakerSignature(expandedActivityFirst[3]))

  const expandedReplyFirst = speakersOf([
    fold('turn-fold/t2/u2', '继续工作了 12 秒', { expanded: true }), act('tf-eact0', 't2'),
    a('tf-e1', '中间回复', { turnId: 't2' }), a('tf-e1b', '中间连续回复', { turnId: 't2' }),
    act('tf-eact', 't2'), a('tf-e2', '最终回复', { turnId: 't2' }),
  ], { threadAvatar })
  assert.deepEqual(shape(expandedReplyFirst), [main(), null, main(false), main(false), null, main()])

  // 跨 user、下一段 turn-fold、不同 turnId 均断开归属，孤立时长不显示头像。
  const crossBoundaries = speakersOf([
    fold('turn-fold/t1', '工作了 5 秒'), act('cb-act1', 't1'), u('cb-u', '下一问', { turnId: 't2' }),
    fold('turn-fold/t2', '工作了 6 秒'), act('cb-act2', 't2'),
    fold('turn-fold/t2/u2', '继续工作了 3 秒'), act('cb-act3', 't2'),
    a('cb-a3', '跨轮回复', { turnId: 't3' }), a('cb-a4', '不同轮次连续回复', { turnId: 't4' }),
  ], { threadAvatar })
  assert.deepEqual(shape(crossBoundaries, false), [
    null, null, ['owner', true, false], null, null, null, null, ['main', true, false], ['main', true, false],
  ])
  assert.deepEqual(speakersOf([fold('iso-1', '工作过程')], { threadAvatar }), [null])
  assert.deepEqual(speakersOf([fold('iso-2', '继续工作'), u('iso-u', '下一条')], { threadAvatar })
    .map(s => (s ? [s.kind, s.showAvatar] : null)), [null, ['owner', true]])

  // 运行中 working 计时行：立即携带主会话绑定头像，思考/分析/工具期间不消失不重复，同段流式与连续回复不重复。
  assert.deepEqual(shape(speakersOf([u('w-u', '帮我分析', { turnId: 'tw' }), work('working/tw', '正在准备工作树…')], { threadAvatar })),
    [owner(), main()])
  const runningTurn = (turnId, msgs) => activityRows(msgs, { turnId, status: 'running', startedAt: '2026-12-29T00:00:00Z' })
  const workThinkingRows = runningTurn('tw2', [
    u('wt-u', '检查问题', { turnId: 'tw2' }),
    { id: 'wt-r', turnId: 'tw2', role: 'step', kind: 'reasoning', status: 'running', text: '先看日志' },
    { id: 'wt-c', turnId: 'tw2', role: 'step', kind: 'command', status: 'running', summary: 'npm test', text: '' },
  ])
  assert.deepEqual(shape(speakersOf(workThinkingRows, { threadAvatar })), [owner(), main(), null])
  const workOnlyThinking = runningTurn('tw3', [u('wo-u', '思考一下', { turnId: 'tw3' })])
  assert.deepEqual(workOnlyThinking.map(r => r.role), ['user', 'working', 'thinking'])
  assert.deepEqual(shape(speakersOf(workOnlyThinking, { threadAvatar })), [owner(), main(), null])
  const workAgents = runningTurn('tw4', [
    u('wa-u', '并行排查', { turnId: 'tw4' }),
    { id: 'wa-a', turnId: 'tw4', role: 'agent', status: 'running', title: '子任务' },
  ])
  assert.deepEqual(workAgents.map(r => r.role), ['user', 'working', 'agents', 'thinking'])
  assert.deepEqual(shape(speakersOf(workAgents, { threadAvatar })), [owner(), main(), null, null])

  const liveStream = speakersOf([
    u('st-u', '提问', { turnId: 'ts' }), work('working/ts', '已工作 2 秒'), act('st-act', 'ts'),
    a('st-a1', '流式回复', { turnId: 'ts' }), a('st-a2', '连续回复', { turnId: 'ts' }),
  ], { threadAvatar })
  assert.deepEqual(shape(liveStream), [owner(), main(), null, main(false), main(false)])
  const liveDirect = speakersOf([
    u('sd-u', '提问', { turnId: 'td' }), work('working/td', '已工作 2 秒'), a('sd-a', '流式回复', { turnId: 'td' }),
  ], { threadAvatar })
  assert.deepEqual(shape(liveDirect), [owner(), main(), main(false)])

  // 运行中中间回复 -> 工具 -> 最终回复，与完成后 turn-fold 展开规则一致。
  const liveCommentaryThenFinal = speakersOf([
    work('working/tc', '已工作 8 秒'), act('tc-act1', 'tc'), a('tc-a1', '中间回复', { turnId: 'tc' }),
    act('tc-act2', 'tc'), a('tc-a2', '最终回复', { turnId: 'tc' }),
  ], { threadAvatar })
  assert.deepEqual(shape(liveCommentaryThenFinal, false), [
    ['main', true, false], null, ['main', false, true], null, ['main', true, false],
  ])

  // 插话（steer）与跨轮边界：working 仅吸附同轮同段首条回复，不吞下一轮回复。
  const steeredAndCross = speakersOf([
    u('sc-u1', '问题', { turnId: 't1' }), a('sc-a1', '先说一句', { turnId: 't1' }),
    u('sc-u2', '补充约束', { turnId: 't1', steeredAt: '2026-12-29T00:00:05Z' }),
    work('working/t1', '已工作 10 秒'), act('sc-act', 't1'), a('sc-a2', '插话后回复', { turnId: 't1' }),
    work('working/t2', '已工作 1 秒'), a('sc-a3', '跨轮回复', { turnId: 't3' }),
  ], { threadAvatar })
  assert.deepEqual(shape(steeredAndCross, false), [
    ['owner', true, false], ['main', true, false], ['owner', true, false],
    ['main', true, false], null, ['main', false, true], ['main', true, false], ['main', true, false],
  ])

  // 完成态切换：有折叠时回复签名保持 continued；无折叠普通回复时签名变为独立首条显示头像。
  const doneFolded = speakersOf([
    u('df-u', '提问', { turnId: 'ts' }), fold('turn-fold/ts', '工作了 2 秒', { expanded: false }), a('st-a1', '流式回复', { turnId: 'ts' }),
  ], { threadAvatar })
  assert.equal(messageSpeakerSignature(liveStream[3]), messageSpeakerSignature(doneFolded[2]))
  const donePlain = speakersOf([u('dp-u', '提问', { turnId: 'td' }), a('sd-a', '流式回复', { turnId: 'td' })], { threadAvatar })
  assert.deepEqual(shape(donePlain), [owner(), main()])
  assert.notEqual(messageSpeakerSignature(liveDirect[2]), messageSpeakerSignature(donePlain[1]))

  // 切换到另一会话时主智能体头像随会话 UUID 改变，切回原会话恢复同一款。
  const otherAvatar = resolveThreadAvatar('55555555-5555-4555-8555-555555555555')
  assert.notEqual(threadAvatar, otherAvatar)
  const otherMain = messageSpeaker(mainRows[2], null, { threadAvatar: otherAvatar })
  assert.equal(otherMain.character, otherAvatar)
  assert.notEqual(messageSpeakerSignature(mainSpeakers[2]), messageSpeakerSignature(otherMain))
  assert.equal(messageSpeaker(mainRows[2], null, { threadAvatar }).character, threadAvatar)

  // 当首条被折叠移除时，第二条签名会变化以便 reconcile 恢复其头像显示。
  const afterFold = speakersOf([mainRows[1], mainRows[3]], { threadAvatar })
  assert.equal(afterFold[0].showAvatar, true)
  assert.equal(afterFold[1].showAvatar, true)
  assert.notEqual(messageSpeakerSignature(mainSpeakers[1]), messageSpeakerSignature(afterFold[0]))
  assert.notEqual(messageSpeakerSignature(mainSpeakers[3]), messageSpeakerSignature(afterFold[1]))

  // 子智能体侧栏（单子对话协议）：委派任务使用所属主会话绑定头像，子回复沿用真实角色 persona。
  const subRows = [
    u('d1', '委派 1'), u('d2', '委派 2'),
    { id: 'r1', role: 'assistant', text: '回复 1' }, { id: 'r2', role: 'assistant', text: '回复 2' },
    act('s1'), { id: 'r3', role: 'assistant', text: '步骤后回复' },
  ]
  for (const [agentRole, expectedChar] of [
    ['ui', 'starfish'], ['coding', 'headphones'], ['review', 'shark'],
    ['research', 'whale'], ['test', 'puffer'], ['ops', 'shell'],
  ]) {
    const persona = resolveAgentPersona({
      id: 'parent-' + agentRole, role: 'agent', provider: 'agy',
      agentInstanceId: 'agy', agentModel: 'gemini-2.5-pro', agentRole, title: '任务',
    }, { fallbackProvider: 'agy' })
    const subSpeakers = speakersOf(subRows, { persona, threadAvatar })
    assert.deepEqual(subSpeakers.map(s => (s ? [s.kind, s.character, s.persona?.character ?? null, s.showAvatar, s.continued] : null)), [
      ['main', threadAvatar, null, true, false], ['main', threadAvatar, null, false, true],
      ['agent', expectedChar, expectedChar, true, false], ['agent', expectedChar, expectedChar, false, true],
      null, ['agent', expectedChar, expectedChar, true, false],
    ])
    assert.deepEqual(speakersOf([
      fold('sub-tf', '工作了 3 秒'), work('sub-w', '已工作 2 秒'), { id: 'sub-r', role: 'assistant', text: '回复' },
    ], { persona, threadAvatar }).map(s => (s ? [s.kind, s.showAvatar] : null)), [null, null, ['agent', true]])
  }

  // 历史子智能体通过既有 resolveAgentPersona 解析 /root/review，传入后与侧栏头部头像及签名更新保持一致。
  const initialPersona = resolveAgentPersona(
    { id: 'legacy-1', role: 'agent', provider: 'codex', agentHistory: true },
    { fallbackProvider: 'codex' },
  )
  const resolvedPersona = resolveAgentPersona(
    { id: 'legacy-1', role: 'agent', provider: 'codex', agentHistory: true },
    { fallbackProvider: 'codex', resolved: { name: '/root/review' } },
  )
  const beforeResolve = messageSpeaker({ id: 'lr1', role: 'assistant', text: '审查结论' }, null, { persona: initialPersona, threadAvatar })
  const afterResolve = messageSpeaker({ id: 'lr1', role: 'assistant', text: '审查结论' }, null, { persona: resolvedPersona, threadAvatar })
  assert.equal(initialPersona.character, 'headphones')
  assert.equal(afterResolve.character, 'shark')
  assert.equal(afterResolve.persona.role, 'review')
  assert.notEqual(messageSpeakerSignature(beforeResolve), messageSpeakerSignature(afterResolve))
})

test('插话仅回执变化也刷新跟进条，中英文均保留原文且不开放操作', t => {
  const node = () => ({ dataset: {}, setAttribute() {}, append(...children) { this.children = children } })
  const nodes = {
    send: { ...node(), querySelector: node }, draft: node(),
    followUps: { replaceChildren(row) { this.row = row } },
  }
  globalThis.window = new EventTarget()
  globalThis.document = Object.assign(new EventTarget(), { documentElement: {}, createElement: node, getElementById: id => nodes[id] })
  t.after(() => {
    delete globalThis.document
    delete globalThis.window
    syncLocale({ resolvedLocale: 'zh-CN' })
  })
  const item = { id: 's', text: '补充约束', state: 'steering' }
  const view = { thread: { followUps: [item] }, running: true, ready: true, draft: '', state: { followUpMode: 'steer' } }
  const controls = createFollowUpControls({}, () => false)
  for (const [locale, delayed, accepted] of [['zh-CN', '尚未确认接收', '已接收'], ['en', 'Not yet confirmed', 'Received']]) {
    syncLocale({ resolvedLocale: locale })
    for (const [receipt, label] of [['delayed', delayed], ['accepted', accepted]]) {
      item.receipt = receipt
      controls.render(view)
      assert.deepEqual(nodes.followUps.row.children.map(child => child.textContent), [label, item.text])
    }
  }
})

test('已有线程仅改正文时单请求直发 startTurn 与 followUp，不启动自动保存定时器', async () => {
  const events = []
  const current = { ...thread('a'), status: 'idle', draft: '' }
  const { model, sent, state, reply } = fixture(
    { projects: [project], threads: [current], providers, followUpMode: 'steer', revision: 1 },
    undefined,
    { prefix: 'fast', changed: kind => events.push(kind) },
  )
  const commit = (cmd, fields) => {
    Object.assign(current, fields)
    state.revision++
    reply(cmd)
  }

  events.length = 0
  model.editDraft('立即发送')
  assert.deepEqual(events, ['status'])
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(sent.length, 0)
  model.action('startTurn')
  model.action('startTurn')
  assert.equal(sent.length, 1)
  assert.deepEqual(events, ['status', undefined])
  const first = take(sent, 'startTurn', { draft: '立即发送', expectedDraft: '' })
  assert.match(first.inputId, /^[a-f0-9]{8}-[a-f0-9-]{27}$/)
  assert.equal(model.view().sending, true)
  assert.equal(model.save, undefined)
  assert.equal(model.flush, undefined)
  events.length = 0
  commit(first, { draft: '', status: 'running', turnId: 't-1' })
  assert.deepEqual(events, ['focus'])
  assert.equal(model.view().draft, '')

  model.editDraft('补充一条')
  model.action('followUp', 'steer')
  model.action('followUp', 'steer')
  assert.equal(sent.length, 1)
  const steer = take(sent, 'followUp', { turnId: 't-1', mode: 'steer', draft: '补充一条', expectedDraft: '' })
  commit(steer, { draft: '', followUps: [{ id: steer.inputId, text: steer.draft, state: 'steering' }] })
  assert.equal(model.view().draft, '')

  // 遗留旧草稿不回填，但直发携带原库 expectedDraft 一次性受理且不先保存新输入。
  updateState({ model, state }, () => { current.draft = '旧追问' })
  assert.equal(model.view().draft, '')
  model.editDraft('新追问')
  model.action('followUp', 'queue')
  assert.equal(sent.length, 1)
  const queued = take(sent, 'followUp', { mode: 'queue', draft: '新追问', expectedDraft: '旧追问' })
  commit(queued, { draft: '', followUps: [...current.followUps, { id: queued.inputId, text: queued.draft, state: 'queued' }] })
  assert.equal(model.view().draft, '')
})

test('未建档、改模型或权限、已有在途请求、超请求大小时均不把 Composer 新正文写入草稿', () => {
  // 1. 本地未落库会话 -> saveSessionDraft(draft: '') + startTurn(expectedDraft: '')
  {
    const ctx = fixture({ projects: [project], threads: [], providers })
    ctx.model.editDraft('首发')
    ctx.model.action('startTurn')
    expectSaveThen(ctx, { saveType: 'saveSessionDraft', save: { draft: '' }, apply: s => ctx.state.threads.push(savedDraft(s)), next: { draft: '首发', expectedDraft: '' } })
  }
  // 2. 已落库但仍为 isDraft 的会话 -> 启动不自动打开旧草稿；显式选中后输入空开、不写新正文
  {
    const draftRow = { ...thread('d'), isDraft: true, status: 'idle', draft: '旧' }
    const { model, sent } = fixture({ projects: [project], threads: [draftRow], providers })
    assert.notEqual(model.view().thread.id, 'd')
    assert.equal(model.view().draft, '')
    model.select('p', 'd')
    assert.equal(model.view().thread.id, 'd')
    assert.equal(model.view().draft, '')
    model.editDraft('改后首发')
    model.action('startTurn')
    take(sent, 'startTurn', { draft: '改后首发', expectedDraft: '旧' })
    assert.equal(sent.length, 0)
  }
  // 3. 同会话已有在途 renameThread -> 先发送空元数据 saveDraft，再 startTurn
  {
    const ctx = execution()
    ctx.model.action('renameThread', { threadId: 'a', title: '新标题' })
    const rename = ctx.sent.shift()
    ctx.model.editDraft('并行发送')
    ctx.model.action('startTurn')
    assert.equal(ctx.sent.length, 0)
    ctx.reply(rename)
    expectSaveThen(ctx, { save: { draft: '' }, next: { draft: '并行发送', expectedDraft: '' } })
  }
  // 5. 运行中变更模型 -> 仅保存模型元数据，不写正文
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', model: 'm1', draft: '' }
    const ctx = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    ctx.model.action('setModel', { provider: 'codex', model: 'm2' })
    ctx.model.editDraft('下轮用新模型')
    ctx.model.action('followUp', 'queue')
    expectSaveThen(ctx, {
      save: { draft: '', model: 'm2' },
      apply: () => { row.model = 'm2'; ctx.state.threads[0] = row },
      nextType: 'followUp',
      next: { draft: '下轮用新模型', expectedDraft: '' },
    })
  }
  // 6. 超请求大小风险（遗留草稿含大量控制字符）-> saveDraft 仅重置为空串，不写新正文
  {
    const hugeOld = '\x1e'.repeat(25000), hugeNew = '\x1e'.repeat(24000)
    const ctx = execution()
    ctx.push({ draft: hugeOld })
    ctx.model.editDraft(hugeNew)
    ctx.model.action('startTurn')
    expectSaveThen(ctx, {
      save: { draft: '' },
      apply: () => { ctx.state.threads[0].draft = ''; ctx.state.revision++ },
      next: { draft: hugeNew, expectedDraft: '' },
    })
  }
})

test('发送失败、取消、STALE_DRAFT 与外部更新不锁定输入框也不回填旧稿；排队编辑和取回编辑仍可用', async () => {
  // 1. STALE_DRAFT 和外部更新不锁死输入框，保留当前输入，更新快照后可直接重试。
  {
    const { model, current, sent, push, reply } = execution()
    model.editDraft('新正文')
    model.action('startTurn')
    const first = sent.shift()
    assert.equal(first.expectedDraft, '')
    reply(first, { ok: false, error: '草稿已变化，请核对后重新发送。', code: 'STALE_DRAFT' })
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.equal(sent.length, 0)
    expectView(model, { draft: '新正文', conflict: undefined, error: /草稿已变化/ })
    push({ draft: '远端旧稿' })
    assert.equal(model.view().draft, '新正文')
    model.action('startTurn')
    const second = sent.shift()
    assert.equal(second.type, 'startTurn')
    assert.notEqual(second.inputId, first.inputId)
    assert.equal(second.draft, '新正文')
    assert.equal(second.expectedDraft, '远端旧稿')
    reply(second, { ok: false, cancelled: true })
    expectView(model, { draft: '新正文', error: '' })
    assert.equal(current.draft, '远端旧稿')
  }
  // 2. 在途继续输入：第一条成功或失败都保留第二条，失败时在错误中附带第一条供恢复。
  {
    const { model, current, sent, reply, state } = execution()
    model.editDraft('第一条正文')
    model.action('startTurn')
    const first = sent.shift()
    model.editDraft('第二条正文')
    reply(first, { ok: false, error: '登录已过期' })
    assert.equal(model.view().draft, '第二条正文')
    assert.match(model.view().error, /登录已过期/)
    assert.match(model.view().error, /当前输入已保留/)
    assert.match(model.view().error, /第一条正文/)
    model.action('startTurn')
    const second = sent.shift()
    assert.equal(second.draft, '第二条正文')
    Object.assign(current, { draft: '', status: 'completed', turnId: 't-1' })
    state.revision++
    reply(second)
    assert.equal(model.view().draft, '')
  }
  // 3. 排队消息编辑/更新/取消不回填 savedDraft；已暂停待发消息仍可取回编辑到内存输入框。
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', draft: '旧草稿',
      followUps: [{ id: 'f-1', text: '排队原文', state: 'queued', savedDraft: null }] }
    const ctx = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    const { model, sent, reply } = ctx
    assert.equal(model.view().draft, '')
    followUpEdit(ctx, row)
    assert.equal(model.view().draft, '排队原文')
    followUpFinish(ctx, row, 'update', '排队修改稿')
    assert.equal(model.view().draft, '')
    // 暂停待发取回编辑（不写 thread.draft，改走 remove）
    row.followUps = [{ id: 'f-2', text: '待取回消息', state: 'held', savedDraft: null }]
    row.draft = '不可见历史草稿'
    model.receive({ type: 'update', state: { projects: [project], threads: [structuredClone(row)], providers, followUpMode: 'steer', revision: 9 } })
    model.action('manageFollowUp', { id: 'f-2', action: 'edit' })
    const retrieve = take(sent, 'manageFollowUp', { action: 'remove' })
    row.followUps = []
    reply(retrieve)
    expectView(model, { draft: '待取回消息', threadDraft: '不可见历史草稿' })
    model.select('p', 'a')
    assert.equal(model.view().draft, '待取回消息')
    model.action('newSession')
    assert.equal(model.view().draft, '')
  }
  // 4. 直发 followUp 失败时保留输入且不自动 saveDraft。
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', draft: '' }
    const { model, sent, reply } = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    model.editDraft('追加失败')
    model.action('followUp', 'steer')
    const follow = take(sent, 'followUp', { expectedDraft: '' })
    reply(follow, { ok: false, error: '本轮或待发消息已变化，请核对后再操作。' })
    assert.equal(sent.length, 0)
    expectView(model, { draft: '追加失败', error: /已变化/ })
  }
  // 5. 显式「纠错」操作创建分叉后一次性填入待修改的原消息，切走切回不再回填。
  {
    const row = { ...thread('a'), status: 'completed', turnId: 't-1', messages: [{ id: 'u1', role: 'user', text: '原问题' }] }
    const { model, sent, state, reply } = fixture({ projects: [project], threads: [row], providers })
    model.action('correctMessage', 'u1')
    const req = take(sent, 'correctMessage')
    state.threads.unshift({ ...thread('c'), status: 'idle', draft: '原问题', forkedFrom: { threadId: 'a', turnId: 't-0' } })
    reply(req, { threadId: 'c', projectId: 'p' })
    expectView(model, { thread: 'c', draft: '原问题' })
    model.select('p', 'a')
    assert.equal(model.view().draft, '')
    model.select('p', 'c')
    assert.equal(model.view().draft, '')
  }
})

test('编辑排队消息暂存并恢复内存输入（含空串），切换会话丢弃，取回 held/unconfirmed 不受历史 draft 阻塞且不覆盖新输入', () => {
  // 1. 已有非空临时输入时编辑排队消息：显示原文，update/discard 后恢复临时输入，不把临时输入写入 saveDraft。
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', draft: '旧历史草稿',
      followUps: [{ id: 'f-1', text: '排队原文', state: 'queued', savedDraft: null }] }
    const ctx = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    ctx.model.editDraft('临时输入')
    followUpEdit(ctx, row)
    assert.equal(ctx.model.view().draft, '排队原文')
    followUpFinish(ctx, row, 'update', '已改队列')
    assert.equal(ctx.model.view().draft, '临时输入')
    // 取消编辑同样恢复临时输入
    followUpEdit(ctx, row)
    assert.equal(ctx.model.view().draft, '已改队列')
    followUpFinish(ctx, row, 'discard')
    assert.equal(ctx.model.view().draft, '临时输入')
  }
  // 2. 清空后为空串（composer.draft === ''）时编辑排队消息：显示原文，取消后恢复为空串。
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', draft: '',
      followUps: [{ id: 'f-1', text: '排队原文', state: 'queued', savedDraft: null }] }
    const ctx = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    ctx.model.editDraft('先写点')
    ctx.model.editDraft('')
    assert.equal(ctx.model.view().draft, '')
    followUpEdit(ctx, row)
    assert.equal(ctx.model.view().draft, '排队原文')
    followUpFinish(ctx, row, 'discard')
    assert.equal(ctx.model.view().draft, '')
  }
  // 3. 编辑排队消息期间切换会话，丢弃暂存的临时输入。
  {
    const a = { ...thread('a'), status: 'running', turnId: 't-1', draft: '',
      followUps: [{ id: 'f-1', text: '排队原文', state: 'queued', savedDraft: null }] }
    const b = { ...thread('b'), status: 'completed', turnId: 't-2', draft: '' }
    const ctx = fixture({ projects: [project], threads: [a, b], providers, followUpMode: 'steer' })
    ctx.model.editDraft('仅属A的临时输入')
    followUpEdit(ctx, a)
    ctx.model.select('p', 'b')
    assert.equal(ctx.model.view().draft, '')
    ctx.model.select('p', 'a')
    assert.equal(ctx.model.view().draft, '排队原文')
    followUpFinish(ctx, a, 'discard')
    assert.equal(ctx.model.view().draft, '')
  }
  // 4. 取回 held/unconfirmed 不因历史 draft 阻塞，取回后可携带 expectedDraft 发送；已有输入拒绝覆盖；在途输入不覆盖且提示保留原文。
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', draft: '不可见历史草稿',
      followUps: [{ id: 'f-h', text: '挂起消息', state: 'held', savedDraft: null },
        { id: 'f-u', text: '未确认消息', state: 'unconfirmed', savedDraft: null }] }
    const { model, sent, reply } = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    // 已有内存输入时拒绝取回
    model.editDraft('当前新输入')
    model.action('manageFollowUp', { id: 'f-h', action: 'edit' })
    assert.equal(sent.length, 0)
    assert.equal(model.view().draft, '当前新输入')
    assert.match(model.view().error, /先处理输入框/)

    // 清空后取回 held：改走 remove，无 saveDraft，成功后可直接发送
    model.editDraft('')
    model.action('manageFollowUp', { id: 'f-h', action: 'edit' })
    const retrieve = sent.shift()
    assert.equal(retrieve.type, 'manageFollowUp')
    assert.equal(retrieve.action, 'remove')
    row.followUps = [{ id: 'f-u', text: '未确认消息', state: 'unconfirmed', savedDraft: null }]
    reply(retrieve)
    assert.equal(model.view().draft, '挂起消息')
    model.action('followUp', 'steer')
    const follow = sent.shift()
    assert.equal(follow.type, 'followUp')
    assert.equal(follow.draft, '挂起消息')
    assert.equal(follow.expectedDraft, '不可见历史草稿')
    row.draft = ''
    reply(follow)
    assert.equal(model.view().draft, '')

    // 在途取回 unconfirmed 期间用户输入了新文本：保留新文本并在错误里给出原文
    model.action('manageFollowUp', { id: 'f-u', action: 'edit' })
    const retrieve2 = sent.shift()
    assert.equal(retrieve2.action, 'remove')
    model.editDraft('取回期间的新输入')
    row.followUps = []
    reply(retrieve2)
    assert.equal(model.view().draft, '取回期间的新输入')
    assert.match(model.view().error, /未确认消息/)
  }
})

test('切换模型后 retryTurn 先同步元数据再重试；失败不误拼 undefined；发送期间重编相同文本不被回执误清空', () => {
  // 1. AGY 重试不写 Composer 新文本，切换模型后仅保存元数据。
  {
    const row = { ...thread('a'), provider: 'agy', model: '', status: 'failed',
      turnId: 't-1', canRetry: true, draft: '遗留草稿' }
    const ctx = fixture({ projects: [project], threads: [row], providers })
    ctx.model.editDraft('不要写入 retry 元数据')
    ctx.model.action('retryTurn', { threadId: 'a', turnId: 't-1' })
    const retry = take(ctx.sent, 'retryTurn')
    assert.equal(ctx.sent.length, 0)
    // retryTurn 失败时保留输入，不误拼 undefined
    ctx.reply(retry, { ok: false, error: '重试失败' })
    assert.equal(ctx.model.view().draft, '不要写入 retry 元数据')
    assert.equal(ctx.model.view().error, '重试失败')
    // retryTurn 成功时也不清空输入框
    ctx.model.action('setModel', { provider: 'codex', model: 'pro', effort: 'high' })
    ctx.model.action('retryTurn', { threadId: 'a', turnId: 't-1' })
    const { next: retry2 } = expectSaveThen(ctx, {
      save: { provider: 'codex', model: 'pro', effort: 'high', draft: '遗留草稿' },
      apply: () => { Object.assign(row, { provider: 'codex', model: 'pro', effort: 'high' }) },
      nextType: 'retryTurn',
    })
    ctx.reply(retry2)
    assert.equal(ctx.model.view().draft, '不要写入 retry 元数据')
  }
  // 2. 发送在途期间改写后回到相同文本，或重新输入相同文本，回执成功不误清空。
  {
    const row = { ...thread('a'), status: 'completed', turnId: 't-1', draft: '' }
    const { model, sent, reply } = fixture({ projects: [project], threads: [row], providers })
    model.editDraft('你好')
    model.action('startTurn')
    const req = sent.shift()
    assert.equal(req.type, 'startTurn')
    model.editDraft('你好x')
    model.editDraft('你好')
    reply(req)
    assert.equal(model.view().draft, '你好')
    // 再次发送且期间不编辑，回执成功正常清空
    model.action('startTurn')
    const req2 = sent.shift()
    reply(req2)
    assert.equal(model.view().draft, '')
    // 再次发送且期间重新输入相同文本（如全选粘贴覆盖），回执成功不误清空
    model.editDraft('再发一次')
    model.action('startTurn')
    const req3 = sent.shift()
    model.editDraft('再发一次')
    reply(req3)
    assert.equal(model.view().draft, '再发一次')
  }
})

test('工作台窄栏与陪伴侧一致，反复切换定时任务和陪伴或切换失败时保留会话、草稿和操作能力', () => {
  const body = readFileSync(new URL('../body.html', import.meta.url), 'utf8')
  assert.ok(body.includes('{{ACTIVITY_RAIL}}'), 'body.html 应复用共享活动栏占位符')
  assert.doesNotMatch(body, /<div class="activity-rail"|<nav class="page-switch"/, 'body.html 不应再保留单独的活动栏 nav')
  assert.doesNotMatch(body, /data-panel="monitor"/)
  assert.match(body, /<section id="monitorPage"[^>]*data-i18n-aria="settings\.monitor\.title"[^>]*hidden><\/section>/)

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chonky-work-rail-')))
  let workHtml = ''
  try {
    const out = join(dir, 'work.html')
    buildWorkPage(out)
    workHtml = readFileSync(out, 'utf8')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const workRail = workHtml.match(/<div class="activity-rail"[\s\S]*?<\/nav>[\s\S]*?<div class="rail-bottom"[^>]*>[\s\S]*?<\/div><\/div>/)?.[0] ?? ''
  assert.ok(workRail, 'buildWorkPage 输出应包含共享活动栏')
  assert.match(workRail, /<div class="activity-rail" aria-label="导航与工具" data-i18n-aria="sidebar\.rail">/)
  assert.match(workRail, /<button class="rail-btn is-active" id="sessionsNav" type="button" aria-current="page" title="工作台" data-i18n-title="nav\.work" aria-label="工作台" data-i18n-aria="nav\.work">/)
  assert.match(workRail, /<button class="rail-btn" id="companion" type="button" title="宠物陪伴" data-i18n-title="nav\.companion" aria-label="宠物陪伴" data-i18n-aria="nav\.companion">/)
  assert.match(workRail, /<button class="rail-btn" id="scheduledTasks" type="button" title="定时任务" data-i18n-title="nav\.scheduledTasks" aria-label="定时任务" data-i18n-aria="nav\.scheduledTasks">/)
  assert.match(workRail, /<button class="rail-btn" id="monitorNav" type="button" title="监控" data-i18n-title="nav\.monitor" aria-label="监控" data-i18n-aria="nav\.monitor" aria-controls="monitorPage"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-8 4 16 3-8h4"\/><\/svg><\/button>/)
  const workOrder = RAIL_ITEMS.map(item => workRail.indexOf(`id="${item.workButtonId}"`))
  assert.ok(workOrder.every((pos, idx) => pos > 0 && (idx === 0 || pos > workOrder[idx - 1])), '工作台四模块顺序应与 RAIL_ITEMS 一致')
  assert.ok(workOrder.at(-1) < workRail.indexOf('</nav>'))
  for (const id of ['reminder', 'notice', 'settings']) {
    assert.ok(workRail.includes(`id="${id}"`), `工作台 rail 应保留 #${id}`)
  }

  const baseHost = {
    catalog: {
      active: [workWindow.id, 'companion.chat', 'desktop.home'],
      plugins: [
        { id: workWindow.id, views: [] },
        { id: 'companion.chat', views: ['chat'] },
        { id: 'desktop.home', views: ['home'] },
      ],
    },
  }
  const homeSidebar = renderDesktopSidebar({ activeId: 'home', hostContext: baseHost })
  const homeNav = homeSidebar.match(/<nav class="page-switch"[\s\S]*?<\/nav>/)?.[0] ?? ''
  const wPos = homeNav.indexOf('data-open-work="home" title="工作台"')
  const cPos = homeNav.indexOf('title="宠物陪伴"')
  const tPos = homeNav.indexOf('data-rail-nav="scheduled-tasks"')
  const mPos = homeNav.indexOf('data-open-work="home" data-work-target="monitor"')
  assert.ok(wPos > 0 && cPos > wPos && tPos > cPos && mPos > tPos, 'shell 四模块顺序应与工作台一致')
  assert.doesNotMatch(homeNav, /data-open-work="monitor"/)
  for (const item of RAIL_ITEMS) {
    if (!item.iconSvg) continue
    assert.ok(workRail.includes(item.iconSvg), `work rail 图标缺失: ${item.id}`)
    assert.ok(homeNav.includes(item.iconSvg), `shell rail 图标缺失: ${item.id}`)
  }
  const winSidebar = renderDesktopSidebar({
    activeId: 'diary',
    hostContext: { ...baseHost, shell: { webview2: true }, localeState: () => ({ resolvedLocale: 'en' }) },
  })
  assert.match(winSidebar, /data-open-work="diary" data-webview2 title="Workbench" aria-label="Workbench" hidden>/)
  assert.match(winSidebar, /data-open-work="diary" data-webview2 data-work-target="monitor" title="Monitor" aria-label="Monitor" hidden>/)
  const tasksSidebar = renderDesktopSidebar({ activeId: DESKTOP.scheduledTasks.view, hostContext: baseHost, railOnly: true })
  assert.match(tasksSidebar, /data-open-work="scheduled-tasks" data-work-target="monitor" title="监控" aria-label="监控" hidden>/)
  assert.match(tasksSidebar, /data-cf-settings-meta="[^"]+"/)
  const noWorkSidebar = renderDesktopSidebar({
    activeId: 'home',
    hostContext: { catalog: { active: ['companion.chat'], plugins: [{ id: 'companion.chat', views: ['chat'] }] } },
  })
  assert.doesNotMatch(noWorkSidebar, /data-open-work|data-work-target|aria-label="监控"/)

  for (const localeFile of ['zh-CN.json', 'en.json']) {
    const messages = JSON.parse(readFileSync(new URL(`../../../../shared/i18n/messages/${localeFile}`, import.meta.url), 'utf8'))
    assert.ok(typeof messages['nav.monitor'] === 'string' && messages['nav.monitor'].length > 0, localeFile + ' nav.monitor')
    assert.equal(Object.hasOwn(messages, 'settings.section.monitor'), false, localeFile + ' removed settings.section.monitor')
    assert.ok(typeof messages['settings.monitor.title'] === 'string', localeFile + ' kept settings.monitor.title')
    assert.ok(typeof messages['settings.monitor.tasksTab'] === 'string', localeFile + ' kept settings.monitor.tasksTab')
  }
  const monitorCss = readFileSync(new URL('../monitor.css', import.meta.url), 'utf8')
  assert.doesNotMatch(monitorCss, /--prefs-|--pane-bg/)
  const monitorSource = readFileSync(new URL('../monitor.tsx', import.meta.url), 'utf8')
  assert.match(monitorSource, /import \{ parseTaskAnalysisData \} from '\.\/monitor-data\.ts'/)
  assert.doesNotMatch(monitorSource, /function parseTaskAnalysisData/)

  const workCss = readFileSync(new URL('../work.css', import.meta.url), 'utf8')
  assert.match(workCss, /:root \{ --work-toolbar-height: \{\{TOOLBAR_HEIGHT\}\}px; --work-sidebar-width: 286px; \}/)
  assert.match(workCss, /#sidebar\s*\{[^}]*width:\s*var\(--work-sidebar-width\);/)
  assert.match(workCss, /body\.monitor-mode #sidebar \{ width: var\(--cf-rail-w\); overflow: hidden; \}/)
  assert.match(workCss, /body\.monitor-mode #sidebar > \.sidebar-pane,[\s\S]*?body\.monitor-mode\.show-nav #sidebar > \.sidebar-pane,[\s\S]*?body\.monitor-mode #scrim,[\s\S]*?body\.monitor-mode\.show-nav #scrim,[\s\S]*?body\.monitor-mode #menu,[\s\S]*?body\.monitor-mode #quotaBar \{ display: none; \}/)
  assert.match(workCss, /\.monitor-mode > \.thread-area\s*\{[\s\S]*?inset:\s*0 0 0 calc\(var\(--work-sidebar-width\) - var\(--cf-rail-w\)\);[\s\S]*?visibility:\s*hidden;[\s\S]*?pointer-events:\s*none;/)
  assert.match(workCss, /@media \(max-width: 980px\)\s*\{\s*:root\s*\{\s*--work-sidebar-width:\s*262px;\s*\}\s*\}/)
  const narrow = workCss.match(/@media \(max-width: 720px\) \{([\s\S]*?)#quickNew/)?.[1] || ''
  assert.match(narrow, /:root\s*\{\s*--work-sidebar-width:\s*var\(--cf-rail-w\);\s*\}/)
  assert.match(narrow, /#sidebar \{ width: var\(--cf-rail-w\); overflow: visible; \}/)
  assert.match(narrow, /#sidebar > \.sidebar-pane \{ display: none; \}/)
  assert.doesNotMatch(narrow, /#sidebar \{ display: none; \}/)

  let shouldThrow = false
  const { model, sent: posted } = fixture(
    { projects: [project], threads: [{ ...thread('a'), status: 'running', turnId: 't-1', draft: '' }], providers },
    undefined,
    { prefix: 'nav', post(command, sent) { if (shouldThrow) throw new Error('bridge unavailable'); sent.push(command) } },
  )
  model.editDraft('正在写的草稿')
  for (const type of ['openScheduledTasks', 'openScheduledTasks', 'openCompanion']) {
    model.action(type)
    const command = posted.shift()
    assert.equal(command.type, type)
    assert.deepEqual(Object.keys(command).sort(), ['requestId', 'type'])
    // 两端原生导航均无回执，返回后应能直接渲染和操作当前会话。
    const view = model.view()
    assert.equal(view.busy, false)
    assert.equal(view.canChooseModel, true)
    assert.equal(view.draft, '正在写的草稿')
  }

  shouldThrow = true
  for (const [type, message] of [['openCompanion', '无法切换到宠物陪伴。'], ['openScheduledTasks', '无法切换到定时任务。']]) {
    model.action(type)
    const view = model.view()
    assert.equal(view.disconnected, false)
    assert.equal(view.error, message)
    assert.equal(view.project.id, project.id)
    assert.equal(view.thread.id, 'a')
    assert.equal(view.thread.status, 'running')
    assert.equal(view.draft, '正在写的草稿')
    assert.deepEqual(posted, [])
  }
  shouldThrow = false
  model.editDraft('回来后继续输入')
  assert.equal(model.view().draft, '回来后继续输入')
  model.action('loadModels')
  assert.deepEqual(posted.map(c => c.type), ['loadModels'])
})

test('worktree-session 纯算法覆盖可用性、菜单 allowlist、本地化与缓存匹配', () => {
  for (const [input, expected] of [
    [{ worktreePath: '/wt/1' }, true],
    [{ worktreePath: '/wt/1', worktreeUnavailable: true }, false],
    [{ worktreePath: '/wt/1', worktreeCleaned: true }, false],
    [{ worktreePath: '/wt/1', preparingWorktree: true }, false],
    [{ worktreePath: '' }, false],
  ]) assert.equal(isReusableWorktreeThread(input), expected)

  const repo = { id: 'p', name: 'Repo', path: '/repo' }
  const scratch = { id: 's', name: '无项目', path: '/scratch', scratch: true }
  const offline = { id: 'o', name: 'Offline', path: '/off', unavailable: true }
  const baseState = { supportsWorktrees: true, projects: [repo, scratch, offline], threads: [] }
  const noWt = { ...baseState, supportsWorktrees: false }

  for (const [state, row, proj, expected] of [
    [baseState, null, repo, { ok: false, reason: 'missing', showInMenu: false }],
    [baseState, { id: 'd', projectId: 'p', isDraft: true }, repo, { ok: false, reason: 'missing', showInMenu: false }],
    [baseState, { id: 'sc', projectId: 's' }, scratch, { ok: false, reason: 'scratch', showInMenu: false }],
    [baseState, { id: 'off', projectId: 'o' }, offline, { ok: false, reason: 'projectUnavailable', showInMenu: true }],
    [baseState, { id: 'prep', projectId: 'p', preparingWorktree: true }, repo, { ok: false, reason: 'preparingWorktree', showInMenu: true }],
    [baseState, { id: 'pend', projectId: 'p', envMode: 'worktree', worktreePath: '' }, repo, { ok: false, reason: 'preparingWorktree', showInMenu: true }],
    [baseState, { id: 'bad', projectId: 'p', worktreePath: '/wt/1', worktreeUnavailable: true }, repo, { ok: false, reason: 'worktreeUnavailable', showInMenu: true }],
    [baseState, { id: 'cln', projectId: 'p', worktreePath: '/wt/1', worktreeCleaned: true }, repo, { ok: false, reason: 'worktreeCleaned', showInMenu: true }],
    [noWt, { id: 'wt', projectId: 'p', worktreePath: '/wt/1' }, repo, { ok: false, reason: 'worktreesUnsupported', showInMenu: true }],
    [baseState, { id: 'wt', projectId: 'p', worktreePath: '/wt/1' }, repo, { ok: true, kind: 'worktree', projectId: 'p', previousThreadId: 'wt', worktreePath: '/wt/1' }],
    [noWt, { id: 'loc', projectId: 'p' }, repo, { ok: true, kind: 'local', projectId: 'p', worktreePath: '' }],
  ]) assert.deepEqual(resolveThreadWorktreeTarget(state, row, proj), expected)

  const menuState = {
    ...baseState,
    threads: [
      { id: 't-wt', projectId: 'p', worktreePath: '/wt/1' },
      { id: 't-bad', projectId: 'p', worktreePath: '/wt/2', worktreeUnavailable: true },
      { id: 't-sc', projectId: 's' },
      { id: 't-draft', projectId: 'p', isDraft: true },
    ],
  }
  assert.deepEqual(threadContextMenuSpec({ ready: true, state: menuState }, 't-wt').items, ['rename', 'newWorktreeSession'])
  assert.deepEqual(threadContextMenuSpec({ ready: true, state: menuState }, 't-wt').disabled, [])
  assert.deepEqual(threadContextMenuSpec({ ready: false, state: menuState }, 't-wt').disabled, ['rename', 'newWorktreeSession'])
  assert.deepEqual(threadContextMenuSpec({ ready: true, state: menuState }, 't-bad').disabled, ['newWorktreeSession'])
  assert.deepEqual(threadContextMenuSpec({ ready: true, state: menuState }, 't-sc').items, ['rename'])
  assert.deepEqual(threadContextMenuSpec({ ready: true, state: menuState }, 't-draft'), {
    items: ['rename'], disabled: ['rename'], target: { ok: false, reason: 'missing', showInMenu: false },
  })

  for (const [cache, path, branch, expected] of [
    [{ isRepo: true, worktrees: [{ path: '/wt/1', branch: 'feat/a' }] }, '/wt/1', 'feat/a', true],
    [{ isRepo: true, worktrees: [{ path: '/wt/1', branch: 'feat/b' }] }, '/wt/1', 'feat/a', false],
    [{ isRepo: true, error: 'boom', worktrees: [{ path: '/wt/1', branch: 'feat/a' }] }, '/wt/1', 'feat/a', false],
    [{ isRepo: true, worktrees: [{ path: '/wt/1', branch: null }] }, '/wt/1', '', true],
  ]) assert.equal(cachedWorktreeMatches(cache, path, branch), expected)

  assert.deepEqual(normalizeThreadMenuRequest({ items: ['copy', 'rename', 'rename', 'newWorktreeSession', 'close'], disabled: ['close', 'newWorktreeSession'] }, false), {
    items: ['rename', 'newWorktreeSession'], disabled: ['newWorktreeSession'],
    labels: { rename: '重命名', newWorktreeSession: '在当前工作树新建会话' },
  })
  assert.deepEqual(normalizeThreadMenuRequest({ items: ['invalid'], labels: { rename: 'Custom Rename' } }, true), {
    items: ['rename'], disabled: [],
    labels: { rename: 'Custom Rename', newWorktreeSession: 'New conversation in this worktree' },
  })
})

test('在当前工作树新建会话支持跨项目、多工作树隔离、空白草稿复用与缓存刷新', () => {
  const wt1 = { ...thread('wt1'), projectId: 'p', status: 'completed', turnId: 'turn-1', worktreePath: '/wt/a1', branch: 'feat/a1' }
  const wt2 = { ...thread('wt2'), projectId: 'p', status: 'settled', turnId: 'turn-2', settledAt: '2026-01-01T00:00:00Z', worktreePath: '/wt/a2', branch: 'feat/a2' }
  const wtB = { ...thread('wtB'), projectId: 'q', status: 'running', turnId: 'turn-3', worktreePath: '/wt/b1', branch: 'feat/b1' }
  const waitB = { ...thread('waitB'), projectId: 'q', status: 'waiting', turnId: 'turn-4', worktreePath: '/wt/b2', branch: 'feat/b2' }
  const bgB = { ...thread('bgB'), projectId: 'q', status: 'completed', turnId: 'turn-5', background: [{ id: 'bg-1' }], worktreePath: '/wt/b3', branch: 'feat/b3' }
  const localB = { ...thread('locB'), projectId: 'q', status: 'completed', turnId: 'turn-6' }
  const ctx = fixture({
    revision: 1, supportsWorktrees: true, projects: [project, secondProject],
    threads: [wt1, wt2, wtB, waitB, bgB, localB], providers,
  })
  const { model, sent, state, reply } = ctx
  const spawnFrom = target => {
    model.action('newSession', { fromThreadId: target.id, expectedWorktreePath: target.worktreePath })
    const save = take(sent, 'saveSessionDraft')
    const created = addDraft(state, save)
    reply(save)
    const set = take(sent, 'setWorkspace', { previousThreadId: target.id, projectId: target.projectId })
    created.worktreePath = target.worktreePath
    created.branch = target.branch
    reply(set)
    return created
  }
  const replyRefs = (projectId, worktrees) => {
    const req = take(sent, 'loadRefs', projectId ? { projectId } : undefined)
    model.receive({ requestId: req.requestId, ok: true, git: { isRepo: true, currentBranch: 'main', refs: [], worktrees } })
  }

  // 1. 当前在 wt1，对同项目非选中且已收尾的 wt2 发起新建；确认前不切走当前会话
  model.select('p', 'wt1')
  model.editDraft('保留的输入')
  model.action('newSession', { fromThreadId: 'wt2', expectedWorktreePath: '/wt/a2' })
  assert.equal(model.view().thread.id, 'wt1')
  assert.equal(model.view().draft, '保留的输入')
  const save1 = take(sent, 'saveSessionDraft', { projectId: 'p', draft: '' })
  const d1 = addDraft(state, save1)
  reply(save1)
  const set1 = take(sent, 'setWorkspace', {
    projectId: 'p', threadId: d1.id, envMode: 'local', branch: '', isRemote: false, startFromOrigin: false, previousThreadId: 'wt2',
  })
  assert.deepEqual(Object.keys(set1).sort(),
    ['branch', 'envMode', 'isRemote', 'previousThreadId', 'projectId', 'requestId', 'startFromOrigin', 'threadId', 'type'])
  // 确认前仍停留在 wt1
  assert.equal(model.view().thread.id, 'wt1')
  d1.worktreePath = '/wt/a2'
  d1.branch = 'feat/a2'
  reply(set1)
  expectView(model, { thread: d1.id, project: 'p', worktree: '/wt/a2', draft: '' })
  assert.equal(sent.length, 0)

  // 2. 再次点击相同工作树且当前空白草稿未编辑 -> 0 IPC 直接复用
  model.action('newSession', { fromThreadId: 'wt2', expectedWorktreePath: '/wt/a2' })
  assert.equal(model.view().thread.id, d1.id)
  assert.equal(sent.length, 0)

  // 3. 普通新建不会误复用工作树草稿
  model.action('newSession', 'p')
  assert.notEqual(model.view().thread.id, d1.id)
  assert.equal(model.view().thread.worktreePath, undefined)
  assert.equal(sent.length, 0)

  // 4. 在主工作副本目标上右键新建 -> 复用主工作副本空白草稿且 0 IPC
  model.select('p', 'wt1')
  model.action('newSession', { fromThreadId: 'locB', expectedWorktreePath: '' })
  expectView(model, { project: 'q', worktree: undefined })
  assert.equal(sent.length, 0)

  // 5. 给 wt2 草稿输入内容后再新建 -> 不再复用 d1，而是创建新草稿
  model.select('p', d1.id)
  model.editDraft('已编辑')
  const d2 = spawnFrom(wt2)
  assert.notEqual(model.view().thread.id, d1.id)
  expectView(model, { thread: d2.id, draft: '' })

  // 6. 对 wt1（不同工作树）新建不会误复用 wt2 草稿，且运行/等待/后台目标均可复用有效工作树
  for (const target of [wt1, wtB, waitB, bgB]) {
    const created = spawnFrom(target)
    expectView(model, { thread: created.id, worktree: target.worktreePath })
  }

  // 7. 跨项目冷缓存：setWorkspace 之前 0 次 loadRefs
  model.select('p', 'wt1')
  assert.equal(sent.length, 0)

  // 8. 跨项目热缓存复用与过期刷新 + 非活动项目缓存驱逐
  model.select('q', 'locB')
  model.loadRefs()
  replyRefs(undefined, [{ path: '/wt/b1', branch: 'feat/b1' }])
  model.select('p', 'wt1')
  model.loadRefs()
  replyRefs(undefined, [{ path: '/wt/a1', branch: 'feat/a1' }])
  // 跨项目新建到 wtB（q 的缓存已命中且路径+分支匹配 -> 不发 loadRefs）
  model.action('newSession', { fromThreadId: 'wtB', expectedWorktreePath: '/wt/b1' })
  assert.equal(sent.length, 0)
  expectView(model, { project: 'q', worktree: '/wt/b1' })

  // 切回 p，对 wtB 之外的 waitB（/wt/b2 不在 q 的缓存里）触发新建 -> 命中缓存缺失 -> 发 1 次 loadRefs(true)
  model.select('p', 'wt1')
  model.action('newSession', { fromThreadId: 'waitB', expectedWorktreePath: '/wt/b2' })
  replyRefs('q', [{ path: '/wt/b2', branch: 'feat/b2' }])

  // 非活动项目 p 的工作树被清理 -> 仅驱逐 p 的缓存，不影响当前项目 q
  updateState(ctx, () => { state.threads.find(item => item.id === 'wt1').worktreeCleaned = true })
  assert.equal(sent.length, 0)
  model.loadRefs()
  assert.equal(sent.length, 0) // q 缓存仍保留
  model.select('p', 'wt2')
  model.loadRefs()
  assert.equal(sent.shift()?.type, 'loadRefs') // p 缓存已被驱逐，重新拉取
})

test('在当前工作树新建会话处理不可用状态、并发去重、竞态与失败回滚（零静默回退）', () => {
  const projOff = { id: 'off', name: '离线', path: '/off', unavailable: true }
  const scratch = { id: 's', name: '无项目', path: '/scratch', scratch: true }
  const current = { ...thread('cur'), projectId: 'p', status: 'completed', turnId: 't-cur' }
  const src = { ...thread('src'), projectId: 'q', status: 'completed', turnId: 't-src', worktreePath: '/wt/q1', branch: 'feat/q1' }
  const cases = [
    { ...thread('u'), projectId: 'q', worktreePath: '/wt/u', worktreeUnavailable: true },
    { ...thread('c'), projectId: 'q', worktreePath: '/wt/c', worktreeCleaned: true },
    { ...thread('pr'), projectId: 'q', preparingWorktree: true },
    { ...thread('pe'), projectId: 'q', envMode: 'worktree', worktreePath: '' },
    { ...thread('o'), projectId: 'off' },
    { ...thread('sc'), projectId: 's' },
  ]
  const ctx = fixture({
    revision: 1, supportsWorktrees: true, projects: [project, secondProject, projOff, scratch],
    threads: [current, src, ...cases],
    providers: { codex: { available: true, generation: 'gen-new' }, agy: { available: true, generation: 'gen-agy' } },
  })
  const { model, sent, state, reply } = ctx
  // 当前选中线程带有旧 generation + reconfirm，跨项目新建应选择干净 provider/generation
  updateState(ctx, () => { current.reconfirm = true; current.modelGeneration = 'gen-old' })
  model.select('p', 'cur')
  model.editDraft('不要丢失')

  for (const item of cases) {
    model.action('newSession', { fromThreadId: item.id, expectedWorktreePath: item.worktreePath || '' })
    assert.equal(sent.length, 0, item.id)
    expectView(model, { thread: 'cur', draft: '不要丢失' })
    assert.ok(model.view().error, item.id)
  }

  // supportsWorktrees 关闭时拒绝工作树新建
  updateState(ctx, () => { state.supportsWorktrees = false })
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  assert.equal(sent.length, 0)
  assert.ok(model.view().error)
  updateState(ctx, () => { state.supportsWorktrees = true })

  // expectedWorktreePath 过期竞态
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/stale' })
  assert.equal(sent.length, 0)
  assert.equal(model.view().error, '会话工作区已变化，请重新选择。')

  // 快速双击去重 + 干净 generation
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  assert.equal(sent.length, 1)
  const saveDup = take(sent, 'saveSessionDraft', { modelGeneration: 'gen-new' })
  // saveSessionDraft 期间源会话工作树变成已清理 -> pump 拦截且不发 setWorkspace
  src.worktreeCleaned = true
  addDraft(state, saveDup)
  reply(saveDup)
  assert.equal(sent.length, 0)
  expectView(model, { thread: 'cur', draft: '不要丢失', error: '会话工作区已变化，请重新选择。' })

  // 恢复 src，测试 saveSessionDraft 被宿主拒绝 -> 清理 local、丢弃队列 setWorkspace、展示全局错误
  updateState(ctx, () => { src.worktreeCleaned = false })
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  model.receive({ requestId: sent.shift().requestId, ok: false, error: '保存失败' })
  assert.equal(sent.length, 0)
  expectView(model, { thread: 'cur', error: '保存失败' })
  assert.equal(model.view().localDrafts.length, 0)

  const beginSetWorkspace = () => {
    model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
    const save = take(sent, 'saveSessionDraft')
    const drafted = addDraft(state, save)
    reply(save)
    return { drafted, set: take(sent, 'setWorkspace') }
  }
  // setWorkspace 被宿主拒绝 -> 不切走当前会话，展示全局错误
  const { set: setFail } = beginSetWorkspace()
  model.receive({ requestId: setFail.requestId, ok: false, error: '工作树已失效' })
  expectView(model, { thread: 'cur', draft: '不要丢失', error: '工作树已失效' })

  // setWorkspace 在途时用户主动切换会话 -> 迟到回执不抢焦点
  const { drafted: draftedLate, set: setLate } = beginSetWorkspace()
  model.select('q', 'src')
  draftedLate.worktreePath = '/wt/q1'
  draftedLate.branch = 'feat/q1'
  reply(setLate)
  assert.equal(model.view().thread.id, 'src')
})

test('斜杠菜单补全 /poteto（许愿）、/bloodlust（嗜血）与 /compact 不触发回车死循环且不误匹配', t => {
  globalThis.__WORK_COMPOSER__ = DESKTOP.work.composer
  const prevDoc = globalThis.document
  function makeNode(tag) {
    const node = Object.assign(new EventTarget(), {
      tagName: tag.toUpperCase(), id: '', className: '', textContent: '', value: '',
      hidden: false, readOnly: false, selectionStart: 0, selectionEnd: 0, children: [], attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] },
      removeAttribute(k) { delete this.attrs[k] },
      append(...nodes) { this.children.push(...nodes) },
      replaceChildren(...nodes) { this.children = nodes },
      scrollIntoView() {},
      setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end)
        this.selectionStart = this.selectionEnd = start + text.length
      },
    })
    return node
  }
  const controls = { modelPicker: makeNode('button'), attach: makeNode('button'), dictate: makeNode('button') }
  globalThis.document = { createElement: makeNode, getElementById: id => controls[id] }
  t.after(() => {
    delete globalThis.__WORK_COMPOSER__
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  })

  function setup(provider = 'codex') {
    const editor = makeNode('textarea'), menuEl = makeNode('div')
    menuEl.hidden = true
    let updates = 0
    const draftEditor = () => ({
      selection: () => ({ start: editor.selectionStart, end: editor.selectionEnd }),
      replace(text, start, end) {
        editor.setRangeText(text, start, end, 'end')
        editor.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      },
    })
    const menu = createComposerMenu({
      editor, menu: menuEl, attachments: {}, voice: {},
      workspace: { view: () => ({ project: { id: 'p' }, thread: { provider }, state: {} }) },
      add() {}, citeIssue() {}, notice() {}, newSession() {}, draftEditor,
    })
    editor.addEventListener('input', () => { updates++; menu.update() })
    const set = (value, pos = value.length) => {
      editor.value = value
      editor.selectionStart = editor.selectionEnd = pos
      menu.update()
    }
    const enter = () => {
      const ev = new Event('keydown', { cancelable: true })
      Object.assign(ev, { key: 'Enter', code: 'Enter', keyCode: 13 })
      editor.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    const labels = () => menuEl.hidden ? [] : menuEl.children.map(row => row.children.map(c => c.textContent))
    return { editor, menuEl, menu, set, enter, labels, get updates() { return updates } }
  }

  for (const provider of ['codex', 'api.00000000-0000-0000-0000-000000000001']) {
    const fx = setup(provider)
    fx.set('/')
    assert.ok(fx.labels().some(([name]) => name === '/poteto'))
    assert.ok(fx.labels().some(([name]) => name === '/bloodlust'))
    assert.equal(fx.labels().some(([name]) => name === '/compact'), provider === 'codex')
    for (const [prefix, label, hint, inserted] of [
      ['/po', '/poteto', '急急如律令，恭请土豆姐降临！', '/poteto '],
      ['/poteto', '/poteto', '急急如律令，恭请土豆姐降临！', '/poteto '],
      ['/bl', '/bloodlust', '开嗜血！爆发全交，今晚就过！', '/bloodlust '],
      ['/bloodlust', '/bloodlust', '开嗜血！爆发全交，今晚就过！', '/bloodlust '],
    ]) {
      const beforeUpdates = fx.updates
      fx.set(prefix)
      assert.deepEqual(fx.labels(), [[label, hint]])
      if (prefix === label) fx.menuEl.children[0].onclick()
      else assert.equal(fx.enter(), true)
      assert.equal(fx.editor.value, inserted)
      assert.equal(fx.editor.selectionStart, inserted.length)
      assert.equal(fx.menuEl.hidden, true)
      assert.equal(fx.editor.getAttribute('aria-activedescendant'), undefined)
      assert.equal(fx.enter(), false)
      assert.equal(fx.updates, beforeUpdates + 1)
    }

    for (const bad of [
      '/potetox', '/poteto/path', '正文 /poteto', '第一行\n/poteto', '/poteto 优化',
      '/bloodlustx', '/bloodlust/path', '正文 /bloodlust', '第一行\n/bloodlust', '/bloodlust 爆发',
    ]) {
      fx.set(bad)
      assert.deepEqual(fx.labels(), [], bad)
    }
  }

  const fx = setup('codex')
  // 历史 Bug：补全 /compact 后 input 触发 update 重开菜单导致回车死循环。
  fx.set('/com')
  assert.equal(fx.enter(), true)
  assert.equal(fx.editor.value, '/compact')
  assert.equal(fx.menuEl.hidden, true)
  assert.equal(fx.enter(), false)
  fx.set('/compact')
  assert.equal(fx.enter(), true)
  assert.equal(fx.editor.value, '/compact')
  assert.equal(fx.menuEl.hidden, true)
  assert.equal(fx.enter(), false)

  // 光标位于已有空白前补全 /poteto 或 /bloodlust，不重复插空格且保留后续文本与换行。
  for (const cmd of ['/poteto', '/bloodlust']) {
    for (const tail of [' 修复登录', '\n第一行']) {
      fx.set(cmd + tail, cmd.length)
      assert.equal(fx.enter(), true)
      assert.equal(fx.editor.value, cmd + tail)
      assert.equal(fx.editor.selectionStart, cmd.length)
      assert.equal(fx.menuEl.hidden, true)
    }
  }
})

test('/bloodlust 仅在当前会话首发与 followUp 成功回执时触发一次，失败、切会话、历史渲染与非命令不误触', () => {
  const triggered = []
  const current = { ...thread('a'), status: 'idle', draft: '', historyTruncated: true, messages: [{ id: 'm1', role: 'user', text: '旧消息' }] }
  const other = { ...thread('b'), status: 'idle', draft: '' }
  const ctx = fixture(
    { projects: [project], threads: [current, other], providers, followUpMode: 'steer', revision: 1 },
    undefined,
    { onBloodlust: event => triggered.push(event) },
  )
  const { model, sent, state, reply } = ctx
  const commit = (cmd, fields) => {
    Object.assign(current, fields)
    state.revision++
    reply(cmd)
  }

  // 仅编辑草稿不触发。
  model.editDraft('/bloodlust')
  assert.deepEqual(triggered, [])

  // 首发：独立命令、多行补充与带附件草稿均按原文发送并在成功回执时各触发一次。
  const encoded = encodeDraft('/bloodlust\n  保持缩进\n看附件', [{ path: '/tmp/a.txt', kind: 'file' }])
  for (const draft of ['/bloodlust', '/bloodlust\n补充要求', encoded]) {
    model.editDraft(draft)
    model.action('startTurn')
    const cmd = take(sent, 'startTurn', { draft, expectedDraft: '' })
    assert.deepEqual(triggered, [])
    // 回执到达前编辑新输入不影响本次已受理命令的判定，且不误清当前输入。
    if (draft === '/bloodlust') model.editDraft('下一句')
    const prevLen = triggered.length
    commit(cmd, { draft: '', status: 'idle', turnId: 't-' + cmd.inputId })
    assert.equal(triggered.length, prevLen + 1)
    assert.deepEqual(triggered.at(-1), { threadId: 'a', inputId: cmd.inputId, type: 'startTurn' })
    if (draft === '/bloodlust') assert.equal(model.view().draft, '下一句')
    // 同一 requestId 重复回执不二次触发。
    model.receive({ requestId: cmd.requestId, ok: true, state: structuredClone(state) })
    assert.equal(triggered.length, prevLen + 1)
    triggered.length = 0
  }

  // 本地空白新会话：saveSessionDraft 不触发，随后的 startTurn 成功才触发一次。
  model.select('p')
  const draftId = model.view().thread.id
  model.editDraft('/bloodlust')
  model.action('startTurn')
  const saved = take(sent, 'saveSessionDraft')
  const draftRow = savedDraft(saved)
  state.threads.push(draftRow)
  state.revision++
  reply(saved)
  assert.deepEqual(triggered, [])
  const firstTurn = take(sent, 'startTurn', { threadId: draftId, draft: '/bloodlust' })
  Object.assign(draftRow, { isDraft: false, draft: '', status: 'running', turnId: 't-new' })
  state.revision++
  reply(firstTurn)
  assert.deepEqual(triggered, [{ threadId: draftId, inputId: firstTurn.inputId, type: 'startTurn' }])
  triggered.length = 0

  // followUp steer / queue 成功回执各触发一次。
  model.select('p', 'a')
  updateState(ctx, () => { current.status = 'running'; current.turnId = 't-live'; current.followUps = [] })
  for (const mode of ['steer', 'queue']) {
    model.editDraft('/bloodlust\n' + mode)
    model.action('followUp', mode)
    const cmd = take(sent, 'followUp', { mode, turnId: 't-live' })
    assert.deepEqual(triggered, [])
    commit(cmd, { followUps: [{ id: cmd.inputId, text: cmd.draft, state: mode === 'steer' ? 'steering' : 'queued' }] })
    assert.deepEqual(triggered, [{ threadId: 'a', inputId: cmd.inputId, type: 'followUp' }])
    triggered.length = 0
  }

  // 失败、取消、非法状态、断线均不触发。
  model.editDraft('/bloodlust')
  model.action('followUp', 'queue')
  const failCmd = take(sent, 'followUp')
  model.receive({ requestId: failCmd.requestId, ok: false, error: '失败' })
  model.editDraft('/bloodlust')
  model.action('followUp', 'queue')
  const cancelCmd = take(sent, 'followUp')
  model.receive({ requestId: cancelCmd.requestId, ok: false, cancelled: true })
  model.editDraft('/bloodlust')
  model.action('followUp', 'queue')
  const badStateCmd = take(sent, 'followUp')
  model.receive({ requestId: badStateCmd.requestId, ok: true, state: null })
  assert.deepEqual(triggered, [])

  // 在途切走会话（包括切回同一会话）或回执移除原会话均不触发。
  model.editDraft('/bloodlust')
  model.action('followUp', 'queue')
  const switchCmd = take(sent, 'followUp')
  model.select('p', 'b')
  commit(switchCmd, { followUps: [] })
  assert.deepEqual(triggered, [])

  model.select('p', 'a')
  model.editDraft('/bloodlust')
  model.action('followUp', 'queue')
  const roundTripCmd = take(sent, 'followUp')
  model.select('p', 'b')
  model.select('p', 'a')
  commit(roundTripCmd, { followUps: [] })
  assert.deepEqual(triggered, [])

  model.editDraft('/bloodlust')
  model.action('followUp', 'queue')
  const vanishedCmd = take(sent, 'followUp')
  const withoutA = { ...structuredClone(state), revision: state.revision + 1, threads: state.threads.filter(item => item.id !== 'a') }
  model.receive({ requestId: vanishedCmd.requestId, ok: true, state: withoutA })
  assert.deepEqual(triggered, [])
  state.revision = withoutA.revision + 1
  model.receive({ type: 'update', state: structuredClone(state) })
  model.select('p', 'a')

  // 历史渲染、外部推送、retryTurn、manageFollowUp 与非命令文本均不触发。
  updateState(ctx, () => {
    current.status = 'idle'
    current.canRetry = true
    current.turnId = 't-retry'
    current.messages.push({ id: 'm2', role: 'user', text: '/bloodlust' })
    current.followUps = [{ id: 'f-edit', text: '/bloodlust', state: 'queued', savedDraft: '' }]
  })
  model.action('history')
  const histCmd = take(sent, 'history')
  model.receive({ requestId: histCmd.requestId, ok: true, messages: [{ id: 'm0', role: 'user', text: '/bloodlust' }], historyTruncated: false })
  model.editDraft('/bloodlust')
  model.action('manageFollowUp', { id: 'f-edit', action: 'update' })
  const saveEdit = take(sent, 'saveDraft')
  current.draft = saveEdit.draft
  reply(saveEdit)
  const updateFollow = take(sent, 'manageFollowUp')
  commit(updateFollow, { draft: '', followUps: [{ id: 'f-edit', text: '/bloodlust', state: 'queued' }] })
  model.action('retryTurn', { threadId: 'a', turnId: 't-retry' })
  const retryCmd = take(sent, 'retryTurn')
  commit(retryCmd, { canRetry: false, status: 'running', turnId: 't-retry-2' })
  updateState(ctx, () => { current.status = 'idle'; current.followUps = [] })
  for (const plain of ['普通消息', '请说明 /bloodlust 怎么用', '第一行\n/bloodlust', '/BLOODLUST', '/bloodlustx', '/poteto']) {
    model.editDraft(plain)
    model.action('startTurn')
    const cmd = take(sent, 'startTurn', { draft: plain })
    commit(cmd, { draft: '', status: 'idle', turnId: 't-p-' + cmd.inputId })
  }
  assert.deepEqual(triggered, [])

  // 断线不触发；未注入 onBloodlust 回调也正常工作。
  model.editDraft('/bloodlust')
  model.action('startTurn')
  take(sent, 'startTurn')
  model.receive({ type: 'disconnected' })
  assert.deepEqual(triggered, [])

  const silent = fixture({ projects: [project], threads: [{ ...thread('s'), status: 'idle', draft: '' }], providers, revision: 1 })
  silent.model.editDraft('/bloodlust')
  silent.model.action('startTurn')
  const silentCmd = take(silent.sent, 'startTurn')
  silent.reply(silentCmd)
})

test('bloodlust 特效遵守减弱动态偏好、支持重触发清理与切会话销毁，无外部资源且不抢焦点', () => {
  function makeNode(tag) {
    const node = {
      tagName: tag.toUpperCase(), className: '', textContent: '', children: [], attrs: {}, parentNode: null,
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] },
      append(...nodes) {
        for (const child of nodes) { child.parentNode = this; this.children.push(child) }
      },
      remove() {
        if (!this.parentNode) return
        const idx = this.parentNode.children.indexOf(this)
        if (idx >= 0) this.parentNode.children.splice(idx, 1)
        this.parentNode = null
      },
    }
    return node
  }
  const collect = node => [node, ...node.children.flatMap(collect)]
  const body = makeNode('body')
  let reduced = false
  let nextTimerId = 1
  const timers = new Map()
  const fx = createBloodlustEffect({
    document: { body, createElement: makeNode },
    window: { matchMedia: () => ({ matches: reduced }) },
    setTimer(fn, delay) {
      const id = nextTimerId++
      timers.set(id, { fn, delay })
      return id
    },
    clearTimer(id) { timers.delete(id) },
  })

  // 普通模式：挂载单个覆盖层、准确文案、无障碍属性、无媒体/外部资源、定时清理。
  assert.equal(fx.trigger('a'), true)
  assert.equal(body.children.length, 1)
  const first = body.children[0]
  assert.equal(first.className, 'bloodlust-overlay')
  assert.equal(first.getAttribute('data-reduced-motion'), undefined)
  const nodes = collect(first)
  const banner = nodes.find(node => node.className === 'bloodlust-banner')
  assert.equal(banner.textContent, BLOODLUST_TEXT)
  assert.equal(banner.getAttribute('role'), 'status')
  assert.equal(banner.getAttribute('aria-live'), 'polite')
  assert.equal(nodes.find(node => node.className === 'bloodlust-edge').getAttribute('aria-hidden'), 'true')
  assert.equal(nodes.find(node => node.className === 'bloodlust-burst').getAttribute('aria-hidden'), 'true')
  assert.ok(nodes.every(node => !['AUDIO', 'IMG', 'VIDEO', 'SCRIPT', 'IFRAME', 'LINK'].includes(node.tagName)))
  assert.equal(timers.size, 1)
  const [[firstId, firstTimer]] = [...timers.entries()]
  assert.equal(firstTimer.delay, BLOODLUST_NORMAL_MS)

  // 重触发：移除旧节点并取消旧定时器，防止叠层或被旧定时器提前移除。
  fx.trigger('a')
  assert.equal(body.children.length, 1)
  assert.notEqual(body.children[0], first)
  assert.equal(timers.has(firstId), false)
  assert.equal(timers.size, 1)

  // 清理只作用于对应会话，不影响其他会话的新提示。
  fx.clear('other')
  assert.equal(body.children.length, 1)
  fx.clear('a')
  assert.equal(body.children.length, 0)
  assert.equal(timers.size, 0)

  // 减弱动态偏好：静态短提示，到期自动清理。
  reduced = true
  fx.trigger('b')
  const second = body.children[0]
  assert.equal(second.getAttribute('data-reduced-motion'), 'true')
  const [[, reducedTimer]] = [...timers.entries()]
  assert.equal(reducedTimer.delay, BLOODLUST_REDUCED_MOTION_MS)
  reducedTimer.fn()
  assert.equal(body.children.length, 0)
  assert.equal(timers.size, 0)

  // dispose 立即释放。
  fx.trigger('b')
  assert.equal(body.children.length, 1)
  fx.dispose()
  assert.equal(body.children.length, 0)
  assert.equal(timers.size, 0)

  // 样式静态约束：无外部资源、无音频、无动画布局属性、包含 pointer-events 与减弱动态分支。
  const css = readFileSync(new URL('../bloodlust.css', import.meta.url), 'utf8')
  assert.match(css, /pointer-events:\s*none/)
  assert.match(css, /prefers-reduced-motion:\s*reduce/)
  assert.match(css, /data-reduced-motion="true"/)
  assert.doesNotMatch(css, /url\(|https?:|@import|<\/style/i)
  assert.doesNotMatch(css, /scale\(0\)/)
})

function seededRand(seed) {
  return () => {
    let t = (seed += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('收尾/恢复以在途队列驱动即时移组与防重，失败取消断连与运行中推送可靠回滚且不污染权威数据', () => {
  const a = { ...thread('a'), status: 'completed', updatedAt: '2026-12-30T01:00:00Z' }
  const b = { ...thread('b'), status: 'completed', updatedAt: '2026-12-30T02:00:00Z' }
  const ctx = fixture({ supportsSettlement: true, projects: [project], threads: [a, b], providers, revision: 1 })
  const { model, sent, state, reply } = ctx
  const sectionOf = (view, id) => Object.entries(sidebarSections(view, new Set(), ''))
    .find(([, rows]) => rows.some(row => row.item.id === id))?.[0]

  // 点击非当前会话 b 收尾：即时移入 settled、标记 pendingSettle、阻断重复请求、不污染 authoritative settledAt。
  model.editDraft('保留输入')
  model.action('setSettled', { threadId: 'b', settled: true })
  model.action('setSettled', { threadId: 'b', settled: true })
  assert.equal(sent.length, 1)
  const settleCmd = take(sent, 'setSettled', { threadId: 'b', settled: true })
  assert.equal(b.settledAt, undefined)
  assert.equal(model.view().pendingSettlements.get('b').settled, true)
  assert.equal(sectionOf(model.view(), 'b'), 'settled')
  assert.equal(sidebarSections(model.view(), new Set(), '').settled[0].pendingSettle, 'settling')
  assert.equal(model.view().draft, '保留输入')

  // 在途推送将 b 变为 running 时，权威 running 优先级高于乐观收尾。
  updateState(ctx, () => { b.status = 'running' })
  assert.equal(sectionOf(model.view(), 'b'), 'running')
  updateState(ctx, () => { b.status = 'completed' })
  assert.equal(sectionOf(model.view(), 'b'), 'settled')

  // 失败与取消自动回滚。
  reply(settleCmd, { ok: false, error: '收尾失败' })
  assert.equal(model.view().pendingSettlements.size, 0)
  assert.equal(sectionOf(model.view(), 'b'), 'active')
  assert.equal(b.settledAt, undefined)

  model.action('setSettled', { threadId: 'b', settled: true })
  const cancelCmd = take(sent, 'setSettled')
  reply(cancelCmd, { ok: false, cancelled: true })
  assert.equal(sectionOf(model.view(), 'b'), 'active')

  // 成功收尾后，点击恢复即时移回 active，失败回滚，成功落盘。
  model.action('setSettled', { threadId: 'b', settled: true })
  const okCmd = take(sent, 'setSettled')
  b.settledAt = '2026-12-30T03:00:00Z'
  state.revision++
  reply(okCmd)
  assert.equal(model.view().pendingSettlements.size, 0)
  assert.equal(sectionOf(model.view(), 'b'), 'settled')

  model.action('setSettled', { threadId: 'b', settled: false })
  const restoreFail = take(sent, 'setSettled', { settled: false })
  assert.equal(sectionOf(model.view(), 'b'), 'active')
  assert.equal(sidebarSections(model.view(), new Set(), '').active.find(r => r.item.id === 'b').pendingSettle, 'restoring')
  reply(restoreFail, { ok: false, error: '恢复失败' })
  assert.equal(sectionOf(model.view(), 'b'), 'settled')

  model.action('setSettled', { threadId: 'b', settled: false })
  const restoreDisconnect = take(sent, 'setSettled', { settled: false })
  assert.equal(sectionOf(model.view(), 'b'), 'active')
  model.receive({ type: 'disconnected' })
  assert.equal(model.view().pendingSettlements.size, 0)
  assert.equal(sectionOf(model.view(), 'b'), 'settled')
  assert.ok(restoreDisconnect)

  // CSS 静态约束：在途行保持按钮可见并复用 transform 旋转动画，遵循减弱动态。
  const css = readFileSync(new URL('../sidebar.css', import.meta.url), 'utf8')
  assert.match(css, /\.inbox-entry\[data-pending\] \.settle-thread/)
  assert.match(css, /\.settle-thread\[data-pending\]::before/)
  assert.match(css, /prefers-reduced-motion:\s*no-preference/)

  // 属性测试：随机操作序列下权威数据零污染、每个会话恰好归属一个分组、断线归零。
  const rand = seededRand(99173)
  const pool = ['x', 'y', 'z']
  const rows = pool.map(id => ({ ...thread(id), status: 'completed', updatedAt: '2026-12-30T01:00:00Z' }))
  const prop = fixture({ supportsSettlement: true, projects: [project], threads: rows, providers, revision: 1 })
  const inflight = []
  const snapshotSettled = () => Object.fromEntries(prop.state.threads.map(t => [t.id, t.settledAt ?? null]))
  const assertInvariants = before => {
    assert.deepEqual(snapshotSettled(), before)
    const view = prop.model.view()
    const sections = sidebarSections(view, new Set(), '')
    for (const id of pool) {
      const hits = Object.entries(sections).filter(([, list]) => list.some(r => r.item.id === id))
      assert.equal(hits.length, 1, `thread ${id} must belong to exactly one section`)
      const row = prop.state.threads.find(t => t.id === id)
      if (row.status === 'running') assert.equal(hits[0][0], 'running')
    }
    if (view.disconnected) assert.equal(view.pendingSettlements.size, 0)
  }
  for (let step = 0; step < 250; step++) {
    const before = snapshotSettled()
    const r = rand()
    if (r < 0.35 && prop.model.view().ready) {
      const id = pool[Math.floor(rand() * pool.length)]
      const want = rand() < 0.5
      const prevLen = prop.sent.length
      prop.model.action('setSettled', { threadId: id, settled: want })
      if (prop.sent.length > prevLen) {
        assert.equal(inflight.some(c => c.threadId === id), false)
        inflight.push(prop.sent.pop())
      }
    } else if (r < 0.65 && inflight.length) {
      const cmd = inflight.splice(Math.floor(rand() * inflight.length), 1)[0]
      const outcome = rand()
      if (outcome < 0.45) {
        const target = prop.state.threads.find(t => t.id === cmd.threadId)
        target.settledAt = cmd.settled ? '2026-12-30T04:00:00Z' : null
        prop.state.revision++
        prop.reply(cmd)
        assertInvariants(snapshotSettled())
        continue
      }
      prop.reply(cmd, outcome < 0.75 ? { ok: false, error: 'err' } : { ok: false, cancelled: true })
    } else if (r < 0.8 && prop.model.view().ready) {
      const target = prop.state.threads[Math.floor(rand() * pool.length)]
      target.status = rand() < 0.35 ? 'running' : 'completed'
      prop.state.revision++
      prop.model.receive({ type: 'update', state: structuredClone(prop.state) })
      assertInvariants(snapshotSettled())
      continue
    } else if (r < 0.9) {
      prop.model.receive({ type: 'disconnected' })
      inflight.length = 0
      assertInvariants(before)
      prop.model.action('snapshot')
      prop.reply(prop.sent.pop())
      continue
    } else {
      prop.model.select('p', pool[Math.floor(rand() * pool.length)])
    }
    assertInvariants(before)
  }
})

test('首发与续聊 Enter 按 inputId 精确接替，覆盖多窗口同文、队列转正、切会话、长附件与嗜血防提前触发', async () => {
  const triggered = []
  const rich = encodeDraft('/bloodlust\n  ' + '长文本'.repeat(400), [{ path: '/tmp/a.txt', kind: 'file' }],
    { messageId: 'r0', text: '引用', agents: [] }, undefined, { id: 7, title: '议题' })
  const ctx = fixture(
    { projects: [project], threads: [], providers, followUpMode: 'steer', revision: 1 },
    undefined,
    { onBloodlust: event => triggered.push(event) },
  )
  const { model, sent, state, reply } = ctx

  // 1. 空白草稿首发（含长文/附件/引用/议题/斜杠原文）：saveSessionDraft 期间稳定行即刻可见且不触发嗜血。
  const draftId = model.view().thread.id
  model.editDraft(rich)
  model.action('startTurn')
  const save = take(sent, 'saveSessionDraft')
  const initialRow = model.view().pendingMessage
  assert.equal(initialRow?.text, rich)
  assert.equal(initialRow?.pending, true)
  assert.equal(model.view().draft, rich)
  assert.equal(model.view().editorDraft, '')
  assert.deepEqual(triggered, [])
  const formal = savedDraft(save)
  state.threads.push(formal)
  state.revision++
  reply(save)
  const start = take(sent, 'startTurn', { threadId: draftId, draft: rich })
  assert.equal(model.view().pendingMessage, initialRow)
  assert.deepEqual(triggered, [])

  // 2. 快照先到：另一窗口同文（不同 inputId）不得消隐；本窗口 inputId 到达即消隐无重复，仍不提前触发嗜血。
  Object.assign(formal, { isDraft: false, draft: '', status: 'running', turnId: 't-other',
    messages: [{ id: 'u-other', inputId: 'other-window', turnId: 't-other', role: 'user', text: rich }] })
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  assert.equal(model.view().pendingMessage, initialRow)
  Object.assign(formal, { turnId: 't-1',
    messages: [...formal.messages, { id: 'u-1', inputId: start.inputId, turnId: 't-1', role: 'user', text: rich }] })
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  assert.equal(model.view().pendingMessage, null)
  assert.deepEqual(triggered, [])
  reply(start)
  assert.deepEqual(triggered, [{ threadId: draftId, inputId: start.inputId, type: 'startTurn' }])
  triggered.length = 0

  // 3. followUp：steer 以 message.id === inputId 消隐；queue 转正以 message.inputId === inputId 消隐。
  model.editDraft('/bloodlust\n补充')
  model.action('followUp', 'steer')
  const steerCmd = take(sent, 'followUp', { mode: 'steer', turnId: 't-1' })
  assert.equal(model.view().pendingMessage, null)
  assert.equal(model.view().pendingFollowUp?.id, steerCmd.inputId)
  assert.equal(model.view().editorDraft, '')
  assert.deepEqual(triggered, [])
  Object.assign(formal, { messages: [...formal.messages,
    { id: steerCmd.inputId, inputId: start.inputId, turnId: 't-1', role: 'user', text: steerCmd.draft, steeredAt: '2026-12-30T00:00:01Z' }] })
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  assert.equal(model.view().pendingFollowUp, null)
  assert.deepEqual(triggered, [])
  reply(steerCmd)
  assert.deepEqual(triggered, [{ threadId: draftId, inputId: steerCmd.inputId, type: 'followUp' }])
  triggered.length = 0

  model.editDraft('排队转正')
  model.action('followUp', 'queue')
  const queueCmd = take(sent, 'followUp', { mode: 'queue', turnId: 't-1' })
  assert.equal(model.view().pendingFollowUp?.id, queueCmd.inputId)
  Object.assign(formal, { status: 'running', turnId: 't-q', followUps: [],
    messages: [...formal.messages, { id: 'u-q', inputId: queueCmd.inputId, turnId: 't-q', role: 'user', text: queueCmd.draft }] })
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  assert.equal(model.view().pendingFollowUp, null)
  reply(queueCmd)

  // 4. 多窗口同文 + 历史前插 + 切会话零串台 + 失败不覆盖新输入。
  const other = { ...thread('b'), status: 'idle', draft: '', messages: [] }
  updateState(ctx, () => { formal.status = 'completed'; formal.historyTruncated = true; state.threads.push(other) })
  model.editDraft('你好')
  model.action('startTurn')
  const same = take(sent, 'startTurn')
  const sameRow = model.view().pendingMessage
  assert.equal(sameRow?.text, '你好')
  model.select('p', 'b')
  assert.equal(model.view().pendingMessage, null)
  model.select('p', draftId)
  assert.equal(model.view().pendingMessage, sameRow)
  assert.equal(model.view().editorDraft, '')
  const loadingHistory = model.history.loadThrough('u-old', new AbortController().signal)
  const hist = take(sent, 'history')
  model.receive({ requestId: hist.requestId, ok: true, historyTruncated: false,
    messages: [{ id: 'u-old', inputId: 'old-turn', turnId: 't-old', role: 'user', text: '你好' }] })
  assert.equal(await loadingHistory, true)
  assert.equal(model.view().pendingMessage, sameRow)
  model.editDraft('新输入不能丢')
  assert.equal(model.view().editorDraft, '新输入不能丢')
  reply(same, { ok: false, error: '失败' })
  assert.equal(model.view().pendingMessage, null)
  assert.equal(model.view().draft, '新输入不能丢')
  assert.equal(model.view().editorDraft, '新输入不能丢')

  // 5. 属性测试：按 inputId 精确匹配下的并发/快照先到/切会话/断连/嗜血不变量。
  const rand = seededRand(424242)
  const propA = { ...thread('pa'), status: 'idle', draft: '', turnId: 'init', messages: [{ id: 'm0', inputId: 'init', turnId: 'init', role: 'user', text: 'dup' }] }
  const propB = { ...thread('pb'), status: 'idle', draft: '', messages: [] }
  let blCount = 0, expectedBl = 0, seq = 1, activeId = 'pa'
  const prop = fixture(
    { projects: [project], threads: [propA, propB], providers, followUpMode: 'steer', revision: 1 },
    undefined,
    { onBloodlust: () => { blCount++ } },
  )
  const inflight = []
  for (let step = 0; step < 200; step++) {
    const view = prop.model.view()
    const cur = prop.state.threads.find(t => t.id === activeId)
    assert.equal(view.thread.messages.some(m => m.pending), false)
    if (view.pendingMessage) {
      assert.equal(view.pendingMessage.pending, true)
      const pId = view.pendingMessage.id.slice('pending/'.length)
      assert.equal(cur.messages.some(m => m.role === 'user' && !m.steeredAt && m.inputId === pId), false)
    }
    if (view.pendingFollowUp) {
      const fId = view.pendingFollowUp.id
      assert.equal(cur.followUps?.some(f => f.id === fId) ?? false, false)
      assert.equal(cur.messages.some(m => m.role === 'user' && (m.id === fId || (!m.steeredAt && m.inputId === fId))), false)
    }
    assert.equal(blCount, expectedBl)

    const r = rand()
    if (r < 0.3 && view.ready && !view.busy) {
      const text = rand() < 0.5 ? '/bloodlust' : 'dup'
      prop.model.editDraft(text)
      if (cur.status === 'running') prop.model.action('followUp', rand() < 0.5 ? 'steer' : 'queue')
      else prop.model.action('startTurn')
      const cmd = prop.sent.pop()
      if (cmd && (cmd.type === 'startTurn' || cmd.type === 'followUp')) inflight.push({ cmd, selectionId: activeId, switched: false })
    } else if (r < 0.6 && inflight.length) {
      const entry = inflight.splice(Math.floor(rand() * inflight.length), 1)[0]
      const { cmd } = entry
      const target = prop.state.threads.find(t => t.id === cmd.threadId)
      if (rand() < 0.5) {
        if (cmd.type === 'startTurn') {
          const tid = 'turn-' + seq++
          target.turnId = tid
          target.status = rand() < 0.5 ? 'running' : 'completed'
          target.messages = [...target.messages, { id: 'msg-' + seq++, inputId: cmd.inputId, turnId: tid, role: 'user', text: cmd.draft }]
        } else {
          target.followUps = [...(target.followUps || []), { id: cmd.inputId, text: cmd.draft, state: cmd.mode === 'steer' ? 'steering' : 'queued' }]
        }
        prop.state.revision++
        if (!entry.switched && activeId === cmd.threadId && cmd.draft === '/bloodlust') expectedBl++
        prop.reply(cmd)
      } else {
        prop.reply(cmd, rand() < 0.5 ? { ok: false, error: 'fail' } : { ok: false, cancelled: true })
      }
    } else if (r < 0.75) {
      const nextId = activeId === 'pa' ? 'pb' : 'pa'
      for (const entry of inflight) if (entry.selectionId === activeId) entry.switched = true
      activeId = nextId
      prop.model.select('p', nextId)
    } else if (r < 0.85 && view.ready && inflight.length) {
      const { cmd } = inflight[Math.floor(rand() * inflight.length)]
      const target = prop.state.threads.find(t => t.id === cmd.threadId)
      if (cmd.type === 'startTurn') {
        target.messages = [...target.messages, { id: 'smsg-' + seq++, inputId: rand() < 0.5 ? cmd.inputId : 'other-' + seq++, turnId: 'snap-' + seq++, role: 'user', text: cmd.draft }]
      } else if (rand() < 0.5) {
        target.messages = [...target.messages, { id: cmd.inputId, inputId: target.turnId, turnId: target.turnId, role: 'user', text: cmd.draft, steeredAt: '2026-12-30T00:00:02Z' }]
      } else {
        target.messages = [...target.messages, { id: 'pq-' + seq++, inputId: cmd.inputId, turnId: 'snap-' + seq++, role: 'user', text: cmd.draft }]
      }
      prop.state.revision++
      prop.model.receive({ type: 'update', state: structuredClone(prop.state) })
    } else if (r < 0.92) {
      prop.model.receive({ type: 'disconnected' })
      inflight.length = 0
      assert.equal(prop.model.view().pendingMessage, null)
      assert.equal(prop.model.view().pendingFollowUp, null)
      prop.model.action('snapshot')
      prop.reply(prop.sent.pop())
    } else if (view.ready) {
      prop.model.editDraft('编辑中-' + step)
    }
  }
  assert.equal(blCount, expectedBl)

  const workCss = readFileSync(new URL('../work.css', import.meta.url), 'utf8')
  assert.match(workCss, /\.message\.user\.is-pending/)
  assert.match(workCss, /\.message\.user\.is-pending:has\(\+ \.message\.activity\.work-line\[data-status="running"\]\)::after/)
  assert.match(workCss, /\.follow-up\[data-pending\]/)
  assert.match(workCss, /pending-pulse/)
})

test('workspace.spells 透传五种操作并应用写入快照，断线与错误不污染当前输入', async () => {
  const row = { ...thread('a'), status: 'idle', draft: '' }
  const ctx = fixture({ projects: [project], threads: [row], providers, spells: [], revision: 1 })
  const { model, sent } = ctx
  model.editDraft('保留中的正文')

  const listPromise = model.spells({ action: 'list' })
  const listCmd = take(sent, 'spells', { input: { action: 'list' } })
  model.receive({ requestId: listCmd.requestId, ok: true, data: { spells: [] } })
  assert.deepEqual(await listPromise, { spells: [] })
  assert.equal(model.view().draft, '保留中的正文')

  const saved = { id: 'sp-1', cmd: 'nostale', hint: '过期响应拒签', body: '连续发两次请求并验证后到覆盖。', category: 'guard', revision: 1, uses: 0 }
  const savePromise = model.spells({ action: 'save', spell: { cmd: saved.cmd, hint: saved.hint, body: saved.body, category: saved.category } })
  const saveCmd = take(sent, 'spells')
  ctx.state.revision++
  ctx.state.spells = [{ cmd: saved.cmd, hint: saved.hint }]
  model.receive({ requestId: saveCmd.requestId, ok: true, data: { spells: [saved] }, state: structuredClone(ctx.state) })
  assert.deepEqual(await savePromise, { spells: [saved] })
  assert.deepEqual(model.view().state.spells, [{ cmd: 'nostale', hint: '过期响应拒签' }])
  assert.equal(model.view().draft, '保留中的正文')

  const forgetPromise = model.spells({ action: 'forget', id: 'sp-1', revision: 1 })
  const forgetCmd = take(sent, 'spells')
  ctx.state.revision++
  ctx.state.spells = []
  model.receive({ requestId: forgetCmd.requestId, ok: true, data: { spells: [], undo: { id: 'sp-1', revision: 2 } }, state: structuredClone(ctx.state) })
  assert.deepEqual(await forgetPromise, { spells: [], undo: { id: 'sp-1', revision: 2 } })
  assert.deepEqual(model.view().state.spells, [])

  const restorePromise = model.spells({ action: 'restore', id: 'sp-1', revision: 2 })
  const restoreCmd = take(sent, 'spells')
  ctx.state.revision++
  ctx.state.spells = [{ cmd: saved.cmd, hint: saved.hint }]
  model.receive({ requestId: restoreCmd.requestId, ok: true, data: { spells: [{ ...saved, revision: 3 }] }, state: structuredClone(ctx.state) })
  assert.deepEqual(await restorePromise, { spells: [{ ...saved, revision: 3 }] })
  assert.deepEqual(model.view().state.spells, [{ cmd: 'nostale', hint: '过期响应拒签' }])

  const forgePromise = model.spells({ action: 'forge', threadId: 'a', focus: '只留验证方法', previous: '旧正文' })
  const forgeCmd = take(sent, 'spells')
  assert.deepEqual(forgeCmd.input, { action: 'forge', threadId: 'a', focus: '只留验证方法', previous: '旧正文' })
  model.receive({ requestId: forgeCmd.requestId, ok: true, data: { candidate: { cmd: 'verify-race', hint: '校验抢跑', body: '故意让第一次晚到。', category: 'guard' } } })
  assert.deepEqual(await forgePromise, { candidate: { cmd: 'verify-race', hint: '校验抢跑', body: '故意让第一次晚到。', category: 'guard' } })

  const failPromise = model.spells({ action: 'forget', id: 'sp-1', revision: 1 })
  const failCmd = take(sent, 'spells')
  model.receive({ requestId: failCmd.requestId, ok: false, error: '版本已过期' })
  await assert.rejects(failPromise, /版本已过期/)
  assert.equal(model.view().draft, '保留中的正文')

  const offlinePromise = model.spells({ action: 'list' })
  take(sent, 'spells')
  model.receive({ type: 'disconnected' })
  await assert.rejects(offlinePromise, /断开/)
  await assert.rejects(model.spells({ action: 'list' }), /重新连接/)
})

test('斜杠菜单包含 /spell 与动态自定义咒语，过滤保留名与非法项且补全不自动发送', t => {
  globalThis.__WORK_COMPOSER__ = DESKTOP.work.composer
  const prevDoc = globalThis.document
  function makeNode(tag) {
    return Object.assign(new EventTarget(), {
      tagName: tag.toUpperCase(), id: '', className: '', textContent: '', value: '',
      hidden: false, readOnly: false, selectionStart: 0, selectionEnd: 0, children: [], attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] },
      removeAttribute(k) { delete this.attrs[k] },
      append(...nodes) { this.children.push(...nodes) },
      replaceChildren(...nodes) { this.children = nodes },
      scrollIntoView() {},
      setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end)
        this.selectionStart = this.selectionEnd = start + text.length
      },
    })
  }
  const controls = { modelPicker: makeNode('button'), attach: makeNode('button'), dictate: makeNode('button') }
  globalThis.document = Object.assign(new EventTarget(), {
    documentElement: {}, createElement: makeNode, getElementById: id => controls[id],
  })
  t.after(() => {
    syncLocale({ resolvedLocale: 'zh-CN' })
    delete globalThis.__WORK_COMPOSER__
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  })

  let spells = [
    { cmd: 'nostale', hint: '过期响应一律拒签' },
    { cmd: 'spell', hint: '冒充系统命令' },
    { cmd: 'help', hint: '冒充帮助命令' },
    { cmd: 'attach', hint: '冒充附件命令' },
    { cmd: 'poteto', hint: '冒充土豆姐' },
    { cmd: 'BadName', hint: '大写非法' },
    { cmd: 'has/slash', hint: '含斜杠非法' },
    { cmd: 'a'.repeat(DESKTOP.work.composer.spells.maxNameChars + 1), hint: '超长非法' },
    { cmd: 'nostale', hint: '重复应去重' },
  ]
  const editor = makeNode('textarea'), menuEl = makeNode('div')
  menuEl.hidden = true
  const draftEditor = () => ({
    selection: () => ({ start: editor.selectionStart, end: editor.selectionEnd }),
    replace(text, start, end) {
      editor.setRangeText(text, start, end, 'end')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    },
  })
  const menu = createComposerMenu({
    editor, menu: menuEl, attachments: null, voice: null,
    workspace: { view: () => ({ project: { id: 'p' }, thread: { provider: 'api.00000000-0000-0000-0000-000000000001' }, state: { spells } }) },
    add() {}, citeIssue() {}, notice() {}, newSession() {}, draftEditor,
  })
  editor.addEventListener('input', () => menu.update())
  const set = (value, pos = value.length) => {
    editor.value = value
    editor.selectionStart = editor.selectionEnd = pos
    menu.update()
  }
  const enter = () => {
    const ev = new Event('keydown', { cancelable: true })
    Object.assign(ev, { key: 'Enter', code: 'Enter', keyCode: 13 })
    editor.dispatchEvent(ev)
    return ev.defaultPrevented
  }
  const labels = () => menuEl.hidden ? [] : menuEl.children.map(row => row.children.map(c => c.textContent))

  set('/')
  assert.ok(labels().some(([name, hint]) => name === '/spell' && hint === '方才这一招，落笔成令！'))
  assert.deepEqual(labels().filter(([name]) => name === '/nostale'), [['/nostale', '过期响应一律拒签']])
  assert.equal(labels().some(([name]) => name === '/help' || name === '/attach' || name === '/BadName' || name === '/has/slash'), false)
  assert.equal(labels().filter(([name]) => name === '/poteto').length, 1)

  set('/sp')
  assert.deepEqual(labels(), [['/spell', '方才这一招，落笔成令！']])
  syncLocale({ resolvedLocale: 'en' })
  menu.update()
  assert.deepEqual(labels(), [['/spell', 'Turn that move into a slash spell!']])
  syncLocale({ resolvedLocale: 'zh-CN' })
  menu.update()
  assert.deepEqual(labels(), [['/spell', '方才这一招，落笔成令！']])
  assert.equal(enter(), true)
  assert.equal(editor.value, '/spell ')
  assert.equal(menuEl.hidden, true)
  assert.equal(enter(), false)

  set('/no')
  assert.deepEqual(labels(), [['/nostale', '过期响应一律拒签']])
  assert.equal(enter(), true)
  assert.equal(editor.value, '/nostale ')
  assert.equal(menuEl.hidden, true)
  assert.equal(enter(), false)

  // 光标位于已有空白前补全不重复插空格
  set('/nostale 检查', '/nostale'.length)
  assert.equal(enter(), true)
  assert.equal(editor.value, '/nostale 检查')
  assert.equal(menuEl.hidden, true)

  // 正文中、换行后、相似前缀、路径和参数后不弹菜单
  for (const bad of ['/nostalex', '/nostale/path', '正文 /nostale', '第一行\n/nostale', '/nostale 附文', '/spellbook', '正文 /spell']) {
    set(bad)
    assert.deepEqual(labels(), [], bad)
  }

  // state.spells 更新后无需重建菜单即可生效
  spells = [{ cmd: 'quickcheck', hint: '先跑快检' }]
  set('/no')
  assert.deepEqual(labels(), [])
  set('/qu')
  assert.deepEqual(labels(), [['/quickcheck', '先跑快检']])
})

test('提交 /spell 精确拦截并打开铸咒台，保护附件引用、超长关注点、编辑排队、异步竞态与自定义咒语直发', async t => {
  const prevDoc = globalThis.document, prevWin = globalThis.window
  function makeNode(tag, id = '') {
    const classes = new Set()
    const node = Object.assign(new EventTarget(), {
      tagName: tag.toUpperCase(), id, className: '', textContent: '', value: '', placeholder: '',
      hidden: false, disabled: false, readOnly: false, maxLength: 32768,
      selectionStart: 0, selectionEnd: 0, children: [], attrs: {}, dataset: {},
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (n, force) => force === undefined ? (classes.has(n) ? (classes.delete(n), false) : (classes.add(n), true)) : (force ? classes.add(n) : classes.delete(n), !!force),
        contains: n => classes.has(n),
      },
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] },
      removeAttribute(k) { delete this.attrs[k] },
      append(...nodes) { this.children.push(...nodes) },
      before() {},
      replaceChildren(...nodes) { this.children = nodes },
      querySelector() { return makeNode('strong') },
      focus() {},
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
      scrollIntoView() {},
      setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end)
        this.selectionStart = this.selectionEnd = start + text.length
      },
    })
    return node
  }
  const nodes = Object.fromEntries([
    'draft', 'attachedFiles', 'send', 'attach', 'dictate', 'composerNotice',
    'replyBanner', 'cancelReply', 'replySource', 'draftBox', 'composerMenu',
    'citationComment', 'followUps', 'modelPicker',
  ].map(id => [id, makeNode(id === 'draft' ? 'textarea' : 'div', id)]))
  nodes.send.querySelector = () => ({ setAttribute() {}, cloneNode: () => ({ querySelector: () => ({ setAttribute() {} }) }) })
  nodes.draft.maxLength = DESKTOP.work.maxDraftChars
  nodes.citationComment.hidden = true
  nodes.composerMenu.hidden = true
  const doc = Object.assign(new EventTarget(), {
    documentElement: { style: {} },
    createElement: tag => makeNode(tag),
    getElementById: id => nodes[id] || null,
    querySelector: () => null,
  })
  const speechRequests = []
  nodes.voiceLevel = { getContext: () => null }
  nodes.dictate.querySelector = () => null
  const win = new EventTarget()
  win.webkit = { messageHandlers: { workDictation: { async postMessage(msg) { speechRequests.push(msg) } } } }
  globalThis.document = doc
  globalThis.window = win
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  })

  const bundle = (await build({
    stdin: {
      contents: "export { createComposer } from './composer.ts'\nexport { createFollowUpControls } from './follow-ups.ts'\n",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'spell-composer-test.js',
    },
    platform: 'node', format: 'cjs', bundle: true, write: false,
    plugins: [{
      name: 'stub-issue-content',
      setup(build) {
        build.onResolve({ filter: /issue-content\.tsx$/ }, () => ({ path: 'issue-content', namespace: 'stub' }))
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const issueSources = () => ({}); export const mountIssueReference = () => () => {};', loader: 'js' }))
        build.onResolve({ filter: /citation-editor\.ts$/ }, () => ({ path: 'citation-editor', namespace: 'cite' }))
        build.onLoad({ filter: /.*/, namespace: 'cite' }, () => ({ contents: `
          export function citationEditor(editor) {
            return {
              invalid: false,
              focus() {},
              replace(text, start, end) {
                editor.setRangeText(text, start, end)
                editor.dispatchEvent(new Event('input'))
                return true
              },
              selection: () => ({ start: editor.selectionStart, end: editor.selectionEnd }),
              flush: () => true,
              sync() {},
              insert: () => false,
            }
          }
        `, loader: 'js' }))
      },
    }],
    define: { __WORK_COMPOSER__: JSON.stringify(DESKTOP.work.composer) },
  })).outputFiles[0].text
  const mod = { exports: {} }
  const req = createRequire(import.meta.url)
  vm.runInNewContext(bundle, {
    module: mod, exports: mod.exports, require: req,
    document: doc, window: win, process: { env: { NODE_ENV: 'test' } },
    globalThis: { ...globalThis, __WORK_COMPOSER__: DESKTOP.work.composer },
    matchMedia: () => ({ matches: false }), Event, EventTarget, TextEncoder, TextDecoder, URL,
    setTimeout: (...args) => globalThis.setTimeout(...args), clearTimeout: (...args) => globalThis.clearTimeout(...args), queueMicrotask, crypto,
  })
  const { createComposer, createFollowUpControls } = mod.exports

  let activeThread = { id: 't1', provider: 'codex', status: 'idle', messages: [], followUps: [] }
  let draftValue = '', editorDraftOverride = null, running = false, followUpMode = null, editing = null, busy = false, composing = false
  const actions = [], opened = []
  let openImpl = focus => { opened.push(focus) }
  const workspace = {
    editDraft(next) {
      draftValue = next
      if (editorDraftOverride !== null) editorDraftOverride = next
    },
    action(type, value) { actions.push({ type, value, draft: draftValue }) },
    view: () => ({
      ready: true, busy, running, editing, disconnected: false, sending: editorDraftOverride !== null,
      project: { id: 'p1' }, thread: activeThread,
      state: { followUpMode, spells: [{ cmd: 'nostale', hint: '过期响应拒签' }] },
      draft: draftValue,
      editorDraft: editorDraftOverride ?? draftValue,
      canSend: !busy && Boolean(editing || !running || followUpMode) && Boolean((editorDraftOverride ?? draftValue).trim()),
    }),
  }
  const followUps = createFollowUpControls(workspace, () => composing, () => {}, () => ({ start: 0, end: 0 }))
  const composer = createComposer(workspace, {
    refresh() {}, fit() {}, submit: followUps.submit, newSession() {}, reveal() {},
    openSpell: focus => openImpl(focus),
  })
  const syncView = (text = draftValue) => {
    draftValue = text
    nodes.draft.value = text.split('\x1efish-files:')[0]
    const len = nodes.draft.value.length
    nodes.draft.setSelectionRange(Math.min(nodes.draft.selectionStart ?? len, len), Math.min(nodes.draft.selectionEnd ?? len, len))
    const v = workspace.view()
    const ctrl = v.editorDraft === v.draft ? v : { ...v, draft: v.editorDraft }
    followUps.render(ctrl)
    composer.render(ctrl)
  }

  await t.test('听写停止后手动发送只提交一次，并清除本次听写提示', async () => {
    nodes.draft.addEventListener('input', event => composer.input(event))
    for (const [phase, preview, result, expected] of [
      ['cancelled', '保留原文', '', '保留原文'],
      ['error', '保留原文', '识别中断', '保留原文'],
      ['final', '保留原文', '', '保留原文'],
      ['final', '在工作台的对话也是重复的', '在工作台对话也是重复的', '在工作台对话也是重复的'],
      ['final', '点了停止然后发送', '点了停止，然后再点发送。', '点了停止，然后再点发送。'],
    ]) {
      syncView('')
      nodes.dictate.onclick()
      const { id } = speechRequests.at(-1)
      await win.workSpeechEvent({ id, phase: 'recording' })
      await win.workSpeechEvent({ id, phase: 'partial', text: preview })
      assert.equal(nodes.draft.value, preview)
      assert.equal(draftValue, '')
      nodes.dictate.onclick()
      assert.equal(speechRequests.at(-1).action, 'stop')
      await win.workSpeechEvent({ id, phase, text: result })
      await win.workSpeechEvent({ id, phase: 'final', text: preview })
      assert.equal(nodes.draft.value, expected)
      assert.equal(nodes.composerNotice.hidden, phase !== 'error')
      assert.equal(actions.length, 0)
      composer.submit(false)
      assert.equal(nodes.composerNotice.hidden, true)
      assert.deepEqual(JSON.parse(JSON.stringify(actions.pop())), { type: 'startTurn', draft: expected })
      await win.workSpeechEvent({ id, phase: 'error', text: '迟到的回包' })
      assert.equal(nodes.composerNotice.textContent, '')
      assert.equal(actions.length, 0)
    }
  })

  await t.test('多段听写停止后空末段仅保留并提交一次，异常或未确认预览不自动发', async () => {
    syncView('')
    nodes.dictate.onclick()
    const { id } = speechRequests.at(-1)
    await win.workSpeechEvent({ id, phase: 'recording' })
    await win.workSpeechEvent({ id, phase: 'segment', text: '第一段。' })
    assert.equal(nodes.draft.value, '第一段。')
    assert.equal(draftValue, '第一段。')
    await win.workSpeechEvent({ id, phase: 'partial', text: '第二段预览' })
    assert.equal(nodes.draft.value, '第一段。第二段预览')
    assert.equal(draftValue, '第一段。')
    await win.workSpeechEvent({ id, phase: 'segment', text: '' })
    assert.equal(nodes.draft.value, '第一段。第二段预览')
    assert.equal(draftValue, '第一段。第二段预览')
    assert.equal(actions.length, 0)
    composer.submit(false)
    assert.equal(speechRequests.at(-1).action, 'stop')
    assert.equal(actions.length, 0)
    await win.workSpeechEvent({ id, phase: 'final', text: '' })
    await win.workSpeechEvent({ id, phase: 'final', text: '迟到' })
    assert.deepEqual(JSON.parse(JSON.stringify(actions.pop())), { type: 'startTurn', draft: '第一段。\n第二段预览' })
    assert.equal(actions.length, 0)

    // 已有 segment 后若仍有未确认 partial 且收到空 final，保留文字但不自动发送
    syncView('')
    nodes.dictate.onclick()
    const id2 = speechRequests.at(-1).id
    await win.workSpeechEvent({ id: id2, phase: 'recording' })
    await win.workSpeechEvent({ id: id2, phase: 'segment', text: '前段。' })
    await win.workSpeechEvent({ id: id2, phase: 'partial', text: '待确认' })
    composer.submit(false)
    await win.workSpeechEvent({ id: id2, phase: 'final', text: '' })
    assert.equal(nodes.draft.value, '前段。\n待确认')
    assert.equal(draftValue, '前段。\n待确认')
    assert.equal(actions.length, 0)
    assert.match(nodes.composerNotice.textContent, /未发送/)
    composer.submit(false)
    assert.deepEqual(JSON.parse(JSON.stringify(actions.pop())), { type: 'startTurn', draft: '前段。\n待确认' })
    assert.equal(actions.length, 0)
  })

  await t.test('听写停止后仅按中文句号分行，停顿不换行，over 作为普通文本不自动发送', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    assert.equal(DESKTOP.work.composer.segmentPauseMs, 1200)
    assert.equal('paragraphPauseMs' in DESKTOP.work.composer, false)
    assert.equal('dictationSendCommand' in DESKTOP.work.composer, false)

    // 停顿不换行、over/OVER 不触发停录或发送，直接发送时一次性按中文句号分行并提交一次
    syncView('')
    const stopCount = speechRequests.filter(r => r.action === 'stop').length
    nodes.dictate.onclick()
    const id = speechRequests.at(-1).id
    await win.workSpeechEvent({ id, phase: 'recording' })
    await win.workSpeechEvent({ id, phase: 'segment', text: '第一段。' })
    t.mock.timers.tick(60_000)
    await win.workSpeechEvent({ id, phase: 'partial', text: '第二段over' })
    assert.equal(nodes.draft.value, '第一段。第二段over')
    await win.workSpeechEvent({ id, phase: 'segment', text: '第二段over' })
    await win.workSpeechEvent({ id, phase: 'segment', text: 'OVER！' })
    assert.equal(nodes.draft.value, '第一段。第二段over OVER！')
    assert.equal(speechRequests.filter(r => r.action === 'stop').length, stopCount)
    assert.equal(actions.length, 0)
    composer.submit(false)
    assert.equal(speechRequests.at(-1).action, 'stop')
    await win.workSpeechEvent({ id, phase: 'final', text: '第三段。' })
    await win.workSpeechEvent({ id, phase: 'final', text: '迟到' })
    assert.equal(nodes.draft.value, '第一段。\n第二段over OVER！第三段。')
    assert.equal(draftValue, '第一段。\n第二段over OVER！第三段。')
    assert.deepEqual(JSON.parse(JSON.stringify(actions.pop())), { type: 'startTurn', draft: '第一段。\n第二段over OVER！第三段。' })
    assert.equal(actions.length, 0)

    // 点击停止收到空末段时仅整理本次听写范围，保留选区外文字与已有句号
    syncView('前。后。')
    nodes.draft.setSelectionRange(2, 2)
    nodes.dictate.onclick()
    const id2 = speechRequests.at(-1).id
    await win.workSpeechEvent({ id: id2, phase: 'recording' })
    await win.workSpeechEvent({ id: id2, phase: 'segment', text: '第一句。' })
    await win.workSpeechEvent({ id: id2, phase: 'segment', text: '第二句。' })
    nodes.dictate.onclick()
    assert.equal(speechRequests.at(-1).action, 'stop')
    await win.workSpeechEvent({ id: id2, phase: 'final', text: '' })
    assert.equal(nodes.draft.value, '前。第一句。\n第二句。后。')
    assert.equal(draftValue, '前。第一句。\n第二句。后。')
    assert.equal(actions.length, 0)
    composer.submit(false)
    assert.deepEqual(JSON.parse(JSON.stringify(actions.pop())), { type: 'startTurn', draft: '前。第一句。\n第二句。后。' })
    assert.equal(actions.length, 0)

    // 仅可见临时稿回退在 final 时也按句号分行，但保留未发送提示
    syncView('')
    nodes.dictate.onclick()
    const id3 = speechRequests.at(-1).id
    await win.workSpeechEvent({ id: id3, phase: 'recording' })
    await win.workSpeechEvent({ id: id3, phase: 'segment', text: '甲。' })
    await win.workSpeechEvent({ id: id3, phase: 'partial', text: '乙。丙。' })
    composer.submit(false)
    await win.workSpeechEvent({ id: id3, phase: 'final', text: '' })
    assert.equal(nodes.draft.value, '甲。\n乙。\n丙。')
    assert.equal(draftValue, '甲。\n乙。\n丙。')
    assert.equal(actions.length, 0)
    assert.match(nodes.composerNotice.textContent, /未发送/)
  })

  // 1) 裸 /spell 与带关注点均拦截并清空输入，零 startTurn/followUp
  for (const [input, expectedFocus] of [
    ['/spell', ''],
    ['  /spell  ', ''],
    ['/spell 只留验证旧请求抢跑的方法  ', '只留验证旧请求抢跑的方法'],
    ['/spell\n  保留缩进\n第二行  ', '  保留缩进\n第二行'],
  ]) {
    syncView(input)
    composer.submit(false)
    assert.equal(opened.at(-1), expectedFocus)
    assert.equal(draftValue, '')
    assert.equal(actions.length, 0)
  }

  // 2) 运行中且 followUpMode 关闭时，/spell 仍可见可点并正常打开铸咒台
  running = true
  followUpMode = null
  syncView('/spell')
  assert.equal(nodes.send.hidden, false)
  assert.equal(nodes.send.disabled, false)
  composer.submit(false)
  assert.equal(opened.at(-1), '')
  assert.equal(draftValue, '')
  assert.equal(actions.length, 0)

  // 3) 直接调用 followUps.submit('/spell') 也不发 turn
  syncView('/spell 关注点')
  followUps.submit(false)
  assert.equal(actions.length, 0)
  assert.equal(draftValue, '/spell 关注点')

  // 4) 编辑已有排队消息时不拦截
  editing = { id: 'q1', state: 'queued', text: '/spell 保留' }
  followUpMode = 'queue'
  syncView('/spell 保留')
  composer.submit(false)
  assert.deepEqual(JSON.parse(JSON.stringify(actions.pop())), { type: 'manageFollowUp', value: { id: 'q1', action: 'update' }, draft: '/spell 保留' })
  assert.equal(opened.length, 5)
  editing = null
  running = false

  // 5) 携带附件、引用、议题时明确提示并保留输入，#send 可点击触发提示
  const withExtras = [
    encodeDraft('/spell', [{ path: '/tmp/a.txt', kind: 'file' }]),
    encodeDraft('/spell 重点', [], { messageId: 'm1', text: '旧回答', agents: [] }),
    encodeDraft('/spell \uFFFC', [], null, [{
      offset: 7,
      citation: { version: 1, messageId: 'm1', threadId: 't1', text: 'x', prefix: '', suffix: '', start: 0, end: 1, comment: '' },
    }]),
    encodeDraft('/spell', [], null, null, { id: 1, title: '议题' }),
  ]
  for (const encoded of withExtras) {
    syncView(encoded)
    assert.equal(nodes.send.disabled, false)
    composer.submit(false)
    assert.match(nodes.composerNotice.textContent, /附件|引用|议题/)
    assert.equal(draftValue, encoded)
    assert.equal(actions.length, 0)
    assert.equal(opened.length, 5)
  }

  // 6) 关注点按 Unicode 码点校验（256 个 emoji 允许，257 个拒绝并保留输入）
  const emoji256 = '🐟'.repeat(DESKTOP.work.composer.spells.maxFocusChars)
  syncView('/spell ' + emoji256)
  composer.submit(false)
  assert.equal(opened.at(-1), emoji256)
  assert.equal(draftValue, '')

  const emoji257 = '/spell ' + '🐟'.repeat(DESKTOP.work.composer.spells.maxFocusChars + 1)
  syncView(emoji257)
  composer.submit(false)
  assert.match(nodes.composerNotice.textContent, /256/)
  assert.equal(draftValue, emoji257)

  // 7) openSpell 失败/返回 false/{ ok: false, error }/抛错时保留输入
  openImpl = () => false
  syncView('/spell 保留')
  composer.submit(false)
  assert.match(nodes.composerNotice.textContent, /暂不可用/)
  assert.equal(draftValue, '/spell 保留')

  openImpl = () => ({ ok: false, error: '当前会话还没有对话记录' })
  syncView('/spell 空历史')
  composer.submit(false)
  assert.match(nodes.composerNotice.textContent, /还没有对话记录/)
  assert.equal(draftValue, '/spell 空历史')

  openImpl = () => { throw new Error('铸咒台忙') }
  syncView('/spell 保留2')
  composer.submit(false)
  assert.match(nodes.composerNotice.textContent, /铸咒台忙/)
  assert.equal(draftValue, '/spell 保留2')

  // 8) 异步 openSpell 返回期间修改输入或切会话，不得误清在途新输入或串台
  let resolveOpen
  openImpl = () => new Promise(resolve => { resolveOpen = resolve })
  syncView('/spell 异步1')
  composer.submit(false)
  syncView('用户新输入')
  resolveOpen(true)
  await Promise.resolve()
  assert.equal(draftValue, '用户新输入')

  syncView('/spell 异步2')
  composer.submit(false)
  activeThread = { ...activeThread, id: 't2' }
  resolveOpen(true)
  await Promise.resolve()
  assert.equal(draftValue, '/spell 异步2')

  // 9) 在途 sending 不阻断对 editorDraft 的判断，且不误清未提交草稿
  activeThread = { ...activeThread, id: 't1' }
  openImpl = focus => { opened.push(focus) }
  draftValue = '发送中的上一条'
  editorDraftOverride = '/spell 新关注点'
  nodes.draft.value = '/spell 新关注点'
  composer.submit(false)
  assert.equal(opened.at(-1), '新关注点')
  assert.equal(editorDraftOverride, '')
  editorDraftOverride = null

  // 10) 自定义咒语与非开头/大写/相似前缀均保留原文普通发送
  for (const raw of ['/nostale 检查切会话', '/SPELL', '/spellbook', '/spell/path', '正文 /spell', '第一行\n/spell']) {
    syncView(raw)
    composer.submit(false)
    assert.deepEqual(JSON.parse(JSON.stringify(actions.pop())), { type: 'startTurn', draft: raw })
  }

  // 11) IME 组合期间不发送也不打开铸咒台
  composing = true
  syncView('/spell')
  followUps.submit(false)
  assert.equal(actions.length, 0)
  composing = false
})

test('生成式属性回归：/spell 判定与 parseSpellCommand 严格等价，且随机操作序列不误发、不串台、无补全循环', async t => {
  const { decodeDraft } = await import('../../../work/algorithms/composer.ts')
  const { parseSpellCommand } = await import('../../../work/algorithms/spells.ts')
  const prevDoc = globalThis.document, prevWin = globalThis.window
  function makeNode(tag, id = '') {
    const classes = new Set()
    return Object.assign(new EventTarget(), {
      tagName: tag.toUpperCase(), id, className: '', textContent: '', value: '', placeholder: '',
      hidden: true, disabled: false, readOnly: false, maxLength: 32768,
      selectionStart: 0, selectionEnd: 0, children: [], attrs: {}, dataset: {},
      classList: {
        add: (...xs) => xs.forEach(x => classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        toggle: (x, f) => f === undefined ? (classes.has(x) ? (classes.delete(x), false) : (classes.add(x), true)) : (f ? classes.add(x) : classes.delete(x), !!f),
        contains: x => classes.has(x),
      },
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return this.attrs[k] },
      removeAttribute(k) { delete this.attrs[k] },
      append(...xs) { this.children.push(...xs) },
      before() {},
      replaceChildren(...xs) { this.children = xs },
      querySelector() { return makeNode('strong') },
      focus() {},
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
      scrollIntoView() {},
      setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end)
        this.selectionStart = this.selectionEnd = start + text.length
      },
    })
  }
  const nodes = Object.fromEntries([
    'draft', 'attachedFiles', 'send', 'attach', 'dictate', 'composerNotice',
    'replyBanner', 'cancelReply', 'replySource', 'draftBox', 'composerMenu',
    'citationComment', 'followUps', 'modelPicker',
  ].map(id => [id, makeNode(id === 'draft' ? 'textarea' : 'div', id)]))
  nodes.send.querySelector = () => ({ setAttribute() {}, cloneNode: () => ({ querySelector: () => ({ setAttribute() {} }) }) })
  nodes.draft.maxLength = DESKTOP.work.maxDraftChars
  nodes.citationComment.hidden = true
  const doc = Object.assign(new EventTarget(), {
    documentElement: { style: {} },
    createElement: tag => makeNode(tag),
    getElementById: id => nodes[id] || null,
    querySelector: () => null,
  })
  const win = new EventTarget()
  globalThis.document = doc
  globalThis.window = win
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  })

  const bundle = (await build({
    stdin: {
      contents: [
        "export { createComposer } from './composer.ts'",
        "export { createComposerMenu, isSpellDraft, isSpellText } from './composer-menu.ts'",
        "export { createFollowUpControls } from './follow-ups.ts'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'spell-prop-test.js',
    },
    platform: 'node', format: 'cjs', bundle: true, write: false,
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /issue-content\.tsx$/ }, () => ({ path: 'ic', namespace: 's' }))
        b.onLoad({ filter: /.*/, namespace: 's' }, () => ({ contents: 'export const issueSources = () => ({}); export const mountIssueReference = () => () => {};', loader: 'js' }))
        b.onResolve({ filter: /citation-editor\.ts$/ }, () => ({ path: 'ce', namespace: 'c' }))
        b.onLoad({ filter: /.*/, namespace: 'c' }, () => ({
          contents: 'export function citationEditor(editor) { return { invalid: false, focus() {}, selection: () => ({ start: editor.selectionStart, end: editor.selectionEnd }), flush: () => true, sync() {}, insert: () => false } }',
          loader: 'js',
        }))
      },
    }],
    define: { __WORK_COMPOSER__: JSON.stringify(DESKTOP.work.composer) },
  })).outputFiles[0].text
  const mod = { exports: {} }
  vm.runInNewContext(bundle, {
    module: mod, exports: mod.exports, require: createRequire(import.meta.url),
    document: doc, window: win, process: { env: { NODE_ENV: 'test' } },
    globalThis: { ...globalThis, __WORK_COMPOSER__: DESKTOP.work.composer },
    Event, EventTarget, TextEncoder, TextDecoder, URL, setTimeout, clearTimeout, queueMicrotask, crypto,
  })
  const { createComposer, createComposerMenu, createFollowUpControls, isSpellDraft, isSpellText } = mod.exports

  // 确定性伪随机生成器（可复现）
  let seed = 0x5eed1234
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
  const pick = arr => arr[Math.floor(rand() * arr.length)]

  // 1) 属性等价：isSpellDraft / isSpellText 与 parseSpellCommand(decodeDraft(s).text) 严格一致
  const leads = ['', ' ', '\t\n', '\r\n', '\u00a0', '\u3000', '\u2028', '正文 ', '第一行\n']
  const heads = ['/spell', '/SPELL', '/spellbook', '/spell/path', '/spellx', '/poteto', '/bloodlust', '/nostale', '/review', 'hello', 'a@b', '/compact']
  const tails = ['', ' ', ' 关注点', '\n  缩进', '\x00', '\x1ebad', '\x1efish-files:invalid', '\x1e\x1efish-files:[{"path":"/tmp/a","kind":"file"}]']
  for (let i = 0; i < 600; i++) {
    let raw = pick(leads) + pick(heads) + pick(tails)
    const kind = pick(['file', 'reply', 'issue', 'raw', 'raw'])
    if (kind === 'file') raw = encodeDraft(raw.replaceAll('\x1e', ''), [{ path: '/tmp/f.txt', kind: 'file' }])
    else if (kind === 'reply') raw = encodeDraft(raw.replaceAll('\x1e', ''), [], { messageId: 'm1', text: '旧答复', agents: [] })
    else if (kind === 'issue') raw = encodeDraft(raw.replaceAll('\x1e', ''), [], null, null, { id: 3, title: '议题' })
    const decoded = decodeDraft(raw)
    const oracle = parseSpellCommand(decoded.text)?.cmd === 'spell'
    assert.equal(isSpellDraft(raw), oracle, `isSpellDraft mismatch on ${JSON.stringify(raw)}`)
    assert.equal(isSpellText(decoded.text), oracle, `isSpellText mismatch on ${JSON.stringify(decoded.text)}`)
  }

  // 2) 生成式操作序列：随机组合输入、切换会话、编辑排队、附件引用、同步/异步 openSpell 与 Tab/Enter 补全
  let threadId = 't1', draft = '', running = false, editing = null, followUpMode = 'steer', composing = false
  let spells = [{ cmd: 'nostale', hint: '过期拒签' }, { cmd: 'rootcause', hint: '查根因' }]
  const actions = [], pendingOpen = [], opens = []
  let openMode = 'syncTrue'
  const workspace = {
    editDraft(next) { draft = next },
    action(type, value) { actions.push({ type, value, draft, threadId }) },
    view: () => ({
      ready: true, busy: false, running, editing, disconnected: false, sending: false,
      project: { id: 'p1' }, thread: { id: threadId, provider: 'codex', status: running ? 'running' : 'idle', messages: [], followUps: [] },
      state: { followUpMode, spells },
      draft, editorDraft: draft,
      canSend: Boolean(editing || !running || followUpMode) && Boolean(draft.trim()),
    }),
  }
  const editor = nodes.draft, menuEl = nodes.composerMenu
  const menu = createComposerMenu({
    editor, menu: menuEl, attachments: null, voice: null, workspace,
    add() {}, citeIssue() {}, notice() {}, newSession() {},
    draftEditor: () => ({
      selection: () => ({ start: editor.selectionStart, end: editor.selectionEnd }),
      replace(text, start, end) {
        editor.setRangeText(text, start, end, 'end')
        editor.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      },
    }),
  })
  editor.addEventListener('input', () => menu.update())
  const followUps = createFollowUpControls(workspace, () => composing, () => {}, () => ({ start: 0, end: 0 }))
  const composer = createComposer(workspace, {
    refresh() {}, fit() {}, submit: followUps.submit, newSession() {}, reveal() {},
    openSpell(focus) {
      opens.push({ focus, threadId })
      if (openMode === 'syncFalse') return false
      if (openMode === 'throw') throw new Error('boom')
      if (openMode === 'async') {
        let resolve
        const p = new Promise(r => { resolve = r })
        pendingOpen.push({ resolve, threadId, draft })
        return p
      }
      return true
    },
  })
  const sync = next => {
    draft = next
    editor.value = next.split('\x1efish-files:')[0]
    editor.selectionStart = editor.selectionEnd = editor.value.length
    const v = workspace.view()
    followUps.render(v)
    composer.render(v)
  }

  for (let step = 0; step < 300; step++) {
    const r = rand()
    if (r < 0.25) {
      // 提交随机草稿
      const hasExtra = rand() < 0.3
      let base = pick(['/spell', '/spell 聚焦方法', '/nostale 附文', '/poteto 加速', '/bloodlust 立即执行', '普通消息', '/SPELL'])
      if (hasExtra) base = encodeDraft(base, [{ path: '/tmp/a.txt', kind: 'file' }])
      editing = rand() < 0.2 ? { id: 'q1', state: 'queued', text: base } : null
      running = rand() < 0.5
      followUpMode = pick([null, 'steer', 'queue'])
      composing = rand() < 0.1
      openMode = pick(['syncTrue', 'syncFalse', 'throw', 'async'])
      sync(base)
      const prevActions = actions.length, prevOpens = opens.length
      composer.submit(false)
      const isSpell = isSpellDraft(base)
      if (!editing && isSpell) {
        // I1: /spell 永不产生 startTurn / followUp
        assert.equal(actions.length, prevActions, `step ${step}: /spell leaked into turn`)
        if (hasExtra) {
          // I5: 含附件/引用/议题时不调用 openSpell 且保留输入
          assert.equal(opens.length, prevOpens, `step ${step}: /spell with extra opened dialog`)
          assert.equal(draft, base, `step ${step}: /spell with extra cleared draft`)
        } else if (openMode === 'syncFalse' || openMode === 'throw') {
          assert.equal(draft, base, `step ${step}: failed openSpell cleared draft`)
        }
      } else if (editing && !composing && actions.length > prevActions) {
        // I2: 编辑排队消息走 update 且不触发 openSpell
        assert.equal(actions.at(-1).type, 'manageFollowUp')
        assert.equal(opens.length, prevOpens)
      } else if (!editing && !isSpell && !composing && actions.length > prevActions) {
        // I6: 非 /spell 保留原文直发
        assert.ok(['startTurn', 'followUp'].includes(actions.at(-1).type))
        assert.equal(actions.at(-1).draft, base)
      }
      if (!editing && isSpell) {
        // 兜底：直接调 followUps.submit 也不得发 turn
        followUps.submit(false)
        assert.equal(actions.length, prevActions)
      }
    } else if (r < 0.45 && pendingOpen.length) {
      // I3: 异步 openSpell 返回前可能已切会话或改草稿，不得误清
      const item = pendingOpen.shift()
      const guard = (rand() < 0.5)
      if (guard) {
        if (rand() < 0.5) threadId = threadId === 't1' ? 't2' : 't1'
        else sync('后续新输入-' + step)
      }
      const snapshotThread = threadId, snapshotDraft = draft
      item.resolve(rand() < 0.7)
      await Promise.resolve()
      if (snapshotThread !== item.threadId || snapshotDraft !== item.draft) {
        assert.equal(draft, snapshotDraft, `step ${step}: stale async openSpell wiped different draft/thread`)
      }
    } else if (r < 0.75) {
      // I4: Tab/Enter 补全任何命令均关闭菜单且下一次 Enter 不死循环
      const prefix = pick(['/com', '/po', '/bl', '/sp', '/no', '/ro', '/'])
      sync(prefix)
      menu.update()
      if (!menuEl.hidden) {
        const key = rand() < 0.5 ? 'Enter' : 'Tab'
        const ev1 = new Event('keydown', { cancelable: true })
        Object.assign(ev1, { key, code: key, keyCode: key === 'Enter' ? 13 : 9 })
        editor.dispatchEvent(ev1)
        assert.equal(ev1.defaultPrevented, true)
        assert.equal(menuEl.hidden, true, `step ${step}: menu reopened after ${key} on ${prefix}`)
        const ev2 = new Event('keydown', { cancelable: true })
        Object.assign(ev2, { key: 'Enter', code: 'Enter', keyCode: 13 })
        editor.dispatchEvent(ev2)
        assert.equal(ev2.defaultPrevented, false, `step ${step}: Enter loop after ${prefix}`)
      }
    } else {
      // 动态变更 state.spells，确保不崩溃且立即生效
      spells = rand() < 0.3 ? [] : [
        { cmd: 'nostale', hint: '更新提示-' + step },
        { cmd: 'spell-' + (step % 5), hint: '自定义' },
        { cmd: 'review', hint: '保留名应忽略' },
      ]
      sync('/review')
      menu.update()
      assert.equal(menuEl.hidden, true)
    }
  }
})

test('对话内 /spell 状态机：前置校验、草稿冲突保护、重炼 previous 与乱序/切会话/保存隔离', async () => {
  const mod = await import('../algorithms/spell-forge-inline.ts')
  const { validateSpellDraft, countSpellChars, normalizeCategory, normalizeCmdInput } = await import('../spellbook-rules.ts')
  const limits = DESKTOP.work.composer.spells
  const helpers = {
    countChars: countSpellChars,
    normalizeCmd: normalizeCmdInput,
    normalizeCategory,
    validateDraft: validateSpellDraft,
  }

  // 1) 空历史 / 草稿 / 未就绪 / 断线不可启动
  assert.deepEqual(mod.canStartInlineSpell({ ready: false, thread: { id: 't1', messages: [{ id: 'm1' }] } }, true), { ok: false, reason: 'unavailable' })
  assert.deepEqual(mod.canStartInlineSpell({ ready: true, disconnected: true, thread: { id: 't1', messages: [{ id: 'm1' }] } }, true), { ok: false, reason: 'unavailable' })
  assert.deepEqual(mod.canStartInlineSpell({ ready: true, thread: { id: 't1', messages: [{ id: 'm1' }] } }, false), { ok: false, reason: 'unavailable' })
  assert.deepEqual(mod.canStartInlineSpell({ ready: true, thread: { id: 't1', isDraft: true, messages: [{ id: 'm1' }] } }, true), { ok: false, reason: 'noHistory' })
  assert.deepEqual(mod.canStartInlineSpell({ ready: true, thread: { id: 't1', messages: [] } }, true), { ok: false, reason: 'noHistory' })
  assert.deepEqual(mod.canStartInlineSpell({ ready: true, thread: { id: 't1', title: '调试', messages: [], historyTruncated: true } }, true), { ok: true, threadId: 't1', title: '调试' })

  // 2) 创建 -> 成功 -> 修改草稿 -> 冲突保护
  const entry = mod.createInlineSpellEntry('sf-1', 't1', '  保留缩进\n第二行  ', '调试', 1)
  assert.deepEqual(mod.buildInitialForgeRequest(entry), { action: 'forge', threadId: 't1', focus: '保留缩进\n第二行' })
  assert.deepEqual(mod.checkStartConflict(entry), { blocked: true, reason: 'busy' })
  assert.equal(mod.applyForgeSuccess(entry, 99, 't1', { cmd: 'bad', hint: 'bad', body: 'bad', category: 'spark' }, helpers, '空候选'), false)
  assert.equal(mod.applyForgeSuccess(entry, 1, 't2', { cmd: 'bad', hint: 'bad', body: 'bad', category: 'spark' }, helpers, '空候选'), false)
  assert.equal(mod.applyForgeSuccess(entry, 1, 't1', { cmd: '/nostale', hint: ' 拒收旧回包 ', body: ' 丢弃过期回调。 ', category: 'guard' }, helpers, '空候选'), true)
  assert.equal(entry.phase, 'ready')
  assert.deepEqual(entry.draft, { cmd: 'nostale', hint: '拒收旧回包', body: '丢弃过期回调。', category: 'guard' })
  assert.deepEqual(mod.checkStartConflict(entry), { blocked: true, reason: 'activeDraft' })

  // 3) 编辑后重炼携带 previous，重炼失败保留已编辑草稿
  mod.updateInlineFocus(entry, '加上取消校验')
  mod.updateInlineDraft(entry, { body: '丢弃过期或已取消的回调。' })
  const reforge = mod.beginReforge(entry, 2, limits, countSpellChars)
  assert.equal(reforge.ok, true)
  assert.deepEqual(reforge.payload, { action: 'forge', threadId: 't1', focus: '加上取消校验', previous: '丢弃过期或已取消的回调。' })
  // 迟到的 seq=1 不得覆盖
  assert.equal(mod.applyForgeSuccess(entry, 1, 't1', { cmd: 'stale', hint: 'h', body: 'b', category: 'spark' }, helpers, '空候选'), false)
  assert.equal(mod.applyForgeError(entry, 2, 't1', '模型繁忙'), true)
  assert.equal(entry.phase, 'ready')
  assert.equal(entry.error, '模型繁忙')
  assert.equal(entry.draft.body, '丢弃过期或已取消的回调。')

  // 4) 超长 previous 被省略，避免触发后端拒绝
  mod.updateInlineDraft(entry, { body: '😀'.repeat(limits.maxChars + 5) })
  const reforgeLong = mod.beginReforge(entry, 3, limits, countSpellChars)
  assert.equal(reforgeLong.ok, true)
  assert.equal('previous' in reforgeLong.payload, false)
  mod.applyForgeError(entry, 3, 't1', '忽略')
  mod.updateInlineDraft(entry, { body: '精简后的正文。' })

  // 5) 保存校验、上限、防重复提交、成功/失败回包
  assert.equal(mod.beginInlineSave(entry, limits, [{ id: 'x', cmd: 'nostale', hint: '已存在' }], helpers, '已达上限').ok, false)
  assert.equal(entry.errorField, 'cmd')
  const many = Array.from({ length: limits.maxEntries }, (_, i) => ({ id: 'id-' + i, cmd: 'cmd' + i, hint: 'h' }))
  assert.equal(mod.beginInlineSave(entry, limits, many, helpers, '已达上限').reason, 'limit')
  mod.updateInlineDraft(entry, { cmd: 'guardok' })
  const savePlan = mod.beginInlineSave(entry, limits, [{ id: 'x', cmd: 'nostale', hint: '已存在' }], helpers, '已达上限')
  assert.equal(savePlan.ok, true)
  assert.deepEqual(savePlan.payload, { action: 'save', spell: { cmd: 'guardok', hint: '拒收旧回包', body: '精简后的正文。', category: 'guard' } })
  assert.equal(mod.beginInlineSave(entry, limits, [], helpers, '已达上限').reason, 'busy')
  assert.equal(mod.applyCancel(entry, 4), false)
  assert.equal(mod.applySaveError(entry, 3, 't1', '写入失败'), true)
  assert.equal(entry.saving, false)
  assert.equal(entry.draft.cmd, 'guardok')
  const retryPlan = mod.beginInlineSave(entry, limits, [], helpers, '已达上限')
  assert.equal(retryPlan.ok, true)
  assert.equal(mod.applySaveSuccess(entry, 99, 't1', 'wrong'), false)
  assert.equal(mod.applySaveSuccess(entry, 3, 't1', 'guardok'), true)
  assert.equal(entry.phase, 'saved')
  assert.deepEqual(mod.checkStartConflict(entry), { blocked: false })

  // 6) 过期 list 回包判断与已删线程清理
  const cached = [{ id: 's1', cmd: 'before', hint: '原命令' }]
  assert.deepEqual(mod.toExistingSpellRecords(cached, []), [], '设置中已移除的命令不能阻止草稿保存')
  assert.deepEqual(mod.toExistingSpellRecords(cached, [{ cmd: 'renamed', hint: '已改名' }]).map(s => s.cmd), ['renamed'])
  assert.deepEqual(mod.toExistingSpellRecords(cached, undefined), cached)
  assert.equal(mod.shouldIgnoreListResult(1, 2, 0, 0), true)
  assert.equal(mod.shouldIgnoreListResult(2, 2, 0, 1), true)
  assert.equal(mod.shouldIgnoreListResult(2, 2, 1, 1), false)
  const map = new Map([['t1', entry], ['t2', mod.createInlineSpellEntry('sf-2', 't2', '', '', 5)]])
  mod.pruneRemovedThreads(map, [{ id: 't2' }])
  assert.equal(map.has('t1'), false)
  assert.equal(map.has('t2'), true)
})

test('对话内 /spell 控制器与 composer 真实联调：同步展现、重炼保存、错误/取消/切会话/乱序隔离且不弹设置', async t => {
  const prevDoc = globalThis.document, prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  function makeNode(tag, id = '') {
    const classes = new Set()
    const attrs = new Map()
    const node = Object.assign(new EventTarget(), {
      tagName: String(tag).toUpperCase(), id, textContent: '', value: '', placeholder: '',
      hidden: false, disabled: false, readOnly: false, maxLength: 32768,
      selectionStart: 0, selectionEnd: 0, children: [], dataset: {},
      scrollTop: 0, scrollHeight: 420,
      classList: {
        add: (...xs) => xs.forEach(x => x && classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        toggle: (x, f) => f === undefined ? (classes.has(x) ? (classes.delete(x), false) : (classes.add(x), true)) : (f ? classes.add(x) : classes.delete(x), !!f),
        contains: x => classes.has(x),
      },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.get(k) ?? null },
      removeAttribute(k) { attrs.delete(k) },
      append(...xs) {
        for (const x of xs) {
          if (!x) continue
          this.children.push(x)
          if (x.id) byId.set(x.id, x)
          registerTree(x)
        }
      },
      before() {},
      replaceChildren(...xs) {
        this.children = []
        this.append(...xs)
      },
      querySelector(sel) {
        if (sel === 'img') return null
        if (sel === 'strong') return makeNode('strong')
        if (sel === 'svg') return makeNode('svg')
        if (sel === 'path') return makeNode('path')
        return null
      },
      cloneNode() {
        const copy = makeNode(this.tagName, this.id)
        copy.className = this.className
        copy.textContent = this.textContent
        copy.children = this.children.map(c => c.cloneNode?.() ?? c)
        return copy
      },
      focus() { doc.activeElement = node },
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
      scrollIntoView() { scrolled.push(node.id || node.className) },
      setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end)
        this.selectionStart = this.selectionEnd = start + text.length
      },
    })
    Object.defineProperty(node, 'className', {
      enumerable: true,
      get() { return [...classes].join(' ') },
      set(val) {
        classes.clear()
        for (const c of String(val || '').split(/\s+/)) if (c) classes.add(c)
      },
    })
    return node
  }
  const byId = new Map()
  const scrolled = []
  const registerTree = node => {
    if (!node || typeof node !== 'object') return
    if (node.id) byId.set(node.id, node)
    if (Array.isArray(node.children)) for (const c of node.children) registerTree(c)
  }
  const fixedIds = [
    'draft', 'attachedFiles', 'send', 'attach', 'dictate', 'composerNotice',
    'replyBanner', 'cancelReply', 'replySource', 'draftBox', 'composerMenu',
    'citationComment', 'followUps', 'modelPicker', 'feed', 'messages', 'spellForgeFeed', 'workSettings',
  ]
  for (const id of fixedIds) {
    const n = makeNode(id === 'draft' ? 'textarea' : id === 'workSettings' ? 'dialog' : 'div', id)
    n.hidden = ['citationComment', 'composerMenu', 'spellForgeFeed'].includes(id)
    if (id === 'workSettings') n.open = false
    byId.set(id, n)
  }
  byId.get('draft').maxLength = DESKTOP.work.maxDraftChars
  byId.get('messages').dataset.avatarLayout = 'outside'
  byId.get('send').querySelector = () => ({ setAttribute() {}, cloneNode: () => ({ querySelector: () => ({ setAttribute() {} }) }) })
  const doc = Object.assign(new EventTarget(), {
    activeElement: null,
    documentElement: { style: {} },
    createElement: tag => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    getElementById: id => byId.get(id) || null,
    querySelector: () => null,
  })
  const win = new EventTarget()
  globalThis.document = doc
  globalThis.window = win
  globalThis.requestAnimationFrame = fn => { fn(0); return 1 }
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  })

  const bundle = (await build({
    stdin: {
      contents: [
        "export { createComposer } from './composer.ts'",
        "export { createComposerMenu } from './composer-menu.ts'",
        "export { createFollowUpControls } from './follow-ups.ts'",
        "export { createInlineSpellForge } from './spell-forge-inline.ts'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'inline-spell-e2e-test.js',
    },
    platform: 'node', format: 'cjs', bundle: true, write: false,
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /issue-content\.tsx$/ }, () => ({ path: 'ic', namespace: 's' }))
        b.onLoad({ filter: /.*/, namespace: 's' }, () => ({ contents: 'export const issueSources = () => ({}); export const mountIssueReference = () => () => {};', loader: 'js' }))
        b.onResolve({ filter: /citation-editor\.ts$/ }, () => ({ path: 'ce', namespace: 'c' }))
        b.onLoad({ filter: /.*/, namespace: 'c' }, () => ({
          contents: 'export function citationEditor(editor) { return { invalid: false, focus() { editor.focus() }, selection: () => ({ start: editor.selectionStart, end: editor.selectionEnd }), flush: () => true, sync() {}, insert: () => false } }',
          loader: 'js',
        }))
      },
    }],
    define: { __WORK_COMPOSER__: JSON.stringify(DESKTOP.work.composer) },
  })).outputFiles[0].text
  const mod = { exports: {} }
  vm.runInNewContext(bundle, {
    module: mod, exports: mod.exports, require: createRequire(import.meta.url),
    document: doc, window: win, process: { env: { NODE_ENV: 'test' } },
    globalThis: { ...globalThis, __WORK_COMPOSER__: DESKTOP.work.composer },
    Event, EventTarget, TextEncoder, TextDecoder, URL, setTimeout, clearTimeout, queueMicrotask, crypto,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  })
  const { createComposer, createComposerMenu, createFollowUpControls, createInlineSpellForge } = mod.exports

  const threads = [
    { id: 't1', title: '排查竞态', provider: 'codex', status: 'completed', messages: [{ id: 'm1', role: 'user', text: '旧问题' }, { id: 'm2', role: 'assistant', text: '已加序号校验。' }], followUps: [] },
    { id: 't2', title: '另一会话', provider: 'codex', status: 'completed', messages: [{ id: 'm3', role: 'assistant', text: '第二段。' }], followUps: [] },
    { id: 't3', title: '空会话', provider: 'codex', status: 'idle', messages: [], followUps: [] },
  ]
  let currentId = 't1', draft = '', spells = [{ cmd: 'rootcause', hint: '先抓根因' }]
  let ready = true, disconnected = false
  const actions = [], pendingSpells = []
  const workspace = {
    editDraft(next) { draft = next },
    action(type, value) { actions.push({ type, value, draft, threadId: currentId }) },
    spells(input) {
      let resolve, reject
      const promise = new Promise((res, rej) => { resolve = res; reject = rej })
      pendingSpells.push({ input, resolve, reject })
      return promise
    },
    view: () => ({
      ready, busy: false, running: false, editing: null, disconnected, sending: false,
      project: { id: 'p1' },
      thread: threads.find(th => th.id === currentId),
      state: { followUpMode: 'steer', threads, spells },
      draft, editorDraft: draft,
      canSend: ready && !disconnected && Boolean(draft.trim()),
    }),
  }
  const flush = async (n = 4) => { for (let i = 0; i < n; i++) await Promise.resolve() }
  const takeSpell = action => {
    const idx = pendingSpells.findIndex(r => r.input.action === action)
    assert.ok(idx >= 0, `expected spells.${action}, pending=${JSON.stringify(pendingSpells.map(p => p.input.action))}`)
    return pendingSpells.splice(idx, 1)[0]
  }
  const setVal = (node, value) => { node.value = value; node.dispatchEvent(new Event('input')) }
  const findByClass = (node, cls) => {
    if (!node || typeof node !== 'object') return null
    if (node.classList?.contains(cls)) return node
    for (const child of node.children || []) {
      const hit = findByClass(child, cls)
      if (hit) return hit
    }
    return null
  }
  const editor = byId.get('draft'), menuEl = byId.get('composerMenu'), feedEl = byId.get('feed'), host = byId.get('spellForgeFeed')
  const menu = createComposerMenu({
    editor, menu: menuEl, attachments: null, voice: null, workspace,
    add() {}, citeIssue() {}, notice() {}, newSession() {},
    draftEditor: () => ({
      selection: () => ({ start: editor.selectionStart, end: editor.selectionEnd }),
      replace(text, start, end) { editor.setRangeText(text, start, end); editor.dispatchEvent(new Event('input')); return true },
    }),
  })
  const followUps = createFollowUpControls(workspace, () => false, () => {}, () => ({ start: 0, end: 0 }))
  const inlineForge = createInlineSpellForge(workspace, { focusComposer: () => editor.focus() })
  const composer = createComposer(workspace, {
    refresh() {}, fit() {}, submit: followUps.submit, newSession() {}, reveal() {},
    openSpell: focus => inlineForge.start(focus),
  })
  const syncAll = next => {
    if (next !== undefined) {
      draft = next
      editor.value = next
      editor.selectionStart = editor.selectionEnd = next.length
    }
    const v = workspace.view()
    followUps.render(v)
    composer.render(v)
    inlineForge.sync(v)
  }

  // 1) 空历史会话：提示清楚且不吞输入、不弹设置、不发 turn
  currentId = 't3'
  syncAll('/spell 别吞我的要求')
  composer.submit(false)
  assert.equal(draft, '/spell 别吞我的要求')
  assert.match(byId.get('composerNotice').textContent, /还没有对话记录/)
  assert.equal(host.hidden, true)
  assert.equal(byId.get('workSettings').open, false)
  assert.equal(actions.length, 0)
  assert.equal(pendingSpells.length, 0)

  // 2) 正常会话提交 /spell：同步显示用户请求和助手提炼中，自动滚动，不弹设置
  currentId = 't1'
  syncAll('/spell 只留防竞态检查')
  composer.submit(false)
  assert.equal(draft, '')
  assert.equal(byId.get('workSettings').open, false)
  assert.equal(actions.length, 0)
  assert.equal(host.hidden, false)
  assert.equal(host.dataset.avatarLayout, 'outside')
  assert.equal(findByClass(host, 'sf-user-focus').textContent, ' 只留防竞态检查')
  assert.equal(findByClass(host, 'sf-card').dataset.phase, 'forging')
  assert.ok(scrolled.includes('spellForgeFeed') && feedEl.scrollTop === feedEl.scrollHeight)
  const list1 = takeSpell('list')
  const forge1 = takeSpell('forge')
  assert.deepEqual({ ...forge1.input }, { action: 'forge', threadId: 't1', focus: '只留防竞态检查' })

  // 3) 提炼中再次提交 /spell：拒绝覆盖并保留新输入
  syncAll('/spell 第二次')
  composer.submit(false)
  assert.equal(draft, '/spell 第二次')
  assert.match(byId.get('composerNotice').textContent, /正在提炼|取消/)
  assert.equal(pendingSpells.length, 0)

  // 4) 初始提炼失败 -> 就地错误且保留关注点 -> 修改关注点重试
  forge1.reject(new Error('模型暂时超时'))
  await flush()
  assert.equal(findByClass(host, 'sf-card').dataset.phase, 'error')
  assert.match(findByClass(host, 'sf-error').textContent, /模型暂时超时/)
  assert.equal(byId.get('sfFocusInput').value, '只留防竞态检查')
  setVal(byId.get('sfFocusInput'), '改为保留序号与取消')
  findByClass(host, 'sf-reforge-btn').dispatchEvent(new Event('click'))
  const forge2 = takeSpell('forge')
  assert.deepEqual({ ...forge2.input }, { action: 'forge', threadId: 't1', focus: '改为保留序号与取消' })
  forge2.resolve({ candidate: { cmd: 'nostale', hint: '过期回包拒签', body: '用请求序号拦截过期回包。', category: 'guard' } })
  await flush()
  assert.equal(findByClass(host, 'sf-card').dataset.phase, 'ready')
  assert.equal(byId.get('sfCmdInput').value, 'nostale')
  assert.equal(byId.get('sfHintInput').value, '过期回包拒签')

  // 5) 在聊天中修改草稿并重炼，失败不丢草稿
  setVal(byId.get('sfBodyInput'), '用序号和取消标记拦截过期回包。')
  findByClass(host, 'sf-reforge-btn').dispatchEvent(new Event('click'))
  const reforge1 = takeSpell('forge')
  assert.equal(reforge1.input.previous, '用序号和取消标记拦截过期回包。')
  reforge1.reject(new Error('重炼失败'))
  await flush()
  assert.equal(findByClass(host, 'sf-card').dataset.phase, 'ready')
  assert.match(findByClass(host, 'sf-error').textContent, /重炼失败/)
  assert.equal(byId.get('sfBodyInput').value, '用序号和取消标记拦截过期回包。')

  // 6) 保存校验、防重复保存、成功反馈与 / 菜单立即可用
  setVal(byId.get('sfCmdInput'), 'rootcause')
  findByClass(host, 'sf-save-btn').dispatchEvent(new Event('click'))
  assert.match(findByClass(host, 'sf-error').textContent, /rootcause/)
  assert.equal(pendingSpells.length, 0)
  setVal(byId.get('sfCmdInput'), 'nostale')
  findByClass(host, 'sf-save-btn').dispatchEvent(new Event('click'))
  findByClass(host, 'sf-save-btn').dispatchEvent(new Event('click'))
  const saveCalls = pendingSpells.filter(p => p.input.action === 'save')
  assert.equal(saveCalls.length, 1, 'must prevent duplicate save requests')
  const saveReq = takeSpell('save')
  assert.equal('id' in saveReq.input, false)
  assert.equal('revision' in saveReq.input, false)
  // 晚到的 list1 不得覆盖更鲜的 save 结果
  spells = [{ cmd: 'nostale', hint: '过期回包拒签' }, ...spells]
  saveReq.resolve({ spells: [{ id: 'sp1', ...saveReq.input.spell, revision: 1, uses: 0 }] })
  await flush()
  list1.resolve({ spells: [] })
  await flush()
  assert.equal(findByClass(host, 'sf-card').dataset.phase, 'saved')
  assert.match(findByClass(host, 'sf-saved-text').textContent, /\/nostale/)
  assert.equal(byId.get('workSettings').open, false)
  syncAll('/no')
  menu.update()
  assert.equal(menuEl.hidden, false)
  assert.ok(menuEl.children.some(b => b.children.some(c => c.textContent === '/nostale')))

  // 7) 取消在途提炼 + 乱序迟到回包不恢复
  syncAll('/spell 取消测试')
  composer.submit(false)
  const lateList = takeSpell('list')
  const cancelledForge = takeSpell('forge')
  findByClass(host, 'sf-cancel-btn').dispatchEvent(new Event('click'))
  assert.equal(host.hidden, true)
  cancelledForge.resolve({ candidate: { cmd: 'ghost', hint: '幽灵', body: '不应出现。', category: 'spark' } })
  lateList.resolve({ spells: [] })
  await flush()
  assert.equal(host.hidden, true)

  // 8) 切会话隔离：t1 在途回包不在 t2 展示，切回 t1 正常呈现且不串台
  syncAll('/spell 会话1')
  composer.submit(false)
  takeSpell('list').resolve({ spells: [] })
  const t1Forge = takeSpell('forge')
  currentId = 't2'
  syncAll('')
  assert.equal(host.hidden, true)
  t1Forge.resolve({ candidate: { cmd: 'only-t1', hint: '仅t1', body: '仅属于 t1 的草稿。', category: 'debug' } })
  await flush()
  assert.equal(host.hidden, true)
  currentId = 't1'
  syncAll('')
  assert.equal(host.hidden, false)
  assert.equal(byId.get('sfCmdInput').value, 'only-t1')
  assert.equal(byId.get('sfBodyInput').value, '仅属于 t1 的草稿。')
  // 正常输入不受影响
  syncAll('正常发送消息')
  composer.submit(false)
  assert.equal(actions.at(-1).type, 'startTurn')
  assert.equal(actions.at(-1).draft, '正常发送消息')
  assert.equal(byId.get('workSettings').open, false)
  inlineForge.dispose()
})

function loadMonitorHarness() {
  const bundle = buildSync({
    stdin: { contents: "export { mountMonitor } from './monitor.tsx'\n",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)), sourcefile: 'monitor-test.ts' },
    platform: 'node', packages: 'external', format: 'cjs', bundle: true, write: false,
  }).outputFiles[0].text
  const pane = { tree: null }, metrics = { cleanups: 0, writesAfterUnmount: 0, commits: 0 }
  let active = null, cursor = 0
  const unmount = target => {
    target.mounted = false
    for (const slot of target.hooks) {
      if (slot.unsubscribe) { metrics.cleanups++; slot.unsubscribe(); slot.unsubscribe = undefined }
    }
  }
  const render = () => {
    if (!active) return (pane.tree = null)
    cursor = 0
    pane.tree = active.type(active.props)
  }
  const react = {
    Fragment: jsxRuntime.Fragment,
    useState(initial) {
      const target = active
      const slot = target.hooks[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [slot.value, next => {
        if (!target.mounted) return void metrics.writesAfterUnmount++
        slot.value = typeof next === 'function' ? next(slot.value) : next
      }]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const target = active
      const idx = cursor++, prev = target.hooks[idx]
      if (!prev || prev.subscribe !== subscribe) {
        prev?.unsubscribe?.()
        const unsubscribe = subscribe(() => {
          if (!target.mounted) return void metrics.writesAfterUnmount++
          render()
        })
        target.hooks[idx] = { subscribe, unsubscribe }
      }
      return getSnapshot()
    },
  }
  const reactDomClient = {
    createRoot: () => ({
      render(el) {
        metrics.commits++
        if (el == null) { if (active) unmount(active); active = null; return (pane.tree = null) }
        if (active?.type !== el.type) { if (active) unmount(active); active = { type: el.type, props: el.props, hooks: [], mounted: true } }
        else active.props = el.props
        render()
      },
    }),
  }
  const mod = { exports: {} }
  const req = id => ({ react, 'react/jsx-runtime': jsxRuntime, 'react-dom/client': reactDomClient })[id]
  vm.runInNewContext(bundle, { module: mod, exports: mod.exports, require: id => {
    const hit = req(id); if (!hit) throw new Error(`Unexpected import: ${id}`); return hit
  } })
  const kids = n => n?.props?.children == null ? [] : [n.props.children].flat(Infinity).filter(c => c != null && typeof c !== 'boolean')
  const isEl = n => n != null && typeof n === 'object' && 'props' in n && 'type' in n
  const findAll = (n, pred, out = []) => {
    if (isEl(n)) { if (pred(n)) out.push(n); for (const c of kids(n)) findAll(c, pred, out) }
    return out
  }
  const textOf = n => isEl(n) ? kids(n).map(textOf).join('') : (n == null || typeof n === 'boolean' ? '' : String(n))
  const click = n => { assert.ok(n); assert.notEqual(n.props.disabled, true); n.props.onClick(); render() }
  const input = (n, value) => { assert.ok(n); n.props.onChange({ target: { value } }); render() }
  const flush = async () => { await new Promise(resolve => setImmediate(resolve)); render() }
  return { mountMonitor: mod.exports.mountMonitor, pane, metrics, kids, findAll, textOf, click, input, flush }
}

test('调用监控组件支持按标签合法排序、搜索重置、刷新错误恢复、乱序旧响应不覆盖与卸载不写状态', async () => {
  const h = loadMonitorHarness(), pending = []
  const workspace = {
    callMonitor() { const req = Promise.withResolvers(); pending.push(req); return req.promise },
    view: () => ({ state: { projects: [{ id: 'proj-a', name: 'Alpha' }] } }),
  }
  const btn = text => h.findAll(h.pane.tree, n => n.type === 'button' && h.textOf(n).includes(text))[0]
  const ths = () => h.findAll(h.pane.tree, n => n.type === 'th')
  const sorts = () => ths().map(th => th.props['aria-sort'] ?? null)
  const sortBtn = i => h.findAll(ths()[i], n => n.type === 'button')[0]
  const rows = () => h.findAll(h.pane.tree, n => n.type === 'tr' && h.kids(n).some(c => c.type === 'td'))
    .map(tr => h.kids(tr).filter(c => c.type === 'td').map(h.textOf))
  const rowNames = () => rows().map(r => r[0])
  const totals = () => h.kids(h.findAll(h.pane.tree, n => n.props.className === 'monitor-totals')[0]).map(d => h.textOf(h.kids(d)[1]))
  const status = () => h.textOf(h.findAll(h.pane.tree, n => n.props.role === 'status')[0])
  const search = () => h.findAll(h.pane.tree, n => n.type === 'input' && n.props.type === 'search')[0]
  const zone = (p = 0, pi = 0, w = 0, e = 0) => ({ preferences: { count: p, chars: p * 500 }, pitfalls: { count: pi, chars: pi * 500 }, workflows: { count: w, chars: w * 500 }, episodes: { count: e } })
  const staleData = { tools: [{ name: 'OldTool', count: 99, timed: 1, total: 9000, average: 9000 }], skills: [{ name: 'old-skill', count: 9 }] }
  const freshData = {
    tools: [
      { name: 'Read', count: 5, timed: 0, total: null, average: null },
      { name: 'Bash', count: 2, timed: 1, total: 3000, average: 1500 },
      { name: 'Grep', count: 1, timed: 1, total: 0, average: 0 },
    ],
    skills: [{ name: 'beta', count: 1 }, { name: 'alpha', count: 4 }],
    context: {
      budgetChars: 4000, turns: 3, injectedTurns: 2, totalInjectedChars: 3000, averageInjectedChars: 1500, maxInjectedChars: 2000,
      blocks: [
        { name: 'residentMemory', count: 2, totalChars: 1200, averageChars: 600, maxChars: 700 },
        { name: 'otherTools', count: 1, totalChars: 1800, averageChars: 1800, maxChars: 1800 },
        { name: 'workbenchInstructions', count: 0, totalChars: 0, averageChars: null, maxChars: 0 },
      ],
      projects: [
        { projectId: 'proj-a', residentChars: 4500, budgetChars: 4000, truncated: true, turns: 2, injectedResidentChars: 4000, zones: zone(1, 1, 1, 2) },
        { projectId: 'proj-unmapped-long-id', residentChars: 500, budgetChars: 4000, truncated: false, turns: 1, injectedResidentChars: 500, zones: zone(1) },
      ],
    },
  }

  // Initial loading & late stale resolve cannot overwrite fresh response.
  const monitor = h.mountMonitor(h.pane, workspace)
  monitor.show(true)
  assert.equal(status(), '加载中…')
  assert.equal(btn('刷新').props.disabled, true)
  const req1 = pending.shift()
  monitor.show(false)
  assert.equal(h.pane.tree, null)
  assert.equal(h.metrics.cleanups, 1) // Only the locale subscription needs to be removed.
  monitor.show(true)
  pending.shift().resolve(freshData); await h.flush()
  req1.resolve(staleData); await h.flush()
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.deepEqual(totals(), ['8', '3.00 s', '5'])
  assert.deepEqual(sorts(), [null, 'descending', 'none', 'none'])
  assert.deepEqual(rowNames(), ['Read', 'Bash', 'Grep'])

  // Tools sorting keeps missing timing last; search preserves totals.
  h.click(sortBtn(2)); assert.equal(sorts()[2], 'descending'); assert.deepEqual(rowNames(), ['Bash', 'Grep', 'Read'])
  h.click(sortBtn(2)); assert.equal(sorts()[2], 'ascending'); assert.deepEqual(rowNames(), ['Grep', 'Bash', 'Read'])
  h.input(search(), 'bash'); assert.deepEqual(rowNames(), ['Bash']); assert.deepEqual(totals(), ['8', '3.00 s', '5'])

  // Tab switches reset search and apply each tab's valid default sort key.
  h.click(btn('Skills'))
  assert.equal(search().props.value, '')
  assert.deepEqual(sorts(), [null, 'descending'])
  assert.deepEqual(rows().map(r => r.slice(0, 2)), [['alpha', '4'], ['beta', '1']])
  h.input(search(), 'alpha'); assert.equal(rows().length, 1)
  h.click(btn('上下文注入'))
  assert.equal(search().props.value, '')
  assert.deepEqual(sorts(), [null, 'none', 'descending', 'none', 'none'])
  assert.deepEqual(h.findAll(h.pane.tree, n => n.props.className === 'context-project-head').map(el => h.textOf(h.kids(el)[0])), ['Alpha', 'proj-unm…'])
  assert.deepEqual(rowNames(), ['其他工具说明', '项目常驻记忆', '工作台 AGENTS.md'])
  h.click(sortBtn(3)); assert.equal(sorts()[3], 'descending')
  h.click(sortBtn(3)); assert.equal(sorts()[3], 'ascending')
  assert.deepEqual(rowNames(), ['项目常驻记忆', '其他工具说明', '工作台 AGENTS.md'])
  h.click(btn('工具'))
  assert.deepEqual(sorts(), [null, 'descending', 'none', 'none'])
  assert.deepEqual(rowNames(), ['Read', 'Bash', 'Grep'])

  // Late stale rejection cannot flip view to error.
  monitor.show(false); monitor.show(true)
  const req3 = pending.shift()
  monitor.show(false); monitor.show(true)
  pending.shift().resolve(freshData); await h.flush()
  req3.reject(new Error('stale failure')); await h.flush()
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.deepEqual(rowNames(), ['Read', 'Bash', 'Grep'])

  // Refresh keeps the locale subscription, handles errors, and recovers on retry.
  const cleanupsBefore = h.metrics.cleanups
  h.click(btn('刷新'))
  assert.equal(h.metrics.cleanups, cleanupsBefore)
  assert.equal(status(), '加载中…')
  assert.equal(btn('刷新').props.disabled, true)
  pending.shift().reject(new Error('offline')); await h.flush()
  assert.equal(status(), '读取记录失败')
  assert.equal(btn('刷新').props.disabled, false)
  h.click(btn('刷新'))
  pending.shift().resolve(freshData); await h.flush()
  assert.deepEqual(totals(), ['8', '3.00 s', '5'])

  // Unmount during pending resolve/reject performs zero state writes.
  h.click(btn('刷新'))
  const req7 = pending.shift()
  monitor.show(false)
  req7.resolve(staleData); await h.flush()
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.equal(h.pane.tree, null)
  monitor.show(true)
  const req8 = pending.shift()
  monitor.show(false)
  req8.reject(new Error('late reject after unmount')); await h.flush()
  assert.equal(h.metrics.writesAfterUnmount, 0)
  assert.equal(h.pane.tree, null)
  assert.equal(pending.length, 0)
})

test('调用监控按可见周期隔离请求，任意重开、重复刷新和乱序完成均只提交当前结果', async () => {
  const h = loadMonitorHarness()
  const rand = seededRand(0x6cf2026)
  const pending = []
  let requested = 0, expected = 0, visible = false, current = null, status = ''
  const monitor = h.mountMonitor(h.pane, {
    callMonitor() {
      const req = { ...Promise.withResolvers(), id: ++requested }
      pending.push(req)
      return req.promise
    },
    view() { throw new Error('工具列表无需读取项目快照') },
  })
  const refresh = () => h.findAll(h.pane.tree, n => n.type === 'button' && h.textOf(n) === '刷新')[0]
  const loading = '加载中…'
  for (let step = 0; step < 400; step++) {
    const op = Math.floor(rand() * 6)
    if (op < 2) {
      if (!visible) { current = ++expected; status = loading }
      visible = true
      monitor.show(true)
    } else if (op === 2) {
      visible = false
      current = null
      monitor.show(false)
    } else if (op === 3 && visible && current === null) {
      const button = refresh()
      current = ++expected
      status = loading
      h.click(button)
      button.props.onClick() // repeated event before React has disabled the previous button
    } else if (pending.length) {
      const [req] = pending.splice(Math.floor(rand() * pending.length), 1)
      const ok = rand() < 0.5
      const name = 'tool-' + req.id + '!'
      const before = h.metrics.commits
      if (ok) req.resolve({ tools: [{ name, count: 1, timed: 0, total: null, average: null }], skills: [] })
      else req.reject(new Error('offline'))
      await h.flush()
      if (current === req.id) {
        current = null
        status = ok ? name : '读取记录失败'
      } else assert.equal(h.metrics.commits, before, 'stale result rendered at step ' + step)
    }
    assert.equal(requested, expected, 'request count at step ' + step)
    if (!visible) assert.equal(h.pane.tree, null)
    else {
      assert.ok(h.textOf(h.pane.tree).includes(status), 'status at step ' + step)
      assert.equal(refresh().props.disabled, current !== null)
    }
  }
  monitor.show(false)
  const before = h.metrics.commits
  for (const req of pending) req.reject(new Error('after close'))
  await h.flush()
  assert.equal(h.metrics.commits, before)
  assert.equal(h.metrics.writesAfterUnmount, 0)
})

test('调用监控任务页签保留默认页并兼容旧数据、覆盖本机 JEV 状态提示、未运行不假装已分析与恶意字段隔离', async () => {
  const h = loadMonitorHarness()
  const base = {
    tools: [{ name: 'Read', count: 3, timed: 0, total: null, average: null }],
    skills: [{ name: 'alpha', count: 1 }],
  }
  let current = base
  let viewCalls = 0
  const workspace = {
    callMonitor: () => Promise.resolve(current),
    view() {
      viewCalls++
      return { state: { projects: [{ id: 'proj-a', name: 'Alpha' }, { id: 'proj-b', name: 'Beta' }] } }
    },
  }
  const btn = text => h.findAll(h.pane.tree, n => n.type === 'button' && h.textOf(n).includes(text))[0]
  const tabs = () => h.findAll(h.findAll(h.pane.tree, n => n.props.className === 'monitor-tabs')[0], n => n.type === 'button')
  const totals = () => h.kids(h.findAll(h.pane.tree, n => n.props.className === 'monitor-totals')[0]).map(d => h.textOf(h.kids(d)[1]))
  const ths = () => h.findAll(h.pane.tree, n => n.type === 'th')
  const rows = () => h.findAll(h.pane.tree, n => n.type === 'tr' && h.kids(n).some(c => c.type === 'td'))
    .map(tr => h.kids(tr).filter(c => c.type === 'td').map(h.textOf))
  const search = () => h.findAll(h.pane.tree, n => n.type === 'input' && n.props.type === 'search')[0]
  const statusText = () => h.textOf(h.findAll(h.pane.tree, n => n.props.role === 'status')[0])
  const reopen = async payload => {
    current = payload
    monitor.show(false)
    monitor.show(true)
    await h.flush()
  }

  // Legacy data without taskAnalysis keeps Tools as default and never reads project snapshot on Tools.
  const monitor = h.mountMonitor(h.pane, workspace)
  monitor.show(true)
  await h.flush()
  assert.deepEqual(tabs().map(h.textOf), ['工具', 'Skills', '上下文注入', '任务'])
  assert.equal(tabs()[0].props['aria-pressed'], true)
  assert.equal(viewCalls, 0)

  // Typing in Tools, then switching to Tasks hides search and resets it on return.
  h.input(search(), 'read')
  h.click(btn('任务'))
  assert.deepEqual(totals(), ['未提供', '—'])
  assert.equal(search(), undefined)
  assert.equal(rows().length, 0)
  assert.match(statusText(), /暂未收到任务分析数据/)
  assert.equal(h.findAll(h.pane.tree, n => n.type === 'table').length, 0)

  // Non-ready states must NOT pretend analysis ran even if payload carries task rows.
  const sneakyTasks = [{ taskId: 'sneaky-1', projectId: 'proj-a', turns: 9, updatedAt: '2026-12-31T08:00:00Z', relation: 'continue' }]
  for (const [state, statusLabel, pending, match] of [
    ['not-installed', '未安装', 0, /快速决策.*安装/],
    ['stopped', '未运行', 3, /启动.*不会自动唤醒/],
    ['unavailable', '不可用', 1, /检查.*依赖/],
  ]) {
    await reopen({ ...base, taskAnalysis: { status: state, pending, tasks: sneakyTasks } })
    h.click(btn('任务'))
    assert.deepEqual(totals(), [statusLabel, String(pending)])
    assert.equal(search(), undefined)
    assert.equal(h.findAll(h.pane.tree, n => n.type === 'table').length, 0)
    assert.ok(!h.textOf(h.pane.tree).includes('sneaky-1'))
    assert.match(statusText(), match)
  }

  // Ready with zero tasks shows honest empty state with no search input or mixed totals.
  await reopen({ ...base, taskAnalysis: { status: 'ready', pending: 0, tasks: [] } })
  h.click(btn('任务'))
  assert.deepEqual(totals(), ['已就绪', '0'])
  assert.equal(search(), undefined)
  assert.equal(rows().length, 0)
  assert.equal(statusText(), '暂无最近分类结果')
  assert.ok(!h.textOf(h.pane.tree).includes('候选'))

  // Ready with mixed valid, unmapped, blank, duplicate, invalid-date, raw-text, and malformed items.
  await reopen({
    ...base,
    taskAnalysis: {
      status: 'ready',
      pending: 2,
      tasks: [
        { taskId: 'task-short', projectId: 'proj-a', turns: 5, updatedAt: '2026-12-31T09:00:00Z', relation: 'rework', rawText: 'HIDDEN_PROMPT' },
        { taskId: 'task-very-long-identifier-12345', projectId: 'proj-unmapped-long-id', turns: 2, updatedAt: '2026-12-31T10:00:00Z', relation: 'refine', prompt: 'SECRET_TEXT' },
        { taskId: 'task-dup', projectId: 'constructor', turns: 1, updatedAt: 'not-a-date', relation: 'evil' },
        { taskId: 'task-dup', projectId: '', turns: 3, updatedAt: '', relation: 'new' },
        { taskId: 'task-cont', projectId: 'proj-b', turns: 4, updatedAt: '2026-12-31T07:00:00Z', relation: 'continue' },
        { taskId: 'task-rev', projectId: 'proj-b', turns: 6, updatedAt: '2026-12-31T08:00:00Z', relation: 'review' },
        { taskId: '   ', projectId: 'proj-a', turns: 1, updatedAt: '', relation: 'new' },
        { taskId: 'task-bad-turns', projectId: 'proj-a', turns: -2, updatedAt: '', relation: 'new' },
        null,
      ],
    },
  })
  h.click(btn('任务'))
  const treeText = h.textOf(h.pane.tree)
  assert.ok(!treeText.includes('HIDDEN_PROMPT'))
  assert.ok(!treeText.includes('SECRET_TEXT'))
  assert.ok(!treeText.includes('候选'))
  // Never displays truncated list length (6) as total task count.
  assert.deepEqual(totals(), ['已就绪', '2'])
  assert.equal(search(), undefined)
  assert.deepEqual(ths().map(h.textOf), ['项目', '任务 ID', '最新关系', '轮次', '更新时间'])
  assert.ok(ths().every(th => th.props['aria-sort'] == null && h.findAll(th, n => n.type === 'button').length === 0))
  // Preserves server order directly with no client-side sorting.
  assert.deepEqual(rows().map(r => [r[0], r[1], r[2], r[3]]), [
    ['Alpha', 'task-short', '返工', '5'],
    ['proj-unm…', 'task-ver…', '补充', '2'],
    ['constructor', 'task-dup', '未知（待确认）', '1'],
    ['—', 'task-dup', '新目标', '3'],
    ['Beta', 'task-cont', '继续', '4'],
    ['Beta', 'task-rev', '审查', '6'],
  ])
  assert.deepEqual(rows().slice(2, 4).map(r => [r[1], r[4]]), [['task-dup', '—'], ['task-dup', '—']])
  // Explicit unknown badge attribute.
  const badges = h.findAll(h.pane.tree, n => n.props.className === 'task-relation-badge')
  assert.ok(badges.some(b => b.props['data-relation'] === 'unknown' && h.textOf(b) === '未知（待确认）'))
  // Switching back to Tools restores search (reset to empty) and keeps Tools view unaffected.
  h.click(btn('工具'))
  assert.equal(search().props.value, '')
  assert.deepEqual(rows().map(r => r[0]), ['Read'])

  // Malicious direct taskAnalysis passed to mountMonitor does not crash or affect Tools tab.
  await reopen({ ...base, taskAnalysis: { status: '__proto__', pending: -5, tasks: 'bad' } })
  assert.deepEqual(rows().map(r => r[0]), ['Read'])
  h.click(btn('任务'))
  assert.deepEqual(totals(), ['未提供', '—'])
  assert.equal(search(), undefined)
  assert.equal(h.findAll(h.pane.tree, n => n.type === 'table').length, 0)
  monitor.show(false)
})

test('独立监控页控制器管理导航激活、真实数据解析、互斥、草稿保留、Esc 与焦点恢复', async () => {
  const bundle = buildSync({
    stdin: { contents: "export { createMonitorPage } from './monitor-page.ts'\n",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)), sourcefile: 'monitor-page-test.ts' },
    platform: 'node', packages: 'external', format: 'cjs', bundle: true, write: false,
  }).outputFiles[0].text

  class FakeClassList {
    constructor(initial = []) { this.set = new Set(initial) }
    add(...names) { for (const n of names) this.set.add(n) }
    remove(...names) { for (const n of names) this.set.delete(n) }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force)
      if (next) this.set.add(name); else this.set.delete(name)
      return next
    }
    contains(name) { return this.set.has(name) }
  }
  class FakeElement {
    constructor(id = '') {
      this.id = id
      this.hidden = false
      this.inert = false
      this.offsetWidth = 32
      this.attrs = new Map()
      this.classList = new FakeClassList()
      this.parentElement = null
      this.children = new Map()
      this.focused = 0
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    removeAttribute(k) { this.attrs.delete(k) }
    querySelector(sel) { return this.children.get(sel) ?? null }
    focus() { this.focused++; focusedNode = this }
  }
  class FakeButton extends FakeElement {
    constructor(id = '') { super(id); this.disabled = false }
  }

  let focusedNode = null
  const main = new FakeElement('main')
  const sidebarEl = new FakeElement('sidebar')
  const sidebarPane = new FakeElement('sidebarPane')
  const threadArea = new FakeElement('threadArea')
  const draft = new FakeElement('draft')
  draft.value = '保留未发送草稿'
  const monitorPageEl = new FakeElement('monitorPage')
  monitorPageEl.hidden = true
  monitorPageEl.parentElement = main
  const issuePageEl = new FakeElement('issuePage')
  issuePageEl.hidden = true
  const monitorNav = new FakeButton('monitorNav')
  monitorNav.offsetWidth = 32
  const sessionsNav = new FakeButton('sessionsNav')
  sessionsNav.classList.add('is-active')
  sessionsNav.setAttribute('aria-current', 'page')
  const navBtn = new FakeButton('monitorMenu')
  navBtn.offsetWidth = 32
  monitorPageEl.children.set('.monitor-nav-btn', navBtn)
  sidebarEl.children.set('.sidebar-pane', sidebarPane)
  main.children.set('.thread-area', threadArea)

  const popups = Object.fromEntries(['modelMenu', 'branchMenu', 'workspaceMenu', 'projectScope', 'citationComment'].map(id => {
    const el = new FakeElement(id); el.hidden = true; return [id, el]
  }))
  const byId = new Map([
    ['sidebar', sidebarEl], ['monitorPage', monitorPageEl], ['monitorNav', monitorNav], ['sessionsNav', sessionsNav],
    ['issuePage', issuePageEl], ...Object.entries(popups),
  ])
  let modalOpen = false
  const body = { classList: new FakeClassList() }
  const document = {
    body,
    getElementById: id => byId.get(id) ?? null,
    querySelector: sel => sel === 'dialog:modal' ? (modalOpen ? {} : null) : null,
  }
  const mod = { exports: {} }
  const reactStub = { Fragment: jsxRuntime.Fragment, useState: () => [null, () => {}], useSyncExternalStore: (_, get) => get() }
  const domStub = { createRoot: () => ({ render() {} }) }
  vm.runInNewContext(bundle, {
    module: mod, exports: mod.exports, document, HTMLElement: FakeElement, HTMLButtonElement: FakeButton,
    require: id => {
      const hit = { react: reactStub, 'react/jsx-runtime': jsxRuntime, 'react-dom/client': domStub }[id]
      if (!hit) throw new Error('Unexpected import: ' + id)
      return hit
    },
  })

  const events = []
  let mountedWorkspace = null
  let mountedOptions = null
  let callResult = { tools: [{ name: 'Read', count: 2, timed: 0, total: null, average: null }], skills: [] }
  const ctrl = mod.exports.createMonitorPage({
    callMonitor: async () => callResult,
    view: () => ({ state: { projects: [{ id: 'p1' }, { id: 'p2', name: 'Beta' }] } }),
  }, {
    beforeOpen: () => events.push('beforeOpen'),
    drawer: open => { body.classList.toggle('show-nav', open); events.push('drawer:' + open) },
    onAfterOpen: () => events.push('afterOpen'),
    onAfterClose: () => events.push('afterClose'),
    mount: (_pane, ws, opts) => {
      mountedWorkspace = ws
      mountedOptions = opts
      return {
        show: visible => events.push('show:' + visible),
        sync: () => events.push('sync'),
      }
    },
  })

  // Initial sync keeps workbench active and monitor hidden, without mounting a drawer trigger.
  assert.equal(mountedOptions.onDrawer, undefined)
  ctrl.sync()
  assert.equal(monitorPageEl.hidden, true)
  assert.equal(main.classList.contains('monitor-mode'), false)
  assert.equal(body.classList.contains('monitor-mode'), false)
  assert.equal(sidebarPane.inert, false)
  assert.equal(threadArea.inert, false)
  assert.equal(sessionsNav.classList.contains('is-active'), true)
  assert.equal(sessionsNav.getAttribute('aria-current'), 'page')
  assert.equal(monitorNav.classList.contains('is-active'), false)
  assert.equal(monitorNav.getAttribute('aria-current'), null)

  // Normalized project list preserves missing names as empty string; real payload passes parser.
  assert.deepEqual(structuredClone(mountedWorkspace.view().state.projects), [{ id: 'p1', name: '' }, { id: 'p2', name: 'Beta' }])
  assert.deepEqual(structuredClone(await mountedWorkspace.callMonitor()), callResult)
  callResult = { tools: 'bad', skills: [] }
  await assert.rejects(() => mountedWorkspace.callMonitor(), /Monitor unavailable/)

  // Open switches active state, collapses sidebar via body.monitor-mode, inerts panes, focuses monitorPage, and ignores duplicate open.
  assert.equal(ctrl.open(), true)
  assert.equal(ctrl.isOpen(), true)
  assert.equal(monitorPageEl.hidden, false)
  assert.equal(main.classList.contains('monitor-mode'), true)
  assert.equal(body.classList.contains('monitor-mode'), true)
  assert.equal(sidebarPane.inert, true)
  assert.equal(threadArea.inert, true)
  assert.equal(monitorNav.classList.contains('is-active'), true)
  assert.equal(monitorNav.getAttribute('aria-current'), 'page')
  assert.equal(sessionsNav.classList.contains('is-active'), false)
  assert.equal(sessionsNav.getAttribute('aria-current'), null)
  assert.equal(focusedNode, monitorPageEl)
  assert.deepEqual(events, ['beforeOpen', 'sync', 'show:true', 'afterOpen'])
  assert.equal(draft.value, '保留未发送草稿')

  // Repeated open while already visible does not re-query; closes drawer if open.
  body.classList.add('show-nav')
  assert.equal(ctrl.open(), false)
  assert.equal(body.classList.contains('show-nav'), false)
  assert.deepEqual(events, ['beforeOpen', 'sync', 'show:true', 'afterOpen', 'drawer:false'])

  // In monitor mode there is no drawer trigger; focusDrawerTrigger falls back to monitorNav and syncDrawer is a no-op.
  ctrl.syncDrawer(true)
  assert.equal(navBtn.getAttribute('aria-expanded'), null)
  assert.equal(ctrl.focusDrawerTrigger(), true)
  assert.equal(focusedNode, monitorNav)
  ctrl.sync()
  assert.equal(events.at(-1), 'sync')

  // Escape is ignored for IME, defaultPrevented, modal, drawer, popups, and editable inputs.
  const esc = (overrides = {}) => ({
    key: 'Escape', defaultPrevented: false, isComposing: false, keyCode: 27, target: monitorPageEl,
    preventDefault() { this.defaultPrevented = true }, ...overrides,
  })
  assert.equal(ctrl.handleEscape(esc({ isComposing: true })), false)
  assert.equal(ctrl.handleEscape(esc({ keyCode: 229 })), false)
  assert.equal(ctrl.handleEscape(esc({ defaultPrevented: true })), false)
  modalOpen = true; assert.equal(ctrl.handleEscape(esc()), false); modalOpen = false
  body.classList.add('show-nav'); assert.equal(ctrl.handleEscape(esc()), false); body.classList.remove('show-nav')
  popups.modelMenu.hidden = false; assert.equal(ctrl.handleEscape(esc()), false); popups.modelMenu.hidden = true
  assert.equal(ctrl.handleEscape(esc({ target: { closest: sel => sel.includes('input') ? {} : null } })), false)
  assert.equal(ctrl.isOpen(), true)

  // Plain Escape closes monitor, restores nav & focus, preserves draft.
  const realEsc = esc()
  assert.equal(ctrl.handleEscape(realEsc), true)
  assert.equal(realEsc.defaultPrevented, true)
  assert.equal(ctrl.isOpen(), false)
  assert.equal(monitorPageEl.hidden, true)
  assert.equal(main.classList.contains('monitor-mode'), false)
  assert.equal(body.classList.contains('monitor-mode'), false)
  assert.equal(sidebarPane.inert, false)
  assert.equal(threadArea.inert, false)
  assert.equal(sessionsNav.classList.contains('is-active'), true)
  assert.equal(sessionsNav.getAttribute('aria-current'), 'page')
  assert.equal(monitorNav.classList.contains('is-active'), false)
  assert.equal(monitorNav.getAttribute('aria-current'), null)
  assert.equal(focusedNode, monitorNav)
  assert.equal(draft.value, '保留未发送草稿')
  assert.deepEqual(events.slice(-2), ['show:false', 'afterClose'])

  // Back button closes with focus restored; restoreFocus:false keeps focus; open issue keeps threadArea inert.
  ctrl.open()
  focusedNode = null
  mountedOptions.onBack()
  assert.equal(ctrl.isOpen(), false)
  assert.equal(focusedNode, monitorNav)

  ctrl.open()
  focusedNode = null
  issuePageEl.hidden = false
  assert.equal(ctrl.close({ restoreFocus: false, rerender: false }), true)
  assert.equal(focusedNode, null)
  assert.equal(threadArea.inert, true)
  assert.equal(draft.value, '保留未发送草稿')
})

test('调用监控独立页头渲染返回按钮与窄屏导航按钮且不影响默认挂载', async () => {
  const h = loadMonitorHarness()
  const clicks = []
  const monitor = h.mountMonitor(h.pane, {
    callMonitor: () => Promise.resolve({ tools: [], skills: [] }),
  }, {
    onBack: () => clicks.push('back'),
    onDrawer: open => clicks.push('drawer:' + open),
  })
  monitor.show(true)
  await h.flush()
  const backBtn = h.findAll(h.pane.tree, n => n.type === 'button' && String(n.props.className).includes('monitor-back'))[0]
  const navBtn = h.findAll(h.pane.tree, n => n.type === 'button' && String(n.props.className).includes('monitor-nav-btn'))[0]
  assert.ok(backBtn && navBtn)
  assert.equal(backBtn.props['aria-label'], '返回工作台')
  assert.equal(navBtn.props['aria-controls'], 'sidebar')
  h.click(backBtn)
  h.click(navBtn)
  assert.deepEqual(clicks, ['back', 'drawer:true'])
  monitor.show(false)
})

test('监控 sync 在工作台项目快照晚到时刷新筛选列表且不重复请求监控数据', async () => {
  const h = loadMonitorHarness()
  const projects = []
  let calls = 0
  const monitor = h.mountMonitor(h.pane, {
    callMonitor: () => {
      calls += 1
      return Promise.resolve({
        tools: [], skills: [],
        dashboard: {
          summary: { tasks: 0, turns: 0, completed: 0, failed: 0, waiting: 0, cancelled: 0, running: 0, toolCalls: 0, toolErrors: 0, skillUses: 0, skillTurns: 0, durationMs: null, tokens: 0, costUsd: null },
          daily: [], tasks: [], totalTasks: 0, page: 0, pageSize: 20, health: { gaps: [], slowTools: [], failingTools: [], waitingTasks: [], failedTasks: [] },
        },
      })
    },
    view: () => ({ state: { projects } }),
  })
  monitor.show(true)
  await h.flush()
  assert.equal(calls, 1)
  projects.push({ id: 'p-late', name: 'Late Project' })
  monitor.sync()
  await h.flush()
  assert.equal(calls, 1, '项目列表更新不应重新请求 callMonitor')
  const projectFilter = h.findAll(h.pane.tree, n => typeof n.type === 'function' && n.type.name === 'SelectFilter' && n.props.ariaLabel === '项目')[0]
  assert.ok(projectFilter, '应渲染项目筛选控件')
  assert.ok(projectFilter.props.options.some(opt => opt.value === 'p-late' && opt.label === 'Late Project'))
  monitor.sync()
  assert.equal(calls, 1)
  monitor.show(false)
})

test('工作台 client openWorkModule 严格隔离监控模式、禁止请求或重渲染会话列表并保留草稿与未读', async () => {
  const timelineSrc = readFileSync(new URL('../timeline.ts', import.meta.url), 'utf8')
  const branchSrc = readFileSync(new URL('../branch-toolbar.ts', import.meta.url), 'utf8')
  assert.match(timelineSrc, /const inMonitor = \(\): boolean => get\('monitorPage'\)\?\.hidden === false/)
  assert.match(timelineSrc, /function trackScroll\(\): void \{\s*if \(inMonitor\(\)\) return/)
  assert.match(timelineSrc, /function followLayout\(\): void \{\s*if \(inMonitor\(\)\) return/)
  assert.match(timelineSrc, /if \(inMonitor\(\) \|\| !scroll\.restored/)
  assert.match(timelineSrc, /if \(document\.querySelector\('dialog\[open\]'\) \|\| !get\('issuePage'\)\?\.hidden \|\| inMonitor\(\)\) return/)
  assert.match(branchSrc, /get\('monitorPage'\)\?\.hidden === false/)

  const counts = {
    sidebarSync: 0,
    timelineShow: 0,
    timelineCapture: 0,
    newThreadShow: 0,
    detailsReady: [],
  }
  const mockCode = new Map([
    ['../components.ts', 'export {}'],
    ['./background.ts', 'export const createBackgroundView = () => ({ sync() {} })'],
    ['./questions.ts', 'export const pruneQuestions = () => {}; export const questionCard = () => ({})'],
    ['./details/panel.tsx', 'export const createThreadDetails = () => ({ sync(v) { globalThis.__TEST_COUNTS__.detailsReady.push(Boolean(v.ready)) } })'],
    ['./issues.tsx', 'export const createIssues = () => ({ sync() {}, close() {}, publish() {}, pageId: null })'],
    ['../conversation/composer.ts', 'export const bindComposerInteractions = (_el, opts) => { globalThis.__TEST_COMPOSER_OPTS__ = opts }; export const fitTextarea = () => {}; export const observeTextareaWidth = () => {}'],
    ['./composer.ts', 'export const createComposer = ws => ({ reply() {}, cite() {}, selection() { return null }, text(v) { return v }, invalid: false, render() {}, focus() {}, input(e) { ws.editDraft(e.target.value) }, submit() {} })'],
    ['./composer-menu.ts', 'export const isSpellDraft = () => false'],
    ['./new-thread.ts', 'export const createNewThreadPicker = () => ({ sync() {}, show() { globalThis.__TEST_COUNTS__.newThreadShow++ } })'],
    ['./sidebar.ts', 'export const createSidebar = () => ({ sync() { globalThis.__TEST_COUNTS__.sidebarSync++ }, close() {}, target() {}, resetSearch() {}, reveal() {}, singleScope: false })'],
    ['./thread-item.ts', 'export const projectDisplayName = p => p?.name || ""'],
    ['./model-picker.ts', 'export const createModelPicker = () => ({ sync() {}, close() {} })'],
    ['./branch-toolbar.ts', 'export const createBranchToolbar = () => ({ sync() {}, close() {} })'],
    ['./usage.tsx', 'export const createUsage = () => ({ sync() {}, dispose() {} })'],
    ['./settings.ts', 'export const createWorkSettings = () => ({ sync() {} })'],
    ['./follow-ups.ts', 'export const createFollowUpControls = () => ({ submit() {}, render() {} })'],
    ['./spell-forge-inline.ts', 'export const createInlineSpellForge = () => ({ start() {}, sync() {}, dispose() {} })'],
    ['./bloodlust.ts', 'export const createBloodlustEffect = () => ({ trigger() {}, clear() {}, dispose() {} })'],
    ['./inspector.tsx', 'export const createInspector = () => ({ sync() {}, close() {}, dispose() {} })'],
    ['./link-tooltip.ts', 'export const installLinkTooltip = () => {}'],
    ['./timeline.ts', 'export const get = id => document.getElementById(id); export const element = (tag, text = "", cls = "") => { const e = document.createElement(tag); e.textContent = text; e.className = cls; return e }; export const patch = () => element("div"); export const providerLabel = {}; export const statusLabel = {}; export const createTimeline = () => ({ capture() { globalThis.__TEST_COUNTS__.timelineCapture++ }, show() { globalThis.__TEST_COUNTS__.timelineShow++ }, reveal() {}, revealTurn() {}, dismissSelection() {} })'],
    ['./monitor.tsx', 'export const mountMonitor = (_pane, ws, opts) => { globalThis.__TEST_MONITOR_OPTS__ = opts; return { show(v) { if (v) void ws.callMonitor({ days: 7 }) }, sync() {} } }'],
  ])
  const workDir = fileURLToPath(new URL('../', import.meta.url))
  const result = await build({
    entryPoints: [join(workDir, 'client.ts')],
    bundle: true, write: false, format: 'cjs', platform: 'node',
    define: {
      __WORK_TITLE_CHARS__: String(DESKTOP.work.maxTitleChars),
      'globalThis.__SETTLED_RETENTION__': JSON.stringify(DESKTOP.work.settledRetention),
      'globalThis.__WORK_MAX_REQUEST_BYTES__': String(DESKTOP.work.maxRequestBytes),
      'globalThis.__WORK_MAX_REQUEST_ID_CHARS__': String(DESKTOP.work.maxRequestIdChars),
    },
    plugins: [{
      name: 'mock-client-deps',
      setup(b) {
        b.onResolve({ filter: /^\./ }, args => {
          if (args.importer.endsWith('/client.ts') && mockCode.has(args.path)) {
            return { path: args.path, namespace: 'mock' }
          }
          if (args.importer.endsWith('/monitor-page.ts') && args.path === './monitor.tsx') {
            return { path: args.path, namespace: 'mock' }
          }
          return undefined
        })
        b.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({ contents: mockCode.get(args.path), loader: 'js' }))
      },
    }],
  })

  class FakeClassList {
    constructor() { this.set = new Set() }
    add(k) { this.set.add(k) }
    remove(k) { this.set.delete(k) }
    contains(k) { return this.set.has(k) }
    toggle(k, force) {
      const next = force === undefined ? !this.set.has(k) : Boolean(force)
      if (next) this.set.add(k); else this.set.delete(k)
      return next
    }
  }
  const elements = new Map()
  let focused = null
  class FakeEl {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase()
      this.id = id
      this.hidden = false
      this.disabled = false
      this.inert = false
      this.offsetWidth = 32
      this.value = ''
      this.textContent = ''
      this.title = ''
      this.className = ''
      this.dataset = {}
      this.style = {}
      this.attrs = new Map()
      this.classList = new FakeClassList()
      this.listeners = new Map()
      this.parentElement = null
      this.childrenMap = new Map()
      this.options = [{ textContent: '关闭' }]
      this.selectedOptions = [{ textContent: '关闭' }]
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    removeAttribute(k) { this.attrs.delete(k) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    dispatch(type, ev = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev)
    }
    querySelector(sel) { return this.childrenMap.get(sel) ?? null }
    querySelectorAll() { return [] }
    replaceChildren() {}
    append() {}
    focus() { focused = this }
  }
  class FakeButton extends FakeEl { constructor(id) { super('button', id) } }
  class FakeSelect extends FakeEl { constructor(id) { super('select', id) } }
  class FakeTextArea extends FakeEl { constructor(id) { super('textarea', id); this.maxLength = DESKTOP.work.maxDraftChars } }

  const make = (id, Ctor = FakeEl) => {
    const el = new Ctor(id === 'notice' || id === 'draftProject' ? 'select' : id === 'draft' ? 'textarea' : 'div', id)
    elements.set(id, el)
    return el
  }
  for (const id of [
    'menu', 'scrim', 'start', 'draftScratch', 'startScratch', 'new', 'quickNew', 'remove',
    'sessionsNav', 'companion', 'scheduledTasks', 'monitorNav', 'earlier', 'reconnect', 'retry',
    'send', 'cancel', 'retryTurn', 'work-surf', 'sidebar', 'issuePage', 'monitorPage', 'conversation',
    'draftBox', 'draftHeading', 'scratchHeading', 'projectName', 'directory', 'handoff', 'privacy',
    'permission', 'readiness', 'reason', 'reminder', 'attention', 'turnFailure', 'turnError',
    'approvals', 'saveStatus', 'feedback', 'error', 'title', 'location', 'status', 'heading', 'hint',
    'composer', 'toggleDetails', 'modelMenu', 'branchMenu', 'workspaceMenu', 'projectScope', 'citationComment',
  ]) {
    make(id, ['new', 'quickNew', 'draftScratch', 'start', 'startScratch', 'remove', 'earlier', 'reconnect', 'retry', 'send', 'cancel', 'retryTurn', 'sessionsNav', 'companion', 'scheduledTasks', 'monitorNav', 'menu'].includes(id) ? FakeButton : FakeEl)
  }
  make('notice', FakeSelect)
  make('draftProject', FakeSelect)
  const draftEl = make('draft', FakeTextArea)
  const monitorPageEl = elements.get('monitorPage')
  monitorPageEl.hidden = true
  const issuePageEl = elements.get('issuePage')
  issuePageEl.hidden = true
  const sidebarEl = elements.get('sidebar')
  const sidebarPane = new FakeEl('div', 'sidebarPane')
  sidebarEl.childrenMap.set('.sidebar-pane', sidebarPane)
  const mainEl = new FakeEl('main', 'main')
  const threadArea = new FakeEl('div', 'threadArea')
  mainEl.childrenMap.set('.thread-area', threadArea)
  monitorPageEl.parentElement = mainEl

  const docListeners = new Map()
  const mqListeners = []
  const body = new FakeEl('body', 'body')
  const docEl = new FakeEl('html', 'html')
  const document = {
    hidden: false,
    body,
    documentElement: docEl,
    hasFocus: () => true,
    getElementById: id => elements.get(id) ?? null,
    createElement: tag => new FakeEl(tag),
    querySelector: sel => sel === 'main' ? mainEl : null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    dispatchEvent() {},
  }
  const posted = []
  const win = {
    document,
    crypto: globalThis.crypto,
    webkit: {
      messageHandlers: {
        work: { postMessage: msg => posted.push(msg) },
      },
    },
    addEventListener() {},
    matchMedia: () => ({ addEventListener: (_t, fn) => mqListeners.push(fn) }),
    ChonkyFishUI: undefined,
    __TEST_COUNTS__: counts,
  }
  win.window = win
  const mod = { exports: {} }
  const context = {
    module: mod, exports: mod.exports, window: win, globalThis: win, document,
    process: { env: { NODE_ENV: 'test' } }, CustomEvent: typeof CustomEvent === 'function' ? CustomEvent : Event,
    HTMLElement: FakeEl, HTMLButtonElement: FakeButton, HTMLSelectElement: FakeSelect, HTMLTextAreaElement: FakeTextArea,
    Option: function FakeOption(text, value) { return { textContent: text, value, disabled: false, title: '' } },
    crypto: globalThis.crypto, queueMicrotask, setTimeout, clearTimeout, TextEncoder, TextDecoder, URL,
    EventTarget, Event, Promise, Map, Set, Object, Array, JSON, Date, Number, String, Boolean, Math, RegExp, Error, Reflect, Uint32Array,
  }
  vm.runInNewContext(result.outputFiles[0].text, context)

  // Resolve initial snapshot with an unread completed thread.
  const initSnap = posted.shift()
  assert.equal(initSnap.type, 'snapshot')
  const state = {
    revision: 1,
    projects: [{ id: 'p1', name: 'Fish', path: '/fish' }],
    threads: [{ id: 't1', projectId: 'p1', provider: 'codex', status: 'completed', turnId: 'turn-1', unread: true, title: 'T1', draft: '', messages: [] }],
    providers: { codex: { available: true } },
  }
  win.receiveWork({ requestId: initSnap.requestId, ok: true, state: structuredClone(state) })
  const readCmd = posted.find(c => c.type === 'markRead')
  assert.ok(readCmd, '会话页聚焦且可见时应标记已读')
  posted.length = 0
  state.threads[0].unread = false

  // Reset counters after initial render and type a draft in the conversation.
  counts.sidebarSync = 0
  counts.timelineShow = 0
  counts.timelineCapture = 0
  draftEl.value = '返回后仍在的草稿'
  win.__TEST_COMPOSER_OPTS__.onInput({ target: draftEl })

  // Invalid target is rejected without side effects.
  assert.equal(win.openWorkModule('invalid'), false)
  assert.equal(monitorPageEl.hidden, true)

  // Open monitor via native narrow interface: no snapshot request, no sidebar re-render, body.monitor-mode active, sidebarPane inert.
  assert.equal(win.openWorkModule('monitor'), true)
  assert.equal(monitorPageEl.hidden, false)
  assert.equal(body.classList.contains('monitor-mode'), true)
  assert.equal(sidebarPane.inert, true)
  assert.equal(threadArea.inert, true)
  assert.equal(posted.filter(c => c.type === 'snapshot').length, 0)
  assert.equal(posted.filter(c => c.type === 'callMonitor').length, 1)
  assert.equal(counts.sidebarSync, 0)
  assert.equal(counts.timelineCapture, 1, '进入监控前应捕获当前滚动锚点')
  assert.equal(counts.timelineShow, 0)
  assert.equal(counts.detailsReady.at(-1), false)
  assert.equal(focused, monitorPageEl)

  // While in monitor, workspace updates with unread thread must not re-render session list or mark read.
  posted.length = 0
  state.revision = 2
  state.threads[0].turnId = 'turn-2'
  state.threads[0].unread = true
  state.threads[0].title = 'T1 updated'
  win.receiveWork({ type: 'update', state: structuredClone(state) })
  assert.equal(counts.sidebarSync, 0, '监控模式收到更新不得重渲染会话列表')
  assert.equal(counts.timelineShow, 0, '监控模式收到更新不得重渲染时间线')
  assert.equal(posted.filter(c => c.type === 'markRead').length, 0, '监控模式不得自动标记已读')
  assert.equal(posted.filter(c => c.type === 'snapshot').length, 0, '监控模式不得请求会话列表')

  // Meta+N shortcut is ignored in monitor mode, and narrow-screen resize does not steal focus.
  for (const fn of docListeners.get('keydown') ?? []) {
    fn({ metaKey: true, ctrlKey: false, code: 'KeyN', key: 'n', defaultPrevented: false, repeat: false, isComposing: false, preventDefault() {} })
  }
  assert.equal(counts.newThreadShow, 0)
  focused = monitorPageEl
  for (const fn of mqListeners) fn()
  assert.equal(focused, monitorPageEl)

  // Session drawer button click is ignored while in monitor mode.
  elements.get('menu').dispatch('click')
  assert.equal(body.classList.contains('show-nav'), false)

  // Return to sessions via narrow interface: restores panes, syncs sidebar once, preserves draft, and marks unread read.
  assert.equal(win.openWorkModule('sessions'), true)
  await new Promise(resolve => queueMicrotask(resolve))
  assert.equal(monitorPageEl.hidden, true)
  assert.equal(body.classList.contains('monitor-mode'), false)
  assert.equal(sidebarPane.inert, false)
  assert.equal(threadArea.inert, false)
  assert.equal(draftEl.value, '返回后仍在的草稿')
  assert.equal(counts.sidebarSync, 1)
  assert.equal(counts.timelineCapture, 1, '返回会话恢复滚动前不得覆盖监控前捕获的锚点')
  assert.equal(counts.timelineShow, 1, '返回会话应执行一次时间线恢复')
  assert.equal(posted.filter(c => c.type === 'markRead').length, 1)

  // Rail button clicks share the exact same openWorkModule path.
  posted.length = 0
  elements.get('monitorNav').dispatch('click')
  assert.equal(monitorPageEl.hidden, false)
  assert.equal(posted.filter(c => c.type === 'callMonitor').length, 1)
  elements.get('sessionsNav').dispatch('click')
  assert.equal(monitorPageEl.hidden, true)
  assert.equal(draftEl.value, '返回后仍在的草稿')
})

test('后台工作巡检在 zh-CN→en→zh-CN 下刷新停止按钮、标题、详情与数量，保留控制行为与外部文本', async t => {
  const { pathToFileURL } = await import('node:url')
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'fish-bg-i18n-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  const built = await build({
    entryPoints: [fileURLToPath(new URL('../background.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{
      name: 'externalize-i18n',
      setup(b) {
        const sharedI18n = pathToFileURL(fileURLToPath(new URL('../../i18n.ts', import.meta.url))).href
        b.onResolve({ filter: /\/i18n\.ts$/ }, () => ({ path: sharedI18n, external: true }))
        b.onResolve({ filter: /^\.\.\/dialog\.ts$/ }, () => ({ path: 'dialog-stub', namespace: 'stub' }))
        b.onResolve({ filter: /^\.\/markdown\/message\.tsx$/ }, () => ({ path: 'markdown-stub', namespace: 'stub' }))
        b.onResolve({ filter: /^\.\/viewed-images\.tsx$/ }, () => ({ path: 'viewed-images-stub', namespace: 'stub' }))
        b.onResolve({ filter: /^\.\/computer\.ts$/ }, () => ({ path: 'computer-stub', namespace: 'stub' }))
        const stubModules = {
          'dialog-stub': 'export function dismissOnBackdrop() {}\nexport function showDialog(dialog) { dialog.open = true }',
          'markdown-stub': 'export function mountMessage() { return { update() {}, dispose() {} } }',
          'viewed-images-stub': 'export function createViewedImages() { return { update() {}, dispose() {} } }',
          'computer-stub': 'export function showComputer() {}',
        }
        b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubModules[args.path], loader: 'js' }))
      },
    }],
  })
  const out = join(dir, 'background.mjs')
  writeFileSync(out, built.outputFiles[0].text)
  const { createBackgroundView } = await import(pathToFileURL(out).href)

  function makeNode(tag, className = '') {
    const attrs = new Map()
    const listeners = new Map()
    const node = {
      tagName: String(tag).toUpperCase(),
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      dataset: {},
      className,
      hidden: false,
      disabled: false,
      open: false,
      title: '',
      scrollTop: 0,
      clientHeight: 200,
      scrollHeight: 200,
      parentNode: null,
      children: [],
      get textContent() {
        return this._text !== undefined ? this._text : this.children.map(c => c.textContent).join('')
      },
      set textContent(v) { this._text = String(v); this.children = [] },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.get(k) ?? null },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn) },
      close() { this.open = false; for (const fn of listeners.get('close') ?? []) fn() },
      append(...items) {
        delete this._text
        for (const raw of items) {
          if (raw == null || raw === '') continue
          const child = typeof raw === 'string' ? { textContent: raw, parentNode: null, remove() {} } : raw
          if (child.parentNode) child.remove()
          child.parentNode = this
          this.children.push(child)
        }
      },
      prepend(item) { this.insertBefore(item, this.children[0] || null) },
      insertBefore(raw, ref) {
        delete this._text
        const child = typeof raw === 'string' ? { textContent: raw, parentNode: null, remove() {} } : raw
        if (child.parentNode) child.remove()
        child.parentNode = this
        const idx = ref ? this.children.indexOf(ref) : -1
        if (idx < 0) this.children.push(child)
        else this.children.splice(idx, 0, child)
      },
      replaceChildren(...items) {
        delete this._text
        for (const c of this.children) c.parentNode = null
        this.children = []
        this.append(...items)
      },
      remove() {
        if (!this.parentNode) return
        const idx = this.parentNode.children.indexOf(this)
        if (idx >= 0) this.parentNode.children.splice(idx, 1)
        this.parentNode = null
      },
      querySelector(sel) {
        for (const child of this.children) {
          if (!child.tagName) continue
          if ((sel.startsWith('.') && child.className.split(/\s+/).includes(sel.slice(1))) || child.tagName === sel.toUpperCase()) return child
          const nested = child.querySelector(sel)
          if (nested) return nested
        }
        return null
      },
    }
    return node
  }

  const list = makeNode('div', 'background-list')
  const header = makeNode('header')
  const closeBtn = makeNode('button')
  header.append(closeBtn)
  const dialog = makeNode('dialog')
  dialog.append(header, list)
  const nodes = new Map([
    ['threadNow', makeNode('div')],
    ['backgroundTitle', makeNode('div')],
    ['backgroundElapsed', makeNode('span')],
    ['backgroundDetails', makeNode('button')],
    ['stopBackground', makeNode('button')],
    ['backgroundDialog', dialog],
  ])
  const prevDoc = globalThis.document
  globalThis.document = {
    documentElement: makeNode('html'),
    title: '',
    getElementById: id => nodes.get(id) || null,
    createElement: makeNode,
    createElementNS: (ns, tag) => Object.assign(makeNode(tag), { namespaceURI: ns }),
    querySelectorAll: () => [],
    dispatchEvent() {},
  }
  t.after(() => { syncLocale({ locale: 'zh-CN' }); if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc })

  const actions = []
  const openedAgents = []
  const bgView = createBackgroundView(
    {
      readStep: async () => 'RAW_STEP_OUTPUT',
      action: (type, payload) => actions.push({ type, payload }),
    },
    { openAgent: (_trigger, item) => openedAgents.push(item) },
  )
  t.after(() => { bgView.sync({ thread: null, ready: true, busy: false, running: false }) })
  const stopBtn = nodes.get('stopBackground')
  const titleEl = nodes.get('backgroundTitle')
  const detailsBtn = nodes.get('backgroundDetails')
  const timeEl = nodes.get('backgroundElapsed')

  // 1. Single command task with elapsed timer + stop / stopping toggle.
  const singleThread = {
    id: 'bg-thread',
    turnId: 'turn-1',
    status: 'running',
    backgroundHolding: false,
    backgroundStopping: false,
    background: [{ id: 'cmd-1', kind: 'command', label: 'npm run build', progress: '进度RAW', startedAt: Date.now() - 5000, updatedAt: 1 }],
  }
  syncLocale({ locale: 'zh-CN' })
  bgView.sync({ thread: singleThread, ready: true, busy: false, running: false })
  assert.equal(titleEl.textContent, '运行中 · npm run build  进度RAW')
  assert.ok(titleEl.querySelector('code'))
  assert.equal(stopBtn.textContent, '停止')
  assert.equal(stopBtn.disabled, false)
  assert.match(timeEl.textContent, /秒$/)

  syncLocale({ locale: 'en' })
  bgView.sync({ thread: singleThread, ready: true, busy: false, running: false })
  assert.equal(titleEl.textContent, 'Running · npm run build  进度RAW')
  assert.equal(titleEl.querySelector('code').textContent, 'npm run build')
  assert.equal(stopBtn.textContent, 'Stop')
  assert.match(timeEl.textContent, / s$/)

  stopBtn.onclick()
  assert.deepEqual(actions.pop(), { type: 'stopBackground', payload: { threadId: 'bg-thread', turnId: 'turn-1' } })

  // Stopping state uses background.stopping in both locales and disables button.
  const stoppingThread = { ...singleThread, backgroundStopping: true, backgroundHolding: true }
  bgView.sync({ thread: stoppingThread, ready: true, busy: false, running: true })
  assert.equal(stopBtn.textContent, 'Stopping…')
  assert.equal(stopBtn.disabled, true)
  syncLocale({ locale: 'zh-CN' })
  bgView.sync({ thread: stoppingThread, ready: true, busy: false, running: true })
  assert.equal(stopBtn.textContent, '正在停止…')

  // 2. Open dialog with multi-task list (subagent + 2 commands + monitor + background_task), switch zh-CN -> en -> zh-CN in place.
  const multiThread = {
    id: 'bg-thread',
    turnId: 'turn-2',
    provider: 'codex.main',
    status: 'running',
    backgroundWaiting: true,
    backgroundHolding: true,
    background: [
      { id: 'sub-1', kind: 'subagent', label: '子任务RAW', progress: 'SUB_RAW', updatedAt: 10 },
      { id: 'cmd-1', kind: 'command', label: 'echo 1', progress: '50%', updatedAt: 5 },
      { id: 'cmd-2', kind: 'command', label: 'echo 2', updatedAt: 4 },
      { id: 'mon-1', kind: 'monitor', label: 'mon-label', updatedAt: 3 },
      { id: 'tsk-1', kind: 'background_task', label: 'bg-label', updatedAt: 2 },
    ],
  }
  syncLocale({ locale: 'zh-CN' })
  bgView.sync({ thread: multiThread, ready: true, busy: false, running: true })
  detailsBtn.onclick()
  assert.equal(dialog.open, true)
  assert.equal(titleEl.textContent, '等待 · 1 个子智能体、2 条命令、1 个监控任务、1 个后台任务  子任务RAW · SUB_RAW')
  const firstCard = list.children[0]
  assert.ok(list.children[0].querySelector('button').textContent === '打开子智能体')
  assert.equal(list.children[1].querySelector('strong').textContent, '命令')
  assert.equal(list.children[1].querySelector('span').textContent, '运行中 · 50%')
  assert.equal(list.children[0].querySelector('span').textContent, '等待中')

  syncLocale({ locale: 'en' })
  bgView.sync({ thread: multiThread, ready: true, busy: false, running: true })
  assert.equal(list.children[0], firstCard, '语言切换不得重建后台详情卡片节点')
  assert.equal(titleEl.textContent, 'Waiting · 1 subagent, 2 commands, 1 monitor, 1 background task  子任务RAW · SUB_RAW')
  assert.equal(stopBtn.textContent, 'Stop')
  assert.equal(list.children[0].querySelector('button').textContent, 'Open subagent')
  assert.equal(list.children[0].querySelector('span').textContent, 'Waiting')
  assert.equal(list.children[1].querySelector('strong').textContent, 'Command')
  assert.equal(list.children[1].querySelector('span').textContent, 'Running · 50%')
  stopBtn.onclick()
  assert.deepEqual(actions.pop(), { type: 'cancel', payload: { threadId: 'bg-thread', turnId: 'turn-2' } })
  list.children[0].querySelector('button').onclick()
  assert.equal(dialog.open, false)
  assert.equal(openedAgents.length, 1)
  assert.equal(openedAgents[0].title, '子任务RAW')

  syncLocale({ locale: 'zh-CN' })
  bgView.sync({ thread: multiThread, ready: true, busy: false, running: true })
  assert.equal(titleEl.textContent, '等待 · 1 个子智能体、2 条命令、1 个监控任务、1 个后台任务  子任务RAW · SUB_RAW')
  assert.equal(stopBtn.textContent, '停止')
})
