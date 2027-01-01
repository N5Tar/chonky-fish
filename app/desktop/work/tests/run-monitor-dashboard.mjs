import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { monitorCalls } from '../algorithms/call-monitor.ts'
import { openDatabase } from '../database.ts'
import { monitorDashboard } from '../algorithms/monitor-dashboard.ts'
import { createMonitorDashboardPrebuilder, parseMonitorQuery, prebuildMonitorAggregateBatch, readMonitorDashboard, readMonitorTaskAnalysis } from '../monitor-dashboard.ts'

const now = new Date(2026, 11, 31, 12).getTime()

function database(path = ':memory:') {
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE project(id TEXT PRIMARY KEY);
    CREATE TABLE thread(id TEXT PRIMARY KEY,projectId TEXT,title TEXT NOT NULL DEFAULT '');
    CREATE TABLE turn(id TEXT PRIMARY KEY,threadId TEXT,status TEXT,startedAt TEXT,updatedAt TEXT,inputId TEXT,source TEXT);
    CREATE TABLE taskAnalysis(taskId TEXT PRIMARY KEY,projectId TEXT,threadId TEXT,relation TEXT,turns INTEGER,updatedAt TEXT);
    CREATE TABLE taskAnalysisInput(taskId TEXT,turnId TEXT,isRetry INTEGER, waitStartedAt TEXT,inputId TEXT);
    CREATE TABLE agentThread(messageId TEXT PRIMARY KEY,observedAt TEXT);
    CREATE TABLE message(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,turnId TEXT,threadId TEXT,role TEXT,title TEXT,status TEXT,text TEXT,steeredAt TEXT);
    CREATE TABLE stepInfo(messageId TEXT PRIMARY KEY,kind TEXT,summary TEXT,startedAt INTEGER,durationMs INTEGER);
    CREATE TABLE turnContext(turnId TEXT,projectId TEXT,residentChars INTEGER,memoryToolChars INTEGER,workbenchChars INTEGER,otherChars INTEGER);
    CREATE TABLE contextObservation(eventId TEXT,scope TEXT,turnId TEXT,occurredAt TEXT,residentChars INTEGER,memoryToolChars INTEGER,workbenchChars INTEGER,otherChars INTEGER);
    CREATE TABLE monitorTurnAggregate(turnId TEXT PRIMARY KEY REFERENCES turn(id) ON DELETE CASCADE,data TEXT NOT NULL);
    CREATE TABLE monitorTimeAggregate(projectId TEXT,zone TEXT,hourStart INTEGER,dayKey TEXT,data TEXT,turns INTEGER,skillTurns INTEGER,PRIMARY KEY(projectId,zone,hourStart));
    CREATE TABLE monitorTimeAggregateTurn(turnId TEXT PRIMARY KEY,projectId TEXT,zone TEXT,hourStart INTEGER,hasAggregate INTEGER);
    CREATE TABLE monitorTimeAggregateProject(projectId TEXT,zone TEXT,PRIMARY KEY(projectId,zone));
    CREATE TABLE monitorTimeAggregateState(id INTEGER PRIMARY KEY,zone TEXT);
    CREATE TRIGGER monitor_aggregate_message_before_insert BEFORE INSERT ON message BEGIN DELETE FROM monitorTurnAggregate WHERE turnId=(SELECT turnId FROM message WHERE id=NEW.id); END;
    CREATE TRIGGER monitor_aggregate_message_insert AFTER INSERT ON message BEGIN DELETE FROM monitorTurnAggregate WHERE turnId=NEW.turnId; END;
    CREATE TRIGGER monitor_aggregate_message_update AFTER UPDATE ON message BEGIN DELETE FROM monitorTurnAggregate WHERE turnId IN (OLD.turnId,NEW.turnId); END;
    CREATE TRIGGER monitor_aggregate_message_delete AFTER DELETE ON message BEGIN DELETE FROM monitorTurnAggregate WHERE turnId=OLD.turnId; END;
    CREATE TRIGGER monitor_aggregate_step_insert AFTER INSERT ON stepInfo BEGIN DELETE FROM monitorTurnAggregate WHERE turnId=(SELECT turnId FROM message WHERE id=NEW.messageId); END;
    CREATE TRIGGER monitor_aggregate_step_update AFTER UPDATE ON stepInfo BEGIN DELETE FROM monitorTurnAggregate WHERE turnId IN (SELECT turnId FROM message WHERE id IN (OLD.messageId,NEW.messageId)); END;
    CREATE TRIGGER monitor_aggregate_step_delete AFTER DELETE ON stepInfo BEGIN DELETE FROM monitorTurnAggregate WHERE turnId=(SELECT turnId FROM message WHERE id=OLD.messageId); END;
    CREATE TRIGGER monitor_aggregate_turn_update AFTER UPDATE ON turn BEGIN DELETE FROM monitorTurnAggregate WHERE turnId IN (OLD.id,NEW.id); END;
    CREATE TRIGGER monitor_aggregate_turn_delete AFTER DELETE ON turn BEGIN DELETE FROM monitorTurnAggregate WHERE turnId=OLD.id; END;
    CREATE TRIGGER monitor_bucket_member_invalidate AFTER DELETE ON monitorTurnAggregate BEGIN
      DELETE FROM monitorTimeAggregate WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
        AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
        AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId);
      DELETE FROM monitorTimeAggregateTurn WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
        AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
        AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId);
      DELETE FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId;
    END;
    CREATE TRIGGER monitor_bucket_turn_delete BEFORE DELETE ON turn BEGIN
      DELETE FROM monitorTimeAggregate WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
        AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
        AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.id);
      DELETE FROM monitorTimeAggregateTurn WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
        AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
        AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.id);
      DELETE FROM monitorTimeAggregateTurn WHERE turnId=OLD.id;
    END;
  `)
  return db
}

function prebuildAll(db) {
  let cursor = 0
  for (let pass = 0; pass < 10_000; pass++) {
    const batch = prebuildMonitorAggregateBatch(db, cursor)
    cursor = batch.cursor
    if (!batch.scanned) return
  }
  throw new Error('monitor prebuilder failed to make bounded progress')
}

test('分时统计属性：项目转移、写入、删除、回滚和后台补算任意交错，均与原始步骤相符', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hour-seq-'))
  const store = openDatabase(dir, { configurationOnly: true })
  const { db } = store
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  let seed = 0xDCF013
  const draw = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed * n / 2 ** 32)
  }
  for (const p of ['a', 'b']) {
    db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(p, p, join(dir, p), 'dev', p)
    db.prepare("INSERT INTO thread(id,projectId,provider,updatedAt) VALUES(?,?,'codex',?)").run(p, p, new Date(now).toISOString())
  }
  const insert = id => {
    const date = new Date(now - [0, 1, 8, 16, 34][draw(5)] * 86400000).toISOString()
    const thread = draw(3) ? 'a' : 'b'
    db.prepare("INSERT INTO turn(id,threadId,inputId,status,startedAt,updatedAt,provider) VALUES(?,?,?,'completed',?,?,'codex')").run(id, thread, id, date, date)
    db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,'tool','step','','completed')").run(id, thread, id)
    db.prepare("INSERT INTO stepInfo(messageId,kind,summary,startedAt,durationMs) VALUES(?,'read','/x/test/SKILL.md',?,?)").run(id, Date.parse(date), draw(50))
  }
  const raw = db.prepare(`SELECT t.id turnId,t.startedAt,h.projectId,m.status,m.title,s.kind,s.summary,s.durationMs
    FROM turn t JOIN thread h ON t.threadId=h.id JOIN message m ON m.turnId=t.id JOIN stepInfo s ON s.messageId=m.id`)
  const sorted = rows => rows.toSorted((a, b) => a.name.localeCompare(b.name))
  const check = index => {
    const days = [0, 7, 14, 30][draw(4)], projectId = ['a', 'b', undefined][draw(3)]
    const since = new Date(now)
    since.setDate(since.getDate() - days + 1)
    since.setHours(0, 0, 0, 0)
    const rows = raw.all().filter(row => (!projectId || row.projectId === projectId) && (!days || Date.parse(row.startedAt) >= +since))
    const expected = monitorCalls(rows, [])
    const actual = readMonitorDashboard({ db, now, query: { days, projectId }, projectMetrics: [], usage: null,
      byTurn: new Map(), eventsByTurn: new Map(), hitByDate: new Map(), health: { gaps: [] } })
    for (const key of ['tools', 'skills']) assert.deepEqual(sorted(actual.calls[key]), sorted(expected[key]), `step ${index}, ${days} days, ${projectId}, ${key}`)
    assert.equal(actual.dashboard.summary.turns, rows.length)
  }
  for (let i = 0; i < 24; i++) insert(String(i))
  for (let i = 0; i < 100; i++) {
    if (i % 3 === 0) prebuildAll(db)
    const id = String(draw(24)), rollback = draw(5) === 0
    if (rollback) db.exec('BEGIN')
    switch (draw(7)) {
      case 0: db.prepare('DELETE FROM turn WHERE id=?').run(id); insert(id); break
      case 1: db.prepare("UPDATE thread SET projectId=CASE projectId WHEN 'a' THEN 'b' ELSE 'a' END WHERE id=?").run(draw(3) ? 'a' : 'b'); break
      case 2: db.prepare("UPDATE message SET status=? WHERE id=?").run(draw(3) ? 'failed' : 'completed', id); break
      default: db.prepare('UPDATE stepInfo SET kind=?,durationMs=? WHERE messageId=?').run(draw(3) ? 'command' : 'read', draw(100), id)
    }
    check(i)
    if (rollback) { db.exec('ROLLBACK'); check(i) }
  }
})

test('monitor query strictly validates the complete filter shape', () => {
  assert.deepEqual(parseMonitorQuery({ days: 7, page: 0 }), { days: 7, page: 0 })
  assert.deepEqual(parseMonitorQuery({ days: 7, waitForUsage: true }), { days: 7, waitForUsage: true })
  assert.equal(parseMonitorQuery({ days: 7, waitForUsage: 'true' }), null)
  assert.equal(parseMonitorQuery({ days: 6 }), null)
  assert.equal(parseMonitorQuery({ days: 7, arbitrary: true }), null)
  assert.equal(parseMonitorQuery({ days: 7, search: 'x'.repeat(161) }), null)
  assert.equal(parseMonitorQuery({ days: 7, page: -1 }), null)
})

test('增量缓存：轮次新增、更新、删除与回滚后多次读取始终匹配独立聚合', () => {
  const db = database()
  db.exec(`INSERT INTO thread(id,projectId) VALUES('th','p'); INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('t','th','completed','2026-12-31T09:00:00.000Z','2026-12-31T09:02:00.000Z');`)
  const query = { days: 0 }
  const read = () => readMonitorDashboard({ db, query, now, projectMetrics: [], usage: null, byTurn: new Map(),
    hitByDate: new Map(), eventsByTurn: new Map(), health: { queued: 0, capacity: 256, batchSize: 64,
      flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
  const model = new Map()
  const assertMatches = () => {
    const expected = monitorCalls([...model.values()], [])
    const actual = read().calls
    assert.deepEqual(actual.tools.slice().sort((a, b) => a.name.localeCompare(b.name)), expected.tools.slice().sort((a, b) => a.name.localeCompare(b.name)))
    assert.deepEqual(actual.skills, expected.skills)
  }
  assertMatches()
  db.exec(`INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('m1','t','th','step','Shell','completed','');
    INSERT INTO stepInfo VALUES('m1','command','private command',1798707600000,1200);`)
  model.set('m1', { turnId: 't', kind: 'command', title: 'Shell', status: 'completed', startedAt: 1798707600000, durationMs: 1200, summary: 'private command' })
  assertMatches(); assertMatches()
  db.exec(`INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('m2','t','th','step','Tool','failed','');
    INSERT INTO stepInfo VALUES('m2','read','',1798707601000,200);`)
  model.set('m2', { turnId: 't', kind: 'read', title: 'Tool', status: 'failed', startedAt: 1798707601000, durationMs: 200, summary: '' })
  assertMatches()
  db.exec(`INSERT INTO stepInfo VALUES('m1','edit','changed',1798707600000,1200)
    ON CONFLICT(messageId) DO UPDATE SET kind=excluded.kind,summary=excluded.summary;
    INSERT INTO stepInfo VALUES('m1','edit','changed again',1798707600000,1200)
    ON CONFLICT(messageId) DO UPDATE SET summary=excluded.summary;`)
  model.set('m1', { ...model.get('m1'), kind: 'edit', summary: 'changed again' })
  assertMatches()
  db.exec("DELETE FROM stepInfo WHERE messageId='m2'"); model.delete('m2')
  assertMatches()
  db.exec('BEGIN; UPDATE stepInfo SET kind=\'mcp\',summary=\'transaction-only\' WHERE messageId=\'m1\'')
  const during = read().calls
  assert.equal(during.tools.some(row => row.name.startsWith('MCP')), true)
  db.exec('ROLLBACK')
  assertMatches(); assertMatches()
  db.close()
})

test('持久聚合：外部连接写入由事务触发器失效，重复查询复用同一结果', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-monitor-cache-'))
  const path = join(dir, 'monitor.sqlite')
  const db = database(path), external = new DatabaseSync(path)
  db.exec(`INSERT INTO thread(id,projectId) VALUES('th','p'); INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('t','th','completed','2026-12-31T09:00:00.000Z','2026-12-31T09:02:00.000Z');`)
  const read = () => readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
    byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: { queued: 0, capacity: 256,
      batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
  try {
    assert.equal(read().calls.tools.length, 0)
    external.exec(`INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('m','t','th','step','Shell','completed','');
      INSERT INTO stepInfo VALUES('m','command','private external command',1798707600000,1200);`)
    assert.equal(read().calls.tools[0]?.name, 'command')
    assert.deepEqual(read().calls, read().calls)
  } finally { external.close(); db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('后台预统计分批落库；读取命中后不再扫描步骤，关闭后停止调度，并记录预热耗时', async t => {
  const db = database()
  db.exec("INSERT INTO thread(id,projectId) VALUES('th','p')")
  db.exec("INSERT INTO project VALUES('p')")
  const count = 2048
  const insertTurn = db.prepare("INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES(?,'th','completed','2026-12-31T09:00:00.000Z','2026-12-31T09:02:00.000Z')")
  for (let index = 0; index < count; index++) insertTurn.run(`t${index}`)
  const insertMessage = db.prepare("INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES(? ,?,'th','step','Shell','completed','')")
  const insertStep = db.prepare("INSERT INTO stepInfo VALUES(?,'command','private data',1798707600000,1200)")
  for (let index = 0; index < count; index++) {
    insertMessage.run(`m${index}`, `t${index}`)
    insertStep.run(`m${index}`)
  }
  try {
    assert.equal(prebuildMonitorAggregateBatch(db).scanned, 128)
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM monitorTurnAggregate').get()?.count), 128)
    const prebuilder = createMonitorDashboardPrebuilder(db)
    prebuilder.start()
    const deadline = Date.now() + 3000
    while (Number(db.prepare('SELECT count(*) AS count FROM monitorTimeAggregateProject').get()?.count) < 1 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    prebuilder.close()
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM monitorTurnAggregate').get()?.count), count)
    assert.equal(Number(db.prepare('SELECT turns FROM monitorTimeAggregate').get()?.turns), count)
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM monitorTimeAggregateProject').get()?.count), 1)
    const before = Number(db.prepare('SELECT count(*) AS count FROM monitorTurnAggregate').get()?.count)
    const originalFirst = db.prepare("SELECT data FROM monitorTurnAggregate WHERE turnId='t0'").get()?.data
    db.prepare('UPDATE monitorTurnAggregate SET data=? WHERE turnId=?').run('{"version":1,"calls":{"tools":[],"skills":[]}}', 't0')
    const query = { days: 0 }
    const result = readMonitorDashboard({ db, query, now, projectMetrics: [], usage: null, byTurn: new Map(),
      hitByDate: new Map(), eventsByTurn: new Map(), health: { queued: 0, capacity: 256, batchSize: 64,
        flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
    assert.equal(result.calls.tools[0]?.count, count)
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM monitorTurnAggregate').get()?.count), before)
    db.prepare('UPDATE monitorTurnAggregate SET data=? WHERE turnId=?').run(originalFirst, 't0')
    const warmTimes = []
    for (let index = 0; index < 5; index++) {
      const started = performance.now()
      readMonitorDashboard({ db, query, now, projectMetrics: [], usage: null, byTurn: new Map(), hitByDate: new Map(),
        eventsByTurn: new Map(), health: result.dashboard.health })
      warmTimes.push(performance.now() - started)
    }
    warmTimes.sort((a, b) => a - b)
    db.prepare('UPDATE monitorTurnAggregate SET data=? WHERE turnId=?').run('corrupt cache row', 't1')
    const recovered = readMonitorDashboard({ db, query, now, projectMetrics: [], usage: null, byTurn: new Map(),
      hitByDate: new Map(), eventsByTurn: new Map(), health: result.dashboard.health })
    assert.equal(recovered.calls.tools[0]?.count, count)
    db.exec('DELETE FROM monitorTurnAggregate')
    const coldStart = performance.now()
    readMonitorDashboard({ db, query, now, projectMetrics: [], usage: null, byTurn: new Map(), hitByDate: new Map(),
      eventsByTurn: new Map(), health: result.dashboard.health })
    const coldMs = performance.now() - coldStart
    t.diagnostic(`2048 turns, live fallback ${coldMs.toFixed(2)} ms; persisted hourly hit median ${warmTimes[2].toFixed(2)} ms`)
  } finally { db.close() }
})

test('同项目只失效被改轮次所在小时，其他小时保留且混合桶/回退查询精确', () => {
  const db = database()
  db.exec(`INSERT INTO project VALUES('p'); INSERT INTO thread(id,projectId) VALUES('th','p');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('old','th','completed','2026-12-30T08:10:00.000Z','2026-12-30T08:12:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('keep','th','completed','2026-12-31T09:10:00.000Z','2026-12-31T09:12:00.000Z');
    INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('mo','old','th','step','Shell','completed','');
    INSERT INTO stepInfo VALUES('mo','command','safe',1798618200000,100);
    INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('mk','keep','th','step','Read','completed','');
    INSERT INTO stepInfo VALUES('mk','read','safe',1798708200000,200);`)
  try {
    prebuildAll(db)
    const before = db.prepare('SELECT hourStart FROM monitorTimeAggregate WHERE projectId=\'p\' ORDER BY hourStart').all().map(row => Number(row.hourStart))
    assert.equal(before.length, 2)
    const keptHour = Number(db.prepare("SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId='keep'").get()?.hourStart)
    db.exec("UPDATE stepInfo SET kind='edit' WHERE messageId='mo'")
    assert.equal(Number(db.prepare("SELECT count(*) AS count FROM monitorTimeAggregate WHERE hourStart=?").get(keptHour)?.count), 1)
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM monitorTimeAggregate').get()?.count), 1)
    const result = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
      byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: { queued: 0, capacity: 256,
        batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
    assert.deepEqual(result.calls.tools.map(row => [row.name, row.count]).sort(), [['edit', 1], ['read', 1]])
    assert.equal(result.dashboard.summary.skillTurns, 0)
    db.exec("BEGIN; UPDATE stepInfo SET kind='mcp',summary='mcp.next' WHERE messageId='mo'")
    const during = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
      byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: result.dashboard.health })
    assert.deepEqual(during.calls.tools.map(row => [row.name, row.count]).sort(), [['MCP · mcp.next', 1], ['read', 1]])
    db.exec('ROLLBACK')
    const rolledBack = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
      byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: result.dashboard.health })
    assert.deepEqual(rolledBack.calls, result.calls)
    db.exec("DELETE FROM turn WHERE id='old'")
    const afterDelete = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
      byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: result.dashboard.health })
    assert.deepEqual(afterDelete.calls.tools.map(row => [row.name, row.count]), [['read', 1]])
    db.exec(`INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('new','th','completed','2026-12-31T10:10:00.000Z','2026-12-31T10:11:00.000Z');
      INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('mn','new','th','step','Shell','completed','');
      INSERT INTO stepInfo VALUES('mn','command','safe',1798711800000,100);`)
    const afterInsert = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
      byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: result.dashboard.health })
    assert.deepEqual(afterInsert.calls.tools.map(row => [row.name, row.count]).sort(), [['command', 1], ['read', 1]])
  } finally { db.close() }
})

test('时区变更后清除旧分桶；切回时重建而不重复累加', () => {
  const previousZone = process.env.TZ
  const db = database()
  try {
    process.env.TZ = 'America/Los_Angeles'
    db.exec(`INSERT INTO project VALUES('p'); INSERT INTO thread(id,projectId) VALUES('th','p');
      INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('t','th','completed','2026-12-31T07:30:00.000Z','2026-12-31T07:32:00.000Z');
      INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('m','t','th','step','Shell','completed','');
      INSERT INTO stepInfo VALUES('m','command','safe',1798702200000,100);`)
    prebuildAll(db)
    assert.equal(String(db.prepare('SELECT zone FROM monitorTimeAggregateState WHERE id=1').get()?.zone), 'America/Los_Angeles')
    process.env.TZ = 'Asia/Tokyo'
    prebuildAll(db)
    assert.equal(String(db.prepare('SELECT zone FROM monitorTimeAggregateState WHERE id=1').get()?.zone), 'Asia/Tokyo')
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM monitorTimeAggregate WHERE zone=\'Asia/Tokyo\'').get()?.count), 1)
    process.env.TZ = 'America/Los_Angeles'
    prebuildAll(db)
    assert.equal(String(db.prepare('SELECT zone FROM monitorTimeAggregateState WHERE id=1').get()?.zone), 'America/Los_Angeles')
    const result = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
      byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: { queued: 0, capacity: 256,
        batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
    assert.equal(result.calls.tools.find(row => row.name === 'command')?.count, 1)
    assert.equal(Number(db.prepare("SELECT turns FROM monitorTimeAggregate WHERE zone='America/Los_Angeles'").get()?.turns), 1)
  } finally {
    if (previousZone === undefined) delete process.env.TZ
    else process.env.TZ = previousZone
    db.close()
  }
})

test('无法持久化的超大轮次只回退一次，后续轮次仍被预热且结果精确', async () => {
  const db = database()
  db.exec(`INSERT INTO project VALUES('p'); INSERT INTO thread(id,projectId) VALUES('th','p');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('huge','th','completed','2026-12-31T08:00:00.000Z','2026-12-31T08:01:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('later','th','completed','2026-12-31T09:00:00.000Z','2026-12-31T09:01:00.000Z');`)
  const insertMessage = db.prepare("INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES(?,'huge','th','step','调用工具','completed','')")
  const insertStep = db.prepare('INSERT INTO stepInfo VALUES(?,?,?,1798704000000,10)')
  for (let index = 0; index < 500; index++) {
    const name = `tool${index}${'x'.repeat(68)}`
    insertMessage.run(`hm${index}`)
    insertStep.run(`hm${index}`, 'mcp', name)
  }
  db.exec("INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('lm','later','th','step','Shell','completed',''); INSERT INTO stepInfo VALUES('lm','command','safe',1798707600000,10);")
  const prebuilder = createMonitorDashboardPrebuilder(db)
  try {
    prebuilder.start()
    const deadline = Date.now() + 3000
    while (Number(db.prepare('SELECT count(*) AS count FROM monitorTimeAggregateProject').get()?.count) < 1 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    prebuilder.close()
    assert.equal(Number(db.prepare("SELECT count(*) AS count FROM monitorTurnAggregate WHERE turnId='huge'").get()?.count), 0)
    assert.equal(Number(db.prepare("SELECT count(*) AS count FROM monitorTurnAggregate WHERE turnId='later'").get()?.count), 1)
    assert.equal(Number(db.prepare('SELECT count(*) AS count FROM monitorTimeAggregateTurn').get()?.count), 2)
    const result = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
      byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: { queued: 0, capacity: 256,
        batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
    assert.equal(result.calls.tools.length, 501)
    assert.equal(result.calls.tools.find(row => row.name === 'command')?.count, 1)
  } finally { prebuilder.close(); db.close() }
})

test('reads exact project/date tasks in one batched scope and leaves unknown JEV rows out', () => {
  const db = database()
  db.exec(`INSERT INTO project VALUES('p1'),('p2');
    INSERT INTO thread(id,projectId) VALUES('th1','p1'),('th2','p2');
    INSERT INTO taskAnalysis VALUES('task-a','p1','th1','new',2,'2026-12-31T10:00:00.000Z');
    INSERT INTO taskAnalysis VALUES('task-b','p2','th2','new',1,'2026-12-30T10:00:00.000Z');
    INSERT INTO taskAnalysis VALUES('task-unknown','p1','th1','unknown',1,'2026-12-31T10:00:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('a1','th1','failed','2026-12-31T09:00:00.000Z','2026-12-31T09:02:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('a2','th1','completed','2026-12-31T09:03:00.000Z','2026-12-31T09:06:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('b1','th2','completed','2026-12-30T09:00:00.000Z','2026-12-30T09:02:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('u1','th1','failed','2026-12-31T08:00:00.000Z','2026-12-31T08:02:00.000Z');
    ALTER TABLE turn ADD COLUMN error TEXT NOT NULL DEFAULT '';
    INSERT INTO taskAnalysisInput(taskId,turnId,isRetry) VALUES('task-a','a1',0),('task-a','a2',1),('task-b','b1',NULL),('task-unknown','u1',0);
    UPDATE taskAnalysisInput SET waitStartedAt='2026-12-31T09:05:00.000Z' WHERE turnId='a2';
    INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('m2','a2','th1','agent','secret body','completed','private');
    INSERT INTO agentThread VALUES('m2','2026-12-31T09:04:00.000Z');
    INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('m1','a1','th1','tool','Shell','failed','secret body');
    INSERT INTO stepInfo VALUES('m1','command','private command',1798707600000,1200);
    INSERT INTO turnContext VALUES('a1','p1',5,0,10,0);
    INSERT INTO contextObservation VALUES('obs1','p1','a1','2026-12-31T09:01:00.000Z',3,2,1,0);
  `)
  const result = readMonitorDashboard({ db, query: { days: 7, projectId: 'p1', taskId: 'task-a' }, now,
    projectMetrics: [], usage: null, byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(),
    usagePending: true,
    health: { queued: 0, capacity: 256, batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
  assert.equal(result.dashboard.summary.total, 1)
  assert.equal(result.dashboard.summary.failed, 0)
  assert.equal(result.dashboard.tasks[0].turns, 2)
  assert.equal(result.dashboard.tasks[0].status, 'completed')
  assert.equal(result.dashboard.tasks[0].tools, 1)
  assert.equal(result.calls.tools[0].failed, 1)
  assert.equal(result.context.turns, 1)
  assert.equal(result.dashboard.detail?.events.length, 9)
  assert.equal(result.dashboard.detail?.children, 1)
  assert.equal(result.dashboard.detail?.waitMs, 60_000)
  assert.equal(result.dashboard.detail?.events.filter(e => e.kind === 'finish').length, 2)
  assert.equal(result.dashboard.detail?.events.find(event => event.kind === 'context')?.at, '2026-12-31T09:01:00.000Z')
  assert.equal(result.dashboard.detail?.events.find(event => event.kind === 'context')?.chars, 6)
  assert.equal(result.dashboard.detail?.events.filter(event => event.kind === 'retry').length, 1)
  assert.equal(result.dashboard.summary.retried, 1)
  assert.equal(result.dashboard.usagePending, true)
  assert.ok(!JSON.stringify(result).includes('secret body'))
  assert.ok(!String(db.prepare('SELECT data FROM monitorTurnAggregate WHERE turnId=\'a1\'').get()?.data).includes('private command'))
  const old = readMonitorDashboard({ db, query: { days: 7, projectId: 'p2' }, now, projectMetrics: [], usage: null,
    byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: result.dashboard.health })
  assert.equal(old.dashboard.tasks[0].retries, null)
  assert.equal(old.dashboard.summary.retried, null)
  db.close()
})

test('任务标题批量复用、手动标题优先、跨日读取且详情与搜索一致', () => {
  const db = database()
  db.exec(`INSERT INTO thread(id,projectId,title) VALUES('th','p',''),('manual','p','手动标题');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt,inputId,source) VALUES
      ('first','th','completed','2026-12-01T10:00:00.000Z','2026-12-01T10:01:00.000Z','in-first','workbench'),
      ('task-a-123456','th','completed','2026-12-20T10:00:00.000Z','2026-12-20T10:01:00.000Z','in-a','workbench'),
      ('task-b-123456','th','completed','2026-12-31T10:00:00.000Z','2026-12-31T10:01:00.000Z','in-b','workbench'),
      ('manual-task-123','manual','completed','2026-12-31T11:00:00.000Z','2026-12-31T11:01:00.000Z','in-manual','workbench'),
      ('missing-task-1','th','completed','2026-12-31T11:30:00.000Z','2026-12-31T11:31:00.000Z','in-missing','workbench');
    INSERT INTO taskAnalysis VALUES
      ('task-a-123456','p','th','new',1,'2026-12-31T10:00:00.000Z'),
      ('task-b-123456','p','th','continue',1,'2026-12-31T10:00:00.000Z'),
      ('manual-task-123','p','manual','new',1,'2026-12-31T10:00:00.000Z'),
      ('missing-task-1','p','th','new',1,'2026-12-31T10:00:00.000Z');
    INSERT INTO taskAnalysisInput(inputId,taskId,turnId,isRetry) VALUES
      ('in-a','task-a-123456','task-a-123456',0),('in-b','task-b-123456','task-b-123456',0),
      ('in-manual','manual-task-123','manual-task-123',0),('wrong-input','missing-task-1','missing-task-1',0);
    INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES
      ('m-first','first','th','user','','completed','会话首轮私密原文'),
      ('m-a','task-a-123456','th','user','','completed','任务甲私密原文'),
      ('m-b','task-b-123456','th','user','','completed','任务乙私密原文：修复监控任务标题搜索'),
      ('m-manual','manual-task-123','manual','user','','completed','人工任务原文');
    INSERT INTO message(seq,id,turnId,threadId,role,title,status,text,steeredAt)
      VALUES(0,'m-steered','task-b-123456','th','user','','completed','steered-private','2026-12-31T10:00:00.000Z');`)
  db.exec("ALTER TABLE turn ADD COLUMN error TEXT NOT NULL DEFAULT ''")
  db.prepare("UPDATE turn SET inputId='in-missing' WHERE id='missing-task-1'").run()
  const titleCache = new Map()
  const analysis = readMonitorTaskAnalysis(db, { status: 'ready', pending: 0, tasks: [] }, { days: 7 }, now, 'zh-CN', titleCache)
  const taskA = analysis.tasks.find(task => task.taskId === 'task-a-123456')
  const taskB = analysis.tasks.find(task => task.taskId === 'task-b-123456')
  assert.ok(taskA?.title)
  assert.ok(taskB?.title)
  assert.notEqual(taskA.title, '会话首轮私密原文')
  assert.notEqual(taskA.title, '任务甲私密原文')
  assert.equal(analysis.tasks.find(task => task.taskId === 'manual-task-123')?.title, '手动标题')
  assert.ok(analysis.tasks.find(task => task.taskId === 'missing-task-1')?.title)
  assert.equal(JSON.stringify(analysis).includes('私密原文'), false)
  assert.equal(JSON.stringify(analysis).includes('steered-private'), false)

  const health = { queued: 0, capacity: 256, batchSize: 64, flushIntervalMs: 100, affectedTasks: 1, gapCount: 1,
    gaps: [{ at: '2026-12-31T10:00:00.000Z', reason: 'overflow', count: 1, projectId: 'p', taskId: 'task-b-123456' }] }
  const result = readMonitorDashboard({ db, query: { days: 0, taskId: 'task-b-123456' }, now,
    projectMetrics: [], usage: null, byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health,
    locale: 'zh-CN', titleCache })
  assert.equal(result.dashboard.tasks.find(task => task.taskId === 'task-b-123456')?.title, taskB.title)
  assert.equal(result.dashboard.recent.find(task => task.taskId === 'task-b-123456')?.title, taskB.title)
  assert.equal(result.dashboard.detail?.task.title, taskB.title)
  assert.equal(result.dashboard.health.gaps[0].title, taskB.title)
  const shortSearch = readMonitorDashboard({ db, query: { days: 0, search: '#task-b-' }, now,
    projectMetrics: [], usage: null, byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health,
    locale: 'zh-CN', titleCache })
  assert.equal(shortSearch.dashboard.matched, 1)
  assert.equal(shortSearch.dashboard.tasks[0].taskId, 'task-b-123456')
  const nameSearch = readMonitorDashboard({ db, query: { days: 0, search: taskB.title }, now,
    projectMetrics: [], usage: null, byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health,
    locale: 'zh-CN', titleCache })
  assert.equal(nameSearch.dashboard.matched, 1)
  assert.equal(result.dashboard.detail?.task.startedAt, '2026-12-31T10:00:00.000Z')
  assert.equal(titleCache.get('task-b-123456'), taskB.title, '同一请求没有重复生成不同标题')
  db.close()
})

test('任务 token 缺失原因区分未上报、未关联与无样本，并在列表、最近和详情一致', () => {
  const db = database()
  db.exec(`INSERT INTO thread(id,projectId) VALUES('th','p');
    INSERT INTO taskAnalysis VALUES('task-unreported','p','th','new',1,'2026-12-31T10:00:00.000Z');
    INSERT INTO taskAnalysis VALUES('task-unlinked','p','th','new',1,'2026-12-31T10:00:00.000Z');
    INSERT INTO taskAnalysis VALUES('task-no-data','p','th','new',1,'2026-12-31T10:00:00.000Z');
    INSERT INTO taskAnalysis VALUES('task-zero','p','th','new',1,'2026-12-31T10:00:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('tu','th','completed','2026-12-31T09:00:00.000Z','2026-12-31T09:01:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('tl','th','completed','2026-12-31T09:02:00.000Z','2026-12-31T09:03:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('tn','th','completed','2026-12-31T09:04:00.000Z','2026-12-31T09:05:00.000Z');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('tz','th','completed','2026-12-31T09:06:00.000Z','2026-12-31T09:07:00.000Z');
    ALTER TABLE turn ADD COLUMN error TEXT NOT NULL DEFAULT '';
    INSERT INTO taskAnalysisInput(taskId,turnId,isRetry) VALUES
      ('task-unreported','tu',0),('task-unlinked','tl',0),('task-no-data','tn',0),('task-zero','tz',0);`)
  const empty = { input: null, output: null, read: null, write: null, validInput: 0,
    validRequests: 0, requests: 2, writeRequests: 0, unknownInput: null }
  const result = readMonitorDashboard({ db, query: { days: 0, taskId: 'task-unreported' }, now,
    projectMetrics: [], usage: null,
    byTurn: new Map([
      ['tu', empty],
      ['orphan-turn', { ...empty, requests: 1 }],
      ['tz', { ...empty, input: 0, output: 0, requests: 1 }],
    ]),
    hitByDate: new Map(), eventsByTurn: new Map(),
    health: { queued: 0, capacity: 256, batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] } })
  const byId = id => result.dashboard.tasks.find(task => task.taskId === id)
  assert.equal(byId('task-unreported').tokens, null)
  assert.equal(byId('task-unreported').tokenMissingReason, 'unreported')
  assert.equal(byId('task-unlinked').tokenMissingReason, 'unlinked')
  assert.equal(byId('task-no-data').tokenMissingReason, 'unlinked')
  assert.equal(byId('task-zero').tokens, 0)
  assert.equal('tokenMissingReason' in byId('task-zero'), false)
  assert.equal(result.dashboard.detail.task.tokenMissingReason, 'unreported')
  assert.equal(result.dashboard.recent.find(task => task.taskId === 'task-unreported').tokenMissingReason, 'unreported')
  const noOrphans = readMonitorDashboard({ db, query: { days: 0 }, now, projectMetrics: [], usage: null,
    byTurn: new Map(), hitByDate: new Map(), eventsByTurn: new Map(), health: result.dashboard.health })
  assert.equal(noOrphans.dashboard.tasks.find(task => task.taskId === 'task-no-data').tokenMissingReason, 'no-data')
  db.close()
})

test('持久聚合：关闭重开后无需旧 message/stepInfo 表仍可读出监控统计', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-monitor-persist-'))
  const path = join(dir, 'monitor.sqlite')
  const db = database(path)
  db.exec(`INSERT INTO thread(id,projectId) VALUES('th','p');
    INSERT INTO turn(id,threadId,status,startedAt,updatedAt) VALUES('t','th','completed','2026-12-31T09:00:00.000Z','2026-12-31T09:02:00.000Z');
    INSERT INTO message(id,turnId,threadId,role,title,status,text) VALUES('m','t','th','step','Shell','completed','secret body');
    INSERT INTO stepInfo VALUES('m','command','private arguments /Users/private',1798707600000,1200);`)
  const input = { db, query: { days: 0 }, now, projectMetrics: [], usage: null, byTurn: new Map(), hitByDate: new Map(),
    eventsByTurn: new Map(), health: { queued: 0, capacity: 256, batchSize: 64, flushIntervalMs: 100,
      affectedTasks: 0, gapCount: 0, gaps: [] } }
  try {
    const before = readMonitorDashboard(input)
    assert.equal(before.calls.tools[0]?.name, 'command')
    const data = String(db.prepare('SELECT data FROM monitorTurnAggregate WHERE turnId=\'t\'').get()?.data)
    assert.ok(!data.includes('private arguments'))
    assert.ok(!data.includes('secret body'))
    db.prepare("UPDATE monitorTurnAggregate SET data='corrupt' WHERE turnId='t'").run()
    assert.deepEqual(readMonitorDashboard(input).calls, before.calls)
    db.exec('DROP TABLE stepInfo; DROP TABLE message;')
    db.close()
    const reopened = new DatabaseSync(path)
    try {
      assert.deepEqual(readMonitorDashboard({ ...input, db: reopened }).calls, before.calls)
    } finally { reopened.close() }
  } finally { try { db.close() } catch {}; rmSync(dir, { recursive: true, force: true }) }
})

test('工作库迁移：monitor 聚合表与失效触发器随 schema 版本创建并可重开', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-monitor-schema-'))
  try {
    const first = openDatabase(dir, { configurationOnly: true })
    assert.equal(first.db.prepare('PRAGMA user_version').get()?.user_version, DESKTOP.work.schema)
    assert.ok(first.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitorTurnAggregate'").get())
    assert.ok(first.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitorTimeAggregate'").get())
    assert.equal(first.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='trigger' AND name LIKE 'monitor_aggregate_%'").get()?.count, 9)
    assert.equal(first.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='trigger' AND name LIKE 'monitor_bucket_%'").get()?.count, 3)
    first.db.exec('DROP TABLE taskAnalysisPending; DROP TABLE taskAnalysisProgress')
    first.db.exec("CREATE TRIGGER monitor_bucket_step_delete AFTER DELETE ON stepInfo BEGIN DELETE FROM monitorTimeAggregate; END; DROP INDEX monitor_time_day; ALTER TABLE monitorTimeAggregate DROP COLUMN dayKey; PRAGMA user_version=62")
    first.close()
    const second = openDatabase(dir, { configurationOnly: true })
    assert.equal(second.db.prepare('PRAGMA user_version').get()?.user_version, DESKTOP.work.schema)
    assert.equal(second.db.prepare('SELECT threadId,baselineSeq FROM taskAnalysisProgress').get(), undefined)
    assert.equal(second.db.prepare('SELECT inputId,seq,settledAt FROM taskAnalysisPending').get(), undefined)
    assert.equal(second.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='monitor_bucket_step_delete'").get(), undefined)
    assert.match(String(second.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='monitor_bucket_member_invalidate'").get()?.sql), /hourStart/)
    assert.ok(second.db.prepare('PRAGMA table_info(monitorTimeAggregate)').all().some(row => row.name === 'dayKey'))
    assert.ok(second.db.prepare('SELECT 1 FROM monitorTurnAggregate').get() === undefined)
    second.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('task list filters do not alter dashboard summary or recent tasks', () => {
  const tasks = Array.from({ length: 10 }, (_, index) => ({
    taskId: `task-${index}`, projectId: 'p1', turns: 1, updatedAt: `2026-12-${String(31 - index).padStart(2, '0')}T10:00:00.000Z`,
    relation: 'new', title: `task ${index}`, status: index === 0 ? 'failed' : 'completed', startedAt: `2026-12-${String(31 - index).padStart(2, '0')}T10:00:00.000Z`,
    durationMs: index === 0 ? null : index * 100, tools: index, tokens: index * 10, retries: null, verified: null, gap: false,
  }))
  const all = monitorDashboard({ days: 0 }, { tasks, skillTurns: 3, turns: 20, usage: null, hitByDate: new Map([['2026-12-31', 0.5]]),
    health: { queued: 1, capacity: 256, batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] }, now })
  const filtered = monitorDashboard({ days: 0, status: 'failed', search: 'task-0' }, { tasks, skillTurns: 3, turns: 20, usage: null, hitByDate: new Map(), health: all.health, now })
  assert.equal(filtered.summary.total, all.summary.total)
  assert.deepEqual(filtered.recent, all.recent)
  assert.equal(filtered.matched, 1)
  assert.equal(filtered.tasks.length, 1)
  assert.equal(all.pageSize, 8)
  assert.equal(all.tasks.length, 8)
  assert.equal(all.trend.at(-1)?.hitRate, 0.5)
  const detailFilter = monitorDashboard({ days: 0, taskId: 'task-0' }, { tasks, skillTurns: 3, turns: 20, usage: null, hitByDate: new Map(), health: all.health, now })
  assert.equal(detailFilter.summary.total, 10)
  assert.equal(detailFilter.tasks.length, 8)
  const second = monitorDashboard({ days: 0, sort: 'tools', direction: 1, page: 99 }, { tasks, skillTurns: 3, turns: 20, usage: null, hitByDate: new Map(), health: all.health, now })
  assert.equal(second.page, 1)
  assert.deepEqual(second.tasks.map(task => task.tools), [8, 9])
  const foldedSearch = monitorDashboard({ days: 0, search: 'TASK-9' }, { tasks, skillTurns: 3, turns: 20, usage: null, hitByDate: new Map(), health: all.health, now })
  assert.equal(foldedSearch.matched, 1)
  assert.equal(foldedSearch.tasks[0].taskId, 'task-9')
})

test('empty history and unknown metrics stay null; sort and pagination remain stable', () => {
  const empty = monitorDashboard({ days: 7 }, { tasks: [], skillTurns: 0, turns: 0, usage: null, hitByDate: new Map(),
    health: { queued: 0, capacity: 256, batchSize: 64, flushIntervalMs: 100, affectedTasks: 0, gapCount: 0, gaps: [] }, now })
  assert.equal(empty.summary.medianMs, null)
  assert.equal(empty.summary.p95Ms, null)
  assert.equal(empty.summary.verified, null)
  assert.equal(empty.usage, null)
  assert.equal(empty.trend.length, 7)
  const failureSafe = monitorDashboard({ days: 0, sort: 'duration' }, { tasks: [
    { taskId: 'missing', projectId: 'p', turns: 1, updatedAt: '', relation: 'new', title: 'missing', status: 'unknown', startedAt: '', durationMs: null, tools: 0, tokens: null, retries: null, verified: null, gap: false },
  ], skillTurns: 0, turns: 0, usage: null, hitByDate: new Map(), health: empty.health, now })
  assert.equal(failureSafe.tasks[0].durationMs, null)
})

test('生成式对照：项目、自然日、成功分母和分页在输入乱序后仍与直接筛选一致', () => {
  let seed = 0x13579
  const pick = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n
  for (let i = 0; i < 60; i++) {
    const days = [7, 14, 30][pick(3)]
    const tasks = Array.from({ length: pick(150) }, (_, j) => ({
      taskId: 't-' + j, projectId: 'p-' + pick(3), title: 'T',
      startedAt: new Date(2026, 11, 31 - pick(days), pick(24), pick(60)).toISOString(),
      durationMs: pick(5) ? pick(1000) : null, tools: pick(10), retries: pick(4),
      status: ['completed', 'failed', 'running', 'cancelled'][pick(4)],
    }))
    const projectId = 'p-' + pick(3)
    const rows = tasks.filter(t => t.projectId === projectId)
    const input = { tasks, skillTurns: 0, turns: tasks.length, usage: null, hitByDate: new Map(), health: {}, now }
    const query = { days, projectId, status: 'failed', page: pick(4) }
    const result = monitorDashboard(query, input)
    assert.deepEqual(result.trend, monitorDashboard(query, { ...input, tasks: tasks.slice().reverse() }).trend)
    assert.equal(result.summary.total, rows.length)
    assert.equal(result.matched, rows.filter(t => t.status === 'failed').length)
    assert.equal(result.page, Math.max(0, Math.min(query.page, Math.ceil(result.matched / result.pageSize) - 1)))
    assert.equal(result.trend.reduce((n, d) => n + d.total, 0), rows.length)
    for (const day of result.trend) {
      const sample = rows.filter(t => new Date(t.startedAt).toDateString() === new Date(day.date + 'T12:00:00').toDateString())
      assert.equal(day.total, sample.length)
      for (const status of ['completed', 'failed']) assert.equal(day[status], sample.filter(t => t.status === status).length)
    }
  }
})

test('生成式对照：并行等待区间与按毫秒标记的并集一致，重复和乱序不改变时长', async () => {
  const { mergeMonitorWaitIntervals } = await import('../algorithms/monitor-execution.ts')
  let seed = 0xbac6
  const next = max => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % max
  for (let trial = 0; trial < 120; trial++) {
    const covered = new Set()
    const ranges = Array.from({ length: next(30) }, () => {
      const start = next(250), end = start + next(40)
      for (let ms = start; ms < end; ms++) covered.add(ms)
      return { start, end }
    })
    const expected = ranges.length ? covered.size : null
    assert.equal(mergeMonitorWaitIntervals(ranges), expected)
    assert.equal(mergeMonitorWaitIntervals([...ranges, ...ranges].reverse()), expected)
  }
})
