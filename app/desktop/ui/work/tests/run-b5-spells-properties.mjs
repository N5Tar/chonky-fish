import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { dictionaries, extractPlaceholders } from '../../../../shared/i18n/index.ts'
import { extractIssueHeadings, stripInlineMarkdown, summarizeIssueNote } from '../algorithms/issue-digest.ts'
import {
  SPELL_CATEGORIES,
  countSpellChars,
  expandSpellForPreview,
  getBuiltinSpells,
  guardSpellBody,
  isReservedSpellCommand,
  normalizeCategory,
  normalizeCmdInput,
  parseSpellCommand,
  validateSpellDraft,
} from '../spellbook-rules.ts'
import { syncLocale } from '../../i18n.ts'

const SEED = 20261230

function makeRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return (state >>> 0) / 0x100000000
    },
    int(n) {
      return Math.floor(this.next() * n)
    },
    pick(list) {
      return list[this.int(list.length)]
    },
    bool(p = 0.5) {
      return this.next() < p
    },
  }
}

// Independent spec oracle for issue-digest.
function oracleStripInline(raw) {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function oracleSummarize(note, maxChars) {
  const slice = String(note?.text || '').slice(0, maxChars)
  if (note?.kind === 'selection') {
    return { isExcerpt: true, headline: '', summary: slice.trim() }
  }
  const blocks = []
  let fence = ''
  for (const rawLine of slice.split(/\r?\n/)) {
    const tick = /^\s{0,3}(`{3,}|~{3,})/.exec(rawLine)
    if (tick) {
      const m = tick[1][0]
      fence = !fence ? m : fence === m ? '' : fence
      continue
    }
    if (fence) {
      const code = rawLine.replace(/\s+/g, ' ').trim()
      if (code) blocks.push({ heading: false, text: code })
      continue
    }
    const line = rawLine.trim()
    if (!line || /^(?:[-*_]\s*){3,}$/.test(line)) continue
    if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(line)) continue
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (h) {
      const text = oracleStripInline(h[2])
      if (text) blocks.push({ heading: true, text })
      continue
    }
    const unquoted = line.replace(/^(?:>\s*)+/, '').replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
    const cells = unquoted.includes('|')
      ? unquoted.replace(/^\||\|$/g, '').split('|').map(oracleStripInline).filter(Boolean).join(' ')
      : oracleStripInline(unquoted)
    if (cells) blocks.push({ heading: false, text: cells })
  }
  if (!blocks.length) return { isExcerpt: false, headline: '空白内容', summary: '' }
  const hIdx = blocks.findIndex(b => b.heading)
  const pIdx = hIdx >= 0 ? hIdx : 0
  return {
    isExcerpt: false,
    headline: blocks[pIdx].text,
    summary: blocks.filter((_, i) => i !== pIdx).map(b => b.text).join(' · '),
  }
}

function oracleHeadings(text, maxItems) {
  if (!text) return []
  const headings = []
  let fence = ''
  let index = 0
  for (const line of String(text).split(/\r?\n/)) {
    const tick = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (tick) {
      const m = tick[1][0]
      fence = !fence ? m : fence === m ? '' : fence
      continue
    }
    if (fence) continue
    const match = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!match) continue
    const title = oracleStripInline(match[2])
    if (!title) continue
    headings.push({ index, level: match[1].length, title })
    index++
    if (headings.length >= maxItems) break
  }
  return headings
}

const FRAGMENTS = [
  '普通中文说明',
  'English plain words',
  '  leading  and   multiple\tspaces  ',
  '\u00a0nb\u3000ideograph\u2003em\ufeffbom',
  '### 标题 **加粗** `code` #',
  '##### 五级标题',
  '# 一级 [链接](https://example.org/a) ![图](x.png)',
  '## 二级 ~~删除~~ *斜体* _下划线_ __双下__',
  '```js',
  '~~~~py',
  '```',
  '~~~',
  '# 代码块内伪标题',
  '---',
  '***',
  '- - -',
  '| 指标 | `gpt-6`<br/>对照 → 实验 |',
  '| --- | ---: |',
  '| **正确率** | 90.9% → 97.5% |',
  '> > - [x] 嵌套任务条目',
  '12. 编号条目 *星号*',
  '   ## 缩进二级 #',
  '    #### 四个空格缩进不算标题',
  '孤立标记 * _ ` ~ <br>',
  'line\rwith\rcr',
  '',
  '   \t  ',
]

test('b5-spells-prop: issue-digest matches independent oracle across 1000 seeded documents', () => {
  const rng = makeRng(SEED)
  for (let i = 0; i < 1000; i++) {
    const lineCount = rng.int(16)
    const lines = []
    for (let j = 0; j < lineCount; j++) lines.push(rng.pick(FRAGMENTS))
    const sep = rng.pick(['\n', '\r\n', '\n'])
    const text = lines.join(sep)
    const maxChars = rng.pick([0, 1, 15, 64, 180, 300, 10000])
    const kind = rng.pick(['answer', 'selection', undefined])
    const note = { kind, text }
    assert.deepEqual(
      summarizeIssueNote(note, maxChars),
      oracleSummarize(note, maxChars),
      `summarize mismatch at iter=${i} kind=${kind} maxChars=${maxChars}`,
    )
    const maxHeadings = rng.pick([0, 1, 2, 8, 20, Infinity])
    assert.deepEqual(
      extractIssueHeadings(text, maxHeadings),
      oracleHeadings(text, maxHeadings),
      `headings mismatch at iter=${i} maxHeadings=${maxHeadings}`,
    )
    assert.equal(stripInlineMarkdown(text), oracleStripInline(text), `strip mismatch at iter=${i}`)
  }

  // Null/empty/boundary cases
  assert.deepEqual(summarizeIssueNote(null, 300), { isExcerpt: false, headline: '空白内容', summary: '' })
  assert.deepEqual(summarizeIssueNote(undefined, 300), { isExcerpt: false, headline: '空白内容', summary: '' })
  assert.deepEqual(summarizeIssueNote({ kind: 'answer', text: '   \n\t\n  ' }, 300), { isExcerpt: false, headline: '空白内容', summary: '' })
  assert.deepEqual(summarizeIssueNote({ kind: 'selection', text: '  keep\nme  ' }, 300), { isExcerpt: true, headline: '', summary: 'keep\nme' })
  assert.deepEqual(extractIssueHeadings('', 8), [])
  assert.deepEqual(extractIssueHeadings(null, 8), [])
  // Note: preserves historical fence-closing semantics for mismatched marker
  const fenced = '```\n# inside\n~~~\n# still inside\n```\n## outside'
  assert.deepEqual(extractIssueHeadings(fenced, 8), [{ index: 0, level: 2, title: 'outside' }])
  assert.deepEqual(extractIssueHeadings('## first\n## second', 0), [{ index: 0, level: 2, title: 'first' }])
})

// Independent spec oracle for spellbook-rules validation.
const RESERVED = new Set(['spell', 'compact', 'new', 'model', 'attach', 'voice', 'help', 'review', 'poteto', 'bloodlust'])
const CATS = new Set(['debug', 'refactor', 'guard', 'ship', 'spark'])
const CTRL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const BODY_CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uFFFC]/

function cpLen(s) {
  return Array.from(s).length
}

function oracleValidateField(spell, limits, existing, ignoreId) {
  const cmd = String(spell?.cmd ?? '').trim().replace(/^\/+/, '')
  const hint = String(spell?.hint ?? '').trim()
  const body = String(spell?.body ?? '').trim()
  const category = spell?.category
  const slugRe = new RegExp(`^[a-z][a-z0-9-]{1,${Math.max(1, limits.maxNameChars - 1)}}$`)
  if (!cmd) return 'cmd'
  if (!cmd.isWellFormed()) return 'cmd'
  if (cmd.includes('/') || !slugRe.test(cmd)) return 'cmd'
  if (RESERVED.has(cmd)) return 'cmd'
  if (!hint.isWellFormed() || CTRL.test(hint) || !hint) return 'hint'
  if (cpLen(hint) > limits.maxHintChars) return 'hint'
  if (!body.isWellFormed() || BODY_CTRL.test(body) || !body) return 'body'
  if (cpLen(body) > limits.maxChars) return 'body'
  if (!CATS.has(category)) return 'category'
  if (existing.some(item => item.cmd === cmd && item.id !== ignoreId)) return 'cmd'
  return null
}

test('b5-spells-prop: spellbook-rules validation, locale, limits, and guard invariants', () => {
  const limits = DESKTOP.work.composer.spells
  const rng = makeRng(SEED + 1)
  const cmds = ['', '/', '///alpha', 'a', 'ab', 'Abc', 'a/b', 'spell', 'review', 'poteto', 'bloodlust', 'existing', 'x'.repeat(limits.maxNameChars), 'x'.repeat(limits.maxNameChars + 1), 'bad\ud800', 'ok-1', '9bad', 'good-cmd']
  const hints = ['', '   ', '菜单文案', 'a'.repeat(limits.maxHintChars), '😀'.repeat(limits.maxHintChars), '😀'.repeat(limits.maxHintChars + 1), 'line\nbreak', 'bad\u2028sep', 'lone\udc00', 'ok\t?no'.replace('?no', '')]
  const bodies = ['', '  ', '先查序号', '😀'.repeat(limits.maxChars), '😀'.repeat(limits.maxChars + 1), '/poteto 仅查一处', 'has\0nul', 'has\ufffcobj', 'lone\ud800pair', 'swapped\udc00\ud800', 'multi\nline\tbody']
  const cats = [...SPELL_CATEGORIES, 'builtin', 'unknown', null, undefined]
  const existing = [{ id: 'e1', cmd: 'existing' }, { id: 'e2', cmd: 'ok-1' }]

  for (const locale of ['zh-CN', 'en']) {
    syncLocale({ resolvedLocale: locale })
    for (let i = 0; i < 1200; i++) {
      const draft = {
        cmd: rng.pick(cmds),
        hint: rng.pick(hints),
        body: rng.pick(bodies),
        category: rng.pick(cats),
      }
      const ignoreId = rng.pick([null, 'e1', 'e2', 'other'])
      const actual = validateSpellDraft(draft, limits, existing, ignoreId)
      const expectedField = oracleValidateField(draft, limits, existing, ignoreId)
      if (expectedField === null) {
        assert.equal(actual.ok, true, `expected ok at locale=${locale} i=${i}: ${JSON.stringify(draft)}`)
        assert.equal(actual.bodyLen, cpLen(draft.body.trim()))
        assert.equal(actual.spell.cmd, normalizeCmdInput(draft.cmd))
      } else {
        assert.equal(actual.ok, false, `expected fail at locale=${locale} i=${i}: ${JSON.stringify(draft)}`)
        assert.equal(actual.field, expectedField, `field mismatch at locale=${locale} i=${i}: ${JSON.stringify(draft)} -> ${JSON.stringify(actual)}`)
        assert.ok(actual.message.length > 0)
        if (locale === 'en') {
          assert.ok(!/[\u4e00-\u9fff]/.test(actual.message), `Chinese leaked into EN error: ${actual.message}`)
        }
      }
    }
  }
  syncLocale({ resolvedLocale: 'zh-CN' })

  // Category totality & idempotence
  for (const val of cats) {
    const first = normalizeCategory(val)
    assert.ok(SPELL_CATEGORIES.includes(first))
    assert.equal(normalizeCategory(first), first)
  }

  // Failure cases: invalid limits must throw TypeError
  for (const badLimits of [null, {}, { maxChars: 0, maxHintChars: 10, maxNameChars: 10 }, { maxChars: 10, maxHintChars: 10, maxNameChars: 1 }]) {
    assert.throws(() => validateSpellDraft({ cmd: 'valid', hint: 'h', body: 'b', category: 'debug' }, badLimits), TypeError)
  }

  // Built-ins stay read-only and never carry fabricated uses; guardSpellBody prevents leading-slash execution
  const builtins = getBuiltinSpells()
  assert.deepEqual(builtins.map(b => b.id), ['poteto', 'bloodlust'])
  for (const b of builtins) {
    assert.equal(b.builtin, true)
    assert.equal('uses' in b, false)
    assert.equal(isReservedSpellCommand(b.cmd), true)
  }

  // Leading-slash guard & no double expansion in appendix
  const customSlash = { builtin: false, body: '  /poteto 只查这一处' }
  const expanded = expandSpellForPreview(customSlash, '  保留缩进 /bloodlust   \n')
  assert.equal(expanded, guardSpellBody('/poteto 只查这一处') + '\n\n附文：  保留缩进 /bloodlust')
  assert.ok(!expanded.includes('爆发全交'))
  assert.equal(expandSpellForPreview(builtins[0], '只改这里').includes('只改这里'), true)
  assert.equal(parseSpellCommand('  /MyCmd test'), null)
  assert.equal(countSpellChars('😀a中'), 3)
  assert.equal(countSpellChars(null), 0)
})

test('b5-spells-prop: issueSources never leaks unrelated cwd and respects locale fallback', async () => {
  const bundle = (await build({
    stdin: {
      contents: "export { issueSources } from './issue-content.tsx'\n",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'issue-sources-prop.ts',
    },
    platform: 'node',
    format: 'esm',
    bundle: true,
    write: false,
    plugins: [{
      name: 'stub-markdown',
      setup(b) {
        b.onResolve({ filter: /markdown\/message\.tsx$/ }, () => ({ path: 'msg', namespace: 'stub-msg' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-msg' }, () => ({ contents: 'export const MessageBody = () => null;', loader: 'js' }))
        b.onResolve({ filter: /^\.\.\/i18n\.ts$/ }, () => ({ path: 'i18n', namespace: 'stub-i18n' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({
          contents: "let loc = 'zh-CN'; export const __setLoc = v => { loc = v }; export const t = k => k === 'header.newSession' ? (loc === 'en' ? 'New conversation' : '新会话') : k; export const useLocale = () => loc;",
          loader: 'js',
        }))
        b.onResolve({ filter: /algorithms\/response\.ts$/ }, () => ({ path: 'resp', namespace: 'stub-resp' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-resp' }, () => ({ contents: 'export const responseTime = () => undefined;', loader: 'js' }))
      },
    }],
  })).outputFiles[0].text
  const url = 'data:text/javascript;base64,' + Buffer.from(bundle).toString('base64')
  const { issueSources } = await import(url)

  const state = {
    projects: [
      { id: 'ok', name: 'Normal', path: '/proj/ok' },
      { id: 'gone', name: 'Gone', path: '/proj/gone', unavailable: true },
      { id: 'scratch', name: 'Scratch', path: '/proj/scratch-shared', scratch: true },
    ],
    threads: [
      { id: 't-wt', projectId: 'ok', title: 'WT', status: 'idle', worktreePath: '/wt/a' },
      { id: 't-wt-clean', projectId: 'ok', title: 'Clean', status: 'idle', worktreePath: '/wt/b', worktreeCleaned: true },
      { id: 't-wt-down', projectId: 'ok', title: 'Down', status: 'idle', worktreePath: '/wt/c', worktreeUnavailable: true },
      { id: 't-gone', projectId: 'gone', title: 'GoneT', status: 'idle', worktreePath: '/wt/d' },
      { id: 't-scratch-bare', projectId: 'scratch', title: 'Bare', status: 'idle' },
      { id: 't-scratch-wt', projectId: 'scratch', title: 'SWt', status: 'idle', worktreePath: '/wt/s' },
      { id: 't-draft-named', projectId: 'ok', isDraft: true, status: 'idle' },
      { id: 't-draft-empty', projectId: 'ok', isDraft: true, status: 'idle' },
      { id: 't-orphan', projectId: 'missing', title: 'Orphan', status: 'idle' },
    ],
  }
  const drafts = [{ id: 't-draft-named', title: '草稿标题' }]
  const map = issueSources({ state, drafts })
  assert.equal(map.get('t-wt').cwd, '/wt/a')
  assert.equal(map.get('t-wt-clean').cwd, undefined)
  assert.equal(map.get('t-wt-down').cwd, undefined)
  assert.equal(map.get('t-gone').cwd, undefined)
  assert.equal(map.get('t-scratch-bare').cwd, undefined)
  assert.equal(map.get('t-scratch-wt').cwd, '/wt/s')
  assert.equal(map.get('t-draft-named').title, '草稿标题')
  assert.equal(map.get('t-draft-empty').title, '新会话')
  assert.equal(map.get('t-orphan').cwd, undefined)
  assert.equal(map.get('t-orphan').project, undefined)
  assert.equal(map.size, state.threads.length)
})

test('b5-spells-prop: issues.* i18n keys aligned across en and zh-CN with no CJK leak in en', () => {
  const enKeys = Object.keys(dictionaries.en).filter(k => k.startsWith('issues.')).sort()
  const zhKeys = Object.keys(dictionaries['zh-CN']).filter(k => k.startsWith('issues.')).sort()
  assert.ok(enKeys.length >= 40)
  assert.deepEqual(enKeys, zhKeys)
  for (const key of enKeys) {
    assert.ok(dictionaries.en[key].length > 0, `empty en key ${key}`)
    assert.ok(dictionaries['zh-CN'][key].length > 0, `empty zh-CN key ${key}`)
    assert.ok(!/[\u4e00-\u9fff]/.test(dictionaries.en[key]), `CJK leaked in en.${key}: ${dictionaries.en[key]}`)
    assert.deepEqual(extractPlaceholders(dictionaries.en[key]), extractPlaceholders(dictionaries['zh-CN'][key]), key)
  }
})
