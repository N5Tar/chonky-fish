import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { reportLint } from '../../../../../scripts/quality/lint.mjs'
import { createI18n } from '../../../../shared/i18n/index.ts'
import { workspacePath } from '../workspace-path.ts'
import { fileManagerLabel, isWindowsPlatform, shortcutLabel } from '../algorithms/shortcut.ts'
import { projectIdentity, sidebarFilter, sidebarSections, sidebarTime } from '../algorithms/sidebar.ts'
import { filterProjectRows, newThreadProjects } from '../algorithms/new-thread.ts'
import { BLOODLUST_NORMAL_MS, BLOODLUST_REDUCED_MOTION_MS, BLOODLUST_TEXT, createBloodlustEffect } from '../bloodlust.ts'
import { validAnswers } from '../../../work/algorithms/answers.ts'

const SEED = 0x51a7b501
const MAIN_FILES = [
  'app/desktop/ui/work/client.ts',
  'app/desktop/ui/work/elements.ts',
  'app/desktop/ui/work/native-viewport.ts',
  'app/desktop/ui/work/questions.ts',
  'app/desktop/ui/work/branch-toolbar.ts',
  'app/desktop/ui/work/bloodlust.ts',
  'app/desktop/ui/work/sidebar.ts',
  'app/desktop/ui/work/thread-item.ts',
  'app/desktop/ui/work/thread-rename.ts',
  'app/desktop/ui/work/new-thread.ts',
  'app/desktop/ui/work/workspace-path.ts',
  'app/desktop/ui/work/algorithms/sidebar.ts',
  'app/desktop/ui/work/algorithms/shortcut.ts',
  'app/desktop/ui/work/algorithms/new-thread.ts',
]

function makeRng(seed) {
  let s = seed | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    const t = Math.imul(s ^ (s >>> 15), 1 | s)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0) / 4294967296
  }
}

const pick = (r, list) => list[Math.floor(r() * list.length)]

// Independent reference oracles matching the original JS specifications.
const oracleFold = text => text.normalize('NFKC').toLocaleLowerCase('en-US').trim()

function oracleSidebarFilter(query) {
  const terms = Array.from(oracleFold(query).matchAll(/"([^"]+)"|(\S+)/g), m => m[1] || m[2])
  return parts => {
    if (!terms.length) return true
    const haystack = oracleFold(parts.filter(Boolean).join('\n'))
    return terms.every(term => haystack.includes(term))
  }
}

function oracleSidebarSections(view, scope, query, scratchLabel = '无项目') {
  const { state, drafts, pendingSettlements } = view
  const projects = new Map(state.projects.map(p => [p.id, p]))
  const match = oracleSidebarFilter(query)
  const sections = { drafts: [], attention: [], running: [], active: [], settled: [] }
  const add = (item, section, timeOverride, pendingSettle) => {
    const project = projects.get(item.projectId)
    if (!project || (scope.size && !scope.has(project.id))) return
    const extra = project.scratch ? scratchLabel : ''
    if (!match([item.title, project.name, extra, project.path, state.deviceName, item.branch, item.worktreePath, item.provider])) return
    const time = timeOverride ?? (section === 'running' ? (item.startedAt || item.updatedAt) : section === 'settled' ? item.settledAt : item.updatedAt)
    sections[section].push(pendingSettle ? { item, project, time, section, pendingSettle } : { item, project, time, section })
  }
  for (const draft of drafts) add(draft, 'drafts')
  for (const thread of state.threads) {
    if (thread.isDraft) continue
    const working = ['starting', 'running', 'cancelling'].includes(thread.status) || (thread.status !== 'waiting' && !!thread.backgroundWaiting)
    const needsAttention = thread.status === 'waiting' || (thread.status === 'completed' && !!thread.unread) ||
      ['failed', 'unknown'].includes(thread.status)
    const pending = pendingSettlements?.size ? pendingSettlements.get(thread.id) : undefined
    let section = working ? 'running' : thread.settledAt ? 'settled' : needsAttention ? 'attention' : 'active'
    let timeOverride
    let pendingSettle
    if (!working && pending) {
      pendingSettle = pending.settled ? 'settling' : 'restoring'
      if (pending.settled && !thread.settledAt) {
        section = 'settled'
        timeOverride = pending.startedAt || thread.updatedAt
      } else if (!pending.settled && thread.settledAt) {
        section = needsAttention ? 'attention' : 'active'
        timeOverride = thread.updatedAt
      }
    }
    add(thread, section, timeOverride, pendingSettle)
  }
  for (const list of [sections.running, sections.settled]) {
    list.sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0))
  }
  return sections
}

function oracleProjectIdentity(name) {
  const colors = ['gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose']
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const glyphs = word => Array.from(seg.segment(word), item => item.segment)
  const initial = glyph => glyphs(glyph.toUpperCase())[0]
  let index = 0
  for (const c of oracleFold(name) || 'project') index = (index * 31 + c.codePointAt(0)) % colors.length
  const color = colors[index]
  const words = name.normalize('NFKC').match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)
  if (!words) return { color, text: 'PR' }
  const letters = glyphs(words[0])
  const first = letters[0]
  if (/^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(first)) return { color, text: first }
  const second = letters.slice(1).find(c => /\p{N}/u.test(c)) ||
    (words.length > 1 ? glyphs(words.at(-1))[0] : letters.at(-1))
  return { color, text: initial(first) + initial(second) }
}

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))

test('静态约束：main 组 14 个 .ts 文件零 any/ts-ignore/双断言/useEffect 且 lint/arch 零错误', () => {
  for (const rel of MAIN_FILES) {
    const src = readFileSync(fileURLToPath(new URL('../../../../../' + rel, import.meta.url)), 'utf8')
    const stripped = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    assert.equal(/\buseEffect\b/.test(stripped), false, `${rel} must not use useEffect`)
    assert.equal(/\buseLayoutEffect\b/.test(stripped), false, `${rel} must not use useLayoutEffect`)
    assert.equal(/@ts-(?:ignore|expect-error|nocheck)/.test(src), false, `${rel} must not use @ts-*`)
    assert.equal(/\bas\s+unknown\s+as\b/.test(stripped), false, `${rel} must not use double cast`)
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(stripped), false, `${rel} must not use any`)
  }
  const baseline = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../../scripts/quality/use-effect-baseline.json', import.meta.url)), 'utf8'))
  for (const rel of MAIN_FILES) assert.equal(Object.hasOwn(baseline, rel), false, `${rel} should not be in use-effect baseline`)
  assert.deepEqual(reportLint(MAIN_FILES, { arch: true, cwd: repoRoot }), [])
  assert.deepEqual(reportLint(MAIN_FILES, { cwd: repoRoot }), [])
  const clientSrc = readFileSync(fileURLToPath(new URL('../client.ts', import.meta.url)), 'utf8')
  assert.match(clientSrc, /globalThis\.__SETTLED_RETENTION__/, 'client.ts must keep direct globalThis.__SETTLED_RETENTION__ for esbuild.define')
  assert.doesNotMatch(clientSrc, /from\s+['"]\.\.\/\.\.\/work\/details\//, 'browser client.ts must not import Node details modules')
  assert.match(clientSrc, /if\s*\(!value\.repo\)/, 'parseGitInfo must handle GitNonRepoStatus (repo: false)')
})

test('sidebarFilter 与 sidebarSections 与独立 oracle 完全等价（固定种子，含引号/空白/NFKC/Σ/乐观收尾/非法时间戳）', () => {
  const r = makeRng(SEED)
  const vocab = [
    '', '  ', 'alpha', 'Beta', 'ＣＬＩ', '报告', 'Σ', 'ς', 'fix/sidebar',
    '  padded  ', 'line1\nline2', 'no project', 'No Project', '无项目',
    'codex', 'agy', 'api.deepseek', 'MacBook-Pro', '/Users/test/repo', '/wt/feat-a',
    'café', 'cafe\u0301', 'emoji 🐟', 'A2UI', '  foo bar  ',
  ]
  const queries = [
    '', '   ', 'alpha', 'BETA', 'cli', 'ｃｌｉ 报告', '"cli 报告"', '" foo "',
    '"line1\nline2"', '"no project"', 'σ', 'Σ', 'cafe\u0301', 'codex macbook',
    '""', '"', 'alpha nonexistent', '   "foo bar"   ', '无项目', '🐟',
  ]

  // Direct sidebarFilter equivalence across 400 randomized part tuples.
  for (let i = 0; i < 400; i++) {
    const query = i < queries.length ? queries[i] : pick(r, vocab) + (r() < 0.5 ? ' ' + pick(r, vocab) : '')
    const parts = Array.from({ length: Math.floor(r() * 6) }, () => r() < 0.15 ? null : r() < 0.15 ? undefined : pick(r, vocab))
    const actual = sidebarFilter(query)(parts)
    const expected = oracleSidebarFilter(query)(parts)
    assert.equal(actual, expected, `filter mismatch for query=${JSON.stringify(query)} parts=${JSON.stringify(parts)}`)
  }

  // sidebarSections equivalence, uniqueness invariant, priority order, and scratch protection.
  const statuses = ['idle', 'starting', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled', 'unknown']
  const stamps = [
    undefined, null, '', 'invalid', '2026-12-01T00:00:00Z',
    '2026-12-10T12:00:00Z', '2026-12-15T06:30:00Z', '2026-12-30T08:00:00Z',
  ]
  const projects = [
    { id: 'p1', name: 'chonkyFish', path: '/repo/fish' },
    { id: 'p2', name: '无项目', path: '/repo/user-no-project' }, // Real user project literally named 无项目
    { id: 'sc', name: '无项目', path: '/scratch', scratch: true },
    { id: 'p3', name: 'Ａ２ＵＩ', path: '/repo/a2ui', pinned: true },
    { id: 'off', name: 'Offline', path: '/repo/off', unavailable: true },
  ]
  const threads = Array.from({ length: 120 }, (_, i) => ({
    id: `t${i}`,
    projectId: pick(r, projects).id,
    title: pick(r, vocab) + ' #' + i,
    isDraft: r() < 0.08,
    status: pick(r, statuses),
    unread: r() < 0.25,
    backgroundWaiting: r() < 0.12,
    branch: r() < 0.5 ? 'feat/' + pick(r, ['a', 'b', 'Σ']) : undefined,
    worktreePath: r() < 0.35 ? '/wt/' + i : undefined,
    provider: pick(r, ['codex', 'agy', 'dsh', 'api.deepseek']),
    startedAt: pick(r, stamps) ?? undefined,
    updatedAt: pick(r, stamps) ?? undefined,
    settledAt: r() < 0.3 ? pick(r, stamps) : null,
  }))
  const drafts = [
    { id: 'd1', projectId: 'p1', title: '新会话' },
    { id: 'd2', projectId: 'sc', title: '无项目草稿' },
  ]
  const pendingSettlements = new Map()
  for (let i = 0; i < 20; i++) {
    pendingSettlements.set(`t${i * 5}`, { settled: r() < 0.5, startedAt: pick(r, stamps) ?? '' })
  }
  const view = { state: { projects, threads, deviceName: 'My MacBook-Pro' }, drafts, pendingSettlements }
  const scopes = [new Set(), new Set(['p1']), new Set(['sc', 'p2']), new Set(['missing'])]
  for (const scratchLabel of ['无项目', 'No project']) {
    for (const scope of scopes) {
      for (const query of queries) {
        const actual = sidebarSections(view, scope, query, scratchLabel)
        const expected = oracleSidebarSections(view, scope, query, scratchLabel)
        assert.deepEqual(Object.keys(actual), ['drafts', 'attention', 'running', 'active', 'settled'])
        for (const key of Object.keys(expected)) {
          assert.deepEqual(
            actual[key].map(e => [e.item.id, e.project.id, e.time ?? null, e.pendingSettle ?? null]),
            expected[key].map(e => [e.item.id, e.project.id, e.time ?? null, e.pendingSettle ?? null]),
            `section=${key} query=${JSON.stringify(query)} scratchLabel=${scratchLabel}`,
          )
        }
        // Invariant: each thread appears at most once across all sections.
        const seen = new Set()
        for (const key of Object.keys(actual)) {
          for (const entry of actual[key]) {
            assert.equal(seen.has(entry.item.id), false, `duplicate entry ${entry.item.id}`)
            seen.add(entry.item.id)
          }
        }
      }
    }
  }
  // When locale is EN ('No project'), real user project named '无项目' does NOT match 'no project'
  // (use clean thread titles so the match comes solely from the project identity).
  const cleanView = {
    state: {
      projects,
      threads: [
        { id: 'user-np', projectId: 'p2', title: 'Alpha task', status: 'completed', provider: 'codex' },
        { id: 'sc-np', projectId: 'sc', title: 'Beta task', status: 'completed', provider: 'codex' },
      ],
      deviceName: 'My MacBook-Pro',
    },
    drafts: [],
    pendingSettlements: new Map(),
  }
  const enNoProj = sidebarSections(cleanView, new Set(['p2', 'sc']), '"no project"', 'No project')
  const matchedProjects = new Set(Object.values(enNoProj).flat().map(e => e.project.id))
  assert.deepEqual([...matchedProjects], ['sc'])
})

test('projectIdentity 缓存与 unicode/边界输入与独立 oracle 一致，且返回不可变对象', () => {
  const names = [
    '', '   ', '!!!', 'chonkyFish', 'CHONKYFISH', ' Ａ２ｕｉ ', 'a2ui', '大肥鱼', 'かな', 'カタカナ',
    '한글', 'cafe\u0301', 'café', 'foo-bar-baz', '123', 'a1b2', '😀project', 'x',
  ]
  for (const name of names) {
    const a = projectIdentity(name)
    const b = projectIdentity(name)
    assert.deepEqual(a, oracleProjectIdentity(name))
    assert.equal(Object.isFrozen(a), true)
    assert.equal(a, b)
  }
  assert.deepEqual(projectIdentity(' Ａ２ｕｉ '), projectIdentity('a2ui'))
  // Exercise cache eviction beyond 256 entries.
  for (let i = 0; i < 320; i++) {
    const name = `Proj-${i}-测试`
    assert.deepEqual(projectIdentity(name), oracleProjectIdentity(name))
  }
})

test('sidebarTime 处理空值、未来时间、边界阈值与运行/静止格式', () => {
  const base = Date.parse('2026-12-30T12:00:00Z')
  assert.equal(sidebarTime(null, true, base), '')
  assert.equal(sidebarTime(undefined, false, base), '')
  assert.equal(sidebarTime('', true, base), '')
  assert.equal(sidebarTime('not-a-date', true, base), '')
  // Future timestamp clamps to 0 seconds.
  const future = '2026-12-30T12:05:00Z'
  assert.equal(sidebarTime(future, true, base), '0 秒')
  assert.equal(sidebarTime(future, false, base), '刚刚')
  assert.equal(sidebarTime('2026-12-30T11:59:01Z', true, base), '59 秒')
  assert.equal(sidebarTime('2026-12-30T11:59:00Z', true, base), '1 分钟')
  assert.equal(sidebarTime('2026-12-30T11:00:00Z', true, base), '1 小时')
  assert.equal(sidebarTime('2026-12-30T10:59:00Z', true, base), '1 小时 1 分')
  assert.equal(sidebarTime('2026-12-29T12:00:00Z', false, base), '1 天')
})

test('workspacePath 隔离 scratch 容器目录，绝不回退到共享 scratch 根', () => {
  const scratch = { id: 's', scratch: true, path: '/shared/scratch' }
  const repo = { id: 'p', path: '/repo/main' }
  assert.equal(workspacePath(scratch, {}), undefined)
  assert.equal(workspacePath(scratch, { worktreePath: '/shared/scratch/t1' }), '/shared/scratch/t1')
  assert.equal(workspacePath({ ...scratch, unavailable: true }, { worktreePath: '/shared/scratch/t1' }), undefined)
  assert.equal(workspacePath(scratch, { worktreePath: '/shared/scratch/t1', worktreeUnavailable: true }), undefined)
  assert.equal(workspacePath(scratch, { worktreePath: '/shared/scratch/t1', worktreeCleaned: true }), undefined)
  assert.equal(workspacePath(repo, {}), '/repo/main')
  assert.equal(workspacePath(repo, { worktreePath: '/wt/1' }), '/wt/1')
  assert.equal(workspacePath(repo, { worktreePath: '' }), '/repo/main')
  assert.equal(workspacePath(null, { worktreePath: '/wt/1' }), '/wt/1')
  assert.equal(workspacePath(null, null), undefined)
})

test('newThreadProjects 与 filterProjectRows 保持排序、scratch 显示名本地化且保护真实同名项目', () => {
  const r = makeRng(SEED + 7)
  const realNamedNoProject = { id: 'real', name: '无项目', path: '/user/no-project' }
  const scratch = { id: 's', name: '无项目', path: '/scratch', scratch: true }
  const p1 = { id: 'p1', name: 'One', path: '/one', pinned: true }
  const p2 = { id: 'p2', name: 'Two', path: '/two' }
  const off = { id: 'off', name: 'Off', path: '/off', unavailable: true }

  const ordered = newThreadProjects({ projects: [p2, realNamedNoProject, off, p1, scratch], threads: [{ projectId: 'p2' }] }, 'p2')
  assert.equal(ordered.some(p => p.id === 'off'), false)
  assert.equal(ordered[0].id, 'p2')
  assert.equal(ordered[1].id, 'p1')
  assert.equal(ordered[2].id, 's') // pinned(1) + 1 = index 2

  const enRows = filterProjectRows(ordered, 'p2', '', 'No project')
  assert.equal(enRows.find(row => row.id === 's')?.name, 'No project')
  assert.equal(enRows.find(row => row.id === 's')?.shortcut, '⌥⌘N')
  assert.equal(enRows.find(row => row.id === 'real')?.name, '无项目')

  // Searching 'No project' in EN only hits the real scratch project, not the user project named '无项目'.
  const searchEn = filterProjectRows(ordered, 'p2', '"no project"', 'No project')
  assert.deepEqual(searchEn.map(row => row.id), ['s'])
  // Searching '无项目' still finds both scratch and the user project named '无项目'.
  const searchZh = filterProjectRows(ordered, 'p2', '无项目', 'No project')
  assert.deepEqual(new Set(searchZh.map(row => row.id)), new Set(['s', 'real']))

  // Unavailable scratch is preserved when explicitly unavailable and never replaced by synthetic scratch.
  const withOffScratch = newThreadProjects({ projects: [p1, { ...scratch, unavailable: true }], threads: [] }, 'p1')
  assert.deepEqual(withOffScratch.map(p => p.id), ['p1'])

  // Random ordering invariants: no duplicates, unavailable excluded, at most 9 numbered shortcuts.
  for (let trial = 0; trial < 50; trial++) {
    const count = 1 + Math.floor(r() * 14)
    const projects = Array.from({ length: count }, (_, i) => ({
      id: `p${i}`, name: `Proj ${i}`, path: `/p/${i}`, pinned: r() < 0.3, unavailable: r() < 0.2,
    }))
    if (r() < 0.5) projects.push({ id: 'sc', name: '无项目', path: '/scratch', scratch: true, pinned: r() < 0.2, unavailable: r() < 0.15 })
    const threads = Array.from({ length: 20 }, () => ({ projectId: pick(r, projects).id }))
    const currentId = r() < 0.7 ? pick(r, projects).id : undefined
    const list = newThreadProjects({ projects, threads }, currentId)
    assert.equal(new Set(list.map(p => p.id)).size, list.length)
    assert.equal(list.some(p => p.unavailable), false)
    const rows = filterProjectRows(list, currentId, '', 'No project')
    const numbered = rows.filter(row => /^⌘[1-9]$/.test(row.shortcut ?? ''))
    assert.ok(numbered.length <= 9)
  }
})

test('shortcutLabel 与 fileManagerLabel 在双平台下一致', () => {
  assert.equal(isWindowsPlatform({ platform: 'Win32' }), true)
  assert.equal(isWindowsPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0)' }), true)
  assert.equal(isWindowsPlatform({ platform: 'MacIntel' }), false)
  assert.equal(isWindowsPlatform(null), false)
  assert.equal(shortcutLabel('⌘⇧N', true), 'Ctrl+Shift+N')
  assert.equal(shortcutLabel('⌥⌘N', true), 'Ctrl+Alt+N')
  assert.equal(shortcutLabel('⌘Enter', true), 'Alt+Enter')
  assert.equal(shortcutLabel('⌘点击', true), 'Ctrl+点击')
  assert.equal(shortcutLabel('⌘⇧N', false), '⌘⇧N')
  assert.equal(fileManagerLabel(true), '在资源管理器中显示')
  assert.equal(fileManagerLabel(false), '在访达中显示')
})

test('createBloodlustEffect 覆盖重触发清理、会话隔离、减弱动态与缺失 body 保护', () => {
  const noBody = createBloodlustEffect({ document: { body: null, createElement: () => { throw new Error('should not create') } } })
  assert.equal(noBody.trigger('a'), false)
  noBody.dispose()

  const makeNode = tag => ({
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    attrs: new Map(),
    children: [],
    parent: null,
    setAttribute(k, v) { this.attrs.set(k, v) },
    append(...xs) {
      for (const x of xs) {
        if (x && typeof x === 'object') x.parent = this
        this.children.push(x)
      }
    },
    remove() {
      if (!this.parent) return
      this.parent.children = this.parent.children.filter(c => c !== this)
      this.parent = null
    },
  })
  const body = makeNode('body')
  const timers = new Map()
  let seq = 1
  let reduced = false
  const fx = createBloodlustEffect({
    document: { body, createElement: makeNode },
    window: { matchMedia: () => ({ matches: reduced }) },
    setTimer(fn, ms) { const id = seq++; timers.set(id, { fn, ms }); return id },
    clearTimer(id) { timers.delete(id) },
  })
  assert.equal(fx.trigger('a'), true)
  assert.equal(body.children.length, 1)
  assert.equal(timers.values().next().value.ms, BLOODLUST_NORMAL_MS)
  assert.equal(body.children[0].children[1].children[1].textContent, BLOODLUST_TEXT)
  fx.clear('b')
  assert.equal(body.children.length, 1)
  reduced = true
  fx.trigger('b')
  assert.equal(body.children.length, 1)
  assert.equal(timers.size, 1)
  assert.equal(timers.values().next().value.ms, BLOODLUST_REDUCED_MOTION_MS)
  fx.clear('b')
  assert.equal(body.children.length, 0)
  assert.equal(timers.size, 0)
})

test('i18n 词典与 CLI 未找到提示键双端对称，questions validAnswers 边界校验有效', () => {
  const zh = createI18n('zh-CN')
  const en = createI18n('en')
  assert.equal(zh.t('health.cliUnavailable'), '未找到可用的官方签名 CLI，请检查本机安装。')
  assert.notEqual(en.t('health.cliUnavailable'), 'health.cliUnavailable')
  assert.equal(/[\u4e00-\u9fff]/.test(en.t('health.cliUnavailable')), false)
  assert.equal(zh.t('sidebar.scratch'), '无项目')
  assert.equal(en.t('sidebar.scratch'), 'No project')
  assert.equal(zh.t('empty.startScratch'), '无项目开始')
  assert.equal(en.t('empty.startScratch'), 'Start without project')

  const fields = [
    { title: 'Mode', type: 'choice', required: true, options: [{ label: 'A' }, { label: 'B' }], other: true },
    { title: 'Count', type: 'integer', required: true, options: [] },
    { title: 'Pick', type: 'multi', required: true, min: 1, max: 2, options: [{ label: 'X' }, { label: 'Y' }] },
  ]
  assert.equal(validAnswers(fields, [[0], '42', [0, 1]], 100), true)
  assert.equal(validAnswers(fields, ['custom', '42', [1]], 100), true)
  assert.equal(validAnswers(fields, [[0], '3.14', [0]], 100), false)
  assert.equal(validAnswers(fields, [[0], '42', [0, 0]], 100), false)
  assert.equal(validAnswers(fields, [[0], '42', []], 100), false)
  assert.equal(validAnswers(fields, [[0], 'bad\0', [0]], 100), false)
  assert.equal(validAnswers(fields, ['too long', '42', [0]], 5), false)
  assert.equal(validAnswers([{ title: 'T', type: 'text', required: true, options: [] }], ['\ud800'], 100), false)
  assert.equal(validAnswers([{ title: 'T', type: 'text', required: true, options: [] }], ['\udc00'], 100), false)
  assert.equal(validAnswers([{ title: 'T', type: 'text', required: true, options: [] }], ['\ud83d\udc1f'], 100), true)
  assert.equal(validAnswers([{ title: 'T', type: 'text', required: true, options: [] }], ['\udc00\ud800'], 100), false)
})
