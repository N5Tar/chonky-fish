import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { resolveConfig, type PerceptionConfigOverrides } from '../../../../core/modules/perception/config.ts'
import type { PerceptionActivitySummary, PerceptionSample } from '../../../../core/modules/perception/core.ts'
import type { PerceptionStorePort } from '../../../../core/modules/perception/service.ts'

export type PerceptionDatabaseConstructor = new (path: string) => DatabaseSync

export interface CreatePerceptionStoreOptions {
  dbPath: string
  DatabaseSync: PerceptionDatabaseConstructor
  config?: PerceptionConfigOverrides
  now?: () => number
}

export interface PerceptionStoreQueryOptions {
  fromMs?: number
  toMs?: number
  limit?: number
  nowMs?: number
}

export interface PerceptionSummaryQueryOptions extends PerceptionStoreQueryOptions {
  beforeId?: number
}

export interface PerceptionSampleRecord extends PerceptionSample {
  id: number
  schemaVersion: 1
}

export interface PerceptionCounts {
  samples: number
  summaries: number
  samplesFromMs: number | null
  samplesToMs: number | null
  summariesFromMs: number | null
  summariesToMs: number | null
}

export interface PerceptionCleanupCounts {
  samples: number
  summaries: number
}

export type PerceptionStoredSummary = Record<string, unknown> & { id: number }

export interface PerceptionStore extends PerceptionStorePort {
  querySamples(options?: PerceptionStoreQueryOptions): PerceptionSampleRecord[]
  querySummaries(options?: PerceptionSummaryQueryOptions): {
    items: PerceptionStoredSummary[]
    nextCursor: number | null
  }
  getCounts(options?: { nowMs?: number }): PerceptionCounts
  cleanup(options?: { nowMs?: number }): Promise<PerceptionCleanupCounts>
  close(): void
}

type SqlRow = Record<string, SQLOutputValue>

const finite = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`Invalid ${label}`)
  return value
}

const boundedLimit = (value: number | undefined, fallback: number, max: number): number => {
  if (value == null) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid query limit')
  return Math.min(max, value)
}

const asOptionalString = (value: SQLOutputValue | undefined): string | null =>
  typeof value === 'string' ? value : null

const asOptionalNumber = (value: SQLOutputValue | undefined): number | null =>
  typeof value === 'number' ? value : null

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function decodeSummary(row: SqlRow): PerceptionStoredSummary {
  const parsed: unknown = JSON.parse(String(row.payload_json))
  if (!isRecord(parsed)) throw new Error('Corrupt perception summary payload')
  return { ...parsed, id: Number(row.id) }
}

function decodeSample(row: SqlRow): PerceptionSampleRecord {
  const platform = asOptionalString(row.app_platform)
  const id = asOptionalString(row.app_id)
  const missing: unknown = JSON.parse(String(row.quality_json))
  return {
    id: Number(row.id),
    schemaVersion: 1,
    runId: String(row.run_id),
    seq: Number(row.seq),
    observedAtMs: Number(row.observed_at_ms),
    receivedAtMs: Number(row.received_at_ms),
    monotonicMs: Number(row.monotonic_ms),
    foregroundApp: platform == null && id == null
      ? null
      : { platform: platform ?? '', id: id ?? '', name: asOptionalString(row.app_name) ?? '' },
    idleSeconds: asOptionalNumber(row.idle_seconds),
    sessionState: String(row.session_state),
    continuityBreak: Boolean(row.continuity_break),
    missing: Array.isArray(missing) ? missing.map(String) : [],
  }
}

export function createPerceptionStore({
  dbPath,
  DatabaseSync: SqliteDatabaseSync,
  config: overrides,
  now = Date.now,
}: CreatePerceptionStoreOptions): PerceptionStore {
  const config = resolveConfig(overrides)
  if (typeof SqliteDatabaseSync !== 'function') throw new TypeError('SQLite DatabaseSync adapter required')
  const db = new SqliteDatabaseSync(dbPath)
  let closed = false
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version > 1) throw new Error('Unsupported perception database schema')
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA wal_autocheckpoint=100;
      CREATE TABLE IF NOT EXISTS samples (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, seq INTEGER NOT NULL,
        observed_at_ms INTEGER NOT NULL, received_at_ms INTEGER NOT NULL, monotonic_ms REAL NOT NULL,
        app_platform TEXT, app_id TEXT, app_name TEXT, idle_seconds REAL,
        session_state TEXT NOT NULL, continuity_break INTEGER NOT NULL, quality_json TEXT NOT NULL,
        UNIQUE(run_id,seq));
      CREATE INDEX IF NOT EXISTS samples_received ON samples(received_at_ms);
      CREATE TABLE IF NOT EXISTS summaries (
        id INTEGER PRIMARY KEY, analyzed_at_ms INTEGER NOT NULL, source_through_ms INTEGER NOT NULL,
        rule_version TEXT NOT NULL, payload_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS summaries_analyzed ON summaries(analyzed_at_ms);
      PRAGMA user_version=1;`)
  } catch (error) {
    db.close()
    throw error
  }

  // Prepare statements only after schema checks so minimal mock adapters fail cleanly on version mismatch.
  const stmt = {
    insertSample: db.prepare(`INSERT INTO samples (run_id,seq,observed_at_ms,received_at_ms,monotonic_ms,app_platform,app_id,app_name,idle_seconds,session_state,continuity_break,quality_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,seq) DO NOTHING`),
    insertSummary: db.prepare('INSERT INTO summaries(analyzed_at_ms,source_through_ms,rule_version,payload_json) VALUES(?,?,?,?)'),
    querySamples: db.prepare(`SELECT * FROM (SELECT * FROM samples WHERE received_at_ms > ? AND received_at_ms >= ? AND received_at_ms <= ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC`),
    querySummaries: db.prepare('SELECT * FROM summaries WHERE analyzed_at_ms > ? AND analyzed_at_ms >= ? AND analyzed_at_ms <= ? AND id < ? ORDER BY id DESC LIMIT ?'),
    countSamples: db.prepare('SELECT COUNT(*) AS count, MIN(received_at_ms) AS fromMs, MAX(received_at_ms) AS toMs FROM samples WHERE received_at_ms > ? AND received_at_ms <= ?'),
    countSummaries: db.prepare('SELECT COUNT(*) AS count, MIN(analyzed_at_ms) AS fromMs, MAX(analyzed_at_ms) AS toMs FROM summaries WHERE analyzed_at_ms > ? AND analyzed_at_ms <= ?'),
    deleteSamples: db.prepare('DELETE FROM samples WHERE id IN (SELECT id FROM samples WHERE received_at_ms <= ? ORDER BY received_at_ms LIMIT 500)'),
    deleteSummaries: db.prepare('DELETE FROM summaries WHERE id IN (SELECT id FROM summaries WHERE analyzed_at_ms <= ? ORDER BY analyzed_at_ms LIMIT 500)'),
  }

  const assertOpen = (): void => {
    if (closed) throw new Error('Perception store is closed')
  }

  const cleanupTargets = [
    { key: 'samples' as const, statement: stmt.deleteSamples, ttl: config.rawTtlMs },
    { key: 'summaries' as const, statement: stmt.deleteSummaries, ttl: config.summaryTtlMs },
  ]

  return {
    insertSample(sample: PerceptionSample): boolean {
      assertOpen()
      const payload = JSON.stringify(sample)
      if (Buffer.byteLength(payload) > 16384) throw new RangeError('Sample exceeds 16 KiB')
      if (typeof sample.runId !== 'string' || !sample.runId || !Number.isSafeInteger(sample.seq) || sample.seq < 0) {
        throw new TypeError('Invalid sample identity')
      }
      const observedAtMs = finite(sample.observedAtMs, 'observedAtMs')
      const receivedAtMs = finite(sample.receivedAtMs, 'receivedAtMs')
      const monotonicMs = finite(sample.monotonicMs, 'monotonicMs')
      const app = sample.foregroundApp
      const result = stmt.insertSample.run(
        sample.runId,
        sample.seq,
        observedAtMs,
        receivedAtMs,
        monotonicMs,
        app?.platform ?? null,
        app?.id ?? null,
        app?.name ?? null,
        sample.idleSeconds ?? null,
        sample.sessionState ?? 'unknown',
        sample.continuityBreak ? 1 : 0,
        JSON.stringify(sample.missing ?? []),
      )
      return Number(result.changes) > 0
    },
    insertSummary(summary: PerceptionActivitySummary): number {
      assertOpen()
      const payload = JSON.stringify(summary)
      if (Buffer.byteLength(payload) > 32768) throw new RangeError('Summary exceeds 32 KiB')
      const analyzedAt = finite(summary.analyzedAt, 'analyzedAt')
      const sourceThrough = finite(summary.sourceThrough, 'sourceThrough')
      return Number(stmt.insertSummary.run(analyzedAt, sourceThrough, summary.ruleVersion, payload).lastInsertRowid)
    },
    querySamples({ fromMs = -Number.MAX_SAFE_INTEGER, toMs = now(), limit, nowMs = now() }: PerceptionStoreQueryOptions = {}): PerceptionSampleRecord[] {
      assertOpen()
      finite(fromMs, 'fromMs')
      finite(toMs, 'toMs')
      finite(nowMs, 'nowMs')
      return stmt.querySamples.all(nowMs - config.rawTtlMs, fromMs, toMs, boundedLimit(limit, 780, 2000)).map(decodeSample)
    },
    querySummaries({
      fromMs = -Number.MAX_SAFE_INTEGER,
      toMs = now(),
      limit,
      beforeId = Number.MAX_SAFE_INTEGER,
      nowMs = now(),
    }: PerceptionSummaryQueryOptions = {}): { items: PerceptionStoredSummary[]; nextCursor: number | null } {
      assertOpen()
      finite(fromMs, 'fromMs')
      finite(toMs, 'toMs')
      finite(nowMs, 'nowMs')
      if (!Number.isSafeInteger(beforeId) || beforeId < 1) throw new TypeError('Invalid summary cursor')
      const size = boundedLimit(limit, 120, 500)
      const rows = stmt.querySummaries.all(nowMs - config.summaryTtlMs, fromMs, toMs, beforeId, size + 1)
      const items: PerceptionStoredSummary[] = rows.slice(0, size).map(decodeSummary)
      const tail = items.at(-1)
      return { items, nextCursor: rows.length > size && tail ? tail.id : null }
    },
    getCounts({ nowMs = now() }: { nowMs?: number } = {}): PerceptionCounts {
      assertOpen()
      finite(nowMs, 'nowMs')
      const raw = stmt.countSamples.get(nowMs - config.rawTtlMs, nowMs)
      const summaries = stmt.countSummaries.get(nowMs - config.summaryTtlMs, nowMs)
      return {
        samples: Number(raw?.count ?? 0),
        summaries: Number(summaries?.count ?? 0),
        samplesFromMs: asOptionalNumber(raw?.fromMs),
        samplesToMs: asOptionalNumber(raw?.toMs),
        summariesFromMs: asOptionalNumber(summaries?.fromMs),
        summariesToMs: asOptionalNumber(summaries?.toMs),
      }
    },
    async cleanup({ nowMs = now() }: { nowMs?: number } = {}): Promise<PerceptionCleanupCounts> {
      assertOpen()
      finite(nowMs, 'nowMs')
      const result: PerceptionCleanupCounts = { samples: 0, summaries: 0 }
      for (const target of cleanupTargets) {
        let changes: number
        do {
          assertOpen()
          changes = Number(target.statement.run(nowMs - target.ttl).changes)
          result[target.key] += changes
          if (changes === 500) await new Promise<void>((resolve) => setImmediate(resolve))
        } while (changes === 500)
      }
      db.exec('PRAGMA wal_checkpoint(PASSIVE)')
      return result
    },
    close(): void {
      if (closed) return
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {
        closed = true
        db.close()
      }
    },
  }
}
