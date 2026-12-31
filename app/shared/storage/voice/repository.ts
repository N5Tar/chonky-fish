import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, unlinkSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { inspectPcm16Wav } from '../../audio/wav.ts'

export type VoiceDatabaseConstructor = new (path: string) => DatabaseSync

export interface VoiceOwner {
  namespaceId: string
  sessionId: string
}

export interface VoiceSource {
  sessionId: string
  seq: number
}

export interface VoiceAudioFormatInput {
  codec?: string
  sampleRate: number
  channels: number
  bitsPerSample?: number
}

export interface VoiceStoredFormat {
  container: 'wav'
  codec: 'pcm_s16le'
  sampleRate: number
  channels: number
  bitsPerSample: 16
  mimeType: 'audio/wav'
  durationMs: number
}

export interface CreateVoiceRepositoryOptions {
  root: string
  dbPath?: string
  DatabaseSync: VoiceDatabaseConstructor
  now?: () => number
  maxBytes?: number
  maxFiles?: number
  retentionMs?: number
}

type SqlRow = Record<string, SQLOutputValue>

const MAX_AUDIO_BYTES = 12 * 1024 * 1024
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024
const HEX64_RE = /^[a-f0-9]{64}$/
const SAFE_OP_ID_RE = /[^A-Za-z0-9_-]/g
const fail = (code: string, message = code): Error & { code: string } => Object.assign(new Error(message), { code })
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
const validOwner = (owner: VoiceOwner | undefined): owner is VoiceOwner =>
  Boolean(owner && validId(owner.namespaceId) && validId(owner.sessionId))
const json = (value: unknown): string => JSON.stringify(value ?? null)

function wavHeader(
  dataBytes: number,
  { sampleRate, channels, bitsPerSample = 16 }: { sampleRate: number; channels: number; bitsPerSample?: number },
): Buffer {
  if (!Number.isSafeInteger(dataBytes) || dataBytes < 0 || dataBytes > 0xffffffff - 36) {
    throw fail('VOICE_AUDIO_TOO_LARGE')
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataBytes, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE((sampleRate * channels * bitsPerSample) / 8, 28)
  header.writeUInt16LE((channels * bitsPerSample) / 8, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataBytes, 40)
  return header
}

function formatWav(bytes: Buffer): VoiceStoredFormat {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_AUDIO_BYTES) throw fail('TTS_INVALID_AUDIO')
  let info: { sampleRate: number; channels: number | null; sampleCount: number }
  try {
    info = inspectPcm16Wav(bytes, { maxBytes: MAX_AUDIO_BYTES, maxSeconds: 300 })
  } catch {
    throw fail('TTS_INVALID_AUDIO')
  }
  if (info.channels === null) throw fail('TTS_INVALID_AUDIO')
  return {
    container: 'wav',
    codec: 'pcm_s16le',
    sampleRate: info.sampleRate,
    channels: info.channels,
    bitsPerSample: 16,
    mimeType: 'audio/wav',
    durationMs: Math.ceil((info.sampleCount * 1000) / info.sampleRate),
  }
}

export interface VoicePreviewSummary {
  audioId: string
  format: VoiceStoredFormat
  durationMs: number
  bytes: number
  sha256: string
  createdAt: number
}

export interface VoiceAudioSummary extends VoicePreviewSummary {
  source: VoiceSource
  voiceId: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function decodeStoredFormat(raw: SQLOutputValue | undefined): VoiceStoredFormat {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    throw fail('VOICE_AUDIO_CORRUPT')
  }
  if (
    !isRecord(parsed) ||
    parsed.container !== 'wav' ||
    parsed.codec !== 'pcm_s16le' ||
    typeof parsed.sampleRate !== 'number' || !Number.isFinite(parsed.sampleRate) ||
    (parsed.channels !== 1 && parsed.channels !== 2) ||
    parsed.bitsPerSample !== 16 ||
    parsed.mimeType !== 'audio/wav' ||
    typeof parsed.durationMs !== 'number' || !Number.isFinite(parsed.durationMs)
  ) {
    throw fail('VOICE_AUDIO_CORRUPT')
  }
  return {
    container: 'wav',
    codec: 'pcm_s16le',
    sampleRate: parsed.sampleRate,
    channels: parsed.channels,
    bitsPerSample: 16,
    mimeType: 'audio/wav',
    durationMs: parsed.durationMs,
  }
}

function isValidSeqList(items: readonly unknown[]): boolean {
  return items.length <= 200 && items.every((seq) => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)
}

function rowToSummary(row: SqlRow | undefined): VoiceAudioSummary | null {
  if (!row) return null
  return {
    audioId: String(row.audio_id),
    source: { sessionId: String(row.session_id), seq: Number(row.source_seq) },
    voiceId: String(row.voice_id),
    format: decodeStoredFormat(row.format_json),
    durationMs: Number(row.duration_ms),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    createdAt: Number(row.created_at),
  }
}

function previewSummary(row: SqlRow | undefined): VoicePreviewSummary | null {
  if (!row) return null
  return {
    audioId: String(row.audio_id),
    format: decodeStoredFormat(row.format_json),
    durationMs: Number(row.duration_ms),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    createdAt: Number(row.created_at),
  }
}

function placeholders(count: number): string {
  return count === 1 ? '?' : '?,' .repeat(count - 1) + '?'
}

/** One-file voice index and atomic WAV publisher. Never stores transcript bodies. */
export function createVoiceRepository({
  root,
  dbPath = join(root, 'index.sqlite'),
  DatabaseSync: SqliteDatabaseSync,
  now = Date.now,
  maxBytes = 512 * 1024 * 1024,
  maxFiles = 2000,
  retentionMs = 30 * 24 * 60 * 60 * 1000,
}: CreateVoiceRepositoryOptions) {
  if (typeof root !== 'string' || !root) throw new TypeError('voice repository root is required')
  if (typeof SqliteDatabaseSync !== 'function') throw new TypeError('SQLite DatabaseSync adapter required')
  const base = resolve(root)
  const audioDir = join(base, 'audio')
  const tmpDir = join(base, 'tmp')
  const previewDir = join(base, 'preview')
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new SqliteDatabaseSync(dbPath)
  let closed = false
  const assertOpen = (): void => {
    if (closed) throw fail('VOICE_STORE_CLOSED')
  }
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS voice_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS label_rules(request_id TEXT NOT NULL,namespace_id TEXT NOT NULL,session_id TEXT NOT NULL,payload_json TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(request_id,namespace_id,session_id));
      CREATE TABLE IF NOT EXISTS reply_audio(audio_id TEXT PRIMARY KEY,namespace_id TEXT NOT NULL,session_id TEXT NOT NULL,source_seq INTEGER NOT NULL,text_digest TEXT NOT NULL,voice_id TEXT NOT NULL,relative_path TEXT NOT NULL,format_json TEXT NOT NULL,duration_ms INTEGER NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,UNIQUE(namespace_id,session_id,source_seq));
      CREATE INDEX IF NOT EXISTS reply_audio_owner ON reply_audio(namespace_id,session_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS preview_audio(cache_key TEXT PRIMARY KEY,audio_id TEXT NOT NULL UNIQUE,relative_path TEXT NOT NULL,format_json TEXT NOT NULL,duration_ms INTEGER NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL);`)
  } catch (error) {
    db.close()
    throw error
  }

  const stmt = {
    upsertRule: db.prepare(`INSERT INTO label_rules(request_id,namespace_id,session_id,payload_json,created_at) VALUES(?,?,?,?,?) ON CONFLICT(request_id,namespace_id,session_id) DO UPDATE SET payload_json=excluded.payload_json`),
    getRule: db.prepare('SELECT payload_json FROM label_rules WHERE request_id=? AND namespace_id=? AND session_id=?'),
    deleteExpiredRules: db.prepare('DELETE FROM label_rules WHERE created_at<?'),
    getReplyBySource: db.prepare('SELECT * FROM reply_audio WHERE namespace_id=? AND session_id=? AND source_seq=?'),
    getReplyIdBySource: db.prepare('SELECT audio_id,relative_path FROM reply_audio WHERE namespace_id=? AND session_id=? AND source_seq=?'),
    getReplyById: db.prepare('SELECT audio_id,relative_path,bytes,sha256,source_seq,expires_at FROM reply_audio WHERE audio_id=? AND namespace_id=? AND session_id=?'),
    insertReply: db.prepare('INSERT INTO reply_audio(audio_id,namespace_id,session_id,source_seq,text_digest,voice_id,relative_path,format_json,duration_ms,bytes,sha256,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'),
    deleteReply: db.prepare('DELETE FROM reply_audio WHERE audio_id=?'),
    listReplyForCleanup: db.prepare('SELECT audio_id,relative_path,bytes,expires_at FROM reply_audio ORDER BY created_at ASC'),
    getPreview: db.prepare('SELECT audio_id,format_json,duration_ms,bytes,sha256,created_at,expires_at FROM preview_audio WHERE cache_key=?'),
    getPreviewForRead: db.prepare('SELECT audio_id,relative_path,bytes,sha256,format_json FROM preview_audio WHERE cache_key=? AND expires_at>?'),
    getPreviewPath: db.prepare('SELECT relative_path FROM preview_audio WHERE cache_key=?'),
    insertPreview: db.prepare('INSERT INTO preview_audio(cache_key,audio_id,relative_path,format_json,duration_ms,bytes,sha256,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)'),
    deletePreview: db.prepare('DELETE FROM preview_audio WHERE cache_key=?'),
    listPreviewForCleanup: db.prepare('SELECT cache_key,audio_id,relative_path,bytes,expires_at FROM preview_audio ORDER BY created_at ASC'),
  }
  const listAudioStmts = new Map<number, ReturnType<DatabaseSync['prepare']>>()

  const safeRelative = (value: unknown): string => {
    if (typeof value !== 'string' || !value || value.includes('\0')) throw fail('VOICE_AUDIO_NOT_FOUND')
    const absolute = resolve(base, value)
    const rel = relative(base, absolute)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || resolve(base, rel) !== absolute) {
      throw fail('VOICE_AUDIO_NOT_FOUND')
    }
    return absolute
  }

  const removeStoredFile = (value: unknown): void => {
    try { unlinkSync(safeRelative(value)) } catch {}
  }

  const removeExpired = (row: SqlRow | undefined): boolean => {
    if (!row || Number(row.expires_at) > now()) return false
    stmt.deleteReply.run(row.audio_id)
    removeStoredFile(row.relative_path)
    return true
  }

  function saveLabelRule({ requestId, owner, rule }: { requestId: string; owner: VoiceOwner; rule: unknown }): boolean {
    assertOpen()
    if (!validId(requestId) || !validOwner(owner) || !rule || typeof rule !== 'object') {
      throw fail('VOICE_RULE_INVALID')
    }
    stmt.upsertRule.run(requestId, owner.namespaceId, owner.sessionId, json(rule), now())
    return true
  }

  function getLabelRule({ requestId, owner }: { requestId: string; owner: VoiceOwner }): unknown {
    assertOpen()
    if (!validId(requestId) || !validOwner(owner)) return null
    const row = stmt.getRule.get(requestId, owner.namespaceId, owner.sessionId)
    if (!row) return null
    const parsed: unknown = JSON.parse(String(row.payload_json))
    return parsed
  }

  function getAudioForSource({ owner, source }: { owner: VoiceOwner; source?: VoiceSource }): VoiceAudioSummary | null {
    assertOpen()
    if (!validOwner(owner) || !validId(source?.sessionId) || !Number.isSafeInteger(source.seq) || source.sessionId !== owner.sessionId) {
      return null
    }
    const row = stmt.getReplyBySource.get(owner.namespaceId, source.sessionId, source.seq)
    if (!row || removeExpired(row)) return null
    return rowToSummary(row)
  }

  async function cleanup(): Promise<void> {
    assertOpen()
    const currentNow = now()
    const cutoff = currentNow - retentionMs
    const rows = stmt.listReplyForCleanup.all()
    let bytes = 0
    for (const row of rows) bytes += Number(row.bytes)
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]
      if (!row) break
      if (rows.length - index <= maxFiles && bytes <= maxBytes && Number(row.expires_at) > currentNow) break
      stmt.deleteReply.run(row.audio_id)
      bytes -= Number(row.bytes)
      await rm(safeRelative(row.relative_path), { force: true })
    }
    stmt.deleteExpiredRules.run(cutoff)
    const previewRows = stmt.listPreviewForCleanup.all()
    let previewBytes = 0
    for (const row of previewRows) previewBytes += Number(row.bytes)
    for (const row of previewRows) {
      if (Number(row.expires_at) > currentNow && previewBytes <= MAX_PREVIEW_BYTES) break
      stmt.deletePreview.run(row.cache_key)
      previewBytes -= Number(row.bytes)
      await rm(safeRelative(row.relative_path), { force: true })
    }
    const emptyEntries: string[] = []
    const tmpEntries = await readdir(tmpDir).catch(() => emptyEntries)
    for (const entry of tmpEntries) {
      const path = join(tmpDir, entry)
      const info = await stat(path).catch(() => null)
      if (info && info.mtimeMs < currentNow - 24 * 60 * 60 * 1000) await rm(path, { force: true })
    }
  }

  async function beginAudio({
    owner,
    source,
    textDigest,
    voiceId,
    format,
    operationId,
  }: {
    owner: VoiceOwner
    source: VoiceSource
    textDigest: string
    voiceId: string
    format: VoiceAudioFormatInput
    operationId?: string
  }) {
    assertOpen()
    if (
      !validOwner(owner) ||
      source?.sessionId !== owner.sessionId ||
      !Number.isSafeInteger(source?.seq) ||
      source.seq < 0 ||
      !HEX64_RE.test(textDigest || '') ||
      !validId(voiceId)
    ) {
      throw fail('VOICE_SOURCE_INVALID')
    }
    if (
      !format ||
      (format.codec !== 'pcm_s16le' && format.codec !== 'wav') ||
      (format.channels !== 1 && format.channels !== 2) ||
      format.sampleRate < 8000 ||
      format.sampleRate > 48000
    ) {
      throw fail('TTS_FORMAT_UNSUPPORTED')
    }
    await Promise.all([
      mkdir(audioDir, { recursive: true }),
      mkdir(tmpDir, { recursive: true }),
      mkdir(previewDir, { recursive: true }),
    ])
    const tempPath = join(tmpDir, `${String(operationId || randomUUID()).replace(SAFE_OP_ID_RE, '')}.part`)
    const file = await open(tempPath, 'wx', 0o600)
    if (format.codec === 'pcm_s16le') await file.write(wavHeader(0, format), 0, 44, 0)
    let dataBytes = 0
    let done = false
    return {
      async append(value: Buffer | Uint8Array | string): Promise<void> {
        if (done) throw fail('VOICE_OPERATION_CLOSED')
        const chunk = Buffer.from(value)
        if (!chunk.length || dataBytes + chunk.length > maxBytes || dataBytes + chunk.length > MAX_AUDIO_BYTES) {
          throw fail('TTS_LIMIT_EXCEEDED')
        }
        if (format.codec === 'pcm_s16le' && chunk.length % (format.channels * 2) !== 0) {
          throw fail('TTS_INVALID_AUDIO')
        }
        dataBytes += chunk.length
        const position = format.codec === 'pcm_s16le' ? 44 + dataBytes - chunk.length : dataBytes - chunk.length
        await file.write(chunk, 0, chunk.length, position)
      },
      async commit() {
        if (done) throw fail('VOICE_OPERATION_CLOSED')
        let movedPath: string | null = null
        try {
          if (!dataBytes) throw fail('TTS_EMPTY_AUDIO')
          if (format.codec === 'pcm_s16le') await file.write(wavHeader(dataBytes, format), 0, 44, 0)
          await file.sync()
          await file.close()
          const audioId = randomUUID()
          const rel = join('audio', audioId.slice(0, 2), `${audioId}.wav`)
          const finalPath = safeRelative(rel)
          await mkdir(dirname(finalPath), { recursive: true })
          const bytes = await readFile(tempPath)
          const storedFormat = formatWav(bytes)
          if (storedFormat.sampleRate !== format.sampleRate || storedFormat.channels !== format.channels) {
            throw fail('TTS_INVALID_AUDIO')
          }
          const digestValue = createHash('sha256').update(bytes).digest('hex')
          const createdAt = now()
          const expiresAt = createdAt + retentionMs
          const existing = getAudioForSource({ owner, source })
          if (existing) {
            done = true
            await rm(tempPath, { force: true })
            return { duplicate: true, audio: existing }
          }
          await rename(tempPath, finalPath)
          movedPath = finalPath
          stmt.insertReply.run(
            audioId, owner.namespaceId, owner.sessionId, source.seq, textDigest, voiceId,
            rel, json(storedFormat), storedFormat.durationMs, bytes.length, digestValue, createdAt, expiresAt,
          )
          movedPath = null
          done = true
          await cleanup()
          return {
            duplicate: false,
            audio: {
              audioId,
              source,
              voiceId,
              format: storedFormat,
              durationMs: storedFormat.durationMs,
              bytes: bytes.length,
              sha256: digestValue,
              createdAt,
            },
          }
        } catch (error) {
          done = true
          await file.close().catch(() => {})
          if (movedPath) await rm(movedPath, { force: true })
          await rm(tempPath, { force: true })
          throw error
        }
      },
      async abort(): Promise<void> {
        if (done) return
        done = true
        await file.close().catch(() => {})
        await rm(tempPath, { force: true })
      },
    }
  }

  function listAudio({ owner, sessionId, seqs = [] }: { owner: VoiceOwner; sessionId: string; seqs?: readonly number[] }): VoiceAudioSummary[] {
    assertOpen()
    if (
      !validOwner(owner) ||
      sessionId !== owner.sessionId ||
      !Array.isArray(seqs) ||
      !isValidSeqList(seqs)
    ) {
      throw fail('VOICE_SCOPE_DENIED')
    }
    if (!seqs.length) return []
    let query = listAudioStmts.get(seqs.length)
    if (!query) {
      query = db.prepare(`SELECT * FROM reply_audio WHERE namespace_id=? AND session_id=? AND source_seq IN (${placeholders(seqs.length)})`)
      listAudioStmts.set(seqs.length, query)
    }
    const rows = query.all(owner.namespaceId, owner.sessionId, ...seqs)
    const result: VoiceAudioSummary[] = []
    for (const row of rows) {
      if (removeExpired(row)) continue
      const summary = rowToSummary(row)
      if (summary) result.push(summary)
    }
    return result
  }

  async function readAudio({ audioId, owner, sessionId }: { audioId: string; owner: VoiceOwner; sessionId: string }) {
    assertOpen()
    if (!validOwner(owner) || sessionId !== owner.sessionId || !validId(audioId)) {
      throw fail('VOICE_SCOPE_DENIED')
    }
    const row = stmt.getReplyById.get(audioId, owner.namespaceId, owner.sessionId)
    if (!row || removeExpired(row)) throw fail('VOICE_AUDIO_NOT_FOUND')
    const path = safeRelative(row.relative_path)
    const file = await open(path, 'r')
    const statInfo = await file.stat()
    if (statInfo.size !== Number(row.bytes)) {
      await file.close()
      throw fail('VOICE_AUDIO_CORRUPT')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(fail('VOICE_AUDIO_READ_TIMEOUT')), 30000)
    let closedFile = false
    return {
      file,
      bytes: Number(row.bytes),
      sha256: String(row.sha256),
      source: { sessionId, seq: Number(row.source_seq) },
      signal: controller.signal,
      cancel(reason: unknown = fail('VOICE_AUDIO_READ_CANCELLED')): void {
        if (!controller.signal.aborted) controller.abort(reason)
      },
      async close(): Promise<void> {
        if (closedFile) return
        closedFile = true
        clearTimeout(timer)
        await file.close().catch(() => {})
      },
    }
  }

  async function invalidateSource({ owner, source }: { owner: VoiceOwner; source: VoiceSource }): Promise<boolean> {
    assertOpen()
    if (!validOwner(owner) || source?.sessionId !== owner.sessionId || !Number.isSafeInteger(source.seq)) {
      throw fail('VOICE_SCOPE_DENIED')
    }
    const row = stmt.getReplyIdBySource.get(owner.namespaceId, owner.sessionId, source.seq)
    if (!row) return false
    stmt.deleteReply.run(row.audio_id)
    await rm(safeRelative(row.relative_path), { force: true })
    return true
  }

  function getPreview({ cacheKey }: { cacheKey: string }): VoicePreviewSummary | null {
    assertOpen()
    if (typeof cacheKey !== 'string' || !HEX64_RE.test(cacheKey)) return null
    const row = stmt.getPreview.get(cacheKey)
    if (!row || Number(row.expires_at) <= now()) return null
    return previewSummary(row)
  }

  async function storePreview({
    cacheKey,
    bytes,
    format,
  }: { cacheKey: string; bytes: Buffer; format?: { sampleRate: number; channels: number } }) {
    assertOpen()
    if (typeof cacheKey !== 'string' || !HEX64_RE.test(cacheKey) || !Buffer.isBuffer(bytes) || bytes.length < 44 || bytes.length > MAX_AUDIO_BYTES) {
      throw fail('VOICE_PREVIEW_INVALID')
    }
    let parsed: VoiceStoredFormat
    try {
      parsed = formatWav(bytes)
    } catch {
      throw fail('VOICE_PREVIEW_INVALID')
    }
    if (format && (parsed.sampleRate !== format.sampleRate || parsed.channels !== format.channels)) {
      throw fail('VOICE_PREVIEW_INVALID')
    }
    const existing = getPreview({ cacheKey })
    if (existing) return { duplicate: true, audio: existing }
    await Promise.all([mkdir(previewDir, { recursive: true }), mkdir(tmpDir, { recursive: true })])
    const audioId = randomUUID()
    const rel = join('preview', `${audioId}.wav`)
    const finalPath = safeRelative(rel)
    const tempPath = join(tmpDir, `${audioId}.preview.part`)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const createdAt = now()
    let renamed = false
    try {
      const file = await open(tempPath, 'wx', 0o600)
      try {
        await file.writeFile(bytes)
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(tempPath, finalPath)
      renamed = true
      try {
        stmt.insertPreview.run(
          cacheKey, audioId, rel, json(parsed), parsed.durationMs, bytes.length, sha256,
          createdAt, createdAt + 24 * 60 * 60 * 1000,
        )
      } catch (error) {
        await rm(finalPath, { force: true })
        throw error
      }
      await cleanup()
      return {
        duplicate: false,
        audio: { audioId, format: parsed, durationMs: parsed.durationMs, bytes: bytes.length, sha256, createdAt },
      }
    } catch (error) {
      if (!renamed) await rm(tempPath, { force: true })
      throw error
    }
  }

  async function readPreview({ cacheKey }: { cacheKey: string }) {
    assertOpen()
    if (typeof cacheKey !== 'string' || !HEX64_RE.test(cacheKey)) throw fail('VOICE_AUDIO_NOT_FOUND')
    const row = stmt.getPreviewForRead.get(cacheKey, now())
    if (!row) throw fail('VOICE_AUDIO_NOT_FOUND')
    const file = await open(safeRelative(row.relative_path), 'r')
    const info = await file.stat()
    if (info.size !== Number(row.bytes) || info.size > MAX_AUDIO_BYTES) {
      await file.close()
      throw fail('VOICE_AUDIO_CORRUPT')
    }
    return {
      file,
      bytes: Number(row.bytes),
      sha256: String(row.sha256),
      format: decodeStoredFormat(row.format_json),
      audioId: String(row.audio_id),
      async close(): Promise<void> {
        await file.close()
      },
    }
  }

  async function invalidatePreview({ cacheKey }: { cacheKey: string }): Promise<boolean> {
    assertOpen()
    const row = stmt.getPreviewPath.get(cacheKey)
    if (!row) return false
    stmt.deletePreview.run(cacheKey)
    await rm(safeRelative(row.relative_path), { force: true })
    return true
  }

  function close(): void {
    if (closed) return
    closed = true
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
  }

  return {
    saveLabelRule,
    getLabelRule,
    beginAudio,
    getAudioForSource,
    listAudio,
    readAudio,
    invalidateSource,
    storePreview,
    getPreview,
    readPreview,
    invalidatePreview,
    cleanup,
    close,
  }
}

export { formatWav as inspectVoiceWav, wavHeader as createVoiceWavHeader }
