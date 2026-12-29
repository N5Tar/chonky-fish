import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import '../../../../core/modules/memory/tests/run-work-topics.mjs'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.js'
import { openDatabase } from '../database.js'
import { openWorkspace } from '../store.js'
import { createMemories } from '../memories/index.js'
import { companionWorkSearch, searchWorkEpisodes } from '../memories/companion-read.js'
import { memoryPage } from '../memories/algorithms/memory-page.js'
import { consumeEpisodeEvent } from '../../../shared/adapters/memory/episode-events.js'
import { createEpisodeTurn } from '../../modules/episode-memory.js'
import { projectResidentId } from '../../../shared/storage/memory/resident.js'
import { episodePaths, residentPaths } from '../../../shared/resources/episodes.js'
import { encodeDraft, isNativeCommand } from '../algorithms/composer.js'
import { defaults } from '../algorithms/provider-settings.js'

const fact = (place = '墨绿') => ({ topic: '徽标', action: '选色', person: '', place: '', date: '', body: '徽标采用' + place })
const query = { subject: '徽标' }

function temp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-episode-work-')))
  const remove = () => rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  const directory = join(root, 'desktop')
  mkdirSync(directory, { mode: 0o700 })
  return { root, directory, remove }
}

function fixture(t, generate, push) {
  const { directory, remove } = temp()
  const database = openDatabase(directory)
  const { db } = database
  const home = join(directory, DESKTOP.files.workDirectory)
  const textGeneration = { runPrompt: generate || (() => assert.fail('unexpected automatic extraction')) }
  let enabled = true
  const build = () => createMemories({ ...database, directory, textGeneration, enabled: () => enabled, push })
  let service = build()
  t.after(async () => { await service.close(); database.close(); remove() })
  for (const id of ['one', 'two']) {
    db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(id, 'Project ' + id, join(directory, id), id, id)
  }
  for (const [id, project] of [['a', 'one'], ['b', 'one'], ['c', 'two']]) {
    db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES(?,?,?,?,?)').run(id, project, 'codex', '', new Date().toISOString())
  }
  const open = []
  function settle() { for (const finish of open.splice(0)) finish(true) }
  const turn = (threadId, text, options = {}) => {
    const turnId = randomUUID(), id = randomUUID(), now = new Date().toISOString()
    db.prepare("INSERT INTO turn(id,threadId,inputId,status,error,updatedAt,startedAt,provider,instanceId,selectedModel) VALUES(?,?,?,?,'',?,?,?,?,?)")
      .run(turnId, threadId, randomUUID(), options.status ?? 'completed', now, now,
        options.provider ?? 'codex', options.instanceId ?? null, 'selected-model')
    if (!options.wake) db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,'user','',?,'completed')")
      .run(id, threadId, turnId, text)
    if (options.historical) return
    db.prepare('UPDATE thread SET provider=?,instanceId=?,model=? WHERE id=?')
      .run(options.provider ?? 'codex', options.instanceId ?? null, options.model ?? 'selected-model', threadId)
    service.onTurnStart(threadId)
    if (isNativeCommand(text)) return
    const session = service.beginTurn({ threadId, turnId, signal: options.signal ?? new AbortController().signal })
    if (!session) return
    function steer(text) {
      const row = { id: randomUUID(), text }
      db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status,steeredAt) VALUES(?,?,?,'user','',?,'completed',?)")
        .run(row.id, threadId, turnId, row.text, now)
      session.input(row)
    }
    if (options.steer) steer(options.steer)
    const replyIds = []
    function reply(part) {
      const replyId = randomUUID()
      db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status,phase) VALUES(?,?,?,'assistant','',?,?,?)")
        .run(replyId, threadId, turnId, part, replyIds.length ? 'continuation' : 'start', replyIds.length ? null : 'final_answer')
      replyIds.push(replyId)
    }
    for (const part of options.reply ?? []) reply(part)
    if (options.live) Object.assign(options.live, { steer, reply, resident: session.resident })
    const finish = completed => {
      session.end(completed, replyIds)
      service.onTurnSettled(threadId)
    }
    if (options.status === 'failed') finish(false)
    else open.push(finish)
    return session.command
  }
  const compact = (threadId = 'a') => {
    settle()
    service.onCompaction({ threadId })
  }
  return {
    db, transaction: database.transaction, directory, turn, compact, settle, get service() { return service },
    async restart() { settle(); await service.close(); service = build() },
    paths(threadId) {
      const { id } = db.prepare('SELECT id FROM episodeStream WHERE threadId=?').get(threadId)
      return episodePaths({ paths: { home }, work: true }, id)
    },
    companion: companionWorkSearch(directory, { enabled: () => enabled })(),
    setEnabled(value) { enabled = value },
  }
}

test('查看记忆按 IPC 字节续读，常规库一次读完，跨批记录顺序稳定', () => {
  const source = { projectId: 'one', project: '图标', threadId: 'a', thread: '初稿', index: 0 }
  const rows = Array.from({ length: 202 }, (_, i) => ({
    ownerId: 'a'.repeat(32), source,
    record: { ...fact('金'.repeat(500)), id: i.toString(16).padStart(32, '0'), date: null,
      sourceRole: 'assistant', kind: 'result', confirmation: '就按这个方案' },
  }))
  const all = memoryPage(rows, 0, DESKTOP.work.maxResponseBytes - DESKTOP.work.maxRequestBytes)
  assert.equal(all.items.length, rows.length)
  assert.equal(all.items[0].confirmation, '就按这个方案')
  assert.equal(all.nextOffset, null)
  const budget = 2048
  const first = memoryPage(rows.toReversed(), 0, budget)
  assert.equal(first.nextOffset, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= budget)
  const second = memoryPage(rows, first.nextOffset, DESKTOP.work.maxResponseBytes - DESKTOP.work.maxRequestBytes)
  assert.deepEqual([...first.items, ...second.items], all.items)
  assert.equal(second.nextOffset, null)
})

test('查看记忆只投影各项目已保存记录，删除、暂停和撤权后不可读', async t => {
  const f = fixture(t)
  for (const [thread, color] of [['a', '蓝'], ['b', '紫'], ['c', '黄']]) {
    assert.ok((await f.turn(thread, '对话原文，' + fact(color).body)('memory_write', fact(color))).ok)
    f.settle()
  }
  f.db.exec(`UPDATE thread SET title='方案', updatedAt='now', draft='未发送草稿'`)
  const list = options => f.service.handle({ action: 'list', ...options })
  for (const offset of [-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => list({ offset }))
  assert.throws(() => list({ projectId: 'one' }))
  const { items, nextOffset } = await list()
  assert.equal(nextOffset, null)
  assert.deepEqual(items.map(row => row.threadId), ['a', 'b', 'c'])
  assert.deepEqual(items[2], {
    ...fact('黄'), zone: 'episodes', id: items[2].id, date: null, sourceRole: 'user', projectId: 'two', project: 'Project two',
    threadId: 'c', thread: '方案',
  })
  assert.deepEqual(await list({ offset: 2 }), { items: items.slice(2), nextOffset: null })
  // The files still exist before cleanup. Only currently authorized streams may be returned.
  f.db.exec(`DELETE FROM thread WHERE id='b'`)
  assert.deepEqual(await list(), { items: [items[0], items[2]], nextOffset: null })
  const pending = list()
  f.setEnabled(false)
  await assert.rejects(pending)
  assert.throws(() => list())
  f.setEnabled(true)
  f.service.handle({ action: 'setSettings', useMemories: false })
  assert.throws(() => list())
  f.service.handle({ action: 'setSettings', useMemories: true })
  await f.service.handle({ action: 'reset' })
  assert.deepEqual(await list(), { items: [], nextOffset: null })
})

test('工作库在检索期间持续提交，工作台和桌宠仍能读取同一条授权记忆', async t => {
  const f = fixture(t)
  assert.ok((await f.turn('a', '徽标采用墨绿')('memory_write', fact())).ok)
  f.settle()
  let commits = 0
  const timer = setInterval(() => {
    f.transaction(() => { commits++ })
  }, 40)
  try {
    const [hit] = await searchWorkEpisodes(f.directory, query, 'one')
    assert.equal(hit.body, fact().body)
    assert.equal((await f.companion('徽标'))[0].excerpt, fact().body)
    assert.ok(commits > 0)
  } finally { clearInterval(timer) }
})

test('检索不能读取有额外硬链接的工作库', async t => {
  const f = fixture(t)
  const file = join(f.directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  linkSync(file, join(f.directory, 'linked-db'))
  await assert.rejects(searchWorkEpisodes(f.directory, query, 'one'))
})

test('项目内跨会话读改，桌宠跨项目只读，重启、关闭、清空都不混淆来源', async t => {
  const f = fixture(t)
  assert.equal(f.service.status().useMemories, true)
  const write = f.turn('a', '以后请参考这条偏好，徽标采用墨绿')
  assert.equal((await write('memory_write', fact())).ok, true)
  assert.equal(f.service.status().count, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM episodeInput').get().n, 0)
  const paths = f.paths('a')
  assert.match(readdirSync(paths.records)[0], /选色-徽标-/)
  assert.equal(existsSync(join(f.directory, DESKTOP.files.workDirectory, DESKTOP.files.workMemories)), false)
  await f.restart()
  const other = f.turn('c', '看看徽标怎么设计')
  assert.deepEqual(await other('memory_search', query), [])
  const shared = f.turn('b', '修正一下，徽标采用深紫')
  const [record] = await shared('memory_search', query)
  assert.equal(record.body, fact().body)
  assert.equal(record.project, 'Project one')
  assert.equal(record.ownerId, undefined)
  assert.equal(record.generation, undefined)
  assert.equal((await other('memory_forget', { id: record.id, revision: 1, quote: '徽标' })).ok, false)
  assert.equal((await shared('memory_update', { id: record.id, revision: 1, ...fact('深紫') })).ok, true)
  const [hit] = await f.companion('徽标')
  assert.equal(hit.source, 'workbench')
  assert.equal(hit.excerpt, '徽标采用深紫')
  assert.equal(hit.id, undefined)
  assert.equal(hit.revision, undefined)
  assert.equal(hit.ownerId, undefined)
  assert.equal(f.service.handle({ action: 'setSettings', useMemories: false }).useMemories, false)
  assert.equal(f.turn('b', '看看徽标'), undefined)
  assert.deepEqual(await f.companion('徽标'), [])
  f.service.handle({ action: 'setSettings', useMemories: true })
  assert.equal((await shared('memory_search', query)).error, 'EPISODE_DISABLED')
  const later = f.turn('b', '清理徽标')
  const [next] = await later('memory_search', query)
  f.db.prepare("DELETE FROM thread WHERE id='a'").run()
  await f.service.cleanupDetached()
  assert.equal((await later('memory_forget', { id: next.id, revision: next.revision, quote: '清理徽标' })).error, 'EPISODE_DISABLED')
  assert.deepEqual(await f.companion('徽标'), [])
  assert.deepEqual(readdirSync(paths.records), [])
  assert.deepEqual(await f.turn('b', '查一下')('memory_search', query), [])
  assert.equal((await f.turn('c', '徽标采用金色')('memory_write', fact('金色'))).ok, true)
  const second = f.paths('c')
  assert.notEqual(second.root, paths.root)
  const before = f.db.prepare('SELECT count(*) n FROM message').get().n
  const status = await f.service.handle({ action: 'reset' })
  assert.equal(status.count, 0)
  assert.equal(status.hasPending, false)
  assert.equal(f.db.prepare('SELECT count(*) n FROM message').get().n, before)
  assert.deepEqual(readdirSync(second.records), [])
  assert.equal((await shared('memory_search', query)).ok, false)
})

test('重置时一个会话的状态文件无法解析，其他会话仍清理，修复后可重试', async t => {
  const f = fixture(t)
  for (const thread of ['a', 'b']) assert.ok((await f.turn(thread, fact().body)('memory_write', fact())).ok)
  f.settle()
  const a = f.paths('a'), b = f.paths('b')
  const original = readFileSync(a.control)
  writeFileSync(a.control, 'invalid')
  const status = await f.service.handle({ action: 'reset' })
  assert.equal(status.lastError, 'cleanup')
  assert.equal(status.useMemories, true)
  assert.equal(status.count, 0)
  assert.deepEqual(readdirSync(b.records), [])
  assert.equal(f.db.prepare('SELECT count(*) n FROM episodeStream').get().n, 1)
  writeFileSync(a.control, original)
  assert.equal((await f.service.handle({ action: 'reset' })).lastError, '')
  assert.deepEqual(readdirSync(a.records), [])
})

test('删除会话后推送异步清理失败，重试成功后清除提示并保持全局暂停', async t => {
  const updates = []
  const f = fixture(t, undefined, () => updates.push(f.service.status().lastError))
  assert.ok((await f.turn('a', fact().body)('memory_write', fact())).ok)
  f.settle()
  const { control } = f.paths('a')
  const original = readFileSync(control)
  writeFileSync(control, 'invalid')
  updates.length = 0
  f.db.prepare("DELETE FROM thread WHERE id='a'").run()
  await f.service.cleanupDetached()
  assert.deepEqual(updates, ['cleanup'])
  f.service.handle({ action: 'setSettings', useMemories: false })
  writeFileSync(control, original)
  const status = await f.service.handle({ action: 'reset' })
  assert.equal(status.useMemories, false)
  assert.equal(status.lastError, '')
  assert.deepEqual(updates, ['cleanup', ''])
})

test('自动续跑没有用户输入时可查不可写，收到插话后可以跳过或保存原话', async t => {
  const f = fixture(t)
  const automatic = f.turn('a', '后台结果', { wake: true })
  assert.deepEqual(await automatic('memory_search', query), [])
  assert.equal((await automatic('memory_write', fact())).error, 'EPISODE_QUOTE')
  f.settle()
  assert.equal(f.db.prepare('SELECT count(*) n FROM episodeStream').get().n, 0)
  const skip = f.turn('a', '后台结果', { wake: true, steer: '这句不保存' })
  assert.ok((await skip('memory_skip', {})).ok)
  f.settle()
  const save = f.turn('a', '后台结果', { wake: true, steer: '请记住徽标采用墨绿' })
  assert.equal((await save('memory_write', { ...fact(), body: '后台结果' })).error, 'EPISODE_QUOTE')
  assert.ok((await save('memory_write', fact())).ok)
  f.settle()
  assert.equal(f.service.status().count, 1)
  assert.equal(f.service.status().hasPending, false)
  assert.equal((await save('memory_search', query)).error, 'EPISODE_DISABLED')
})

test('仅引用时保留查询且不能把引用写成用户原话，附件后可按已送达插话保存', async t => {
  const f = fixture(t)
  const citation = encodeDraft('\uFFFC', [], null, [{ offset: 0, citation: {
    version: 1, messageId: 'reference', threadId: 'a', text: fact().body, prefix: '', suffix: '', start: 0, end: 6,
  } }])
  const only = f.turn('a', citation)
  assert.deepEqual(await only('memory_search', query), [])
  assert.equal((await only('memory_write', fact())).error, 'EPISODE_QUOTE')
  f.settle()
  assert.equal(f.service.status().hasPending, false)
  const image = encodeDraft('', [{ kind: 'image', path: '/tmp/photo.png' }])
  const send = f.turn('a', image, { steer: '/api 是默认前缀，请记住' })
  assert.ok((await send('memory_write', { topic: '/api', action: '配置', body: '/api 是默认前缀' })).ok)
  const [hit] = await send('memory_search', { subject: '/api' })
  assert.equal(hit.sourceRole, 'user')
  assert.equal(hit.body, '/api 是默认前缀')
  f.settle()
  assert.equal(f.service.status().hasPending, false)
})

test('工具与输入形式无关，已处理的用户消息及回复复述不再参与自动整理', async t => {
  const f = fixture(t)
  const image = encodeDraft('', [{ kind: 'image', path: '/tmp/photo.png' }])
  const first = f.turn('a', image, { steer: '徽标采用墨绿', reply: ['好的，徽标采用墨绿'] })
  assert.ok((await first('memory_skip', {})).ok)
  f.settle()
  const second = f.turn('a', '/api 是服务前缀', { steer: image })
  assert.deepEqual(await second('memory_search', query), [])
  assert.ok((await second('memory_skip', {})).ok)
  f.settle()
  f.turn('a', '徽标采用浅黄', { reply: ['徽标采用浅黄'] })
  f.settle()
  const skip = f.turn('a', '上一条不用记', { reply: ['好的。'] })
  assert.ok((await skip('memory_skip', { quote: '徽标采用浅黄' })).ok)
  f.settle()
  assert.equal(f.service.status().hasPending, false)
})

test('同轮跳过后继续插话，后续消息保留最终答复。跳过上一条用户消息也不移除独立答复', async t => {
  const batches = []
  const f = fixture(t, async (_, prompt) => {
    batches.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(m => m.text))
    return '{"events":[]}'
  })
  const live = {}
  const first = f.turn('a', '这句话跳过', { live })
  assert.ok((await first('memory_skip', {})).ok)
  live.steer('给我两个存储方案')
  const reply = '方案 A 用本地，方案 B 用共享目录'
  live.reply(reply)
  f.settle()
  assert.equal(f.service.status().pendingCount, 2)
  f.turn('a', '就用方案 B')
  f.settle()
  f.turn('a', '再查一下进度', { reply: ['已完成存储迁移。'] })
  f.settle()
  const skip = f.turn('a', '上一条问题不要记')
  assert.ok((await skip('memory_skip', { quote: '再查一下进度', sourceRole: 'user' })).ok)
  f.compact()
  await f.service.idle()
  assert.deepEqual(batches, [['给我两个存储方案', reply, '就用方案 B', '已完成存储迁移。']])
})

test('同一段原话出现在多位发言者时，显式选择来源且不允许冒用助手身份', async t => {
  const f = fixture(t)
  f.turn('a', '徽标采用墨绿还是白色？', { reply: ['建议徽标采用墨绿'] })
  f.settle()
  const save = f.turn('a', '记住你建议的徽标采用墨绿')
  assert.equal((await save('memory_write', { ...fact(), sourceRole: 'system' })).error, 'INVALID_ARGUMENTS')
  assert.ok((await save('memory_write', { ...fact(), sourceRole: 'assistant' })).ok)
  assert.equal((await save('memory_search', query))[0].sourceRole, 'assistant')
  f.settle()
  const wrong = f.turn('a', '徽标采用墨绿')
  assert.equal((await wrong('memory_write', { ...fact(), sourceRole: 'assistant' })).error, 'EPISODE_QUOTE')
  f.settle()
  f.turn('b', '徽标采用浅黄还是白色？', { reply: ['建议徽标采用浅黄'] })
  f.settle()
  const previous = f.turn('b', '记住上一条建议')
  assert.ok((await previous('memory_write', fact('浅黄'))).ok)
  assert.equal((await previous('memory_search', { subject: '浅黄' }))[0].sourceRole, 'assistant')
})

for (const trigger of ['压缩', '闲置']) test(trigger + '自动整理读取原始顺序和发言者，保存方案与确认依据，重启后可检索', async t => {
  if (trigger === '闲置') t.mock.timers.enable({ apis: ['setTimeout'] })
  const batches = []
  const f = fixture(t, async (_, prompt) => {
    batches.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(({ role, text }) => [role, text]))
    return JSON.stringify({ events: [{ line: 1, ...fact() }, { line: 2, topic: '日志存储', action: '选择', body: '方案 B 放在共享目录',
      confirmationLine: 3, confirmation: '就按第二个方案执行' }] })
  })
  f.turn('a', '请给我两个日志存储方案', { reply: ['方案 A 放在本地，', '方案 B 放在共享目录'] })
  f.settle()
  f.turn('a', '就按第二个方案执行', { reply: ['已选择共享目录'] })
  if (trigger === '压缩') f.compact()
  else {
    f.settle()
    t.mock.timers.tick(idleMs)
    t.mock.timers.reset()
  }
  await f.service.idle()
  assert.deepEqual(batches, [[['user', '请给我两个日志存储方案'], ['assistant', '方案 A 放在本地，方案 B 放在共享目录'],
    ['user', '就按第二个方案执行'], ['assistant', '已选择共享目录']]])
  assert.equal(f.service.status().lastError, '')
  assert.equal(f.service.status().hasPending, false)
  await f.restart()
  const [hit] = await f.turn('b', '日志放在哪')('memory_search', { subject: '共享目录' })
  assert.equal(hit.sourceRole, 'assistant')
  assert.equal(hit.confirmation, '就按第二个方案执行')
  assert.equal(hit.body, '方案 B 放在共享目录')
  const [excerpt] = await f.companion('共享目录')
  assert.equal(excerpt.sourceRole, 'assistant')
  assert.equal(excerpt.confirmed, true)
  assert.equal(excerpt.confirmation, undefined)
})

test('明确要求可保存上一条完整答复，保留助手归属，不能跨会话或引用过程消息', async t => {
  const f = fixture(t)
  f.turn('a', '建议一种配色', { reply: ['徽标采', '用墨绿'] })
  f.settle()
  assert.equal((await f.turn('b', '记下这个答复')('memory_write', fact())).error, 'EPISODE_QUOTE')
  const write = f.turn('a', '记下上一条回复中的配色方案')
  assert.ok((await write('memory_write', fact())).ok)
  const [hit] = await write('memory_search', query)
  assert.equal(hit.sourceRole, 'assistant')
  assert.equal(hit.confirmation, undefined)
  f.settle()
  assert.equal(f.db.prepare("SELECT count(*) n FROM episodeInput i JOIN message m ON m.id=i.messageId WHERE m.role='assistant'").get().n, 0)
})

test('压缩时异步提取已完成消息，重试幂等，排除历史、引用、凭据、显式跳过、失败轮次和系统通知', async t => {
  const batches = []
  const f = fixture(t, async (name, prompt, options) => {
    assert.equal(name, 'memory')
    assert.deepEqual(Object.keys(options).sort(), ['projectId', 'signal'])
    assert.equal(options.projectId, 'one')
    const { messages } = JSON.parse(prompt.split('\n').at(-1))
    batches.push(messages.map(row => row.text))
    if (batches.length === 1) throw new Error('provider offline')
    return JSON.stringify({ events: [{ line: 1, ...fact() }] })
  })
  f.turn('a', '升级前的聊天', { historical: true })
  const failed = f.turn('a', '执行失败', { status: 'failed' })
  assert.equal((await failed('memory_search', query)).error, 'EPISODE_DISABLED')
  assert.equal(f.service.status().hasPending, false)
  f.turn('a', '后台结果', { wake: true })
  assert.equal(f.turn('a', '/compact'), undefined)
  const pathInput = f.turn('a', '/var/log/app 目录的保留策略需要确认')
  assert.equal((await pathInput('memory_skip', {})).ok, true)
  const skip = f.turn('a', '这条就不要保存了')
  assert.equal((await skip('memory_skip', {})).ok, true)
  f.turn('a', 'API_KEY=fixture-secret')
  f.turn('a', encodeDraft('徽标采用墨绿\uFFFC', [], null, [{ offset: 6, citation: {
    version: 1, messageId: 'reference', threadId: 'a', text: '引用的模型回复', prefix: '', suffix: '', start: 0, end: 7,
  } }]))
  f.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status,phase) SELECT ?,'a',id,'assistant','','中途说明','start','commentary' FROM turn LIMIT 1")
    .run(randomUUID())
  assert.deepEqual(batches, [])
  assert.equal(f.compact(), undefined)
  assert.deepEqual(batches, [])
  await f.service.idle()
  assert.equal(f.service.status().lastError, 'extraction')
  assert.equal(f.service.status().failureReason, 'model')
  await f.restart()
  assert.equal(f.service.status().failureReason, 'model')
  f.compact()
  f.compact()
  await f.service.idle()
  assert.deepEqual(batches, [['徽标采用墨绿'], ['徽标采用墨绿']])
  assert.equal(f.service.status().count, 1)
  assert.equal(f.service.status().lastError, '')
  assert.equal(f.service.status().hasPending, false)
  const dir = f.paths('a').records
  assert.doesNotMatch(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'), /fixture-secret|中途说明|聊天|后台结果/)
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('memoryStage1','memoryJob')").get().n, 0)
})

const idleMs = DESKTOP.work.memories.idleDelayMs

test('跨会话串行整理，任一前台轮抢占，全部结束后恢复原请求，新消息仍等待五分钟', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = [], entered = Promise.withResolvers(), finish = Promise.withResolvers()
  const f = fixture(t, async (_, prompt, { signal }) => {
    calls.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(m => m.text))
    if (calls.length === 1) { entered.resolve(signal); await finish.promise }
    return '{"events":[]}'
  })
  f.turn('a', '甲原话')
  f.turn('b', '乙原话')
  f.settle()
  f.compact('a')
  f.compact('a')
  f.compact('b')
  const signal = await entered.promise
  f.turn('c', '/help', { status: 'running' })
  assert.ok(signal.aborted)
  f.turn('a', '甲新消息', { status: 'running' })
  finish.resolve()
  await f.service.idle()
  f.db.exec("UPDATE turn SET status='completed' WHERE threadId='c'")
  f.service.onTurnSettled('c')
  await f.service.idle()
  assert.deepEqual(calls, [['甲原话']])
  f.db.exec("UPDATE turn SET status='completed' WHERE threadId='a'")
  f.settle()
  await f.service.idle()
  assert.deepEqual(calls, [['甲原话'], ['甲原话'], ['乙原话']])
  t.mock.timers.tick(idleMs - 1)
  await f.service.idle()
  assert.equal(calls.length, 3)
  t.mock.timers.tick(1)
  await f.service.idle()
  assert.deepEqual(calls.slice(3), [['甲新消息']])
  assert.equal(f.service.status().hasPending, false)
})

test('压缩未结束时闲置到期，补处理新到期的原话且不重复提取旧批次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = [], entered = Promise.withResolvers(), finish = Promise.withResolvers()
  const f = fixture(t, async (_, prompt) => {
    calls.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(m => m.text))
    if (calls.length === 1) { entered.resolve(); await finish.promise }
    return '{"events":[]}'
  })
  f.turn('a', '上轮消息')
  f.settle()
  f.turn('a', '本轮消息')
  f.service.onCompaction({ threadId: 'a' })
  f.settle()
  await entered.promise
  t.mock.timers.tick(idleMs)
  finish.resolve()
  await f.service.idle()
  assert.deepEqual(calls, [['上轮消息'], ['本轮消息']])
  assert.equal(f.service.status().hasPending, false)
})

test('压缩不越过本会话未完成的后台轮，其他会话可先整理，后台结算后按原顺序处理', async t => {
  const calls = []
  const f = fixture(t, async (_, prompt) => {
    calls.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(m => m.text))
    return '{"events":[]}'
  })
  f.turn('a', '后台原话', { status: 'background' })
  f.turn('a', '后来原话')
  f.turn('b', '另一会话')
  f.compact()
  f.compact('b')
  await f.service.idle()
  assert.deepEqual(calls, [['另一会话']])
  f.db.exec("UPDATE turn SET status='completed' WHERE status='background'")
  f.service.onTurnSettled('a')
  await f.service.idle()
  assert.deepEqual(calls, [['另一会话'], ['后台原话', '后来原话']])
  assert.equal(f.service.status().hasPending, false)
})

test('闲置按会话计时，新一轮重置五分钟，压缩和闲置共享进度，跨会话能查回', async t => {
  assert.equal(idleMs, 300_000)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const batches = []
  const f = fixture(t, async (_, prompt, options) => {
    assert.deepEqual(Object.keys(options).sort(), ['projectId', 'signal'])
    batches.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(m => m.text))
    return JSON.stringify({ events: [{ line: 1, ...fact() }] })
  })
  f.turn('a', '徽标采用墨绿')
  f.settle()
  t.mock.timers.tick(idleMs - 1)
  const skip = f.turn('a', '不要保存本句')
  await skip('memory_skip', {})
  t.mock.timers.tick(idleMs)
  await f.service.idle()
  assert.deepEqual(batches, [])
  f.settle()
  t.mock.timers.tick(idleMs - 1)
  await f.service.idle()
  assert.deepEqual(batches, [])
  t.mock.timers.tick(1)
  await f.service.idle()
  assert.deepEqual(batches, [['徽标采用墨绿']])
  assert.equal(f.service.status().hasPending, false)
  f.compact()
  await f.service.idle()
  assert.equal(batches.length, 1)
  const [hit] = await f.turn('b', '徽标用什么颜色')('memory_search', query)
  assert.equal(hit.body, fact().body)
})

test('重启和重新启用保留剩余等待时间，整理请求不携带会话的模型选择', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const calls = []
  const f = fixture(t, async (_, prompt, options) => {
    assert.deepEqual(Object.keys(options).sort(), ['projectId', 'signal'])
    calls.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(m => m.text))
    return '{"events":[]}'
  })
  f.turn('a', '早期输入', { provider: 'grok' })
  f.turn('a', '周报改到周四', { instanceId: 'codex.work', model: 'old-model' })
  f.turn('a', '徽标采用墨绿', { provider: 'agy', instanceId: 'agy.team' })
  f.settle()
  t.mock.timers.tick(60_000)
  await f.restart()
  t.mock.timers.tick(idleMs - 60_001)
  await f.service.idle()
  assert.equal(calls.length, 0)
  f.service.handle({ action: 'setSettings', useMemories: false })
  t.mock.timers.tick(idleMs)
  await f.service.idle()
  assert.equal(calls.length, 0)
  f.db.exec("UPDATE thread SET model='current-model' WHERE id='a'")
  f.service.handle({ action: 'setSettings', useMemories: true })
  t.mock.timers.tick(1)
  await f.service.idle()
  assert.deepEqual(calls, [['早期输入', '周报改到周四', '徽标采用墨绿']])
  assert.equal(f.service.status().lastError, '')
  assert.equal(f.service.status().hasPending, false)
})

test('全局暂停记忆时，中止已提交给存储进程的跨会话更正', async t => {
  const f = fixture(t)
  const saved = await f.turn('a', '徽标采用墨绿')('memory_write', fact())
  assert.ok(saved.ok)
  f.settle()
  const change = f.turn('b', '徽标采用浅黄')
  const [hit] = await change('memory_search', query)
  const updating = change('memory_update', { id: hit.id, revision: hit.revision, ...fact('浅黄') })
  f.service.handle({ action: 'setSettings', useMemories: false })
  assert.equal((await updating).error, 'EPISODE_DISABLED')
  assert.deepEqual(await f.companion('徽标'), [])
  f.service.handle({ action: 'setSettings', useMemories: true })
  const [original] = await f.companion('徽标')
  assert.equal(original.excerpt, fact().body)
})

test('自动压缩让当前轮先处理上一条，已跳过或保存的消息不会再送模型', async t => {
  const calls = []
  const f = fixture(t, async (_, prompt) => { calls.push(prompt); return '{"events":[]}' })
  const compact = () => f.service.onCompaction({ threadId: 'a' })
  f.turn('a', '徽标采用墨绿')
  f.settle()
  const skip = f.turn('a', '不要记上一条')
  compact()
  assert.ok((await skip('memory_skip', { quote: '徽标采用墨绿' })).ok)
  f.settle()
  await f.service.idle()
  f.turn('a', '徽标采用浅黄')
  f.settle()
  const save = f.turn('a', '帮我保存上一条')
  const saving = save('memory_write', fact('浅黄'))
  compact()
  assert.ok((await saving).ok)
  f.settle()
  await f.service.idle()
  assert.equal(f.service.status().count, 1)
  assert.deepEqual(calls, [])
})

test('未成功结束的上一轮即使仍有来源引用也不能被引用保存', async t => {
  const f = fixture(t)
  f.turn('a', '徽标采用墨绿', { status: 'background' })
  f.settle()
  const save = f.turn('a', '帮我保存上一条')
  assert.equal((await save('memory_write', fact())).error, 'EPISODE_QUOTE')
  assert.equal(f.service.status().count, 0)
})

test('最终答复跨存储行和整理批次，重启后只处理未完成的尾段并移除所有分片引用', async t => {
  const batches = []
  const f = fixture(t, async (_, prompt) => {
    batches.push(JSON.parse(prompt.split('\n').at(-1)).messages.map(({ role, text }) => [role, text]))
    if (batches.length === 2) throw new Error('offline')
    return '{"events":[]}'
  })
  const first = '报告'.padEnd(EPISODES.batchChars, '甲')
  f.turn('a', '后台命令结果', { wake: true, reply: [first.slice(0, 80), first.slice(80) + '最终结论'] })
  f.compact()
  await f.service.idle()
  assert.equal(f.service.status().lastError, 'extraction')
  assert.equal(f.db.prepare('SELECT count(*) n FROM episodeInput').get().n, 2)
  await f.restart()
  f.compact()
  await f.service.idle()
  assert.deepEqual(batches, [[['assistant', first]], [['assistant', '最终结论']], [['assistant', '最终结论']]])
  assert.equal(f.db.prepare('SELECT count(*) n FROM episodeInput').get().n, 0)
  assert.equal(f.service.status().lastError, '')
})

test('整理结果格式连续两次错误时跳过该批，同次压缩继续保存后续原话', async t => {
  const first = '第一批'.padEnd(EPISODES.batchChars, '甲')
  const batches = []
  const f = fixture(t, async (_, prompt) => {
    const { messages } = JSON.parse(prompt.split('\n').at(-1))
    batches.push(messages.map(row => row.text))
    if (messages[0].text === first) return 'bad response'
    return JSON.stringify({ events: [{ line: 1, ...fact() }] })
  })
  f.turn('a', first + fact().body)
  f.compact()
  await f.service.idle()
  assert.deepEqual(batches, [[first], [first], [fact().body]])
  assert.equal(f.service.status().count, 1)
  assert.equal(f.service.status().hasPending, false)
  assert.equal(f.service.status().lastError, '')
})

test('整理候选均缺少原话依据时立即重试，只保存重试后有依据的记忆', async t => {
  let calls = 0
  const f = fixture(t, async () => {
    const candidate = ++calls === 1 ? fact('浅黄') : fact()
    return JSON.stringify({ events: [{ line: 1, ...candidate }] })
  })
  f.turn('a', fact().body)
  f.compact()
  await f.service.idle()
  assert.equal(calls, 2)
  assert.equal(f.service.status().count, 1)
  assert.equal(f.service.status().hasPending, false)
  assert.equal(f.service.status().failureReason, '')
  assert.equal((await f.companion('徽标'))[0].excerpt, fact().body)
})

test('跨模型保持原话顺序，分段失败后遗忘首段，重启和切换模型只重试剩余输入', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const calls = []
  const first = fact().body.padEnd(EPISODES.batchChars, '甲')
  const f = fixture(t, async (_, prompt, options) => {
    assert.deepEqual(Object.keys(options).sort(), ['projectId', 'signal'])
    const lines = JSON.parse(prompt.split('\n').at(-1)).messages.map(m => m.text)
    calls.push(lines)
    if (calls.length === 2) throw new Error('offline')
    return JSON.stringify({ events: lines.includes(first) ? [{ line: 1, ...fact() }] : [] })
  })
  f.turn('a', first + '尾段原话', { model: 'a' })
  f.turn('a', '后一条', { model: 'b' })
  f.compact()
  await f.service.idle()
  assert.deepEqual(calls, [[first], ['尾段原话', '后一条']])
  assert.equal(f.service.status().lastError, 'extraction')
  assert.equal(f.service.status().count, 1)
  const forget = f.turn('a', '忘记徽标颜色', { model: 'c' })
  const [hit] = await forget('memory_search', query)
  assert.ok((await forget('memory_forget', { id: hit.id, revision: hit.revision, quote: '忘记徽标颜色' })).ok)
  assert.equal(f.service.status().count, 0)
  await f.restart()
  t.mock.timers.tick(idleMs)
  await f.service.idle()
  assert.deepEqual(calls.slice(2), [['尾段原话', '后一条']])
  assert.equal(f.service.status().count, 0)
  assert.equal(f.service.status().lastError, '')
  assert.equal(f.service.status().hasPending, false)
  assert.deepEqual(await f.companion('徽标'), [])
})

test('未完成整理按会话提示，其他会话成功不掩盖失败，显式跳过最后一条后错误消失', async t => {
  const f = fixture(t, async (_, prompt) => {
    if (prompt.includes('失败原话')) throw new Error('offline')
    return '{"events":[]}'
  })
  f.turn('a', '失败原话')
  f.compact()
  await f.service.idle()
  assert.equal(f.service.status().lastError, 'extraction')
  f.turn('b', '另一会话')
  f.compact('b')
  await f.service.idle()
  assert.equal(f.service.status().lastError, 'extraction')
  assert.ok((await f.turn('a', '不要记上一条')('memory_skip', { quote: '失败原话' })).ok)
  assert.equal(f.service.status().hasPending, false)
  assert.equal(f.service.status().lastError, '')
  f.settle()
  f.turn('a', '新消息')
  f.settle()
  assert.equal(f.service.status().failureReason, '')
})

test('闲置提取时继续聊天会中止，撤权、清空与压缩抢先时没有迟到写入', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const entered = Promise.withResolvers(), finish = Promise.withResolvers()
  let calls = 0
  const f = fixture(t, async (_, prompt, { signal }) => {
    calls++
    if (calls === 1) { entered.resolve(signal); await finish.promise }
    return JSON.stringify({ events: [{ line: 1, ...fact() }] })
  })
  f.turn('a', '徽标采用墨绿')
  f.settle()
  t.mock.timers.tick(idleMs)
  const signal = await entered.promise
  const skip = f.turn('a', '上一条不要保存')
  assert.equal(signal.aborted, true)
  assert.ok((await skip('memory_skip', { quote: '徽标采用墨绿' })).ok)
  finish.resolve()
  await f.service.idle()
  assert.equal(f.service.status().count, 0)
  assert.equal(f.service.status().lastError, '')
  f.settle()
  f.turn('b', '徽标采用墨绿')
  f.turn('c', '徽标采用墨绿')
  f.settle()
  f.db.prepare("DELETE FROM thread WHERE id='c'").run()
  await f.service.cleanupDetached()
  t.mock.timers.tick(idleMs)
  f.compact('b')
  await f.service.idle()
  assert.equal(calls, 2)
  assert.equal(f.service.status().count, 1)
  f.turn('a', '徽标采用墨绿')
  f.settle()
  await f.service.handle({ action: 'reset' })
  t.mock.timers.tick(idleMs)
  await f.service.idle()
  assert.equal(calls, 2)
  assert.equal(f.service.status().count, 0)
})

test('Agent 可按上一条原话保存或跳过，不能跨会话、跳过来源、倒查旧对话或在压缩时重复写入', async t => {
  const f = fixture(t)
  f.turn('a', '徽标采用墨绿')
  f.settle()
  const other = f.turn('b', '把上一条存下来')
  const missing = await other('memory_write', fact())
  assert.equal(missing.error, 'EPISODE_QUOTE')
  assert.equal(missing.field, 'topic')
  assert.ok(missing.hint)
  const save = f.turn('a', '把上一条存下来')
  assert.equal((await save('memory_write', fact())).ok, true)
  f.settle()
  f.turn('a', '徽标采用浅黄')
  f.settle()
  const skip = f.turn('a', '刚才那条别存')
  assert.ok((await skip('memory_skip', { quote: '徽标采用浅黄' })).ok)
  f.settle()
  f.compact('a')
  await f.service.idle()
  assert.equal(f.service.status().lastError, '')
  assert.equal(f.service.status().count, 1)
  assert.equal(f.db.prepare("SELECT count(*) n FROM episodeInput i JOIN episodeStream s ON s.id=i.stream WHERE s.threadId='a'").get().n, 0)
  f.turn('a', '徽标采用浅黄', { historical: true })
  const again = f.turn('a', '帮我保留刚才那条')
  assert.equal((await again('memory_write', fact('浅黄'))).error, 'EPISODE_QUOTE')
})

test('压缩任务在重置、删除会话和中途撤权后不能回写，新输入继续使用新流', async t => {
  let started, finish
  const f = fixture(t, async (_, prompt, { signal }) => {
    started.resolve(signal)
    await finish.promise
    return JSON.stringify({ events: [{ line: 1, ...fact() }] })
  })
  for (const mode of ['reset', 'pause', 'delete']) {
    started = Promise.withResolvers()
    finish = Promise.withResolvers()
    f.turn('a', '徽标采用墨绿')
    f.compact()
    const signal = await started.promise
    const dir = f.paths('a').records
    if (mode === 'reset') f.service.handle({ action: 'reset' })
    if (mode === 'pause') f.service.handle({ action: 'setSettings', useMemories: false })
    if (mode === 'delete') {
      f.db.prepare("DELETE FROM thread WHERE id='a'").run()
      f.service.cleanupDetached()
    }
    assert.equal(signal.aborted, true)
    finish.resolve()
    await f.service.idle()
    assert.equal(f.service.status().count, 0)
    assert.deepEqual(readdirSync(dir), [])
    if (mode === 'pause') {
      await f.service.handle({ action: 'reset' })
      f.service.handle({ action: 'setSettings', useMemories: true })
    }
  }
})

test('工作区整理使用全局默认、标题或专用模型，切换配置保留队列，停用和重置由宿主管理', async t => {
  const { directory, root, remove } = temp()
  const project = join(root, 'repo')
  mkdirSync(project)
  const calls = [], prompts = [], routes = [], managed = []
  const slow = Promise.withResolvers()
  let slowSignal
  let offline = false
  const runner = {
    configure() {},
    reconfigure() {},
    manageProvider(id, action) { managed.push([id, action]) },
    inspect: id => ({ available: true, enabled: true, model: 'work-model', modelsStatus: 'ready', models: [{ id: 'work-model' }] }),
    status: id => ({ id, available: true, enabled: true, modelsStatus: 'ready' }),
    notices: () => false,
    async generateText({ prompt, provider, model, memory, signal }) {
      if (prompt.includes('长期记忆整理器')) {
        assert.equal(memory, true)
        routes.push([provider, model])
        if (model === 'slow-model') {
          slowSignal = signal
          await slow.promise
          throw new Error('offline')
        }
        if (offline) throw new Error('offline')
        prompts.push(prompt)
        if (!prompt.includes('徽标采用')) return '{"events":[]}'
        return JSON.stringify({ events: [{ line: 1, ...fact(prompt.includes('徽标采用浅黄') ? '浅黄' : '墨绿') }] })
      }
      return '标题'
    },
    async run(options) {
      calls.push(options)
      options.onEvent({ type: 'session', sessionId: 'session-' + options.threadId, model: options.model })
      if (options.text === '/compact') for (const status of ['running', 'completed']) {
        options.onEvent({ type: 'step', id: 'compact', kind: 'compaction', title: '压缩', text: '', status })
      }
      options.onEvent({ type: 'delta', id: 'progress', phase: 'commentary', text: '正在检查' })
      if (options.text === '徽标采用浅黄') {
        options.onEvent({ type: 'delta', id: 'part', phase: 'partial_answer', text: '未完成' })
        options.onEvent({ type: 'delta', id: 'answer', text: '第一次' })
        options.onEvent({ type: 'delta', id: 'answer', replace: true, text: '最终版本' })
      } else options.onEvent({ type: 'delta', id: 'answer', phase: 'final_answer', text: '已完成。' })
      options.onEvent({ type: 'delta', id: 'notice', phase: 'async', text: '后台通知' })
      return { status: 'completed', retrySuggested: options.text === '模型不可用请重试' }
    },
  }
  const workspace = openWorkspace({ directory, protectedRoots: [], runner, memoriesEnabled: () => true })
  t.after(async () => { await workspace.close(); remove() })
  const request = async (type, values = {}) => {
    const response = await workspace.handle({ requestId: randomUUID(), type, ...values })
    assert.ok(response.ok, type + ': ' + response.error)
    return response
  }
  const projectId = (await request('openProject', { path: project })).projectId
  const threadId = (await request('createThread', { projectId, provider: 'codex' })).threadId
  const send = async (draft, changes = {}, id = threadId) => {
    await request('saveDraft', { threadId: id, draft, ...changes })
    await request('startTurn', { threadId: id, draft, inputId: randomUUID() })
    for (let i = 0; i < 250; i++) {
      const row = (await request('snapshot')).state.threads.find(t => t.id === id)
      if (row?.status === 'completed') return
      assert.ok(!['unknown', 'failed'].includes(row?.status), row?.error)
      await delay(20)
    }
    assert.fail('Turn did not settle')
  }
  await send('徽标采用墨绿', { model: 'work-model' })
  assert.equal(typeof calls[0].memoryCommand, 'function')
  assert.equal((await calls[0].memoryCommand('memory_search', query)).error, 'EPISODE_DISABLED')
  assert.equal(calls[0].memoryInstructions, undefined)
  assert.equal(prompts.length, 0)
  await send('/compact')
  assert.equal(calls[1].memoryCommand, undefined)
  const settled = async () => {
    for (let i = 0; i < 250; i++) {
      const status = (await request('memories', { input: { action: 'status' } })).data
      if (!status.running && !status.hasPending) return status
      if (status.lastError) assert.fail(status.lastError)
      await delay(80)
    }
    assert.fail('Memory extraction did not settle')
  }
  assert.equal((await settled()).count, 1)
  const listing = await request('memories', { input: { action: 'list' } })
  assert.equal(listing.state, undefined)
  assert.equal(listing.data.items[0].body, fact().body)
  assert.equal(listing.data.items[0].threadId, threadId)
  assert.equal((await request('snapshot')).state.memoryStatus.items, undefined)
  assert.equal(prompts.length, 1)
  assert.deepEqual(JSON.parse(prompts[0].split('\n').at(-1)).messages.map(({ role, text }) => [role, text]),
    [['user', '徽标采用墨绿'], ['assistant', '已完成。']])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await send('徽标采用浅黄')
  t.mock.timers.tick(idleMs)
  t.mock.timers.reset()
  assert.equal((await settled()).count, 2)
  assert.equal(prompts.length, 2)
  assert.doesNotMatch(prompts[1], /徽标采用墨绿/)
  assert.deepEqual(JSON.parse(prompts[1].split('\n').at(-1)).messages.map(({ role, text }) => [role, text]),
    [['user', '徽标采用浅黄'], ['assistant', '最终版本']])
  assert.deepEqual(routes, [['codex', ''], ['codex', '']])
  const status = async () => (await request('snapshot')).state.memoryStatus
  const expectExtractionFailure = async () => {
    for (let i = 0; i < 250 && (await status()).running; i++) await delay(40)
    const result = await status()
    assert.equal(result.running, false)
    assert.equal(result.lastError, 'extraction')
    assert.equal(result.hasPending, true)
  }
  const select = (provider, model, name = 'memory') => request('providerSettings', { input: {
    action: 'textGenerators', op: 'select', name, provider, model,
  } })
  await send('模型不可用请重试')
  assert.equal((await status()).hasPending, false)
  await send('待整理的原话')
  await request('providerSettings', { input: { action: 'save', id: 'codex', config: { ...defaults('codex'), homePath: '~/second' } } })
  const login = await request('providerSettings', { input: { action: 'login', id: 'codex' } })
  assert.deepEqual(managed, [['codex', 'login']])
  assert.equal(login.state.threads.find(t => t.id === threadId).reconfirm, true)
  assert.equal((await status()).hasPending, true)
  offline = true
  await send('/compact', { model: '', modelGeneration: login.state.providers.codex.generation })
  await expectExtractionFailure()
  offline = false
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await select('codex', 'title-model', 'title')
  await select('agy', 'memory-model')
  t.mock.timers.tick(idleMs)
  t.mock.timers.reset()
  for (let i = 0; i < 250 && (await status()).hasPending; i++) await delay(40)
  assert.equal((await settled()).count, 2)
  assert.equal((await status()).lastError, '')
  assert.deepEqual(routes.at(-1), ['agy', 'memory-model'])
  assert.match(prompts.at(-1), /待整理的原话/)
  assert.doesNotMatch(prompts.at(-1), /模型不可用请重试/)
  await select(null, '')
  await send('恢复全局标题模型')
  await send('/compact')
  assert.equal((await settled()).count, 2)
  assert.deepEqual(routes.at(-1), ['codex', 'title-model'])
  await select('codex', 'slow-model')
  // The idle timer is armed as the turn settles, so mock time before sending.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  try {
    await send('切换模型时保留这条待处理消息')
    assert.equal((await status()).hasPending, true)
    t.mock.timers.tick(idleMs)
    for (let i = 0; i < 250 && !slowSignal; i++) await delay(40)
    assert.ok(slowSignal)
    await select('codex', 'other-title', 'title')
    assert.equal(slowSignal.aborted, false)
    await select('agy', 'replacement')
    t.mock.timers.tick(5)
    assert.equal(slowSignal.aborted, true)
    assert.deepEqual(routes.at(-1), ['codex', 'slow-model'])
  } finally {
    slow.resolve()
    t.mock.timers.reset()
  }
  assert.equal((await settled()).lastError, '')
  assert.deepEqual(routes.slice(-2), [['codex', 'slow-model'], ['agy', 'replacement']])
  assert.match(prompts.at(-1), /切换模型时保留这条待处理消息/)
  assert.equal((await workspace.handle({ type: 'memories', requestId: randomUUID(), input: { action: 'reset' } })).ok, false)
  // The settings page uses the command's snapshot, taken before asynchronous cleanup.
  const other = (await request('createThread', { projectId, provider: 'codex' })).threadId
  offline = true
  for (const id of [threadId, other]) {
    await send('停用前整理失败', { model: 'work-model' }, id)
    await send('/compact', {}, id)
    await expectExtractionFailure()
  }
  // Retired per-thread RPC must be rejected without touching queued inputs, errors, or existing memories.
  const rejected = await workspace.handle({ type: 'setThreadMemoryMode', requestId: randomUUID(), threadId, mode: 'disabled' })
  assert.equal(rejected.ok, false)
  const afterReject = await status()
  assert.equal(afterReject.hasPending, true)
  assert.equal(afterReject.lastError, 'extraction')
  assert.equal(afterReject.count, 2)
  assert.equal((await workspace.handle({ type: 'memories', requestId: randomUUID(), input: { action: 'setSettings', useMemories: false } })).data.useMemories, false)
  assert.equal((await request('snapshot')).state.memoryStatus.count, 2)
  assert.equal((await workspace.handle({ type: 'memories', requestId: randomUUID(), input: { action: 'setSettings', useMemories: true } })).data.useMemories, true)
  const first = (await request('deleteThread', { threadId })).state.memoryStatus
  assert.equal(first.hasPending, true)
  assert.equal(first.lastError, 'extraction')
  const last = (await request('deleteThread', { threadId: other })).state.memoryStatus
  assert.equal(last.hasPending, false)
  assert.equal(last.lastError, '')
  const freshThread = (await request('createThread', { projectId, provider: 'codex' })).threadId
  await send('普通聊天', {}, freshThread)
  assert.equal(typeof calls.at(-1).memoryCommand, 'function')
})

test('项目常驻三区与会话事件共同整理、检索、计数，更新去重且删除会话只移除事件', async t => {
  const prompts = []
  const f = fixture(t, async (_, prompt) => {
    const { resident, messages } = JSON.parse(prompt.split('\n').at(-1))
    prompts.push(resident)
    const evidence = [{ line: 1, quote: messages[0].text }]
    if (prompts.length === 1) return JSON.stringify({
      resident: [
        { op: 'add', zone: 'preferences', scope: '答复', rule: '中文', evidence },
        { op: 'add', zone: 'pitfalls', scenario: '安装', mistake: '杀进程', fix: '原子替换', evidence },
        { op: 'add', zone: 'workflows', trigger: '构建', steps: ['先测试', '再打包'], evidence },
      ],
      events: [{ line: 1, ...fact() }],
    })
    return JSON.stringify({ resident: [
      { op: 'update', zone: 'preferences', id: resident.preferences[0].id, scope: '答复', rule: '简洁中文', evidence },
      { op: 'add', zone: 'preferences', scope: '答复', rule: '简洁中文', evidence },
      { op: 'remove', zone: 'pitfalls', id: resident.pitfalls[0].id, evidence },
    ] })
  })
  const list = () => f.service.handle({ action: 'list' })
  f.turn('a', '徽标采用墨绿，答复中文，安装不要杀进程，原子替换。构建先测试再打包')
  f.compact()
  await f.service.idle()
  assert.deepEqual(prompts[0], { preferences: [], pitfalls: [], workflows: [] })
  const { items } = await list()
  assert.deepEqual(items.map(item => item.zone), EPISODES.zones)
  assert.equal(items[1].body, '错因：杀进程\n正解：原子替换')
  assert.deepEqual(items[2].steps, ['先测试', '再打包'])
  assert.equal(items[2].body, '1. 先测试\n2. 再打包')
  assert.deepEqual(Object.keys(items[0].evidence[0]).sort(), ['quote', 'role'])
  assert.equal(f.service.status().count, 4)
  const live = {}
  const command = f.turn('b', '改成简洁中文，移除安装纠偏', { live })
  const summary = live.resident()
  assert.equal(summary.chars, summary.text.length)
  assert.doesNotMatch(summary.text, /墨绿/)
  assert.match(summary.text, /原子替换/)
  const metrics = f.service.projectContextMetrics().find(p => p.projectId === 'one')
  assert.equal(metrics.residentChars, summary.chars)
  assert.deepEqual(EPISODES.zones.map(z => metrics.zones[z].count), [1, 1, 1, 1])
  assert.equal((await command('memory_search', { subject: '安装' }))[0].zone, 'pitfalls')
  assert.equal((await f.companion('安装'))[0].zone, 'pitfalls')
  f.compact('b')
  await f.service.idle()
  assert.equal(prompts[1].preferences[0].id, items[0].id)
  assert.equal(f.service.status().count, 3)
  f.db.prepare("DELETE FROM thread WHERE id='a'").run()
  await f.service.cleanupDetached()
  assert.equal(f.service.beginTurn({ threadId: 'a', turnId: 'after-delete', signal: new AbortController().signal }), undefined)
  await f.restart()
  const saved = (await list()).items
  assert.deepEqual(saved.map(item => item.zone), ['preferences', 'workflows'])
  assert.equal(saved[0].id, items[0].id)
  assert.equal(saved[0].revision, 2)
  assert.equal(saved[0].body, '简洁中文')
  assert.equal(f.service.status().count, 2)
  assert.deepEqual(await f.turn('c', '其他项目')('memory_search', { subject: '答复' }), [])
  await f.service.handle({ action: 'reset' })
  assert.equal(f.service.status().count, 0)
  assert.deepEqual((await list()).items, [])
})

test('常驻工具写入、撤权与删除遵守当前会话权限', async t => {
  const f = fixture(t)
  const live = {}
  const command = f.turn('a', '请记住偏好中文', { live })
  const args = { zone: 'preferences', key: '答复', content: '中文', quote: '偏好中文' }
  assert.ok((await command('resident_upsert', args)).ok)
  const [{ id }] = (await command('resident_list', { zone: 'all' })).preferences
  assert.match(live.resident().text, /中文/)
  f.service.handle({ action: 'setSettings', useMemories: false })
  assert.equal(live.resident(), undefined)
  assert.equal((await command('resident_upsert', args)).error, 'EPISODE_DISABLED')
  assert.deepEqual(await f.companion('中文'), [])
  f.service.handle({ action: 'setSettings', useMemories: true })
  const remove = f.turn('b', '移除中文偏好')
  assert.ok((await remove('resident_remove', { zone: 'preferences', id, quote: '移除中文偏好' })).ok)
  assert.equal(f.service.status().count, 0)
})

test('常驻文件拒绝额外硬链接，清空只删除受管文件，项目移除后仍可重试', async t => {
  const f = fixture(t)
  const live = {}
  const command = f.turn('a', '请记住偏好中文', { live })
  const args = { zone: 'preferences', key: '答复', content: '中文', quote: '偏好中文' }
  assert.ok((await command('resident_upsert', args)).ok)
  const paths = { home: join(f.directory, DESKTOP.files.workDirectory) }
  const { file, root } = residentPaths({ paths, work: true }, projectResidentId('one'))
  const link = join(root, 'unmanaged')
  linkSync(file, link)
  assert.equal(live.resident().text, '')
  assert.equal((await command('resident_upsert', args)).ok, false)
  assert.deepEqual((await f.service.handle({ action: 'list' })).items, [])
  assert.equal((await f.service.handle({ action: 'reset' })).lastError, 'cleanup')
  assert.ok(existsSync(file))
  rmSync(link)
  writeFileSync(link, 'keep')
  f.db.exec("DELETE FROM project WHERE id='one'")
  assert.equal((await f.service.handle({ action: 'reset' })).lastError, '')
  assert.ok(!existsSync(file))
  assert.equal(readFileSync(link, 'utf8'), 'keep')
})

test('提交后立即中止仍同步事件计数，常驻缓存会在异常或重新启用时失效，删除会话不计入总数', async t => {
  const abortedEvent = new AbortController()
  let committed = false, counted = 0
  await consumeEpisodeEvent(
    { sessionId: 's', epoch: 'e', messages: [{ id: 'm1', role: 'user', text: '徽标采用蓝色', at: '2026-12-28T00:00:00Z' }] },
    {
      signal: abortedEvent.signal,
      enabled: () => true,
      store: {
        async snapshot() { return { generation: '1'.repeat(32), through: null, records: [] } },
        async form() {
          abortedEvent.abort()
          return { generation: '1'.repeat(32), through: '2'.repeat(32), records: [{ id: 'e1' }], value: ['e1'] }
        },
      },
      extract: async msgs => [{ sourceId: msgs[0].sourceId, ...fact('蓝色') }],
      onCommit() { committed = true },
      onInterruptedWrite(result) { counted = result.records.length },
    },
  )
  assert.equal(committed, false)
  assert.equal(counted, 1)

  const abortedTurn = new AbortController()
  let turnCounted = 0
  const write = createEpisodeTurn({
    text: '徽标采用蓝色', sourceId: '3'.repeat(32), sourceRole: 'user', signal: abortedTurn.signal,
    enabled: () => true,
    current: () => ({
      ownerId: '1'.repeat(32),
      async snapshot() { return { generation: '1'.repeat(32), through: null, records: [] } },
      async form() {
        abortedTurn.abort()
        return { generation: '1'.repeat(32), through: null, records: [{ id: 'e2', revision: 1 }], value: ['e2'] }
      },
    }),
    markHandled() {},
    onChange(_, result) { turnCounted = result.records.length },
  })
  await assert.rejects(() => write('memory_write', fact('蓝色')))
  assert.equal(turnCounted, 1)

  const f = fixture(t, async (_, prompt) => {
    const { messages } = JSON.parse(prompt.split('\n').at(-1))
    return JSON.stringify({
      resident: [{ op: 'add', zone: 'preferences', scope: '答复', rule: '简洁', evidence: [{ line: 1, quote: messages[0].text }] }],
      events: [],
    })
  })
  const command = f.turn('a', '请记住偏好中文')
  assert.ok((await command('resident_upsert', { zone: 'preferences', key: '答复', content: '中文', quote: '偏好中文' })).ok)
  assert.equal(f.service.status().count, 1)
  const paths = { home: join(f.directory, DESKTOP.files.workDirectory) }
  const { file, root } = residentPaths({ paths, work: true }, projectResidentId('one'))
  const link = join(root, 'unmanaged')
  linkSync(file, link)
  f.turn('a', '偏好改成简洁')
  f.compact('a')
  await f.service.idle()
  const failed = f.service.status()
  assert.equal(failed.count, 0)
  assert.equal(failed.failureReason, 'storage')
  assert.equal(failed.pendingCount, 1)
  assert.equal(failed.storageError?.step, 'resident_apply')
  assert.match(failed.storageError?.code ?? '', /^[A-Z][A-Za-z0-9_]*$/)
  assert.doesNotMatch(JSON.stringify(failed.storageError), new RegExp(f.directory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal((await f.service.handle({ action: 'list' })).items.length, 0)
  rmSync(link)
  f.service.handle({ action: 'setSettings', useMemories: false })
  assert.equal(f.service.handle({ action: 'setSettings', useMemories: true }).count, 1)
  assert.equal((await f.service.handle({ action: 'list' })).items.length, 1)
  f.compact('a')
  await f.service.idle()
  assert.equal(f.service.status().failureReason, '')
  assert.equal(f.service.status().storageError, undefined)
  assert.equal(f.service.status().pendingCount, 0)

  f.db.prepare("UPDATE episodeStream SET count=2 WHERE threadId='a'").run()
  assert.equal(f.service.status().count, 3)
  f.db.prepare("DELETE FROM thread WHERE id='a'").run()
  assert.equal(f.service.status().count, 1)
  assert.equal((await f.service.handle({ action: 'list' })).items.length, 1)
})

test('自动整理支持多行/制表符/CRLF 原话依据与超 32KB 常驻集，控制字符依据在解析阶段拦截不卡死存储', async t => {
  const f = fixture(t, async (_, prompt) => {
    const { messages } = JSON.parse(prompt.split('\n').at(-1))
    const text = messages[0].text
    if (text.includes('控制字符')) {
      return JSON.stringify({
        resident: [{ op: 'add', zone: 'preferences', scope: '异常依据', rule: '不应进入存储失败',
          evidence: [{ line: 1, quote: text }] }],
        events: [],
      })
    }
    if (text.length > 500) {
      return JSON.stringify({
        resident: Array.from({ length: 16 }, (_, i) => ({
          op: 'add', zone: 'workflows', trigger: '流程' + (i + 1),
          steps: ['第一步'.repeat(40), '第二步'.repeat(40)],
          evidence: [{ line: 1, quote: text }],
        })),
        events: [],
      })
    }
    return JSON.stringify({
      resident: [{ op: 'add', zone: 'preferences', scope: '提交规范', rule: '改动保持最小',
        evidence: [{ line: 1, quote: text }] }],
      events: [],
    })
  })
  f.turn('a', '规则：\r\n1.\t改动保持最小\n2. 不要直接提交')
  f.compact('a')
  await f.service.idle()
  assert.equal(f.service.status().failureReason, '')
  assert.equal(f.service.status().pendingCount, 0)
  const first = (await f.service.handle({ action: 'list' })).items
  assert.equal(first.length, 1)
  assert.equal(first[0].evidence[0].quote, '规则：\n1.\t改动保持最小\n2. 不要直接提交')

  f.turn('b', '记'.repeat(580))
  f.compact('b')
  await f.service.idle()
  assert.equal(f.service.status().failureReason, '')
  assert.equal(f.service.status().pendingCount, 0)
  assert.equal(f.service.status().count, 17)
  assert.equal((await f.service.handle({ action: 'list' })).items.length, 17)

  f.turn('c', '控制字符\u0000测试')
  f.compact('c')
  await f.service.idle()
  assert.equal(f.service.status().failureReason, '')
  assert.equal(f.service.status().pendingCount, 0)
})

test('粗粒度工作主题提取、列表投影、安全拆分存量条目且保留证据与修订', async t => {
  const seenPayloads = []
  const seenPrompts = []
  const f = fixture(t, async (_, prompt) => {
    seenPrompts.push(prompt)
    const payload = JSON.parse(prompt.split('\n').at(-1))
    seenPayloads.push(payload)
    const evidence = [{ line: 1, quote: payload.messages[0].text }]
    return JSON.stringify({
      resident: [
        { op: 'add', zone: 'preferences', scope: '沟通对齐', rule: '先说明目标与范围', workTopics: [], evidence },
        { op: 'add', zone: 'preferences', scope: '同步总开关', rule: '关闭时暂停同步写入', workTopics: ['数据同步', ' 数据同步 '], evidence },
        { op: 'add', zone: 'pitfalls', scenario: '同步错误提示', mistake: '只报失败', fix: '展示阶段与脱敏错误码', workTopics: ['数据同步'], evidence },
        { op: 'add', zone: 'workflows', trigger: '角色头像核对', steps: ['检查角色标识', '复用已有图标'], workTopics: ['协作编排', '数据同步', '协作编排'], evidence },
      ],
      events: [
        { line: 1, topic: '临时讨论', action: '记录', body: '零散事件无归属' },
        { line: 1, topic: '同步拍板', action: '确认', body: '统一采用宽主题归类', workTopics: ['数据同步'] },
      ],
    })
  })
  // Seed a legacy resident entry without workTopics to simulate pre-upgrade user data.
  const paths = { home: join(f.directory, DESKTOP.files.workDirectory) }
  const legacyFile = residentPaths({ paths, work: true }, projectResidentId('one')).file
  mkdirSync(join(legacyFile, '..'), { recursive: true, mode: 0o700 })
  const legacyId = 'a'.repeat(32)
  const legacyContent = JSON.stringify({
    version: EPISODES.version,
    revision: 1,
    preferences: [{
      id: legacyId, zone: 'preferences', revision: 1,
      scope: '存量混杂规则', rule: '通用沟通习惯；同步开关关闭停写',
      evidence: [{ quote: '历史原始证据', role: 'user' }],
      updatedAt: '2026-12-27T00:00:00.000Z',
    }],
    pitfalls: [],
    workflows: [],
  }, null, 2) + '\n'
  writeFileSync(legacyFile, legacyContent, { mode: 0o600 })

  const before = (await f.service.handle({ action: 'list' })).items
  assert.equal(before.length, 1)
  assert.equal(Object.hasOwn(before[0], 'workTopics'), false)
  assert.equal(readFileSync(legacyFile, 'utf8'), legacyContent)

  f.turn('a', '零散事件无归属。统一采用宽主题归类，先说明目标与范围，同步开关暂停写入并显示阶段和脱敏错误码')
  f.compact('a')
  await f.service.idle()
  assert.equal(f.service.status().failureReason, '')
  assert.match(seenPrompts[0], /workTopics/)
  assert.deepEqual(seenPayloads[0].workTopics, [])
  assert.equal(Object.hasOwn(seenPayloads[0].resident.preferences[0], 'workTopics'), false)

  const listed = (await f.service.handle({ action: 'list' })).items
  const byTopic = title => listed.find(item => item.topic === title)
  assert.equal(Object.hasOwn(byTopic('存量混杂规则'), 'workTopics'), false)
  assert.deepEqual(byTopic('沟通对齐').workTopics, [])
  assert.equal(byTopic('沟通对齐').zone, 'preferences')
  assert.deepEqual(byTopic('同步总开关').workTopics, ['数据同步'])
  assert.deepEqual(byTopic('同步错误提示').workTopics, ['数据同步'])
  assert.equal(byTopic('同步错误提示').zone, 'pitfalls')
  assert.deepEqual(byTopic('角色头像核对').workTopics, ['协作编排', '数据同步'])
  assert.equal(byTopic('角色头像核对').zone, 'workflows')
  assert.equal(Object.hasOwn(byTopic('临时讨论'), 'workTopics'), false)
  assert.deepEqual(byTopic('同步拍板').workTopics, ['数据同步'])

  // Safely split the legacy mixed entry via explicit resident_upsert + fromId.
  const reorganize = f.turn('b', '把存量混杂规则拆成通用沟通和同步开关两条，同步事件改为通用')
  const catalog = await reorganize('resident_list', { zone: 'all' })
  assert.deepEqual(catalog.workTopics, ['协作编排', '数据同步'].sort((a, b) => a.localeCompare(b)))
  assert.equal(catalog.preferences.every(item => !Object.hasOwn(item, 'history')), true)
  assert.equal((await reorganize('resident_upsert', {
    zone: 'preferences', id: legacyId, key: '存量混杂规则', content: '通用沟通习惯',
    mistake: '', workTopics: [], quote: '拆成通用沟通',
  })).ok, true)
  assert.equal((await reorganize('resident_upsert', {
    zone: 'preferences', key: '同步停写补充', content: '同步开关关闭停写',
    mistake: '', workTopics: ['数据同步'], fromId: legacyId, quote: '同步开关两条',
  })).ok, true)
  assert.equal((await reorganize('resident_upsert', {
    zone: 'preferences', key: '非法拆分', content: '失败用例',
    mistake: '', workTopics: ['数据同步'], fromId: 'f'.repeat(32), quote: '同步开关两条',
  })).error, 'MISSING_RESIDENT')
  assert.equal((await reorganize('resident_upsert', {
    zone: 'preferences', key: '泄密主题', content: '失败用例',
    mistake: '', workTopics: ['API_KEY=fixture-secret'], quote: '同步开关两条',
  })).error, 'EPISODE_EXCLUDED')
  assert.equal((await reorganize('resident_upsert', {
    zone: 'preferences', key: '非法类型', content: '失败用例',
    mistake: '', workTopics: '数据同步', quote: '同步开关两条',
  })).error, 'INVALID_ARGUMENTS')

  // Verify revision & original evidence are retained on disk.
  const savedDoc = JSON.parse(readFileSync(legacyFile, 'utf8'))
  const updatedLegacy = savedDoc.preferences.find(item => item.id === legacyId)
  assert.equal(updatedLegacy.revision, 2)
  assert.deepEqual(updatedLegacy.workTopics, [])
  assert.ok(updatedLegacy.evidence.some(ev => ev.quote === '历史原始证据'))
  assert.equal(updatedLegacy.history[0].revision, 1)
  assert.equal(Object.hasOwn(updatedLegacy.history[0], 'workTopics'), false)
  const splitEntry = savedDoc.preferences.find(item => item.scope === '同步停写补充')
  assert.ok(splitEntry.evidence.some(ev => ev.quote === '历史原始证据'))

  // Updating an episode without workTopics preserves it; passing [] sets general.
  const reviseEvent = f.turn('b', '修订同步拍板：统一采用宽主题归类')
  const [taggedEvent] = await reviseEvent('memory_search', { subject: '同步拍板' })
  assert.deepEqual(taggedEvent.workTopics, ['数据同步'])
  assert.ok((await reviseEvent('memory_update', {
    id: taggedEvent.id, revision: taggedEvent.revision,
    topic: '同步拍板', action: '修订', person: '', place: '', date: '',
    body: '统一采用宽主题归类',
  })).ok)
  const [afterKeep] = await reviseEvent('memory_search', { subject: '同步拍板' })
  assert.deepEqual(afterKeep.workTopics, ['数据同步'])
  assert.ok((await reviseEvent('memory_update', {
    id: afterKeep.id, revision: afterKeep.revision,
    topic: '同步拍板', action: '修订', person: '', place: '', date: '',
    body: '统一采用宽主题归类', workTopics: [],
  })).ok)
  assert.deepEqual((await reviseEvent('memory_search', { subject: '同步拍板' }))[0].workTopics, [])

  // Companion read-only search returns workTopics without internal IDs.
  const [companionHit] = await f.companion('数据同步')
  assert.ok(companionHit.workTopics.includes('数据同步'))
  assert.equal(companionHit.id, undefined)
  assert.equal(companionHit.revision, undefined)
})

test('跨会话同项目同主题召回、无关话题不注入、短追问衔接与切换、项目隔离及开关生效', async t => {
  const f = fixture(t)
  const setup = f.turn('a', '请记住：先对齐需求范围。全局同步开关关闭时停写。同步保存错误提示展示阶段和错误码。角色分工按职责派发。角色头像保持映射一致。')
  assert.ok((await setup('resident_upsert', {
    zone: 'preferences', key: '需求对齐', content: '先对齐需求范围', mistake: '', workTopics: [], quote: '先对齐需求范围',
  })).ok)
  assert.ok((await setup('resident_upsert', {
    zone: 'preferences', key: '全局同步开关', content: '关闭时停写', mistake: '', workTopics: ['数据同步'], quote: '全局同步开关关闭时停写',
  })).ok)
  assert.ok((await setup('resident_upsert', {
    zone: 'pitfalls', key: '同步保存错误提示', content: '展示阶段和错误码', mistake: '只报失败', workTopics: ['数据同步'], quote: '同步保存错误提示展示阶段和错误码',
  })).ok)
  assert.ok((await setup('resident_upsert', {
    zone: 'preferences', key: '角色分工', content: '按职责派发', mistake: '', workTopics: ['协作编排'], quote: '角色分工按职责派发',
  })).ok)
  assert.ok((await setup('resident_upsert', {
    zone: 'workflows', key: '角色头像', content: '保持映射一致', mistake: '', workTopics: ['协作编排'], quote: '角色头像保持映射一致',
  })).ok)
  f.settle()

  // New session B in same project recalls general + full matching broad theme, omits unrelated theme.
  const live1 = {}
  f.turn('b', '检查同步保存错误提示怎么改', { live: live1 })
  const text1 = live1.resident().text
  assert.match(text1, /需求对齐/)
  assert.match(text1, /全局同步开关/)
  assert.match(text1, /同步保存错误提示/)
  assert.doesNotMatch(text1, /角色分工|角色头像/)
  f.settle()

  // Zero-overlap ultra-short follow-up retains active theme.
  const live2 = {}
  f.turn('b', '继续', { live: live2 })
  assert.match(live2.resident().text, /全局同步开关/)
  assert.doesNotMatch(live2.resident().text, /角色分工/)
  f.settle()

  // Weak-overlap follow-up keeps active theme.
  const live3 = {}
  f.turn('b', '那错误码呢？', { live: live3 })
  assert.match(live3.resident().text, /全局同步开关/)
  assert.doesNotMatch(live3.resident().text, /角色头像/)
  f.settle()

  // Topic switch drops previous theme and recalls the new broad theme.
  const live4 = {}
  f.turn('b', '换个话题，看看角色头像怎么配置', { live: live4 })
  const text4 = live4.resident().text
  assert.match(text4, /需求对齐/)
  assert.match(text4, /角色分工/)
  assert.match(text4, /角色头像/)
  assert.doesNotMatch(text4, /全局同步开关|同步保存错误提示/)
  f.settle()

  // Unrelated longer turn drops scoped theme; subsequent short follow-up does not resurrect it.
  const live5 = {}
  f.turn('b', '帮我整理一份对外发布的变更说明和注意事项', { live: live5 })
  assert.match(live5.resident().text, /需求对齐/)
  assert.doesNotMatch(live5.resident().text, /全局同步开关|角色分工|角色头像/)
  f.settle()

  const live6 = {}
  f.turn('b', '继续', { live: live6 })
  assert.match(live6.resident().text, /需求对齐/)
  assert.doesNotMatch(live6.resident().text, /全局同步开关|角色分工|角色头像/)
  f.settle()

  // Project isolation: thread c belongs to project two.
  const otherProject = {}
  f.turn('c', '检查同步保存错误提示和角色头像', { live: otherProject })
  assert.equal(otherProject.resident().text, '')
  f.settle()

  // Global switch off disables injection, tools, list, and companion search.
  f.service.handle({ action: 'setSettings', useMemories: false })
  assert.equal(f.turn('b', '检查同步保存错误提示'), undefined)
  assert.throws(() => f.service.handle({ action: 'list' }))
  assert.deepEqual(await f.companion('数据同步'), [])
})

test('自动提取批次安全补归属存量条目，保留原文与证据，并发变更/脏建议不误更新且不中断正常提取', async t => {
  const idGen = '1'.repeat(32)
  const idSync = '2'.repeat(32)
  const idStale = '3'.repeat(32)
  const idUnsure = '4'.repeat(32)
  const idPreset = '5'.repeat(32)
  let capturedSnapshot
  let filePath
  const f = fixture(t, async (_, prompt) => {
    const payload = JSON.parse(prompt.split('\n').at(-1))
    capturedSnapshot = payload
    // Simulate a concurrent user edit to idStale while extraction is in flight.
    const disk = JSON.parse(readFileSync(filePath, 'utf8'))
    const staleEntry = disk.preferences.find(item => item.id === idStale)
    staleEntry.revision = 2
    staleEntry.rule = '并发修改后的规则'
    staleEntry.updatedAt = '2026-12-28T02:00:00.000Z'
    writeFileSync(filePath, JSON.stringify(disk, null, 2) + '\n', { mode: 0o600 })
    const line1 = payload.messages[0].text
    return JSON.stringify({
      resident: [
        { op: 'add', zone: 'preferences', scope: '新同步规则', rule: '同步失败保留队列', workTopics: ['数据同步'], evidence: [{ line: 1, quote: line1 }] },
      ],
      classifications: [
        { zone: 'preferences', id: idGen, revision: 1, workTopics: [] },
        { zone: 'preferences', id: idSync, revision: 1, workTopics: ['数据同步', ' 数据同步 '] },
        { zone: 'preferences', id: idStale, revision: 1, workTopics: ['数据同步'] }, // stale vs concurrent edit
        { zone: 'preferences', id: idPreset, revision: 1, workTopics: ['强行覆盖'] }, // already classified
        { zone: 'preferences', id: idUnsure, revision: 1, rule: '试图篡改正文', workTopics: ['数据同步'] }, // dirty extra key
      ],
      events: [],
    })
  })
  const workPaths = { home: join(f.directory, DESKTOP.files.workDirectory) }
  filePath = residentPaths({ paths: workPaths, work: true }, projectResidentId('one')).file
  mkdirSync(join(filePath, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(filePath, JSON.stringify({
    version: EPISODES.version,
    revision: 1,
    preferences: [
      { id: idGen, zone: 'preferences', revision: 1, scope: '需求对齐', rule: '先确认目标范围', evidence: [{ quote: '原话-通用', role: 'user' }], updatedAt: '2026-12-27T00:00:00.000Z' },
      { id: idSync, zone: 'preferences', revision: 1, scope: '同步错误提示', rule: '展示脱敏错误码', evidence: [{ quote: '原话-同步', role: 'user' }], updatedAt: '2026-12-27T00:00:00.000Z' },
      { id: idStale, zone: 'preferences', revision: 1, scope: '待并发条目', rule: '旧规则', evidence: [{ quote: '原话-并发', role: 'user' }], updatedAt: '2026-12-27T00:00:00.000Z' },
      { id: idUnsure, zone: 'preferences', revision: 1, scope: '混杂待整理', rule: '保留原状', evidence: [{ quote: '原话-待整理', role: 'user' }], updatedAt: '2026-12-27T00:00:00.000Z' },
      { id: idPreset, zone: 'preferences', revision: 1, scope: '已归属条目', rule: '保持原归属', workTopics: ['既有宽主题'], evidence: [{ quote: '原话-既有', role: 'user' }], updatedAt: '2026-12-27T00:00:00.000Z' },
    ],
    pitfalls: [],
    workflows: [],
  }, null, 2) + '\n', { mode: 0o600 })

  f.turn('a', '同步失败保留队列')
  f.compact('a')
  await f.service.idle()
  assert.equal(f.service.status().failureReason, '')
  assert.equal(capturedSnapshot.resident.preferences.find(item => item.id === idSync).revision, 1)
  assert.deepEqual(capturedSnapshot.workTopics, ['既有宽主题'])

  const saved = JSON.parse(readFileSync(filePath, 'utf8'))
  const byId = id => saved.preferences.find(item => item.id === id)
  // Normal resident extraction still succeeded.
  assert.ok(saved.preferences.some(item => item.scope === '新同步规则'))
  // Confident legacy entries got metadata-only classification with unchanged text & evidence and revision history.
  assert.deepEqual(byId(idGen).workTopics, [])
  assert.equal(byId(idGen).rule, '先确认目标范围')
  assert.deepEqual(byId(idGen).evidence, [{ quote: '原话-通用', role: 'user' }])
  assert.equal(byId(idGen).revision, 2)
  assert.equal(byId(idGen).history[0].revision, 1)
  assert.equal(Object.hasOwn(byId(idGen).history[0], 'workTopics'), false)
  assert.deepEqual(byId(idSync).workTopics, ['数据同步'])
  assert.equal(byId(idSync).rule, '展示脱敏错误码')
  assert.deepEqual(byId(idSync).evidence, [{ quote: '原话-同步', role: 'user' }])
  assert.equal(byId(idSync).revision, 2)
  // Concurrent edit, existing workTopics, and dirty suggestion were all untouched.
  assert.equal(byId(idStale).rule, '并发修改后的规则')
  assert.equal(Object.hasOwn(byId(idStale), 'workTopics'), false)
  assert.deepEqual(byId(idPreset).workTopics, ['既有宽主题'])
  assert.equal(byId(idUnsure).rule, '保留原状')
  assert.equal(Object.hasOwn(byId(idUnsure), 'workTopics'), false)

  // Verify unrelated short turns drop an active topic while clear follow-ups keep it.
  for (const unrelated of ['帮我写封邮件', '换个话题', '浏览器控制']) {
    const activeTurn = {}
    f.turn('b', '优化数据同步的错误提示', { live: activeTurn })
    assert.match(activeTurn.resident().text, /同步错误提示/)
    f.settle()
    const live = {}
    f.turn('b', unrelated, { live })
    assert.doesNotMatch(live.resident().text, /同步错误提示/)
    assert.match(live.resident().text, /需求对齐/)
    f.settle()
  }
  const resume = {}
  f.turn('b', '优化数据同步', { live: resume })
  assert.match(resume.resident().text, /同步错误提示/)
  f.settle()
  for (const followUp of ['继续', '可以的，试一下', '那这个提示呢？']) {
    const live = {}
    f.turn('b', followUp, { live })
    assert.match(live.resident().text, /同步错误提示/)
    f.settle()
  }
  // Project two remains completely isolated.
  const other = {}
  f.turn('c', '优化数据同步', { live: other })
  assert.equal(other.resident().text, '')
  f.settle()
})
