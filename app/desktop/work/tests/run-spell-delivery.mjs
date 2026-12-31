import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import {
  copyableDraftText,
  decodeDraft,
  draftSummary,
  encodeDraft,
  encodeExpandedSpell,
  guardSpellBody,
  isBloodlustCommand,
  isCompactCommand,
  isNativeCommand,
  promptText,
} from '../algorithms/composer.ts'
import { expandSpell, isReservedSpellCommand, parseSpellCommand, RESERVED_SPELL_COMMANDS } from '../algorithms/spells.ts'
import { requiresNewTurn } from '../algorithms/follow-up.ts'
import { handoffBudget, handoffText } from '../algorithms/handoff.ts'
import { validCitations } from '../algorithms/citations.ts'
import { openDatabase } from '../database.ts'
import { installHistoryViews } from '../forks.ts'
import { promptBlocks } from '../protocol/attachments.ts'
import { spellDelivery } from '../spell-delivery.ts'
import { timeline, titleOf } from '../timeline.ts'
import { runWorkApi, validateApiDraft } from '../../providers/work-api.ts'

function createHarness(t, { issuesMap = new Map(), apiModels = [{ id: 'm1', contextWindow: 4096 }] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-sp-')))
  const workDir = join(root, 'work')
  const projectDir = join(root, 'proj')
  mkdirSync(workDir)
  mkdirSync(projectDir)
  const opened = openDatabase(workDir)
  const { db, transaction } = opened
  installHistoryViews(db)
  const projectId = 'p1'
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(projectId, 'proj', projectDir, '1', '1')

  const calls = []
  const unavailable = new Set()
  const runner = {
    inspect: id => {
      if (unavailable.has(id)) return { available: false, reason: '执行器不可用。' }
      if (id === 'api') return { available: true, generation: '1', models: apiModels, contextWindow: 4096 }
      return { available: ['codex', 'agy'].includes(id), generation: 1, reason: '' }
    },
    run(options) {
      const deferred = Promise.withResolvers()
      const call = {
        ...options,
        steers: [],
        steerReady(fn) {
          options.onSteerReady?.((id, text) => {
            call.steers.push({ id, text })
            if (fn) fn(id, text)
          })
        },
        acceptSteer(id) { options.onEvent({ type: 'steerAccepted', id }) },
        steered(id) { options.onEvent({ type: 'steered', id }) },
        steerFailed(id) { options.onEvent({ type: 'steerFailed', id }) },
        finish(status = 'completed', error = '') { deferred.resolve({ status, error }) },
      }
      calls.push(call)
      options.signal.addEventListener('abort', () => call.finish('cancelled'))
      options.onEvent({ type: 'session', sessionId: 'cli-' + options.threadId, model: options.model || 'default' })
      return deferred.promise
    },
  }

  const issues = {
    checkReference(id) { if (!issuesMap.has(id)) throw new Error('议题不存在') },
    readIssue(id) { return issuesMap.get(id) },
  }
  const workspaces = {
    plan: () => ({ row: null, base: { scratch: false }, target: { id: projectId, path: projectDir } }),
  }
  const tl = timeline({
    db, transaction, available: () => true, runner,
    resolveApi: () => ({ id: 'api', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm1', contextWindow: 4096 }),
    translate: key => key,
    inspect: runner.inspect,
    push() {}, notice() {}, workspaces, issues,
  })
  const spells = spellDelivery(db)

  t.after(async () => {
    await tl.shutdown()
    opened.close()
    rmSync(root, { recursive: true, force: true })
  })

  function addSpell({ id = randomUUID(), cmd, hint = '口令', body, category = 'debug', revision = 1, uses = 0, deleted = 0 }) {
    db.prepare('INSERT INTO spell(id,cmd,hint,body,category,revision,uses,deleted) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, cmd, hint, body, category, revision, uses, deleted)
    return id
  }
  function updateSpell(id, body) {
    db.prepare('UPDATE spell SET body=?, revision=revision+1 WHERE id=?').run(body, id)
  }
  function deleteSpell(id) {
    db.prepare('UPDATE spell SET deleted=1, revision=revision+1 WHERE id=?').run(id)
  }
  function getSpell(id) {
    return db.prepare('SELECT * FROM spell WHERE id=?').get(id)
  }
  function addThread({ id = randomUUID(), provider = 'codex', model = '', draft = '' } = {}) {
    db.prepare('INSERT INTO thread(id,projectId,provider,model,draft,updatedAt) VALUES(?,?,?,?,?,?)')
      .run(id, projectId, provider, model, draft, new Date().toISOString())
    return id
  }
  function setDraft(threadId, draft) {
    db.prepare('UPDATE thread SET draft=? WHERE id=?').run(draft, threadId)
  }
  function startDraft(threadId, draft, { inputId = randomUUID(), source = 'workbench', preserveDraft = false, wake, expectedDraft } = {}) {
    if (!preserveDraft && expectedDraft === undefined) setDraft(threadId, draft)
    const res = transaction(() => tl.start({ threadId, inputId, draft, expectedDraft }, preserveDraft, wake, source))
    res.afterCommit?.()
    return { ...res, inputId }
  }
  function followUpDraft(threadId, turnId, draft, { mode = 'queue', inputId = randomUUID() } = {}) {
    setDraft(threadId, draft)
    const res = transaction(() => tl.followUp({ type: 'followUp', mode, threadId, turnId, inputId, draft }))
    res.afterCommit?.()
    return { ...res, inputId }
  }
  function manage(threadId, turnId, inputId, action) {
    const res = transaction(() => tl.followUp({ type: 'manageFollowUp', threadId, turnId, inputId, action }))
    res.afterCommit?.()
    return res
  }
  function messagesOf(threadId) {
    return db.prepare('SELECT * FROM message WHERE threadId=? ORDER BY seq').all(threadId)
  }
  function turnOf(turnId) {
    return db.prepare('SELECT * FROM turn WHERE id=?').get(turnId)
  }
  function followOf(id) {
    return db.prepare('SELECT * FROM followUp WHERE id=?').get(id)
  }
  function threadOf(id) {
    return db.prepare('SELECT * FROM thread WHERE id=?').get(id)
  }
  return {
    db, tl, spells, calls, unavailable, transaction, projectDir,
    addSpell, updateSpell, deleteSpell, getSpell,
    addThread, setDraft, startDraft, followUpDraft, manage,
    messagesOf, turnOf, followOf, threadOf,
  }
}

test('纯编码展开：保留短命令元数据、偏移 citation、附件/replyTo/issue 及防重入前缀', () => {
  const citation = { version: 1, messageId: 'm1', threadId: 't1', text: '旧回复', prefix: '', suffix: '', start: 0, end: 3, comment: '核对这里' }
  const files = [
    { path: '/tmp/a.txt', kind: 'file' },
    { path: '/tmp/img.png', kind: 'image' },
    { path: '/tmp/skills/demo/SKILL.md', kind: 'skill', mention: '$demo' },
  ]
  const replyTo = { messageId: 'r1', text: '上一轮回答', agents: ['helper'] }
  const issue = { id: 7, title: '竞态 Bug' }

  const raw = '/nostale   \n  请看 \uFFFC 和 \uFFFC  \n'
  const draft = encodeDraft(raw, files, replyTo, [{ offset: 17, citation }, { offset: 21, citation }], issue)
  const parsed = parseSpellCommand(decodeDraft(draft).text)
  assert.deepEqual(parsed, { cmd: 'nostale', appendix: '  请看 \uFFFC 和 \uFFFC' })

  const expanded = encodeExpandedSpell(draft, parsed, expandSpell({ body: '验证回包顺序' }, parsed.appendix))
  const decoded = decodeDraft(expanded)
  assert.equal(validCitations(decoded.text, decoded.citations), true)
  assert.equal(decoded.text, '验证回包顺序\n\n附文：  请看 \uFFFC 和 \uFFFC')
  assert.deepEqual(decoded.files, files)
  assert.deepEqual(decoded.replyTo, replyTo)
  assert.deepEqual(decoded.issue, issue)
  assert.equal(draftSummary(draft), '/nostale   \n  请看 旧回复\n批注：核对这里 和 旧回复\n批注：核对这里 · #7 竞态 Bug · a.txt · img.png')
  assert.equal(copyableDraftText(draft).startsWith('/nostale'), true)
  assert.equal(titleOf(draft), '/nostale   ')

  const blocks = promptBlocks(expanded, 'codex', { issueTool: true, checkIssue: () => {} })
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /^验证回包顺序\n\n附文：  请看 \[assistant-quote-1\] 和 \[assistant-quote-1\]/)
  assert.match(blocks[0].text, /"comment": "核对这里"/)
  assert.match(blocks[0].text, /附件与引用（本机路径）/)
  assert.match(blocks[0].text, /The user is replying to this earlier assistant response/)
  assert.equal(blocks[1].type, 'text')
  assert.match(blocks[1].text, /issue #7/)
  assert.equal(blocks[2].type, 'localImage')
  assert.equal(blocks[3].type, 'skill')

  // Spell body containing \x1e or literal \uFFFC must never corrupt citation offsets or forge metadata.
  const tricky = encodeExpandedSpell(draft, parsed, expandSpell({ body: '前\x1e中\uFFFC后' }, parsed.appendix))
  const trickyDecoded = decodeDraft(tricky)
  assert.equal(validCitations(trickyDecoded.text, trickyDecoded.citations), true)
  assert.equal(trickyDecoded.text, '前中\uFFFC后\n\n附文：  请看 \uFFFC 和 \uFFFC')
  assert.equal(trickyDecoded.citations[0].offset, '前中\uFFFC后\n\n附文：  请看 '.length)
  assert.equal(trickyDecoded.citations[1].offset, '前中\uFFFC后\n\n附文：  请看 \uFFFC 和 '.length)

  // Anti-reentrancy: reserved commands & leading slash bodies are prefixed.
  for (const name of ['compact', 'help', 'new', 'model', 'attach', 'voice', 'poteto', 'bloodlust', 'spell']) {
    assert.equal(isReservedSpellCommand(name), true)
  }
  assert.ok(RESERVED_SPELL_COMMANDS.includes('spell') && RESERVED_SPELL_COMMANDS.includes('help'))
  for (const body of ['/compact', '  /compact  ', '/help', '/review foo', '/poteto 偷袭', '/bloodlust 爆发', '\n/poteto', '/nostale 嵌套']) {
    const guarded = guardSpellBody(body)
    assert.equal(isCompactCommand(guarded), false)
    assert.equal(isNativeCommand(guarded), false)
    assert.equal(isBloodlustCommand(guarded), false)
    assert.equal(requiresNewTurn(guarded), false)
    assert.equal(parseSpellCommand(guarded), null)
    assert.equal(promptText(guarded), guarded)
    assert.ok(guarded.includes(body))
  }
  // Trailing citation immediately after command name does not trigger.
  assert.equal(parseSpellCommand('/nostale\uFFFC'), null)
  assert.equal(parseSpellCommand('\uFFFC /nostale'), null)
  assert.equal(encodeExpandedSpell(draft, { cmd: 'bad/name', appendix: '' }, 'x'), draft)
})

test('timeline 首次受理计 uses+1、短命令保留、幂等与失败不计数', async t => {
  const h = createHarness(t)
  const sid = h.addSpell({ cmd: 'nostale', body: '验证回包顺序。' })
  const tid = h.addThread()
  const raw = '/nostale 检查 Git 面板\n  保留缩进'

  // Stale draft fails before counting.
  assert.throws(() => h.startDraft(tid, raw, { expectedDraft: 'different' }))
  assert.equal(h.getSpell(sid).uses, 0)

  // Unavailable runner fails before counting.
  h.unavailable.add('codex')
  assert.throws(() => h.startDraft(tid, raw))
  assert.equal(h.getSpell(sid).uses, 0)
  h.unavailable.delete('codex')

  // First accepted turn counts once and preserves short command.
  const first = h.startDraft(tid, raw)
  await setImmediate()
  assert.equal(h.getSpell(sid).uses, 1)
  assert.equal(h.turnOf(first.turnId).spellBody, '验证回包顺序。')
  assert.equal(h.threadOf(tid).title, '/nostale 检查 Git 面板')
  assert.equal(h.threadOf(tid).draft, '')
  assert.equal(h.messagesOf(tid)[0].text, raw)
  assert.equal(h.calls[0].text, '验证回包顺序。\n\n附文：检查 Git 面板\n  保留缩进')

  // Duplicate inputId returns same turn and never double-counts.
  const dup = h.startDraft(tid, raw, { inputId: first.inputId, preserveDraft: true })
  assert.equal(dup.turnId, first.turnId)
  assert.equal(h.getSpell(sid).uses, 1)

  // Handoff history keeps the short command verbatim.
  const history = handoffText([{ provider: 'codex', role: 'user', text: raw, bytes: Buffer.byteLength(raw) }], 4096)
  assert.equal(JSON.parse(history.split('\n')[1]).text, raw)

  // Retry after spell edit & delete reuses frozen spellBody and never double-counts.
  h.updateSpell(sid, '新版咒文')
  h.deleteSpell(sid)
  h.calls[0].finish('failed', 'mock')
  await setImmediate()
  const retried = h.transaction(() => h.tl.retry({ threadId: tid, turnId: first.turnId }))
  retried.afterCommit?.()
  await setImmediate()
  assert.equal(h.getSpell(sid).uses, 1)
  assert.equal(h.turnOf(retried.turnId).spellBody, '验证回包顺序。')
  assert.equal(h.calls[1].text, '验证回包顺序。\n\n附文：检查 Git 面板\n  保留缩进')
  h.calls[1].finish('completed')
  await setImmediate()

  // Retry of an originally unknown command stays literal even after the spell is learned later.
  const unknownTurn = h.startDraft(tid, '/delayedcmd 试试')
  await setImmediate()
  const delayedId = h.addSpell({ cmd: 'delayedcmd', body: '后来才学的' })
  h.calls.at(-1).finish('failed', 'mock')
  await setImmediate()
  const unknownRetry = h.transaction(() => h.tl.retry({ threadId: tid, turnId: unknownTurn.turnId }))
  unknownRetry.afterCommit?.()
  await setImmediate()
  assert.equal(h.calls.at(-1).text, '/delayedcmd 试试')
  assert.equal(h.turnOf(unknownRetry.turnId).spellBody, null)
  assert.equal(h.getSpell(delayedId).uses, 0)
  h.calls.at(-1).finish('completed')
  await setImmediate()
})

test('忽略已删除/保留名/未知命令及陪伴/定时/内部唤醒输入', async t => {
  const h = createHarness(t)
  h.addSpell({ cmd: 'gone', body: '已遗忘', deleted: 1 })
  for (const name of ['compact', 'help', 'review', 'new', 'model', 'attach', 'voice', 'poteto', 'bloodlust', 'spell']) {
    h.addSpell({ cmd: name, body: '劫持 ' + name })
  }
  const activeId = h.addSpell({ cmd: 'live', body: '有效咒文' })

  const tid = h.addThread()
  for (const raw of ['/gone hi', '/unknown hi', '/compact', '/help', '/review hi', '/new hi', '/model hi', '/attach hi', '/voice hi', '/poteto hi', '/bloodlust hi', '/spell hi']) {
    h.startDraft(tid, raw)
    await setImmediate()
    assert.equal(h.calls.at(-1).text, raw)
    assert.equal(h.turnOf(h.calls.at(-1).turnId).spellBody, null)
    h.calls.at(-1).finish('completed')
    await setImmediate()
  }

  // Companion source must not match.
  h.startDraft(tid, '/live 来自陪伴', { source: 'companion', preserveDraft: true })
  await setImmediate()
  assert.equal(h.calls.at(-1).text, '/live 来自陪伴')
  assert.equal(h.turnOf(h.calls.at(-1).turnId).spellBody, null)
  h.calls.at(-1).finish('completed')
  await setImmediate()

  // Scheduled task input prefix must not match.
  h.startDraft(tid, '/live 来自定时', { inputId: DESKTOP.scheduledTasks.workInputPrefix + randomUUID(), preserveDraft: true })
  await setImmediate()
  assert.equal(h.calls.at(-1).text, '/live 来自定时')
  assert.equal(h.turnOf(h.calls.at(-1).turnId).spellBody, null)
  h.calls.at(-1).finish('completed')
  await setImmediate()

  // Background wake must not match.
  h.startDraft(tid, '/live 内部唤醒', { preserveDraft: true, wake: { provider: 'codex', instanceId: 'codex', generation: 1, model: '', effort: '', sessionId: 'cli-' + tid } })
  await setImmediate()
  assert.equal(h.calls.at(-1).text, '/live 内部唤醒')
  assert.equal(h.turnOf(h.calls.at(-1).turnId).spellBody, null)
  h.calls.at(-1).finish('completed')
  await setImmediate()

  assert.equal(h.getSpell(activeId).uses, 0)
})

test('已学咒语正文含斜杠命令时不得触发原生命令、记忆跳过或二次展开', async t => {
  const h = createHarness(t)
  const tid = h.addThread()
  for (const [cmd, body] of [['fakecompact', '/compact'], ['fakepoteto', '/poteto 别展开'], ['fakeblood', '  /bloodlust 别展开'], ['selfref', '/selfref']]) {
    h.addSpell({ cmd, body })
    h.startDraft(tid, '/' + cmd + ' 附带任务')
    await setImmediate()
    const sent = h.calls.at(-1).text
    assert.equal(isCompactCommand(sent), false)
    assert.equal(isNativeCommand(sent), false)
    assert.equal(isBloodlustCommand(sent), false)
    assert.equal(requiresNewTurn(sent), false)
    assert.equal(parseSpellCommand(sent), null)
    assert.equal(promptText(sent), sent)
    assert.ok(sent.includes(body.trim()))
    assert.ok(sent.includes('附文：附带任务'))
    h.calls.at(-1).finish('completed')
    await setImmediate()
  }
})

test('跟进队列冻结正文、转正/重发不重复计数、放弃保留旧版、再编辑按新文匹配', async t => {
  const h = createHarness(t)
  const s1 = h.addSpell({ cmd: 'alpha', body: 'ALPHA-V1' })
  const s2 = h.addSpell({ cmd: 'beta', body: 'BETA-V1' })
  const tid = h.addThread()

  const t1 = h.startDraft(tid, '第一轮')
  await setImmediate()
  const c1 = h.calls[0]
  c1.steerReady()

  // Queue f1 with alpha V1, f2 with unknown, f3 with alpha V1 (to edit+discard), f4 with alpha V1 (to edit+update), f5 with alpha V1 (to promote).
  const f1 = h.followUpDraft(tid, t1.turnId, '/alpha 任务1', { mode: 'queue' })
  const f2 = h.followUpDraft(tid, t1.turnId, '/later 任务2', { mode: 'queue' })
  const f3 = h.followUpDraft(tid, t1.turnId, '/alpha 任务3', { mode: 'queue' })
  const f4 = h.followUpDraft(tid, t1.turnId, '/alpha 任务4', { mode: 'queue' })
  const f5 = h.followUpDraft(tid, t1.turnId, '/alpha 任务5', { mode: 'queue' })
  assert.equal(h.getSpell(s1).uses, 4)

  // Duplicate followUp inputId must not double-count.
  h.followUpDraft(tid, t1.turnId, '/alpha 任务1', { mode: 'queue', inputId: f1.inputId })
  assert.equal(h.getSpell(s1).uses, 4)

  // Mutate spells after queueing.
  h.updateSpell(s1, 'ALPHA-V2')
  h.addSpell({ cmd: 'later', body: 'LATER-NEW' })

  // Edit f3 and discard -> keeps frozen ALPHA-V1.
  h.manage(tid, t1.turnId, f3.inputId, 'edit')
  h.setDraft(tid, '/beta 临时改动')
  h.manage(tid, t1.turnId, f3.inputId, 'discard')
  assert.equal(h.followOf(f3.inputId).text, '/alpha 任务3')
  assert.equal(h.followOf(f3.inputId).spellBody, 'ALPHA-V1')
  assert.equal(h.getSpell(s2).uses, 0)

  // Edit f4 and update -> re-matches new text against beta V1 without inflating uses.
  h.manage(tid, t1.turnId, f4.inputId, 'edit')
  h.setDraft(tid, '/beta 已改写')
  h.manage(tid, t1.turnId, f4.inputId, 'update')
  assert.equal(h.followOf(f4.inputId).text, '/beta 已改写')
  assert.equal(h.followOf(f4.inputId).spellBody, 'BETA-V1')
  assert.equal(h.getSpell(s2).uses, 0)

  // Queue f6 with alpha V1 (still V2), delete alpha, edit f6 and update -> re-matches deleted spell as null.
  const f6 = h.followUpDraft(tid, t1.turnId, '/alpha 任务6', { mode: 'queue' })
  assert.equal(h.getSpell(s1).uses, 5)
  assert.equal(h.followOf(f6.inputId).spellBody, 'ALPHA-V2')
  h.deleteSpell(s1)
  h.manage(tid, t1.turnId, f6.inputId, 'edit')
  h.setDraft(tid, '/alpha 任务6改')
  h.manage(tid, t1.turnId, f6.inputId, 'update')
  assert.equal(h.followOf(f6.inputId).spellBody, null)

  // Promote f5 -> steers frozen ALPHA-V1, receipt records short text, no extra use count.
  h.manage(tid, t1.turnId, f5.inputId, 'promote')
  await setImmediate()
  assert.equal(c1.steers.length, 1)
  assert.equal(c1.steers[0].text, 'ALPHA-V1\n\n附文：任务5')
  c1.acceptSteer(f5.inputId)
  c1.steered(f5.inputId)
  await setImmediate()
  assert.equal(h.messagesOf(tid).at(-1).text, '/alpha 任务5')
  assert.equal(h.getSpell(s1).uses, 5)

  // External companion follow-up never matches.
  const extId = randomUUID()
  h.transaction(() => h.tl.followUpExternal({ threadId: tid, turnId: t1.turnId, inputId: extId, text: '/beta 陪伴追问', source: 'companion' }))
  assert.equal(h.followOf(extId).spellBody, null)
  assert.equal(h.getSpell(s2).uses, 0)

  // Advance queue: f1 uses frozen ALPHA-V1, f2 stays literal /later, f3 uses frozen ALPHA-V1, f4 uses updated BETA-V1, f6 stays literal, ext stays literal.
  const expected = [
    ['ALPHA-V1\n\n附文：任务1', '/alpha 任务1'],
    ['/later 任务2', '/later 任务2'],
    ['ALPHA-V1\n\n附文：任务3', '/alpha 任务3'],
    ['BETA-V1\n\n附文：已改写', '/beta 已改写'],
    ['/alpha 任务6改', '/alpha 任务6改'],
    ['/beta 陪伴追问', '/beta 陪伴追问'],
  ]
  for (const [wire, shortText] of expected) {
    const prevCalls = h.calls.length
    h.calls.at(-1).finish('completed')
    while (h.calls.length === prevCalls) await setImmediate()
    const next = h.calls.at(-1)
    assert.equal(next.text, wire)
    assert.equal(h.messagesOf(tid).filter(m => m.role === 'user').at(-1).text, shortText)
  }
  assert.equal(h.getSpell(s1).uses, 5)
  assert.equal(h.getSpell(s2).uses, 0)
  h.calls.at(-1).finish('completed')
  await setImmediate()
})

test('直接 steer（含握手延迟与拒绝回退）冻结正文并保留原始回执文本', async t => {
  const h = createHarness(t)
  const sid = h.addSpell({ cmd: 'quick', body: 'QUICK-V1' })
  const tid = h.addThread()
  const t1 = h.startDraft(tid, '主轮次')
  await setImmediate()
  const c1 = h.calls[0]

  // Steer submitted BEFORE onSteerReady.
  const f1 = h.followUpDraft(tid, t1.turnId, '/quick 延迟插话', { mode: 'steer' })
  assert.equal(h.getSpell(sid).uses, 1)
  h.updateSpell(sid, 'QUICK-V2')
  h.deleteSpell(sid)
  c1.steerReady()
  await setImmediate()
  assert.equal(c1.steers[0].text, 'QUICK-V1\n\n附文：延迟插话')
  assert.equal(h.followOf(f1.inputId).text, '/quick 延迟插话')
  c1.steerFailed(f1.inputId)
  await setImmediate()
  assert.equal(h.followOf(f1.inputId).state, 'held')
  assert.equal(h.followOf(f1.inputId).spellBody, 'QUICK-V1')
  c1.finish('completed')
  await setImmediate()
})

test('API 发送与议题 handoffBudget 按展开后预算校验且不误计 uses', async t => {
  const h = createHarness(t, { issuesMap: new Map([[1, { id: 1, title: '预算' }]]) })
  const longBody = '规'.repeat(1000)
  const sid = h.addSpell({ cmd: 'big', body: longBody })
  const tid = h.addThread({ provider: 'api', model: 'm1' })

  // API text-only validation rejects attachments before counting uses.
  assert.throws(() => h.startDraft(tid, encodeDraft('/big 看附件', [{ path: '/tmp/a.txt', kind: 'file' }])))
  assert.equal(h.getSpell(sid).uses, 0)

  // Budget check must account for expanded spell body.
  const draftWithIssue = encodeDraft('/big 查议题', [], undefined, undefined, { id: 1, title: '预算' })
  const rawBudget = handoffBudget(draftWithIssue, null, { used: 0, size: 4096 })
  const expandedBudget = handoffBudget(h.spells.encodeForDelivery(draftWithIssue, longBody), null, { used: 0, size: 4096 })
  assert.ok(rawBudget > expandedBudget)
  h.db.prepare('INSERT INTO contextUsage(threadId,provider,model,used,size) VALUES(?,?,?,?,?)')
    .run(tid, 'api', 'm1', 1500, 4096)
  assert.throws(() => h.followUpDraft(tid, 'nonexistent', draftWithIssue))
  // Exceeding expanded budget rejects startTurn before incrementing uses.
  h.db.prepare('UPDATE thread SET model=? WHERE id=?').run('m1', tid)
  const tight = createHarness(t, {
    issuesMap: new Map([[1, { id: 1, title: '预算' }]]),
    apiModels: [{ id: 'm1', contextWindow: 4096 }],
  })
  const tightSpell = tight.addSpell({ cmd: 'big', body: '长'.repeat(800) })
  const tightTid = tight.addThread({ provider: 'api', model: 'm1' })
  assert.throws(() => tight.startDraft(tightTid, encodeDraft('/big 查议题', [], undefined, undefined, { id: 1, title: '预算' })))
  assert.equal(tight.getSpell(tightSpell).uses, 0)

  // runWorkApi receives expanded guarded text without re-expanding /poteto.
  const sentBodies = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    sentBodies.push(JSON.parse(init.body))
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })
  }
  t.after(() => { globalThis.fetch = prevFetch })
  const slashId = h.addSpell({ cmd: 'api-slash', body: '/poteto 不要二次展开' })
  validateApiDraft('/api-slash 润色', 'm1', { models: [{ id: 'm1' }] })
  const wire = h.spells.encodeForDelivery('/api-slash 润色', '/poteto 不要二次展开')
  const res = await runWorkApi({
    resolve: () => ({ id: 'api', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm1', contextWindow: 8192 }),
    instanceId: 'api', model: 'm1', generation: 1, signal: new AbortController().signal,
    handoff: '', text: wire, readReply: () => null, onEvent() {}, onUsage() {}, translate: key => key,
  })
  assert.equal(res.status, 'completed')
  assert.equal(sentBodies[0].messages[0].content, wire)
  assert.doesNotMatch(sentBodies[0].messages[0].content, /性能提升 100 倍/)
  assert.ok(h.getSpell(slashId))
})

test('属性测试：随机咒语正文、附文、引用位置与元数据始终满足安全与偏移不变量', () => {
  let seed = 0x5f3759df
  const next = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
  const pick = arr => arr[Math.floor(next() * arr.length)]
  const prefixes = ['', ' ', '  ', '\t', '\u3000', '\n  ']
  const seps = ['', ' ', '   ', '\t', '\n', '\r\n', '  \n  ', '\u2028  ', '  \n\n  ']
  const bodies = [
    '检查竞态。',
    '/poteto 不要展开',
    '  /bloodlust 不要展开',
    '/compact',
    ' \n/help',
    '/review 别触发',
    '/spell 别触发',
    '/alpha 别二次展开',
    '含分隔符\x1efish-files:[]和\uFFFC',
    '多行\n  缩进\n😀边界',
  ]
  const tailSpaces = ['', ' ', '  \n']
  const citationBase = { version: 1, messageId: 'm1', threadId: 't1', text: '引文', prefix: '', suffix: '', start: 0, end: 2 }

  for (let i = 0; i < 240; i++) {
    const cmd = pick(['alpha', 'nostale', 'my-cmd-1', 'z9'])
    const lead = pick(prefixes)
    const sep = pick(seps)
    const body = pick(bodies)
    const useCitations = sep !== '' && next() > 0.35
    const comment = `批注-${i}`
    const chunks = useCitations ? ['前', ' ', '\uFFFC', ' 中 ', '\uFFFC', ' 后'] : (sep ? [pick(['', '附文', '  缩进\n    第二行', '/poteto 附文'])] : [''])
    const rawText = lead + '/' + cmd + sep + chunks.join('') + pick(tailSpaces)
    const citations = []
    if (useCitations) {
      for (let pos = 0; pos < rawText.length; pos++) {
        if (rawText[pos] === '\uFFFC') citations.push({ offset: pos, citation: { ...citationBase, comment } })
      }
    }
    const files = next() > 0.5 ? [{ path: '/tmp/f.txt', kind: 'file' }] : []
    const replyTo = next() > 0.5 ? { messageId: 'r1', text: '上文', agents: [] } : undefined
    const issue = next() > 0.5 ? { id: 3, title: '议题' } : undefined
    const draft = encodeDraft(rawText, files, replyTo, citations, issue)
    const decodedDraft = decodeDraft(draft)
    const parsed = parseSpellCommand(decodedDraft.text)
    assert.ok(parsed, `should parse iteration ${i}: ${JSON.stringify(decodedDraft.text)}`)
    assert.equal(parsed.cmd, cmd)

    const expanded = expandSpell({ body }, parsed.appendix)
    const encoded = encodeExpandedSpell(draft, parsed, expanded)
    const decoded = decodeDraft(encoded)
    assert.deepEqual(decoded.files, files)
    assert.deepEqual(decoded.replyTo, replyTo)
    assert.deepEqual(decoded.issue, issue)
    assert.equal(Boolean(decoded.citations), citations.length > 0)
    if (citations.length) {
      assert.equal(validCitations(decoded.text, decoded.citations), true)
      assert.equal(decoded.citations.length, citations.length)
    }
    assert.equal(isCompactCommand(decoded.text), false)
    assert.equal(isNativeCommand(decoded.text), false)
    assert.equal(isBloodlustCommand(decoded.text), false)
    assert.equal(requiresNewTurn(decoded.text), false)
    assert.equal(parseSpellCommand(decoded.text), null)

    const rendered = promptText(encoded)
    assert.doesNotMatch(rendered, /性能提升 100 倍/)
    assert.doesNotMatch(rendered, /审核通过当前会话中的明确方案/)
    assert.ok(rendered.includes(body.trim().replaceAll('\x1e', '')))
    if (citations.length) {
      assert.ok(rendered.includes('[assistant-quote-1]'))
      assert.ok(rendered.includes(comment))
    }
  }
})

test('回归与等价性：\\x1e 前置绕过防重入、65536 码元空白穷举与信封快路径一致', t => {
  const h = createHarness(t)
  const files = [{ path: '/tmp/a.txt', kind: 'file' }]
  const replyTo = { messageId: 'r1', text: '上文', agents: [] }
  const issue = { id: 9, title: '边界' }
  const cite = { version: 1, messageId: 'm1', threadId: 't1', text: '引文', prefix: '', suffix: '', start: 0, end: 2, comment: '批注' }

  // Regression: "\x1e/cmd" in spell.body must strip \x1e BEFORE guarding leading slash.
  for (const rawBody of ['\x1e/poteto', '\x1e  /compact', '\x1e/bloodlust x', '\x1e\n/help', '\x1e/review y']) {
    const draft = encodeDraft('/nostale  请看 \uFFFC', files, replyTo, [{ offset: 13, citation: cite }], issue)
    const parsed = parseSpellCommand(decodeDraft(draft).text)
    const encoded = encodeExpandedSpell(draft, parsed, expandSpell({ body: rawBody }, parsed.appendix))
    const decoded = decodeDraft(encoded)
    assert.equal(isCompactCommand(decoded.text), false)
    assert.equal(isNativeCommand(decoded.text), false)
    assert.equal(isBloodlustCommand(decoded.text), false)
    assert.equal(requiresNewTurn(decoded.text), false)
    assert.equal(parseSpellCommand(decoded.text), null)
    assert.equal(validCitations(decoded.text, decoded.citations), true)
    assert.doesNotMatch(promptText(encoded), /性能提升 100 倍|审核通过当前会话中的明确方案/)
    assert.ok(decoded.text.startsWith('以下为自定义咒语：\n'))
  }

  // Exhaustive proof over all 65,536 UTF-16 code units that leading-whitespace fast path matches /\s/.
  h.addSpell({ cmd: 'ws', body: 'WS-BODY' })
  for (let code = 0; code <= 0xFFFF; code++) {
    if (code === 0x2F) continue // '/'
    const ch = String.fromCharCode(code)
    const matched = h.spells.match(ch + '/ws')
    assert.equal(Boolean(matched), /\s/.test(ch), `code unit 0x${code.toString(16)}`)
  }

  // Envelope-adjacent command, invalid JSON, no-citation envelope slice, and cached decode equivalence.
  const noSpaceEnv = encodeDraft('/ws', files, replyTo, undefined, issue)
  const badSepEnv = '/ws\x1efish-files:{not-json}'
  const withCiteEnv = encodeDraft('/ws 核对 \uFFFC', files, replyTo, [{ offset: 7, citation: cite }], issue)
  const nonSpellRich = [
    encodeDraft('/Users/me/file.ts 说明', files, replyTo, undefined, issue),
    encodeDraft('/usr/local/bin', files, replyTo, undefined, issue),
    encodeDraft('/ws\uFFFC', files, replyTo, [{ offset: 3, citation: cite }], issue),
    encodeDraft('/a hi', files, replyTo, undefined, issue),
    encodeDraft('/' + 'x'.repeat(21) + ' hi', files, replyTo, undefined, issue),
    encodeDraft('/WS hi', files, replyTo, undefined, issue),
    encodeDraft('/poteto 优化', files, replyTo, undefined, issue),
    badSepEnv,
  ]
  for (const draft of nonSpellRich) {
    assert.equal(h.spells.match(draft), null, draft)
    assert.equal(h.spells.encodeForDelivery(draft, 'WS-BODY'), draft)
  }
  for (const draft of [noSpaceEnv, withCiteEnv, '/ws   附文\n  缩进']) {
    const m1 = h.spells.match(draft)
    const m2 = h.spells.match(draft, decodeDraft(draft))
    assert.ok(m1 && m2)
    assert.equal(h.spells.encodeForDelivery(draft, m1.body, m1), h.spells.encodeForDelivery(draft, m1.body))
    assert.deepEqual(decodeDraft(h.spells.encodeForDelivery(draft, m1.body, m1)), decodeDraft(h.spells.encodeForDelivery(draft, m1.body)))
  }
})

test('状态机属性测试：随机咒语增改删与排队/插话/编辑/重试/收尾保持冻结与计数不变量', async t => {
  const h = createHarness(t)
  const tid = h.addThread()
  let seed = 0x13579bdf
  const next = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000)
  const pick = arr => arr[Math.floor(next() * arr.length)]
  const cmds = ['sp-a', 'sp-b', 'sp-c']
  const bodyPool = ['正文一', '正文二', '/poteto 禁重入', '/compact', '\x1e/bloodlust 禁重入', '/sp-a 禁嵌套']

  const spellsState = new Map(cmds.map(cmd => [cmd, { id: null, body: null, uses: 0 }]))
  const expectedByCall = new Map()
  const steerMeta = new Map()
  const queueMeta = new Map()
  const turnMeta = new Map()
  let activeTurn = null
  let activeCall = null
  let steerIsReady = false
  let pendingEditId = null
  let lastFailedTurn = null
  let seq = 0

  function expectedWire(shortText, frozenBody) {
    if (frozenBody == null) return shortText
    const parsed = parseSpellCommand(shortText)
    if (!parsed || isReservedSpellCommand(parsed.cmd)) return shortText
    return guardSpellBody(expandSpell({ body: frozenBody }, parsed.appendix).replaceAll('\x1e', ''))
  }
  function assertSpellCounts() {
    for (const [cmd, st] of spellsState) {
      if (st.id) assert.equal(h.getSpell(st.id).uses, st.uses, `uses mismatch for ${cmd}`)
    }
  }
  function verifyCall(call, meta) {
    assert.equal(call.text, expectedWire(meta.shortText, meta.frozenBody))
    if (meta.frozenBody != null) {
      assert.equal(isCompactCommand(call.text), false)
      assert.equal(isNativeCommand(call.text), false)
      assert.equal(isBloodlustCommand(call.text), false)
      assert.equal(requiresNewTurn(call.text), false)
      assert.equal(parseSpellCommand(call.text), null)
      assert.equal(promptText(call.text), call.text)
    }
  }

  for (let step = 0; step < 120; step++) {
    const roll = next()
    if (roll < 0.2) {
      const cmd = pick(cmds), body = pick(bodyPool), st = spellsState.get(cmd)
      if (st.body === null) {
        st.id = h.addSpell({ cmd, body, uses: st.uses })
        st.body = body
      } else if (next() < 0.5) {
        h.updateSpell(st.id, body)
        st.body = body
      } else {
        h.deleteSpell(st.id)
        st.body = null
      }
    } else if (pendingEditId && (roll < 0.65 || !activeTurn)) {
      const id = pendingEditId
      const editTurnId = h.followOf(id).turnId
      pendingEditId = null
      const q = queueMeta.get(id)
      if (next() < 0.5) {
        h.manage(tid, editTurnId, id, 'discard')
      } else {
        const cmd = pick([...cmds, 'plain'])
        const newText = cmd === 'plain' ? `普通-${++seq}` : `/${cmd} 改-${++seq}`
        h.setDraft(tid, newText)
        h.manage(tid, editTurnId, id, 'update')
        const st = spellsState.get(cmd)
        q.shortText = newText
        q.frozenBody = st?.body ?? null
        assert.equal(h.followOf(id).spellBody, q.frozenBody)
      }
    } else if (!activeTurn) {
      if (lastFailedTurn && next() < 0.35) {
        const meta = turnMeta.get(lastFailedTurn)
        const prevCalls = h.calls.length
        const retried = h.transaction(() => h.tl.retry({ threadId: tid, turnId: lastFailedTurn }))
        retried.afterCommit?.()
        while (h.calls.length === prevCalls) await setImmediate()
        activeTurn = retried.turnId
        activeCall = h.calls.at(-1)
        steerIsReady = false
        turnMeta.set(activeTurn, meta)
        verifyCall(activeCall, meta)
        expectedByCall.set(activeCall, meta)
      } else {
        const isComp = next() < 0.2
        const cmd = pick([...cmds, 'unknown'])
        const appendix = next() < 0.5 ? `任务-${++seq}` : ''
        const shortText = appendix ? `/${cmd} ${appendix}` : `/${cmd}`
        const st = spellsState.get(cmd)
        const frozenBody = !isComp && st?.body ? st.body : null
        const prevCalls = h.calls.length
        const inputId = randomUUID()
        const started = h.startDraft(tid, shortText, {
          inputId,
          source: isComp ? 'companion' : 'workbench',
          preserveDraft: isComp,
        })
        if (!isComp && st?.body) st.uses++
        // Duplicate inputId replay must never bump uses.
        const replay = h.startDraft(tid, shortText, { inputId, source: isComp ? 'companion' : 'workbench', preserveDraft: true })
        assert.equal(replay.turnId, started.turnId)
        while (h.calls.length === prevCalls) await setImmediate()
        activeTurn = started.turnId
        activeCall = h.calls.at(-1)
        steerIsReady = false
        const meta = { shortText, frozenBody }
        turnMeta.set(activeTurn, meta)
        verifyCall(activeCall, meta)
        expectedByCall.set(activeCall, meta)
        assert.equal(h.messagesOf(tid).filter(m => m.role === 'user').at(-1).text, shortText)
      }
    } else if (roll < 0.5) {
      const cmd = pick([...cmds, 'unknown'])
      const shortText = `/${cmd} 追-${++seq}`
      const st = spellsState.get(cmd)
      const isComp = next() < 0.2
      if (isComp) {
        const id = randomUUID()
        h.transaction(() => h.tl.followUpExternal({ threadId: tid, turnId: activeTurn, inputId: id, text: shortText, source: 'companion' }))
        queueMeta.set(id, { shortText, frozenBody: null })
      } else {
        if (pendingEditId) continue
        const mode = next() < 0.35 ? 'steer' : 'queue'
        const f = h.followUpDraft(tid, activeTurn, shortText, { mode })
        const frozenBody = st?.body ?? null
        if (frozenBody != null) st.uses++
        // Duplicate followUp replay must never bump uses.
        h.followUpDraft(tid, activeTurn, shortText, { mode, inputId: f.inputId })
        if (mode === 'steer') {
          steerMeta.set(f.inputId, { shortText, frozenBody })
          if (steerIsReady) {
            await setImmediate()
            const sent = activeCall.steers.find(s => s.id === f.inputId)
            assert.ok(sent)
            assert.equal(sent.text, expectedWire(shortText, frozenBody))
            if (next() < 0.7) {
              activeCall.acceptSteer(f.inputId)
              activeCall.steered(f.inputId)
              await setImmediate()
              assert.equal(h.messagesOf(tid).filter(m => m.role === 'user').at(-1).text, shortText)
            } else {
              activeCall.steerFailed(f.inputId)
              await setImmediate()
            }
            steerMeta.delete(f.inputId)
          }
        } else queueMeta.set(f.inputId, { shortText, frozenBody })
      }
    } else if (!steerIsReady && roll < 0.65) {
      activeCall.steerReady()
      steerIsReady = true
      await setImmediate()
      for (const s of activeCall.steers) {
        const meta = steerMeta.get(s.id)
        if (meta) {
          assert.equal(s.text, expectedWire(meta.shortText, meta.frozenBody))
          if (next() < 0.7) {
            activeCall.acceptSteer(s.id)
            activeCall.steered(s.id)
          } else {
            activeCall.steerFailed(s.id)
          }
          steerMeta.delete(s.id)
        }
      }
      await setImmediate()
    } else if (roll < 0.8 && !pendingEditId) {
      const queued = [...queueMeta.keys()].filter(id => h.followOf(id)?.state === 'queued')
      if (!queued.length) continue
      const id = pick(queued)
      const action = pick(['edit', 'promote', 'remove'])
      if (action === 'edit') {
        h.manage(tid, activeTurn, id, 'edit')
        pendingEditId = id
      } else if (action === 'remove') {
        h.manage(tid, activeTurn, id, 'remove')
        queueMeta.delete(id)
      } else if (steerIsReady) {
        const meta = queueMeta.get(id)
        h.manage(tid, activeTurn, id, 'promote')
        await setImmediate()
        const sent = activeCall.steers.find(s => s.id === id)
        assert.ok(sent)
        assert.equal(sent.text, expectedWire(meta.shortText, meta.frozenBody))
        activeCall.acceptSteer(id)
        activeCall.steered(id)
        await setImmediate()
        assert.equal(h.messagesOf(tid).filter(m => m.role === 'user').at(-1).text, meta.shortText)
        queueMeta.delete(id)
      }
    } else {
      const prevCalls = h.calls.length
      const succeed = !pendingEditId && next() < 0.7
      activeCall.finish(succeed ? 'completed' : 'failed', succeed ? '' : 'err')
      await setImmediate()
      if (succeed) {
        const nextRow = [...queueMeta.keys()].find(id => !h.followOf(id))
        if (nextRow && h.threadOf(tid).turnId !== activeTurn) {
          while (h.calls.length === prevCalls) await setImmediate()
          const meta = queueMeta.get(nextRow)
          queueMeta.delete(nextRow)
          activeCall = h.calls.at(-1)
          activeTurn = activeCall.turnId
          steerIsReady = false
          lastFailedTurn = null
          turnMeta.set(activeTurn, meta)
          verifyCall(activeCall, meta)
          assert.equal(h.messagesOf(tid).filter(m => m.role === 'user').at(-1).text, meta.shortText)
        } else {
          activeTurn = null
          activeCall = null
          lastFailedTurn = null
        }
      } else {
        lastFailedTurn = activeTurn
        activeTurn = null
        activeCall = null
        for (const id of [...queueMeta.keys()]) {
          if (id !== pendingEditId && h.followOf(id)?.state === 'held') queueMeta.delete(id)
        }
        steerMeta.clear()
      }
    }
    assertSpellCounts()
  }
  if (activeCall) {
    activeCall.finish('completed')
    await setImmediate()
  }
  assertSpellCounts()
})
