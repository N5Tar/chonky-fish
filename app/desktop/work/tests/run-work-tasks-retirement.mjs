import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { commands } from '../commands.js'
import { openDatabase } from '../database.js'
import { openWorkspace } from '../store.js'

const RETIRED_NAMES = [
  'projectTaskConfig',
  'workTask',
  'workTaskComment',
  'projectTaskCommentSync',
  'work_task_project_status',
  'work_task_comment_order',
  'work_task_unique_thread',
]

function taskHubSchemaObjects(db) {
  return db.prepare(`
    SELECT type, name FROM sqlite_schema
    WHERE name IN (${RETIRED_NAMES.map(() => '?').join(',')})
       OR lower(name) LIKE '%worktask%'
       OR lower(name) LIKE '%projecttask%'
       OR lower(name) LIKE '%work_task%'
    ORDER BY type, name
  `).all(...RETIRED_NAMES)
}

function makeTempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function dbPath(directory) {
  return join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
}

function createLegacyTaskHubTables(db, { includeV35 = true, includeV37 = true, includeV39 = true } = {}) {
  db.exec(`
    CREATE TABLE projectTaskConfig(
      projectId TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
      adapter TEXT NOT NULL DEFAULT '', remoteHost TEXT NOT NULL DEFAULT 'github.com', remoteRef TEXT NOT NULL DEFAULT '', assignee TEXT NOT NULL DEFAULT '',
      authenticatedUser TEXT NOT NULL DEFAULT '', autoDispatch INTEGER NOT NULL DEFAULT 0 CHECK(autoDispatch IN (0,1)),
      initialized INTEGER NOT NULL DEFAULT 0 CHECK(initialized IN (0,1)), defaultProvider TEXT NOT NULL DEFAULT '',
      ${includeV37 ? "defaultModel TEXT NOT NULL DEFAULT '', defaultEffort TEXT NOT NULL DEFAULT ''," : ''}
      defaultBranch TEXT NOT NULL DEFAULT '',
      syncCursor INTEGER NOT NULL DEFAULT 0,
      ${includeV35 ? 'syncHighWater INTEGER NOT NULL DEFAULT 0, syncPage INTEGER NOT NULL DEFAULT 1,' : ''}
      lastSyncAt INTEGER, lastSyncError TEXT NOT NULL DEFAULT '', updatedAt INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE workTask(
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      adapter TEXT NOT NULL, remoteHost TEXT NOT NULL DEFAULT 'github.com', remoteRef TEXT NOT NULL DEFAULT '',
      externalId TEXT NOT NULL, number TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', remoteState TEXT NOT NULL DEFAULT 'open' CHECK(remoteState IN ('open','closed')),
      status TEXT NOT NULL CHECK(status IN ('inbox','running','needs_human','in_review','done','failed')),
      threadId TEXT REFERENCES thread(id) ON DELETE SET NULL, activeTurnId TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '',
      prNumber TEXT NOT NULL DEFAULT '', prUrl TEXT NOT NULL DEFAULT '', lastHandledCommentId TEXT NOT NULL DEFAULT '',
      lastError TEXT NOT NULL DEFAULT '', deliveryBaseline TEXT NOT NULL DEFAULT '',
      remoteUpdatedAt INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL,
      UNIQUE(projectId,adapter,externalId)
    ) STRICT;
    CREATE INDEX work_task_project_status ON workTask(projectId,status,updatedAt DESC);
    CREATE TABLE workTaskComment(
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES workTask(id) ON DELETE CASCADE,
      externalCommentId TEXT, author TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('agent','human')),
      meta TEXT NOT NULL DEFAULT '', body TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'synced' CHECK(syncState IN ('synced','pending','failed')),
      createdAt INTEGER NOT NULL, UNIQUE(taskId,externalCommentId)
    ) STRICT;
    CREATE INDEX work_task_comment_order ON workTaskComment(taskId,createdAt,id);
    ${includeV35 ? `CREATE TABLE projectTaskCommentSync(
      projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, adapter TEXT NOT NULL,
      issueNumber TEXT NOT NULL, nextPage INTEGER NOT NULL CHECK(nextPage >= 0), updatedAt INTEGER NOT NULL,
      PRIMARY KEY(projectId,adapter,issueNumber)
    ) STRICT;` : ''}
    ${includeV39 ? 'CREATE UNIQUE INDEX work_task_unique_thread ON workTask(threadId) WHERE threadId IS NOT NULL;' : ''}
  `)
}

test('new database creates no Task Hub tables or indexes and stays clean across repeated opens', t => {
  const dir = makeTempDir(t, 'cf-retire-new-')
  assert.ok(DESKTOP.work.schema >= 47, 'Task Hub retirement requires the v47 migration')
  for (let i = 0; i < 2; i++) {
    const opened = openDatabase(dir)
    try {
      const { db } = opened
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
      assert.equal(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryMode'), false)
      assert.deepEqual(taskHubSchemaObjects(db), [])
      assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name))
      for (const expected of ['project', 'thread', 'turn', 'message', 'settings', 'issue', 'issueThread', 'issueNote', 'agentRole', 'episodeStream', 'episodeInput', 'turnContext']) {
        assert.ok(tables.has(expected), 'missing table ' + expected)
      }
    } finally {
      opened.close()
    }
  }
})

test('legacy v46 database with Task Hub data drops all tables and indexes while preserving non-Task-Hub data', t => {
  const dir = makeTempDir(t, 'cf-retire-v46-')
  const seeded = openDatabase(dir)
  const timestamp = '2026-12-20T10:00:00.000Z'
  const db = seeded.db
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p1', 'Main', '/tmp/main', '1', '100')
  db.exec("ALTER TABLE thread ADD COLUMN memoryMode TEXT NOT NULL DEFAULT 'enabled' CHECK(memoryMode IN ('enabled','disabled'))")
  db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt,title,memoryMode,memoryHistoryThrough) VALUES('t1','p1','codex','draft-keep',?,'Bound Session','enabled',5)").run(timestamp)
  db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt,title,memoryMode,memoryHistoryThrough) VALUES('t2','p1','codex','disabled-draft',?,'Disabled Session','disabled',7)").run(timestamp)
  db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('u1','t1','in1','codex','completed',?)").run(timestamp)
  db.prepare("UPDATE thread SET turnId='u1' WHERE id='t1'").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('m1','t1','u1','user','','hello issue','completed')").run()
  db.prepare("INSERT INTO issue(id,title,createdAt) VALUES(7,'Local Issue',?)").run(timestamp)
  db.prepare("INSERT INTO issueThread(threadId,issueId) VALUES('t1',7)").run()
  db.prepare("INSERT INTO issueNote(id,issueId,threadId,messageId,kind,text,createdAt) VALUES(9,7,'t1','m1','answer','keep note',?)").run(timestamp)
  db.prepare("INSERT INTO episodeStream(id,threadId,count) VALUES('s1','t1',3)").run()
  db.prepare("UPDATE settings SET noticeLevel='attention', settledRetentionDays=14").run()

  createLegacyTaskHubTables(db)
  db.prepare("INSERT INTO projectTaskConfig(projectId,adapter,remoteRef,assignee,authenticatedUser,autoDispatch,updatedAt) VALUES('p1','github','acme/repo','octocat','octocat',1,1000)").run()
  db.prepare("INSERT INTO workTask(id,projectId,adapter,externalId,number,title,status,threadId,updatedAt) VALUES('wt1','p1','github','42','42','Retire me','in_review','t1',1000)").run()
  db.prepare("INSERT INTO workTaskComment(id,taskId,externalCommentId,author,role,body,syncState,createdAt) VALUES('wc1','wt1','ext1','octocat','human','comment body','synced',1000)").run()
  db.prepare("INSERT INTO projectTaskCommentSync(projectId,adapter,issueNumber,nextPage,updatedAt) VALUES('p1','github','42',2,1000)").run()
  db.exec('PRAGMA user_version = 46')
  assert.ok(taskHubSchemaObjects(db).filter(row => row.type === 'table').length === 4)
  assert.ok(taskHubSchemaObjects(db).filter(row => row.type === 'index' && !row.name.startsWith('sqlite_autoindex_')).length === 3)
  seeded.close()

  // First startup performs the transactional DROP migration; second startup is a clean no-op.
  for (let i = 0; i < 2; i++) {
    const reopened = openDatabase(dir)
    try {
      const conn = reopened.db
      assert.equal(conn.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
      assert.deepEqual(taskHubSchemaObjects(conn), [])
      assert.equal(conn.prepare('PRAGMA foreign_key_check').get(), undefined)
      assert.equal(conn.prepare("SELECT name FROM project WHERE id='p1'").get().name, 'Main')
      assert.equal(conn.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryMode'), false)
      assert.equal(conn.prepare("SELECT title, draft, turnId, memoryHistoryThrough FROM thread WHERE id='t1'").get().title, 'Bound Session')
      assert.equal(conn.prepare("SELECT memoryHistoryThrough FROM thread WHERE id='t1'").get().memoryHistoryThrough, 5)
      assert.equal(conn.prepare("SELECT title, draft, memoryHistoryThrough FROM thread WHERE id='t2'").get().memoryHistoryThrough, null)
      assert.equal(conn.prepare("SELECT draft FROM thread WHERE id='t2'").get().draft, 'disabled-draft')
      assert.equal(conn.prepare("SELECT text FROM message WHERE id='m1'").get().text, 'hello issue')
      assert.equal(conn.prepare('SELECT title FROM issue WHERE id=7').get().title, 'Local Issue')
      assert.equal(conn.prepare("SELECT issueId FROM issueThread WHERE threadId='t1'").get().issueId, 7)
      assert.equal(conn.prepare('SELECT text FROM issueNote WHERE id=9').get().text, 'keep note')
      assert.equal(conn.prepare("SELECT count FROM episodeStream WHERE id='s1'").get().count, 3)
      const settings = conn.prepare('SELECT noticeLevel, settledRetentionDays FROM settings').get()
      assert.equal(settings.noticeLevel, 'attention')
      assert.equal(settings.settledRetentionDays, 14)
    } finally {
      reopened.close()
    }
  }
})

test('partial legacy Task Hub schemas (v34 and v37) drop cleanly without losing v36+ migrations', t => {
  for (const scenario of [
    { version: 34, includeV35: false, includeV37: false, includeV39: false },
    { version: 37, includeV35: true, includeV37: true, includeV39: false },
  ]) {
    const dir = makeTempDir(t, `cf-retire-v${scenario.version}-`)
    const opened = openDatabase(dir)
    opened.db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p1', 'Proj', '/tmp/proj', '1', String(scenario.version))
    createLegacyTaskHubTables(opened.db, scenario)
    opened.db.prepare("INSERT INTO workTask(id,projectId,adapter,externalId,title,status,updatedAt) VALUES('wt1','p1','github','1','Old','inbox',1)").run()
    if (scenario.version < 36) opened.db.exec('ALTER TABLE agentThread DROP COLUMN roleId')
    opened.db.exec(`PRAGMA user_version = ${scenario.version}`)
    opened.close()

    const migrated = openDatabase(dir)
    try {
      const { db } = migrated
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
      assert.deepEqual(taskHubSchemaObjects(db), [])
      assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
      assert.ok(db.prepare('PRAGMA table_info(agentThread)').all().some(c => c.name === 'roleId'))
      assert.ok(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'agyPermission'))
      assert.ok(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryHistoryThrough'))
      assert.ok(db.prepare('PRAGMA table_info(settings)').all().some(c => c.name === 'settledRetentionDays'))
      assert.equal(db.prepare("SELECT name FROM project WHERE id='p1'").get().name, 'Proj')
    } finally {
      migrated.close()
    }
  }
})

test('pre-v34 database upgrades directly to v47 without ever creating Task Hub tables', t => {
  const dir = makeTempDir(t, 'cf-retire-v33-')
  const opened = openDatabase(dir)
  opened.db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p1', 'Early', '/tmp/early', '1', '33')
  opened.db.exec('ALTER TABLE agentThread DROP COLUMN roleId')
  opened.db.exec('PRAGMA user_version = 33')
  opened.close()

  const upgraded = openDatabase(dir)
  try {
    const { db } = upgraded
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.deepEqual(taskHubSchemaObjects(db), [])
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
    assert.ok(db.prepare('PRAGMA table_info(agentThread)').all().some(c => c.name === 'roleId'))
    assert.ok(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'agyPermission'))
    assert.equal(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryMode'), false)
    assert.equal(db.prepare("SELECT name FROM project WHERE id='p1'").get().name, 'Early')
  } finally {
    upgraded.close()
  }
})

test('workspace runtime omits Task Hub fields and rejects retired tasks command while keeping issues active', async t => {
  const dir = makeTempDir(t, 'cf-retire-ws-')
  const project = makeTempDir(t, 'cf-retire-repo-')
  const workspace = openWorkspace({ directory: dir, protectedRoots: [], issuesEnabled: () => true })
  t.after(() => workspace.close())
  assert.equal(commands.has('tasks'), false)
  const snap = workspace.handle({ requestId: randomUUID(), type: 'snapshot' })
  assert.equal(snap.ok, true)
  assert.equal(Object.hasOwn(snap.state, 'tasksEnabled'), false)
  assert.equal(Object.hasOwn(snap.state, 'taskRevision'), false)
  const rejected = workspace.handle({ requestId: randomUUID(), type: 'tasks', input: { action: 'list' } })
  assert.equal(rejected.ok, false)
  const opened = workspace.handle({ requestId: randomUUID(), type: 'openProject', path: project })
  assert.equal(opened.ok, true)
  const issue = workspace.handle({ requestId: randomUUID(), type: 'issues', input: { action: 'create', title: 'Still works' } })
  assert.equal(issue.ok, true)
  // Verify on-disk SQLite file contains no Task Hub objects.
  const inspector = new DatabaseSync(dbPath(dir), { readOnly: true })
  try {
    assert.deepEqual(taskHubSchemaObjects(inspector), [])
  } finally {
    inspector.close()
  }
})
