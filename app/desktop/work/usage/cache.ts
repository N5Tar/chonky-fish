import { createHash } from 'node:crypto'
import { lstatSync, openSync, closeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { requireWindowsPrivateFile } from '../../../shared/platform/windows-work-security.ts'
import type { UsageRecord, UsageSpeed, UsageTokenTotals } from './algorithms/pricing.ts'
import type { UsageMonitorEvidence } from './algorithms/pricing.ts'

export interface CachedUsageRecord {
  timestampMs: number; model: string; sessionId: string; totals: UsageTokenTotals
  speed: UsageSpeed; reportedCostUsd: number | null; dedupeKey: string | null; monitor?: UsageMonitorEvidence
}
export interface UsageCacheBatchWriter {
  put(key: string, version: string, records: readonly UsageRecord[]): CachedUsageRecord[]
  flush(): void
}
export interface UsageCache {
  summary(days: number, scope: string): unknown
  remember(days: number, scope: string, data: unknown): void
  monitorSummary(scope: string): unknown
  rememberMonitorSummary(scope: string, data: unknown): void
  clearMonitorSummaries(): void
  get(key: string, version: string): CachedUsageRecord[] | undefined
  put(key: string, version: string, records: readonly UsageRecord[]): CachedUsageRecord[]
  createBatchWriter?(): UsageCacheBatchWriter
  prune(visited: ReadonlySet<string>): void
  clear(): void
  close(): void
}

const { cacheSchema, maxCacheEntryBytes, monitorCacheBatchEntries, monitorCacheBatchBytes } = DESKTOP.work.usage
const digest = (value: string): string => createHash('sha256').update(String(value)).digest('hex')
const anonymize = ({ timestampMs, model, sessionId, totals, speed, reportedCostUsd, dedupeKey, monitor }: UsageRecord): CachedUsageRecord => ({
  timestampMs, model, sessionId: digest(sessionId), totals, speed, reportedCostUsd,
  dedupeKey: dedupeKey ? digest(dedupeKey) : null,
  ...(monitor && { monitor }),
})
const readBlob = (row: unknown): Uint8Array | null =>
  typeof row === 'object' && row !== null && 'data' in row && row.data instanceof Uint8Array ? row.data : null

// The cache is disposable and independent of the work DB and its lock. Never
// persist paths, prompt text, account identifiers or live quota snapshots.
export function usageCache(path: string): UsageCache | undefined {
  let db: DatabaseSync | undefined
  try {
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (!file) closeSync(openSync(path, 'wx', 0o600))
    const uid = process.getuid?.()
    if (process.platform === 'win32') requireWindowsPrivateFile(path)
    else if (file && (!file.isFile() || file.uid !== uid || file.nlink !== 1 || file.mode & 0o077)) return undefined
    db = new DatabaseSync(path)
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=NORMAL')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== cacheSchema) {
      db.exec('DROP TABLE IF EXISTS stats; PRAGMA user_version=' + cacheSchema)
    }
    db.exec('CREATE TABLE IF NOT EXISTS stats(id TEXT PRIMARY KEY, version TEXT, data BLOB) STRICT')
    // At most one sanitized provisional answer per time window. Keys bind
    // provider grants, runtime generations, source directories and prices.
    db.exec('CREATE TABLE IF NOT EXISTS summaries(days INTEGER PRIMARY KEY, scope TEXT, data BLOB) STRICT')
    db.exec('CREATE TABLE IF NOT EXISTS monitor_summaries(scope TEXT PRIMARY KEY, data BLOB, updated INTEGER NOT NULL) STRICT')
    const summary = db.prepare('SELECT data FROM summaries WHERE days=? AND scope=?')
    const remember = db.prepare('INSERT OR REPLACE INTO summaries VALUES(?,?,?)')
    const readMonitorSummary = db.prepare('SELECT data FROM monitor_summaries WHERE scope=?')
    const writeMonitorSummary = db.prepare('INSERT OR REPLACE INTO monitor_summaries VALUES(?,?,?)')
    const trimMonitorSummaries = db.prepare(`DELETE FROM monitor_summaries WHERE scope NOT IN
      (SELECT scope FROM monitor_summaries ORDER BY updated DESC LIMIT ?)`)
    const read = db.prepare('SELECT data FROM stats WHERE id=? AND version=?')
    const write = db.prepare('INSERT OR REPLACE INTO stats VALUES(?,?,?)')
    const remove = db.prepare('DELETE FROM stats WHERE id=?')
    const listIds = db.prepare('SELECT id FROM stats')
    return {
      summary(days, scope) {
        try {
          const data = readBlob(summary.get(days, digest(scope)))
          if (data) return JSON.parse(zstdDecompressSync(data, { maxOutputLength: maxCacheEntryBytes }).toString('utf8'))
        } catch { /* A live scan will replace the unreadable summary. */ }
        return undefined
      },
      remember(days, scope, data) {
        try {
          const bytes = Buffer.from(JSON.stringify(data))
          if (bytes.length <= maxCacheEntryBytes) remember.run(days, digest(scope), zstdCompressSync(bytes))
        } catch { /* Disposable cache. */ }
      },
      monitorSummary(scope) {
        try {
          const data = readBlob(readMonitorSummary.get(digest(scope)))
          if (data) return JSON.parse(zstdDecompressSync(data, { maxOutputLength: maxCacheEntryBytes }).toString('utf8'))
        } catch { /* A source-verified scan will replace an unreadable summary. */ }
        return undefined
      },
      rememberMonitorSummary(scope, data) {
        try {
          const bytes = Buffer.from(JSON.stringify(data))
          if (bytes.length > maxCacheEntryBytes) return
          writeMonitorSummary.run(digest(scope), zstdCompressSync(bytes), Date.now())
          trimMonitorSummaries.run(DESKTOP.work.usage.monitorPersistentSummaryEntries)
        } catch { /* Disposable cache. */ }
      },
      clearMonitorSummaries() { try { db?.exec('DELETE FROM monitor_summaries') } catch { /* Disposable cache. */ } },
      get(key, version) {
        try {
          const data = readBlob(read.get(digest(key), version))
          if (!data) return undefined
          const parsed: unknown = JSON.parse(zstdDecompressSync(data, { maxOutputLength: maxCacheEntryBytes }).toString('utf8'))
          return Array.isArray(parsed) && parsed.every(item => item !== null && typeof item === 'object')
            ? parsed as CachedUsageRecord[] : undefined
        } catch { /* Rebuild corrupt entries from the native source. */ }
        return undefined
      },
      put(key, version, records) {
        const rows = records.map(anonymize)
        try {
          const bytes = Buffer.from(JSON.stringify(rows))
          if (bytes.length <= maxCacheEntryBytes) write.run(digest(key), version, zstdCompressSync(bytes))
        } catch { /* A full disk must not hide live usage. */ }
        return rows
      },
      createBatchWriter() {
        let pending: { id: string; version: string; data: Uint8Array }[] = []
        let pendingBytes = 0
        const flush = (): void => {
          if (!pending.length) return
          const batch = pending
          pending = []
          pendingBytes = 0
          try {
            db?.exec('BEGIN IMMEDIATE')
            for (const row of batch) write.run(row.id, row.version, row.data)
            db?.exec('COMMIT')
          } catch {
            try { db?.exec('ROLLBACK') } catch { /* A failed disposable cache write is ignored. */ }
          }
        }
        return {
          put(key, version, records) {
            const rows = records.map(anonymize)
            try {
              const bytes = Buffer.from(JSON.stringify(rows))
              if (bytes.length > maxCacheEntryBytes) return rows
              const data = zstdCompressSync(bytes)
              if (data.byteLength > monitorCacheBatchBytes) {
                flush()
                try { write.run(digest(key), version, data) } catch { /* Oversize cache rows are disposable. */ }
                return rows
              }
              if (pending.length >= monitorCacheBatchEntries || pendingBytes + data.byteLength > monitorCacheBatchBytes) flush()
              pending.push({ id: digest(key), version, data })
              pendingBytes += data.byteLength
              if (pending.length >= monitorCacheBatchEntries || pendingBytes >= monitorCacheBatchBytes) flush()
            } catch { /* Cache writes never affect the live scan result. */ }
            return rows
          },
          flush,
        }
      },
      prune(visited) {
        try {
          const current = new Set([...visited].map(digest))
          for (const row of listIds.all()) if (typeof row.id === 'string' && !current.has(row.id)) remove.run(row.id)
        } catch { /* Retry during the next scan. */ }
      },
      clear() { db?.exec('DELETE FROM stats; DELETE FROM summaries; DELETE FROM monitor_summaries') },
      close() { db?.close() },
    }
  } catch { db?.close(); return undefined }
}
