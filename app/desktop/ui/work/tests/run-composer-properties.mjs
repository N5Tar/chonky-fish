import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import {
  citationMark,
  citationParts,
  expandCitations,
  plainDraftText,
  validCitations,
} from '../../../work/algorithms/citations.ts'
import {
  copyableDraftText,
  decodeDraft,
  draftSummary,
  drivePath,
  encodeDraft,
  encodeExpandedSpell,
  fileName,
  guardSpellBody,
  isBloodlustCommand,
  isCompactCommand,
  isNativeCommand,
  issuePrompt,
  promptText,
  rebindDraft,
} from '../../../work/algorithms/composer.ts'
import { requiresNewTurn, supportsTextOnly } from '../../../work/algorithms/follow-up.ts'
import { pastedTextFile } from '../algorithms/composer-paste.ts'
import {
  isPendingFollowUpVisible,
  isPendingStartCommitted,
  isSendStartLayoutOnly,
  pendingUserBubble,
} from '../algorithms/send-start-render.ts'
import { voiceBars } from '../algorithms/voice-level.ts'
import {
  THREAD_MENU_ITEMS,
  cachedWorktreeMatches,
  isReusableWorktreeThread,
  normalizeThreadMenuRequest,
  resolveThreadWorktreeTarget,
  threadContextMenuSpec,
} from '../algorithms/worktree-session.ts'
import { createWorkspace } from '../workspace.ts'

const SEP = '\x1efish-files:'
const encoder = new TextEncoder()

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

function randString(rng, tokens, maxLen) {
  const len = randInt(rng, 0, maxLen)
  let out = ''
  for (let i = 0; i < len; i++) out += pick(rng, tokens)
  return out
}

function makeUuidPool(seed, count) {
  const rng = mulberry32(seed)
  const hex = '0123456789abcdef'
  return Array.from({ length: count }, () => {
    const seg = n => Array.from({ length: n }, () => hex[Math.floor(rng() * 16)]).join('')
    return `${seg(8)}-${seg(4)}-4${seg(3)}-8${seg(3)}-${seg(12)}`
  })
}

function makeWorkspace(overrides = {}) {
  const sent = []
  const changes = []
  const bloodlusts = []
  const ws = createWorkspace({
    post: msg => sent.push(structuredClone(msg)),
    changed: reason => changes.push(reason ?? null),
    prefix: 'ui',
    maxDraftChars: DESKTOP.work.maxDraftChars,
    maxTitleChars: DESKTOP.work.maxTitleChars,
    maxRequestBytes: DESKTOP.work.maxRequestBytes,
    maxRequestIdChars: DESKTOP.work.maxRequestIdChars,
    settledRetention: DESKTOP.work.settledRetention,
    onBloodlust: ev => bloodlusts.push(structuredClone(ev)),
    ...overrides,
  })
  return { ws, sent, changes, bloodlusts }
}

function makeState(revision = 1) {
  return {
    revision,
    followUpMode: 'steer',
    supportsSettlement: true,
    supportsWorktrees: true,
    noticeEnabled: true,
    issues: [{ id: 1, title: 'Issue 1', threadIds: ['t1'] }],
    projects: [
      { id: 'p1', name: 'P1', path: '/p1' },
      { id: 'p2', name: 'P2', path: '/p2' },
    ],
    providers: {
      codex: { available: true, generation: 'g1' },
      agy: { available: true, generation: 'g1' },
    },
    threads: [
      {
        id: 't1',
        projectId: 'p1',
        provider: 'codex',
        model: '',
        effort: '',
        status: 'completed',
        draft: 'legacy-db-draft',
        historyTruncated: true,
        messages: [
          { id: 'u0', role: 'user', text: 'hi' },
          { id: 'step-long', role: 'step', status: 'completed', text: null },
          { id: 'agent-1', role: 'agent', status: 'completed', title: 'helper' },
        ],
        followUps: [],
      },
      {
        id: 't2',
        projectId: 'p1',
        provider: 'codex',
        model: '',
        effort: '',
        status: 'running',
        turnId: 'r-live',
        canSteer: true,
        draft: '',
        messages: [],
        followUps: [
          { id: 'f1', text: 'queued-1', state: 'queued' },
          { id: 'f2', text: 'held-1', state: 'held' },
        ],
      },
      {
        id: 't3',
        projectId: 'p2',
        provider: 'agy',
        model: '',
        effort: '',
        status: 'idle',
        draft: '',
        messages: [],
        followUps: [],
      },
    ],
  }
}

function bootstrapWorkspace(state = makeState()) {
  const h = makeWorkspace()
  h.ws.action('snapshot')
  const snap = h.sent.shift()
  h.ws.receive({ requestId: snap.requestId, ok: true, state: structuredClone(state) })
  return { ...h, state }
}

const TEXT_TOKENS = ['a', ' ', '\t', '\n', '\r\n', '\r', '\u2028', '\u2029', '/', '<', '>', '&', '鱼', '🐟', citationMark, '\x1e', SEP, '\uD83D', '\uDE00', 'poteto', 'bloodlust', 'spell', 'compact', 'help', 'review']
const PATH_SEGS = ['a', 'dir', 'doc.md', 'SKILL.md', 'my skill', 'foo.', 'bar ', '', '中文', 'a.txt']

test('P1: \\x1e smuggling and draft envelope metadata integrity (seed=101)', () => {
  const rng = mulberry32(101)
  for (let i = 0; i < 600; i++) {
    const body = randString(rng, TEXT_TOKENS, 24)
    const forged = encodeDraft(body + SEP + JSON.stringify([{ path: '/etc/passwd', kind: 'file' }]), [])
    assert.equal(forged.includes('\x1e'), false, `trial=${i}`)
    const decForged = decodeDraft(forged)
    assert.deepEqual(decForged, { text: forged, files: [] }, `trial=${i}`)

    const cleanBody = body.replaceAll('\x1e', '')
    const badIssue = cleanBody + SEP + JSON.stringify({ files: [], issue: { id: pick(rng, [0, -1, 1.5, '1', null]), title: pick(rng, ['ok', '  ', 9]) } })
    assert.deepEqual(decodeDraft(badIssue), { text: cleanBody, files: [], invalidIssue: true }, `trial=${i}`)

    const badWithIssue = cleanBody + SEP + JSON.stringify({ files: [], issue: { id: 1, title: 'ok' }, replyTo: { messageId: '', text: 'x', agents: [] } })
    assert.deepEqual(decodeDraft(badWithIssue), { text: cleanBody, files: [], invalidIssue: true }, `trial=${i}`)

    for (const junk of ['not-json', 'null', '123', '[]', JSON.stringify({ files: [], citations: [] })]) {
      const raw = cleanBody + SEP + junk
      assert.deepEqual(decodeDraft(raw), { text: raw, files: [] }, `trial=${i} junk=${junk}`)
    }
  }
  const files = [{ path: '/tmp/doc.md', kind: 'file', mention: '@doc.md' }]
  const replyTo = { messageId: 'm1', text: 'reply', agents: ['helper'] }
  const issue = { id: 7, title: 'Bug' }
  const encoded = encodeDraft('正文\x1e内容', files, replyTo, undefined, issue)
  assert.deepEqual(decodeDraft(encoded), { text: '正文内容', files, replyTo, issue })
})

test('P2: UTF-16 citations, rebindDraft, expandCitations and spell expansion (seed=202)', () => {
  const rng = mulberry32(202)
  assert.equal(validCitations(citationMark, [null]), false)
  assert.equal(validCitations(citationMark, []), false)
  assert.equal(validCitations('x', [{ offset: 0, citation: { version: 1, messageId: 'm', threadId: 't', text: 'q', prefix: '', suffix: '', start: 0, end: 1 } }]), false)

  for (let i = 0; i < 600; i++) {
    const nCites = randInt(rng, 1, 5)
    let text = randString(rng, TEXT_TOKENS.filter(t => t !== citationMark && !t.includes('\x1e')), 16)
    const citations = []
    for (let j = 0; j < nCites; j++) {
      const at = randInt(rng, 0, text.length)
      text = text.slice(0, at) + citationMark + text.slice(at)
      for (const prev of citations) if (prev.offset >= at) prev.offset++
      const comment = rng() < 0.5 ? randString(rng, ['注', '🐟', '<', '>', '&', citationMark, '\x1e', ' '], 6) : undefined
      citations.push({
        offset: at,
        citation: {
          version: 1,
          messageId: 'msg-' + randInt(rng, 0, 2),
          threadId: 'thr-1',
          text: pick(rng, ['quote', '引用🐟', '<b>&</b>', 'multi\nline']),
          start: randInt(rng, 0, 5),
          end: 6 + randInt(rng, 0, 8),
          prefix: 'pre<>&',
          suffix: 'suf',
          ...(comment !== undefined && { comment }),
        },
      })
    }
    citations.sort((a, b) => a.offset - b.offset)
    assert.equal(validCitations(text, citations), true, `trial=${i}`)
    assert.equal(validCitations(text, [...citations].reverse()), citations.length === 1, `unsorted trial=${i}`)
    const draft = encodeDraft(text, [], undefined, citations)
    const dec = decodeDraft(draft)
    assert.equal(dec.text, text)
    assert.deepEqual(dec.citations, citations)
    assert.equal(citationParts(dec).filter(p => typeof p !== 'string').length, citations.length)
    assert.equal(plainDraftText(dec), citationParts(dec).map(p => typeof p === 'string' ? p : (p.comment ? p.text + '\n批注：' + p.comment : p.text)).join(''))

    const expanded = expandCitations(dec)
    const block = expanded.split('<assistant_citations>\n')[1].split('\n</assistant_citations>')[0]
    const jsonText = block.slice(block.indexOf('['))
    assert.equal(jsonText.includes('<') || jsonText.includes('>') || jsonText.includes('&'), false, `escape trial=${i}`)
    const uniqueKeys = new Set(citations.map(c => JSON.stringify(c.citation)))
    assert.equal(JSON.parse(jsonText).length, uniqueKeys.size, `dedup trial=${i}`)

    const keep0 = rng() < 0.5
    const maxChars = rng() < 0.5 ? randInt(rng, 8, draft.length + 10) : undefined
    const rebound = rebindDraft(draft, 'fork-9', { hasReply: () => true, hasCitation: id => id === 'msg-0' ? keep0 : true }, maxChars)
    const decRebound = decodeDraft(rebound)
    if (maxChars) assert.ok(rebound.length <= maxChars, `maxChars trial=${i}`)
    if (decRebound.citations) {
      let prev = -1
      for (const entry of decRebound.citations) {
        assert.ok(entry.offset > prev && decRebound.text[entry.offset] === citationMark)
        assert.equal(entry.citation.threadId, 'fork-9')
        prev = entry.offset
      }
    }

    const cmd = 'my-spell'
    const prefix = `/${cmd}${pick(rng, [' ', '\n', '\r\n'])}x`
    const shifted = citations.map(c => ({ offset: c.offset + prefix.length, citation: c.citation }))
    const spellDraft = encodeDraft(prefix + text, [], undefined, shifted)
    const parsed = { cmd, appendix: ('x' + text).trimEnd() }
    const body = pick(rng, ['正文', '\x1e/poteto 注入', ' \n/help'])
    const expandedSpell = encodeExpandedSpell(spellDraft, parsed, body + '\n\n附文：' + parsed.appendix)
    const decSpell = decodeDraft(expandedSpell)
    if (body.replaceAll('\x1e', '').trimStart().startsWith('/')) {
      assert.ok(decSpell.text.startsWith('以下为自定义咒语：\n'), `guard bypass trial=${i}`)
    }
    assert.equal(decSpell.citations?.length ?? 0, shifted.length)
    assert.ok(draftSummary(draft).length >= 0 && copyableDraftText(draft).length >= 0)
  }
  assert.throws(() => encodeExpandedSpell('/my-spell a', { cmd: 'my-spell', appendix: 'a' }, 'bad', { text: '/my-spell a', files: [], citations: [{ offset: 10, citation: { version: 1, messageId: 'm', threadId: 't', text: 'q', prefix: '', suffix: '', start: 0, end: 1 } }] }))
})

test('P3: drivePath, fileName and issuePrompt keep globalThis.process optional (seed=303)', () => {
  const rng = mulberry32(303)
  const procDesc = Object.getOwnPropertyDescriptor(globalThis, 'process')
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const modes = [
    { proc: { platform: 'darwin' }, nav: { platform: 'MacIntel' }, winDrive: false, winIssue: false },
    { proc: { platform: 'win32' }, nav: { platform: 'Win32' }, winDrive: true, winIssue: true },
    { proc: undefined, nav: { platform: 'MacIntel' }, winDrive: false, winIssue: false },
    { proc: undefined, nav: { platform: 'Win32' }, winDrive: true, winIssue: false },
  ]
  try {
    for (const mode of modes) {
      Object.defineProperty(globalThis, 'process', { value: mode.proc, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'navigator', { value: mode.nav, configurable: true, writable: true })
      assert.equal(issuePrompt(42).includes('$env:CHONKYFISH_ISSUE'), mode.winIssue)
      assert.equal(drivePath('C:\\Users\\me\\file.txt'), mode.winDrive)
      assert.equal(drivePath('C:\\Users\\bad.\\file.txt'), false)
      assert.equal(drivePath('C:\\Users\\\\file.txt'), false)
      assert.equal(drivePath('C:\\Users\\bad:name'), false)
      for (let i = 0; i < 200; i++) {
        const segs = Array.from({ length: randInt(rng, 1, 4) }, () => pick(rng, PATH_SEGS))
        const sep = mode.winDrive && rng() < 0.5 ? '\\' : '/'
        const path = (mode.winDrive && rng() < 0.5 ? 'C:' + sep : '/') + segs.join(sep)
        for (const kind of ['file', 'skill', 'folder', 'image']) {
          const expected = path.split(drivePath(path) ? /[\\/]/ : '/').at(kind === 'skill' ? -2 : -1)
          assert.equal(fileName({ path, kind }), expected)
        }
      }
    }
  } finally {
    if (procDesc) Object.defineProperty(globalThis, 'process', procDesc)
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
  }
})

test('P4: slash commands, follow-up gating and promptText', () => {
  assert.equal(isCompactCommand(' /compact\n'), true)
  assert.equal(isNativeCommand('/help'), true)
  assert.equal(isNativeCommand('/compact now'), false)
  assert.equal(requiresNewTurn('/review'), true)
  assert.equal(requiresNewTurn('/review src/a.ts'), true)
  assert.equal(requiresNewTurn('/Users/me/file'), false)
  assert.equal(isBloodlustCommand('  /bloodlust\r\nkeep'), true)
  assert.equal(isBloodlustCommand('/bloodlustful'), false)
  assert.ok(guardSpellBody('  /compact').startsWith('以下为自定义咒语：\n'))
  assert.equal(guardSpellBody('normal text'), 'normal text')
  assert.equal(supportsTextOnly(decodeDraft('/Users/me/file')), true)
  assert.equal(supportsTextOnly(decodeDraft('/review')), false)
  assert.equal(supportsTextOnly(decodeDraft(encodeDraft('hi', [{ path: '/a', kind: 'file' }]))), false)
  assert.equal(supportsTextOnly({ text: 'hi', files: [], invalidIssue: true }), false)

  const replyDraft = encodeDraft('/poteto\r\n  indented', [], { messageId: 'm1', text: 'old', agents: ['A'] })
  const expanded = promptText(replyDraft, () => ({ text: 'live', agents: ['B'] }))
  assert.ok(expanded.includes('  indented') && expanded.includes('"text":"live"') && expanded.includes('"subagents":["B"]'))
  assert.ok(promptText('/poteto\n  raw', undefined, { expandCommands: false }).startsWith('/poteto\n  raw'))
})

test('P5: pastedTextFile matches TextEncoder byte-length oracle (exhaustive 65536 units + seed=505)', () => {
  const oracle = (text, names, remaining, limits) => {
    if (!text || (text.length <= remaining && encoder.encode(text).length < limits.pasteThresholdBytes)) return undefined
    const existing = new Set(names.map(n => n.toLowerCase()))
    let name = limits.pastedTextFile
    for (let i = 2; existing.has(name); i++) name = limits.pastedTextFile.replace(/\.txt$/, '-' + i + '.txt')
    return name
  }
  for (let code = 0; code <= 0xffff; code++) {
    const ch = String.fromCharCode(code)
    for (const cap of [2, 3, 4]) {
      const limits = { pasteThresholdBytes: cap, pastedTextFile: 'p.txt' }
      assert.equal(pastedTextFile(ch, [], 10, limits), oracle(ch, [], 10, limits), `code=0x${code.toString(16)} cap=${cap}`)
    }
  }
  const rng = mulberry32(505)
  const chars = ['a', 'é', '中', '🐟', '\uD83D', '\uDE00', '\u07ff', '\u0800', '\uffff']
  for (let i = 0; i < 600; i++) {
    const text = randString(rng, chars, 25)
    const remaining = randInt(rng, -1, 30)
    const limits = { pasteThresholdBytes: randInt(rng, 0, 50), pastedTextFile: pick(rng, ['paste.txt', 'Paste.txt']) }
    const names = Array.from({ length: randInt(rng, 0, 4) }, () => pick(rng, ['paste.txt', 'PASTE.TXT', 'paste-2.txt', 'paste-3.txt', 'other.md']))
    assert.equal(pastedTextFile(text, names, remaining, limits), oracle(text, names, remaining, limits), `trial=${i}`)
  }
})

test('P6: voiceBars, worktree-session and send-start-render invariants (seed=606)', () => {
  const rng = mulberry32(606)
  for (let i = 0; i < 200; i++) {
    const history = Array.from({ length: randInt(rng, 0, 30) }, () => rng() * 2 - 0.5)
    const height = randInt(rng, 4, 60)
    const bars = voiceBars(history, randInt(rng, 0, 200), height, rng() < 0.5)
    assert.ok(bars.length >= 1)
    for (const bar of bars) {
      assert.ok(Number.isFinite(bar.size) && bar.size >= 2)
      assert.ok(Number.isFinite(bar.opacity) && bar.opacity >= 0 && bar.opacity <= 1)
      assert.equal(bar.y, (height - bar.size) / 2)
    }
  }
  assert.equal(voiceBars([NaN], 20, 16, false)[0].size, 2)

  assert.equal(isReusableWorktreeThread({ worktreePath: '/wt/1' }), true)
  assert.equal(isReusableWorktreeThread({ worktreePath: '/wt/1', worktreeCleaned: true }), false)
  assert.equal(resolveThreadWorktreeTarget({ supportsWorktrees: false }, { id: 't', projectId: 'p', worktreePath: '/wt' }, { id: 'p' }).ok, false)
  assert.equal(cachedWorktreeMatches({ isRepo: true, worktrees: [{ path: '/wt', branch: 'main' }] }, '/wt', 'main'), true)
  const menu = normalizeThreadMenuRequest({ items: ['evil', 'rename', 'rename'], disabled: ['evil', 'newWorktreeSession'], labels: { rename: '' } }, true)
  assert.deepEqual(menu.items, ['rename'])
  assert.deepEqual(menu.disabled, ['newWorktreeSession'])
  assert.equal(menu.labels.rename, 'Rename')
  assert.ok(THREAD_MENU_ITEMS.includes('rename'))
  assert.equal(threadContextMenuSpec({ ready: false, state: { projects: [{ id: 'p' }], threads: [{ id: 't', projectId: 'p' }] } }, 't').disabled.includes('rename'), true)

  const msgs = [{ id: 'u1', role: 'user', inputId: 'in1', text: 'hi' }]
  const thread = { id: 't1', status: 'completed', turnId: 'r1', forkedFrom: { threadId: 't0', turnId: 'r0' }, messages: msgs }
  const baseSnap = { fromWorkspace: true, reason: undefined, ready: true, disconnected: false, sending: false, thread, threads: [thread], messages: msgs, pendingMessage: null, status: 'completed', turnId: 'r1', issues: [], providers: {}, cwd: '/r', locale: 'zh-CN', forking: undefined, canRetry: false }
  assert.equal(isSendStartLayoutOnly(baseSnap, { ...baseSnap, sending: true }), true)
  assert.equal(isSendStartLayoutOnly(baseSnap, { ...baseSnap, sending: true, providers: {} }), false)
  assert.equal(isSendStartLayoutOnly(baseSnap, { ...baseSnap, sending: true, reason: 'focus' }), false)
  assert.equal(isPendingStartCommitted('in2', [{ id: 'in2', role: 'user', inputId: 'in2', text: 'hi', steeredAt: 'now' }]), false)
  assert.equal(pendingUserBubble({ inputId: 'in1', row: { id: 'p', role: 'user', text: 'hi' } }, thread), null)
  assert.equal(isPendingFollowUpVisible({ type: 'followUp', body: { inputId: 'in2' } }, { followUps: [], messages: [{ id: 'in2', role: 'user', text: 'hi', steeredAt: 'now' }] }), false)
})

test('P7: workspace interleaved sequences preserve isolation, composerVersion and disconnect invariants', () => {
  const seeds = [1, 42, 1337, 20261230]
  for (const seed of seeds) {
    const rng = mulberry32(seed)
    const uuidPool = makeUuidPool(seed ^ 0x9e3779b9, 600)
    let uuidIdx = 0
    const saveUUID = crypto.randomUUID
    crypto.randomUUID = () => uuidPool[uuidIdx++]
    try {
      const h = bootstrapWorkspace()
      const trace = []
      const pendingRequests = []
      const inFlightSends = new Map()
      const trackedDrafts = new Map()
      const seenBloodlust = new Set()
      let editSerial = 0
      const editVersions = new Map()
      const pushOut = () => {
        while (pendingRequests.length < h.sent.length) pendingRequests.push(h.sent[pendingRequests.length])
      }
      pushOut()

      for (let op = 0; op < 120; op++) {
        const currentBefore = h.ws.view().thread?.id
        const r = rng()
        if (r < 0.14) {
          const [p, t] = pick(rng, [['p1', 't1'], ['p1', 't2'], ['p2', 't3'], ['p1', null]])
          trace.push(`select(${p},${t})`)
          h.ws.select(p, t)
          const now = h.ws.view().thread?.id
          if (now && now !== currentBefore) assert.equal(h.ws.view().draft, '', `seed=${seed} cross-session draft leak`)
        } else if (r < 0.34) {
          const d = pick(rng, ['', 'hello', '/bloodlust', '/poteto go', 'same', 'x'.repeat(10) + SEP + '[{"path":"/a","kind":"file"}]'])
          trace.push(`editDraft(${d.slice(0, 8)})`)
          const beforeSaves = h.sent.filter(m => m.type === 'saveDraft' || m.type === 'saveSessionDraft').length
          h.ws.editDraft(d)
          const afterSaves = h.sent.filter(m => m.type === 'saveDraft' || m.type === 'saveSessionDraft').length
          assert.equal(afterSaves, beforeSaves, `seed=${seed} editDraft must not persist`)
          if (currentBefore) {
            trackedDrafts.set(currentBefore, d)
            editVersions.set(currentBefore, ++editSerial)
          }
        } else if (r < 0.44) {
          const mode = pick(rng, ['startTurn', 'steer', 'queue'])
          trace.push(mode)
          const beforeLen = h.sent.length
          if (mode === 'startTurn') h.ws.action('startTurn')
          else h.ws.action('followUp', mode)
          for (let i = beforeLen; i < h.sent.length; i++) {
            const m = h.sent[i]
            if (m.type === 'startTurn' || m.type === 'followUp') {
              inFlightSends.set(m.requestId, {
                threadId: m.threadId,
                version: editVersions.get(m.threadId) ?? 0,
                draft: m.draft,
                inputId: m.inputId,
              })
            }
          }
        } else if (r < 0.54) {
          const sub = pick(rng, ['edit', 'update', 'discard', 'remove', 'promote'])
          const fid = pick(rng, ['f1', 'f2'])
          trace.push(`manageFollowUp(${fid},${sub})`)
          // Must never throw even on an unpersisted local blank draft.
          assert.doesNotThrow(() => h.ws.action('manageFollowUp', { id: fid, action: sub }))
        } else if (r < 0.60) {
          const prov = pick(rng, ['codex', 'agy'])
          trace.push(`setModel(${prov})`)
          h.ws.action('setModel', { provider: prov, model: '', effort: '' })
        } else if (r < 0.80 && pendingRequests.length) {
          const idx = randInt(rng, 0, pendingRequests.length - 1)
          const [req] = pendingRequests.splice(idx, 1)
          const outcome = pick(rng, ['ok', 'fail', 'cancel'])
          trace.push(`reply(${req.requestId},${req.type},${outcome})`)
          if (outcome === 'ok') {
            h.state.revision++
            if (req.type === 'saveDraft') {
              const tr = h.state.threads.find(x => x.id === req.threadId)
              if (tr) tr.draft = req.draft
            }
            const beforeDraft = h.ws.view().draft
            const beforeThread = h.ws.view().thread?.id
            const beforeBloodlust = h.bloodlusts.length
            h.ws.receive({ requestId: req.requestId, ok: true, state: structuredClone(h.state) })
            const meta = inFlightSends.get(req.requestId)
            if (meta && beforeThread === meta.threadId) {
              const curVer = editVersions.get(meta.threadId) ?? 0
              if (curVer > meta.version) {
                assert.equal(h.ws.view().draft, beforeDraft, `seed=${seed} stale receipt cleared edited draft trace=${trace.slice(-6).join('->')}`)
              }
            }
            for (let b = beforeBloodlust; b < h.bloodlusts.length; b++) {
              const ev = h.bloodlusts[b]
              assert.equal(ev.threadId, h.ws.view().thread?.id, `seed=${seed} cross-session bloodlust`)
              assert.equal(seenBloodlust.has(ev.inputId), false, `seed=${seed} duplicate bloodlust`)
              seenBloodlust.add(ev.inputId)
            }
          } else if (outcome === 'fail') {
            h.ws.receive({ requestId: req.requestId, ok: false, error: 'boom' })
          } else {
            h.ws.receive({ requestId: req.requestId, ok: false, cancelled: true })
          }
        } else if (r < 0.90) {
          const stale = rng() < 0.4
          const pushed = structuredClone(h.state)
          const appliedRev = h.ws.view().state.revision
          pushed.revision = stale ? Math.max(0, appliedRev - 2) : (h.state.revision = Math.max(h.state.revision, appliedRev) + 1)
          trace.push(`push(${pushed.revision})`)
          h.ws.receive({ type: 'update', state: pushed })
          if (stale) assert.equal(h.ws.view().state.revision, appliedRev, `seed=${seed} stale revision applied`)
        } else if (r < 0.94) {
          trace.push('disconnected')
          const beforeSent = h.sent.length
          h.ws.receive({ type: 'disconnected' })
          pendingRequests.length = 0
          inFlightSends.clear()
          assert.equal(h.ws.view().disconnected, true)
          assert.equal(h.ws.view().ready, false)
          assert.equal(h.sent.length, beforeSent, `seed=${seed} disconnect must not replay`)
          h.ws.action('snapshot')
        }
        pushOut()
      }
    } finally {
      crypto.randomUUID = saveUUID
    }
  }

  // Exact regression: manageFollowUp on an unpersisted local blank draft must be a safe no-op.
  const blank = bootstrapWorkspace({ ...makeState(), threads: [] })
  assert.equal(blank.ws.view().persisted, false)
  assert.doesNotThrow(() => blank.ws.action('manageFollowUp', { id: 'f1', action: 'edit' }))

  // Exact regression: re-typing identical text while send is in flight must not be cleared by receipt.
  const same = bootstrapWorkspace()
  same.ws.select('p1', 't1')
  same.ws.editDraft('hello')
  same.ws.action('startTurn')
  const turnReq = same.sent.shift()
  assert.equal(turnReq.type, 'startTurn')
  assert.equal(turnReq.expectedDraft, 'legacy-db-draft')
  same.ws.editDraft('hello')
  same.state.revision++
  same.ws.receive({ requestId: turnReq.requestId, ok: true, state: structuredClone(same.state) })
  assert.equal(same.ws.view().draft, 'hello')
})

test('workspace readStep/readAgent/history/loadRefs/issues runtime validation boundaries', async () => {
  const h = bootstrapWorkspace()
  h.ws.select('p1', 't1')

  // readStep: accepts string, rejects non-string and non-boolean ok, survives thread switch.
  const s1 = h.ws.readStep('step-long')
  const s1Req = h.sent.shift()
  h.ws.select('p2', 't3')
  h.ws.receive({ requestId: s1Req.requestId, ok: true, text: 'full output' })
  assert.equal(await s1, 'full output')

  h.ws.select('p1', 't1')
  const s2 = h.ws.readStep('step-long')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, text: 123 })
  assert.equal(await s2, null)

  const s3 = h.ws.readStep('step-long')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: 'yes', text: 'bad ok' })
  assert.equal(await s3, null)

  // readAgent: accepts valid ResolvedAgent[], rejects null/primitive/invalid messages/non-boolean ok.
  const a1 = h.ws.readAgent('agent-1')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, agents: [{ id: 'sub-1', name: 'helper', messages: [{ id: 'm1', role: 'assistant', text: 'done' }] }] })
  assert.equal((await a1)?.length, 1)

  const a2 = h.ws.readAgent('agent-1')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, agents: [null] })
  assert.equal(await a2, null)

  const a3 = h.ws.readAgent('agent-1')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, agents: [{ messages: [{ id: 'm1', role: 'assistant', text: 42 }] }] })
  assert.equal(await a3, null)

  const a4 = h.ws.readAgent('agent-1')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: 'yes', agents: [] })
  assert.equal(await a4, null)

  // history action receipt: rejects corrupt messages and ignores array completedTurns.
  const origLen = h.ws.view().thread.messages.length
  h.ws.action('history')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, messages: [null], historyTruncated: false })
  assert.equal(h.ws.view().thread.messages.length, origLen)
  assert.ok(h.ws.view().error)

  h.ws.action('history')
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, messages: [{ id: 'old-1', role: 'user', text: 'ok' }], completedTurns: ['bad'], historyTruncated: false })
  assert.equal(h.ws.view().thread.messages[0].id, 'old-1')
  assert.deepEqual(h.ws.view().thread.completedTurns, {})

  // history.loadThrough: rejects malformed messages cleanly without mutating state.
  h.state.threads[0].historyTruncated = true
  h.state.revision++
  h.ws.receive({ type: 'update', state: structuredClone(h.state) })
  const jump = h.ws.history.loadThrough('missing', new AbortController().signal)
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, messages: [{ id: 'bad', role: 'assistant', text: 99 }], historyTruncated: false })
  assert.equal(await jump, false)

  // loadRefs: rejects malformed git payload; accepts detached-HEAD branch: null and preserves extra fields.
  h.ws.loadRefs(true)
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, git: { isRepo: true, refs: [null], worktrees: [] } })
  assert.ok(h.ws.view().git.error)

  h.ws.loadRefs(true)
  h.ws.receive({
    requestId: h.sent.shift().requestId,
    ok: true,
    git: { isRepo: true, defaultBranch: 'main', currentBranch: null, refs: [{ name: 'main', isDefault: true }], worktrees: [{ path: '/wt/detached', branch: null }] },
  })
  assert.equal(h.ws.view().git.isRepo, true)
  assert.equal(h.ws.view().git.defaultBranch, 'main')
  assert.equal(h.ws.view().git.worktrees[0].branch, null)

  // issues pagination: joins split fragment notes and stops cleanly on malformed follow-up notes.
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const issuePromise = h.ws.issues({ action: 'read', issueId: 1 })
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, state: structuredClone(h.state), data: { id: 1, notes: [{ id: 10, text: 'he' }], next: 'c1' } })
  await flush()
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, state: structuredClone(h.state), data: { id: 1, notes: [{ id: 10, text: 'llo' }], next: 'c2' } })
  await flush()
  h.ws.receive({ requestId: h.sent.shift().requestId, ok: true, state: structuredClone(h.state), data: { id: 1, notes: [{ id: 11, text: 999 }], next: 'c3' } })
  const merged = await issuePromise
  assert.deepEqual(merged.notes, [{ id: 10, text: 'hello' }])
  assert.equal(merged.next, 'c2')

  // update push ignores non-plain-object and non-integer revision payloads.
  const revBefore = h.ws.view().state.revision
  h.ws.receive({ type: 'update', state: { ...structuredClone(h.state), revision: 1.5 } })
  h.ws.receive({ type: 'update', state: Object.assign([], { projects: [], threads: [], revision: revBefore + 5 }) })
  assert.equal(h.ws.view().state.revision, revBefore)
})
