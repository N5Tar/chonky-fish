import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { DESKTOP } from '../../../../../core/contracts/spec.js'
import { homePageHtml } from '../../../home-page.js'
import { workWindow } from '../../../work/manifest.js'
import { contextMonitorView, formatChars, formatDuration, monitorView } from '../algorithms/monitor.js'
import { memoryView, normalizeWorkTopicFilter, workTopicFilterValue, workTopicInfoOf, workTopicKey, zoneOf } from '../algorithms/memory-list.js'
import { projectIdentity, sidebarSections, sidebarTime } from '../algorithms/sidebar.js'
import { buildWorkPage } from '../build.mjs'
import { createWorkspace } from '../workspace.js'
import { createFollowUpControls } from '../follow-ups.js'
import { createIntake } from '../composer-files.js'
import { localImagePath } from '../../../work/algorithms/image-path.js'
import { viewedImages } from '../algorithms/viewed-images.js'
import { activityRows, liveStepLabel, workingTime } from '../algorithms/activity.js'
import { resolveTimelineMinimapAvailableGutter, resolveTimelineMinimapCurrentIndex,
  isTimelineMinimapTurnVisible, resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapIndexFromPointer, resolveTimelineMinimapHitStrip,
  resolveTimelineMinimapNavigationInteractive } from '../algorithms/timeline-minimap.ts'
import { isWebTab, nextTerminalNumber, tabRange, moveTabs, groupSorting, afterClosing, scrollStep, wheelDistance } from '../algorithms/inspector-tabs.js'
import { inspectorFocusWidth, resolveWorkZone, stepInspectorSpring } from '../algorithms/inspector.js'
import { extractIssueHeadings, summarizeIssueNote } from '../algorithms/issue-digest.js'
import { foldTurns } from '../algorithms/turn-fold.js'
import { isValidSettledRetentionDays } from '../../../work/algorithms/settled-retention.js'
import { normalizeSettledRetentionDays, parseSettledRetentionDaysInput } from '../algorithms/settled-retention.js'
import { mountSettledRetentionSettings } from '../settled-retention-settings.js'
import { AGENT_AVATAR_IDS, resolveAgentGroupRoster, resolveAgentPersona, resolveThreadAvatar } from '../algorithms/agent-persona.js'
import { messageSpeaker, messageSpeakerSignature, resolveMessageAvatarLayout, resolveMessageSpeakers } from '../algorithms/message-speaker.js'
import { syncLocale } from '../../i18n.js'
import { cachedWorktreeMatches, isReusableWorktreeThread, normalizeThreadMenuRequest, resolveThreadWorktreeTarget, threadContextMenuSpec } from '../algorithms/worktree-session.js'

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
const fixture = (state = { projects: [project], threads: [thread('a'), thread('b', 'agy')] }, initialSelection) => {
  const sent = []
  const model = createWorkspace({
    post: command => sent.push(command), prefix: 'page', changed() {}, initialSelection,
    maxDraftChars: DESKTOP.work.maxDraftChars, maxRequestBytes: DESKTOP.work.maxRequestBytes,
    maxRequestIdChars: DESKTOP.work.maxRequestIdChars, settledRetention: DESKTOP.work.settledRetention,
  })
  const reply = (command, fields) => model.receive({ requestId: command.requestId, ok: true, state: structuredClone(state), ...fields })
  model.action('snapshot')
  reply(sent.shift())
  return { model, sent, reply, state }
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
    for (const id of ['send', 'cancel', 'notice', 'approvals', 'review', 'refreshModels', 'agyPermission', 'permissionMenu', 'agentAvatar']) assert.ok(html.includes('id="' + id + '"'), id)
    assert.doesNotMatch(html, /--cf-main-avatar/)
    assert.doesNotMatch(html, /\.msg-avatar-art/)
    assert.match(html, /id="companion"[\s\S]*?<img src="data:image\/(?:webp|png);base64,[A-Za-z0-9+/=]+"/)
    for (const avatarId of AGENT_AVATAR_IDS) {
      assert.match(html, new RegExp(`--agent-avatar-${avatarId}:url\\("data:image/webp;base64,[A-Za-z0-9+/=]+"\\)`), 'missing embedded avatar ' + avatarId)
    }
    assert.match(html, /\.message\.user\s*>\s*\.body,\s*\.message\.user\s*>\s*\.msg-main\s*>\s*\.body/)
    assert.match(html, /\.msg-avatar\.is-owner/)
    assert.match(html, /\.msg-avatar\.is-owner\s+img\s*\{[^}]*object-fit:\s*cover/)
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
    const personaSource = readFileSync(new URL('../algorithms/agent-persona.js', import.meta.url), 'utf8')
    const threadFnBody = personaSource.slice(personaSource.indexOf('export function resolveThreadAvatar'))
    assert.doesNotMatch(threadFnBody, /AGENT_AVATAR_IDS/)
    const timelineSource = readFileSync(new URL('../timeline.js', import.meta.url), 'utf8')
    assert.doesNotMatch(timelineSource, /Math\.random/)
    assert.match(timelineSource, /get\('companion'\)\?\.querySelector\('img'\)\?\.getAttribute\('src'\)/)
    assert.match(timelineSource, /\.\.\/conversation\/timeline\.js/)
    assert.match(timelineSource, /\.\.\/conversation\/row\.js/)
    const chatPanel = html.match(/<section data-panel="chat"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? ''
    for (const id of ['settledRetentionGroup', 'settledRetentionDays', 'saveSettledRetention', 'settledRetentionWarning']) {
      assert.equal(html.split('id="' + id + '"').length - 1, 1, id)
      assert.ok(chatPanel.includes('id="' + id + '"'), id + ' 应在工作台聊天设置中')
    }
    assert.match(chatPanel, /保留天数/)
    assert.match(html, /默认开启，开启或缩短保留天数后，已有且到期的收尾会话也会被永久删除/)
    assert.match(html, /保留项目文件及 Git 工作树/)
    assert.doesNotMatch(html, /__SETTLED_RETENTION__/)
    const toolsOrder = ['id="attach"', 'id="agyPermission"', 'id="voiceLevel"', 'id="modelPicker"', 'id="dictate"', 'id="send"']
      .map(marker => html.indexOf(marker))
    assert.ok(toolsOrder.every((pos, idx) => pos >= 0 && (idx === 0 || pos > toolsOrder[idx - 1])), 'composer toolbar order')
    assert.match(html, /<button[^>]*id="agyPermission"[^>]*aria-controls="permissionMenu"/)
    assert.match(html, /#agyPermission,\s*#modelPicker\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/)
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
      if (!/\.(?:js|jsx|ts)$/.test(source) || source.startsWith('tests/')) continue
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
  const settle = sent.shift()
  assert.deepEqual(settle, { type: 'setSettled', threadId: 'b', settled: true, requestId: 'page-2' })
  b.settledAt = '2026-12-14T01:00:00Z'
  reply(settle)
  assert.equal(model.view().thread.id, 'a')
  assert.equal(model.view().draft, '继续写当前问题')
  assert.equal(sidebarSections(model.view(), new Set(), '').settled[0].item.id, 'b')
  model.action('setSettled', { threadId: 'b', settled: false })
  const restore = sent.shift()
  assert.equal(restore.settled, false)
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
  assert.equal(model.view().thread.id, 'd')
  assert.equal(model.view().draft, '')
  assert.deepEqual(model.view().drafts, [])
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
  assert.equal(model.view().thread.id, 'a')
  assert.equal(model.view().draft, '')
  assert.deepEqual(model.view().drafts, [])
  model.select('q', 'd')
  assert.equal(model.view().thread.id, 'd')
  assert.equal(model.view().draft, '')
  model.select('p', 'a')
  model.receive({ type: 'disconnected' })
  model.action('snapshot')
  const snapshot = sent.shift()
  assert.equal(snapshot.type, 'snapshot')
  reply(snapshot)
  assert.equal(model.view().thread.id, 'a')
  assert.equal(model.view().draft, '')
  assert.deepEqual(sent, [])
})

test('可恢复空白输入页，缓存指向已删除或其他项目的会话时回退到可用记录', () => {
  const state = { projects: [project, secondProject], threads: [thread('a'), { ...thread('b'), projectId: 'q' }], providers }
  const { model, sent } = fixture(state, { projectId: 'q', threadId: null })
  assert.equal(model.view().project.id, 'q')
  assert.equal(model.view().thread.isDraft, true)
  assert.equal(model.view().persisted, false)
  assert.deepEqual(sent, [])
  for (const threadId of ['missing', 'a']) {
    assert.equal(fixture(state, { projectId: 'q', threadId }).model.view().thread.id, 'b')
  }
  assert.equal(fixture(state, { projectId: 'missing', threadId: 'b' }).model.view().thread.id, 'a')
})

test('AGY 权限选择在发送前仅保存权限元数据，不把输入保存为草稿', () => {
  const item = { ...thread('a', 'agy'), status: 'idle', agyPermission: 'full' }
  const { model, sent, reply } = fixture({ projects: [project], threads: [item], providers })
  model.action('setAgyPermission', 'ask')
  model.editDraft('hello')
  assert.equal(model.view().thread.agyPermission, 'ask')
  model.action('startTurn')
  const save = sent.shift()
  assert.equal(save.type, 'saveDraft')
  assert.equal(save.draft, '')
  assert.equal(save.agyPermission, 'ask')
  assert.equal(sent.length, 0)
  Object.assign(item, { agyPermission: 'ask' })
  reply(save)
  const start = sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(start.draft, 'hello')
  assert.equal(start.expectedDraft, '')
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
  assert.equal(model.view().thread.isDraft, true)
  assert.equal(model.view().persisted, false)
  model.action('setModel', { provider: 'arbitrary', model: '' })
  model.action('execute')
  assert.equal(model.view().thread.provider, 'codex')
  model.action('setModel', { provider: 'agy', model: '' })
  model.action('newSession')
  assert.equal(model.view().thread.id, id)
  assert.equal(model.view().thread.provider, 'agy')
  assert.equal(sent.length, 0)
  model.editDraft('整理报告\n范围待定')
  model.action('newSession', project.id)
  assert.equal(sent.length, 0)
  const next = model.view().thread.id
  assert.notEqual(next, id)
  assert.equal(model.view().thread.provider, 'agy')
  assert.equal(model.view().draft, '')
  assert.deepEqual(model.view().drafts, [])
  model.action('startTurn')
  assert.equal(sent.length, 0)
  model.editDraft('首发内容')
  model.action('startTurn')
  const save = sent.shift()
  assert.deepEqual(save, { type: 'saveSessionDraft', requestId: 'page-3', threadId: next,
    projectId: project.id, provider: 'agy', draft: '' })
  state.threads.unshift(savedDraft(save))
  reply(save)
  const start = sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(start.draft, '首发内容')
  assert.equal(start.expectedDraft, '')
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
  assert.equal(model.view().thread.id, original)
  assert.equal(model.view().project.id, 'q')
  assert.equal(model.view().thread.provider, 'agy')
  assert.equal(sent.length, 0)
  model.editDraft('换个项目')
  model.action('moveSessionDraft', 'p')
  assert.equal(sent.length, 0)
  assert.equal(model.view().thread.id, original)
  assert.equal(model.view().project.id, 'p')
  assert.equal(model.view().draft, '换个项目')
  model.action('chooseProject')
  reply(sent.shift(), { projectId: 'p' })
  assert.equal(model.view().thread.id, 'a')
  assert.equal(model.view().draft, '')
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
  const save = sent.shift()
  assert.equal(save.type, 'saveSessionDraft')
  assert.equal(save.provider, 'agy')
  assert.equal(save.draft, '')
  state.threads.push(savedDraft(save))
  reply(save)
  const start = sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(start.threadId, save.threadId)
  assert.equal(start.draft, '写周报')
  assert.equal(start.expectedDraft, '')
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
  const first = sent.shift()
  assert.equal(first.type, 'saveSessionDraft')
  assert.equal(first.provider, 'agy')
  assert.equal(first.model, 'pro')
  assert.equal(first.draft, '')
  state.threads = [{ ...savedDraft(first), model: 'fast' }]
  reply(first)
  assert.equal(sent.length, 0)
  assert.equal(model.view().thread.model, 'pro')
  assert.equal(model.view().draft, '处理文档，补充摘要')
  assert.match(model.view().error, /未能确认会话设置已保存/)
  model.action('startTurn')
  const retry = sent.shift()
  assert.equal(retry.type, 'saveSessionDraft')
  assert.equal(retry.model, 'pro')
  assert.equal(retry.draft, '')
  state.threads = [savedDraft(retry)]
  reply(retry)
  const start = sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(start.draft, '处理文档，补充摘要')
  assert.equal(start.expectedDraft, '')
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
  const first = sent.shift()
  assert.equal(first.model, 'pro')
  assert.equal(first.effort, 'high')
  assert.equal(first.draft, '')
  state.threads = [savedDraft(first)]
  reply(first)
  const start = sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(start.draft, '起草')
  Object.assign(state.threads[0], { isDraft: false, status: 'completed', turnId: 't-1' })
  reply(start)
  pick('high', 'other')
  model.action('newSession')
  assert.equal(model.view().thread.effort, 'high')
  assert.equal(model.view().thread.model, 'other')
})

test('缓存里缺少所选档位且有遗留旧草稿时，打开为空不回填，新输入发送前仅保存强度元数据', () => {
  const row = { ...thread('a'), status: 'completed', model: 'pro', effort: 'high', draft: '继续' }
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [row], providers: {
    codex: { available: true, modelsStatus: 'ready', models: [{ id: 'pro', efforts: ['medium'] }] },
  } })
  assert.equal(model.view().draft, '')
  assert.equal(model.view().canSend, false)
  assert.equal(model.view().thread.effort, 'high')
  model.editDraft('新指令')
  assert.equal(model.view().canSend, true)
  model.action('setModel', { provider: 'codex', model: 'pro', effort: 'medium' })
  model.action('startTurn')
  const save = sent.shift()
  assert.equal(save.type, 'saveDraft')
  assert.equal(save.effort, 'medium')
  assert.equal(save.draft, '继续')
  state.threads[0].effort = save.effort
  reply(save)
  const start = sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(start.draft, '新指令')
  assert.equal(start.expectedDraft, '继续')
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
  assert.equal(model.view().canSend, true)
  assert.equal(model.view().thread.model, 'old')
  model.action('setModel', { provider: 'agy', model: 'fast' })
  assert.equal(model.view().thread.provider, 'agy')
  assert.equal(sent.length, 0)
  model.action('setModel', { provider: 'codex', model: 'new' })
  assert.equal(model.view().draft, '继续写')
  model.action('startTurn')
  const save = sent.shift()
  assert.equal(save.type, 'saveDraft')
  assert.equal(save.model, 'new')
  assert.equal(save.draft, '')
  Object.assign(row, { model: save.model })
  reply(save)
  const start = sent.shift()
  assert.equal(start.type, 'startTurn')
  assert.equal(start.draft, '继续写')
})

test('首发取消保留当前内存输入且不写入草稿，重试沿用新会话 ID，受理期间的新输入仅保留在当前会话', () => {
  const { model, sent, state, reply } = fixture({ projects: [project], threads: [], providers })
  model.editDraft('第一条')
  model.action('startTurn')
  model.action('startTurn')
  const save = sent.shift()
  assert.equal(save.type, 'saveSessionDraft')
  assert.equal(save.draft, '')
  assert.equal(sent.length, 0)
  state.threads.push(savedDraft(save))
  reply(save)
  const cancelled = sent.shift()
  assert.equal(cancelled.type, 'startTurn')
  assert.equal(cancelled.draft, '第一条')
  reply(cancelled, { ok: false, cancelled: true })
  assert.equal(model.view().draft, '第一条')
  assert.equal(model.view().thread.isDraft, true)
  model.action('startTurn')
  const retry = sent.shift()
  assert.equal(retry.threadId, save.threadId)
  assert.notEqual(retry.inputId, cancelled.inputId)
  model.editDraft('下一条')
  Object.assign(state.threads[0], { isDraft: false, draft: '', status: 'running', turnId: 'accepted' })
  reply(retry)
  assert.equal(model.view().thread.isDraft, false)
  assert.equal(model.view().draft, '下一条')
  assert.deepEqual(model.view().drafts, [])
  assert.equal(sent.length, 0)
})

test('切换线程不串入输入、切回不自动恢复，且无后台保存请求', () => {
  const { model, sent } = fixture()
  model.editDraft('会话 A 未发内容')
  model.select('p', 'b')
  assert.equal(model.view().thread.id, 'b')
  assert.equal(model.view().draft, '')
  model.editDraft('会话 B 未发内容')
  model.select('p', 'a')
  assert.equal(model.view().thread.id, 'a')
  assert.equal(model.view().draft, '')
  model.select('p', 'b')
  assert.equal(model.view().thread.id, 'b')
  assert.equal(model.view().draft, '')
  assert.deepEqual(sent, [])
})

test('失效目录仍允许查看现有线程并编辑当前输入，不触发保存请求', async () => {
  const { model, sent } = fixture({ projects: [{ ...project, unavailable: true }], threads: [thread('a')] })
  model.action('newSession')
  assert.equal(model.view().thread.id, 'a')
  model.editDraft('保留在内存')
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(sent.length, 0)
  assert.equal(model.view().draft, '保留在内存')
  assert.equal(model.view().canSend, false)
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
  assert.equal(model.view().thread.id, 'b')
  assert.equal(model.view().error, '')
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
  for (const gap of [60, 85, 100]) {
    assert.equal(resolveMessageAvatarLayout(gap, gap, 51), 'outside')
    const available = resolveTimelineMinimapAvailableGutter(gap, 51)
    assert.equal(available, 8)
    assert.equal(resolveTimelineMinimapHasPersistentGutter(available), false)
    const strip = resolveTimelineMinimapHitStrip(available)
    assert.deepEqual(strip, { left: 0, width: 8 })
    assert.equal(resolveTimelineMinimapNavigationInteractive(strip.width), false)
  }
  assert.equal(resolveMessageAvatarLayout(51, 51, 51), 'outside')
  assert.deepEqual(resolveTimelineMinimapHitStrip(resolveTimelineMinimapAvailableGutter(51, 51)), { left: 0, width: 0 })
  assert.equal(resolveMessageAvatarLayout(50.9, 60, 51), 'header')
  assert.equal(resolveMessageAvatarLayout(60, 50.9, 51), 'header')
  assert.equal(resolveMessageAvatarLayout(16, 16, 51), 'header')
  assert.equal(resolveMessageAvatarLayout(85, 85, 0), 'header')
  assert.equal(resolveMessageAvatarLayout(NaN, 85, 51), 'header')
  // 107px（剩余 56px = 32 起点 + 24 悬停条）及 1280px（125px / 滚动条后右侧 108px）保留常显交互索引。
  const boundary = resolveTimelineMinimapAvailableGutter(107, 51)
  assert.equal(boundary, 56)
  assert.equal(resolveTimelineMinimapHasPersistentGutter(boundary), true)
  assert.deepEqual(resolveTimelineMinimapHitStrip(boundary), { left: 32, width: 24 })
  assert.equal(resolveTimelineMinimapNavigationInteractive(24), true)
  assert.equal(resolveMessageAvatarLayout(125, 108, 51), 'outside')
  const desktop = resolveTimelineMinimapAvailableGutter(125, 51)
  assert.equal(desktop, 74)
  assert.equal(resolveTimelineMinimapHasPersistentGutter(desktop), true)
  assert.deepEqual(resolveTimelineMinimapHitStrip(desktop), { left: 32, width: 40 })
  assert.equal(resolveTimelineMinimapNavigationInteractive(40), true)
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
  const { shortcutLabel, fileManagerLabel, isWindowsPlatform } = await import('../algorithms/shortcut.js')
  assert.equal(isWindowsPlatform({ platform: 'Win32' }), true)
  assert.equal(isWindowsPlatform({ platform: 'MacIntel' }), false)
  assert.equal(shortcutLabel('⌘⇧G', false), '⌘⇧G')
  assert.equal(shortcutLabel('⌘⇧G', true), 'Ctrl+Shift+G')
  assert.equal(shortcutLabel('⌘O', true), 'Ctrl+O')
  assert.equal(shortcutLabel('⌘点击', true), 'Ctrl+点击')
  assert.equal(shortcutLabel('⌘Enter', true), 'Alt+Enter')
  assert.equal(shortcutLabel('⇧Enter', true), 'Shift+Enter')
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
  assert.deepEqual(memoryView(items, { query: 'CSP' }, 0, 10).rows.map(r => r.item.id), ['pit-1'])
  assert.deepEqual(memoryView(items, { query: '安全 DOM' }, 0, 10).rows.map(r => r.item.id), ['pit-1'])
  assert.deepEqual(memoryView(items, { query: 'test:work-ui' }, 0, 10).rows.map(r => r.item.id), ['wf-1'])
  assert.deepEqual(memoryView(items, { query: '不要加额外库' }, 0, 10).rows.map(r => r.item.id), ['pref-1'])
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
          projectId: 'proj-alpha',
          residentChars: 4320,
          budgetChars: 4000,
          truncated: true,
          zones: {
            preferences: { count: 3, chars: 1200 },
            pitfalls: { count: 4, chars: 1820 },
            workflows: { count: 2, chars: 1300 },
            episodes: { count: 15 },
          },
          turns: 6,
          injectedResidentChars: 24000,
        },
        {
          projectId: 'unmapped-project-identifier-9999',
          residentChars: 1000,
          budgetChars: 4000,
          truncated: false,
          zones: {
            preferences: { count: 2, chars: 600 },
            pitfalls: { count: 1, chars: 400 },
            workflows: { count: 0, chars: 0 },
            episodes: { count: 4 },
          },
          turns: 4,
          injectedResidentChars: 4000,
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

test('收尾保留天数校验与规范化直接消费 DESKTOP.work.settledRetention，接受 0 和 1..3650 整数并拒绝非法输入', () => {
  const policy = DESKTOP.work.settledRetention
  assert.equal(normalizeSettledRetentionDays(undefined, policy), policy.defaultDays)
  assert.equal(normalizeSettledRetentionDays(null, policy), policy.defaultDays)
  assert.equal(normalizeSettledRetentionDays(-1, policy), policy.defaultDays)
  assert.equal(normalizeSettledRetentionDays(policy.maxDays + 1, policy), policy.defaultDays)
  assert.equal(normalizeSettledRetentionDays(String(policy.defaultDays), policy), policy.defaultDays)
  assert.equal(normalizeSettledRetentionDays(policy.disabledValue, policy), policy.disabledValue)
  assert.equal(normalizeSettledRetentionDays(policy.minDays, policy), policy.minDays)
  assert.equal(normalizeSettledRetentionDays(policy.maxDays, policy), policy.maxDays)

  for (const valid of [policy.disabledValue, policy.minDays, policy.defaultDays, policy.maxDays]) {
    assert.equal(isValidSettledRetentionDays(valid, policy), true)
  }
  for (const invalid of [-1, 0.5, policy.maxDays + 1, NaN, Infinity, String(policy.defaultDays), null, undefined]) {
    assert.equal(isValidSettledRetentionDays(invalid, policy), false)
  }

  assert.deepEqual(parseSettledRetentionDaysInput(String(policy.disabledValue), policy), { ok: true, days: policy.disabledValue })
  assert.deepEqual(parseSettledRetentionDaysInput(` ${policy.minDays} `, policy), { ok: true, days: policy.minDays })
  assert.deepEqual(parseSettledRetentionDaysInput(String(policy.maxDays), policy), { ok: true, days: policy.maxDays })
  assert.deepEqual(parseSettledRetentionDaysInput('', policy), { ok: false, code: 'empty' })
  assert.deepEqual(parseSettledRetentionDaysInput('   ', policy), { ok: false, code: 'empty' })
  for (const bad of ['-1', '3.5', '1e2', '30d', '+7', '1 0']) {
    assert.deepEqual(parseSettledRetentionDaysInput(bad, policy), { ok: false, code: 'invalid' })
  }
  assert.deepEqual(parseSettledRetentionDaysInput(String(policy.maxDays + 1), policy), { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays })
  assert.deepEqual(parseSettledRetentionDaysInput('999999999999999999', policy), { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays })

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

  await assert.rejects(() => model.setSettledRetentionDays(-1), new RegExp(`${policy.disabledValue}.*${policy.minDays}.*${policy.maxDays}`))
  await assert.rejects(() => model.setSettledRetentionDays(policy.maxDays + 1), new RegExp(`${policy.disabledValue}.*${policy.minDays}.*${policy.maxDays}`))
  await assert.rejects(() => model.setSettledRetentionDays('7'), new RegExp(`${policy.disabledValue}.*${policy.minDays}.*${policy.maxDays}`))
  assert.equal(sent.length, 0)

  // Save with snapshot refresh removes expired settled threads and updates top-level settledRetentionDays.
  const saving = model.setSettledRetentionDays(7)
  const command = sent.shift()
  assert.deepEqual(command, { type: 'setSettledRetentionDays', days: 7, requestId: 'page-2' })
  assert.equal(typeof command.days, 'number')
  state.revision = 2
  state.settledRetentionDays = 7
  state.threads = [thread('a')]
  model.receive({ requestId: command.requestId, ok: true, state: structuredClone(state) })
  assert.equal(await saving, 7)
  assert.equal(model.view().state.settledRetentionDays, 7)
  assert.deepEqual(model.view().state.threads.map(item => item.id), ['a'])

  // If backend responds ok without state, workspace triggers a snapshot refresh.
  const fallback = model.setSettledRetentionDays(policy.disabledValue)
  const disableCmd = sent.shift()
  assert.deepEqual(disableCmd, { type: 'setSettledRetentionDays', days: policy.disabledValue, requestId: 'page-3' })
  model.receive({ requestId: disableCmd.requestId, ok: true })
  assert.equal(await fallback, policy.disabledValue)
  const refreshCmd = sent.shift()
  assert.equal(refreshCmd.type, 'snapshot')
  state.revision = 3
  state.settledRetentionDays = policy.disabledValue
  model.receive({ requestId: refreshCmd.requestId, ok: true, state: structuredClone(state) })
  assert.equal(model.view().state.settledRetentionDays, policy.disabledValue)

  // Backend error propagates without mutating snapshot.
  const failing = model.setSettledRetentionDays(14)
  const failCmd = sent.shift()
  model.receive({ requestId: failCmd.requestId, ok: false, error: '写入设置失败' })
  await assert.rejects(() => failing, /写入设置失败/)
  assert.equal(model.view().state.settledRetentionDays, policy.disabledValue)

  // action() compatibility validates days and sends identical payload.
  model.action('setSettledRetentionDays', policy.maxDays + 1)
  assert.equal(sent.length, 0)
  model.action('setSettledRetentionDays', 90)
  const actionCmd = sent.shift()
  assert.deepEqual(actionCmd, { type: 'setSettledRetentionDays', days: 90, requestId: 'page-6' })
  state.revision = 4
  state.settledRetentionDays = 90
  model.receive({ requestId: actionCmd.requestId, ok: true, state: structuredClone(state) })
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
    ['', /请输入保留天数/],
    ['3.5', /有效整数/],
    ['-2', /有效整数/],
    [String(policy.maxDays + 1), new RegExp(`${policy.minDays} 至 ${policy.maxDays}`)],
  ]) {
    nodes.settledRetentionDays.value = bad
    nodes.settledRetentionDays.dispatchEvent(new Event('input'))
    assert.equal(nodes.saveSettledRetention.disabled, false)
    nodes.saveSettledRetention.dispatchEvent(new Event('click'))
    assert.equal(calls.length, 0)
    assert.equal(nodes.settledRetentionDays.getAttribute('aria-invalid'), 'true')
    assert.equal(nodes.settledRetentionFeedback.hidden, false)
    assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'alert')
    assert.match(nodes.settledRetentionFeedback.textContent, pattern)
  }

  // Valid input clears validation error, submits via Enter, disables controls while saving, then refreshes on resolve.
  nodes.settledRetentionDays.value = '7'
  nodes.settledRetentionDays.dispatchEvent(new Event('input'))
  assert.equal(nodes.settledRetentionFeedback.hidden, true)
  assert.equal(nodes.settledRetentionDays.getAttribute('aria-invalid'), null)
  const enter = new Event('keydown', { cancelable: true })
  enter.key = 'Enter'
  enter.isComposing = false
  nodes.settledRetentionDays.dispatchEvent(enter)
  assert.equal(enter.defaultPrevented, true)
  assert.deepEqual(calls, [7])
  assert.equal(nodes.settledRetentionDays.disabled, true)
  assert.equal(nodes.saveSettledRetention.disabled, true)
  assert.match(nodes.saveSettledRetention.textContent, /保存中/)
  resolver.resolve(7)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(nodes.settledRetentionDays.disabled, false)
  assert.equal(nodes.settledRetentionDays.value, '7')
  assert.equal(nodes.saveSettledRetention.disabled, true)
  assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'status')
  assert.match(nodes.settledRetentionFeedback.textContent, /7 天/)

  // Failed save keeps user draft, displays backend error, and allows immediate retry.
  nodes.settledRetentionDays.value = String(policy.disabledValue)
  nodes.settledRetentionDays.dispatchEvent(new Event('input'))
  // Background snapshot push must not overwrite user's unsaved draft.
  control.sync({ ready: true, busy: false, state: { supportsSettlement: true, settledRetentionDays: 7 } })
  assert.equal(nodes.settledRetentionDays.value, String(policy.disabledValue))
  nodes.saveSettledRetention.dispatchEvent(new Event('click'))
  assert.deepEqual(calls, [7, policy.disabledValue])
  resolver.reject(new Error('磁盘只读，保存失败'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(nodes.settledRetentionDays.value, String(policy.disabledValue))
  assert.equal(nodes.settledRetentionDays.getAttribute('aria-invalid'), null)
  assert.equal(nodes.saveSettledRetention.disabled, false)
  assert.equal(nodes.settledRetentionFeedback.getAttribute('role'), 'alert')
  assert.equal(nodes.settledRetentionFeedback.textContent, '磁盘只读，保存失败')

  // Retry succeeds and reflects disabled state (0).
  nodes.saveSettledRetention.dispatchEvent(new Event('click'))
  assert.deepEqual(calls, [7, policy.disabledValue, policy.disabledValue])
  resolver.resolve(policy.disabledValue)
  await Promise.resolve()
  await Promise.resolve()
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
  nodes.settledRetentionDays.value = '15'
  nodes.settledRetentionDays.dispatchEvent(new Event('input'))
  control.reset()
  assert.equal(nodes.settledRetentionDays.value, String(policy.disabledValue))
  assert.equal(nodes.settledRetentionFeedback.hidden, true)
  control.sync({ ready: true, busy: false, state: { supportsSettlement: false, settledRetentionDays: policy.disabledValue } })
  assert.equal(group.hidden, true)
})

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { renderToStaticMarkup } from 'react-dom/server'
import React from 'react'

test('记忆归属算法支持通用、多工作主题、未归属旧记录、去重计数、边界及异常值隔离', () => {
  assert.deepEqual(workTopicInfoOf(null), { scope: 'unassigned', topics: [], invalid: false })
  assert.deepEqual(workTopicInfoOf({}), { scope: 'unassigned', topics: [], invalid: false })
  assert.deepEqual(workTopicInfoOf({ workTopics: null }), { scope: 'unassigned', topics: [], invalid: false })
  assert.deepEqual(workTopicInfoOf({ workTopics: [] }), { scope: 'general', topics: [], invalid: false })
  assert.deepEqual(workTopicInfoOf({ workTopics: ['记忆系统'] }), { scope: 'topics', topics: ['记忆系统'], invalid: false })
  assert.deepEqual(workTopicInfoOf({ workTopics: [' 记忆系统 ', '记忆系统', '智能体编排'] }), {
    scope: 'topics', topics: ['记忆系统', '智能体编排'], invalid: false,
  })
  // Non-array or blank/corrupt entries must fall back to unassigned, never masquerade as general.
  for (const bad of ['记忆系统', {}, 42, true]) {
    assert.deepEqual(workTopicInfoOf({ workTopics: bad }), { scope: 'unassigned', topics: [], invalid: true })
  }
  for (const badList of [['', '   '], [null, undefined, 123]]) {
    assert.deepEqual(workTopicInfoOf({ workTopics: badList }), { scope: 'unassigned', topics: [], invalid: true })
  }
  assert.deepEqual(workTopicInfoOf({ workTopics: [null, 42, '', '记忆系统', '  ', '智能体编排'] }), {
    scope: 'topics', topics: ['记忆系统', '智能体编排'], invalid: true,
  })

  // Prefixed topic keys avoid collisions with reserved scopes.
  assert.equal(workTopicFilterValue('general'), 'topic:general')
  assert.equal(workTopicFilterValue(' 记忆系统 '), 'topic:记忆系统')
  assert.equal(workTopicFilterValue('   '), 'all')
  assert.equal(normalizeWorkTopicFilter('general'), 'general')
  assert.equal(normalizeWorkTopicFilter('unassigned'), 'unassigned')
  assert.equal(normalizeWorkTopicFilter('topic:general'), 'topic:general')
  assert.equal(normalizeWorkTopicFilter('topic: 记忆系统 '), 'topic:记忆系统')
  assert.equal(normalizeWorkTopicFilter('topic:'), 'all')
  assert.equal(normalizeWorkTopicFilter('unknown'), 'all')
  assert.equal(normalizeWorkTopicFilter(null), 'all')

  const items = [
    { id: 'g1', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '先复述对齐需求',
      body: '先复述再动手', workTopics: [], evidence: [{ quote: '每次先复述', role: 'user' }] },
    { id: 'm1', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '全局记忆开关策略',
      body: '统一跟随全局设置', workTopics: ['记忆系统'] },
    { id: 'm2', zone: 'pitfalls', projectId: 'p1', project: 'ChonkyFish', topic: '记忆保存错误提示',
      mistake: '吞掉错误', fix: '提示重试', workTopics: ['记忆系统', '记忆系统'] },
    { id: 'a1', zone: 'workflows', projectId: 'p1', project: 'ChonkyFish', topic: '智能体分工与角色头像',
      steps: ['按角色分配头像'], workTopics: ['智能体编排'] },
    { id: 'ma1', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '跨模块协作约定',
      body: '编排读取记忆前先检查开关', workTopics: ['记忆系统', '智能体编排'],
      evidence: [{ quote: '保持职责正交', role: 'user' }] },
    { id: 'legacy-pref', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '旧常驻偏好',
      body: '没有 workTopics 字段' },
    { id: 'ep1', projectId: 'p1', project: 'ChonkyFish', threadId: 't1', thread: '调试会话',
      topic: '历史事件', body: '旧事件可无归属', sourceRole: 'user' },
  ]
  const options = {
    locale: 'zh-CN',
    scopeTerms: {
      general: ['通用'],
      residentUnassigned: ['待整理', '未归属', '旧记录'],
      episodeUnassigned: ['未归属'],
    },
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

  const orchTopic = memoryView(items, { workTopic: 'topic:智能体编排' }, 0, 10, options)
  assert.deepEqual(orchTopic.rows.map(r => r.item.id), ['a1', 'ma1'])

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
  const unassigned = memoryView(items, { workTopic: 'unassigned' }, 0, 10, options)
  assert.deepEqual(unassigned.rows.map(r => [r.item.id, r.number]), [['legacy-pref', 6], ['ep1', 7]])

  // Search matches work topics and localized scope terms without corrupting reference lookup.
  assert.deepEqual(memoryView(items, { query: '记忆系统' }, 0, 10, options).rows.map(r => r.item.id), ['m1', 'm2', 'ma1'])
  assert.deepEqual(memoryView(items, { query: '记忆系统 智能体编排' }, 0, 10, options).rows.map(r => r.item.id), ['ma1'])
  assert.deepEqual(memoryView(items, { query: '通用' }, 0, 10, options).rows.map(r => r.item.id), ['g1'])
  assert.deepEqual(memoryView(items, { query: '待整理' }, 0, 10, options).rows.map(r => r.item.id), ['legacy-pref'])
  assert.deepEqual(memoryView(items, { query: '未归属' }, 0, 10, options).rows.map(r => r.item.id), ['legacy-pref', 'ep1'])
  assert.deepEqual(memoryView(items, { query: '#5' }, 0, 10, options).rows.map(r => r.item.id), ['ma1'])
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
  const bundle = buildSync({
    stdin: {
      contents: "export { MemoryList, MemoryRecords } from './memory-list.jsx'\nexport { syncLocale } from '../i18n.js'\n",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'memory-list-test-entry.js',
    },
    platform: 'node',
    packages: 'external',
    format: 'cjs',
    bundle: true,
    write: false,
    define: { __MEMORY_PAGE_SIZE__: '2' },
  }).outputFiles[0].text
  const mod = { exports: {} }
  vm.runInNewContext(bundle, {
    module: mod,
    exports: mod.exports,
    require: createRequire(import.meta.url),
  })
  const { MemoryList, MemoryRecords, syncLocale: syncBundleLocale } = mod.exports

  const items = [
    { id: 'g1', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '先复述对齐需求',
      body: '通用协作规则', workTopics: [], evidence: [{ quote: '先复述再执行', role: 'user' }] },
    { id: 'm1', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '跨模块约定',
      body: '共享状态约束', workTopics: ['记忆系统', '智能体编排'] },
    { id: 'm2', zone: 'pitfalls', projectId: 'p1', project: 'ChonkyFish', topic: '记忆保存错误提示',
      mistake: '未提示错误', fix: '展示重试提示', workTopics: ['记忆系统', '<b>注入</b>'] },
    { id: 'legacy', zone: 'workflows', projectId: 'p1', project: 'ChonkyFish', topic: '旧发布流程',
      steps: ['先跑测试'] },
    { id: 'ep1', projectId: 'p1', project: 'ChonkyFish', threadId: 't1', thread: '调试会话',
      topic: '历史事件', body: '事件正文', sourceRole: 'user' },
    { id: 'x1', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '主题三', workTopics: ['主题C'] },
    { id: 'x2', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '主题四', workTopics: ['主题D'] },
    { id: 'x3', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '主题五', workTopics: ['主题E'] },
    { id: 'x4', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '主题六', workTopics: ['主题F'] },
    { id: 'x5', zone: 'preferences', projectId: 'p1', project: 'ChonkyFish', topic: '主题七', workTopics: ['主题G'] },
  ]

  // Loading state on initial mount.
  const loadingHtml = renderToStaticMarkup(React.createElement(MemoryList, { workspace: {}, back() {} }))
  assert.match(loadingHtml, /正在读取记忆…/)

  // Default page shows unique total (10), capped quick strip (6 topics + 2 more), full dropdown optgroup, pagination.
  const fullHtml = renderToStaticMarkup(React.createElement(MemoryRecords, { items }))
  assert.match(fullHtml, /aria-label="记忆归属"/)
  assert.match(fullHtml, /data-work-scope="all"[^>]*><span>全部归属<\/span><b>10<\/b>/)
  assert.match(fullHtml, /data-work-scope="general"[^>]*><span>通用<\/span><b>1<\/b>/)
  assert.match(fullHtml, /data-work-scope="unassigned"[^>]*><span>未归属<\/span><b>2<\/b>/)
  assert.match(fullHtml, /另有 2 个主题/)
  assert.match(fullHtml, /<optgroup label="工作主题">/)
  assert.match(fullHtml, /value="topic:主题g"/)
  assert.match(fullHtml, /<strong>先复述对齐需求<\/strong>/)
  assert.match(fullHtml, /data-work-scope="general"[^>]*>通用<\/button>/)
  assert.match(fullHtml, /data-work-scope="topic"[^>]*>记忆系统<\/button>/)
  assert.match(fullHtml, /data-work-scope="topic"[^>]*>智能体编排<\/button>/)
  assert.match(fullHtml, /先复述再执行/)
  assert.match(fullHtml, /1 \/ 5/)

  // Escaping and legacy resident vs episode badges.
  const pitfallHtml = renderToStaticMarkup(React.createElement(MemoryRecords, {
    items, initialFilters: { zone: 'pitfalls' },
  }))
  assert.match(pitfallHtml, /&lt;b&gt;注入&lt;\/b&gt;/)
  assert.doesNotMatch(pitfallHtml, /<b>注入<\/b>/)

  const unassignedHtml = renderToStaticMarkup(React.createElement(MemoryRecords, {
    items, initialFilters: { workTopic: 'unassigned' },
  }))
  assert.match(unassignedHtml, /待整理/)
  assert.match(unassignedHtml, /待整理（旧记录）/)
  assert.match(unassignedHtml, /未归属/)
  assert.match(unassignedHtml, /共 2 条/)

  // General preferences view & invalid filter fallback.
  const generalPrefHtml = renderToStaticMarkup(React.createElement(MemoryRecords, {
    items, initialFilters: { zone: 'preferences', workTopic: 'general' },
  }))
  assert.match(generalPrefHtml, /<strong>先复述对齐需求<\/strong>/)
  assert.doesNotMatch(generalPrefHtml, /<strong>跨模块约定<\/strong>/)
  assert.match(generalPrefHtml, /共 1 条/)

  const invalidFilterHtml = renderToStaticMarkup(React.createElement(MemoryRecords, {
    items, initialFilters: { workTopic: 'bogus-scope' },
  }))
  assert.match(invalidFilterHtml, /共 10 条/)

  // Empty match state offers clear filters.
  const emptyMatchHtml = renderToStaticMarkup(React.createElement(MemoryRecords, {
    items, initialFilters: { zone: 'episodes', workTopic: 'general' },
  }))
  assert.match(emptyMatchHtml, /没有符合条件的记忆/)
  assert.match(emptyMatchHtml, /清除筛选/)

  // English locale updates scope labels and overflow text.
  syncBundleLocale({ resolvedLocale: 'en' })
  const enHtml = renderToStaticMarkup(React.createElement(MemoryRecords, { items }))
  assert.match(enHtml, /aria-label="Memory scope"/)
  assert.match(enHtml, /<span>All scopes<\/span><b>10<\/b>/)
  assert.match(enHtml, /<span>General<\/span><b>1<\/b>/)
  assert.match(enHtml, /Unassigned \/ Legacy/)
  assert.match(enHtml, /2 more topics/)
  assert.match(enHtml, /<dt>Scope<\/dt><dd>General<\/dd>/)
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
  const bundle = buildSync({
    stdin: {
      contents: "export { MemoryRecords } from './memory-list.jsx'\n",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'memory-list-variant-test.js',
    },
    platform: 'node',
    packages: 'external',
    format: 'cjs',
    bundle: true,
    write: false,
    define: { __MEMORY_PAGE_SIZE__: '20' },
  }).outputFiles[0].text
  const mod = { exports: {} }
  vm.runInNewContext(bundle, {
    module: mod,
    exports: mod.exports,
    require: createRequire(import.meta.url),
  })
  const html = renderToStaticMarkup(React.createElement(mod.exports.MemoryRecords, {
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

  // 无已知角色时按模型/提供方识别，不凭任务描述关键词猜分工导致角色徽标错误或换脸。
  const dshTask = resolveAgentPersona({ provider: 'dsh', title: '梳理历史记忆索引与检索性能报告' })
  assert.equal(dshTask.character, 'whale')
  assert.equal(dshTask.role, null)
  const claudeTask = resolveAgentPersona({ provider: 'agy', agentInstanceId: 'agy', agentModel: 'claude-sonnet-4-5', title: 'UI 与前端重构' })
  assert.equal(claudeTask.character, 'shell')
  assert.equal(claudeTask.source, 'model')
  assert.equal(claudeTask.role, null)
  const grokTask = resolveAgentPersona({ provider: 'grok', title: '独立审查 · 核对并发边界回归' })
  assert.equal(grokTask.character, 'shark')
  assert.equal(grokTask.role, null)
  assert.equal(resolveAgentPersona({ provider: 'codex.lab', agentModel: 'gpt-5.4' }).character, 'headphones')
  assert.equal(resolveAgentPersona({ provider: 'cursor', title: '微调' }).character, 'puffer')
  const fallback = resolveAgentPersona({ provider: 'unknown-local', title: '实验任务' })
  assert.equal(fallback.character, 'puffer')
  assert.equal(fallback.source, 'fallback')

  // agentInstanceId 未识别时回落到 provider 与 fallbackProvider。
  const instanceFallback = resolveAgentPersona({
    provider: 'agy', agentInstanceId: 'custom-proxy', title: '常规任务',
  })
  assert.equal(instanceFallback.character, 'starfish')
  assert.equal(instanceFallback.source, 'provider')
  const fallbackProviderHit = resolveAgentPersona(
    { agentInstanceId: 'custom-proxy', name: '子任务' },
    { fallbackProvider: 'dsh' },
  )
  assert.equal(fallbackProviderHit.character, 'whale')
  assert.equal(fallbackProviderHit.source, 'provider')

  // item.name 直接生效，且兼顾历史明确 /root/<角色名>，非已知角色 /root/helper 不误判。
  assert.equal(resolveAgentPersona({ name: '/root/review' }, { fallbackProvider: 'agy' }).character, 'shark')
  assert.equal(resolveAgentPersona({ name: '/root/review' }, { fallbackProvider: 'agy' }).role, 'review')
  assert.equal(resolveAgentPersona({ name: '/root/coding' }, { fallbackProvider: 'agy' }).character, 'headphones')
  assert.equal(resolveAgentPersona({ name: '/root/helper' }, { fallbackProvider: 'codex' }).character, 'headphones')
  assert.equal(resolveAgentPersona({ name: '/root/helper' }, { fallbackProvider: 'codex' }).role, null)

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
  const mainRows = [
    { id: 'u1', role: 'user', text: '第一条' },
    { id: 'u2', role: 'user', text: '连续第二条' },
    { id: 'a1', role: 'assistant', provider: 'agy', model: 'gemini-2.5-pro', text: '主回复 1' },
    { id: 'a2', role: 'assistant', provider: 'agy', model: 'claude-sonnet-4-5', text: '主回复 2' },
    { id: 'act1', role: 'activity', steps: [] },
    { id: 'a3', role: 'assistant', provider: 'agy', text: '工具后回复' },
    { id: 'ag1', role: 'agents', agents: [] },
    { id: 'a4', role: 'assistant', provider: 'agy', text: '分派后回复' },
    { id: 'a5', role: 'assistant', provider: 'codex', text: '切换执行器后回复' },
    { id: 'fold1', role: 'turn-fold', text: '工作了 2 秒' },
    { id: 'a6', role: 'assistant', provider: 'codex', text: '折叠后回复' },
    { id: 'sys1', role: 'system', text: '提示' },
    { id: 'u3', role: 'user', text: '提示后追问' },
  ]
  const mainSpeakers = speakersOf(mainRows, { threadAvatar })
  assert.deepEqual(mainSpeakers.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['owner', '', false, true],
    ['main', threadAvatar, true, false],
    ['main', threadAvatar, false, true],
    null,
    ['main', threadAvatar, true, false],
    null,
    ['main', threadAvatar, true, false],
    ['main', threadAvatar, true, false],
    ['main', threadAvatar, true, false],
    ['main', threadAvatar, false, true],
    null,
    ['owner', '', true, false],
  ])

  // turn-fold 收起/展开（前面有若干步骤或过程行）、继续工作、跨 user/turn-fold/轮次、流式切换与孤立行。
  const collapsedTurn = speakersOf([
    { id: 'turn-fold/t1', role: 'turn-fold', expanded: false, text: '工作了 28 秒' },
    { id: 'tf-r1', turnId: 't1', role: 'assistant', provider: 'agy', text: '最终回复' },
    { id: 'tf-r2', turnId: 't1', role: 'assistant', provider: 'agy', text: '紧跟连续回复' },
  ], { threadAvatar })
  assert.deepEqual(collapsedTurn.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['main', threadAvatar, true, false],
    ['main', threadAvatar, false, true],
    ['main', threadAvatar, false, true],
  ])
  const expandedActivityFirst = speakersOf([
    { id: 'turn-fold/t1', role: 'turn-fold', expanded: true, text: '工作了 28 秒' },
    { id: 'tf-act1', turnId: 't1', role: 'activity', steps: [] },
    { id: 'tf-diff', turnId: 't1', role: 'diff', text: '' },
    { id: 'tf-r1', turnId: 't1', role: 'assistant', provider: 'agy', text: '最终回复' },
    { id: 'tf-r2', turnId: 't1', role: 'assistant', provider: 'agy', text: '紧跟连续回复' },
  ], { threadAvatar })
  assert.deepEqual(expandedActivityFirst.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['main', threadAvatar, true, false],
    null,
    null,
    ['main', threadAvatar, false, true],
    ['main', threadAvatar, false, true],
  ])
  assert.equal(messageSpeakerSignature(collapsedTurn[0]), messageSpeakerSignature(expandedActivityFirst[0]))
  assert.equal(messageSpeakerSignature(collapsedTurn[1]), messageSpeakerSignature(expandedActivityFirst[3]))

  const expandedReplyFirst = speakersOf([
    { id: 'turn-fold/t2/u2', role: 'turn-fold', expanded: true, text: '继续工作了 12 秒' },
    { id: 'tf-eact0', turnId: 't2', role: 'activity', steps: [] },
    { id: 'tf-e1', turnId: 't2', role: 'assistant', provider: 'agy', text: '中间回复' },
    { id: 'tf-e1b', turnId: 't2', role: 'assistant', provider: 'agy', text: '中间连续回复' },
    { id: 'tf-eact', turnId: 't2', role: 'activity', steps: [] },
    { id: 'tf-e2', turnId: 't2', role: 'assistant', provider: 'agy', text: '最终回复' },
  ], { threadAvatar })
  assert.deepEqual(expandedReplyFirst.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['main', threadAvatar, true, false],
    null,
    ['main', threadAvatar, false, true],
    ['main', threadAvatar, false, true],
    null,
    ['main', threadAvatar, true, false],
  ])

  // 跨 user、下一段 turn-fold、不同 turnId 均断开归属，孤立时长不显示头像。
  const crossBoundaries = speakersOf([
    { id: 'turn-fold/t1', role: 'turn-fold', text: '工作了 5 秒' },
    { id: 'cb-act1', turnId: 't1', role: 'activity', steps: [] },
    { id: 'cb-u', turnId: 't2', role: 'user', text: '下一问' },
    { id: 'turn-fold/t2', role: 'turn-fold', text: '工作了 6 秒' },
    { id: 'cb-act2', turnId: 't2', role: 'activity', steps: [] },
    { id: 'turn-fold/t2/u2', role: 'turn-fold', text: '继续工作了 3 秒' },
    { id: 'cb-act3', turnId: 't2', role: 'activity', steps: [] },
    { id: 'cb-a3', turnId: 't3', role: 'assistant', provider: 'agy', text: '跨轮回复' },
    { id: 'cb-a4', turnId: 't4', role: 'assistant', provider: 'agy', text: '不同轮次连续回复' },
  ], { threadAvatar })
  assert.deepEqual(crossBoundaries.map(s => s ? [s.kind, s.showAvatar, s.continued] : null), [
    null,
    null,
    ['owner', true, false],
    null,
    null,
    null,
    null,
    ['main', true, false],
    ['main', true, false],
  ])

  assert.deepEqual(speakersOf([
    { id: 'iso-1', role: 'turn-fold', text: '工作过程' },
  ], { threadAvatar }), [null])
  assert.deepEqual(speakersOf([
    { id: 'iso-2', role: 'turn-fold', text: '继续工作' },
    { id: 'iso-u', role: 'user', text: '下一条' },
  ], { threadAvatar }).map(s => s ? [s.kind, s.showAvatar] : null), [
    null,
    ['owner', true],
  ])
  // 运行中 working 计时行：立即携带主会话绑定头像，思考/分析/工具期间不消失不重复，同段流式与连续回复不重复。
  const workOnly = speakersOf([
    { id: 'w-u', turnId: 'tw', role: 'user', text: '帮我分析' },
    { id: 'working/tw', role: 'working', text: '正在准备工作树…' },
  ], { threadAvatar })
  assert.deepEqual(workOnly.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['main', threadAvatar, true, false],
  ])

  const workThinkingRows = activityRows([
    { id: 'wt-u', turnId: 'tw2', role: 'user', text: '检查问题' },
    { id: 'wt-r', turnId: 'tw2', role: 'step', kind: 'reasoning', status: 'running', text: '先看日志' },
    { id: 'wt-c', turnId: 'tw2', role: 'step', kind: 'command', status: 'running', summary: 'npm test', text: '' },
  ], { turnId: 'tw2', status: 'running', startedAt: '2026-12-29T00:00:00Z' })
  assert.deepEqual(speakersOf(workThinkingRows, { threadAvatar }).map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['main', threadAvatar, true, false],
    null,
  ])

  const workOnlyThinking = activityRows([
    { id: 'wo-u', turnId: 'tw3', role: 'user', text: '思考一下' },
  ], { turnId: 'tw3', status: 'running', startedAt: '2026-12-29T00:00:00Z' })
  assert.deepEqual(workOnlyThinking.map(r => r.role), ['user', 'working', 'thinking'])
  assert.deepEqual(speakersOf(workOnlyThinking, { threadAvatar }).map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['main', threadAvatar, true, false],
    null,
  ])

  const workAgents = activityRows([
    { id: 'wa-u', turnId: 'tw4', role: 'user', text: '并行排查' },
    { id: 'wa-a', turnId: 'tw4', role: 'agent', status: 'running', title: '子任务' },
  ], { turnId: 'tw4', status: 'running', startedAt: '2026-12-29T00:00:00Z' })
  assert.deepEqual(workAgents.map(r => r.role), ['user', 'working', 'agents', 'thinking'])
  assert.deepEqual(speakersOf(workAgents, { threadAvatar }).map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['main', threadAvatar, true, false],
    null,
    null,
  ])

  const liveStream = speakersOf([
    { id: 'st-u', turnId: 'ts', role: 'user', text: '提问' },
    { id: 'working/ts', role: 'working', text: '已工作 2 秒' },
    { id: 'st-act', turnId: 'ts', role: 'activity', steps: [] },
    { id: 'st-a1', turnId: 'ts', role: 'assistant', provider: 'agy', text: '流式回复' },
    { id: 'st-a2', turnId: 'ts', role: 'assistant', provider: 'agy', text: '连续回复' },
  ], { threadAvatar })
  assert.deepEqual(liveStream.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['main', threadAvatar, true, false],
    null,
    ['main', threadAvatar, false, true],
    ['main', threadAvatar, false, true],
  ])

  const liveDirect = speakersOf([
    { id: 'sd-u', turnId: 'td', role: 'user', text: '提问' },
    { id: 'working/td', role: 'working', text: '已工作 2 秒' },
    { id: 'sd-a', turnId: 'td', role: 'assistant', provider: 'agy', text: '流式回复' },
  ], { threadAvatar })
  assert.deepEqual(liveDirect.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['main', threadAvatar, true, false],
    ['main', threadAvatar, false, true],
  ])

  // 运行中中间回复 -> 工具 -> 最终回复，与完成后 turn-fold 展开规则一致。
  const liveCommentaryThenFinal = speakersOf([
    { id: 'working/tc', role: 'working', text: '已工作 8 秒' },
    { id: 'tc-act1', turnId: 'tc', role: 'activity', steps: [] },
    { id: 'tc-a1', turnId: 'tc', role: 'assistant', provider: 'agy', text: '中间回复' },
    { id: 'tc-act2', turnId: 'tc', role: 'activity', steps: [] },
    { id: 'tc-a2', turnId: 'tc', role: 'assistant', provider: 'agy', text: '最终回复' },
  ], { threadAvatar })
  assert.deepEqual(liveCommentaryThenFinal.map(s => s ? [s.kind, s.showAvatar, s.continued] : null), [
    ['main', true, false],
    null,
    ['main', false, true],
    null,
    ['main', true, false],
  ])

  // 插话（steer）与跨轮边界：working 仅吸附同轮同段首条回复，不吞下一轮回复。
  const steeredAndCross = speakersOf([
    { id: 'sc-u1', turnId: 't1', role: 'user', text: '问题' },
    { id: 'sc-a1', turnId: 't1', role: 'assistant', provider: 'agy', text: '先说一句' },
    { id: 'sc-u2', turnId: 't1', role: 'user', steeredAt: '2026-12-29T00:00:05Z', text: '补充约束' },
    { id: 'working/t1', role: 'working', text: '已工作 10 秒' },
    { id: 'sc-act', turnId: 't1', role: 'activity', steps: [] },
    { id: 'sc-a2', turnId: 't1', role: 'assistant', provider: 'agy', text: '插话后回复' },
    { id: 'working/t2', role: 'working', text: '已工作 1 秒' },
    { id: 'sc-a3', turnId: 't3', role: 'assistant', provider: 'agy', text: '跨轮回复' },
  ], { threadAvatar })
  assert.deepEqual(steeredAndCross.map(s => s ? [s.kind, s.showAvatar, s.continued] : null), [
    ['owner', true, false],
    ['main', true, false],
    ['owner', true, false],
    ['main', true, false],
    null,
    ['main', false, true],
    ['main', true, false],
    ['main', true, false],
  ])

  // 完成态切换：有折叠时回复签名保持 continued；无折叠普通回复时签名变为独立首条显示头像。
  const doneFolded = speakersOf([
    { id: 'df-u', turnId: 'ts', role: 'user', text: '提问' },
    { id: 'turn-fold/ts', role: 'turn-fold', expanded: false, text: '工作了 2 秒' },
    { id: 'st-a1', turnId: 'ts', role: 'assistant', provider: 'agy', text: '流式回复' },
  ], { threadAvatar })
  assert.equal(messageSpeakerSignature(liveStream[3]), messageSpeakerSignature(doneFolded[2]))
  const donePlain = speakersOf([
    { id: 'dp-u', turnId: 'td', role: 'user', text: '提问' },
    { id: 'sd-a', turnId: 'td', role: 'assistant', provider: 'agy', text: '流式回复' },
  ], { threadAvatar })
  assert.deepEqual(donePlain.map(s => s ? [s.kind, s.character, s.showAvatar, s.continued] : null), [
    ['owner', '', true, false],
    ['main', threadAvatar, true, false],
  ])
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
  const roleExpect = [
    ['ui', 'starfish'],
    ['coding', 'headphones'],
    ['review', 'shark'],
    ['research', 'whale'],
    ['test', 'puffer'],
    ['ops', 'shell'],
  ]
  for (const [agentRole, expectedChar] of roleExpect) {
    const persona = resolveAgentPersona({
      id: 'parent-' + agentRole, role: 'agent', provider: 'agy',
      agentInstanceId: 'agy', agentModel: 'gemini-2.5-pro', agentRole, title: '任务',
    }, { fallbackProvider: 'agy' })
    const subRows = [
      { id: 'd1', role: 'user', text: '委派 1' },
      { id: 'd2', role: 'user', text: '委派 2' },
      { id: 'r1', role: 'assistant', text: '回复 1' },
      { id: 'r2', role: 'assistant', text: '回复 2' },
      { id: 's1', role: 'activity', steps: [] },
      { id: 'r3', role: 'assistant', text: '步骤后回复' },
    ]
    const subSpeakers = speakersOf(subRows, { persona, threadAvatar })
    assert.deepEqual(subSpeakers.map(s => s ? [s.kind, s.character, s.persona?.character ?? null, s.showAvatar, s.continued] : null), [
      ['main', threadAvatar, null, true, false],
      ['main', threadAvatar, null, false, true],
      ['agent', expectedChar, expectedChar, true, false],
      ['agent', expectedChar, expectedChar, false, true],
      null,
      ['agent', expectedChar, expectedChar, true, false],
    ])
    assert.deepEqual(speakersOf([
      { id: 'sub-tf', role: 'turn-fold', text: '工作了 3 秒' },
      { id: 'sub-w', role: 'working', text: '已工作 2 秒' },
      { id: 'sub-r', role: 'assistant', text: '回复' },
    ], { persona, threadAvatar }).map(s => s ? [s.kind, s.showAvatar] : null), [
      null,
      null,
      ['agent', true],
    ])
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
  const sent = [], events = []
  const current = { ...thread('a'), status: 'idle', draft: '' }
  const state = { projects: [project], threads: [current], providers, followUpMode: 'steer', revision: 1 }
  const model = createWorkspace({
    post: command => sent.push(command), prefix: 'fast', changed: kind => events.push(kind),
    maxDraftChars: DESKTOP.work.maxDraftChars, maxRequestBytes: DESKTOP.work.maxRequestBytes,
    maxRequestIdChars: DESKTOP.work.maxRequestIdChars, settledRetention: DESKTOP.work.settledRetention,
  })
  const reply = (command, fields) => model.receive({ requestId: command.requestId, ok: true, state: structuredClone(state), ...fields })
  model.action('snapshot')
  reply(sent.shift())

  events.length = 0
  model.editDraft('立即发送')
  assert.deepEqual(events, ['status'])
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(sent.length, 0)
  model.action('startTurn')
  model.action('startTurn')
  assert.equal(sent.length, 1)
  assert.deepEqual(events, ['status', undefined])
  const first = sent.shift()
  assert.equal(first.type, 'startTurn')
  assert.equal(first.draft, '立即发送')
  assert.equal(first.expectedDraft, '')
  assert.match(first.inputId, /^[a-f0-9]{8}-[a-f0-9-]{27}$/)
  assert.equal(model.view().sending, true)
  assert.equal(model.save, undefined)
  assert.equal(model.flush, undefined)
  Object.assign(current, { draft: '', status: 'running', turnId: 't-1' })
  state.revision++
  events.length = 0
  reply(first)
  assert.deepEqual(events, ['focus'])
  assert.equal(model.view().draft, '')

  model.editDraft('补充一条')
  model.action('followUp', 'steer')
  model.action('followUp', 'steer')
  assert.equal(sent.length, 1)
  const steer = sent.shift()
  assert.equal(steer.type, 'followUp')
  assert.equal(steer.turnId, 't-1')
  assert.equal(steer.mode, 'steer')
  assert.equal(steer.draft, '补充一条')
  assert.equal(steer.expectedDraft, '')
  Object.assign(current, { draft: '', followUps: [{ id: steer.inputId, text: steer.draft, state: 'steering' }] })
  state.revision++
  reply(steer)
  assert.equal(model.view().draft, '')

  // 遗留旧草稿不回填，但直发携带原库 expectedDraft 一次性受理且不先保存新输入。
  current.draft = '旧追问'
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  assert.equal(model.view().draft, '')
  model.editDraft('新追问')
  model.action('followUp', 'queue')
  assert.equal(sent.length, 1)
  const queued = sent.shift()
  assert.equal(queued.type, 'followUp')
  assert.equal(queued.mode, 'queue')
  assert.equal(queued.draft, '新追问')
  assert.equal(queued.expectedDraft, '旧追问')
  Object.assign(current, { draft: '', followUps: [...current.followUps, { id: queued.inputId, text: queued.draft, state: 'queued' }] })
  state.revision++
  reply(queued)
  assert.equal(model.view().draft, '')
})

test('未建档、改模型或权限、已有在途请求、超请求大小时均不把 Composer 新正文写入草稿', () => {
  // 1. 本地未落库会话 -> saveSessionDraft(draft: '') + startTurn(expectedDraft: '')
  {
    const { model, sent, state, reply } = fixture({ projects: [project], threads: [], providers })
    model.editDraft('首发')
    model.action('startTurn')
    const save = sent.shift()
    assert.equal(save.type, 'saveSessionDraft')
    assert.equal(save.draft, '')
    state.threads.push(savedDraft(save))
    reply(save)
    const start = sent.shift()
    assert.equal(start.type, 'startTurn')
    assert.equal(start.draft, '首发')
    assert.equal(start.expectedDraft, '')
  }
  // 2. 已落库但仍为 isDraft 的会话 -> 启动不自动打开旧草稿；显式选中后输入空开、不写新正文
  {
    const draftRow = { ...thread('d'), isDraft: true, status: 'idle', draft: '旧' }
    const { model, sent, reply } = fixture({ projects: [project], threads: [draftRow], providers })
    assert.notEqual(model.view().thread.id, 'd')
    assert.equal(model.view().draft, '')
    model.select('p', 'd')
    assert.equal(model.view().thread.id, 'd')
    assert.equal(model.view().draft, '')
    model.editDraft('改后首发')
    model.action('startTurn')
    const start = sent.shift()
    assert.equal(start.type, 'startTurn')
    assert.equal(start.draft, '改后首发')
    assert.equal(start.expectedDraft, '旧')
    assert.equal(sent.length, 0)
  }
  // 3. 同会话已有在途 renameThread -> 先发送空元数据 saveDraft，再 startTurn
  {
    const { model, sent, reply } = execution()
    model.action('renameThread', { threadId: 'a', title: '新标题' })
    const rename = sent.shift()
    model.editDraft('并行发送')
    model.action('startTurn')
    assert.equal(sent.length, 0)
    reply(rename)
    const save = sent.shift()
    assert.equal(save.type, 'saveDraft')
    assert.equal(save.draft, '')
    reply(save)
    const start = sent.shift()
    assert.equal(start.type, 'startTurn')
    assert.equal(start.draft, '并行发送')
    assert.equal(start.expectedDraft, '')
  }
  // 4. 变更 AGY 权限 -> 仅保存权限元数据，不写正文
  {
    const item = { ...thread('a', 'agy'), status: 'idle', agyPermission: 'full' }
    const { model, sent, reply } = fixture({ projects: [project], threads: [item], providers })
    model.action('setAgyPermission', 'ask')
    model.editDraft('需确认')
    model.action('startTurn')
    const save = sent.shift()
    assert.equal(save.type, 'saveDraft')
    assert.equal(save.draft, '')
    assert.equal(save.agyPermission, 'ask')
    Object.assign(item, { agyPermission: 'ask' })
    reply(save)
    const start = sent.shift()
    assert.equal(start.type, 'startTurn')
    assert.equal(start.draft, '需确认')
    assert.equal(start.expectedDraft, '')
  }
  // 5. 运行中变更模型 -> 仅保存模型元数据，不写正文
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', model: 'm1', draft: '' }
    const { model, sent, state, reply } = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    model.action('setModel', { provider: 'codex', model: 'm2' })
    model.editDraft('下轮用新模型')
    model.action('followUp', 'queue')
    const save = sent.shift()
    assert.equal(save.type, 'saveDraft')
    assert.equal(save.draft, '')
    assert.equal(save.model, 'm2')
    Object.assign(row, { model: 'm2' })
    state.threads[0] = row
    reply(save)
    const follow = sent.shift()
    assert.equal(follow.type, 'followUp')
    assert.equal(follow.draft, '下轮用新模型')
    assert.equal(follow.expectedDraft, '')
  }
  // 6. 超请求大小风险（遗留草稿含大量控制字符）-> saveDraft 仅重置为空串，不写新正文
  {
    const hugeOld = '\x1e'.repeat(25000)
    const hugeNew = '\x1e'.repeat(24000)
    const { model, sent, push, state, reply } = execution()
    push({ draft: hugeOld })
    model.editDraft(hugeNew)
    model.action('startTurn')
    const save = sent.shift()
    assert.equal(save.type, 'saveDraft')
    assert.equal(save.draft, '')
    state.threads[0].draft = ''
    state.revision++
    reply(save)
    const start = sent.shift()
    assert.equal(start.type, 'startTurn')
    assert.equal(start.draft, hugeNew)
    assert.equal(start.expectedDraft, '')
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
    assert.equal(model.view().draft, '新正文')
    assert.equal(model.view().conflict, undefined)
    assert.match(model.view().error, /草稿已变化/)
    push({ draft: '远端旧稿' })
    assert.equal(model.view().draft, '新正文')
    model.action('startTurn')
    const second = sent.shift()
    assert.equal(second.type, 'startTurn')
    assert.notEqual(second.inputId, first.inputId)
    assert.equal(second.draft, '新正文')
    assert.equal(second.expectedDraft, '远端旧稿')
    reply(second, { ok: false, cancelled: true })
    assert.equal(model.view().draft, '新正文')
    assert.equal(model.view().error, '')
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
    const { model, sent, reply } = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    assert.equal(model.view().draft, '')
    model.action('manageFollowUp', { id: 'f-1', action: 'edit' })
    const edit = sent.shift()
    row.followUps[0].savedDraft = '旧草稿'
    row.draft = '排队原文'
    reply(edit)
    assert.equal(model.view().draft, '排队原文')
    model.editDraft('排队修改稿')
    model.action('manageFollowUp', { id: 'f-1', action: 'update' })
    const saveEdit = sent.shift()
    assert.equal(saveEdit.type, 'saveDraft')
    assert.equal(saveEdit.draft, '排队修改稿')
    row.draft = '排队修改稿'
    reply(saveEdit)
    const update = sent.shift()
    assert.equal(update.type, 'manageFollowUp')
    assert.equal(update.action, 'update')
    row.followUps[0].savedDraft = null
    row.followUps[0].text = '排队修改稿'
    row.draft = '旧草稿'
    reply(update)
    assert.equal(model.view().draft, '')
    // 暂停待发取回编辑（不写 thread.draft，改走 remove）
    row.followUps = [{ id: 'f-2', text: '待取回消息', state: 'held', savedDraft: null }]
    row.draft = '不可见历史草稿'
    model.receive({ type: 'update', state: { projects: [project], threads: [structuredClone(row)], providers, followUpMode: 'steer', revision: 9 } })
    model.action('manageFollowUp', { id: 'f-2', action: 'edit' })
    const retrieve = sent.shift()
    assert.equal(retrieve.type, 'manageFollowUp')
    assert.equal(retrieve.action, 'remove')
    row.followUps = []
    reply(retrieve)
    assert.equal(model.view().draft, '待取回消息')
    assert.equal(model.view().thread.draft, '不可见历史草稿')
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
    const follow = sent.shift()
    assert.equal(follow.type, 'followUp')
    assert.equal(follow.expectedDraft, '')
    reply(follow, { ok: false, error: '本轮或待发消息已变化，请核对后再操作。' })
    assert.equal(sent.length, 0)
    assert.equal(model.view().draft, '追加失败')
    assert.match(model.view().error, /已变化/)
  }
  // 5. 显式「纠错」操作创建分叉后一次性填入待修改的原消息，切走切回不再回填。
  {
    const row = { ...thread('a'), status: 'completed', turnId: 't-1', messages: [{ id: 'u1', role: 'user', text: '原问题' }] }
    const { model, sent, state, reply } = fixture({ projects: [project], threads: [row], providers })
    model.action('correctMessage', 'u1')
    const req = sent.shift()
    assert.equal(req.type, 'correctMessage')
    state.threads.unshift({ ...thread('c'), status: 'idle', draft: '原问题', forkedFrom: { threadId: 'a', turnId: 't-0' } })
    reply(req, { threadId: 'c', projectId: 'p' })
    assert.equal(model.view().thread.id, 'c')
    assert.equal(model.view().draft, '原问题')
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
    const { model, sent, reply } = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    model.editDraft('临时输入')
    model.action('manageFollowUp', { id: 'f-1', action: 'edit' })
    const edit = sent.shift()
    row.followUps[0].savedDraft = '旧历史草稿'
    row.draft = '排队原文'
    reply(edit)
    assert.equal(model.view().draft, '排队原文')
    model.editDraft('已改队列')
    model.action('manageFollowUp', { id: 'f-1', action: 'update' })
    const saveEdit = sent.shift()
    assert.equal(saveEdit.type, 'saveDraft')
    assert.equal(saveEdit.draft, '已改队列')
    row.draft = '已改队列'
    reply(saveEdit)
    const update = sent.shift()
    row.followUps[0].savedDraft = null
    row.followUps[0].text = '已改队列'
    row.draft = '旧历史草稿'
    reply(update)
    assert.equal(model.view().draft, '临时输入')

    // 取消编辑同样恢复临时输入
    model.action('manageFollowUp', { id: 'f-1', action: 'edit' })
    const edit2 = sent.shift()
    row.followUps[0].savedDraft = '旧历史草稿'
    row.draft = '已改队列'
    reply(edit2)
    assert.equal(model.view().draft, '已改队列')
    model.action('manageFollowUp', { id: 'f-1', action: 'discard' })
    const discard = sent.shift()
    row.followUps[0].savedDraft = null
    row.draft = '旧历史草稿'
    reply(discard)
    assert.equal(model.view().draft, '临时输入')
  }
  // 2. 清空后为空串（composer.draft === ''）时编辑排队消息：显示原文，取消后恢复为空串。
  {
    const row = { ...thread('a'), status: 'running', turnId: 't-1', draft: '',
      followUps: [{ id: 'f-1', text: '排队原文', state: 'queued', savedDraft: null }] }
    const { model, sent, reply } = fixture({ projects: [project], threads: [row], providers, followUpMode: 'steer' })
    model.editDraft('先写点')
    model.editDraft('')
    assert.equal(model.view().draft, '')
    model.action('manageFollowUp', { id: 'f-1', action: 'edit' })
    const edit = sent.shift()
    row.followUps[0].savedDraft = ''
    row.draft = '排队原文'
    reply(edit)
    assert.equal(model.view().draft, '排队原文')
    model.action('manageFollowUp', { id: 'f-1', action: 'discard' })
    const discard = sent.shift()
    row.followUps[0].savedDraft = null
    row.draft = ''
    reply(discard)
    assert.equal(model.view().draft, '')
  }
  // 3. 编辑排队消息期间切换会话，丢弃暂存的临时输入。
  {
    const a = { ...thread('a'), status: 'running', turnId: 't-1', draft: '',
      followUps: [{ id: 'f-1', text: '排队原文', state: 'queued', savedDraft: null }] }
    const b = { ...thread('b'), status: 'completed', turnId: 't-2', draft: '' }
    const { model, sent, reply } = fixture({ projects: [project], threads: [a, b], providers, followUpMode: 'steer' })
    model.editDraft('仅属A的临时输入')
    model.action('manageFollowUp', { id: 'f-1', action: 'edit' })
    const edit = sent.shift()
    a.followUps[0].savedDraft = ''
    a.draft = '排队原文'
    reply(edit)
    model.select('p', 'b')
    assert.equal(model.view().draft, '')
    model.select('p', 'a')
    assert.equal(model.view().draft, '排队原文')
    model.action('manageFollowUp', { id: 'f-1', action: 'discard' })
    const discard = sent.shift()
    a.followUps[0].savedDraft = null
    a.draft = ''
    reply(discard)
    assert.equal(model.view().draft, '')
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

test('切换模型或权限后 retryTurn 先同步元数据再重试；失败不误拼 undefined；发送期间重编相同文本不被回执误清空', () => {
  // 1. 切换模型与 AGY 权限后 retryTurn 排队元数据 saveDraft（不写 Composer 新文本）。
  {
    const row = { ...thread('a'), provider: 'agy', model: '', agyPermission: 'full', status: 'failed',
      turnId: 't-1', canRetry: true, draft: '遗留草稿' }
    const { model, sent, reply } = fixture({ projects: [project], threads: [row], providers })
    model.editDraft('不要写入 retry 元数据')
    model.action('setAgyPermission', 'ask')
    model.action('retryTurn', { threadId: 'a', turnId: 't-1' })
    const save = sent.shift()
    assert.equal(save.type, 'saveDraft')
    assert.equal(save.agyPermission, 'ask')
    assert.equal(save.draft, '遗留草稿')
    row.agyPermission = 'ask'
    reply(save)
    const retry = sent.shift()
    assert.equal(retry.type, 'retryTurn')
    assert.equal(sent.length, 0)
    // retryTurn 失败时保留输入，不误拼 undefined
    reply(retry, { ok: false, error: '重试失败' })
    assert.equal(model.view().draft, '不要写入 retry 元数据')
    assert.equal(model.view().error, '重试失败')
    // retryTurn 成功时也不清空输入框
    model.action('setModel', { provider: 'codex', model: 'pro', effort: 'high' })
    model.action('retryTurn', { threadId: 'a', turnId: 't-1' })
    const saveModel = sent.shift()
    assert.equal(saveModel.type, 'saveDraft')
    assert.equal(saveModel.provider, 'codex')
    assert.equal(saveModel.model, 'pro')
    assert.equal(saveModel.effort, 'high')
    assert.equal(saveModel.draft, '遗留草稿')
    Object.assign(row, { provider: 'codex', model: 'pro', effort: 'high' })
    reply(saveModel)
    const retry2 = sent.shift()
    assert.equal(retry2.type, 'retryTurn')
    reply(retry2)
    assert.equal(model.view().draft, '不要写入 retry 元数据')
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
  assert.match(body, /<div class="activity-rail" aria-label="导航与工具" data-i18n-aria="sidebar\.rail">/)
  assert.match(body, /<button class="rail-btn is-active" id="sessionsNav" type="button" aria-current="page" title="工作台" data-i18n-title="nav\.work" aria-label="工作台" data-i18n-aria="nav\.work">/)
  assert.match(body, /<button class="rail-btn" id="companion" type="button" title="宠物陪伴" data-i18n-title="nav\.companion" aria-label="宠物陪伴" data-i18n-aria="nav\.companion">/)
  assert.ok(body.indexOf('id="sessionsNav"') < body.indexOf('id="companion"'))

  const workCss = readFileSync(new URL('../work.css', import.meta.url), 'utf8')
  const narrow = workCss.match(/@media \(max-width: 720px\) \{([\s\S]*?)#quickNew/)?.[1] || ''
  assert.match(narrow, /#sidebar \{ width: var\(--cf-rail-w\); overflow: visible; \}/)
  assert.match(narrow, /#sidebar > \.sidebar-pane \{ display: none; \}/)
  assert.doesNotMatch(narrow, /#sidebar \{ display: none; \}/)

  const state = {
    projects: [project],
    threads: [{ ...thread('a'), status: 'running', turnId: 't-1', draft: '' }],
    providers,
  }
  let shouldThrow = false
  const posted = []
  const model = createWorkspace({
    post(command) {
      if (shouldThrow) throw new Error('bridge unavailable')
      posted.push(command)
    },
    prefix: 'nav',
    changed() {},
    maxDraftChars: DESKTOP.work.maxDraftChars,
    maxRequestBytes: DESKTOP.work.maxRequestBytes,
    maxRequestIdChars: DESKTOP.work.maxRequestIdChars,
    settledRetention: DESKTOP.work.settledRetention,
  })
  model.action('snapshot')
  model.receive({ requestId: posted.shift().requestId, ok: true, state: structuredClone(state) })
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
  assert.equal(isReusableWorktreeThread({ worktreePath: '/wt/1' }), true)
  assert.equal(isReusableWorktreeThread({ worktreePath: '/wt/1', worktreeUnavailable: true }), false)
  assert.equal(isReusableWorktreeThread({ worktreePath: '/wt/1', worktreeCleaned: true }), false)
  assert.equal(isReusableWorktreeThread({ worktreePath: '/wt/1', preparingWorktree: true }), false)
  assert.equal(isReusableWorktreeThread({ worktreePath: '' }), false)

  const repo = { id: 'p', name: 'Repo', path: '/repo' }
  const scratch = { id: 's', name: '无项目', path: '/scratch', scratch: true }
  const offline = { id: 'o', name: 'Offline', path: '/off', unavailable: true }
  const baseState = { supportsWorktrees: true, projects: [repo, scratch, offline], threads: [] }

  assert.deepEqual(resolveThreadWorktreeTarget(baseState, null, repo), { ok: false, reason: 'missing', showInMenu: false })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'd', projectId: 'p', isDraft: true }, repo), { ok: false, reason: 'missing', showInMenu: false })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'sc', projectId: 's' }, scratch), { ok: false, reason: 'scratch', showInMenu: false })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'off', projectId: 'o' }, offline), { ok: false, reason: 'projectUnavailable', showInMenu: true })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'prep', projectId: 'p', preparingWorktree: true }, repo), { ok: false, reason: 'preparingWorktree', showInMenu: true })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'pend', projectId: 'p', envMode: 'worktree', worktreePath: '' }, repo), { ok: false, reason: 'preparingWorktree', showInMenu: true })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'bad', projectId: 'p', worktreePath: '/wt/1', worktreeUnavailable: true }, repo), { ok: false, reason: 'worktreeUnavailable', showInMenu: true })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'cln', projectId: 'p', worktreePath: '/wt/1', worktreeCleaned: true }, repo), { ok: false, reason: 'worktreeCleaned', showInMenu: true })
  assert.deepEqual(resolveThreadWorktreeTarget({ ...baseState, supportsWorktrees: false }, { id: 'wt', projectId: 'p', worktreePath: '/wt/1' }, repo), { ok: false, reason: 'worktreesUnsupported', showInMenu: true })
  assert.deepEqual(resolveThreadWorktreeTarget(baseState, { id: 'wt', projectId: 'p', worktreePath: '/wt/1' }, repo), {
    ok: true, kind: 'worktree', projectId: 'p', previousThreadId: 'wt', worktreePath: '/wt/1',
  })
  assert.deepEqual(resolveThreadWorktreeTarget({ ...baseState, supportsWorktrees: false }, { id: 'loc', projectId: 'p' }, repo), {
    ok: true, kind: 'local', projectId: 'p', worktreePath: '',
  })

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
    items: ['rename'],
    disabled: ['rename'],
    target: { ok: false, reason: 'missing', showInMenu: false },
  })

  assert.equal(cachedWorktreeMatches({ isRepo: true, worktrees: [{ path: '/wt/1', branch: 'feat/a' }] }, '/wt/1', 'feat/a'), true)
  assert.equal(cachedWorktreeMatches({ isRepo: true, worktrees: [{ path: '/wt/1', branch: 'feat/b' }] }, '/wt/1', 'feat/a'), false)
  assert.equal(cachedWorktreeMatches({ isRepo: true, error: 'boom', worktrees: [{ path: '/wt/1', branch: 'feat/a' }] }, '/wt/1', 'feat/a'), false)
  assert.equal(cachedWorktreeMatches({ isRepo: true, worktrees: [{ path: '/wt/1', branch: null }] }, '/wt/1', ''), true)

  assert.deepEqual(normalizeThreadMenuRequest({ items: ['copy', 'rename', 'rename', 'newWorktreeSession', 'close'], disabled: ['close', 'newWorktreeSession'] }, false), {
    items: ['rename', 'newWorktreeSession'],
    disabled: ['newWorktreeSession'],
    labels: { rename: '重命名', newWorktreeSession: '在当前工作树新建会话' },
  })
  assert.deepEqual(normalizeThreadMenuRequest({ items: ['invalid'], labels: { rename: 'Custom Rename' } }, true), {
    items: ['rename'],
    disabled: [],
    labels: { rename: 'Custom Rename', newWorktreeSession: 'New conversation in this worktree' },
  })
})

test('在当前工作树新建会话支持跨项目、多工作树隔离、空白草稿复用与缓存刷新', () => {
  const projA = { id: 'p', name: '项目A', path: '/repo-a' }
  const projB = { id: 'q', name: '项目B', path: '/repo-b' }
  const wt1 = { ...thread('wt1'), projectId: 'p', status: 'completed', turnId: 'turn-1', worktreePath: '/wt/a1', branch: 'feat/a1' }
  const wt2 = { ...thread('wt2'), projectId: 'p', status: 'settled', turnId: 'turn-2', settledAt: '2026-01-01T00:00:00Z', worktreePath: '/wt/a2', branch: 'feat/a2' }
  const wtB = { ...thread('wtB'), projectId: 'q', status: 'running', turnId: 'turn-3', worktreePath: '/wt/b1', branch: 'feat/b1' }
  const waitB = { ...thread('waitB'), projectId: 'q', status: 'waiting', turnId: 'turn-4', worktreePath: '/wt/b2', branch: 'feat/b2' }
  const bgB = { ...thread('bgB'), projectId: 'q', status: 'completed', turnId: 'turn-5', background: [{ id: 'bg-1' }], worktreePath: '/wt/b3', branch: 'feat/b3' }
  const localB = { ...thread('locB'), projectId: 'q', status: 'completed', turnId: 'turn-6' }
  const { model, sent, state, reply } = fixture({
    revision: 1,
    supportsWorktrees: true,
    projects: [projA, projB],
    threads: [wt1, wt2, wtB, waitB, bgB, localB],
    providers,
  })
  const draftOf = cmd => {
    const row = savedDraft(cmd)
    state.threads.unshift(row)
    return row
  }

  // 1. 当前在 wt1，对同项目非选中且已收尾的 wt2 发起新建；确认前不切走当前会话
  model.select('p', 'wt1')
  model.editDraft('保留的输入')
  model.action('newSession', { fromThreadId: 'wt2', expectedWorktreePath: '/wt/a2' })
  assert.equal(model.view().thread.id, 'wt1')
  assert.equal(model.view().draft, '保留的输入')
  const save1 = sent.shift()
  assert.equal(save1.type, 'saveSessionDraft')
  assert.equal(save1.projectId, 'p')
  assert.equal(save1.draft, '')
  const d1 = draftOf(save1)
  reply(save1)
  const set1 = sent.shift()
  assert.equal(set1.type, 'setWorkspace')
  assert.deepEqual(
    Object.keys(set1).sort(),
    ['branch', 'envMode', 'isRemote', 'previousThreadId', 'projectId', 'requestId', 'startFromOrigin', 'threadId', 'type'],
  )
  assert.equal(set1.projectId, 'p')
  assert.equal(set1.threadId, d1.id)
  assert.equal(set1.envMode, 'local')
  assert.equal(set1.branch, '')
  assert.equal(set1.isRemote, false)
  assert.equal(set1.startFromOrigin, false)
  assert.equal(set1.previousThreadId, 'wt2')
  // 确认前仍停留在 wt1
  assert.equal(model.view().thread.id, 'wt1')
  d1.worktreePath = '/wt/a2'
  d1.branch = 'feat/a2'
  reply(set1)
  assert.equal(model.view().thread.id, d1.id)
  assert.equal(model.view().project.id, 'p')
  assert.equal(model.view().thread.worktreePath, '/wt/a2')
  assert.equal(model.view().draft, '')
  assert.equal(sent.length, 0)

  // 2. 再次点击相同工作树且当前空白草稿未编辑 -> 0 IPC 直接复用
  model.action('newSession', { fromThreadId: 'wt2', expectedWorktreePath: '/wt/a2' })
  assert.equal(model.view().thread.id, d1.id)
  assert.equal(sent.length, 0)

  // 3. 普通新建不会误复用工作树草稿
  model.action('newSession', 'p')
  const mainDraftId = model.view().thread.id
  assert.notEqual(mainDraftId, d1.id)
  assert.equal(model.view().thread.worktreePath, undefined)
  assert.equal(sent.length, 0)

  // 4. 在主工作副本目标上右键新建 -> 复用主工作副本空白草稿且 0 IPC
  model.select('p', 'wt1')
  model.action('newSession', { fromThreadId: 'locB', expectedWorktreePath: '' })
  assert.equal(model.view().project.id, 'q')
  assert.equal(model.view().thread.worktreePath, undefined)
  assert.equal(sent.length, 0)

  // 5. 给 wt2 草稿输入内容后再新建 -> 不再复用 d1，而是创建新草稿
  model.select('p', d1.id)
  model.editDraft('已编辑')
  model.action('newSession', { fromThreadId: 'wt2', expectedWorktreePath: '/wt/a2' })
  const save2 = sent.shift()
  const d2 = draftOf(save2)
  reply(save2)
  const set2 = sent.shift()
  d2.worktreePath = '/wt/a2'
  d2.branch = 'feat/a2'
  reply(set2)
  assert.notEqual(model.view().thread.id, d1.id)
  assert.equal(model.view().thread.id, d2.id)
  assert.equal(model.view().draft, '')

  // 6. 对 wt1（不同工作树）新建不会误复用 wt2 草稿，且运行/等待/后台目标均可复用有效工作树
  for (const target of [wt1, wtB, waitB, bgB]) {
    model.action('newSession', { fromThreadId: target.id, expectedWorktreePath: target.worktreePath })
    const save = sent.shift()
    const created = draftOf(save)
    reply(save)
    const set = sent.shift()
    assert.equal(set.previousThreadId, target.id)
    assert.equal(set.projectId, target.projectId)
    created.worktreePath = target.worktreePath
    created.branch = target.branch
    reply(set)
    assert.equal(model.view().thread.id, created.id)
    assert.equal(model.view().thread.worktreePath, target.worktreePath)
  }

  // 7. 跨项目冷缓存：setWorkspace 之前 0 次 loadRefs
  model.select('p', 'wt1')
  assert.equal(sent.length, 0)

  // 8. 跨项目热缓存复用与过期刷新 + 非活动项目缓存驱逐
  model.select('q', 'locB')
  model.loadRefs()
  const refQ = sent.shift()
  assert.equal(refQ.type, 'loadRefs')
  model.receive({
    requestId: refQ.requestId,
    ok: true,
    git: { isRepo: true, currentBranch: 'main', refs: [], worktrees: [{ path: '/wt/b1', branch: 'feat/b1' }] },
  })
  // 切回 p，并预热 p 的缓存
  model.select('p', 'wt1')
  model.loadRefs()
  const refP = sent.shift()
  model.receive({
    requestId: refP.requestId,
    ok: true,
    git: { isRepo: true, currentBranch: 'main', refs: [], worktrees: [{ path: '/wt/a1', branch: 'feat/a1' }] },
  })
  // 跨项目新建到 wtB（q 的缓存已命中且路径+分支匹配 -> 不发 loadRefs）
  model.action('newSession', { fromThreadId: 'wtB', expectedWorktreePath: '/wt/b1' })
  assert.equal(sent.length, 0)
  assert.equal(model.view().project.id, 'q')
  assert.equal(model.view().thread.worktreePath, '/wt/b1')

  // 切回 p，对 wtB 之外的 waitB（/wt/b2 不在 q 的缓存里）触发新建 -> 命中缓存缺失 -> 发 1 次 loadRefs(true)
  model.select('p', 'wt1')
  model.action('newSession', { fromThreadId: 'waitB', expectedWorktreePath: '/wt/b2' })
  const refQ2 = sent.shift()
  assert.equal(refQ2.type, 'loadRefs')
  assert.equal(refQ2.projectId, 'q')
  model.receive({
    requestId: refQ2.requestId,
    ok: true,
    git: { isRepo: true, currentBranch: 'main', refs: [], worktrees: [{ path: '/wt/b2', branch: 'feat/b2' }] },
  })

  // 非活动项目 p 的工作树被清理 -> 仅驱逐 p 的缓存，不影响当前项目 q
  state.revision++
  state.threads.find(item => item.id === 'wt1').worktreeCleaned = true
  model.receive({ type: 'update', state: structuredClone(state) })
  assert.equal(sent.length, 0)
  model.loadRefs()
  assert.equal(sent.length, 0) // q 缓存仍保留
  model.select('p', 'wt2')
  model.loadRefs()
  assert.equal(sent.shift()?.type, 'loadRefs') // p 缓存已被驱逐，重新拉取
})

test('在当前工作树新建会话处理不可用状态、并发去重、竞态与失败回滚（零静默回退）', () => {
  const projA = { id: 'p', name: '项目A', path: '/repo-a' }
  const projB = { id: 'q', name: '项目B', path: '/repo-b' }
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
  const { model, sent, state, reply } = fixture({
    revision: 1,
    supportsWorktrees: true,
    projects: [projA, projB, projOff, scratch],
    threads: [current, src, ...cases],
    providers: {
      codex: { available: true, generation: 'gen-new' },
      agy: { available: true, generation: 'gen-agy' },
    },
  })
  // 当前选中线程带有旧 generation + reconfirm，跨项目新建应选择干净 provider/generation
  current.reconfirm = true
  current.modelGeneration = 'gen-old'
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  model.select('p', 'cur')
  model.editDraft('不要丢失')

  for (const item of cases) {
    model.action('newSession', { fromThreadId: item.id, expectedWorktreePath: item.worktreePath || '' })
    assert.equal(sent.length, 0, item.id)
    assert.equal(model.view().thread.id, 'cur')
    assert.equal(model.view().draft, '不要丢失')
    assert.ok(model.view().error, item.id)
  }

  // supportsWorktrees 关闭时拒绝工作树新建
  state.supportsWorktrees = false
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  assert.equal(sent.length, 0)
  assert.ok(model.view().error)
  state.supportsWorktrees = true
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })

  // expectedWorktreePath 过期竞态
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/stale' })
  assert.equal(sent.length, 0)
  assert.equal(model.view().error, '会话工作区已变化，请重新选择。')

  // 快速双击去重 + 干净 generation
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  assert.equal(sent.length, 1)
  const saveDup = sent.shift()
  assert.equal(saveDup.modelGeneration, 'gen-new')
  // saveSessionDraft 期间源会话工作树变成已清理 -> pump 拦截且不发 setWorkspace
  src.worktreeCleaned = true
  state.threads.unshift(savedDraft(saveDup))
  reply(saveDup)
  assert.equal(sent.length, 0)
  assert.equal(model.view().thread.id, 'cur')
  assert.equal(model.view().draft, '不要丢失')
  assert.equal(model.view().error, '会话工作区已变化，请重新选择。')

  // 恢复 src，测试 saveSessionDraft 被宿主拒绝 -> 清理 local、丢弃队列 setWorkspace、展示全局错误
  src.worktreeCleaned = false
  state.revision++
  model.receive({ type: 'update', state: structuredClone(state) })
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  const saveFail = sent.shift()
  model.receive({ requestId: saveFail.requestId, ok: false, error: '保存失败' })
  assert.equal(sent.length, 0)
  assert.equal(model.view().thread.id, 'cur')
  assert.equal(model.view().error, '保存失败')
  assert.equal(model.view().localDrafts.length, 0)

  // setWorkspace 被宿主拒绝 -> 不切走当前会话，展示全局错误
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  const saveOk = sent.shift()
  const drafted = savedDraft(saveOk)
  state.threads.unshift(drafted)
  reply(saveOk)
  const setFail = sent.shift()
  model.receive({ requestId: setFail.requestId, ok: false, error: '工作树已失效' })
  assert.equal(model.view().thread.id, 'cur')
  assert.equal(model.view().draft, '不要丢失')
  assert.equal(model.view().error, '工作树已失效')

  // setWorkspace 在途时用户主动切换会话 -> 迟到回执不抢焦点
  model.action('newSession', { fromThreadId: 'src', expectedWorktreePath: '/wt/q1' })
  const saveLate = sent.shift()
  const draftedLate = savedDraft(saveLate)
  state.threads.unshift(draftedLate)
  reply(saveLate)
  const setLate = sent.shift()
  model.select('q', 'src')
  draftedLate.worktreePath = '/wt/q1'
  draftedLate.branch = 'feat/q1'
  reply(setLate)
  assert.equal(model.view().thread.id, 'src')
})
