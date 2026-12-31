import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { acquireDesktopLock } from '../../plugin-host.ts'
import { openDatabase } from '../database.ts'
import { installHistoryViews } from '../forks.ts'
import { evaluateCompactionPlan } from '../algorithms/storage-maintenance.ts'
import { maintainWorkStorage } from '../storage-maintenance.ts'

if (!isMainThread) {
  const { mode, path, desktopDir } = workerData
  if (mode === 'configWriterTry') {
    let opened
    try {
      opened = openDatabase(desktopDir, { configurationOnly: true })
      opened.transaction(() => opened.db.exec("UPDATE settings SET noticeLevel='on'"))
      parentPort.postMessage({ ok: true })
    } catch (error) {
      parentPort.postMessage({ ok: false, errcode: error?.errcode ?? null, message: error?.message || String(error) })
    } finally {
      opened?.close()
    }
  } else {
    let db
    let release
    let configDb
    if (mode === 'hostLock') {
      release = acquireDesktopLock(path)
    } else if (mode === 'dbReader') {
      db = new DatabaseSync(path, { readOnly: true })
      db.exec('BEGIN')
      db.prepare('SELECT revision FROM settings').get()
    } else if (mode === 'dbWriter') {
      db = new DatabaseSync(path)
      db.exec('BEGIN IMMEDIATE')
    } else if (mode === 'dbWriterExclusive') {
      db = new DatabaseSync(path)
      db.exec('BEGIN EXCLUSIVE')
    } else if (mode === 'configWriterHold') {
      configDb = openDatabase(desktopDir, { configurationOnly: true })
      configDb.db.exec("BEGIN IMMEDIATE; UPDATE settings SET noticeLevel='on';")
    }
    parentPort.postMessage('locked')
    parentPort.once('message', () => {
      try { configDb?.db.exec('ROLLBACK') } catch { /* ignore */ }
      try { configDb?.close() } finally {
        try { db?.close() } finally { release?.() }
      }
      parentPort.postMessage('released')
    })
  }
}

const CLI_PATH = fileURLToPath(new URL('../../../../scripts/work-storage-maintenance.mjs', import.meta.url))
const POLICY = DESKTOP.work.maintenance
const SEED = 20261230

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function createFixture(t, { init = true, withDesktopLock = false } = {}) {
  const base = realpathSync(tmpdir())
  const sandbox = mkdtempSync(join(base, 'cf-storage-maint-'))
  const homeRoot = join(sandbox, 'home')
  const desktopDir = join(homeRoot, DESKTOP.dataDir)
  const workDir = join(desktopDir, DESKTOP.files.workDirectory)
  const dbPath = join(workDir, DESKTOP.files.workStore)
  const desktopLockPath = join(desktopDir, DESKTOP.files.pluginLock)
  const workLockPath = join(workDir, DESKTOP.files.pluginLock)
  const isolatedTmp = join(sandbox, 'tmp')
  mkdirSync(isolatedTmp, { recursive: true, mode: 0o700 })
  mkdirSync(desktopDir, { recursive: true, mode: 0o700 })

  const restoreModes = []
  t.after(() => {
    for (const [path, mode] of restoreModes.reverse()) {
      try { chmodSync(path, mode) } catch { /* ignore cleanup */ }
    }
    assert.equal(dirname(sandbox), base)
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 })
  })

  if (init) {
    openDatabase(desktopDir).close()
    chmodSync(dbPath, 0o600)
    if (withDesktopLock) {
      const release = acquireDesktopLock(desktopDir)
      release()
    }
  }
  return {
    sandbox, homeRoot, desktopDir, workDir, dbPath, desktopLockPath, workLockPath, isolatedTmp,
    trackMode(path, mode) { restoreModes.push([path, mode]) },
    isolatedEnv(extra = {}) {
      return {
        PATH: process.env.PATH || '',
        HOME: join(sandbox, 'fake-os-home'),
        CHONKYFISH_DESKTOP_HOME: join(sandbox, 'ignored-env-home'),
        TMPDIR: isolatedTmp,
        ...extra,
      }
    },
  }
}

async function withWorkerLock(spec, run) {
  const worker = new Worker(new URL(import.meta.url), { workerData: spec })
  try {
    await new Promise((res, rej) => {
      worker.once('message', msg => (msg === 'locked' ? res() : rej(new Error(String(msg)))))
      worker.once('error', rej)
    })
    return await run()
  } finally {
    worker.postMessage('release')
    await new Promise(res => worker.once('exit', res))
  }
}

function runWorkerOnce(spec) {
  return new Promise((res, rej) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: spec })
    worker.once('message', res)
    worker.once('error', rej)
  })
}

function seedWorkbench(dbPath, { projects = 8, threadsPerProject = 5, turnsPerThread = 5, payloadBytes = 8192, deleteRatio = 0.75, withOptionalTables = true } = {}) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; BEGIN IMMEDIATE;')
    db.exec("UPDATE settings SET noticeLevel='on', followUpMode='queue', settledRetentionDays=45, useMemories=0, maxConcurrentAgents=4")
    if (withOptionalTables) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS projectAction(
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          spec TEXT NOT NULL, lastUsed INTEGER NOT NULL DEFAULT 0) STRICT;
        CREATE TABLE IF NOT EXISTS threadRepository(
          threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
          name TEXT NOT NULL, PRIMARY KEY(threadId,name)) STRICT;
      `)
    }
    const insProject = db.prepare('INSERT INTO project(id,name,path,device,inode,scratch,pinned) VALUES(?,?,?,?,?,?,?)')
    const insThread = db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt,title,turnId,settledAt) VALUES(?,?,?,?,?,?,?,?)')
    const insTurn = db.prepare('INSERT INTO turn(id,threadId,inputId,status,error,updatedAt,provider,source) VALUES(?,?,?,?,?,?,?,?)')
    const insMsg = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
    const insStep = db.prepare('INSERT INTO stepInfo(messageId,kind,summary,startedAt,exitCode,durationMs) VALUES(?,?,?,?,?,?)')
    const insPending = db.prepare('INSERT INTO pending(id,turnId,body) VALUES(?,?,?)')
    const insAgent = db.prepare('INSERT INTO agentThread(messageId,childId,revision,instanceId,model,roleId,avatar) VALUES(?,?,?,?,?,?,?)')
    const insAgentItem = db.prepare('INSERT INTO agentItem(messageId,itemKey,body) VALUES(?,?,?)')
    const insProvider = db.prepare('INSERT INTO workProvider(id,config) VALUES(?,?)')
    const insFork = db.prepare('INSERT INTO threadFork(threadId,sourceThreadId,rootThreadId,turnId) VALUES(?,?,?,?)')
    const insForkHist = db.prepare('INSERT INTO forkHistory(threadId,turnId) VALUES(?,?)')
    const insIssue = db.prepare('INSERT INTO issue(title,createdAt) VALUES(?,?)')
    const insIssueThread = db.prepare('INSERT INTO issueThread(threadId,issueId) VALUES(?,?)')
    const insIssueNote = db.prepare('INSERT INTO issueNote(issueId,threadId,messageId,kind,text,createdAt) VALUES(?,?,?,?,?,?)')
    const insSettleExec = db.prepare(`INSERT INTO sessionSettleExecution(
      executionKey,previewId,requestHash,actorKind,actorSessionId,actorEpoch,actorMessageId,actorItemId,
      rule,thresholdDays,retentionDays,executedAt,resultJson
    ) VALUES(?,?,?,'companion','desktop','1','m','i','explicit_refs',NULL,45,?,?)`)
    const insSettleAudit = db.prepare(`INSERT INTO sessionSettleAudit(
      id,executionKey,previewId,threadId,projectId,actorKind,actorSessionId,actorEpoch,actorMessageId,actorItemId,
      rule,thresholdDays,retentionDays,settledAt
    ) VALUES(?,?,?,?,?,'companion','desktop','1','m','i','explicit_refs',NULL,45,?)`)
    const insAction = withOptionalTables ? db.prepare('INSERT INTO projectAction(id,projectId,spec,lastUsed) VALUES(?,?,?,?)') : null
    const insRepo = withOptionalTables ? db.prepare('INSERT INTO threadRepository(threadId,name) VALUES(?,?)') : null

    const ts = '2026-12-30T00:00:00.000Z'
    insProvider.run('prov-b', '{}')
    insProvider.run('prov-a', '{}')
    const threadIds = []
    let keepThread = null
    let firstTurnOfKeep = null
    let lastTurnOfKeep = null
    let firstMsgId = null
    for (let p = 0; p < projects; p++) {
      const pid = `proj-${p}`
      insProject.run(pid, `P${p}`, `/fake/proj/${p}`, 'dev1', `ino-${p}`, 0, p === 0 ? 1 : 0)
      insAction?.run(`act-${p}-b`, pid, '{"name":"b","command":"echo b"}', 0)
      insAction?.run(`act-${p}-a`, pid, '{"name":"a","command":"echo a"}', 0)
      for (let th = 0; th < threadsPerProject; th++) {
        const tid = `thr-${p}-${th}`
        threadIds.push({ tid, pid })
        insThread.run(tid, pid, 'codex', '', ts, `Thread ${p}-${th}`, null, null)
        insRepo?.run(tid, `repo-${p}`)
        let lastTurn = null
        for (let tu = 0; tu < turnsPerThread; tu++) {
          const turnId = `turn-${p}-${th}-${tu}`
          lastTurn = turnId
          if (p === projects - 1 && th === threadsPerProject - 1) {
            keepThread = tid
            if (!firstTurnOfKeep) firstTurnOfKeep = turnId
            lastTurnOfKeep = turnId
          }
          insTurn.run(turnId, tid, `in-${turnId}`, 'completed', '', ts, 'codex', 'workbench')
          const text = `payload-${p}-${th}-${tu}-` + 'x'.repeat(payloadBytes)
          insMsg.run(`msg-u-${turnId}`, tid, turnId, 'user', '', `ask-${turnId}`, 'completed')
          insMsg.run(`msg-a-${turnId}`, tid, turnId, 'assistant', '', text, 'completed')
          insMsg.run(`msg-s-${turnId}`, tid, turnId, 'step', 'shell', text, 'completed')
          insStep.run(`msg-s-${turnId}`, 'command', 'run', 1000 + tu, 0, 50)
          if (tu === 0) {
            insAgent.run(`msg-a-${turnId}`, `child-${tid}`, 1, 'codex', 'm', 'coder', 'shark')
            insAgentItem.run(`msg-a-${turnId}`, 'k1', text.slice(0, 200))
            insAgentItem.run(`msg-a-${turnId}`, 'k2', 'second')
          }
          if (!firstMsgId && p === projects - 1 && th === threadsPerProject - 1) firstMsgId = `msg-a-${turnId}`
        }
        db.prepare('UPDATE thread SET turnId=? WHERE id=?').run(lastTurn, tid)
      }
    }

    insPending.run('pend-2', lastTurnOfKeep, '{"b":2}')
    insPending.run('pend-1', lastTurnOfKeep, '{"a":1}')
    const issueId = Number(insIssue.run('Persistent issue', ts).lastInsertRowid)
    insIssueThread.run(keepThread, issueId)
    insIssueNote.run(issueId, keepThread, firstMsgId, 'answer', 'snapshot survives deletes', ts)
    insIssueNote.run(issueId, threadIds[0].tid, null, 'selection', 'orphan snapshot survives', ts)

    const forkTid = 'thr-fork-survivor'
    const keepProject = threadIds.at(-1).pid
    insThread.run(forkTid, keepProject, 'codex', '', ts, 'Fork survivor', firstTurnOfKeep, null)
    insFork.run(forkTid, keepThread, keepThread, firstTurnOfKeep)
    insForkHist.run(forkTid, firstTurnOfKeep)
    insIssueThread.run(forkTid, issueId)

    insSettleExec.run('exec-1', 'prev-1', 'hash-1', ts, '{"settled":true}')
    insSettleAudit.run('audit-1', 'exec-1', 'prev-1', threadIds[0].tid, threadIds[0].pid, ts)

    const deleteCount = Math.floor((threadIds.length - 1) * deleteRatio)
    for (let i = 0; i < deleteCount; i++) {
      db.prepare('DELETE FROM thread WHERE id=?').run(threadIds[i].tid)
    }
    const maxSeq = db.prepare('SELECT max(seq) AS s FROM message').get().s
    db.prepare('DELETE FROM message WHERE seq=?').run(maxSeq)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

/** Test-only full equivalence snapshot covering every rowid-dependent workbench table. */
function captureEquivalentState(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    installHistoryViews(db)
    const tableNames = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name!='sqlite_sequence' ORDER BY name").all().map(r => r.name)
    const tables = {}
    for (const name of tableNames) {
      const q = `"${name.replaceAll('"', '""')}"`
      const stmt = db.prepare(`SELECT * FROM ${q} ORDER BY rowid ASC`)
      stmt.setReadBigInts(true)
      stmt.setReturnArrays(true)
      tables[name] = stmt.all()
    }
    const hasAction = tableNames.includes('projectAction')
    const seqStmt = db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name ASC')
    seqStmt.setReadBigInts(true)
    return {
      orderings: {
        projects: db.prepare('SELECT id FROM project ORDER BY rowid ASC').all().map(r => r.id),
        threads: db.prepare('SELECT id FROM thread ORDER BY updatedAt DESC, rowid DESC').all().map(r => r.id),
        turns: db.prepare('SELECT id FROM turn ORDER BY rowid ASC').all().map(r => r.id),
        visibleTurns: db.prepare('SELECT viewId, id FROM visibleTurn ORDER BY viewId ASC, ordinal ASC').all().map(r => `${r.viewId}:${r.id}`),
        pending: db.prepare('SELECT id FROM pending ORDER BY rowid ASC').all().map(r => r.id),
        issueThread: db.prepare('SELECT threadId, issueId FROM issueThread ORDER BY rowid ASC').all().map(r => `${r.threadId}:${r.issueId}`),
        workProvider: db.prepare('SELECT id FROM workProvider ORDER BY rowid ASC').all().map(r => r.id),
        agentThread: db.prepare('SELECT messageId FROM agentThread ORDER BY rowid ASC').all().map(r => r.messageId),
        projectAction: hasAction ? db.prepare('SELECT id FROM projectAction ORDER BY lastUsed DESC, rowid ASC').all().map(r => r.id) : [],
      },
      sqliteSequence: seqStmt.all().map(r => ({ name: r.name, seq: r.seq })),
      tables,
    }
  } finally {
    db.close()
  }
}

if (isMainThread) test('algorithm: evaluateCompactionPlan boundaries, overflow, and generative monotonicity', () => {
  assert.throws(() => evaluateCompactionPlan({ fileBytes: 0, pageSize: 4096, pageCount: 0, freelistCount: 0, freeDiskBytes: 0, policy: null }), TypeError)
  assert.throws(() => evaluateCompactionPlan({ fileBytes: 0, pageSize: 0, pageCount: 0, freelistCount: 0, freeDiskBytes: 0, policy: POLICY }), RangeError)
  assert.throws(() => evaluateCompactionPlan({ fileBytes: 0, pageSize: 4096, pageCount: 1, freelistCount: 2, freeDiskBytes: 0, policy: POLICY }), RangeError)
  assert.throws(() => evaluateCompactionPlan({ fileBytes: 0, pageSize: 4096, pageCount: 0, freelistCount: 0, freeDiskBytes: -1, policy: POLICY }), RangeError)
  assert.equal(evaluateCompactionPlan({ fileBytes: 0, pageSize: 4096, pageCount: 0, freelistCount: 0, freeDiskBytes: 0, policy: POLICY }).reason, 'no_free_pages')

  const tiny = { minFreelistBytes: 4096, minFreelistRatio: 0.2, diskHeadroomMultiplier: 2, diskReserveBytes: 1024, busyTimeoutMs: 0 }
  assert.equal(evaluateCompactionPlan({ fileBytes: 40960, pageSize: 4096, pageCount: 10, freelistCount: 1, freeDiskBytes: 1e6, policy: { ...tiny, minFreelistBytes: 4097 } }).reason, 'below_min_freelist_bytes')
  assert.equal(evaluateCompactionPlan({ fileBytes: 40960, pageSize: 4096, pageCount: 10, freelistCount: 1, freeDiskBytes: 1e6, policy: tiny }).reason, 'below_min_freelist_ratio')
  const required = 40960 * 2 + 1024
  assert.equal(evaluateCompactionPlan({ fileBytes: 40960, pageSize: 4096, pageCount: 10, freelistCount: 2, freeDiskBytes: required - 1, policy: tiny }).reason, 'insufficient_disk_space')
  assert.equal(evaluateCompactionPlan({ fileBytes: 40960, pageSize: 4096, pageCount: 10, freelistCount: 2, freeDiskBytes: null, policy: tiny }).reason, 'insufficient_disk_space')
  assert.equal(evaluateCompactionPlan({ fileBytes: 40960, pageSize: 4096, pageCount: 10, freelistCount: 2, freeDiskBytes: required, policy: tiny }).shouldCompact, true)
  const overflow = evaluateCompactionPlan({ fileBytes: Number.MAX_SAFE_INTEGER, pageSize: 4096, pageCount: 10, freelistCount: 2, freeDiskBytes: Number.MAX_SAFE_INTEGER, policy: tiny })
  assert.equal(overflow.reason, 'insufficient_disk_space')
  assert.equal(overflow.requiredDiskBytes, null)

  const rng = makeRng(SEED)
  for (let i = 0; i < 500; i++) {
    const pageSize = [512, 1024, 4096, 8192][Math.floor(rng() * 4)]
    const pageCount = Math.floor(rng() * 5000)
    const freelistCount = Math.floor(rng() * (pageCount + 1))
    const fileBytes = pageCount * pageSize
    const policy = {
      minFreelistBytes: Math.floor(rng() * 2 * 1024 * 1024),
      minFreelistRatio: rng(),
      diskHeadroomMultiplier: 1 + rng() * 3,
      diskReserveBytes: Math.floor(rng() * 1024 * 1024),
      busyTimeoutMs: 0,
    }
    const freeDiskBytes = rng() < 0.05 ? null : Math.floor(rng() * Math.max(1, fileBytes * 5 + policy.diskReserveBytes))
    const plan = evaluateCompactionPlan({ fileBytes, pageSize, pageCount, freelistCount, freeDiskBytes, policy })
    assert.equal(plan.freelistBytes + plan.usedBytes, fileBytes)
    const expected = pageCount > 0 && freelistCount > 0 &&
      freelistCount * pageSize >= policy.minFreelistBytes &&
      freelistCount / pageCount >= policy.minFreelistRatio &&
      freeDiskBytes !== null &&
      freeDiskBytes >= Math.ceil(fileBytes * policy.diskHeadroomMultiplier + policy.diskReserveBytes)
    assert.equal(plan.shouldCompact, expected)
    if (!plan.shouldCompact && freeDiskBytes > 0) {
      assert.equal(evaluateCompactionPlan({ fileBytes, pageSize, pageCount, freelistCount, freeDiskBytes: freeDiskBytes - 1, policy }).shouldCompact, false)
    }
  }
})

if (isMainThread) test('in-place VACUUM preserves inode, all rowid-dependent tables, data, sequence, and handles threshold/repeat/empty', async t => {
  // Empty initialized DB
  const empty = createFixture(t)
  const emptyHash = sha256File(empty.dbPath)
  assert.equal(maintainWorkStorage({ homeRoot: empty.homeRoot, env: empty.isolatedEnv() }).reason, 'no_free_pages')
  assert.equal(maintainWorkStorage({ homeRoot: empty.homeRoot, apply: true, env: empty.isolatedEnv() }).reason, 'no_free_pages')
  assert.equal(sha256File(empty.dbPath), emptyHash)

  // Below minFreelistBytes (< 1 MiB free)
  const small = createFixture(t)
  seedWorkbench(small.dbPath, { projects: 2, threadsPerProject: 2, turnsPerThread: 2, payloadBytes: 2048, deleteRatio: 0.5 })
  assert.equal(maintainWorkStorage({ homeRoot: small.homeRoot, apply: true, env: small.isolatedEnv() }).reason, 'below_min_freelist_bytes')

  // Below minFreelistRatio (>= 1 MiB free, < 20% ratio)
  const lowRatio = createFixture(t)
  seedWorkbench(lowRatio.dbPath, { projects: 5, threadsPerProject: 5, turnsPerThread: 10, payloadBytes: 28000, deleteRatio: 0.12 })
  const lowCheck = maintainWorkStorage({ homeRoot: lowRatio.homeRoot, env: lowRatio.isolatedEnv() })
  assert.ok(lowCheck.plan.freelistBytes >= POLICY.minFreelistBytes, `expected >= 1 MiB free, got ${lowCheck.plan.freelistBytes}`)
  assert.equal(lowCheck.reason, 'below_min_freelist_ratio')
  assert.equal(maintainWorkStorage({ homeRoot: lowRatio.homeRoot, apply: true, env: lowRatio.isolatedEnv() }).reason, 'below_min_freelist_ratio')

  // Eligible DB: check (no lock creation), disk boundary, apply (same inode!), repeat, reopen
  const f = createFixture(t)
  seedWorkbench(f.dbPath)
  const beforeSize = statSync(f.dbPath).size
  const beforeIno = lstatSync(f.dbPath).ino
  const beforeHash = sha256File(f.dbPath)
  const beforeState = captureEquivalentState(f.dbPath)
  const beforeEntries = readdirSync(f.workDir).sort()

  rmSync(f.workLockPath)
  const check = maintainWorkStorage({ homeRoot: f.homeRoot, env: f.isolatedEnv() })
  assert.equal(check.mode, 'check')
  assert.equal(check.action, 'eligible')
  assert.equal(check.schemaVersion, DESKTOP.work.schema)
  assert.equal(existsSync(f.workLockPath), false, 'check must not create lock file')
  assert.equal(sha256File(f.dbPath), beforeHash)

  const required = check.plan.requiredDiskBytes
  assert.equal(maintainWorkStorage({ homeRoot: f.homeRoot, env: f.isolatedEnv(), diskFreeBytesProvider: () => required - 1 }).reason, 'insufficient_disk_space')
  assert.throws(() => maintainWorkStorage({ homeRoot: f.homeRoot, apply: true, env: f.isolatedEnv(), diskFreeBytesProvider: () => required - 1 }), { code: 'INSUFFICIENT_DISK_SPACE' })
  assert.equal(sha256File(f.dbPath), beforeHash)
  assert.equal(existsSync(f.workLockPath), true)
  assert.equal(existsSync(f.desktopLockPath), false)

  const applied = maintainWorkStorage({ homeRoot: f.homeRoot, apply: true, env: f.isolatedEnv(), diskFreeBytesProvider: () => required })
  assert.equal(applied.mode, 'apply')
  assert.equal(applied.action, 'compacted')
  assert.equal(applied.beforeBytes, beforeSize)
  assert.ok(applied.afterBytes < beforeSize)
  assert.equal(applied.freelistCountAfter, 0)
  assert.equal(lstatSync(f.dbPath).ino, beforeIno, 'in-place VACUUM must keep the same inode')
  assert.equal(lstatSync(f.dbPath).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(f.workDir).sort(), beforeEntries)
  assert.deepEqual(captureEquivalentState(f.dbPath), beforeState)

  // Repeat is an idempotent no-op
  const afterHash = sha256File(f.dbPath)
  const repeatCheck = maintainWorkStorage({ homeRoot: f.homeRoot, env: f.isolatedEnv() })
  assert.equal(repeatCheck.reason, 'no_free_pages')
  const repeatApply = maintainWorkStorage({ homeRoot: f.homeRoot, apply: true, env: f.isolatedEnv() })
  assert.equal(repeatApply.reason, 'no_free_pages')
  assert.equal(sha256File(f.dbPath), afterHash)
  assert.equal(lstatSync(f.dbPath).ino, beforeIno)

  const reopened = openDatabase(f.desktopDir)
  try {
    assert.equal(reopened.db.prepare('SELECT noticeLevel FROM settings').get().noticeLevel, 'on')
  } finally {
    reopened.close()
  }

  t.diagnostic(`in-place sample: ${beforeSize} B -> ${applied.afterBytes} B (-${((applied.savedBytes / beforeSize) * 100).toFixed(1)}%), check=${check.elapsedMs} ms, apply=${applied.elapsedMs} ms, repeatCheck=${repeatCheck.elapsedMs} ms, repeatApply=${repeatApply.elapsedMs} ms`)
})

if (isMainThread) test('configurationOnly contention refuses busy in both directions without losing writes', async t => {
  const f = createFixture(t)
  seedWorkbench(f.dbPath)
  const beforeHash = sha256File(f.dbPath)

  // Direction 1: configurationOnly holds a write transaction -> maintenance fails fast and leaves DB intact.
  await withWorkerLock({ mode: 'configWriterHold', desktopDir: f.desktopDir }, async () => {
    const start = performance.now()
    assert.throws(() => maintainWorkStorage({ homeRoot: f.homeRoot, apply: true, env: f.isolatedEnv() }), { code: 'LOCK_BUSY' })
    assert.ok(performance.now() - start < 500)
  })
  assert.equal(sha256File(f.dbPath), beforeHash)

  // Direction 2: maintenance exclusive lock state blocks configurationOnly writer (no silent lost write).
  const db = new DatabaseSync(f.dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;')
    const attempt = await runWorkerOnce({ mode: 'configWriterTry', desktopDir: f.desktopDir })
    assert.equal(attempt.ok, false)
    assert.equal(attempt.errcode, 5)
    db.exec('VACUUM')
  } finally {
    db.close()
  }
  const afterBlocked = openDatabase(f.desktopDir, { configurationOnly: true })
  try {
    assert.equal(afterBlocked.db.prepare('SELECT noticeLevel FROM settings').get().noticeLevel, 'on')
    afterBlocked.transaction(() => afterBlocked.db.exec("UPDATE settings SET noticeLevel='off'"))
  } finally {
    afterBlocked.close()
  }
  const verify = new DatabaseSync(f.dbPath, { readOnly: true })
  try {
    assert.equal(verify.prepare('SELECT noticeLevel FROM settings').get().noticeLevel, 'off')
  } finally {
    verify.close()
  }
})

if (isMainThread) test('generative property test: random mutations, forks, deletes, and in-place VACUUM preserve state and rowid order', async t => {
  const f = createFixture(t)
  seedWorkbench(f.dbPath, { projects: 6, threadsPerProject: 4, turnsPerThread: 5, payloadBytes: 8192, deleteRatio: 0.4 })
  const rng = makeRng(SEED)
  let seqId = 0
  let compactions = 0

  for (let round = 0; round < 12; round++) {
    const db = new DatabaseSync(f.dbPath)
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; BEGIN IMMEDIATE;')
      const action = rng()
      if (round === 2 || round === 8) {
        const threads = db.prepare('SELECT id FROM thread ORDER BY rowid').all().map(r => r.id)
        for (const victim of threads.slice(0, Math.floor(threads.length * 0.7))) {
          db.exec(`
            DROP TRIGGER IF EXISTS temp.retain_fork_history;
            CREATE TEMP TRIGGER retain_fork_history BEFORE DELETE ON thread
            WHEN EXISTS(SELECT 1 FROM turn t JOIN forkHistory h ON h.turnId=t.id WHERE t.threadId=OLD.id)
            BEGIN
              UPDATE turn SET threadId=(SELECT threadId FROM forkHistory WHERE turnId=turn.id LIMIT 1)
                WHERE threadId=OLD.id AND EXISTS(SELECT 1 FROM forkHistory WHERE turnId=turn.id);
              UPDATE message SET threadId=(SELECT threadId FROM turn WHERE id=message.turnId)
                WHERE threadId=OLD.id AND EXISTS(SELECT 1 FROM forkHistory WHERE turnId=message.turnId);
              DELETE FROM forkHistory WHERE (threadId,turnId) IN (SELECT threadId,id FROM turn);
            END;
          `)
          db.prepare('DELETE FROM thread WHERE id=?').run(victim)
        }
      } else if (action < 0.75 || (round >= 3 && round <= 7)) {
        const pid = `gp-${++seqId}`
        db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(pid, pid, `/gp/${pid}`, 'd', pid)
        for (let tIdx = 0; tIdx < 4; tIdx++) {
          const tid = `gt-${++seqId}`
          db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt,title) VALUES(?,?,?,?,?,?)').run(tid, pid, 'codex', '', '2026-12-30T00:00:00Z', tid)
          for (let k = 0; k < 5; k++) {
            const turnId = `gu-${++seqId}`
            db.prepare('INSERT INTO turn(id,threadId,inputId,status,updatedAt,provider) VALUES(?,?,?,?,?,?)').run(turnId, tid, `in-${turnId}`, 'completed', '2026-12-30T00:00:00Z', 'codex')
            db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)').run(`gm-${++seqId}`, tid, turnId, 'assistant', '', 'z'.repeat(16000), 'completed')
            db.prepare('UPDATE thread SET turnId=? WHERE id=?').run(turnId, tid)
          }
        }
      } else {
        const src = db.prepare('SELECT id,projectId,turnId FROM thread WHERE turnId IS NOT NULL ORDER BY rowid DESC LIMIT 1').get()
        if (src) {
          const fid = `gf-${++seqId}`
          db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt,title,turnId) VALUES(?,?,?,?,?,?,?)').run(fid, src.projectId, 'codex', '', '2026-12-30T00:00:00Z', fid, src.turnId)
          db.prepare('INSERT INTO threadFork(threadId,sourceThreadId,rootThreadId,turnId) VALUES(?,?,?,?)').run(fid, src.id, src.id, src.turnId)
          db.prepare('INSERT INTO forkHistory(threadId,turnId) VALUES(?,?)').run(fid, src.turnId)
          db.prepare('INSERT INTO pending(id,turnId,body) VALUES(?,?,?)').run(`gpnd-${++seqId}`, src.turnId, '{}')
        }
      }
      db.exec('COMMIT')
    } finally {
      db.close()
    }

    const beforeIno = lstatSync(f.dbPath).ino
    const beforeState = captureEquivalentState(f.dbPath)
    const res = maintainWorkStorage({ homeRoot: f.homeRoot, apply: true, env: f.isolatedEnv() })
    assert.equal(res.ok, true)
    if (res.action === 'compacted') compactions++
    assert.equal(lstatSync(f.dbPath).ino, beforeIno)
    assert.deepEqual(captureEquivalentState(f.dbPath), beforeState)
  }
  assert.ok(compactions >= 2, `expected >= 2 compactions under production policy, got ${compactions}`)
  t.diagnostic(`property test completed 12 rounds with ${compactions} in-place compactions`)
})

if (isMainThread) test('safety refusals: root, locks, busy, abnormal files, symlinks, sidecars, versions, unknown DB, corruption, FK, write failure', async t => {
  assert.throws(() => maintainWorkStorage({ homeRoot: undefined }), { code: 'INVALID_ROOT' })
  assert.throws(() => maintainWorkStorage({ homeRoot: 'relative/path' }), { code: 'INVALID_ROOT' })
  assert.throws(() => maintainWorkStorage({ homeRoot: '/' }), { code: 'INVALID_ROOT' })
  const dshFixture = createFixture(t, { init: false })
  const dshHome = join(dshFixture.sandbox, 'dsh')
  assert.throws(() => maintainWorkStorage({ homeRoot: dshHome, env: { DSH_HOME: dshHome } }), { code: 'PROTECTED_ROOT' })
  assert.throws(() => maintainWorkStorage({ homeRoot: join(dshHome, 'child'), env: { DSH_HOME: dshHome } }), { code: 'PROTECTED_ROOT' })

  const missing = createFixture(t, { init: false })
  assert.throws(() => maintainWorkStorage({ homeRoot: missing.homeRoot, env: missing.isolatedEnv() }), { code: 'MISSING_DATABASE' })
  assert.throws(() => maintainWorkStorage({ homeRoot: missing.homeRoot, apply: true, env: missing.isolatedEnv() }), { code: 'MISSING_DATABASE' })
  assert.equal(existsSync(missing.workDir), false)

  const locked = createFixture(t, { withDesktopLock: true })
  await withWorkerLock({ mode: 'hostLock', path: locked.desktopDir }, async () => {
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, env: locked.isolatedEnv() }), { code: 'HOST_RUNNING' })
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, apply: true, env: locked.isolatedEnv() }), { code: 'HOST_RUNNING' })
  })
  await withWorkerLock({ mode: 'hostLock', path: locked.workDir }, async () => {
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, env: locked.isolatedEnv() }), { code: 'HOST_RUNNING' })
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, apply: true, env: locked.isolatedEnv() }), { code: 'HOST_RUNNING' })
  })
  await withWorkerLock({ mode: 'dbWriterExclusive', path: locked.dbPath }, async () => {
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, env: locked.isolatedEnv() }), { code: 'LOCK_BUSY' })
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, apply: true, env: locked.isolatedEnv() }), { code: 'LOCK_BUSY' })
  })
  await withWorkerLock({ mode: 'dbWriter', path: locked.dbPath }, async () => {
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, apply: true, env: locked.isolatedEnv() }), { code: 'LOCK_BUSY' })
  })
  await withWorkerLock({ mode: 'dbReader', path: locked.dbPath }, async () => {
    assert.throws(() => maintainWorkStorage({ homeRoot: locked.homeRoot, apply: true, env: locked.isolatedEnv() }), { code: 'LOCK_BUSY' })
  })

  const zero = createFixture(t)
  writeFileSync(zero.dbPath, '')
  assert.throws(() => maintainWorkStorage({ homeRoot: zero.homeRoot, env: zero.isolatedEnv() }), { code: 'CORRUPT_DATABASE' })
  writeFileSync(zero.dbPath, 'not sqlite ' + 'x'.repeat(200))
  assert.throws(() => maintainWorkStorage({ homeRoot: zero.homeRoot, env: zero.isolatedEnv() }), { code: 'CORRUPT_DATABASE' })

  const hardlink = createFixture(t)
  linkSync(hardlink.dbPath, join(hardlink.sandbox, 'extra-link'))
  assert.throws(() => maintainWorkStorage({ homeRoot: hardlink.homeRoot, env: hardlink.isolatedEnv() }), { code: 'UNSAFE_FILE' })

  const looseMode = createFixture(t)
  chmodSync(looseMode.dbPath, 0o644)
  assert.throws(() => maintainWorkStorage({ homeRoot: looseMode.homeRoot, env: looseMode.isolatedEnv() }), { code: 'UNSAFE_FILE' })
  chmodSync(looseMode.dbPath, 0o600)
  chmodSync(looseMode.workDir, 0o755)
  looseMode.trackMode(looseMode.workDir, 0o700)
  assert.throws(() => maintainWorkStorage({ homeRoot: looseMode.homeRoot, env: looseMode.isolatedEnv() }), { code: 'UNSAFE_FILE' })

  const symBase = createFixture(t)
  const symHome = join(symBase.sandbox, 'sym-home')
  symlinkSync(symBase.homeRoot, symHome)
  assert.throws(() => maintainWorkStorage({ homeRoot: symHome, env: symBase.isolatedEnv() }), { code: 'UNSAFE_FILE' })

  const symDb = createFixture(t)
  const movedDb = join(symDb.sandbox, 'real.sqlite')
  writeFileSync(movedDb, readFileSync(symDb.dbPath), { mode: 0o600 })
  rmSync(symDb.dbPath)
  symlinkSync(movedDb, symDb.dbPath)
  assert.throws(() => maintainWorkStorage({ homeRoot: symDb.homeRoot, env: symDb.isolatedEnv() }), { code: 'UNSAFE_FILE' })

  const symLockJournal = createFixture(t)
  symlinkSync(join(symLockJournal.sandbox, 'target'), symLockJournal.workLockPath + '-journal')
  assert.throws(() => maintainWorkStorage({ homeRoot: symLockJournal.homeRoot, env: symLockJournal.isolatedEnv() }), { code: 'UNSAFE_FILE' })

  for (const suffix of ['-journal', '-wal', '-shm']) {
    const dirty = createFixture(t)
    const before = sha256File(dirty.dbPath)
    writeFileSync(dirty.dbPath + suffix, Buffer.from('dirty'), { mode: 0o600 })
    assert.throws(() => maintainWorkStorage({ homeRoot: dirty.homeRoot, env: dirty.isolatedEnv() }), { code: 'DIRTY_SIDECAR' })
    assert.throws(() => maintainWorkStorage({ homeRoot: dirty.homeRoot, apply: true, env: dirty.isolatedEnv() }), { code: 'DIRTY_SIDECAR' })
    assert.equal(sha256File(dirty.dbPath), before)
  }

  const wal = createFixture(t)
  const wdb = new DatabaseSync(wal.dbPath)
  wdb.exec('PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);')
  wdb.close()
  for (const s of ['-wal', '-shm']) rmSync(wal.dbPath + s, { force: true })
  assert.throws(() => maintainWorkStorage({ homeRoot: wal.homeRoot, env: wal.isolatedEnv() }), { code: 'UNSUPPORTED_JOURNAL_MODE' })

  for (const ver of [0, DESKTOP.work.schema - 1, DESKTOP.work.schema + 1]) {
    const mismatch = createFixture(t)
    const mdb = new DatabaseSync(mismatch.dbPath)
    mdb.exec(`PRAGMA user_version = ${ver}`)
    mdb.close()
    const before = sha256File(mismatch.dbPath)
    assert.throws(() => maintainWorkStorage({ homeRoot: mismatch.homeRoot, apply: true, env: mismatch.isolatedEnv() }), { code: 'SCHEMA_VERSION_MISMATCH' })
    assert.equal(sha256File(mismatch.dbPath), before)
  }

  // Unknown DB matching DESKTOP.work.schema must be refused.
  const bareUnknown = createFixture(t, { init: false })
  mkdirSync(bareUnknown.workDir, { recursive: true, mode: 0o700 })
  const udb = new DatabaseSync(bareUnknown.dbPath)
  udb.exec(`PRAGMA user_version = ${DESKTOP.work.schema}; CREATE TABLE foo(x TEXT);`)
  udb.close()
  chmodSync(bareUnknown.dbPath, 0o600)
  assert.throws(() => maintainWorkStorage({ homeRoot: bareUnknown.homeRoot, env: bareUnknown.isolatedEnv() }), { code: 'UNKNOWN_DATABASE' })
  assert.throws(() => maintainWorkStorage({ homeRoot: bareUnknown.homeRoot, apply: true, env: bareUnknown.isolatedEnv() }), { code: 'UNKNOWN_DATABASE' })

  const extraUnknown = createFixture(t)
  const edb = new DatabaseSync(extraUnknown.dbPath)
  edb.exec('CREATE TABLE rogue(x TEXT);')
  edb.close()
  assert.throws(() => maintainWorkStorage({ homeRoot: extraUnknown.homeRoot, apply: true, env: extraUnknown.isolatedEnv() }), { code: 'UNKNOWN_DATABASE' })

  const corrupt = createFixture(t)
  seedWorkbench(corrupt.dbPath, { projects: 2, threadsPerProject: 2, turnsPerThread: 2, payloadBytes: 2048, deleteRatio: 0 })
  const raw = readFileSync(corrupt.dbPath)
  raw.fill(0xff, 4096, 4096 + 64)
  writeFileSync(corrupt.dbPath, raw, { mode: 0o600 })
  assert.throws(() => maintainWorkStorage({ homeRoot: corrupt.homeRoot, apply: true, env: corrupt.isolatedEnv() }), { code: 'CORRUPT_DATABASE' })

  const fkBad = createFixture(t)
  const fdb = new DatabaseSync(fkBad.dbPath)
  fdb.exec("PRAGMA foreign_keys = OFF; INSERT INTO thread(id,projectId,provider,updatedAt) VALUES('orphan','missing','codex','2026-12-30T00:00:00Z');")
  fdb.close()
  assert.throws(() => maintainWorkStorage({ homeRoot: fkBad.homeRoot, apply: true, env: fkBad.isolatedEnv() }), { code: 'FOREIGN_KEY_VIOLATION' })

  const ro = createFixture(t)
  seedWorkbench(ro.dbPath)
  const beforeRo = sha256File(ro.dbPath)
  chmodSync(ro.workDir, 0o500)
  ro.trackMode(ro.workDir, 0o700)
  assert.throws(() => maintainWorkStorage({ homeRoot: ro.homeRoot, apply: true, env: ro.isolatedEnv() }))
  chmodSync(ro.workDir, 0o700)
  assert.equal(sha256File(ro.dbPath), beforeRo)
  assert.deepEqual(readdirSync(ro.workDir).sort(), [DESKTOP.files.pluginLock, DESKTOP.files.workStore].sort())
})

if (isMainThread) test('CLI accepts only --home-root --apply --json --help and refuses default home', t => {
  const f = createFixture(t)
  seedWorkbench(f.dbPath)
  const beforeSize = statSync(f.dbPath).size
  const beforeHash = sha256File(f.dbPath)
  const env = f.isolatedEnv()

  assert.equal(spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8', env }).status, 0)
  const noRoot = spawnSync(process.execPath, [CLI_PATH], { encoding: 'utf8', env })
  assert.equal(noRoot.status, 1)
  assert.equal(JSON.parse(noRoot.stderr).code, 'INVALID_ROOT')

  for (const removedFlag of ['--min-free-bytes', '--min-free-ratio', '--disk-multiplier', '--disk-reserve-bytes', '--busy-timeout-ms', '--bogus']) {
    const res = spawnSync(process.execPath, [CLI_PATH, '--home-root', f.homeRoot, removedFlag, '0'], { encoding: 'utf8', env })
    assert.equal(res.status, 1, `expected ${removedFlag} to be rejected`)
  }

  const check = spawnSync(process.execPath, [CLI_PATH, '--home-root', f.homeRoot, '--json'], { encoding: 'utf8', env })
  assert.equal(check.status, 0, check.stderr)
  assert.equal(JSON.parse(check.stdout).action, 'eligible')
  assert.equal(sha256File(f.dbPath), beforeHash)

  const apply = spawnSync(process.execPath, [CLI_PATH, '--home-root', f.homeRoot, '--apply', '--json'], { encoding: 'utf8', env })
  assert.equal(apply.status, 0, apply.stderr)
  const applyJson = JSON.parse(apply.stdout)
  assert.equal(applyJson.action, 'compacted')
  assert.ok(applyJson.afterBytes < beforeSize)

  const repeat = spawnSync(process.execPath, [CLI_PATH, '--home-root', f.homeRoot, '--apply', '--json'], { encoding: 'utf8', env })
  assert.equal(repeat.status, 0, repeat.stderr)
  assert.equal(JSON.parse(repeat.stdout).reason, 'no_free_pages')
})
