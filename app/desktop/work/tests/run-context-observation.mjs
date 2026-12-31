import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { contextObservationLengths, createContextObservationStore } from '../context-observation.ts'
import { openDatabase } from '../database.ts'
import { DESKTOP } from '../../../../core/contracts/spec.ts'

function schema(db) {
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE project(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE thread(id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE) STRICT;
    CREATE TABLE turn(id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE) STRICT;
    CREATE TABLE turnContext(turnId TEXT PRIMARY KEY REFERENCES turn(id) ON DELETE CASCADE, projectId TEXT NOT NULL,
      residentChars INTEGER NOT NULL DEFAULT 0, memoryToolChars INTEGER NOT NULL DEFAULT 0,
      workbenchChars INTEGER NOT NULL DEFAULT 0, otherChars INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE contextObservationStream(streamId TEXT PRIMARY KEY, status TEXT NOT NULL, openedAt TEXT NOT NULL,
      closedAt TEXT, lastSeq INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE contextObservation(eventId TEXT PRIMARY KEY, scope TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      streamId TEXT NOT NULL REFERENCES contextObservationStream(streamId), seq INTEGER NOT NULL, occurredAt TEXT NOT NULL,
      type TEXT NOT NULL, eventVersion INTEGER NOT NULL, turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
      residentChars INTEGER NOT NULL CHECK(residentChars>=0), memoryToolChars INTEGER NOT NULL CHECK(memoryToolChars>=0),
      workbenchChars INTEGER NOT NULL CHECK(workbenchChars>=0), otherChars INTEGER NOT NULL CHECK(otherChars>=0)) STRICT;
    CREATE UNIQUE INDEX context_observation_stream_seq ON contextObservation(streamId,seq);
    CREATE TABLE contextObservationConflict(id TEXT PRIMARY KEY,eventId TEXT NOT NULL,
      scope TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,detectedAt TEXT NOT NULL) STRICT;
    CREATE TABLE contextObservationUnknownGap(id TEXT PRIMARY KEY,streamId TEXT NOT NULL REFERENCES contextObservationStream(streamId),
      scope TEXT REFERENCES project(id) ON DELETE CASCADE,detectedAt TEXT NOT NULL) STRICT;
    CREATE TABLE observabilityGap(id TEXT PRIMARY KEY,scope TEXT REFERENCES project(id) ON DELETE CASCADE,
      streamId TEXT NOT NULL,firstSeq INTEGER NOT NULL,lastSeq INTEGER NOT NULL,eventCount INTEGER NOT NULL,
      discontinuous INTEGER NOT NULL,reason TEXT NOT NULL,recordedAt TEXT NOT NULL,
      turnId TEXT REFERENCES turn(id) ON DELETE SET NULL) STRICT;`)
  db.prepare('INSERT INTO project VALUES(?)').run('p1')
  db.prepare('INSERT INTO project VALUES(?)').run('p2')
  db.prepare('INSERT INTO thread VALUES(?,?)').run('th1', 'p1')
  db.prepare('INSERT INTO thread VALUES(?,?)').run('th2', 'p2')
  db.prepare('INSERT INTO turn VALUES(?,?)').run('t1', 'th1')
  db.prepare('INSERT INTO turn VALUES(?,?)').run('t2', 'th2')
}

function transaction(db) {
  return action => {
    db.exec('BEGIN IMMEDIATE')
    try { const result = action(); db.exec('COMMIT'); return result }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error }
  }
}

const observation = (streamId, eventId, seq, turnId = 't1', scope = 'p1', residentChars = 10) => ({
  eventId, scope, streamId, seq, occurredAt: `2026-12-31T00:00:${String(seq).padStart(2, '0')}.000Z`,
  type: 'context.injected', eventVersion: 1, turnId, residentChars, memoryToolChars: 0, workbenchChars: 0, otherChars: 0,
})

test('SQLite adapter rolls back, replays idempotently across restart, records conflicts and isolates deleted scopes', t => {
  const root = mkdtempSync(join(tmpdir(), 'cf-context-observation-'))
  const file = join(root, 'observations.sqlite')
  let db = new DatabaseSync(file)
  schema(db)
  let store = createContextObservationStore(db, transaction(db), () => '2026-12-31T00:00:00.000Z')
  const stream1 = store.streamId
  const second = observation(stream1, 'evt-2', 2)
  const first = observation(stream1, 'evt-1', 1)

  t.after(() => { try { db.close() } catch {} rmSync(root, { recursive: true, force: true }) })
  store.persist([second, first]) // deliberately out of sequence order
  assert.equal(db.prepare('SELECT residentChars FROM turnContext WHERE turnId=?').get('t1').residentChars, 20)

  const validBeforeRollback = observation(stream1, 'rollback-a', 3, 't2', 'p2', 7)
  const invalidInBatch = { ...observation(stream1, 'rollback-b', 4, 't2', 'p2'), residentChars: -1 }
  assert.throws(() => store.persist([validBeforeRollback, invalidInBatch]))
  assert.equal(db.prepare('SELECT count(*) n FROM contextObservation WHERE eventId LIKE ?').get('rollback-%').n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM turnContext WHERE turnId=?').get('t2').n, 0)

  // Simulate process loss: the persistent marker remains open until a later host observes it.
  db.close()
  db = new DatabaseSync(file)
  store = createContextObservationStore(db, transaction(db), () => '2026-12-31T00:01:00.000Z')
  const stream2 = store.streamId
  assert.equal(db.prepare('SELECT status FROM contextObservationStream WHERE streamId=?').get(stream1).status, 'unknown')
  assert.equal(db.prepare('SELECT count(*) n FROM contextObservationUnknownGap WHERE streamId=?').get(stream1).n, 1)
  assert.equal(db.prepare('PRAGMA table_info(contextObservationUnknownGap)').all().some(row => row.name === 'eventCount'), false)
  store.persist([first, second]) // stable IDs replayed after restart; no aggregate change
  assert.equal(db.prepare('SELECT residentChars FROM turnContext WHERE turnId=?').get('t1').residentChars, 20)
  store.persist([{ ...first, residentChars: 99 }])
  assert.equal(db.prepare('SELECT count(*) n FROM contextObservationConflict WHERE eventId=?').get('evt-1').n, 1)
  assert.equal(db.prepare('SELECT residentChars FROM turnContext WHERE turnId=?').get('t1').residentChars, 20)

  const eventP2 = observation(store.streamId, 'evt-p2', 2, 't2', 'p2', 3)
  store.persist([eventP2])
  db.prepare('DELETE FROM project WHERE id=?').run('p1')
  store.persist([observation(store.streamId, 'late-p1', 3, 't1', 'p1', 100),
    observation(store.streamId, 'evt-p2-next', 1, 't2', 'p2', 4)])
  assert.equal(db.prepare('SELECT count(*) n FROM contextObservation WHERE scope=?').get('p1').n, 0)
  assert.equal(db.prepare('SELECT residentChars FROM turnContext WHERE turnId=?').get('t2').residentChars, 7)
  store.recordGaps([
    { scope: 'p1', subject: 't1', streamId: store.streamId, firstSeq: 3, lastSeq: 3, eventCount: 1, discontinuous: false, occurredAt: '' },
    { scope: 'p2', subject: 't2', streamId: store.streamId, firstSeq: 4, lastSeq: 4, eventCount: 1, discontinuous: false, occurredAt: '' },
  ], 'overflow')
  assert.deepEqual(db.prepare('SELECT scope,eventCount,turnId FROM observabilityGap ORDER BY scope').all().map(row => ({ ...row })), [
    { scope: null, eventCount: 1, turnId: null }, { scope: 'p2', eventCount: 1, turnId: 't2' },
  ])
  store.closeStream()
  db.close()

  db = new DatabaseSync(file)
  store = createContextObservationStore(db, transaction(db), () => '2026-12-31T00:02:00.000Z')
  assert.equal(db.prepare('SELECT count(*) n FROM contextObservationUnknownGap').get().n, 0,
    'a cleanly closed stream is not marked unknown on the next restart')
  assert.equal(db.prepare('SELECT status FROM contextObservationStream WHERE streamId=?').get(stream2).status, 'closed')
  assert.equal(db.prepare('SELECT status FROM contextObservationStream WHERE streamId=?').get(store.streamId).status, 'open')
  assert.equal(db.prepare('SELECT status FROM contextObservationStream WHERE streamId=?').get(stream1).status, 'unknown')
  store.closeStream()
})

test('context observation accepts only four safe lengths and ignores payload identity or private fields', () => {
  assert.deepEqual(contextObservationLengths({
    residentChars: 1, memoryToolChars: 2, workbenchChars: 3, otherChars: 4,
    scope: 'spoofed', turnId: 'other-turn', eventId: 'forged', privateText: 'must not persist',
  }), { residentChars: 1, memoryToolChars: 2, workbenchChars: 3, otherChars: 4 })
  for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '5']) {
    assert.equal(contextObservationLengths({ residentChars: invalid, memoryToolChars: 0, workbenchChars: 0, otherChars: 0 }), undefined)
  }
  assert.equal(contextObservationLengths(null), undefined)
})

test('work database lock prevents a second live host from marking the first stream unknown', t => {
  const root = mkdtempSync(join(tmpdir(), 'cf-context-lock-'))
  const directory = join(root, 'work')
  mkdirSync(directory, { mode: 0o700 })
  const active = openDatabase(directory)
  const store = createContextObservationStore(active.db, active.transaction)
  t.after(() => { active.close(); rmSync(root, { recursive: true, force: true }) })
  assert.throws(() => openDatabase(directory), /另一桌面宿主正在使用此目录/u)
  assert.equal(active.db.prepare('SELECT status FROM contextObservationStream WHERE streamId=?').get(store.streamId).status, 'open')
  store.closeStream()
})

test('work database retains v57 observation gaps and stream markers after upgrade', t => {
  const root = mkdtempSync(join(tmpdir(), 'cf-context-migration-'))
  const directory = join(root, 'work')
  mkdirSync(directory, { mode: 0o700 })
  const opened = openDatabase(directory)
  opened.close()
  const file = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const legacy = new DatabaseSync(file)
  legacy.exec(`DROP TABLE observabilityGap; DROP TABLE contextObservationUnknownGap;
    DROP TABLE contextObservationConflict; DROP TABLE contextObservationStream; DROP TABLE contextObservation;
    CREATE TABLE contextObservation(eventId TEXT PRIMARY KEY,scope TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      streamId TEXT NOT NULL,seq INTEGER NOT NULL,occurredAt TEXT NOT NULL,type TEXT NOT NULL,eventVersion INTEGER NOT NULL,
      turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,residentChars INTEGER NOT NULL,
      memoryToolChars INTEGER NOT NULL,workbenchChars INTEGER NOT NULL,otherChars INTEGER NOT NULL) STRICT;
    CREATE TABLE observabilityGap(gapId TEXT PRIMARY KEY,scope TEXT NOT NULL,streamId TEXT NOT NULL,
      firstSeq INTEGER NOT NULL,lastSeq INTEGER NOT NULL,eventCount INTEGER NOT NULL,
      reason TEXT NOT NULL,recordedAt TEXT NOT NULL) STRICT;
    INSERT INTO project(id,name,path,device,inode) VALUES('p','fixture','fixture','1','2');
    INSERT INTO observabilityGap VALUES('old','p','s',4,6,3,'overflow','2026-12-31T00:00:00Z');
    PRAGMA user_version=57;`)
  legacy.close()
  const migrated = openDatabase(directory)
  assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  assert.deepEqual({ ...migrated.db.prepare('SELECT id,scope,eventCount,discontinuous FROM observabilityGap').get() },
    { id: 'old', scope: 'p', eventCount: 3, discontinuous: 0 })
  assert.deepEqual({ ...migrated.db.prepare('SELECT status,lastSeq FROM contextObservationStream').get() },
    { status: 'unknown', lastSeq: 6 })
  assert.deepEqual(migrated.db.prepare('PRAGMA foreign_key_check').all(), [])
  migrated.close()
  t.after(() => rmSync(root, { recursive: true, force: true }))
})
