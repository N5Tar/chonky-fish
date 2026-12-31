import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createTaskProgress } from '../analysis/task-progress.ts'

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE project(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE thread(id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE) STRICT;
    CREATE TABLE turn(id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
      inputId TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, updatedAt TEXT NOT NULL) STRICT;
    CREATE TABLE message(id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, role TEXT NOT NULL, steeredAt TEXT) STRICT;
    CREATE TABLE taskAnalysisInput(inputId TEXT PRIMARY KEY) STRICT;
    CREATE TABLE taskAnalysisProgress(threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
      baselineSeq INTEGER NOT NULL DEFAULT 0 CHECK(baselineSeq >= 0)) STRICT;
    CREATE TABLE taskAnalysisPending(inputId TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE, turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK(seq > 0), sessionId TEXT, retryOfTurnId TEXT, waitStartedAt TEXT, settledAt INTEGER,
      due INTEGER NOT NULL DEFAULT 0 CHECK(due IN (0,1)), processed INTEGER NOT NULL DEFAULT 0 CHECK(processed IN (0,1)),
      UNIQUE(threadId,seq)) STRICT;
    CREATE INDEX task_analysis_pending_batch ON taskAnalysisPending(threadId,settledAt,seq);
    INSERT INTO project VALUES('p');
    INSERT INTO thread VALUES('a','p'),('b','p');`)
  function add(threadId, turnId, inputId, seq, { status = 'running', updatedAt = new Date().toISOString(), source = 'workbench', steeredAt = null } = {}) {
    db.prepare('INSERT INTO turn(id,threadId,inputId,source,status,updatedAt) VALUES(?,?,?,?,?,?)')
      .run(turnId, threadId, inputId, source, status, updatedAt)
    db.prepare('INSERT INTO message(id,turnId,seq,role,steeredAt) VALUES(?,?,?,\'user\',?)')
      .run('m-' + inputId, turnId, seq, steeredAt)
  }
  const event = (kind, threadId, turnId, inputId, more = {}) => ({ kind, projectId: 'p', threadId, turnId, inputId, ...more })
  return { db, add, event }
}

function close(db) { try { db.close() } catch {} }

{
  const { db, add, event } = fixture()
  try {
    add('a', 't1', 'i1', 10)
    add('a', 't2', 'i2', 20)
    add('a', 't3', 'i3', 30)
    add('a', 'tbad', 'ibad', 40, { source: 'agent' })
    add('a', 'tsteer', 'isteer', 50, { steeredAt: 'steered' })
    const progress = createTaskProgress(db)
    progress.start(event('started', 'a', 't1', 'i1', { sessionId: 'initial', waitStartedAt: 'wait-1' }))
    progress.start(event('started', 'a', 't1', 'i1', { sessionId: 'wrong-duplicate' }))
    progress.start(event('started', 'a', 't2', 'i2', { retryOfTurnId: 'missing-retry' }))
    progress.start(event('started', 'a', 't3', 'i3'))
    progress.start(event('started', 'a', 'tbad', 'ibad'))
    progress.start(event('started', 'a', 'tsteer', 'isteer'))
    assert.deepEqual(progress.batch('a', 100), [])
    assert.equal(db.prepare('SELECT count(*) n FROM taskAnalysisPending').get().n, 3)

    progress.settle(event('settled', 'a', 't2', undefined, { status: 'completed', sessionId: 'actual-2' }))
    progress.settle(event('settled', 'a', 't1', undefined, { status: 'completed', sessionId: 'actual-1' }))
    assert.deepEqual(progress.batch('a', 100).map(item => item.seq), [10, 20])
    assert.equal(progress.batch('a', 100)[0].sessionId, 'actual-1')
    assert.equal(progress.batch('a', 100)[0].waitStartedAt, 'wait-1')
    assert.equal(progress.batch('a', 100)[1].retryOfTurnId, 'missing-retry')
    assert.equal(progress.compact('a', 't2'), 10)

    const originalNow = Date.now
    Date.now = () => 1_000_000
    try {
      const restored = progress.restore()
      assert.equal(restored.length, 1)
      const latestOrdinary = db.prepare("SELECT max(settledAt) value FROM taskAnalysisPending WHERE threadId='a' AND due=0").get().value
      assert.deepEqual(restored[0], { threadId: 'a', dueThrough: 10, delayMs: latestOrdinary + 300_000 - 1_000_000 })
    } finally { Date.now = originalNow }

    const later = progress.batch('a', 100)[1]
    db.exec('BEGIN')
    progress.finish(later)
    db.exec('ROLLBACK')
    assert.deepEqual(progress.batch('a', 100).map(item => item.seq), [10, 20])
    progress.finish(later)
    assert.equal(db.prepare("SELECT baselineSeq FROM taskAnalysisProgress WHERE threadId='a'").get().baselineSeq, 0)
    progress.finish(progress.batch('a', 100)[0])
    assert.equal(db.prepare("SELECT baselineSeq FROM taskAnalysisProgress WHERE threadId='a'").get().baselineSeq, 20)
    assert.deepEqual(progress.batch('a', 100), [])
    progress.start(event('started', 'a', 't1', 'i1'))
    assert.equal(db.prepare("SELECT count(*) n FROM taskAnalysisPending WHERE inputId='i1'").get().n, 0)

    progress.settle(event('settled', 'a', 't3', undefined, { status: 'unknown' }))
    assert.equal(db.prepare("SELECT count(*) n FROM taskAnalysisPending WHERE turnId='t3'").get().n, 0)
  } finally { close(db) }
}

{
  const { db, add, event } = fixture()
  try {
    const settledAt = '2026-12-31T00:00:00.000Z'
    add('a', 'done', 'idone', 7, { status: 'completed', updatedAt: settledAt })
    add('a', 'unknown', 'iunknown', 8, { status: 'unknown', updatedAt: settledAt })
    add('a', 'active', 'iactive', 9, { status: 'running', updatedAt: settledAt })
    add('b', 'b1', 'ib1', 2)
    const first = createTaskProgress(db)
    first.start(event('started', 'a', 'done', 'idone'))
    first.start(event('started', 'a', 'unknown', 'iunknown'))
    first.start(event('started', 'a', 'active', 'iactive'))
    first.start(event('started', 'b', 'b1', 'ib1'))
    const second = createTaskProgress(db)
    const originalNow = Date.now
    Date.now = () => Date.parse('2026-12-31T00:03:00.000Z')
    try {
      assert.deepEqual(second.restore(), [{ threadId: 'a', delayMs: 120_000 }])
      assert.deepEqual(second.restore(), [{ threadId: 'a', delayMs: 120_000 }])
    } finally { Date.now = originalNow }
    assert.deepEqual(second.batch('a', 100).map(item => item.inputId), ['idone'])
    assert.equal(db.prepare("SELECT count(*) n FROM taskAnalysisPending WHERE turnId='unknown'").get().n, 0)
    assert.equal(db.prepare("SELECT count(*) n FROM taskAnalysisPending WHERE turnId='active'").get().n, 1)
    second.restore()
    assert.equal(db.prepare("SELECT count(*) n FROM taskAnalysisPending WHERE turnId='active'").get().n, 1)
    second.settle(event('settled', 'a', 'active', undefined, { status: 'completed' }))
    assert.deepEqual(second.batch('a', 100).map(item => item.inputId), ['idone', 'iactive'])
    second.settle(event('settled', 'b', 'b1', undefined, { status: 'failed', sessionId: 'b-session' }))
    assert.equal(second.through('b'), 2)
    assert.equal(second.compact('b', 'not-pending'), 2)
    assert.equal(second.restore().find(item => item.threadId === 'b')?.dueThrough, 2)
    db.prepare("DELETE FROM turn WHERE id='b1'").run()
    assert.equal(second.through('b'), undefined)
  } finally { close(db) }
}

{
  const { db, add, event } = fixture()
  try {
    add('a', 'crashed', 'icrashed', 11, { status: 'unknown' })
    add('a', 'later', 'ilater', 12, { status: 'completed' })
    const first = createTaskProgress(db)
    first.start(event('started', 'a', 'crashed', 'icrashed'))
    first.start(event('started', 'a', 'later', 'ilater'))
    first.settle(event('settled', 'a', 'later', undefined, { status: 'completed' }))
    first.finish(first.batch('a', 100)[0])
    assert.equal(db.prepare("SELECT baselineSeq FROM taskAnalysisProgress WHERE threadId='a'").get().baselineSeq, 0)
    const restarted = createTaskProgress(db)
    assert.deepEqual(restarted.restore(), [])
    assert.equal(db.prepare("SELECT baselineSeq FROM taskAnalysisProgress WHERE threadId='a'").get().baselineSeq, 12)
    assert.equal(db.prepare("SELECT count(*) n FROM taskAnalysisPending").get().n, 0)
  } finally { close(db) }
}

console.log('task progress tests passed')
