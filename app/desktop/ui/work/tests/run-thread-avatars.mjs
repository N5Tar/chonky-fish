import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { AGENT_AVATAR_IDS, resolveThreadAvatar } from '../algorithms/agent-persona.js'
import { messageSpeaker } from '../algorithms/message-speaker.js'

let cached
async function loadThreadItem() {
  if (cached) return cached
  const dir = mkdtempSync(join(tmpdir(), 'fish-thread-item-'))
  const stub = `export const get = id => document.getElementById(id)
export const providerLabel = { agy: 'AGY', codex: 'Codex' }
export const statusLabel = { idle: '空闲', running: '运行中', waiting: '等待处理', completed: '已完成', failed: '失败' }
export const element = (tag, text = '', className = '') => Object.assign(document.createElement(tag), { className, textContent: text })`
  const built = await build({
    entryPoints: [fileURLToPath(new URL('../thread-item.js', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{ name: 'stub-timeline', setup(b) {
      b.onResolve({ filter: /^\.\/timeline\.js$/ }, () => ({ path: 'timeline', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: stub, loader: 'js' }))
    } }],
  })
  const out = join(dir, 'thread-item.mjs')
  writeFileSync(out, built.outputFiles[0].text)
  return (cached = await import(pathToFileURL(out).href).finally(() => rmSync(dir, { recursive: true, force: true })))
}

function createNode(tag, className = '') {
  const attrs = new Map(), clicks = [], classes = new Set(className.split(/\s+/).filter(Boolean))
  return {
    tagName: tag.toUpperCase(), dataset: {}, children: [], textContent: '', title: '', disabled: false, dateTime: '',
    get className() { return [...classes].join(' ') },
    set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/)) if (c) classes.add(c) },
    classList: {
      add: (...cs) => cs.forEach(c => c && classes.add(c)),
      toggle: (c, f) => ((f === undefined ? !classes.has(c) : f) ? classes.add(c) : classes.delete(c)),
      contains: c => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => attrs.get(k) ?? null,
    hasAttribute: k => attrs.has(k),
    append(...xs) { for (const x of xs) if (x) this.children.push(...(x.fragment ? x.children : [x])) },
    cloneNode() { return Object.assign(createNode(this.tagName, this.className), { children: this.children.map(c => c.cloneNode()) }) },
    addEventListener: (t, fn) => t === 'click' && clicks.push(fn),
    click() { clicks.forEach(fn => fn({ target: this })) },
    querySelector(sel) { return sel === 'svg' ? this.children.find(c => c.tagName === 'SVG') || null : null },
  }
}

const find = (root, cls) => root.classList.contains(cls) ? root : root.children.reduce((hit, c) => hit || find(c, cls), null)
const frag = child => ({ fragment: true, children: [child], cloneNode: () => frag(child.cloneNode()) })

function installDom() {
  const map = new Map([['issuePage', { hidden: true }]])
  for (const id of ['no-project-icon', 'sidebar-completed', 'sidebar-settle', 'sidebar-restore', 'new']) {
    const svg = createNode('svg', id === 'no-project-icon' ? 'no-project' : '')
    map.set(id, { content: frag(svg), querySelector: () => svg })
  }
  const prev = globalThis.document
  globalThis.document = { createElement: createNode, getElementById: id => map.get(id) || null }
  return () => { if (prev === undefined) delete globalThis.document; else globalThis.document = prev }
}

const project = { id: 'p', name: 'chonkyFish', path: '/workspace/chonkyFish' }
const scratch = { id: 's', name: '无项目', path: '', scratch: true }
const viewOf = (extra = {}) => ({ ready: true, busy: false, failed: [], thread: null, state: { deviceName: '本机', supportsSettlement: true, providers: { agy: { name: 'AGY', driver: 'agy' }, codex: { name: 'Codex', driver: 'codex' } } }, ...extra })

test('侧栏头像复用 resolveThreadAvatar，覆盖 6 款，重复渲染/改名/换状态不漂移', async t => {
  const restore = installDom(); t.after(restore)
  const { threadItem } = await loadThreadItem()
  const seen = new Set()
  for (let i = 0; i < 64; i++) seen.add(find(threadItem({ item: { id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, title: 'T', provider: 'agy', status: 'completed' }, project, section: 'active' }, viewOf(), () => {}, () => {}), 'thread-avatar').dataset.character)
  assert.deepEqual([...seen].sort(), [...AGENT_AVATAR_IDS].sort())
  const id = '33333333-3333-4333-8333-333333333333', expected = resolveThreadAvatar(id)
  assert.equal(messageSpeaker({ id: 'm', role: 'assistant', provider: 'agy' }, null, { threadAvatar: expected }).character, expected)
  for (const [item, section] of [
    [{ id, title: '原标题', provider: 'agy', status: 'completed' }, 'active'],
    [{ id, title: '原标题', provider: 'agy', status: 'completed' }, 'active'],
    [{ id, title: '改名后长标题', provider: 'codex', lastProvider: 'agy', usedProviders: ['agy', 'codex'], model: 'gpt-5', status: 'running' }, 'running'],
    [{ id: id.toUpperCase(), title: '大写 ID', provider: 'codex', status: 'waiting', approvals: [{}] }, 'attention'],
    [{ id, title: '已收尾', provider: 'agy', status: 'completed', settledAt: '2026-12-28T08:00:00Z' }, 'settled'],
  ]) {
    const avatar = threadItem({ item, project, section, time: '2026-12-28T10:00:00Z' }, viewOf(), () => {}, () => {}).children[0].children[0]
    assert.deepEqual([avatar.className, avatar.dataset.character, avatar.getAttribute('aria-hidden'), !!find(avatar, 'agent-avatar-art')], ['thread-avatar', expected, 'true', true])
  }
  const forked = { id: '55555555-5555-4555-8555-555555555555', forkedFrom: { threadId: id, turnId: 't1' }, title: '分叉', provider: 'agy', status: 'completed' }
  assert.equal(find(threadItem({ item: forked, project, section: 'active' }, viewOf(), () => {}, () => {}), 'thread-avatar').dataset.character, resolveThreadAvatar(forked.id))
})

test('草稿、选中、运行中与收尾行保留长标题、悬停提示与交互回调', async t => {
  const restore = installDom(); t.after(restore)
  const { threadItem } = await loadThreadItem()
  const opened = [], settled = [], longTitle = '超长中文会话标题用于确认侧栏头像不会挤掉标题_very_long_english_token'
  const draft = threadItem({ item: { id: '7f3c8e2a-4b91-4d6f-a012-9c8b7a6d5e4f', title: longTitle, provider: 'agy', status: 'idle', draft: '草稿' }, project: scratch, section: 'drafts' }, viewOf(), () => {}, () => {})
  assert.ok(draft.children[0].className === 'draft-row' && draft.children[0].children.length === 3 && !find(draft, 'thread-environment') && find(draft, 'draft-mark') && find(draft, 'no-project') && draft.children[0].title.includes(longTitle) && find(draft, 'thread-title').textContent === longTitle && !find(draft, 'settle-thread'))
  const activeId = '33333333-3333-4333-8333-333333333333'
  const active = threadItem({ item: { id: activeId, title: longTitle, provider: 'agy', status: 'completed', branch: 'feat/a', worktreePath: '/wt' }, project, section: 'active' }, viewOf({ thread: { id: activeId } }), (p, id) => opened.push([p, id]), (id, v) => settled.push([id, v]), { id: 42, title: '议题' })
  const btn = active.children[0]
  assert.ok(btn.children.length === 3 && !find(btn, 'thread-environment') && !find(btn, 'thread-providers') && !find(btn, 'worktree-indicator'))
  assert.ok(btn.getAttribute('aria-current') === 'page' && btn.getAttribute('aria-keyshortcuts') === 'F2 Shift+F10' && btn.title.includes(longTitle) && btn.title.includes('feat/a') && btn.title.includes('/wt') && find(btn, 'thread-issue') && find(btn, 'thread-title').classList.contains('truncate'))
  btn.click(); find(active, 'settle-thread').click()
  const running = threadItem({ item: { id: '11111111-1111-4111-8111-111111111111', title: '运行中', provider: 'agy', status: 'running' }, project, section: 'running' }, viewOf(), () => {}, () => {})
  assert.ok(running.children[0].children.length === 3 && !find(running, 'thread-environment') && find(running, 'thread-stamp').dataset.tone === 'running' && !find(running, 'settle-thread'))
  const doneId = 'd92a4c10-8e33-4f19-b702-1a2b3c4d5e6f'
  const done = threadItem({ item: { id: doneId, title: longTitle, provider: 'codex', status: 'completed', settledAt: '2026-12-28T08:00:00Z' }, project, section: 'settled' }, viewOf(), () => {}, (id, v) => settled.push([id, v]))
  assert.ok(done.children[0].children.length === 2 && !find(done, 'thread-environment') && find(done.children[0].children[1], 'thread-title').textContent === longTitle)
  find(done, 'settle-thread').click()
  assert.deepEqual([opened, settled], [[[project.id, activeId]], [[activeId, true], [doneId, false]]])
})
