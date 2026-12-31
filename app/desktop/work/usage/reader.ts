import { createReadStream, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { zstdDecompressSync } from 'node:zlib'
import { basename, dirname, join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { initialCodexScanState, parseCodexLine } from './algorithms/codex.ts'
import { parseGrokLine } from './algorithms/grok.ts'
import { readMetadata, combineDatabases } from './algorithms/antigravity.ts'
import type { AntigravityMetadata } from './algorithms/antigravity.ts'
import { deepseekRecord } from './algorithms/history.ts'
import type { SummarySource } from './algorithms/history.ts'
import type { UsageRecord } from './algorithms/pricing.ts'
import type { UsageCache } from './cache.ts'

export type UsageDriver = 'agy' | 'codex' | 'grok' | 'dsh'
export interface ScanEntry { id: string; driver: UsageDriver; dirs: readonly string[] }
export interface ScanResult { sources: SummarySource[]; warnings: string[] }
export interface ScanManifest { fingerprint: string; warnings: string[] }
type CacheEntry = { kind: 'agy'; version: string; rows: AntigravityMetadata } | { kind: 'transcript'; version: string; rows: UsageRecord[] }
type SourceFile = { path: string; key: string; version: string; modified: number }

const { maxLineBytes } = DESKTOP.work.usage
const paths = DESKTOP.files.usageSources
const cache = new Map<string, CacheEntry>()
export function resetHistory(): void { cache.clear() }
const markers = /"(?:session_meta|turn_context|thread_settings_applied|token_usage_record|token_count)"/
const isEnoent = (e: unknown): boolean => e instanceof Error && 'code' in e && e.code === 'ENOENT'

function* walk(root: string, driver: UsageDriver): Generator<string> {
  let entries: Dirent[]
  try { entries = readdirSync(root, { withFileTypes: true }) }
  catch (e) { if (isEnoent(e)) return; throw e }
  for (const item of entries) {
    const path = join(root, item.name)
    if (item.isDirectory()) yield* walk(path, driver)
    else if (item.isFile() && (driver === 'agy' ? item.name.endsWith('.db')
      : driver === 'grok' ? item.name === paths.grok
      : driver === 'dsh' ? /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(item.name)
      : item.name.endsWith('.jsonl'))) yield path
  }
}

function sourceFile(file: string, driver: UsageDriver): SourceFile | undefined {
  const path = realpathSync(file), stat = lstatSync(path)
  const wal: Stats | undefined = driver === 'agy' ? lstatSync(path + '-wal', { throwIfNoEntry: false }) : undefined
  if (!stat.isFile()) return undefined
  return {
    path,
    key: driver + ':' + path,
    version: [stat.ino, stat.size, stat.ctimeMs, wal?.ctimeMs, wal?.size].join(':'),
    modified: Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0),
  }
}

const fingerprintFields = (hash: ReturnType<typeof createHash>, fields: readonly string[]): void => {
  for (const field of fields) hash.update(String(field.length)).update(':').update(field).update(';')
}

/** Fast source-set/version validation for precomputed monitor summaries. */
export function scanManifest(entries: readonly ScanEntry[], since: number): ScanManifest {
  const visited = new Set<string>(), warnings = new Set<string>(), rows: string[][] = []
  for (const { id, driver, dirs } of entries) {
    rows.push(['provider', id, driver])
    for (const root of dirs) {
      try {
        for (const file of walk(root, driver)) {
          try {
            const source = sourceFile(file, driver)
            if (!source || visited.has(source.key)) continue
            visited.add(source.key)
            if (source.modified >= since) rows.push(['file', id, driver, source.key, source.version])
          } catch { warnings.add(id) }
        }
      } catch { warnings.add(id) }
    }
  }
  rows.sort((a, b) => a.join('\0').localeCompare(b.join('\0')))
  const hash = createHash('sha256')
  for (const row of rows) fingerprintFields(hash, row)
  for (const warning of [...warnings].sort()) fingerprintFields(hash, ['warning', warning])
  return { fingerprint: hash.digest('hex'), warnings: [...warnings] }
}

function metadata(path: string, modified: number): AntigravityMetadata {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN')
    return readMetadata(db, basename(path, '.db'), modified)
  } finally { db.close() }
}

function decompressZstdFrame(data: Buffer, maxOutputLength: number): { buffer: Buffer; engine: { bytesWritten: number } } {
  const result: unknown = zstdDecompressSync(data, { info: true, maxOutputLength })
  if (typeof result !== 'object' || result === null || !('buffer' in result) || !Buffer.isBuffer(result.buffer) ||
      !('engine' in result) || typeof result.engine !== 'object' || result.engine === null ||
      !('bytesWritten' in result.engine) || typeof result.engine.bytesWritten !== 'number') {
    throw new Error('Invalid Zstd decompression result')
  }
  return { buffer: result.buffer, engine: { bytesWritten: result.engine.bytesWritten } }
}

async function* chunks(path: string): AsyncGenerator<Buffer> {
  if (!path.endsWith('.zstd')) { yield* createReadStream(path, { highWaterMark: DESKTOP.work.usage.readBufferBytes }); return }
  // DSH appends independent Zstd frames. Node only decodes the first frame
  // per call. Stop before an in-progress trailing frame, never repair a log.
  let data: Buffer = readFileSync(path)
  while (data.length) {
    const { buffer, engine } = decompressZstdFrame(data, maxLineBytes * 8)
    if (!engine.bytesWritten) break
    yield buffer
    data = data.subarray(engine.bytesWritten)
  }
}

async function transcript(path: string, driver: Exclude<UsageDriver, 'agy'>): Promise<UsageRecord[]> {
  const records: UsageRecord[] = [], state = initialCodexScanState(), session = basename(dirname(path))
  let rest: Buffer[] = [], size = 0, skipping = false
  function line(bytes: Buffer): void {
    if (bytes.length > maxLineBytes || !bytes.length) return
    const head = bytes.subarray(0, 512).toString()
    if (driver === 'codex' && !markers.test(head)) return
    if (driver === 'grok' && !bytes.includes('"turn_completed"')) return
    if (driver === 'dsh' && (!head.includes('"assistant/message"') || !bytes.includes('"usage"'))) return
    const text = bytes.toString()
    try {
      const batch = driver === 'codex' ? parseCodexLine(text, state) : driver === 'grok' ? parseGrokLine(text) : deepseekRecord(text, session)
      for (const r of batch) records.push(r)
    } catch (e) { if (!(e instanceof SyntaxError)) throw e }
  }
  for await (const chunk of chunks(path)) {
    let pos = 0, end: number
    while ((end = chunk.indexOf(10, pos)) >= 0) {
      if (!skipping && size + end - pos <= maxLineBytes) {
        const tail = chunk.subarray(pos, end)
        line(size ? Buffer.concat([...rest, tail], size + tail.length) : tail)
      }
      if (size) { rest = []; size = 0 }
      skipping = false; pos = end + 1
    }
    size += chunk.length - pos
    if (size > maxLineBytes) skipping = true
    if (size && !skipping) rest.push(chunk.subarray(pos))
  }
  if (size && !skipping) line(Buffer.concat(rest, size))
  return records
}

export async function scan(entries: readonly ScanEntry[], since: number, persistent?: UsageCache | undefined,
  batchWrites = false): Promise<ScanResult> {
  const batch = batchWrites ? persistent?.createBatchWriter?.() : undefined
  const visited = new Set<string>(), sources: SummarySource[] = [], warnings = new Set<string>()
  for (const { id, driver, dirs } of entries) {
    const agyData: AntigravityMetadata[] = [], transcriptData: UsageRecord[][] = []
    for (const root of dirs) {
      try {
        for (const file of walk(root, driver)) {
          try {
            const source = sourceFile(file, driver)
            if (!source || visited.has(source.key)) continue
            const { path, modified, key, version } = source
            visited.add(key)
            if (modified < since) continue
            let entry = cache.get(key)
            if (entry?.version !== version) {
              if (driver === 'agy') entry = { kind: 'agy', version, rows: metadata(path, modified) }
              else {
                let rows: UsageRecord[] | undefined = persistent?.get(key, version)
                if (!rows) {
                  rows = await transcript(path, driver)
                  if (persistent) rows = batch ? batch.put(key, version, rows) : persistent.put(key, version, rows)
                }
                entry = { kind: 'transcript', version, rows }
              }
              cache.set(key, entry)
            }
            if (entry.kind === 'agy') agyData.push(entry.rows)
            else transcriptData.push(entry.rows)
          } catch { warnings.add(id) }
        }
      } catch { warnings.add(id) }
    }
    sources.push({ id, driver, records: driver === 'agy' ? combineDatabases(agyData) : transcriptData.flat() })
  }
  batch?.flush()
  for (const key of cache.keys()) if (!visited.has(key)) cache.delete(key)
  if (!warnings.size) persistent?.prune(visited)
  return { sources, warnings: [...warnings] }
}
