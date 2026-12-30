import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import {
  RESERVED_SPELL_COMMANDS,
  SPELL_CATEGORIES,
  countSpellChars,
  expandSpell,
  parseSpellCommand,
  validateSpell,
} from '../algorithms/spells.js'
import { commands } from '../commands.js'
import { openDatabase } from '../database.js'
import { createSpellbook, validateSpellInput } from '../spellbook.js'
import { openWorkspace } from '../store.js'

const SPELL_LIMITS = DESKTOP.work.composer.spells

function makeTempDir(t, prefix = 'cf-sb-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x)
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

function openTestWorkspace(directory) {
  return openWorkspace({
    directory,
    protectedRoots: [],
    allowTextGeneration: false,
    runner: {
      inspect: () => ({ available: false, reason: 'stub', model: '' }),
      notices: () => false,
    },
  })
}

let reqSeq = 0
function callSpells(store, input, expectedOk = true) {
  const requestId = `sp-${++reqSeq}`
  const reply = store.handle({ type: 'spells', requestId, input })
  assert.equal(reply.requestId, requestId)
  assert.equal(reply.ok, expectedOk, `expected ok=${expectedOk} for ${JSON.stringify(input)}, got ${JSON.stringify(reply)}`)
  return reply
}

function baseSpell(overrides = {}) {
  return {
    cmd: 'nostale',
    hint: '过期响应一律拒签',
    body: '连续发起两次请求，故意让第一次最后返回，确认界面只保留第二次结果。',
    category: 'guard',
    ...overrides,
  }
}

test('spec 限额与命令注册符合契约', () => {
  assert.ok(DESKTOP.work.schema >= 56)
  assert.deepEqual(SPELL_LIMITS, {
    maxChars: 120,
    maxHintChars: 32,
    maxNameChars: 20,
    maxFocusChars: 256,
    maxEntries: 100,
    contextChars: 12000, contextRows: 200, minContextChars: 12,
  })
  assert.ok(Object.isFrozen(SPELL_LIMITS))
  assert.deepEqual(commands.get('spells'), ['input'])
  assert.deepEqual(SPELL_CATEGORIES, ['debug', 'refactor', 'guard', 'ship', 'spark'])
  for (const name of ['spell', 'compact', 'new', 'model', 'attach', 'voice', 'help', 'review', 'poteto', 'bloodlust']) {
    assert.ok(RESERVED_SPELL_COMMANDS.includes(name), `missing reserved command ${name}`)
  }
})

test('validateSpell / parseSpellCommand / expandSpell 边界与属性', () => {
  assert.equal(validateSpell(baseSpell(), SPELL_LIMITS), '')
  assert.equal(validateSpell(baseSpell({ cmd: 'ab', category: 'debug' }), SPELL_LIMITS), '')
  assert.equal(validateSpell(baseSpell({ cmd: 'a' + 'b9-'.repeat(6) + 'z', category: 'ship' }), SPELL_LIMITS), '')
  assert.equal(validateSpell(baseSpell({ hint: '🐟'.repeat(32), category: 'refactor' }), SPELL_LIMITS), '')
  assert.equal(validateSpell(baseSpell({ body: '🐟'.repeat(119) + '\n' + '', category: 'spark' }), SPELL_LIMITS), '')
  assert.equal(validateSpell(baseSpell({ body: 'a'.repeat(59) + '\n' + 'b'.repeat(60) }), SPELL_LIMITS), '')
  assert.equal(countSpellChars('  🐟\n字  '), 3)

  for (const bad of [
    null,
    [],
    baseSpell({ cmd: '' }),
    baseSpell({ cmd: '/nostale' }),
    baseSpell({ cmd: 'a' }),
    baseSpell({ cmd: 'a'.repeat(21) }),
    baseSpell({ cmd: 'Nostale' }),
    baseSpell({ cmd: '1abc' }),
    baseSpell({ cmd: '-abc' }),
    baseSpell({ cmd: 'foo_bar' }),
    baseSpell({ cmd: ' nostale ' }),
    baseSpell({ hint: '' }),
    baseSpell({ hint: '   ' }),
    baseSpell({ hint: '第一行\n第二行' }),
    baseSpell({ hint: '含\t制表符' }),
    baseSpell({ hint: '🐟'.repeat(33) }),
    baseSpell({ body: '' }),
    baseSpell({ body: '  \n\t  ' }),
    baseSpell({ body: 'a'.repeat(121) }),
    baseSpell({ body: '🐟'.repeat(121) }),
    baseSpell({ body: 'bad\0text' }),
    baseSpell({ body: '\ud800' }),
    baseSpell({ hint: '\ud800' }),
    baseSpell({ body: '\x1e/compact' }),
    baseSpell({ body: '假引用\uFFFC' }),
    baseSpell({ category: 'builtin' }),
    baseSpell({ category: '' }),
    ...RESERVED_SPELL_COMMANDS.map(cmd => baseSpell({ cmd })),
  ]) {
    const reason = validateSpell(bad, SPELL_LIMITS)
    assert.equal(typeof reason, 'string')
    assert.ok(reason.length > 0 && /[\u4e00-\u9fff]/.test(reason), `expected Chinese error for ${JSON.stringify(bad)}, got ${reason}`)
  }

  assert.throws(() => validateSpell(baseSpell(), null), TypeError)

  assert.deepEqual(parseSpellCommand('/nostale'), { cmd: 'nostale', appendix: '' })
  assert.deepEqual(parseSpellCommand('  \n\t/nostale   '), { cmd: 'nostale', appendix: '' })
  assert.deepEqual(parseSpellCommand('/nostale 检查 Git 面板  '), { cmd: 'nostale', appendix: '检查 Git 面板' })
  assert.deepEqual(parseSpellCommand('/nostale   \n  保持缩进\n  第二行  '), { cmd: 'nostale', appendix: '  保持缩进\n  第二行' })
  assert.deepEqual(parseSpellCommand('/nostale\r\n  CRLF 缩进\r\n'), { cmd: 'nostale', appendix: '  CRLF 缩进' })
  assert.deepEqual(parseSpellCommand('/nostale\n\n空一行后'), { cmd: 'nostale', appendix: '\n空一行后' })
  assert.deepEqual(parseSpellCommand('/nostale\t\n\tTab 缩进'), { cmd: 'nostale', appendix: '\tTab 缩进' })
  assert.deepEqual(parseSpellCommand('/nostale\u2028  LS 缩进'), { cmd: 'nostale', appendix: '  LS 缩进' })
  assert.deepEqual(parseSpellCommand('/spell 只留排查步骤'), { cmd: 'spell', appendix: '只留排查步骤' })
  assert.deepEqual(parseSpellCommand('/' + 'a'.repeat(20) + ' ok'), { cmd: 'a'.repeat(20), appendix: 'ok' })

  for (const nonCommand of [
    '', null, 42, '普通文本', '正文 /nostale', '第一行\n/nostale',
    '/Nostale hi', '/nostale/path', '/nostale:1', '/nostale_x',
    '/a', '/a hi', '/' + 'a'.repeat(21), '/1ab', '/-ab',
  ]) {
    assert.equal(parseSpellCommand(nonCommand), null, `expected null for ${String(nonCommand)}`)
  }

  // Only one expansion; commands inside body or appendix stay literal.
  assert.equal(expandSpell({ body: '  检查竞态。  ' }), '检查竞态。')
  assert.equal(expandSpell({ body: '检查竞态。' }, '   \n'), '检查竞态。')
  assert.equal(expandSpell({ body: '/poteto 检查' }, '/bloodlust'), '/poteto 检查\n\n附文：/bloodlust')
  assert.equal(expandSpell({ body: '检查竞态。' }, '  缩进\n第二行  '), '检查竞态。\n\n附文：  缩进\n第二行')

  // Seeded property test for command parsing and single-pass expansion.
  const rng = makeRng(0x59e11b)
  const nameChars = 'abcdefghijklmnopqrstuvwxyz0123456789-'
  const wsChoices = ['', ' ', '  ', '\t', ' \n', '\r\n', '  \n\n', '\t\n']
  const indentChoices = ['', ' ', '  ', '\t']
  for (let i = 0; i < 200; i++) {
    const cmdLen = 2 + Math.floor(rng() * 19)
    let cmd = nameChars[Math.floor(rng() * 26)]
    for (let j = 1; j < cmdLen; j++) cmd += nameChars[Math.floor(rng() * nameChars.length)]
    const lead = wsChoices[Math.floor(rng() * wsChoices.length)]
    const sep = wsChoices[1 + Math.floor(rng() * (wsChoices.length - 1))]
    const indent = indentChoices[Math.floor(rng() * indentChoices.length)]
    const body = rng() < 0.2 ? '/poteto raw' : `正文${i}`
    const payload = rng() < 0.25 ? '' : `${indent}/compact 附文${i}\n  尾行`
    const trailing = rng() < 0.5 ? '  \n' : ''
    const input = payload ? `${lead}/${cmd}${sep}${payload}${trailing}` : `${lead}/${cmd}${sep}`
    const parsed = parseSpellCommand(input)
    assert.deepEqual(parsed?.cmd, cmd)
    const afterFirstBreak = sep.includes('\n') ? '\n'.repeat(sep.split('\n').length - 2) : ''
    const keptPayload = sep.includes('\n') ? payload : payload.replace(/^[^\S\r\n]+/, '')
    const expectedAppendix = payload ? `${afterFirstBreak}${keptPayload}`.trimEnd() : ''
    assert.equal(parsed.appendix, expectedAppendix)
    const expanded = expandSpell({ body }, parsed.appendix)
    assert.equal(expanded, expectedAppendix.trim() ? `${body}\n\n附文：${expectedAppendix}` : body)
  }
})

test('v56 迁移、旧版 v55 兼容与可重入性', t => {
  const dir = makeTempDir(t, 'cf-sb-mig-')
  const seeded = openDatabase(dir)
  const dbPath = join(dir, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const ts = '2026-12-30T00:00:00.000Z'
  const turnCols = new Set(seeded.db.prepare('PRAGMA table_info(turn)').all().map(c => c.name))
  const followCols = new Set(seeded.db.prepare('PRAGMA table_info(followUp)').all().map(c => c.name))
  const spellCols = seeded.db.prepare('PRAGMA table_info(spell)').all().map(c => c.name)
  assert.deepEqual(spellCols, ['id', 'cmd', 'hint', 'body', 'category', 'revision', 'uses', 'deleted'])
  assert.ok(turnCols.has('spellBody'))
  assert.ok(followCols.has('spellBody'))
  assert.equal(seeded.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)

  seeded.db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p1', 'P', '/tmp/p', '1', '1')
  seeded.db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('t1','p1','codex','',?)").run(ts)
  seeded.db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('u1','t1','in1','codex','completed',?)").run(ts)
  seeded.db.prepare("INSERT INTO followUp(id,threadId,turnId,text,state) VALUES('f1','t1','u1','排队','held')").run()
  seeded.db.prepare("INSERT INTO spell(id,cmd,hint,body,category,revision,uses,deleted) VALUES('s1','nostale','拒签','检查竞态','guard',1,3,0)").run()
  seeded.close()

  // Simulate v55 DB before spell table and spellBody columns existed.
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    DROP TABLE spell;
    ALTER TABLE turn DROP COLUMN spellBody;
    ALTER TABLE followUp DROP COLUMN spellBody;
    PRAGMA user_version = 55;
  `)
  raw.close()

  const migrated = openDatabase(dir)
  assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  assert.equal(migrated.db.prepare('SELECT spellBody FROM turn WHERE id=?').get('u1').spellBody, null)
  assert.equal(migrated.db.prepare('SELECT spellBody FROM followUp WHERE id=?').get('f1').spellBody, null)
  assert.equal(migrated.db.prepare('SELECT count(*) AS n FROM spell').get().n, 0)
  // Explicit-column inserts omitting spellBody stay valid.
  migrated.db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('u2','t1','in2','codex','completed',?)").run(ts)
  migrated.db.prepare("INSERT INTO followUp(id,threadId,turnId,text,state) VALUES('f2','t1','u2','新排队','held')").run()
  migrated.close()

  // Re-entrant upgrade when objects exist but user_version is still 55.
  const raw2 = new DatabaseSync(dbPath)
  raw2.exec('PRAGMA user_version = 55')
  raw2.close()
  const reopened = openDatabase(dir)
  assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  assert.equal(reopened.db.prepare('PRAGMA foreign_key_check').get(), undefined)
  reopened.close()
})

test('store spells CRUD、撤销、版本冲突、持久化、上限、畸形校参及 forge 路由', async t => {
  const dir = makeTempDir(t, 'cf-sb-store-')
  const dbPath = join(dir, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  let store = openTestWorkspace(dir)
  t.after(() => store?.close())

  const snap0 = store.handle({ type: 'snapshot', requestId: 'snap-0' })
  assert.equal(snap0.ok, true)
  assert.deepEqual(snap0.state.spells, [])
  const rev0 = snap0.state.revision

  // Read-only list does not bump revision.
  const list0 = callSpells(store, { action: 'list' })
  assert.deepEqual(list0.data, { spells: [] })
  assert.equal(list0.state, undefined)
  assert.equal(store.handle({ type: 'snapshot', requestId: 'snap-1' }).state.revision, rev0)

  // Save #1 and #2: newest first, state.spells exposes only { cmd, hint }.
  const save1 = callSpells(store, { action: 'save', spell: baseSpell({ cmd: 'alpha', hint: '甲文案', body: '  甲正文  ', category: 'debug' }) })
  assert.equal(save1.data.spells.length, 1)
  const alpha = save1.data.spells[0]
  assert.equal(alpha.cmd, 'alpha')
  assert.equal(alpha.hint, '甲文案')
  assert.equal(alpha.body, '甲正文')
  assert.equal(alpha.category, 'debug')
  assert.equal(alpha.uses, 0)
  assert.ok(Number.isSafeInteger(alpha.revision) && alpha.revision > 0)
  assert.equal('deleted' in alpha, false)
  assert.ok(save1.state.revision > rev0)
  assert.deepEqual(save1.state.spells, [{ cmd: 'alpha', hint: '甲文案' }])

  const save2 = callSpells(store, { action: 'save', spell: baseSpell({ cmd: 'beta', hint: '乙文案', body: '乙正文', category: 'ship' }) })
  const beta = save2.data.spells[0]
  assert.deepEqual(save2.data.spells.map(s => s.cmd), ['beta', 'alpha'])
  assert.deepEqual(save2.state.spells, [{ cmd: 'beta', hint: '乙文案' }, { cmd: 'alpha', hint: '甲文案' }])

  // Duplicate active cmd fails without bumping revision.
  const revBeforeErr = save2.state.revision
  callSpells(store, { action: 'save', spell: baseSpell({ cmd: 'alpha' }) }, false)
  assert.equal(store.handle({ type: 'snapshot', requestId: 'snap-err' }).state.revision, revBeforeErr)

  // Simulate sender incrementing uses directly; editing preserves uses and reorders newest first.
  const ext = new DatabaseSync(dbPath)
  ext.prepare('UPDATE spell SET uses=7 WHERE id=?').run(alpha.id)
  ext.close()

  const edited = callSpells(store, {
    action: 'save',
    id: alpha.id,
    revision: alpha.revision,
    spell: baseSpell({ cmd: 'alpha', hint: '甲新文案', body: '甲新正文', category: 'refactor' }),
  })
  const alpha2 = edited.data.spells[0]
  assert.equal(alpha2.id, alpha.id)
  assert.equal(alpha2.hint, '甲新文案')
  assert.equal(alpha2.uses, 7)
  assert.ok(alpha2.revision > beta.revision)
  assert.deepEqual(edited.data.spells.map(s => s.cmd), ['alpha', 'beta'])

  // Stale edit and stale forget are rejected.
  callSpells(store, { action: 'save', id: alpha.id, revision: alpha.revision, spell: baseSpell({ cmd: 'alpha', hint: '过期' }) }, false)
  callSpells(store, { action: 'forget', id: alpha.id, revision: alpha.revision }, false)

  // Forget returns undo; reusing same cmd is allowed; restore cannot overwrite active cmd.
  const forgot = callSpells(store, { action: 'forget', id: alpha2.id, revision: alpha2.revision })
  assert.deepEqual(forgot.data.spells.map(s => s.cmd), ['beta'])
  assert.equal(forgot.data.undo.id, alpha2.id)
  assert.ok(forgot.data.undo.revision > alpha2.revision)
  assert.deepEqual(forgot.state.spells, [{ cmd: 'beta', hint: '乙文案' }])

  const reused = callSpells(store, { action: 'save', spell: baseSpell({ cmd: 'alpha', hint: '新甲', body: '新甲正文' }) })
  const alphaNew = reused.data.spells[0]
  assert.notEqual(alphaNew.id, alpha2.id)

  callSpells(store, { action: 'restore', id: forgot.data.undo.id, revision: forgot.data.undo.revision }, false)
  assert.equal(callSpells(store, { action: 'list' }).data.spells.find(s => s.cmd === 'alpha').id, alphaNew.id)

  // Forgetting the replacement allows restoring the original spell with its uses intact.
  const forgotNew = callSpells(store, { action: 'forget', id: alphaNew.id, revision: alphaNew.revision })
  const restored = callSpells(store, { action: 'restore', id: forgot.data.undo.id, revision: forgot.data.undo.revision })
  assert.equal(restored.data.spells[0].id, alpha2.id)
  assert.equal(restored.data.spells[0].uses, 7)
  assert.equal(restored.data.spells[0].hint, '甲新文案')
  assert.ok(restored.data.spells[0].revision > forgotNew.data.undo.revision)

  // Stale / duplicate / missing restore fail safely.
  callSpells(store, { action: 'restore', id: forgot.data.undo.id, revision: forgot.data.undo.revision }, false)
  callSpells(store, { action: 'restore', id: 'missing-id', revision: 1 }, false)

  // Tampered reserved command row is never exposed by list or snapshot menu.
  const ext2 = new DatabaseSync(dbPath)
  ext2.prepare("INSERT INTO spell(id,cmd,hint,body,category,revision,uses,deleted) VALUES('bad-res','compact','篡改','body','guard',999,0,1)").run()
  ext2.close()
  callSpells(store, { action: 'restore', id: 'bad-res', revision: 999 }, false)
  assert.equal(callSpells(store, { action: 'list' }).data.spells.some(s => s.cmd === 'compact'), false)
  assert.equal(store.handle({ type: 'snapshot', requestId: 'snap-res' }).state.spells.some(s => s.cmd === 'compact'), false)
  const ext3 = new DatabaseSync(dbPath)
  ext3.prepare("DELETE FROM spell WHERE id='bad-res'").run()
  ext3.close()

  // Persistence across reopen.
  await store.close()
  store = openTestWorkspace(dir)
  assert.deepEqual(callSpells(store, { action: 'list' }).data.spells.map(s => s.cmd), ['alpha', 'beta'])
  assert.deepEqual(store.handle({ type: 'snapshot', requestId: 'snap-reopen' }).state.spells, [
    { cmd: 'alpha', hint: '甲新文案' },
    { cmd: 'beta', hint: '乙文案' },
  ])

  // Streaming snapshot cache does not re-read spell bodies on repeated snapshot calls.
  const inspectDb = openDatabase(dir, { configurationOnly: true })
  const seenSql = []
  const origPrepare = inspectDb.db.prepare.bind(inspectDb.db)
  inspectDb.db.prepare = sql => {
    seenSql.push(String(sql))
    return origPrepare(sql)
  }
  const book = createSpellbook({ db: inspectDb.db, limits: DESKTOP.work })
  assert.ok(seenSql.some(s => s.startsWith('SELECT cmd,hint FROM spell')))
  seenSql.length = 0
  const m1 = book.menu()
  const m2 = book.menu()
  assert.equal(m1, m2)
  assert.equal(seenSql.length, 0)
  // External write bumps PRAGMA data_version and invalidates the menu cache.
  const extMenu = new DatabaseSync(dbPath)
  extMenu.prepare("UPDATE spell SET hint='外部更新' WHERE id=?").run(alpha2.id)
  extMenu.close()
  assert.equal(book.menu().find(s => s.cmd === 'alpha').hint, '外部更新')
  assert.equal(seenSql.length, 0)
  inspectDb.close()

  // Malformed shapes rejected prior to routing without bumping settings.revision.
  const revClean = store.handle({ type: 'snapshot', requestId: 'snap-clean' }).state.revision
  for (const badReq of [
    { type: 'spells', requestId: 'b1', input: { action: 'list', extra: 1 } },
    { type: 'spells', requestId: 'b2', input: { action: 'list' }, extra: 1 },
    { type: 'spells', requestId: 'b3', input: { action: 'save', spell: baseSpell(), id: 'only-id' } },
    { type: 'spells', requestId: 'b4', input: { action: 'save', spell: baseSpell(), revision: 1 } },
    { type: 'spells', requestId: 'b5', input: { action: 'save', spell: { ...baseSpell(), extra: 1 } } },
    { type: 'spells', requestId: 'b6', input: { action: 'save', spell: { cmd: 'okname', hint: 'h', body: 'b' } } },
    { type: 'spells', requestId: 'b7', input: { action: 'save', spell: baseSpell({ cmd: 'compact' }) } },
    { type: 'spells', requestId: 'b8', input: { action: 'save', spell: baseSpell({ body: 'a'.repeat(121) }) } },
    { type: 'spells', requestId: 'b9', input: { action: 'forget', id: 'x', revision: 0 } },
    { type: 'spells', requestId: 'b10', input: { action: 'forget', id: 'x', revision: 1.5 } },
    { type: 'spells', requestId: 'b11', input: { action: 'forget', id: 'bad id!', revision: 1 } },
    { type: 'spells', requestId: 'b12', input: { action: 'restore', id: 'x', revision: 1, extra: true } },
    { type: 'spells', requestId: 'b13', input: { action: 'forge', threadId: 't1' } },
    { type: 'spells', requestId: 'b14', input: { action: 'forge', threadId: 't1', focus: '🐟'.repeat(257) } },
    { type: 'spells', requestId: 'b15', input: { action: 'forge', threadId: 't1', focus: '', previous: 'a'.repeat(121) } },
    { type: 'spells', requestId: 'b16', input: { action: 'forge', threadId: 't1', focus: '', previous: null } },
    { type: 'spells', requestId: 'b17', input: { action: 'forge', threadId: 't1', focus: 'bad\0focus' } },
    { type: 'spells', requestId: 'b18', input: { action: 'unknown' } },
  ]) {
    const reply = store.handle(badReq)
    assert.equal(reply.ok, false, `expected reject for ${badReq.requestId}`)
    assert.equal(reply.requestId, badReq.requestId)
  }
  assert.throws(() => validateSpellInput(Object.create(baseSpell()), DESKTOP.work))
  assert.equal(store.handle({ type: 'snapshot', requestId: 'snap-after-bad' }).state.revision, revClean)

  // A valid forge request for an unknown thread fails without exposing internals.
  const forgeReply = await store.handle({
    type: 'spells',
    requestId: 'forge-1',
    input: { action: 'forge', threadId: 't1', focus: '🐟'.repeat(256), previous: 'a'.repeat(120) },
  })
  assert.equal(forgeReply.requestId, 'forge-1')
  assert.equal(forgeReply.ok, false)
  assert.doesNotMatch(forgeReply.error, /ERR_MODULE_NOT_FOUND|spell-forge|file:\/\//i)

  // Enforce active maxEntries cap (100) and bounded deleted tombstones (<= 100).
  const initialCount = callSpells(store, { action: 'list' }).data.spells.length
  let lastSaved
  for (let i = initialCount; i < SPELL_LIMITS.maxEntries; i++) {
    lastSaved = callSpells(store, {
      action: 'save',
      spell: baseSpell({ cmd: `sp-${i}`, hint: `文案${i}`, body: `正文${i}` }),
    }).data.spells[0]
  }
  callSpells(store, { action: 'save', spell: baseSpell({ cmd: 'overflow', hint: '溢出', body: '超限' }) }, false)
  const freed = callSpells(store, { action: 'forget', id: lastSaved.id, revision: lastSaved.revision })
  callSpells(store, { action: 'save', spell: baseSpell({ cmd: 'overflow', hint: '刚好', body: '补位' }) })
  // Restore fails when active list is already back at maxEntries.
  callSpells(store, { action: 'restore', id: freed.data.undo.id, revision: freed.data.undo.revision }, false)

  // Repeated forget prunes tombstones so deleted rows never grow unbounded.
  const slot = callSpells(store, { action: 'list' }).data.spells[0]
  callSpells(store, { action: 'forget', id: slot.id, revision: slot.revision })
  let earliestUndo = null
  for (let i = 0; i < SPELL_LIMITS.maxEntries + 5; i++) {
    const saved = callSpells(store, {
      action: 'save',
      spell: baseSpell({ cmd: `tmp-${i}`, hint: `临时${i}`, body: `内容${i}` }),
    }).data.spells[0]
    const removed = callSpells(store, { action: 'forget', id: saved.id, revision: saved.revision })
    if (!earliestUndo) earliestUndo = removed.data.undo
  }
  const dbCheck = new DatabaseSync(dbPath, { readOnly: true })
  const deletedCount = dbCheck.prepare('SELECT count(*) AS n FROM spell WHERE deleted=1').get().n
  dbCheck.close()
  assert.ok(deletedCount <= SPELL_LIMITS.maxEntries, `deleted rows exceeded cap: ${deletedCount}`)
  callSpells(store, { action: 'restore', id: earliestUndo.id, revision: earliestUndo.revision }, false)

  // DB write failure rolls back cleanly without leaking SQL internals.
  const extFail = new DatabaseSync(dbPath)
  extFail.exec("CREATE TRIGGER block_spell_insert BEFORE INSERT ON spell BEGIN SELECT RAISE(ABORT, 'secret sql failure'); END;")
  extFail.close()
  const revBeforeFail = store.handle({ type: 'snapshot', requestId: 'snap-fail-before' }).state.revision
  const failReply = callSpells(store, {
    action: 'save',
    spell: baseSpell({ cmd: 'blocked', hint: '阻止', body: '写入失败测试' }),
  }, false)
  assert.doesNotMatch(failReply.error, /secret|sql|trigger/i)
  assert.equal(store.handle({ type: 'snapshot', requestId: 'snap-fail-after' }).state.revision, revBeforeFail)
  const extDrop = new DatabaseSync(dbPath)
  extDrop.exec('DROP TRIGGER block_spell_insert')
  extDrop.close()
})

test('属性回归：编辑、同名复用、遗忘撤销与回滚后菜单始终等于已提交版本的投影', t => {
  const { db, close, transaction } = openDatabase(makeTempDir(t))
  t.after(close)
  const book = createSpellbook({ db, limits: DESKTOP.work })
  const rand = makeRng(0x5eedcafe)
  const pick = items => items[Math.floor(rand() * items.length)]
  const active = new Map(), deleted = new Map()
  let revision = 0
  for (let step = 0; step < 320; step++) {
    const op = pick(['create', 'edit', 'forget', 'restore'])
    const row = op === 'create' ? null : pick([...(op === 'restore' ? deleted : active).values()])
    const action = row && (op === 'forget' || op === 'restore') ? op : 'save'
    const spell = action === 'save' ? baseSpell({ cmd: 'case-' + Math.floor(rand() * 8), hint: '回合 ' + step }) : row
    const stale = row && row.revision > 1 && rand() < 0.2
    const conflict = action !== 'forget' && [...active.values()].some(r => r.cmd === spell.cmd && r.id !== row?.id)
    const input = { action }
    if (action === 'save') input.spell = spell
    if (row) Object.assign(input, { id: row.id, revision: row.revision - Number(stale) })
    validateSpellInput(input, DESKTOP.work)
    const write = () => book.handle(input)
    if (stale || conflict) {
      assert.throws(() => transaction(write), /更新|过期|已有|占用/)
    } else if (rand() < 0.15) {
      assert.throws(() => transaction(() => {
        const pending = write()
        assert.deepEqual(book.menu(), pending.spells.map(({ cmd, hint }) => ({ cmd, hint })))
        throw new Error('forced rollback')
      }), /forced rollback/)
    } else {
      const result = transaction(write)
      const id = row?.id ?? result.spells[0].id
      revision++
      if (action === 'forget') {
        assert.deepEqual(result.undo, { id, revision })
        active.delete(id)
        deleted.set(id, { ...row, revision })
      } else {
        deleted.delete(id)
        active.set(id, { ...spell, id, revision, uses: 0 })
      }
    }
    const expected = [...active.values()].sort((a, b) => b.revision - a.revision)
    assert.deepEqual(book.list().spells.map(r => ({ ...r })), expected, 'step ' + step)
    assert.deepEqual(book.menu(), expected.map(({ cmd, hint }) => ({ cmd, hint })), 'step ' + step)
  }
})
