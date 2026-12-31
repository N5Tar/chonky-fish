import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { aggregateMonitorRequests, createMonitorUsageReader, readMonitorUsage } from '../usage/monitor.ts'
import { monitorEvidenceDigest } from '../usage/algorithms/monitor-evidence.ts'
import { usageService } from '../usage/service.ts'
import { deepseekRecord, usageStart } from '../usage/algorithms/history.ts'
import { usageCache } from '../usage/cache.ts'
import { scanManifest } from '../usage/reader.ts'

const fixture = (overrides = {}) => ({ id: 'r1', provider: 'codex-main', fullInput: 900,
  read: 810, write: 0, output: 100, nativeTurnId: 'codex-main-ref', timestampMs: Date.now(), ...overrides })

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for monitor usage state')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function protoVarint(value) {
  let number = BigInt(value)
  const bytes = []
  while (number >= 0x80n) { bytes.push(Number((number & 0x7fn) | 0x80n)); number >>= 7n }
  bytes.push(Number(number))
  return bytes
}
const protoField = (field, value) => [...protoVarint(field << 3), ...protoVarint(value)]
const protoBytes = (field, value) => [...protoVarint((field << 3) | 2), ...protoVarint(value.length), ...value]
const protoText = (field, value) => protoBytes(field, Buffer.from(value, 'utf8'))
const protoTimestamp = value => Buffer.from([
  ...protoField(1, Math.floor(value / 1000)), ...protoField(2, (value % 1000) * 1_000_000),
])

function agyUsage({ input, output, write, read, reasoning, extraOutput, request, alternate }) {
  const bytes = [...protoField(1, 1018)]
  for (const [field, value] of [[2, input], [3, output], [4, write], [5, read], [9, reasoning], [10, extraOutput]]) {
    if (value !== undefined) bytes.push(...protoField(field, value))
  }
  if (request) bytes.push(...protoText(11, request))
  if (alternate) bytes.push(...protoText(12, alternate))
  return Buffer.from(bytes)
}

function agyGeneration(index, usage, timestampMs) {
  const data = [...protoField(3, 1018), ...protoText(19, 'Gemini 3 Flash Preview'), ...protoBytes(4, usage)]
  if (timestampMs !== undefined) data.push(...protoBytes(9, Buffer.from(protoBytes(4, protoTimestamp(timestampMs)))))
  return [index, Buffer.from(protoBytes(1, Buffer.from(data)))]
}

function agyStep(index, usage) {
  return [index, Buffer.from([
    ...protoBytes(9, usage),
    ...protoBytes(24, Buffer.from([...protoField(1, 1018), ...protoText(12, 'Gemini 3 Flash Preview')])),
  ])]
}

test('AGY protobuf history bypasses the old unknown summary, aggregates evidence, and reopens the new summary', async t => {
  const root = mkdtempSync(join(tmpdir(), 'fish-monitor-agy-cache-'))
  const agyDir = join(root, 'agy'), workRoot = join(root, 'work-data')
  mkdirSync(agyDir, { recursive: true })
  mkdirSync(join(workRoot, DESKTOP.files.workDirectory), { recursive: true })
  const agyPath = join(agyDir, 'session-agy.db')
  // Keep both samples in one local day even when the suite runs at midnight.
  const now = new Date(2026, 5, 15, 12).getTime(), explicitTime = now - 3000, fallbackTime = now - 2000 + 0.625
  const agyDb = new DatabaseSync(agyPath)
  agyDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE trajectory_metadata_blob(data BLOB)')
  const first = agyUsage({ input: 190, output: 20, write: 0, read: 810, request: 'request-a', alternate: 'alternate-a' })
  const second = agyUsage({ input: 100, output: 30, write: 0, read: 0, request: 'request-b', alternate: 'alternate-b' })
  const third = agyUsage({ input: 50, write: 0, reasoning: 3, extraOutput: 4, request: 'request-c', alternate: 'alternate-c' })
  const insertGeneration = agyDb.prepare('INSERT INTO gen_metadata VALUES(?, ?)')
  insertGeneration.run(...agyGeneration(0, first))
  insertGeneration.run(...agyGeneration(1, second, explicitTime))
  insertGeneration.run(...agyGeneration(2, third))
  // The same request is present in both native tables and must count once.
  agyDb.prepare('INSERT INTO steps VALUES(?, ?)').run(...agyStep(0, first))
  agyDb.close()
  utimesSync(agyPath, fallbackTime / 1000, fallbackTime / 1000)
  const actualFallbackTime = statSync(agyPath).mtimeMs
  assert.notEqual(actualFallbackTime, Math.trunc(actualFallbackTime), 'fixture mtime keeps fractional milliseconds')

  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE thread(id TEXT PRIMARY KEY, projectId TEXT NOT NULL, provider TEXT NOT NULL);
    CREATE TABLE turn(id TEXT PRIMARY KEY, threadId TEXT NOT NULL, provider TEXT NOT NULL, instanceId TEXT);
    CREATE TABLE nativeTurn(turnId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, nativeId TEXT NOT NULL);
    INSERT INTO thread VALUES('work-thread','project-agy','agy');
    INSERT INTO turn VALUES('work-turn','work-thread','agy','agy-main');
    INSERT INTO nativeTurn VALUES('work-turn','session-agy','request-a');`)
  const config = { id: 'agy-main', driver: 'agy', name: 'Antigravity', plugin: true, usageAccess: true, generation: 1 }
  const grants = JSON.stringify([[config.id, config.driver, config.generation]])
  const nativeHash = createHash('sha256')
  for (const value of ['work-turn', 'project-agy', 'agy-main', 'session-agy', 'request-a']) {
    nativeHash.update(String(value.length)).update(':').update(value).update(';')
  }
  const monitorScope = monitorEvidenceDigest('monitor-summary-scope', grants,
    String(usageStart(now, DESKTOP.work.usage.monitorBucketWindowDays)), '', nativeHash.digest('hex'),
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'local')
  const entries = [{ id: config.id, driver: config.driver, generation: config.generation, dirs: [agyDir] }]
  const sourceFingerprint = scanManifest(entries, usageStart(now, DESKTOP.work.usage.monitorBucketWindowDays)).fingerprint
  const workerScope = JSON.stringify([entries, usageStart(now, DESKTOP.work.usage.monitorBucketWindowDays), 'monitor', monitorScope])
  const cachePath = join(workRoot, DESKTOP.files.workDirectory, DESKTOP.files.workUsageCache)
  const cache = usageCache(cachePath)
  assert.ok(cache)
  const legacyKey = JSON.stringify([workerScope, sourceFingerprint])
  const legacySummary = {
    version: 1, snapshot: { usage: null, byTurn: [], hitByDate: [], eventsByTurn: [] },
    maxIncludedTimestamp: null, nextTimestamp: null,
  }
  cache.rememberMonitorSummary(legacyKey, legacySummary)
  assert.deepEqual(cache.monitorSummary(legacyKey), legacySummary, 'the prior AGY summary is seeded at the exact legacy key')
  cache.close()

  let cachedResponses = 0, observedScope, observedFingerprint, freshRecords = []
  let service = usageService(workRoot), reader
  const trackedUsage = async (input, configs) => {
    const result = await service.query(input, configs, () => ({ env: { ANTIGRAVITY_DATA_DIR: agyDir } }))
    if (input.monitor?.cache?.action === 'read') {
      observedScope = input.monitor.cache.scope
      observedFingerprint = result.sourceFingerprint
      if (result.cachedSnapshot !== undefined) cachedResponses++
      else if (result.monitorRecords.length) freshRecords.push(result)
    }
    return result
  }
  const openReader = () => createMonitorUsageReader(db, trackedUsage, () => [config])
  reader = openReader()
  t.after(async () => { reader?.close(); await service.close(); db.close(); rmSync(root, { recursive: true, force: true }) })

  const result = await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(observedScope, monitorScope, 'the reader queried the exact scope used to seed the old worker key')
  assert.equal(observedFingerprint, sourceFingerprint, 'the worker manifest matched the seeded source set and version')
  assert.equal(cachedResponses, 0, 'AGY reads ignore the seeded legacy unknown summary')
  assert.equal(freshRecords.length, 1)
  const records = freshRecords[0].monitorRecords
  assert.equal(records.length, 3, 'the matching step and generation rows dedupe to one request')
  assert.equal(new Set(records.map(row => row.requestDigest)).size, 3)
  assert.equal(records.every(row => Number.isSafeInteger(row.timestampMs)), true, 'monitor timestamps are integer milliseconds')
  const fallbackRecords = records.filter(row => row.timestampMs === Math.trunc(actualFallbackTime))
  assert.equal(fallbackRecords.length, 2, 'missing protobuf times use normalized fractional mtime')
  assert.equal(records.some(row => row.timestampMs === explicitTime), true, 'protobuf timestamp remains unchanged')
  const reportedRead = records.find(row => row.input === 100 && row.read === 0)
  assert.deepEqual([reportedRead?.inputReported, reportedRead?.readReported, reportedRead?.writeReported,
    reportedRead?.outputReported, reportedRead?.write, reportedRead?.output], [true, true, true, true, 0, 30])
  const missingRead = records.find(row => row.output === 7)
  assert.deepEqual([missingRead?.input, missingRead?.read, missingRead?.write, missingRead?.output,
    missingRead?.inputReported, missingRead?.readReported, missingRead?.writeReported, missingRead?.outputReported],
  [null, null, 0, 7, false, false, true, true], 'missing read stays unknown while 9+10 proves output')
  assert.equal(records.every(row => row.turnDigest === undefined), true, 'AGY does not invent turn evidence')
  assert.equal(result.usage?.requests, 3)
  assert.equal(result.usage?.input, 1100)
  assert.equal(result.usage?.output, 57)
  assert.equal(result.usage?.read, 810)
  assert.equal(result.usage?.write, 0)
  assert.equal(result.usage?.validInput, 1100)
  assert.equal(result.usage?.validRead, 810)
  assert.equal(result.usage?.validRequests, 2)
  assert.equal(result.hitByDate.values().next().value, 810 / 1100, 'hit rate weights tokens across eligible requests')
  assert.equal(result.usage?.unassigned, 3, 'a matching native id alone cannot assign a turn without trusted evidence')
  assert.equal(result.byTurn.size, 0)
  assert.equal(result.usage?.partial, true)
  assert.equal(freshRecords[0].maxIncludedTimestamp, Math.max(Math.trunc(actualFallbackTime), explicitTime))
  assert.equal(freshRecords[0].nextTimestamp, null)
  assert.equal(statSync(agyPath).mtimeMs, actualFallbackTime, 'monitor timestamp normalization leaves file precision intact')

  reader.close()
  await service.close()
  service = usageService(workRoot)
  cachedResponses = 0
  freshRecords = []
  reader = openReader()
  const reopened = await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(cachedResponses, 1, 'the versioned AGY summary is restored after closing and reopening the worker')
  assert.equal(freshRecords.length, 0, 'the reopened worker does not rescan source rows on a valid summary hit')
  assert.deepEqual(reopened.usage, result.usage)
  assert.deepEqual([...reopened.hitByDate], [...result.hitByDate])
  assert.equal(reopened.byTurn.size, 0)
})

function monitorDb(path = ':memory:') {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE thread(id TEXT PRIMARY KEY, projectId TEXT NOT NULL, provider TEXT NOT NULL);
    CREATE TABLE turn(id TEXT PRIMARY KEY, threadId TEXT NOT NULL, provider TEXT NOT NULL, instanceId TEXT);
    CREATE TABLE nativeTurn(turnId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, nativeId TEXT NOT NULL);
    INSERT INTO thread VALUES('thread-a','project-a','codex');
    INSERT INTO thread VALUES('thread-b','project-b','codex');
    INSERT INTO turn VALUES('work-a','thread-a','codex','codex-main');
    INSERT INTO turn VALUES('work-b','thread-b','codex','codex-main');
    INSERT INTO nativeTurn VALUES('work-a','session-a','native-same');
    INSERT INTO nativeTurn VALUES('work-b','session-b','native-same');`)
  return db
}

test('monitor hit rate is weighted and only positive complete denominators count', () => {
  const result = aggregateMonitorRequests([
    fixture(), fixture({ id: 'r2', fullInput: 100, read: 0, output: 20 }),
    fixture({ id: 'missing', fullInput: 100, read: null, output: 9 }),
    fixture({ id: 'zero-input', fullInput: 0, read: 0, output: 1 }),
  ], new Map([['codex-main-ref', 'turn-1']]))
  assert.equal(result.hitRate, 0.81)
  assert.equal(result.usage.validInput, 1000)
  assert.equal(result.usage.validRequests, 2)
  assert.equal(result.usage.unknownInput, 100)
  assert.equal(result.usage.writeRequests, 4)
})

test('over-reported reads and reads with unknown input do not enter hit denominators', () => {
  const result = aggregateMonitorRequests([
    fixture({ id: 'too-many-reads', fullInput: 50, read: 51 }),
    fixture({ id: 'unknown-input', fullInput: null, read: 10 }),
  ], new Map())
  assert.equal(result.hitRate, null)
  assert.equal(result.usage.validInput, 0)
  assert.equal(result.usage.validRequests, 0)
  assert.equal(result.usage.partial, true)
})

test('duplicate replay is counted once and ambiguous native identities remain unassigned', () => {
  const item = fixture()
  const result = aggregateMonitorRequests([item, item], new Map([['codex-main-ref', null]]))
  assert.equal(result.usage.requests, 1)
  assert.equal(result.usage.unassigned, 1)
  assert.equal(result.byTurn.size, 0)
})

test('monitor reader start precomputes the default window and a first click joins that work', async t => {
  const db = monitorDb(), now = Date.now()
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  let calls = 0, entered
  const began = new Promise(resolve => { entered = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const reader = createMonitorUsageReader(db, async input => {
    calls++
    assert.equal(input.days, DESKTOP.work.usage.monitorBucketWindowDays, 'startup computes one bounded hourly window')
    entered()
    await gate
    return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000,
      requestDigest: 'startup-precompute', input: 20, read: 5, write: 0, output: 2,
      inputReported: true, readReported: true, writeReported: true, outputReported: true }], warnings: [] }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })

  reader.start()
  reader.start()
  await began
  const click = reader.read({ days: 7, waitForUsage: true }, now)
  release()
  const result = await click
  assert.equal(calls, 1, 'start is idempotent and the first click joins its same-window work')
  assert.equal(result.usage?.requests, 1)
  assert.equal(result.usage?.input, 20)
})

test('startup warmup, 150ms first-open timeout, and a later clock share one read and one write', async t => {
  const db = monitorDb(), now = Date.now()
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let sourceReads = 0, summaryWrites = 0, writtenFingerprint
  const records = Array.from({ length: 120_000 }, (_, index) => ({ id: config.id, driver: config.driver,
    timestampMs: now - index % (29 * 86400_000), requestDigest: `single-shared-${index}`, input: 25, read: 10,
    write: 0, output: 2, inputReported: true, readReported: true, writeReported: true, outputReported: true }))
  const reader = createMonitorUsageReader(db, async input => {
    if (input.monitor?.cache?.action === 'write') {
      summaryWrites++
      writtenFingerprint = input.monitor.cache.sourceFingerprint
      return { monitorRecords: [], warnings: [] }
    }
    sourceReads++
    entered.resolve()
    await release.promise
    return { monitorRecords: records, warnings: [],
      sourceFingerprint: 'same-persistent-source', maxIncludedTimestamp: now, nextTimestamp: null }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })

  reader.start()
  await entered.promise
  const cold = await reader.read({ days: 7 }, now)
  assert.equal(cold.usagePending, true, 'first open returns after the bounded wait')
  const completePromise = reader.read({ days: 7, waitForUsage: true }, now + 1000)
  release.resolve()
  const complete = await completePromise
  assert.equal(complete.usage?.requests, 120_000)
  assert.equal(sourceReads, 1, 'the startup and both readers share one history snapshot')
  assert.equal(summaryWrites, 1, 'the shared snapshot is persisted once')
  assert.equal(writtenFingerprint, 'same-persistent-source')
})

test('monitor reader close cancels a not-yet-started precompute timer', async t => {
  const db = monitorDb()
  let calls = 0
  const reader = createMonitorUsageReader(db, async () => { calls++; return { monitorRecords: [], warnings: [] } },
    () => [{ id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }])
  t.after(() => db.close())
  reader.start()
  reader.close()
  await new Promise(resolve => setTimeout(resolve, DESKTOP.work.usage.monitorPrecomputeDelayMs + 30))
  assert.equal(calls, 0)
})

test('monitor reader persists local-hour weighted buckets and reuses them across 30-to-7 day views', async t => {
  const previousZone = process.env.TZ
  process.env.TZ = 'Asia/Kolkata'
  const now = Date.now()
  const db = monitorDb(), sourceReads = []
  const config = [
    { id: 'provider-z', driver: 'codex', name: '同名', plugin: true, usageAccess: true, generation: 1 },
    { id: 'provider-a', driver: 'dsh', name: '同名', plugin: true, usageAccess: true, generation: 1 },
  ]
  const rows = [
    { id: 'provider-z', driver: 'codex', timestampMs: now - 60_000, requestDigest: 'z-now', input: 100, read: 50,
      write: 0, output: 10, inputReported: true, readReported: true, writeReported: true, outputReported: true },
    { id: 'provider-a', driver: 'dsh', timestampMs: now - 30 * 60_000, requestDigest: 'a-now', input: 40, read: 20,
      write: 0, output: 4, inputReported: true, readReported: true, writeReported: true, outputReported: true },
    { id: 'provider-z', driver: 'codex', timestampMs: now - 3 * 86400_000, requestDigest: 'z-three-days', input: 60, read: 30,
      write: 0, output: 6, inputReported: true, readReported: true, writeReported: true, outputReported: true },
    { id: 'provider-z', driver: 'codex', timestampMs: now - 2 * 86400_000, requestDigest: 'z-no-denominator', input: 0, read: 0,
      write: 0, output: 1, inputReported: true, readReported: true, writeReported: true, outputReported: true },
    { id: 'provider-z', driver: 'codex', timestampMs: now - 8 * 86400_000, requestDigest: 'z-eight-days', input: 80, read: 40,
      write: 0, output: 8, inputReported: true, readReported: true, writeReported: true, outputReported: true },
  ]
  let persisted, resolvePrecompute
  const precomputed = new Promise(resolve => { resolvePrecompute = resolve })
  const reader = createMonitorUsageReader(db, async input => {
    if (input.monitor?.cache?.action === 'write') {
      persisted = input.monitor.cache.data
      resolvePrecompute()
      return { monitorRecords: [], warnings: [] }
    }
    sourceReads.push(input.days)
    return { monitorRecords: rows, warnings: [], sourceFingerprint: 'local-hour-source', maxIncludedTimestamp: now - 60_000,
      nextTimestamp: null }
  }, () => config)
  t.after(() => {
    reader.close(); db.close()
    if (previousZone === undefined) delete process.env.TZ
    else process.env.TZ = previousZone
  })

  reader.start()
  await precomputed
  const month = await reader.read({ days: 30, waitForUsage: true }, now)
  const week = await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(sourceReads.length, 1, 'the narrower window is merged from the maintained hour summary')
  assert.equal(month.usage?.requests, 5)
  assert.equal(week.usage?.requests, 4)
  assert.deepEqual(week.usage?.providers.map(item => item.name), ['同名', '同名'], 'same display names remain separate provider ids in config order')
  assert.deepEqual(week.usage?.providers.map(item => item.requests), [3, 1])
  const excludedDate = new Date(now - 2 * 86400_000)
  const excludedKey = `${excludedDate.getFullYear()}-${String(excludedDate.getMonth() + 1).padStart(2, '0')}-${String(excludedDate.getDate()).padStart(2, '0')}`
  assert.equal(week.hitByDate.has(excludedKey), false, 'dates without a positive denominator are omitted')
  assert.ok(persisted && Array.isArray(persisted.hourBuckets) && persisted.hourBuckets.length >= 4,
    'the persisted summary contains actual time buckets')
  const expectedLocalHour = new Date(now - 60_000); expectedLocalHour.setMinutes(0, 0, 0)
  assert.equal(persisted.hourBuckets.some(bucket => bucket.hour === expectedLocalHour.getTime()), true,
    'the half-hour offset timezone stores its local hour boundary')

  const before = sourceReads.length
  process.env.TZ = 'UTC'
  await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(sourceReads.length, before + 1, 'changing the local timezone invalidates hour boundaries')
})

test('stale monitor buckets return immediately with pending while one background refresh runs', async t => {
  const db = monitorDb(), now = Date.now(), enteredRefresh = Promise.withResolvers(), releaseRefresh = Promise.withResolvers()
  let sourceReads = 0
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  const reader = createMonitorUsageReader(db, async input => {
    if (input.monitor?.cache?.action === 'write') return { monitorRecords: [], warnings: [] }
    sourceReads++
    if (sourceReads === 2) { enteredRefresh.resolve(); await releaseRefresh.promise }
    return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000, requestDigest: `ttl-${sourceReads}`,
      input: 30, read: 10, write: 0, output: 2, inputReported: true, readReported: true,
      writeReported: true, outputReported: true }], warnings: [] }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })
  const initial = await reader.read({ days: 7, waitForUsage: true }, now)
  const realNow = Date.now
  Date.now = () => realNow() + DESKTOP.work.usage.monitorCacheTtlMs + 1000
  const startedAt = performance.now()
  const stalePromise = reader.read({ days: 7 }, now)
  Date.now = realNow
  const stale = await stalePromise
  await enteredRefresh.promise
  assert.equal(stale.usage?.input, initial.usage?.input)
  assert.equal(stale.usagePending, true)
  assert.ok(performance.now() - startedAt < 100, 'TTL fallback does not wait for disk work')
  releaseRefresh.resolve()
  const updated = await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(updated.usage?.requests, 1)
  assert.equal(sourceReads, 2, 'all same-window readers share the refresh')
})

test('a replay split by the selected date boundary falls back to exact-window deduplication', async t => {
  const db = monitorDb(), now = Date.now()
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  let sourceReads = 0
  const rows = [
    { id: config.id, driver: config.driver, timestampMs: now - 8 * 86400_000, requestDigest: 'replayed-at-boundary',
      input: 80, read: 40, write: 0, output: 8, inputReported: true, readReported: true,
      writeReported: true, outputReported: true },
    { id: config.id, driver: config.driver, timestampMs: now - 2 * 86400_000, requestDigest: 'replayed-at-boundary',
      input: 80, read: 40, write: 0, output: 8, inputReported: true, readReported: true,
      writeReported: true, outputReported: true },
  ]
  const reader = createMonitorUsageReader(db, async () => {
    sourceReads++
    return { monitorRecords: rows, warnings: [] }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })
  const month = await reader.read({ days: 30, waitForUsage: true }, now)
  const week = await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(month.usage?.requests, 1, 'full-window aggregation deduplicates the replay')
  assert.equal(week.usage?.requests, 1, 'exact-window fallback retains the in-window replay')
  assert.equal(sourceReads, 2, 'only the split replay makes the narrower view rescan its exact window')
})

test('changed debounces settled notifications and close cancels queued invalidation', async t => {
  const db = monitorDb(), now = Date.now()
  let sourceReads = 0
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  const reader = createMonitorUsageReader(db, async input => {
    if (input.monitor?.cache?.action === 'write') return { monitorRecords: [], warnings: [] }
    sourceReads++
    return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000,
      requestDigest: `changed-${sourceReads}`, input: 10, read: 2, write: 0, output: 1,
      inputReported: true, readReported: true, writeReported: true, outputReported: true }], warnings: [],
      sourceFingerprint: `changed-source-${sourceReads}`, maxIncludedTimestamp: now - 1000, nextTimestamp: null }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })
  await reader.read({ days: 7, waitForUsage: true }, now)
  reader.start()
  reader.changed(); reader.changed(); reader.changed()
  await waitFor(() => sourceReads === 2)
  assert.equal(sourceReads, 2, 'multiple settled notifications trigger one debounced refresh')
  reader.changed()
  reader.close()
  await new Promise(resolve => setTimeout(resolve, DESKTOP.work.usage.monitorChangeDebounceMs + 30))
  assert.equal(sourceReads, 2, 'close cancels a queued change refresh')
})

test('background changed checks persistent source with read, skips unchanged transfer/write, then advances changed source', async t => {
  const db = monitorDb(), now = Date.now()
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  let persisted, persistedSource, sourceVersion = 1, reads = 0, scans = 0, writes = 0, transferredRows = 0
  const changedReadGate = Promise.withResolvers(), releaseChangedRead = Promise.withResolvers()
  const reader = createMonitorUsageReader(db, async input => {
    const cache = input.monitor?.cache
    if (cache?.action === 'clear') return { monitorRecords: [], warnings: [] }
    if (cache?.action === 'write') {
      writes++
      persisted = cache.data
      persistedSource = cache.sourceFingerprint
      return { monitorRecords: [], warnings: [] }
    }
    if (cache?.action === 'scan') scans++
    reads++
    if (sourceVersion === 2 && reads === 3) { changedReadGate.resolve(); await releaseChangedRead.promise }
    if (persisted && persistedSource === `background-source-${sourceVersion}` && cache?.action === 'read' && reads > 1) {
      return { monitorRecords: [], warnings: [], sourceFingerprint: persistedSource,
        maxIncludedTimestamp: now - 1000, nextTimestamp: null, cachedSnapshot: persisted }
    }
    const monitorRecords = [{ id: config.id, driver: config.driver, timestampMs: now - 1000,
      requestDigest: `background-${sourceVersion}`, input: sourceVersion * 10, read: 2, write: 0, output: 1,
      inputReported: true, readReported: true, writeReported: true, outputReported: true }]
    transferredRows += monitorRecords.length
    return { monitorRecords, warnings: [], sourceFingerprint: `background-source-${sourceVersion}`,
      maxIncludedTimestamp: now - 1000, nextTimestamp: null }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })
  await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(writes, 1)

  reader.start()
  reader.changed()
  await waitFor(() => reads === 2)
  await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(scans, 0, 'background maintenance never requests the full scan action')
  assert.equal(transferredRows, 1, 'unchanged persistent source returns only the verified summary')
  assert.equal(writes, 1, 'unchanged source does not rewrite its summary')

  sourceVersion = 2
  reader.changed()
  await waitFor(() => reads === 3)
  await changedReadGate.promise
  reader.changed()
  await new Promise(resolve => setTimeout(resolve, DESKTOP.work.usage.monitorChangeDebounceMs + 30))
  releaseChangedRead.resolve()
  await waitFor(() => reads === 4)
  const changed = await reader.read({ days: 7, waitForUsage: true }, now)
  assert.equal(changed.usage?.input, 20, 'changed source advances the aggregate')
  assert.equal(transferredRows, 2)
  assert.equal(writes, 2)
  assert.equal(reads, 4, 'one trailing source check preserves changes that arrived during an old read')
  assert.equal(scans, 0, 'source changes are handled by worker read plus its incremental file cache')
})

test('DSH records preserve missing cache reads and explicit zero writes before defaulted buckets', () => {
  const base = { type: 'assistant/message', time: Date.now(), data: { message: { id: 'msg', source: { model: 'deepseek' } },
    usage: { inputTokens: 25, cacheWriteTokens: 0, outputTokens: 5 } } }
  const missingRead = deepseekRecord(JSON.stringify(base), 'session-dsh')[0]
  assert.equal(missingRead.monitor?.inputReported, false)
  assert.equal(missingRead.monitor?.readReported, false)
  const nullRead = deepseekRecord(JSON.stringify({ ...base,
    data: { ...base.data, usage: { ...base.data.usage, cacheReadTokens: null } } }), 'session-dsh')[0]
  assert.equal(nullRead.monitor?.readReported, false)
  assert.equal(missingRead.monitor?.writeReported, true)
  const explicitRead = deepseekRecord(JSON.stringify({ ...base,
    data: { ...base.data, usage: { ...base.data.usage, cacheReadTokens: 0 } } }), 'session-dsh')[0]
  assert.equal(explicitRead.monitor?.inputReported, true)
  assert.equal(explicitRead.monitor?.readReported, true)
  assert.equal(explicitRead.monitor?.writeReported, true)
})

test('temporary Codex history flows through usageService worker with session scoped joins and project isolation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'fish-monitor-e2e-'))
  const profile = join(root, 'codex-home'), sessions = join(profile, 'sessions')
  mkdirSync(join(sessions, '2026', '01', '01'), { recursive: true })
  const now = Date.now(), timestamp = new Date(now - 1000).toISOString()
  const request = (turnId, responseId, input, read, options = {}) => ({
    type: 'token_usage_record', timestamp,
    payload: { type: 'token_usage_record', turn_id: turnId, response_id: responseId,
      usage: { input_tokens: input, ...(options.reportRead === false ? {} : { cached_input_tokens: read }),
        ...(options.reportWrite === false ? {} : { cache_write_input_tokens: 0 }),
        output_tokens: 20, reasoning_output_tokens: 0, total_tokens: input + 20 } },
  })
  const writeSession = (sessionId, turnId, requests) => {
    const rows = [{ type: 'session_meta', timestamp, payload: { id: sessionId } },
      { type: 'turn_context', timestamp, payload: { model: 'gpt-6.3-astra', turn_id: turnId } }, ...requests]
    writeFileSync(join(sessions, '2026', '01', '01', `rollout-${sessionId}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  }
  writeSession('session-a', 'native-same', [
    request('native-same', 'response-a', 900, 810), request('native-same', 'response-b', 100, 0),
    request('native-same', 'response-missing', 60, 0, { reportRead: false }),
    request('native-same', 'response-a', 900, 810),
  ])
  // Same native turn and response id in another session must not join project-a.
  writeSession('session-b', 'native-same', [request('native-same', 'response-a', 500, 0)])

  const db = monitorDb(), workRoot = join(root, 'work-data')
  mkdirSync(join(workRoot, DESKTOP.files.workDirectory), { recursive: true })
  let service = usageService(workRoot), reader
  t.after(async () => { reader?.close(); await service.close(); db.close(); rmSync(root, { recursive: true, force: true }) })
  const config = { id: 'codex-main', driver: 'codex', name: 'Codex', plugin: true, usageAccess: true, generation: 1 }
  const callUsage = (input, configs) => service.query(input, configs, () => ({ homePath: profile }))
  const all = await readMonitorUsage({ db, usage: callUsage, configs: () => [config], query: { days: 7 }, now })
  assert.equal(all.usage?.requests, 4)
  assert.equal(all.usage?.input, 1560)
  assert.equal(all.usage?.unknownInput, 60)
  assert.equal(all.usage?.validInput, 1500)
  assert.equal(all.usage?.validRequests, 3)
  assert.equal(all.hitByDate.values().next().value, 0.54)
  assert.equal(all.byTurn.get('work-a')?.requests, 3)
  assert.equal(all.byTurn.get('work-b')?.requests, 1)

  const projectA = await readMonitorUsage({ db, usage: callUsage, configs: () => [config],
    query: { days: 7, projectId: 'project-a' }, now })
  assert.equal(projectA.usage?.requests, 3)
  assert.equal(projectA.usage?.input, 1060)
  assert.equal(projectA.usage?.unknownInput, 60)
  assert.equal(projectA.usage?.validInput, 1000)
  assert.equal(projectA.usage?.validRequests, 2)
  assert.equal(projectA.usage?.write, 0)
  assert.equal(projectA.usage?.writeRequests, 3)
  assert.equal(projectA.usage?.partial, true)
  assert.equal(projectA.usage?.providers[0]?.unknownInput, 60)
  assert.equal(projectA.byTurn.has('work-b'), false)
  assert.equal(projectA.hitByDate.values().next().value, 0.81)

  const projectB = await readMonitorUsage({ db, usage: callUsage, configs: () => [config],
    query: { days: 7, projectId: 'project-b' }, now })
  assert.equal(projectB.usage?.requests, 1)
  assert.equal(projectB.usage?.input, 500)
  assert.equal(projectB.hitByDate.values().next().value, 0)

  let cachedResponses = 0, transferredRows = 0, summaryWrites = 0, readCalls = 0
  let delaySecondPersistentHit = false, persistentHitSequence = 0
  const trackedUsage = async (input, configs) => {
    const response = await callUsage(input, configs)
    if (input.monitor?.cache?.action === 'read') {
      readCalls++
      if (response.cachedSnapshot !== undefined) {
        cachedResponses++
        if (delaySecondPersistentHit && ++persistentHitSequence === 2) {
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
      transferredRows += response.monitorRecords.length
    }
    if (input.monitor?.cache?.action === 'write') summaryWrites++
    return response
  }
  reader = createMonitorUsageReader(db, trackedUsage, () => [config])
  const cachedA = await reader.read({ days: 7, projectId: 'project-a', waitForUsage: true }, now)
  const cachedB = await reader.read({ days: 7, projectId: 'project-b', waitForUsage: true }, now)
  assert.equal(cachedA.usage?.requests, 3)
  assert.equal(cachedA.byTurn.has('work-b'), false)
  assert.equal(cachedB.usage?.requests, 1)
  assert.equal(cachedB.byTurn.has('work-a'), false)
  assert.equal(summaryWrites, 2, 'each project summary is persisted once after a real miss')
  await reader.read({ days: 7, projectId: 'project-a' }, now)
  await reader.read({ days: 7, projectId: 'project-b' }, now)
  assert.equal(summaryWrites, 2, 'hot reads do not repeatedly write the same summaries')

  const cachePath = join(workRoot, DESKTOP.files.workDirectory, DESKTOP.files.workUsageCache)
  assert.equal(statSync(cachePath).isFile(), true, 'real work directory must create usage-cache.sqlite')
  const readsBeforeRestart = readCalls
  reader.close()
  await service.close()
  service = usageService(workRoot)
  delaySecondPersistentHit = true
  reader = createMonitorUsageReader(db, trackedUsage, () => [config])
  const [reopenedA, reopenedB] = await Promise.all([
    reader.read({ days: 7, projectId: 'project-a', waitForUsage: true }, now),
    reader.read({ days: 7, projectId: 'project-b', waitForUsage: true }, now),
  ])
  assert.equal(reopenedA.usage?.requests, 3)
  assert.equal(reopenedA.byTurn.has('work-b'), false, 'concurrent project-a hit keeps its own persisted scope')
  assert.equal(reopenedB.usage?.requests, 1)
  assert.equal(reopenedB.byTurn.has('work-a'), false, 'concurrent project-b hit keeps its own persisted scope')
  assert.equal(cachedResponses, 2, 'worker restart should return persistent summaries directly')
  assert.equal(readCalls, readsBeforeRestart + 2)
  delaySecondPersistentHit = false
  assert.equal(transferredRows, 5, 'one shared cold history transfers the five unique source records once')
  assert.equal(summaryWrites, 2, 'persistent hits do not rewrite stored summaries')
  const readsAfterReopen = readCalls
  let seed = 0x19a7
  for (let index = 0; index < 128; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const projectId = seed & 1 ? 'project-a' : 'project-b'
    const hot = await reader.read({ days: 7, projectId }, now)
    assert.equal(hot.usage?.requests, projectId === 'project-a' ? 3 : 1)
    assert.equal(hot.usage?.input, projectId === 'project-a' ? 1060 : 500)
    assert.equal(hot.byTurn.has(projectId === 'project-a' ? 'work-a' : 'work-b'), true)
    assert.equal(hot.byTurn.has(projectId === 'project-a' ? 'work-b' : 'work-a'), false)
  }
  assert.equal(readCalls, readsAfterReopen, 'seeded cross-project hot reads reuse both restored derived summaries')
  // The disk read finishes between the first render and the UI's follow-up.
  const release = Promise.withResolvers(), completed = Promise.withResolvers()
  const delayed = createMonitorUsageReader(db, async (input, configs) => {
    const result = await trackedUsage(input, configs)
    await release.promise
    setImmediate(completed.resolve)
    return result
  }, () => [config])
  const initial = await delayed.read({ days: 7, projectId: 'project-a' }, now)
  assert.equal(initial.usagePending, true)
  release.resolve()
  await completed.promise
  const ready = await delayed.read({ days: 7, projectId: 'project-a', waitForUsage: true }, now)
  assert.equal(ready.usage?.requests, 3)
  assert.equal(readCalls, readsAfterReopen + 1, 'the follow-up reuses the completed disk read')
  delayed.close()
  const details = await reader.read({ days: 7, projectId: 'project-a', taskId: 'task-a', waitForUsage: true }, now)
  assert.equal(details.eventsByTurn.get('work-a')?.length, 3, 'detail requests reload complete deduplicated events')
})

test('authorization generation changes during monitor history discard the result', async () => {
  const db = monitorDb()
  let calls = 0
  const data = await readMonitorUsage({
    db,
    usage: async () => ({ monitorRecords: [{ id: 'codex-main', driver: 'codex', timestampMs: 1000,
      requestDigest: 'safe-digest', turnDigest: 'turn-digest', input: 10, read: 0, write: 0, output: 1,
      inputReported: true, readReported: true, writeReported: true, outputReported: true }], warnings: [] }),
    configs: () => [{ id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: ++calls === 1 ? 1 : 2 }],
    query: { days: 7 }, now: 1000,
  })
  assert.equal(data.usage, null)
  db.close()
})

test('monitor reader shares cold work, serves a hot snapshot, and refreshes once for a large generated history', async t => {
  const db = monitorDb(), boundary = new Date(), count = 20_000
  boundary.setHours(12, 59, 59, 900)
  const now = boundary.getTime(), afterBoundary = now + 5_000
  let calls = 0
  const config = { id: 'codex-main', driver: 'codex', name: 'Codex', plugin: true, usageAccess: true, generation: 1 }
  const records = Array.from({ length: count }, (_, i) => {
    const input = 100 + i % 31, read = i % 7
    return { id: config.id, driver: 'codex', timestampMs: now - i % 10_000, requestDigest: `req-${i}`,
      turnDigest: monitorEvidenceDigest('native-turn', 'session-a', 'native-same'),
      input, read, write: i % 3, output: i % 11, inputReported: true, readReported: true,
      writeReported: true, outputReported: true }
  })
  const expectedInput = records.reduce((sum, row) => sum + row.input, 0)
  const expectedRead = records.reduce((sum, row) => sum + row.read, 0)
  const usage = async () => {
    calls++
    if (calls <= 2) await new Promise(resolve => setTimeout(resolve, 190))
    const next = calls === 2 ? [...records, { id: config.id, driver: 'codex', timestampMs: now - 1_000,
      requestDigest: 'refresh-added-record', input: 120, read: 9, write: 1, output: 3,
      inputReported: true, readReported: true, writeReported: true, outputReported: true }] : records
    return { monitorRecords: next, warnings: [] }
  }
  const reader = createMonitorUsageReader(db, usage, () => [config])
  t.after(() => { reader.close(); db.close() })

  const started = performance.now()
  const cold = await reader.read({ days: 7 }, now)
  const coldMs = performance.now() - started
  assert.equal(cold.usagePending, true)
  assert.ok(coldMs < 1_000, `cold response took ${coldMs.toFixed(1)}ms`)
  const joinedAt = performance.now()
  const complete = await reader.read({ days: 7, waitForUsage: true }, now)
  const joinedMs = performance.now() - joinedAt
  assert.equal(calls, 1, 'waitForUsage must join the original scan')
  assert.equal(complete.usagePending, undefined)
  assert.equal(complete.usage?.requests, count)
  assert.equal(complete.usage?.input, expectedInput)
  assert.equal(complete.usage?.validInput, expectedInput)
  assert.equal(complete.usage?.validRead, expectedRead)

  const hotAt = performance.now()
  const hot = await reader.read({ days: 7 }, now)
  const hotMs = performance.now() - hotAt
  assert.equal(hot.usage?.requests, count)
  assert.equal(calls, 1)
  const refreshAt = performance.now()
  const refreshing = await reader.read({ days: 7, refresh: true }, now)
  const refreshMs = performance.now() - refreshAt
  assert.equal(refreshing.usagePending, true)
  assert.equal(refreshing.usage?.requests, count, 'refresh can serve the last complete snapshot')
  const refresh = await reader.read({ days: 7, waitForUsage: true }, afterBoundary)
  assert.equal(refresh.usage?.requests, count + 1, 'waitForUsage joins refresh instead of returning the fresh old snapshot')
  assert.equal(calls, 2, 'cross-minute read shares the same usageStart window and pending refresh')
  console.info(`monitor-usage synthetic ${count}: cold=${coldMs.toFixed(1)}ms joined=${joinedMs.toFixed(1)}ms hot=${hotMs.toFixed(1)}ms refresh=${refreshMs.toFixed(1)}ms; worker calls=${calls}`)
})

test('a pending history is rescanned when its next timestamp crosses the minute boundary', async t => {
  const db = monitorDb(), boundary = new Date()
  boundary.setHours(12, 59, 59, 900)
  const now = boundary.getTime(), afterBoundary = now + 5_000
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  const records = [
    { id: config.id, driver: config.driver, timestampMs: now - 1_000, requestDigest: 'before-minute',
      input: 10, read: 1, write: 0, output: 1, inputReported: true, readReported: true,
      writeReported: true, outputReported: true },
    { id: config.id, driver: config.driver, timestampMs: now + 1_000, requestDigest: 'after-minute',
      input: 20, read: 2, write: 0, output: 2, inputReported: true, readReported: true,
      writeReported: true, outputReported: true },
  ]
  let calls = 0
  const reader = createMonitorUsageReader(db, async input => {
    calls++
    if (calls === 1) await new Promise(resolve => setTimeout(resolve, 190))
    const through = input.monitor.now
    const visible = records.filter(row => row.timestampMs <= through)
    const future = records.filter(row => row.timestampMs > through)
    return { monitorRecords: visible, warnings: [],
      maxIncludedTimestamp: visible.reduce((max, row) => Math.max(max, row.timestampMs), 0) || null,
      nextTimestamp: future.length ? future.reduce((min, row) => Math.min(min, row.timestampMs), Infinity) : null }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })

  const initial = reader.read({ days: 7 }, now)
  const crossed = reader.read({ days: 7, waitForUsage: true }, afterBoundary)
  const [preview, complete] = await Promise.all([initial, crossed])
  assert.ok(preview.usagePending === true || preview.usage?.requests === 1)
  assert.equal(complete.usage?.requests, 2, 'the later query includes the record that was future during the shared scan')
  assert.equal(calls, 2, 'the stale pending window is retried once under the later clock')
})

test('monitor reader remaps shared history after external mapping writes, rollback, deletion, and ambiguity', async t => {
  const root = mkdtempSync(join(tmpdir(), 'fish-monitor-map-')), path = join(root, 'work.sqlite')
  const db = monitorDb(path), external = new DatabaseSync(path), now = Date.now()
  let calls = 0
  const config = { id: 'codex-main', driver: 'codex', plugin: true, usageAccess: true, generation: 1 }
  const digest = monitorEvidenceDigest('native-turn', 'session-c', 'native-c')
  const reader = createMonitorUsageReader(db, async () => {
    calls++
    return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000, requestDigest: 'mapped-c',
      turnDigest: digest, input: 50, read: 10, write: 0, output: 5, inputReported: true,
      readReported: true, writeReported: true, outputReported: true }], warnings: [] }
  }, () => [config])
  t.after(() => { reader.close(); external.close(); db.close(); rmSync(root, { recursive: true, force: true }) })

  const project = () => reader.read({ days: 7, projectId: 'project-c' }, now)
  assert.equal((await project()).usage, null)
  external.exec(`INSERT INTO thread VALUES('thread-c','project-c','codex');
    INSERT INTO turn VALUES('work-c','thread-c','codex','codex-main');
    INSERT INTO nativeTurn VALUES('work-c','session-c','native-c');`)
  assert.equal((await project()).usage?.requests, 1)

  external.exec(`BEGIN;
    INSERT INTO thread VALUES('thread-d','project-d','codex');
    INSERT INTO turn VALUES('work-d','thread-d','codex','codex-main');
    INSERT INTO nativeTurn VALUES('work-d','session-c','native-c');
    ROLLBACK;`)
  assert.equal((await project()).usage?.requests, 1, 'rolled-back mapping is not observed')

  external.exec(`INSERT INTO thread VALUES('thread-d','project-d','codex');
    INSERT INTO turn VALUES('work-d','thread-d','codex','codex-main');
    INSERT INTO nativeTurn VALUES('work-d','session-c','native-c');`)
  assert.equal((await project()).usage, null, 'ambiguous native identity is unassigned')
  external.exec(`DELETE FROM nativeTurn WHERE turnId='work-d'; DELETE FROM turn WHERE id='work-d'; DELETE FROM thread WHERE id='thread-d';`)
  assert.equal((await project()).usage?.requests, 1, 'deleting the ambiguous mapping restores the unique join')
  external.exec(`DELETE FROM nativeTurn WHERE turnId='work-c';`)
  assert.equal((await project()).usage, null)
  assert.equal(calls, 1, 'project and mapping changes reuse the same authorized date-window evidence')
})

test('monitor reader rechecks native mappings after a persistent hit waits', async t => {
  const db = monitorDb(), now = Date.now()
  const config = { id: 'codex-main', driver: 'codex', name: 'Codex', plugin: true, usageAccess: true, generation: 1 }
  const tokens = { input: 50, output: 5, read: 10, write: 0, validRead: 10, validInput: 50,
    validRequests: 1, requests: 1, writeRequests: 1, unknownInput: 0 }
  const hour = new Date(now - 1000); hour.setMinutes(0, 0, 0)
  const snapshot = { usage: { ...tokens, providers: [{ ...tokens, name: 'Codex' }], unassigned: 0, partial: false },
    byTurn: [[monitorEvidenceDigest('monitor-summary-turn', 'work-a'), tokens]], hitByDate: [], eventsByTurn: [],
    hourBuckets: [{ hour: hour.getTime(), usage: { ...tokens, providers: [{ ...tokens, name: 'Codex' }], unassigned: 0, partial: false },
      byTurn: [[monitorEvidenceDigest('monitor-summary-turn', 'work-a'), tokens]], providersById: [['codex-main', tokens]] }], duplicateSpans: [] }
  let beginRead, finishRead, calls = 0
  const started = new Promise(resolve => { beginRead = resolve })
  const gate = new Promise(resolve => { finishRead = resolve })
  const reader = createMonitorUsageReader(db, async () => {
    calls++
    if (calls === 1) {
      beginRead()
      await gate
      return { monitorRecords: [], warnings: [], cachedSnapshot: snapshot, maxIncludedTimestamp: now - 1000 }
    }
    return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000,
      requestDigest: 'mapping-changed', turnDigest: monitorEvidenceDigest('native-turn', 'session-a', 'native-same'),
      input: 50, read: 10, write: 0, output: 5, inputReported: true, readReported: true,
      writeReported: true, outputReported: true }], warnings: [] }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })

  const resultPromise = reader.read({ days: 7, projectId: 'project-a', waitForUsage: true }, now)
  await started
  db.exec(`INSERT INTO thread VALUES('thread-duplicate','project-b','codex');
    INSERT INTO turn VALUES('work-duplicate','thread-duplicate','codex','codex-main');
    INSERT INTO nativeTurn VALUES('work-duplicate','session-a','native-same');`)
  finishRead()
  const result = await resultPromise
  assert.equal(result.usage, null, 'the waited-on summary cannot use a mapping that became ambiguous')
  assert.equal(result.byTurn.size, 0)
  assert.equal(calls, 2, 'a changed native scope is looked up again after the persistent hit returns')
})

test('an older history completion cannot replace a newer project disk hit', async t => {
  const db = monitorDb(), now = Date.now()
  const config = { id: 'codex-main', driver: 'codex', name: 'Codex', plugin: true, usageAccess: true, generation: 1 }
  const tokens = { input: 500, output: 20, read: 0, write: 0, validRead: 0, validInput: 500,
    validRequests: 1, requests: 1, writeRequests: 1, unknownInput: 0 }
  const hour = new Date(now - 1000); hour.setMinutes(0, 0, 0)
  const snapshot = { usage: { ...tokens, providers: [{ ...tokens, name: 'Codex' }], unassigned: 0, partial: false },
    byTurn: [[monitorEvidenceDigest('monitor-summary-turn', 'work-b'), tokens]], hitByDate: [], eventsByTurn: [],
    hourBuckets: [{ hour: hour.getTime(), usage: { ...tokens, providers: [{ ...tokens, name: 'Codex' }], unassigned: 0, partial: false },
      byTurn: [[monitorEvidenceDigest('monitor-summary-turn', 'work-b'), tokens]], providersById: [['codex-main', tokens]] }], duplicateSpans: [] }
  let announceOld, releaseOld, calls = 0
  const oldStarted = new Promise(resolve => { announceOld = resolve })
  const oldGate = new Promise(resolve => { releaseOld = resolve })
  const reader = createMonitorUsageReader(db, async input => {
    if (input.monitor?.cache?.action === 'write') return { monitorRecords: [], warnings: [] }
    calls++
    if (calls === 1) {
      announceOld()
      await oldGate
      return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000,
        requestDigest: 'old-a', turnDigest: monitorEvidenceDigest('native-turn', 'session-a', 'native-same'),
        input: 999, read: 0, write: 0, output: 9, inputReported: true, readReported: true,
        writeReported: true, outputReported: true }], warnings: [], sourceFingerprint: 'old-source' }
    }
    return { monitorRecords: [], warnings: [], sourceFingerprint: 'new-source',
      maxIncludedTimestamp: now - 1000, nextTimestamp: null, cachedSnapshot: snapshot }
  }, () => [config])
  t.after(() => { reader.close(); db.close() })

  const oldProjectRead = reader.read({ days: 7, projectId: 'project-a', waitForUsage: true }, now)
  await oldStarted
  const diskProjectRead = await reader.read({ days: 7, projectId: 'project-b', waitForUsage: true }, now)
  assert.equal(diskProjectRead.usage?.input, 500)
  releaseOld()
  await oldProjectRead
  const hotDiskProjectRead = await reader.read({ days: 7, projectId: 'project-b' }, now)
  assert.equal(hotDiskProjectRead.usage?.input, 500, 'the older raw history did not replace the newer disk summary')
  assert.equal(hotDiskProjectRead.byTurn.has('work-b'), true)
  assert.equal(calls, 2, 'the newer derived disk hit remains hot after the older request finishes')
})

test('monitor reader reuses a compact 3000-row native index across hot reads and bypasses it in transactions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'fish-monitor-index-')), path = join(root, 'work.sqlite')
  const db = monitorDb(path), now = Date.now()
  let calls = 0, clears = 0, access = true
  const config = { id: 'codex-main', driver: 'codex', plugin: true, generation: 1 }
  db.exec('BEGIN')
  const thread = db.prepare('INSERT INTO thread VALUES(?,?,?)')
  const turn = db.prepare('INSERT INTO turn VALUES(?,?,?,?)')
  const native = db.prepare('INSERT INTO nativeTurn VALUES(?,?,?)')
  for (let i = 0; i < 3000; i++) {
    thread.run(`thread-${i}`, `project-${i}`, 'codex')
    turn.run(`work-${i}`, `thread-${i}`, 'codex', 'codex-main')
    native.run(`work-${i}`, `session-${i}`, `native-${i}`)
  }
  db.exec('COMMIT')
  const digest = monitorEvidenceDigest('native-turn', 'session-0', 'native-0')
  const reader = createMonitorUsageReader(db, async input => {
    if (input.monitor?.cache?.action === 'clear') { clears++; return { monitorRecords: [], warnings: [] } }
    calls++
    return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000,
      requestDigest: 'index-hit', turnDigest: digest, input: 30, read: 20, write: 0, output: 4,
      inputReported: true, readReported: true, writeReported: true, outputReported: true }], warnings: [] }
  }, () => [{ ...config, usageAccess: access }])
  t.after(() => { reader.close(); db.close(); rmSync(root, { recursive: true, force: true }) })

  const query = { days: 7, projectId: 'project-0' }
  assert.equal((await reader.read({ ...query, waitForUsage: true }, now)).byTurn.get('work-0')?.requests, 1)
  const started = performance.now()
  for (let i = 0; i < 100; i++) assert.equal((await reader.read(query, now)).usage?.requests, 1)
  const hotMs = performance.now() - started
  assert.equal(calls, 1)

  db.exec(`BEGIN;
    INSERT INTO thread VALUES('transaction-thread','transaction-project','codex');
    INSERT INTO turn VALUES('transaction-turn','transaction-thread','codex','codex-main');
    INSERT INTO nativeTurn VALUES('transaction-turn','session-0','native-0');`)
  assert.equal((await reader.read({ ...query, waitForUsage: true }, now)).usage, null,
    'an in-transaction duplicate bypasses the previous unique index')
  db.exec('ROLLBACK')
  assert.equal((await reader.read({ ...query, waitForUsage: true }, now)).byTurn.get('work-0')?.requests, 1,
    'rollback restores the unique mapping')
  access = false
  assert.equal((await reader.read(query, now)).usage, null, 'revoked access never returns a hot cached result')
  assert.equal(calls, 1)
  assert.equal(clears, 1, 'revocation clears the persisted monitor summaries')
  console.info(`monitor-usage native index 3000 rows: 100 hot reads=${hotMs.toFixed(1)}ms; worker calls=${calls}`)
})

test('monitor reader discards a cached snapshot as soon as authorization is revoked', async t => {
  const db = monitorDb()
  let access = true, sourceReads = 0, clears = 0
  const config = { id: 'codex-main', driver: 'codex', plugin: true, generation: 1 }
  const reader = createMonitorUsageReader(db, async input => {
    if (input.monitor?.cache?.action === 'clear') { clears++; return { monitorRecords: [], warnings: [] } }
    sourceReads++
    return { monitorRecords: [{ id: config.id, driver: config.driver,
    timestampMs: Date.now() - 1000, requestDigest: 'authorized', input: 10, read: 1, write: 0, output: 2,
    inputReported: true, readReported: true, writeReported: true, outputReported: true }], warnings: [] }
  },
  () => [{ ...config, usageAccess: access }])
  t.after(() => { reader.close(); db.close() })
  assert.equal((await reader.read({ days: 7, waitForUsage: true }, Date.now())).usage?.requests, 1)
  access = false
  const revoked = await reader.read({ days: 7 }, Date.now())
  assert.equal(revoked.usage, null)
  assert.equal(revoked.byTurn.size, 0)
  reader.start()
  await new Promise(resolve => setTimeout(resolve, DESKTOP.work.usage.monitorPrecomputeDelayMs + 30))
  assert.equal(sourceReads, 1, 'background startup performs no source read after access is revoked')
  assert.equal(clears, 1, 'revocation clears the persisted monitor summaries')
})

test('revocation clears persisted monitor summaries without touching record cache', t => {
  const root = mkdtempSync(join(tmpdir(), 'fish-monitor-revoke-cache-'))
  const path = join(root, 'usage-cache.sqlite')
  const cache = usageCache(path)
  assert.ok(cache)
  t.after(() => { cache.close(); rmSync(root, { recursive: true, force: true }) })
  const summary = { version: DESKTOP.work.usage.monitorSummaryVersion, snapshot: { hourBuckets: [] },
    maxIncludedTimestamp: null, nextTimestamp: null }
  cache.rememberMonitorSummary('revoked-grant-scope', summary)
  assert.deepEqual(cache.monitorSummary('revoked-grant-scope'), summary)
  cache.clearMonitorSummaries()
  assert.equal(cache.monitorSummary('revoked-grant-scope'), undefined)
})

test('usage cache monitor batch commits 64 entries and the tail, then reopens with existing replace semantics', t => {
  const root = mkdtempSync(join(tmpdir(), 'fish-usage-cache-batch-'))
  const path = join(root, 'usage-cache.sqlite')
  let cache = usageCache(path)
  assert.ok(cache)
  t.after(() => { try { cache?.close() } catch {}; rmSync(root, { recursive: true, force: true }) })
  const writer = cache.createBatchWriter?.()
  assert.ok(writer)
  const record = (index, input = index + 1) => ({ timestampMs: 1800000000000 + index, model: 'm1',
    sessionId: `session-${index}`, totals: { uncachedInputTokens: input, cachedInputTokens: 2, cacheCreationTokens: 0,
      outputTokens: 3, reasoningTokens: 0 }, speed: 'standard', reportedCostUsd: null, dedupeKey: `request-${index}` })

  for (let i = 0; i < DESKTOP.work.usage.monitorCacheBatchEntries; i++) {
    assert.equal(writer.put(`file-${i}`, `version-${i}`, [record(i)]).length, 1)
  }
  assert.equal(cache.get('file-0', 'version-0')?.length, 1, 'a full 64 entry batch commits immediately')
  writer.put('file-tail', 'tail-version', [record(64)])
  assert.equal(cache.get('file-tail', 'tail-version'), undefined, 'the unfinished tail remains staged')
  cache.put('ordinary', 'visible-now', [record(1000)])
  assert.equal(cache.get('ordinary', 'visible-now')?.[0]?.totals.uncachedInputTokens, 1001,
    'ordinary put keeps immediate visibility while the monitor batch is staged')
  writer.flush()
  assert.equal(cache.get('file-tail', 'tail-version')?.length, 1, 'the explicit final flush commits the tail')

  cache.put('file-0', 'version-0', [record(0, 900)])
  cache.close()
  cache = usageCache(path)
  assert.ok(cache)
  assert.equal(cache.get('file-tail', 'tail-version')?.length, 1, 'the tail survives cache reopen')
  assert.equal(cache.get('file-0', 'version-0')?.[0]?.totals.uncachedInputTokens, 900,
    'duplicate key writes preserve INSERT OR REPLACE behavior')
})

test('usage cache batch write failure rolls back the batch and leaves normal puts usable', t => {
  const root = mkdtempSync(join(tmpdir(), 'fish-usage-cache-batch-fail-'))
  const path = join(root, 'usage-cache.sqlite')
  const cache = usageCache(path)
  assert.ok(cache)
  const external = new DatabaseSync(path)
  t.after(() => { try { cache.close() } catch {}; external.close(); rmSync(root, { recursive: true, force: true }) })
  const record = index => ({ timestampMs: 1800000000000 + index, model: 'm1', sessionId: `fail-${index}`,
    totals: { uncachedInputTokens: index + 1, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 1, reasoningTokens: 0 },
    speed: 'standard', reportedCostUsd: null, dedupeKey: null })
  const writer = cache.createBatchWriter?.()
  assert.ok(writer)
  writer.put('batch-good', 'v1', [record(1)])
  writer.put('batch-fail', 'v1', [record(2)])
  const failedId = createHash('sha256').update('batch-fail').digest('hex')
  external.exec(`CREATE TRIGGER force_batch_write_failure BEFORE INSERT ON stats WHEN NEW.id='${failedId}'
    BEGIN SELECT RAISE(ABORT, 'forced cache write failure'); END`)
  assert.doesNotThrow(() => writer.flush(), 'cache failures do not escape into monitor results')
  assert.equal(cache.get('batch-good', 'v1'), undefined, 'an earlier row in the failed batch was rolled back')
  assert.equal(cache.get('batch-fail', 'v1'), undefined)
  external.exec('DROP TRIGGER force_batch_write_failure')
  assert.equal(cache.put('ordinary-after-failure', 'v1', [record(3)]).length, 1)
  assert.equal(cache.get('ordinary-after-failure', 'v1')?.length, 1, 'normal cache writes remain usable')
})

test('revocation during a delayed refresh and close during a pending read never return cached data or touch a closed db', async () => {
  const db = monitorDb(), now = Date.now()
  let access = true, calls = 0
  const config = { id: 'codex-main', driver: 'codex', plugin: true, generation: 1 }
  const reader = createMonitorUsageReader(db, async () => {
    calls++
    if (calls === 2) await new Promise(resolve => setTimeout(resolve, 230))
    return { monitorRecords: [{ id: config.id, driver: config.driver, timestampMs: now - 1000,
      requestDigest: `authorized-${calls}`, input: 10, read: 1, write: 0, output: 2,
      inputReported: true, readReported: true, writeReported: true, outputReported: true }], warnings: [] }
  }, () => [{ ...config, usageAccess: access }])
  assert.equal((await reader.read({ days: 7, waitForUsage: true }, now)).usage?.requests, 1)
  const wallClock = Date.now
  Date.now = () => wallClock() + 31_000
  const refreshing = reader.read({ days: 7, waitForUsage: true }, now)
  Date.now = wallClock
  await new Promise(resolve => setTimeout(resolve, 25))
  access = false
  const revoked = await refreshing
  assert.equal(revoked.usage, null, 'timeout fallback rechecks the current authorization')

  access = true
  const pendingRead = reader.read({ days: 7, refresh: true, waitForUsage: true }, now)
  reader.close()
  db.close()
  const afterClose = await pendingRead
  assert.equal(afterClose.usage, null, 'closed reader discards pending results without querying the closed database')
})

test('混合缺失与异常请求时总览、执行器、逐轮及每日命中率的分子和分母来自同一批请求', () => {
  let seed = 0x58e31
  const next = max => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % max
  for (let n = 0; n < 80; n++) {
    const rows = Array.from({ length: 32 }, (_, i) => fixture({
      id: String(i), fullInput: next(4) ? next(100) : null, read: next(5) ? next(120) : null,
      timestampMs: 1800000000000,
    }))
    const result = aggregateMonitorRequests([...rows, ...rows].reverse(), new Map([['codex-main-ref', 'turn-1']]))
    const eligible = rows.filter(row => row.fullInput > 0 && row.read !== null && row.read <= row.fullInput)
    const input = eligible.reduce((sum, row) => sum + row.fullInput, 0)
    const read = eligible.reduce((sum, row) => sum + row.read, 0)
    for (const metrics of [result.usage, result.usage.providers[0], result.byTurn.get('turn-1')]) {
      assert.deepEqual([metrics.validRead, metrics.validInput, metrics.validRequests, metrics.requests], [read, input, eligible.length, rows.length])
    }
    assert.equal(result.hitRate, input ? read / input : null)
    assert.equal(result.hitByDate.values().next().value, input ? read / input : undefined)
  }
})
