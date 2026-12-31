import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { recordAgents } from '../agent-threads.ts'
import { openDatabase } from '../database.ts'
import { readMonitorExecution } from '../monitor-execution.ts'

const at = (minute, second = 0) => `2026-12-31T00:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`

function executionDatabase() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE message(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,threadId TEXT NOT NULL,turnId TEXT NOT NULL,role TEXT NOT NULL,title TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL);
    CREATE TABLE agentThread(messageId TEXT PRIMARY KEY,nativeTurnId TEXT,childId TEXT NOT NULL,revision INTEGER NOT NULL,
      nativeSessionId TEXT,instanceId TEXT NOT NULL DEFAULT '',model TEXT NOT NULL DEFAULT '',roleId TEXT,avatar TEXT NOT NULL DEFAULT '',observedAt TEXT);
    CREATE TABLE agentItem(seq INTEGER PRIMARY KEY,messageId TEXT NOT NULL,itemKey TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(messageId,itemKey));
    CREATE TABLE turn(id TEXT PRIMARY KEY,status TEXT NOT NULL,error TEXT NOT NULL DEFAULT '',updatedAt TEXT NOT NULL);
    CREATE TABLE taskAnalysisInput(inputId TEXT PRIMARY KEY,turnId TEXT NOT NULL,waitStartedAt TEXT);
  `)
  return db
}

test('reads exact child messages once and merges overlapping evidenced waits', () => {
  const db = executionDatabase()
  const message = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
  const record = recordAgents(db, message, 'thread-a', 'turn-a')
  const first = record({ agentId: 'agent-a', invocationId: 'invocation-a', status: 'running' }, () => {})
  record({ agentId: 'agent-a', invocationId: 'invocation-a', status: 'completed' }, () => {})
  assert.ok(first)
  assert.equal(db.prepare('SELECT count(*) AS count FROM agentThread').get().count, 1)
  assert.equal(db.prepare('SELECT revision FROM agentThread WHERE messageId=?').get(first.id).revision, 2)

  db.prepare('INSERT INTO turn(id,status,updatedAt) VALUES(?,?,?)').run('turn-a', 'completed', at(10))
  db.prepare('INSERT INTO turn(id,status,updatedAt) VALUES(?,?,?)').run('turn-b', 'completed', at(15))
  db.prepare('INSERT INTO turn(id,status,updatedAt) VALUES(?,?,?)').run('turn-unknown', 'unknown', at(25))
  db.prepare('INSERT INTO taskAnalysisInput(inputId,turnId,waitStartedAt) VALUES(?,?,?)').run('input-a', 'turn-a', at(0))
  db.prepare('INSERT INTO taskAnalysisInput(inputId,turnId,waitStartedAt) VALUES(?,?,?)').run('input-b', 'turn-b', at(5))
  db.prepare('INSERT INTO taskAnalysisInput(inputId,turnId,waitStartedAt) VALUES(?,?,?)').run('input-unknown', 'turn-unknown', at(20))

  const linked = readMonitorExecution(db, ['turn-a', 'turn-a', 'turn-b'])
  assert.equal(linked.children, 1)
  assert.equal(linked.waitMs, 15 * 60_000)
  assert.deepEqual(linked.events, [
    { at: at(0), kind: 'wait' },
    { at: at(5), kind: 'wait' },
    { at: at(10), kind: 'finish', status: 'completed' },
    { at: at(15), kind: 'finish', status: 'completed' },
    { at: db.prepare('SELECT observedAt FROM agentThread').get().observedAt, kind: 'child' },
  ].sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || left.kind.localeCompare(right.kind)))
  assert.equal(readMonitorExecution(db, ['turn-b']).children, 0)
  assert.equal(readMonitorExecution(db, ['turn-b']).waitMs, 10 * 60_000)
  db.close()
})

test('empty input, missing child observation time, and unfinished waits stay unknown', () => {
  const db = executionDatabase()
  db.prepare('INSERT INTO turn(id,status,error,updatedAt) VALUES(?,?,?,?)').run('turn-old', 'unknown', '', at(12))
  db.prepare('INSERT INTO taskAnalysisInput(inputId,turnId,waitStartedAt) VALUES(?,?,?)').run('input-old', 'turn-old', at(0))
  db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
    .run('child-old', 'thread-a', 'turn-old', 'agent', '', '', 'completed')
  db.prepare('INSERT INTO agentThread(messageId,nativeTurnId,childId,revision,observedAt) VALUES(?,?,?,?,NULL)')
    .run('child-old', null, 'child-id', 1)

  assert.deepEqual(readMonitorExecution(db, []), { children: null, waitMs: null, events: [] })
  const unknown = readMonitorExecution(db, ['turn-old'])
  assert.equal(unknown.children, 1)
  assert.equal(unknown.waitMs, null)
  assert.deepEqual(unknown.events, [{ at: at(0), kind: 'wait' }])
  db.prepare('INSERT INTO turn(id,status,error,updatedAt) VALUES(?,?,?,?)')
    .run('turn-crash', 'cancelled', '执行器已断开，后台任务未恢复。', at(12))
  db.prepare('INSERT INTO taskAnalysisInput(inputId,turnId,waitStartedAt) VALUES(?,?,?)').run('input-crash', 'turn-crash', at(0))
  assert.equal(readMonitorExecution(db, ['turn-crash']).waitMs, null)
  assert.equal(readMonitorExecution(db, ['not-selected']).children, 0)
  assert.equal(readMonitorExecution(db, ['not-selected']).waitMs, null)
  db.close()
})

test('v60 additive columns migrate idempotently and clipped databases without agentThread open', t => {
  const directory = mkdtempSync(join(tmpdir(), 'chonkyfish-monitor-execution-migration-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const created = openDatabase(directory, { configurationOnly: true })
  created.db.exec('ALTER TABLE agentThread DROP COLUMN observedAt; ALTER TABLE taskAnalysisInput DROP COLUMN waitStartedAt; PRAGMA user_version=60')
  created.close()

  const migrated = openDatabase(directory, { configurationOnly: true })
  const columns = table => migrated.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)
  assert.ok(columns('agentThread').includes('observedAt'))
  assert.ok(columns('taskAnalysisInput').includes('waitStartedAt'))
  assert.ok(columns('taskAnalysisInput').includes('isRetry'))
  migrated.close()

  const clipped = mkdtempSync(join(tmpdir(), 'chonkyfish-monitor-execution-clipped-'))
  t.after(() => rmSync(clipped, { recursive: true, force: true }))
  const sparse = openDatabase(clipped, { configurationOnly: true })
  sparse.db.exec('DROP TABLE agentItem; DROP TABLE agentThread; PRAGMA user_version=60')
  sparse.close()
  const reopened = openDatabase(clipped, { configurationOnly: true })
  assert.equal(reopened.db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name='agentThread'").get().count, 0)
  assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  reopened.close()
})
