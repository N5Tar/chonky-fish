import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs, {
  existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { createEpisode, reviseEpisode } from '../../../core/modules/memory/episodes.ts'
import { inspectPrivateDirectory } from '../../shared/platform/private-fs.ts'
import { episodePaths } from '../../shared/resources/episodes.ts'
import { createEpisodeStore, readEpisodeCollections } from '../../shared/storage/memory/episodes.ts'
import { openDatabase } from '../work/database.ts'
import { readWorkEpisodes } from '../work/memories/companion-read.ts'

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-search-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

const write = (file, text) => writeFileSync(file, text, { mode: 0o600 })
function stream(home, owner) {
  const paths = episodePaths({ paths: { home }, work: true }, owner)
  for (const dir of [paths.base, paths.root, paths.records]) if (!existsSync(dir)) inspectPrivateDirectory(dir, { create: true })
  write(paths.control, JSON.stringify({ generation: owner, pending: null }))
  function record(letter, topic, { title = topic, prior, sourceId } = {}) {
    const id = letter.repeat(32)
    const doc = createEpisode(id, { sourceId: sourceId ?? id, topic, action: '选色', body: '徽标采用' + topic })
    const { body, ...meta } = prior ? reviseEpisode(doc, { type: 'confirm', prior, basis: id }) : doc
    const file = join(paths.records, '选色-' + title + '-' + id.slice(0, EPISODES.shortId) + EPISODES.extension)
    write(file, '---\n' + JSON.stringify(meta) + '\n---\n' + body + '\n')
    return file
  }
  return { paths, record }
}

test('重启后读取更正中断的记录，异常记录与损坏的会话互不影响，查询不写盘', t => {
  const home = fixture(t)
  const a = 'a'.repeat(32), b = 'b'.repeat(32)
  const { paths, record } = stream(home, a)
  const corrected = record('1', '墨绿', { title: '浅绿' })
  write(paths.control, JSON.stringify({ generation: a, pending: null,
    renaming: { id: '1'.repeat(32), from: basename(corrected) } }))
  record('2', '金色')
  write(record('3', '红色'), 'invalid')
  linkSync(record('4', '粉色'), join(home, 'extra-link'))
  const stale = record('6', '蓝色')
  renameSync(stale, stale.replace('6'.repeat(EPISODES.shortId), '7'.repeat(EPISODES.shortId)))
  record('8', '紫色', { prior: '3'.repeat(32) })
  const other = stream(home, b)
  other.record('5', '银色')
  write(other.paths.control, 'invalid')
  const before = readdirSync(paths.records)
  const records = readEpisodeCollections({ paths: { home }, work: true }, [a, b])
  assert.deepEqual(records.map(row => row.record.topic).sort(), ['墨绿', '金色'].sort())
  assert.deepEqual(readdirSync(paths.records), before)
  assert.match(readFileSync(corrected, 'utf8'), /徽标采用墨绿/)
  assert.equal(existsSync(paths.index), false)
})

test('单条记录损坏只隔离该记录和关联项，其他记录可继续写入，显式清空才移除损坏文件', t => {
  const home = fixture(t), owner = 'a'.repeat(32)
  const { paths, record } = stream(home, owner)
  const damaged = record('1', '墨绿')
  const linked = record('2', '金色', { prior: '1'.repeat(32) })
  record('3', '银色')
  const original = readFileSync(damaged, 'utf8')
  write(damaged, 'invalid')
  const store = createEpisodeStore({ paths: { home }, work: true }, owner)
  const { generation, records } = store.snapshot()
  assert.deepEqual(records.map(row => row.topic), ['银色'])
  const added = store.form(generation, null, [{ sourceId: '4'.repeat(32), topic: '蓝色', action: '选色', body: '徽标采用蓝色' }])
  assert.deepEqual(added.records.map(row => row.topic).sort(), ['银色', '蓝色'].sort())
  assert.equal(readFileSync(damaged, 'utf8'), 'invalid')
  assert.ok(existsSync(linked))
  write(damaged, original)
  assert.equal(store.snapshot().records.length, 4)
  write(damaged, 'invalid')
  assert.equal(store.clear().records.length, 0)
  assert.deepEqual(readdirSync(paths.records), [])
})

test('扫描和清空只处理受管记录，跳过普通笔记和无关硬链接', t => {
  const home = fixture(t), owner = 'a'.repeat(32), resources = { paths: { home }, work: true }
  const { paths, record } = stream(home, owner)
  record('1', '银色')
  const notes = join(paths.records, 'notes.md'), backup = join(paths.records, 'backup.md')
  const memo = 'memo-' + 'f'.repeat(EPISODES.shortId) + EPISODES.extension
  write(notes, '普通笔记')
  write(join(paths.records, memo), '带编号的笔记')
  renameSync(record('2', '墨绿'), backup)
  linkSync(backup, join(home, 'extra-link'))
  const original = readFileSync(backup, 'utf8')
  assert.deepEqual(readEpisodeCollections(resources, [owner]).map(row => row.record.topic), ['银色'])
  const store = createEpisodeStore(resources, owner)
  assert.deepEqual(store.snapshot().records.map(row => row.topic), ['银色'])
  store.clear()
  assert.deepEqual(readdirSync(paths.records).sort(), ['backup.md', memo, 'notes.md'])
  assert.equal(readFileSync(notes, 'utf8'), '普通笔记')
  assert.equal(readFileSync(join(paths.records, memo), 'utf8'), '带编号的笔记')
  assert.equal(readFileSync(backup, 'utf8'), original)
})

test('遗忘后不从同目录的前缀备份恢复，清空保留备份和带日期编号的笔记', t => {
  const home = fixture(t), owner = 'a'.repeat(32), resources = { paths: { home }, work: true }
  const { records } = episodePaths(resources, owner)
  const store = createEpisodeStore(resources, owner)
  const { generation } = store.snapshot()
  const { value: [id] } = store.form(generation, null, [
    { sourceId: '1'.repeat(32), topic: '吉他', action: '购买', body: '买了一把吉他' },
  ])
  const [name] = readdirSync(records)
  const original = readFileSync(join(records, name))
  const backup = join(records, 'backup-' + name), note = join(records, 'project-plan-202612271501.md')
  write(backup, original)
  write(note, '项目计划')

  assert.deepEqual(store.change(generation, id, 1, { type: 'forget' }).records, [])
  assert.equal(existsSync(join(records, name)), false)
  assert.deepEqual(readEpisodeCollections(resources, [owner]), [])
  const reopened = createEpisodeStore(resources, owner)
  assert.deepEqual(reopened.snapshot().records, [])
  reopened.clear()
  assert.deepEqual(readFileSync(backup), original)
  assert.equal(readFileSync(note, 'utf8'), '项目计划')
})

test('更名中断只恢复已登记的原文件，后来占用同名路径的其他文件不参与清空', t => {
  const home = fixture(t), owner = 'a'.repeat(32), resources = { paths: { home }, work: true }
  const { paths, record } = stream(home, owner)
  const current = record('1', '浅绿')
  const store = createEpisodeStore(resources, owner)
  const rename = fs.renameSync
  try {
    fs.renameSync = (from, to) => {
      if (from === current) throw new Error('interrupted rename')
      return rename(from, to)
    }
    syncBuiltinESMExports()
    assert.throws(() => store.change(owner, '1'.repeat(32), 1, {
      type: 'correct', basis: '2'.repeat(32), input: { action: '选色', topic: '墨绿', body: '徽标改用墨绿' },
    }), /interrupted rename/)
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  const backup = join(paths.records, 'backup-' + basename(current))
  write(backup, readFileSync(current))
  assert.deepEqual(readEpisodeCollections(resources, [owner]).map(row => row.record.topic), ['墨绿'])
  assert.ok(existsSync(current))
  assert.deepEqual(store.snapshot().records.map(row => row.topic), ['墨绿'])
  assert.equal(existsSync(current), false)
  assert.equal(JSON.parse(readFileSync(paths.control, 'utf8')).renaming, undefined)
  const corrected = join(paths.records, basename(current).replace('浅绿', '墨绿'))
  renameSync(corrected, join(home, 'saved.md'))
  write(corrected, '其他笔记')
  store.clear()
  assert.equal(readFileSync(corrected, 'utf8'), '其他笔记')
  assert.ok(existsSync(backup))
})

test('来源文件丢失时保留关联记录，独立记录仍可读写，恢复来源后关联可用', t => {
  const home = fixture(t), owner = 'a'.repeat(32), resources = { paths: { home }, work: true }
  const { paths, record } = stream(home, owner)
  const prior = '1'.repeat(32), source = record('1', '墨绿'), backup = join(home, 'source.md')
  const linked = record('2', '金色', { prior })
  record('3', '银色')
  record('5', '紫色', { prior: '2'.repeat(32) })
  renameSync(source, backup)
  assert.deepEqual(readEpisodeCollections(resources, [owner]).map(row => row.record.topic), ['银色'])
  const store = createEpisodeStore(resources, owner)
  const { generation, records } = store.snapshot()
  assert.deepEqual(records.map(row => row.topic), ['银色'])
  const added = store.form(generation, null, [{ sourceId: '4'.repeat(32), topic: '蓝色', action: '选色', body: '徽标采用蓝色' }])
  assert.deepEqual(added.records.map(row => row.topic).sort(), ['银色', '蓝色'].sort())
  assert.ok(existsSync(linked))
  renameSync(backup, source)
  const restored = store.snapshot().records
  assert.equal(restored.find(row => row.topic === '金色').prior.id, prior)
  assert.equal(restored.find(row => row.topic === '紫色').prior.id, '2'.repeat(32))
  renameSync(source, backup)
  store.clear()
  assert.deepEqual(readdirSync(paths.records), [])
})

test('超限记录、来源重复的双方和环路均隔离，独立记录可查，清空不受阻', t => {
  const home = fixture(t), owner = 'a'.repeat(32), resources = { paths: { home }, work: true }
  const { paths, record } = stream(home, owner)
  const oversized = record('1', '墨绿')
  const store = createEpisodeStore(resources, owner)
  assert.equal(store.snapshot().records.length, 1)
  write(oversized, 'x'.repeat(EPISODES.maxBytes + 1))
  record('2', '红色')
  record('3', '粉色', { sourceId: '2'.repeat(32) })
  record('4', '金色', { prior: '5'.repeat(32) })
  record('5', '紫色', { prior: '4'.repeat(32) })
  record('6', '银色')
  assert.deepEqual(readEpisodeCollections(resources, [owner]).map(row => row.record.topic), ['银色'])
  assert.deepEqual(store.snapshot().records.map(row => row.topic), ['银色'])
  assert.equal(readdirSync(paths.records).length, 6)
  store.clear()
  assert.deepEqual(readdirSync(paths.records), [])
})

test('中断删除的来源已消失，先解除所有关联并保留记录，再完成删除', t => {
  const home = fixture(t), owner = 'a'.repeat(32), resources = { paths: { home }, work: true }
  const { paths, record } = stream(home, owner)
  const prior = '1'.repeat(32)
  record('2', '金色', { prior })
  record('3', '银色', { prior })
  write(paths.control, JSON.stringify({ generation: owner, pending: prior }))
  const rows = readEpisodeCollections(resources, [owner]).map(row => row.record).sort((a, b) => a.id.localeCompare(b.id))
  assert.deepEqual(rows.map(row => row.relation), ['withdrawn', 'withdrawn'])
  assert.equal(JSON.parse(readFileSync(paths.control, 'utf8')).pending, prior)
  const store = createEpisodeStore(resources, owner)
  assert.deepEqual(store.snapshot().records, rows)
  assert.equal(JSON.parse(readFileSync(paths.control, 'utf8')).pending, null)
  assert.deepEqual(store.snapshot().records, rows)
})

test('Windows 在权限核验期间更换同名回滚日志并推进另一会话进度，重新验权后仍能检索', {
  skip: process.platform !== 'win32',
}, t => {
  const root = fixture(t)
  const { db, close } = openDatabase(root)
  const original = childProcess.execFileSync
  try {
    const home = join(root, DESKTOP.files.workDirectory)
    const journal = join(home, DESKTOP.files.workStore) + '-journal'
    const a = 'a'.repeat(32), b = 'b'.repeat(32)
    db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p', 'demo', home, '1', '1')
    for (const id of [a, b]) {
      db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES(?,?,?,?,?)').run(id, 'p', 'codex', '', 'now')
      db.prepare('INSERT INTO episodeStream(id,threadId,count) VALUES(?,?,1)').run(id, id)
    }
    stream(home, a).record('1', '墨绿')
    const other = stream(home, b)
    other.record('2', '银色')
    const start = 'BEGIN IMMEDIATE; UPDATE settings SET revision=revision+1'
    db.exec(start)
    const inode = statSync(journal, { bigint: true }).ino
    let journals = 0, states = 0
    // Run the real ACL checker, then change the file before the post-check.
    // This exercises both races deterministically, without timer assumptions.
    childProcess.execFileSync = (file, args, options) => {
      const result = original(file, args, options)
      const { paths } = JSON.parse(options.env.CHONKYFISH_FS_REQUEST)
      if (paths.includes(journal) && ++journals === 1) db.exec('COMMIT; ' + start)
      if (paths.includes(other.paths.control) && ++states === 1) {
        write(other.paths.temporary, JSON.stringify({ generation: b, pending: null, through: a }))
        renameSync(other.paths.temporary, other.paths.control)
      }
      return result
    }
    syncBuiltinESMExports()
    const hits = readWorkEpisodes(root, { subject: '徽标' }, 'p')
    assert.deepEqual(hits.map(record => record.topic).sort(), ['墨绿', '银色'].sort())
    assert.notEqual(statSync(journal, { bigint: true }).ino, inode)
    assert.equal(journals, 2)
    assert.equal(states, 2)
  } finally {
    childProcess.execFileSync = original
    syncBuiltinESMExports()
    close()
  }
})
