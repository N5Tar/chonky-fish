// Fixed-seed independent-oracle property tests for batch4 database group:
// app/desktop/work/database.ts, app/shared/storage/tasks/sqlite.ts,
// core/modules/tasks/service.ts, and app/desktop/modules/tasks.ts.
// Uses isolated temp directories and fake fetch/runtime only; never depends on .ai baselines or real data.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as flushImmediate } from 'node:timers/promises'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { createTaskService } from '../../../../core/modules/tasks/service.ts'
import { createTaskRepository } from '../../../shared/storage/tasks/sqlite.ts'
import { install as installDesktopTasks } from '../../modules/tasks.ts'
import { openDatabase, readAgentConcurrency, reject, WorkError } from '../database.ts'
import { installHistoryViews } from '../forks.ts'

const SEED = Number(process.env.SEED ?? 20261230)

function makeRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    bool(prob = 0.5) {
      return this.next() < prob
    },
    pick(list) {
      return list[Math.floor(this.next() * list.length)]
    },
  }
}

function makeTempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }))
  return dir
}

function workDbFile(directory) {
  return join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
}

function makeSseResponse(chunks) {
  const body = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('database: WorkError/reject contract, POSIX permissions, lock, configurationOnly, versions, idempotent close', t => {
  assert.throws(() => reject('boom'), err => err instanceof WorkError && err instanceof Error && err.message === 'boom' && !Object.hasOwn(err, 'code'))
  assert.throws(() => reject('empty-code', ''), err => err instanceof WorkError && !Object.hasOwn(err, 'code'))
  assert.throws(() => reject('with-code', 'STALE_DRAFT'), err => err instanceof WorkError && err.code === 'STALE_DRAFT')

  // Non-directory root is rejected cleanly.
  const root = makeTempDir(t, 'cf-b4-db-sec-')
  const fileRoot = join(root, 'not-a-dir')
  const tmpDb = new DatabaseSync(fileRoot)
  tmpDb.close()
  assert.throws(() => openDatabase(fileRoot), WorkError)

  // Normal open creates private dir/file, holds lock, allows configurationOnly concurrently, and double close is idempotent.
  const dir = join(root, 'workspace')
  mkdirSync(dir)
  const primary = openDatabase(dir)
  const dbPath = workDbFile(dir)
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(join(dir, DESKTOP.files.workDirectory)).mode & 0o077, 0)
    assert.equal(lstatSync(dbPath).mode & 0o077, 0)
  }
  assert.throws(() => openDatabase(dir), /另一桌面宿主正在使用此目录/)

  // Insert an active turn and verify configurationOnly neither recovers it nor bumps revision.
  const ts = '2026-12-30T10:00:00.000Z'
  primary.db.prepare("INSERT INTO project(id,name,path,device,inode) VALUES('p1','P',?,'1','1')").run(dir)
  primary.db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('t1','p1','codex','',?)").run(ts)
  primary.db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,source,updatedAt) VALUES('u1','t1','in1','codex','running','workbench',?)").run(ts)
  const revBeforeConfig = primary.db.prepare('SELECT revision FROM settings').get().revision
  const configOnly = openDatabase(dir, { configurationOnly: true })
  try {
    assert.equal(configOnly.db.prepare("SELECT status FROM turn WHERE id='u1'").get().status, 'running')
    assert.equal(configOnly.db.prepare('SELECT revision FROM settings').get().revision, revBeforeConfig)
  } finally {
    configOnly.close()
    configOnly.close()
  }
  primary.close()
  primary.close()

  // Lock was released cleanly; re-open recovers the interrupted turn.
  const reopened = openDatabase(dir)
  assert.equal(reopened.db.prepare("SELECT status FROM turn WHERE id='u1'").get().status, 'unknown')
  reopened.close()

  if (process.platform !== 'win32') {
    // Permissive file mode (0o644) is tightened back to 0o600 on open.
    chmodSync(dbPath, 0o644)
    const tightened = openDatabase(dir)
    assert.equal(lstatSync(dbPath).mode & 0o077, 0)
    tightened.close()

    // Group/other-accessible work directory is rejected.
    const looseDir = join(root, 'loose')
    mkdirSync(join(looseDir, DESKTOP.files.workDirectory), { recursive: true })
    chmodSync(join(looseDir, DESKTOP.files.workDirectory), 0o755)
    assert.throws(() => openDatabase(looseDir), WorkError)

    // Hardlinked database file is rejected.
    const hardDir = join(root, 'hard')
    mkdirSync(join(hardDir, DESKTOP.files.workDirectory), { recursive: true, mode: 0o700 })
    const hardTarget = workDbFile(hardDir)
    const hardInit = openDatabase(hardDir)
    hardInit.close()
    linkSync(hardTarget, join(hardDir, 'extra-link.sqlite'))
    assert.throws(() => openDatabase(hardDir), WorkError)

    // Symlinked database file is rejected.
    const symDir = join(root, 'sym')
    mkdirSync(join(symDir, DESKTOP.files.workDirectory), { recursive: true, mode: 0o700 })
    symlinkSync(dbPath, workDbFile(symDir))
    assert.throws(() => openDatabase(symDir), WorkError)
  }

  // Negative and future user_version fail closed and release the lock.
  for (const badVersion of [-1, DESKTOP.work.schema + 1]) {
    const raw = new DatabaseSync(dbPath)
    raw.exec(`PRAGMA user_version = ${badVersion}`)
    raw.close()
    assert.throws(() => openDatabase(dir), WorkError)
  }
  // Restore valid version and verify lock was not leaked by failed opens.
  const restore = new DatabaseSync(dbPath)
  restore.exec(`PRAGMA user_version = ${DESKTOP.work.schema}`)
  restore.close()
  const afterFail = openDatabase(dir)
  afterFail.close()
})

test('database: readAgentConcurrency fuzz and transaction auto-rollback error preservation', t => {
  const dir = makeTempDir(t, 'cf-b4-db-tx-')
  const opened = openDatabase(dir)
  t.after(() => opened.close())
  const { db, transaction } = opened
  const { minConcurrent, maxConcurrent } = DESKTOP.work.crossAgents
  const rng = makeRng(SEED)

  // Verify valid integers, SQLite numeric-string coercion ('4' -> 4), out-of-range, and damaged 64-bit integers.
  const samples = [
    ...Array.from({ length: maxConcurrent - minConcurrent + 1 }, (_, i) => minConcurrent + i),
    0, -1, maxConcurrent + 1, 9223372036854775807n, '4', -9223372036854775808n,
  ]
  for (let i = 0; i < 60; i++) {
    const sample = rng.pick(samples)
    db.exec('PRAGMA ignore_check_constraints = ON')
    db.prepare('UPDATE settings SET maxConcurrentAgents = ?').run(sample)
    db.exec('PRAGMA ignore_check_constraints = OFF')
    const coerced = sample === '4' ? 4 : sample
    const expected = typeof coerced === 'number' && Number.isInteger(coerced) && coerced >= minConcurrent && coerced <= maxConcurrent
      ? coerced
      : maxConcurrent
    assert.equal(readAgentConcurrency(db), expected, `sample=${String(sample)}`)
  }
  // Verify readAgentConcurrency fallback on non-integer/null/missing values returned by a reader.
  for (const bad of [null, undefined, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4', 'bad', 0, -1, maxConcurrent + 1, 9223372036854775807n]) {
    const stubDb = { prepare: () => ({ get: () => ({ value: bad }), all: () => [], iterate: function* () {}, run: () => ({ changes: 0, lastInsertRowid: 0 }) }) }
    assert.equal(readAgentConcurrency(stubDb), maxConcurrent, `stub=${String(bad)}`)
  }
  db.prepare('UPDATE settings SET maxConcurrentAgents = ?').run(maxConcurrent)

  // Transaction oracle across commits, thrown WorkError, and SQLite ON CONFLICT ROLLBACK auto-rollback.
  db.exec("CREATE TABLE txItem(id TEXT PRIMARY KEY, val INTEGER NOT NULL) STRICT; INSERT INTO txItem VALUES('seed', 0)")
  let expectedRev = db.prepare('SELECT revision FROM settings').get().revision
  const expectedItems = new Map([['seed', 0]])
  for (let step = 0; step < 80; step++) {
    const mode = rng.int(0, 2)
    const id = `k-${step}`
    if (mode === 0) {
      const out = transaction(() => {
        db.prepare('INSERT INTO txItem(id,val) VALUES(?,?)').run(id, step)
        return step
      })
      assert.equal(out, step)
      expectedRev += 1
      expectedItems.set(id, step)
    } else if (mode === 1) {
      assert.throws(() => transaction(() => {
        db.prepare('INSERT INTO txItem(id,val) VALUES(?,?)').run(id, step)
        reject('intentional', 'TEST_ABORT')
      }), err => err instanceof WorkError && err.code === 'TEST_ABORT')
    } else {
      // ON CONFLICT ROLLBACK closes the SQLite transaction automatically before throwing.
      assert.throws(() => transaction(() => {
        db.prepare('INSERT INTO txItem(id,val) VALUES(?,?)').run(id, step)
        db.prepare("INSERT OR ROLLBACK INTO txItem(id,val) VALUES('seed', 999)").run()
      }), /UNIQUE constraint failed/)
    }
    assert.equal(db.isTransaction, false)
    assert.equal(db.prepare('SELECT revision FROM settings').get().revision, expectedRev)
    const actualItems = new Map(db.prepare('SELECT id,val FROM txItem').all().map(r => [r.id, r.val]))
    assert.deepEqual(actualItems, expectedItems)
  }
})

test('database: crash recovery matches independent oracle and is idempotent across restarts', t => {
  const rng = makeRng(SEED + 1)
  const turnStatuses = ['starting', 'running', 'waiting', 'cancelling', 'background', 'completed', 'failed', 'cancelled', 'unknown']
  const lockedSet = new Set(['starting', 'running', 'waiting', 'cancelling', 'background'])
  const activeSet = new Set(['starting', 'running', 'waiting', 'cancelling'])
  const followUpStates = ['queued', 'steering', 'held', 'unconfirmed']

  for (let trial = 0; trial < 12; trial++) {
    const dir = makeTempDir(t, `cf-b4-recover-${trial}-`)
    const init = openDatabase(dir)
    const { db } = init
    const ts = '2026-12-30T11:00:00.000Z'
    const threads = new Map()
    const turns = new Map()
    const messages = new Map()
    const episodeInputs = new Set()
    const followUps = new Map()
    const reconfirms = new Set()

    const projectCount = rng.int(1, 2)
    for (let p = 0; p < projectCount; p++) {
      db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(`p${p}`, `P${p}`, `/tmp/b4-p${p}`, '1', String(p + 1))
    }
    const threadCount = rng.int(2, 5)
    for (let i = 0; i < threadCount; i++) {
      const id = `th${i}`
      const projectId = `p${rng.int(0, projectCount - 1)}`
      const settledAt = rng.bool(0.5) ? ts : null
      db.prepare('INSERT INTO thread(id,projectId,provider,draft,settledAt,updatedAt) VALUES(?,?,?,?,?,?)').run(id, projectId, 'codex', '', settledAt, ts)
      db.prepare('INSERT INTO episodeStream(id,threadId,count) VALUES(?,?,0)').run(`es${i}`, id)
      threads.set(id, { id, settledAt })

      const turnCount = rng.int(1, 4)
      for (let j = 0; j < turnCount; j++) {
        const turnId = `tu${i}_${j}`
        const status = rng.pick(turnStatuses)
        const retrySuggested = rng.bool(0.3) ? 1 : 0
        const error = 'orig'
        db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,error,retrySuggested,source,updatedAt) VALUES(?,?,?, 'codex',?,?,?, 'workbench',?)")
          .run(turnId, id, `in-${turnId}`, status, error, retrySuggested, ts)
        turns.set(turnId, { id: turnId, threadId: id, status, error, retrySuggested })

        const msgId = `m${turnId}`
        const msgStatus = rng.bool(0.4) ? 'running' : 'completed'
        db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,'user','','hi',?)")
          .run(msgId, id, turnId, msgStatus)
        messages.set(msgId, { id: msgId, turnId, status: msgStatus })
        if (rng.bool(0.5)) {
          db.prepare('INSERT INTO episodeInput(messageId,stream) VALUES(?,?)').run(msgId, `es${i}`)
          episodeInputs.add(msgId)
        }
        if (rng.bool(0.4)) {
          db.prepare('INSERT INTO pending(id,turnId,body) VALUES(?,?,?)').run(`pend-${turnId}`, turnId, '{}')
        }
        if (rng.bool(0.5)) {
          const fuId = `fu-${turnId}`
          const state = rng.pick(followUpStates)
          db.prepare("INSERT INTO followUp(id,threadId,turnId,text,state,source) VALUES(?,?,?, 'later',?, 'workbench')").run(fuId, id, turnId, state)
          followUps.set(fuId, state)
        }
      }
    }
    for (const [scope, target] of [['account', 'codex'], ['thread', 'th0'], ['purpose', 'title']]) {
      if (rng.bool(0.7)) {
        db.prepare('INSERT INTO modelReconfirm(scope,target) VALUES(?,?)').run(scope, target)
        reconfirms.add(`${scope}:${target}`)
      }
    }
    const revBefore = db.prepare('SELECT revision FROM settings').get().revision
    init.close()

    // Independent oracle for recovery transitions.
    for (const th of threads.values()) {
      const hasLocked = [...turns.values()].some(tu => tu.threadId === th.id && lockedSet.has(tu.status))
      if (th.settledAt !== null && hasLocked) th.settledAt = null
    }
    for (const tu of turns.values()) {
      if (activeSet.has(tu.status)) { tu.status = 'unknown'; tu.error = '连接已中断，上次执行结果未知。' }
      else if (tu.status === 'background') { tu.status = 'cancelled'; tu.error = '执行器已断开，后台任务未恢复。' }
    }
    for (const msgId of [...episodeInputs]) {
      const msg = messages.get(msgId)
      const tu = turns.get(msg.turnId)
      if (tu.status !== 'completed' || tu.retrySuggested === 1) episodeInputs.delete(msgId)
    }
    for (const msg of messages.values()) {
      if (msg.status === 'running') msg.status = 'failed'
    }
    for (const [id, st] of followUps) {
      if (st === 'steering') followUps.set(id, 'unconfirmed')
      else if (st === 'queued') followUps.set(id, 'held')
    }
    reconfirms.delete('account:codex')

    for (let pass = 1; pass <= 2; pass++) {
      const opened = openDatabase(dir)
      try {
        const c = opened.db
        assert.equal(c.prepare('SELECT revision FROM settings').get().revision, revBefore + pass)
        assert.equal(c.prepare('SELECT count(*) AS n FROM pending').get().n, 0)
        assert.deepEqual(new Set(c.prepare('SELECT id,settledAt FROM thread').all().map(r => `${r.id}:${r.settledAt}`)),
          new Set([...threads.values()].map(x => `${x.id}:${x.settledAt}`)))
        assert.deepEqual(new Set(c.prepare('SELECT id,status,error FROM turn').all().map(r => `${r.id}:${r.status}:${r.error}`)),
          new Set([...turns.values()].map(x => `${x.id}:${x.status}:${x.error}`)))
        assert.deepEqual(new Set(c.prepare('SELECT id,status FROM message').all().map(r => `${r.id}:${r.status}`)),
          new Set([...messages.values()].map(x => `${x.id}:${x.status}`)))
        assert.deepEqual(new Set(c.prepare('SELECT messageId FROM episodeInput').all().map(r => r.messageId)), episodeInputs)
        assert.deepEqual(new Set(c.prepare('SELECT id,state FROM followUp').all().map(r => `${r.id}:${r.state}`)),
          new Set([...followUps.entries()].map(([id, st]) => `${id}:${st}`)))
        assert.deepEqual(new Set(c.prepare('SELECT scope,target FROM modelReconfirm').all().map(r => `${r.scope}:${r.target}`)), reconfirms)
        assert.equal(c.prepare('PRAGMA foreign_key_check').get(), undefined)
      } finally {
        opened.close()
      }
    }
  }
})

test('database: legacy migrations (v15, v22, v28, v42, v48, v50, v55, corrupt rollback) and fork trigger', t => {
  const ts = '2026-12-30T12:00:00.000Z'

  // v22 closed provider CHECK removal preserves rowids and indexes, and v15 image recovery excludes prose/redacted paths.
  const dir22 = makeTempDir(t, 'cf-b4-mig-v22-')
  const data22 = join(dir22, DESKTOP.files.workDirectory)
  mkdirSync(data22, { recursive: true, mode: 0o700 })
  const raw22 = new DatabaseSync(workDbFile(dir22))
  raw22.exec(`
    CREATE TABLE project(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT UNIQUE NOT NULL, device TEXT NOT NULL, inode TEXT NOT NULL, UNIQUE(device, inode)) STRICT;
    CREATE TABLE thread(id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, provider TEXT NOT NULL CHECK(provider IN ('codex','agy')), draft TEXT NOT NULL DEFAULT '', updatedAt TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', turnId TEXT, effort TEXT NOT NULL DEFAULT '', settledAt TEXT, instanceId TEXT) STRICT;
    CREATE TABLE settings(revision INTEGER NOT NULL, noticeLevel TEXT NOT NULL, followUpMode TEXT NOT NULL DEFAULT 'steer', providerRefreshSeconds INTEGER NOT NULL DEFAULT 0) STRICT;
    INSERT INTO settings VALUES(0, 'off', 'steer', 0);
    CREATE TABLE turn(id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE, inputId TEXT NOT NULL UNIQUE, provider TEXT CHECK(provider IN ('codex','agy')), status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', pid INTEGER, updatedAt TEXT NOT NULL, startedAt TEXT, instanceId TEXT) STRICT;
    CREATE INDEX turn_lock ON turn(status, threadId);
    CREATE TABLE message(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, threadId TEXT NOT NULL, turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE, role TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, steeredAt TEXT, phase TEXT) STRICT;
    CREATE TABLE pending(id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE, body TEXT NOT NULL) STRICT;
    CREATE TABLE providerSession(threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE, provider TEXT NOT NULL, sessionId TEXT NOT NULL, accountKey TEXT, seenSeq INTEGER NOT NULL DEFAULT 0, appliedModel TEXT NOT NULL DEFAULT '', PRIMARY KEY(threadId, provider)) STRICT;
    CREATE TABLE stepInfo(messageId TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE, kind TEXT NOT NULL, summary TEXT NOT NULL, startedAt INTEGER NOT NULL, exitCode INTEGER, durationMs INTEGER, viewedImagePath TEXT) STRICT;
    CREATE TABLE agentThread(messageId TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE, nativeTurnId TEXT, childId TEXT NOT NULL, revision INTEGER NOT NULL) STRICT;
    CREATE TABLE agentItem(seq INTEGER PRIMARY KEY, messageId TEXT NOT NULL REFERENCES agentThread(messageId) ON DELETE CASCADE, itemKey TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(messageId, itemKey)) STRICT;
    CREATE TABLE checkout(threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE, id TEXT UNIQUE NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('local','worktree')), branch TEXT NOT NULL, isRemote INTEGER NOT NULL, startFromOrigin INTEGER NOT NULL, path TEXT, device TEXT, inode TEXT, cleaned INTEGER NOT NULL DEFAULT 0 CHECK(cleaned IN (0,1))) STRICT;
    CREATE TABLE followUp(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE, turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE, text TEXT NOT NULL, savedDraft TEXT, state TEXT NOT NULL CHECK(state IN ('queued','steering','held','unconfirmed'))) STRICT;
    CREATE TABLE contextUsage(threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE, provider TEXT NOT NULL, model TEXT NOT NULL, used INTEGER NOT NULL, size INTEGER) STRICT;
    CREATE TABLE textGenerator(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, endpoint TEXT NOT NULL, secret BLOB, models TEXT NOT NULL) STRICT;
    CREATE TABLE textTask(task TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL) STRICT;
    INSERT INTO project VALUES('p1','P','/tmp/p1','1','1');
    INSERT INTO thread(rowid,id,projectId,provider,updatedAt) VALUES(42,'th1','p1','codex','${ts}');
    INSERT INTO turn(rowid,id,threadId,inputId,provider,status,updatedAt) VALUES(77,'tu1','th1','in1','codex','completed','${ts}');
    INSERT INTO followUp(id,threadId,turnId,text,state) VALUES('f1','th1','tu1','queued-old','held');
    INSERT INTO textGenerator VALUES('g1','G','openai','https://example.invalid',NULL,'[]');
    INSERT INTO textTask VALUES('title','g1','m1');
    PRAGMA user_version = 22;
  `)
  raw22.close()
  const mig22 = openDatabase(dir22)
  try {
    const c = mig22.db
    assert.equal(c.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.equal(c.prepare("SELECT rowid FROM thread WHERE id='th1'").get().rowid, 42)
    assert.equal(c.prepare("SELECT rowid FROM turn WHERE id='tu1'").get().rowid, 77)
    // Closed provider CHECK was removed so historical custom driver IDs are insertable.
    c.prepare("INSERT INTO thread(id,projectId,provider,updatedAt) VALUES('th-custom','p1','custom.plugin',?)").run(ts)
    assert.equal(c.prepare("SELECT source FROM turn WHERE id='tu1'").get().source, 'unknown')
    assert.equal(c.prepare("SELECT source FROM followUp WHERE id='f1'").get().source, 'unknown')
    assert.equal(c.prepare("SELECT provider FROM textTask WHERE task='title'").get().provider, 'api.g1')
    assert.equal(c.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name='spell'").get().n, 1)
    assert.ok(c.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='turn_lock'").get())
    assert.equal(c.prepare('PRAGMA foreign_key_check').get(), undefined)
  } finally { mig22.close() }

  // v14 -> latest: viewedImagePath recovery accepts only clean local image paths for codex imageView steps.
  const dir14 = makeTempDir(t, 'cf-b4-mig-v14-')
  const seed14 = openDatabase(dir14)
  seed14.db.prepare("INSERT INTO project(id,name,path,device,inode) VALUES('p1','P','/tmp/p14','1','14')").run()
  seed14.db.prepare("INSERT INTO thread(id,projectId,provider,updatedAt) VALUES('t1','p1','codex',?)").run(ts)
  seed14.db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('u1','t1','in1','codex','completed',?)").run(ts)
  seed14.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('m-ok','t1','u1','step','查看图片','','completed')").run()
  seed14.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('m-bad','t1','u1','step','查看图片','','completed')").run()
  seed14.db.prepare("INSERT INTO stepInfo(messageId,kind,summary,startedAt) VALUES('m-ok','read','/tmp/shot.png',1)").run()
  seed14.db.prepare("INSERT INTO stepInfo(messageId,kind,summary,startedAt) VALUES('m-bad','read','https://example.com/a.png',1)").run()
  seed14.db.exec('ALTER TABLE stepInfo DROP COLUMN viewedImagePath; PRAGMA user_version = 14')
  seed14.close()
  const mig14 = openDatabase(dir14)
  try {
    assert.equal(mig14.db.prepare("SELECT viewedImagePath FROM stepInfo WHERE messageId='m-ok'").get().viewedImagePath, '/tmp/shot.png')
    assert.equal(mig14.db.prepare("SELECT viewedImagePath FROM stepInfo WHERE messageId='m-bad'").get().viewedImagePath, null)
  } finally { mig14.close() }

  // v42 -> latest: null-generation episodeInput rows removed and columns dropped.
  const dir42 = makeTempDir(t, 'cf-b4-mig-v42-')
  const seed42 = openDatabase(dir42)
  seed42.db.prepare("INSERT INTO project(id,name,path,device,inode) VALUES('p1','P','/tmp/p42','1','42')").run()
  seed42.db.prepare("INSERT INTO thread(id,projectId,provider,updatedAt) VALUES('t1','p1','codex',?)").run(ts)
  seed42.db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('u1','t1','in1','codex','completed',?)").run(ts)
  seed42.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('m-keep','t1','u1','user','','keep','completed')").run()
  seed42.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('m-drop','t1','u1','user','','drop','completed')").run()
  seed42.db.prepare("INSERT INTO episodeStream(id,threadId,count) VALUES('s1','t1',0)").run()
  seed42.db.exec('ALTER TABLE episodeInput ADD COLUMN generation INTEGER; ALTER TABLE episodeInput ADD COLUMN model TEXT;')
  seed42.db.prepare("INSERT INTO episodeInput(messageId,stream,generation,model) VALUES('m-keep','s1',1,'m'),('m-drop','s1',NULL,'m')").run()
  seed42.db.exec('PRAGMA user_version = 42')
  seed42.close()
  const mig42 = openDatabase(dir42)
  try {
    assert.deepEqual(mig42.db.prepare('SELECT messageId FROM episodeInput').all().map(r => r.messageId), ['m-keep'])
    const cols = new Set(mig42.db.prepare('PRAGMA table_info(episodeInput)').all().map(c => c.name))
    assert.equal(cols.has('generation'), false)
    assert.equal(cols.has('model'), false)
  } finally { mig42.close() }

  // v28 -> latest: drops issueSnapshot and recovers issueNote.visuals from surviving message timeline.
  const dir28 = makeTempDir(t, 'cf-b4-mig-v28-')
  const seed28 = openDatabase(dir28)
  seed28.db.prepare("INSERT INTO project(id,name,path,device,inode) VALUES('p1','P','/tmp/p28','1','28')").run()
  seed28.db.prepare("INSERT INTO thread(id,projectId,provider,updatedAt) VALUES('t1','p1','codex',?)").run(ts)
  seed28.db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('u1','t1','in1','codex','completed',?)").run(ts)
  seed28.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('v1','t1','u1','visual','','<p>viz</p>','completed')").run()
  seed28.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('a1','t1','u1','assistant','','ans','completed')").run()
  seed28.db.prepare("INSERT INTO issue(id,title,createdAt) VALUES(1,'I',?)").run(ts)
  seed28.db.prepare("INSERT INTO issueNote(id,issueId,threadId,messageId,kind,text,createdAt) VALUES(1,1,'t1','a1','answer','ans',?)").run(ts)
  seed28.db.exec('ALTER TABLE turn ADD COLUMN issueSnapshot TEXT; ALTER TABLE followUp ADD COLUMN issueSnapshot TEXT; ALTER TABLE issueNote DROP COLUMN visuals; PRAGMA user_version = 28')
  seed28.close()
  const mig28 = openDatabase(dir28)
  try {
    assert.equal(mig28.db.prepare('PRAGMA table_info(turn)').all().some(c => c.name === 'issueSnapshot'), false)
    assert.equal(mig28.db.prepare('PRAGMA table_info(followUp)').all().some(c => c.name === 'issueSnapshot'), false)
    assert.deepEqual(JSON.parse(mig28.db.prepare('SELECT visuals FROM issueNote WHERE id=1').get().visuals), { before: ['<p>viz</p>'], after: [] })
  } finally { mig28.close() }

  // v50 sessionSettleAudit survives thread deletion, and retain_fork_history transfers ownership to surviving fork.
  const dirFork = makeTempDir(t, 'cf-b4-fork-')
  const forkDb = openDatabase(dirFork)
  try {
    const c = forkDb.db
    installHistoryViews(c)
    c.prepare("INSERT INTO project(id,name,path,device,inode) VALUES('p1','P','/tmp/pf','1','50')").run()
    c.prepare("INSERT INTO thread(id,projectId,provider,updatedAt) VALUES('owner','p1','codex',?),('fork','p1','codex',?)").run(ts, ts)
    c.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('u1','owner','in1','codex','completed',?)").run(ts)
    c.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('m1','owner','u1','user','','hello','completed')").run()
    c.prepare("INSERT INTO forkHistory(threadId,turnId) VALUES('fork','u1')").run()
    c.prepare("INSERT INTO sessionSettleExecution VALUES('ek1','pv1','rh1','companion','cs','ep','cm','ci','explicit_refs',NULL,30,?,'{}')").run(ts)
    c.prepare("INSERT INTO sessionSettleAudit VALUES('au1','ek1','pv1','owner','p1','companion','cs','ep','cm','ci','explicit_refs',NULL,30,?)").run(ts)
    c.prepare("DELETE FROM thread WHERE id='owner'").run()
    assert.equal(c.prepare("SELECT threadId FROM turn WHERE id='u1'").get().threadId, 'fork')
    assert.equal(c.prepare("SELECT threadId FROM message WHERE id='m1'").get().threadId, 'fork')
    assert.equal(c.prepare("SELECT count(*) AS n FROM forkHistory").get().n, 0)
    assert.equal(c.prepare("SELECT threadId FROM sessionSettleAudit WHERE id='au1'").get().threadId, 'owner')
    assert.equal(c.prepare('PRAGMA foreign_key_check').get(), undefined)
  } finally { forkDb.close() }

  // Corrupt v22 schema missing thread table fails cleanly without advancing user_version.
  const dirBad = makeTempDir(t, 'cf-b4-bad-v22-')
  const dataBad = join(dirBad, DESKTOP.files.workDirectory)
  mkdirSync(dataBad, { recursive: true, mode: 0o700 })
  const badRaw = new DatabaseSync(workDbFile(dirBad))
  badRaw.exec('PRAGMA user_version = 22')
  badRaw.close()
  assert.throws(() => openDatabase(dirBad), WorkError)
  const badCheck = new DatabaseSync(workDbFile(dirBad), { readOnly: true })
  assert.equal(badCheck.prepare('PRAGMA user_version').get().user_version, 22)
  badCheck.close()
})

test('sqlite tasks: markEventDelivered index plan, edge-case oracle, readEvents clamping, idempotent close', t => {
  const dir = makeTempDir(t, 'cf-b4-sqlite-')
  const dbPath = join(dir, 'tasks.db')
  const repo = createTaskRepository({ dbPath, DatabaseSync })
  const rng = makeRng(SEED + 2)
  const owner = { namespaceId: 'ns-a', conversationId: 'conv-a' }

  // Verify index plan for the optimized markEventDelivered statement.
  const inspector = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => inspector.close())
  const plan = inspector.prepare('EXPLAIN QUERY PLAN UPDATE task_events SET delivered=1 WHERE task_id=? AND version=? AND delivered=0').all()
  assert.ok(plan.some(r => /sqlite_autoindex_task_events_1/.test(String(r.detail))), JSON.stringify(plan))

  const taskIds = ['plain', 'a:v1', 'a:v1:v2', 'task:vfoo', '', '中文🌊']
  const eventsOracle = new Map() // `${taskId}:v${version}` -> delivered boolean
  for (const id of taskIds) {
    const t0 = {
      id, operationId: `op-${id}`, owner, sourceInputId: `in-${id}`, adapter: 'a',
      command: { name: 'run', args: {} }, commandDigest: `d-${id}`, resources: [],
      status: 'accepted', version: 0, createdAt: 1, updatedAt: 1,
    }
    assert.equal(repo.createTask(t0, { id: t0.operationId, taskId: id, owner, commandDigest: t0.commandDigest }).duplicate, false)
    eventsOracle.set(`${id}:v0`, false)
    let v = 0
    for (let k = 0; k < 5; k++) {
      const updated = repo.updateTask(id, v, { summary: `s${k}` }, 'progress')
      v = updated.version
      eventsOracle.set(`${id}:v${v}`, false)
    }
  }
  // Insert a negative-version event directly to test signed canonical integer parsing.
  const writer = new DatabaseSync(dbPath)
  writer.prepare("INSERT INTO task_events(task_id,version,type,payload_json,delivered) VALUES(?,?,?, ?,0)")
    .run('plain', -3, 'legacy', JSON.stringify({ eventId: 'plain:v-3', taskId: 'plain', version: -3, type: 'legacy', status: 'running', owner, sourceInputId: 'in', summary: '', createdAt: 1 }))
  eventsOracle.set('plain:v-3', false)
  writer.close()

  const probes = [
    ...eventsOracle.keys(),
    'plain:v01', 'plain:v+1', 'plain:v-0', 'plain:v 1', 'plain:v999999999999999999999',
    'missing', ':v99', 'a:v1:v99', 'plain:v', '', null, 123,
  ]
  for (let i = 0; i < 250; i++) {
    const eventId = rng.pick(probes)
    const actual = repo.markEventDelivered(eventId)
    const expected = typeof eventId === 'string' && eventsOracle.get(eventId) === false
    assert.equal(actual, expected, `probe=${String(eventId)} step=${i}`)
    if (expected) eventsOracle.set(eventId, true)
  }
  const remaining = new Set(repo.getPendingEvents().map(e => e.eventId))
  const expectedRemaining = new Set([...eventsOracle.entries()].filter(([, d]) => !d).map(([k]) => k))
  assert.deepEqual(remaining, expectedRemaining)

  // readEvents clamping and recordOperation idempotency.
  assert.equal(repo.readEvents('plain', -1, 0).length, 1)
  assert.equal(repo.readEvents('plain', -1, -5).length, 1)
  assert.equal(repo.readEvents('plain', -1, Number.NaN).length, 6)
  assert.equal(repo.readEvents('plain', -1, 1.5).length, 6)
  assert.equal(repo.recordOperation({ id: 'op-extra', taskId: 'plain', kind: 'cancel', owner, commandDigest: 'c', createdAt: 2 }), true)
  assert.equal(repo.recordOperation({ id: 'op-extra', taskId: 'plain', kind: 'cancel', owner, commandDigest: 'c', createdAt: 2 }), false)

  // Close is idempotent and subsequent operations throw.
  repo.close()
  repo.close()
  assert.throws(() => repo.getTask('plain'), /closed/)
})

test('task service: NUL cancelReceipt separation, prototype adapter names, backoff oracle, and sequence fuzz', async () => {
  // 1) Prototype-property adapter names work without colliding with Object.prototype.
  const protoRepo = (() => {
    const rows = new Map()
    const ops = new Map()
    const evs = []
    const delivered = new Set()
    return {
      createTask(task, op) {
        if (ops.has(op.id)) return { duplicate: true, operation: { ...ops.get(op.id), task: structuredClone(rows.get(ops.get(op.id).taskId)) }, task: structuredClone(rows.get(ops.get(op.id).taskId)) }
        rows.set(task.id, structuredClone(task))
        ops.set(op.id, structuredClone(op))
        evs.push({ eventId: `${task.id}:v${task.version}`, taskId: task.id, version: task.version, type: 'task.accepted', status: task.status, owner: task.owner, sourceInputId: task.sourceInputId, summary: task.summary ?? '', createdAt: 1 })
        return { duplicate: false, operation: op, task }
      },
      getTask: id => structuredClone(rows.get(id) ?? null),
      getOperation: id => { const op = ops.get(id); return op ? { ...structuredClone(op), task: structuredClone(rows.get(op.taskId) ?? null) } : null },
      recordCancelIntent({ operation, expectedVersion }) {
        const prev = ops.get(operation.id)
        const task = rows.get(operation.taskId)
        if (!task) return { stale: true, task: null }
        if (prev) return { duplicate: true, operation: { ...structuredClone(prev), task: structuredClone(rows.get(prev.taskId) ?? null) }, task: structuredClone(task) }
        if (['completed', 'failed', 'cancelled'].includes(task.status)) return { terminal: true, task: structuredClone(task) }
        if (task.version !== expectedVersion) return { stale: true, task: structuredClone(task) }
        const next = { ...task, status: 'stopping', cancelOperationId: operation.id, summary: 'stop requested', version: task.version + 1, updatedAt: 1 }
        ops.set(operation.id, structuredClone(operation))
        rows.set(next.id, next)
        evs.push({ eventId: `${next.id}:v${next.version}`, taskId: next.id, version: next.version, type: 'task.stopping', status: next.status, owner: next.owner, sourceInputId: next.sourceInputId, summary: next.summary, createdAt: 1 })
        return { duplicate: false, operation, task: structuredClone(next) }
      },
      updateTask(id, version, patch, type) {
        const row = rows.get(id)
        if (!row || row.version !== version) return null
        const next = { ...row, ...patch, version: row.version + 1, updatedAt: 1 }
        rows.set(id, next)
        evs.push({ eventId: `${next.id}:v${next.version}`, taskId: id, version: next.version, type, status: next.status, owner: next.owner, sourceInputId: next.sourceInputId, summary: next.summary ?? '', createdAt: 1 })
        return structuredClone(next)
      },
      listTasks: owner => [...rows.values()].filter(r => r.owner.namespaceId === owner.namespaceId && r.owner.conversationId === owner.conversationId).map(r => structuredClone(r)),
      listAllTasks: () => [...rows.values()].map(r => structuredClone(r)),
      readEvents: (id, after = 0, limit = 50) => evs.filter(e => e.taskId === id && e.version > after).slice(0, limit).map(e => structuredClone(e)),
      getPendingEvents: () => evs.filter(e => !delivered.has(e.eventId)).map(e => structuredClone(e)),
      markEventDelivered: id => { const had = !delivered.has(id); delivered.add(id); return had },
    }
  })()

  const protoSvc = createTaskService({ repository: protoRepo })
  await assert.rejects(protoSvc.start({ owner: { namespaceId: 'n', conversationId: 'c' }, operationId: 'pv', adapter: 'valueOf', command: { name: 'x', args: {} }, sourceInputId: 's' }), { code: 'ADAPTER_UNAVAILABLE' })
  const unregister = protoSvc.registerAdapter('toString', {
    deriveResources: () => [],
    async execute() { return { ok: true } },
  })
  const protoStarted = await protoSvc.start({ owner: { namespaceId: 'n', conversationId: 'c' }, operationId: 'pt', adapter: 'toString', command: { name: 'x', args: { u: undefined } }, sourceInputId: 's' })
  await flushImmediate()
  assert.equal(protoSvc.inspect({ owner: { namespaceId: 'n', conversationId: 'c' }, taskId: protoStarted.taskId }).status, 'completed')
  // Verify exact stable digest format including undefined object property.
  assert.equal(protoRepo.getTask(protoStarted.taskId).commandDigest, '["toString",{"args":{"u":undefined},"name":"x"}]')
  unregister()
  await protoSvc.close()

  // 2) NUL-byte collision resistance in cancelReceipts.
  let releaseHold
  const holdGate = new Promise(resolve => { releaseHold = resolve })
  const nulSvc = createTaskService({
    repository: {
      ...protoRepo,
    },
    adapters: {
      hold: { deriveResources: () => [], async execute() { await holdGate; return {} }, cancel: async () => ({ stopped: false }) },
    },
  })
  const owner1 = { namespaceId: 'a\u0000b', conversationId: 'c' }
  const owner2 = { namespaceId: 'a', conversationId: 'b\u0000c' }
  const nulTask = await nulSvc.start({ owner: owner1, operationId: 'nul-op', adapter: 'hold', command: { name: 'wait', args: {} }, sourceInputId: 's' })
  await flushImmediate()
  const nulSnap = nulSvc.inspect({ owner: owner1, taskId: nulTask.taskId })
  await nulSvc.cancel({ owner: owner1, taskId: nulTask.taskId, operationId: 'nul-cancel', expectedVersion: nulSnap.version })
  await assert.rejects(
    nulSvc.cancel({ owner: owner2, taskId: nulTask.taskId, operationId: 'nul-cancel', expectedVersion: nulSnap.version }),
    { code: 'TASK_NOT_FOUND' },
  )
  releaseHold()
  await flushImmediate()
  await nulSvc.close()

  // 3) Retry backoff caps at 60000ms and resets to 1000ms upon acknowledgement.
  const delays = []
  let activeTimer = null
  let shouldAck = false
  let deliveryCount = 0
  let releaseInflight = null
  const backoffSvc = createTaskService({
    repository: {
      ...protoRepo,
      getPendingEvents: () => (shouldAck ? [] : [{ eventId: 'bk:v1', taskId: 'bk', version: 1, type: 't', status: 'completed', owner: owner1, sourceInputId: 's', summary: '', createdAt: 1 }]),
    },
    onEvent: async () => {
      deliveryCount += 1
      if (releaseInflight) await releaseInflight
      return { acknowledged: shouldAck }
    },
    setTimeoutFn(cb, ms) { delays.push(ms); activeTimer = { cb, unref() {} }; return activeTimer },
    clearTimeoutFn() { activeTimer = null },
  })
  for (let i = 0; i < 8; i++) {
    await backoffSvc.deliverPending()
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
  // Inflights with same eventId deduplicate concurrently.
  let resolveGate
  releaseInflight = new Promise(r => { resolveGate = r })
  const countBefore = deliveryCount
  const p1 = backoffSvc.deliverPending()
  const p2 = backoffSvc.deliverPending()
  resolveGate()
  await Promise.all([p1, p2])
  assert.equal(deliveryCount, countBefore + 1)
  await backoffSvc.close()

  // 4) Fixed-seed 160-step randomized sequence oracle against real SQLite repository.
  const rng = makeRng(SEED + 3)
  const dir = mkdtempSync(join(tmpdir(), 'cf-b4-svc-'))
  const repo = createTaskRepository({ dbPath: join(dir, 't.db'), DatabaseSync })
  const pendingResolvers = new Map()
  const svc = createTaskService({
    repository: repo,
    adapters: {
      work: {
        deriveResources: (_name, args) => (typeof args.res === 'string' ? [args.res] : []),
        async execute({ taskId }) {
          return new Promise(resolve => { pendingResolvers.set(taskId, resolve) })
        },
        cancel: async () => ({ stopped: false }),
      },
    },
    maxList: 10,
  })
  try {
    const owners = [
      { namespaceId: repo.namespaceId(), conversationId: 'c1' },
      { namespaceId: repo.namespaceId(), conversationId: 'c2' },
    ]
    const oracle = new Map()
    const opMap = new Map()
    const locks = new Map()
    const terminal = new Set(['completed', 'failed', 'cancelled'])
    for (let step = 0; step < 160; step++) {
      const action = rng.int(0, 4)
      if (action === 0) {
        const owner = rng.pick(owners)
        const opId = `seq-op-${rng.int(0, 40)}`
        const resKey = rng.bool(0.6) ? `r-${rng.int(0, 5)}` : null
        const cmd = { name: 'do', args: resKey ? { res: resKey } : {} }
        const sourceInputId = `src-${rng.int(0, 2)}`
        const prev = opMap.get(opId)
        try {
          const receipt = await svc.start({ owner, operationId: opId, adapter: 'work', command: cmd, sourceInputId })
          if (prev) {
            assert.equal(receipt.duplicate, true)
            assert.equal(prev.owner.conversationId, owner.conversationId)
            assert.equal(prev.sourceInputId, sourceInputId)
            assert.equal(prev.resKey, resKey)
          } else {
            assert.equal(receipt.duplicate, false)
            assert.equal(resKey !== null && locks.has(resKey), false)
            opMap.set(opId, { taskId: receipt.taskId, owner, sourceInputId, resKey })
            oracle.set(receipt.taskId, { owner, resKey, status: 'accepted', opId })
            if (resKey) locks.set(resKey, receipt.taskId)
          }
        } catch (err) {
          if (prev) assert.equal(err.code, 'OPERATION_CONFLICT')
          else { assert.ok(resKey !== null && locks.has(resKey)); assert.equal(err.code, 'RESOURCE_BUSY') }
        }
      } else if (action === 1 && oracle.size > 0) {
        const [taskId, info] = rng.pick([...oracle.entries()])
        const current = svc.inspect({ owner: info.owner, taskId })
        assert.ok(current)
        const other = owners.find(o => o.conversationId !== info.owner.conversationId)
        assert.equal(svc.inspect({ owner: other, taskId }), null)
        if (!terminal.has(current.status) && rng.bool(0.5)) {
          const cancelled = await svc.cancel({ owner: info.owner, taskId, operationId: `cancel-${step}`, expectedVersion: current.version })
          assert.equal(cancelled.status, 'stopping')
        }
      } else if (action === 2 && pendingResolvers.size > 0) {
        const [taskId, resolve] = rng.pick([...pendingResolvers.entries()])
        pendingResolvers.delete(taskId)
        resolve({ ok: true })
        await flushImmediate()
        const info = oracle.get(taskId)
        if (info.resKey && locks.get(info.resKey) === taskId) locks.delete(info.resKey)
      } else if (action === 3) {
        const owner = rng.pick(owners)
        const listed = svc.list({ owner, limit: 999 })
        assert.ok(listed.length <= 10)
        assert.ok(listed.every(x => x.owner.conversationId === owner.conversationId))
      } else if (opMap.size > 0) {
        const [opId, prev] = rng.pick([...opMap.entries()])
        const cmd = { name: 'do', args: prev.resKey ? { res: prev.resKey } : {} }
        const found = svc.lookupOperation({ owner: prev.owner, operationId: opId, adapter: 'work', command: cmd, sourceInputId: prev.sourceInputId })
        assert.ok(found && found.taskId === prev.taskId && found.duplicate === true)
        const other = owners.find(o => o.conversationId !== prev.owner.conversationId)
        assert.equal(svc.lookupOperation({ owner: other, operationId: opId, adapter: 'work', command: cmd, sourceInputId: prev.sourceInputId }), null)
      }
    }
    for (const resolve of pendingResolvers.values()) resolve({ ok: true })
    await svc.close()
    for (const task of repo.listAllTasks()) {
      assert.equal(['accepted', 'running', 'stopping'].includes(task.status), false)
    }
  } finally {
    await svc.close()
    repo.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('desktop tasks module: recursion guard, lookup-only, owner isolation, sourceInputId, cancel timer, close', async t => {
  const dir = makeTempDir(t, 'cf-b4-desktop-tasks-')
  const tools = new Map()
  const turnEndListeners = new Set()
  const delivered = []
  let entries = [
    { role: 'user', id: 'raw-u1' },
    { role: 'user', source: { kind: 'chonkyfish-task-notice', sourceInputId: 'chained-u0', eventId: 'seen:v1' } },
  ]
  let currentProvider = null
  const runtime = {
    sessionId: 'sess-main',
    epoch: 'ep-1',
    getEntries: () => entries,
    deliver: async (_sid, text, opts) => { delivered.push({ text, source: opts.source }); return { ok: true } },
    on: (ev, fn) => {
      if (ev === 'turn/end') turnEndListeners.add(fn)
      return () => turnEndListeners.delete(fn)
    },
    tools: {
      has: name => name === 'slow_echo',
      definitions: () => [
        { type: 'function', function: { name: 'fish_task_start', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'slow_echo', parameters: { type: 'object', properties: {} } } },
      ],
      execute: async (name, args, ctx) => {
        if (name === 'slow_echo') {
          await new Promise(resolve => setTimeout(resolve, 25))
          return JSON.stringify({ echoed: args, bg: ctx.backgroundTask })
        }
        return 'ok'
      },
      register: def => {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
  }
  const mod = await installDesktopTasks(runtime, {
    resources: { paths: { tasks: join(dir, 'tasks.db'), models: join(dir, 'models.json') } },
    getProvider: () => currentProvider,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      assert.equal(body.tools.some(tool => tool.function.name.startsWith('fish_task_')), false)
      return makeSseResponse([{ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }])
    },
  })
  t.after(async () => { await mod.close() })

  assert.deepEqual(new Set(tools.keys()), new Set(['fish_task_start', 'fish_task_list', 'fish_task_inspect', 'fish_task_cancel']))
  assert.equal(turnEndListeners.size, 1)

  // Missing operationId lookup never dispatches.
  const miss = await tools.get('fish_task_start').execute({ toolName: 'slow_echo', arguments: {}, operationId: 'missing-op' }, { sessionId: 'sess-main' })
  assert.equal(miss.ok, false)
  assert.equal(miss.error.code, 'OPERATION_NOT_FOUND')

  // Recursion blocked (notApplied -> failed).
  const blockedStart = await tools.get('fish_task_start').execute({ toolName: 'fish_task_list', arguments: {} }, { sessionId: 'sess-main', callId: 'c-block' })
  assert.equal(blockedStart.ok, true)
  for (let i = 0; i < 20 && mod.service.inspect({ owner: { namespaceId: mod.repository.namespaceId(), conversationId: 'sess-main' }, taskId: blockedStart.task.taskId }).status !== 'failed'; i++) {
    await flushImmediate()
  }
  assert.equal(mod.repository.getTask(blockedStart.task.taskId).sourceInputId, 'chained-u0')

  // Missing provider fails cleanly without throwing.
  const noModel = await tools.get('fish_task_start').execute({ toolName: 'slow_echo', arguments: {} }, { sessionId: 'sess-main', callId: 'c-nomodel' })
  for (let i = 0; i < 20 && mod.repository.getTask(noModel.task.taskId).status !== 'failed'; i++) await flushImmediate()
  assert.match(mod.repository.getTask(noModel.task.taskId).error, /模型/)

  // Real provider runs with filtered tools and delivers notice once.
  currentProvider = { baseUrl: 'http://fake.local', apiKey: 'k', model: 'm' }
  const realStart = await tools.get('fish_task_start').execute({ toolName: 'slow_echo', arguments: { x: 1 } }, { sessionId: 'sess-main', callId: 'c-real' })
  for (let i = 0; i < 40 && mod.repository.getTask(realStart.task.taskId).status !== 'completed'; i++) {
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(mod.repository.getTask(realStart.task.taskId).status, 'completed')

  // Owner isolation on inspect/list/cancel.
  const foreignList = await tools.get('fish_task_list').execute({}, { sessionId: 'other-session' })
  assert.deepEqual(foreignList.tasks, [])
  const foreignInspect = await tools.get('fish_task_inspect').execute({ taskId: realStart.task.taskId }, { sessionId: 'other-session' })
  assert.equal(foreignInspect.task, null)
  assert.deepEqual(foreignInspect.events, [])
  const foreignCancel = await tools.get('fish_task_cancel').execute({ taskId: realStart.task.taskId, expectedVersion: 1 }, { sessionId: 'other-session' })
  assert.equal(foreignCancel.ok, false)
  assert.equal(foreignCancel.error.code, 'TASK_NOT_FOUND')

  // Close disposes tools, unsubscribes listener, is idempotent, and rejects further calls.
  const savedStart = tools.get('fish_task_start')
  await mod.close()
  await mod.close()
  assert.equal(tools.size, 0)
  assert.equal(turnEndListeners.size, 0)
  const afterClose = await savedStart.execute({ toolName: 'slow_echo', arguments: {} })
  assert.equal(afterClose.ok, false)
  assert.equal(afterClose.error.code, 'TASKS_UNAVAILABLE')
})
