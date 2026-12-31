import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { readMonitorHealth } from '../monitor-health.ts'

function database() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE observabilityGap(id TEXT,scope TEXT,streamId TEXT,firstSeq INTEGER,lastSeq INTEGER,eventCount INTEGER,reason TEXT,recordedAt TEXT,turnId TEXT);
    CREATE TABLE contextObservationUnknownGap(id TEXT,scope TEXT,streamId TEXT,detectedAt TEXT);
    CREATE TABLE contextObservation(streamId TEXT,seq INTEGER,scope TEXT,turnId TEXT);
    CREATE TABLE taskAnalysisInput(turnId TEXT,taskId TEXT);
    CREATE TABLE taskAnalysis(taskId TEXT,projectId TEXT,relation TEXT DEFAULT 'new');
  `)
  return db
}

test('health only links project gaps through directly captured turns and task input mappings', () => {
  const db = database()
  const now = new Date(2026, 11, 31, 12).getTime()
  const recent = new Date(now - 60_000).toISOString()
  db.prepare('INSERT INTO observabilityGap VALUES(?,?,?,?,?,?,?,?,?)').run('g1', 'p1', 's1', 8, 11, 4, 'overflow', recent, 'turn1')
  db.prepare('INSERT INTO observabilityGap VALUES(?,?,?,?,?,?,?,?,?)').run('g2', null, 's1', 12, 13, 2, 'write-failed', recent, null)
  db.prepare('INSERT INTO contextObservationUnknownGap VALUES(?,?,?,?)').run('u1', null, 's0', recent)
  db.prepare('INSERT INTO contextObservation VALUES(?,?,?,?)').run('s1', 8, 'p1', 'turn1')
  db.prepare('INSERT INTO contextObservation VALUES(?,?,?,?)').run('s1', 9, 'p2', 'turn2')
  db.prepare('INSERT INTO taskAnalysisInput VALUES(?,?)').run('turn1', 'task1')
  db.prepare('INSERT INTO taskAnalysisInput VALUES(?,?)').run('turn2', 'task2')
  db.prepare('INSERT INTO taskAnalysis(taskId,projectId) VALUES(?,?)').run('task1', 'p1')
  db.prepare('INSERT INTO taskAnalysis(taskId,projectId) VALUES(?,?)').run('task2', 'p2')

  const health = readMonitorHealth(db, { days: 7 }, now, 5)
  assert.equal(health.queued, 5)
  assert.equal(health.capacity, 256)
  assert.equal(health.affectedTasks, 1)
  assert.equal(health.gapCount, 3)
  assert.deepEqual(health.gaps.find(gap => gap.taskId), {
    at: recent, reason: 'overflow', count: 4, projectId: 'p1', taskId: 'task1',
  })
  assert.equal(health.gaps.filter(gap => gap.taskId).some(gap => gap.taskId === 'task2'), false)
  assert.equal(health.gaps.find(gap => gap.reason === 'unknown').count, null)
  assert.equal(health.gaps.find(gap => gap.reason === 'unknown').projectId, undefined)
  db.exec("UPDATE observabilityGap SET turnId=NULL WHERE id='g1'")
  assert.equal(readMonitorHealth(db, { days: 7 }, now, 0).affectedTasks, 0,
    'an observed event inside an old gap range is not evidence of loss for that task')
  db.close()
})

test('project and local-day filters limit health rows without inferring missing task links', () => {
  const db = database()
  const now = new Date(2026, 11, 31, 12).getTime()
  const outside = new Date(2026, 11, 20, 12).toISOString()
  const inside = new Date(2026, 11, 30, 12).toISOString()
  db.prepare('INSERT INTO observabilityGap VALUES(?,?,?,?,?,?,?,?,?)').run('old', 'p1', 's1', 1, 2, 2, 'overflow', outside, null)
  db.prepare('INSERT INTO observabilityGap VALUES(?,?,?,?,?,?,?,?,?)').run('new', 'p2', 's2', 3, 4, 1, 'close-timeout', inside, null)
  const health = readMonitorHealth(db, { days: 7, projectId: 'p1' }, now, 0)
  assert.equal(health.gapCount, 0)
  assert.deepEqual(health.gaps, [])
  db.close()
})
