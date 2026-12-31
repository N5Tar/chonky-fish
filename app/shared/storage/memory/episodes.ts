import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EPISODES as spec } from '../../../../core/contracts/spec.ts'
import {
  compatibleOrigin, createEpisode, dropEpisodeReferences, episodeEvidence, isEpisodeId,
  requireEpisode, reviseEpisode, validateEpisode,
} from '../../../../core/modules/memory/episodes.ts'
import type {
  EpisodeDoc,
  EpisodeError,
  EpisodeEvidence,
  EpisodeInput,
  EpisodeLinkStatus,
  EpisodeRevisionChange,
} from '../../../../core/modules/memory/types.ts'
import { episodePaths } from '../../resources/episodes.ts'
import { inspectPrivateDirectory, inspectPrivateFile, inspectPrivateFileStat, verifyPrivatePaths, readPrivateFile } from '../../platform/private-fs.ts'

export interface EpisodeStorageResources {
  readonly paths: { readonly home: string }
  readonly work?: boolean
}

export interface EpisodeStorePaths {
  readonly base: string
  readonly root: string
  readonly records: string
  readonly index: string
  readonly control: string
  readonly temporary: string
}

interface EpisodeRenaming {
  readonly id: string
  readonly from: string
}

interface EpisodeState {
  generation: string
  pending: string | null
  through?: string | null
  renaming?: EpisodeRenaming
}

export type EpisodeStoreChange =
  | { readonly type: 'forget' }
  | { readonly type: 'confirm'; readonly basis: string; readonly prior: string; readonly priorRevision: number; readonly quote?: string }
  | Exclude<EpisodeRevisionChange, { type: 'confirm' }>

export interface EpisodeStoreResult<T = void> {
  readonly generation: string
  readonly through: string | undefined | null
  readonly records: EpisodeEvidence[]
  readonly value: T
}

export interface EpisodeAuditEntry {
  readonly status: EpisodeLinkStatus
  readonly quote: string
}

export interface EpisodeCollectionRow {
  readonly ownerId: string
  readonly generation: string
  readonly record: EpisodeEvidence
}

export interface EpisodeStore {
  snapshot(): EpisodeStoreResult<void>
  clear(): EpisodeStoreResult<void>
  audit(key: string, revision?: number): EpisodeAuditEntry[]
  form(generation: string, through: string | null, inputs: readonly EpisodeInput[], expectedThrough?: string | null): EpisodeStoreResult<string[]>
  change(generation: string, key: string, revision: number, change: EpisodeStoreChange): EpisodeStoreResult<void>
}

interface ReadRecordRow {
  readonly doc: EpisodeDoc
  readonly target: string
}

interface StoredFileRow extends ReadRecordRow {
  readonly path: string
}

interface EpisodeIndexRow {
  readonly id: string
  readonly revision: number
  readonly sourceId: string
  readonly prior: string | null
}

type VerifiedPathsMap = ReturnType<typeof verifyPrivatePaths>

const id = (): string => randomUUID().replaceAll('-', '')
const exists = (path: string): boolean => !!lstatSync(path, { throwIfNoEntry: false })
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

function parseEpisodeState(raw: string): EpisodeState | null {
  const value: unknown = JSON.parse(raw)
  if (!isRecord(value) || typeof value.generation !== 'string') return null
  if (value.pending !== null && typeof value.pending !== 'string') return null
  const state: EpisodeState = { generation: value.generation, pending: value.pending }
  if (value.through === null || typeof value.through === 'string') state.through = value.through
  if (isRecord(value.renaming) && typeof value.renaming.id === 'string' && typeof value.renaming.from === 'string') {
    state.renaming = { id: value.renaming.id, from: value.renaming.from }
  }
  return state
}

function isIndexRow(row: Record<string, unknown>): row is Record<string, unknown> & EpisodeIndexRow {
  return typeof row.id === 'string' && typeof row.revision === 'number' && typeof row.sourceId === 'string'
    && (row.prior === null || typeof row.prior === 'string')
}

function requirePrivateFileStat(path: string) {
  const stat = inspectPrivateFileStat(path)
  requireEpisode(stat)
  return stat
}

// A case-only title correction can resolve to the same file on a case-insensitive volume.
function canRename(from: string, to: string): boolean {
  if (from === to || !exists(to)) return true
  const original = requirePrivateFileStat(from), target = requirePrivateFileStat(to)
  return original.dev === target.dev && original.ino === target.ino
}

const encode = ({ body, ...meta }: EpisodeDoc): string => '---\n' + JSON.stringify(meta) + '\n---\n' + body + '\n'

function nameOf(doc: Pick<EpisodeDoc, 'id' | 'action' | 'topic'>): string {
  const title = (value: string) => Array.from(value.replace(/[^\p{L}\p{N}]+/gu, '-')).slice(0, spec.titleChars).join('')
  return [title(doc.action), title(doc.topic), doc.id.slice(0, spec.shortId)].join('-') + spec.extension
}

// A matching name is only a candidate. A dated note can have the same shape.
const titlePart = String.raw`[\p{L}\p{N}-]{1,${spec.titleChars}}`
const recordStem = new RegExp(`^${titlePart}-${titlePart}-[0-9a-f]{${spec.shortId}}$`, 'u')
function recordFiles(directory: string): string[] {
  return readdirSync(directory)
    .filter(name => {
      if (!name.endsWith(spec.extension)) return false
      const stem = name.slice(0, -spec.extension.length)
      return recordStem.test(stem) || recordStem.test(stem.normalize('NFC'))
    })
    .map(name => join(directory, name))
}

function validateOrigin(doc: EpisodeDoc, docs: Map<string, EpisodeDoc>): void {
  const visited = new Set<string>()
  for (let next: EpisodeDoc | undefined = doc; next; next = next.link.prior ? docs.get(next.link.prior) : undefined) {
    requireEpisode(!visited.has(next.id), 'CYCLIC_ORIGIN')
    visited.add(next.id)
    for (const link of [next.link, ...next.history]) {
      if (link.prior) requireEpisode(compatibleOrigin(next, docs.get(link.prior)), 'INVALID_ORIGIN')
    }
    if (next.link.status !== 'active') break
  }
}

// Loaded records may refer to a missing or invalid origin. Exclude the entire
// dependent chain without rewriting it. New link operations still fail strictly.
function validateOrigins(docs: Map<string, EpisodeDoc>, isolate = false): EpisodeDoc[] {
  const invalid: EpisodeDoc[] = []
  let previousSize: number
  do {
    previousSize = docs.size
    for (const doc of docs.values()) {
      try { validateOrigin(doc, docs) }
      catch (error) {
        const code = errorCode(error)
        if (!isolate || (code !== 'INVALID_ORIGIN' && code !== 'CYCLIC_ORIGIN')) throw error
        docs.delete(doc.id)
        invalid.push(doc)
      }
    }
  } while (docs.size !== previousSize)
  return invalid
}

// The Windows ACL verifier transmits a JSON list in an environment variable.
// Bound each batch by its serialized size, including escaped path separators.
function verifyRecords(files: readonly string[], isolate = false): VerifiedPathsMap {
  const approved: NonNullable<VerifiedPathsMap> = new Map()
  let batch: string[] = [], size = 0
  function verify(group: string[]): void {
    try {
      for (const [path, stat] of verifyPrivatePaths(group) ?? []) approved.set(path, stat)
    } catch (error) {
      if (!isolate) throw error
      // Split only a failing batch. An unapproved path cannot be opened.
      if (group.length === 1) return
      const middle = Math.floor(group.length / 2)
      verify(group.slice(0, middle))
      verify(group.slice(middle))
    }
  }
  function flush(): void {
    if (!batch.length) return
    verify(batch)
    batch = []
    size = 0
  }
  for (const path of files) {
    const cost = JSON.stringify(path).length + 1
    if (size + cost > spec.aclBatchChars) flush()
    batch.push(path)
    size += cost
  }
  flush()
  return approved
}

// Only previously verified files may be cleared after their contents become
// unreadable. A new file at the same path must establish ownership again.
function fileOwnership(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS episodeFiles(token TEXT PRIMARY KEY)')
  const known = new Set<string>()
  for (const row of db.prepare('SELECT token FROM episodeFiles').all()) {
    if (typeof row.token === 'string') known.add(row.token)
  }
  function token(path: string): string {
    const { dev, ino, birthtimeMs } = requirePrivateFileStat(path)
    return createHash('sha256').update(JSON.stringify([basename(path).normalize('NFC'), dev, ino, birthtimeMs])).digest('hex')
  }
  return {
    has: (path: string): boolean => known.has(token(path)),
    reconcile(paths: readonly string[]): void {
      const add = db.prepare('INSERT INTO episodeFiles VALUES (?)')
      for (const path of paths) {
        const key = token(path)
        if (!known.delete(key)) add.run(key)
      }
      const remove = db.prepare('DELETE FROM episodeFiles WHERE token=?')
      for (const key of known) remove.run(key)
    },
  }
}

function readRecord(
  paths: EpisodeStorePaths,
  path: string,
  acl: VerifiedPathsMap,
  renaming: EpisodeRenaming | undefined,
): ReadRecordRow | undefined {
  const raw = readPrivateFile(path, spec.maxBytes, acl)
  const [, meta, , body] = raw.split('\n')
  const parsed: unknown = JSON.parse(meta)
  requireEpisode(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
  const doc = validateEpisode({ ...parsed, body })
  requireEpisode(raw === encode(doc))
  const target = join(paths.records, nameOf(doc))
  if (path !== target) {
    // Only an interrupted title change can authorize a different name. A copy
    // sharing the short ID must not bring back a forgotten record.
    const from = basename(path).normalize('NFC')
    if (from !== basename(target).normalize('NFC') &&
        !(renaming?.id === doc.id && renaming.from === from)) return
    requireEpisode(canRename(path, target), 'EPISODE_RENAME_CONFLICT')
  }
  return { doc, target }
}

function readRecords(
  paths: EpisodeStorePaths,
  files: readonly string[],
  acl: VerifiedPathsMap,
  { ownership, isolate, renaming }: {
    readonly ownership?: ReturnType<typeof fileOwnership>
    readonly isolate?: boolean
    readonly renaming?: EpisodeRenaming
  },
): { docs: Map<string, EpisodeDoc>; sources: Set<string>; damaged: string[] } {
  const docs = new Map<string, EpisodeDoc>(), damaged: string[] = [], rows: StoredFileRow[] = []
  const ids = new Map<string, number>(), sources = new Map<string, number>()
  for (const path of files) {
    let row: ReadRecordRow | undefined
    try { row = readRecord(paths, path, acl, renaming) }
    catch (error) {
      // A malformed document must not block unrelated writes. Keep the original
      // until an explicit clear. Permission and I/O failures still stop a writer.
      const code = errorCode(error)
      const malformed = error instanceof SyntaxError || code === 'INVALID_EPISODE' || code === 'PRIVATE_FILE_TOO_LARGE'
      if (malformed) {
        if (ownership?.has(path)) damaged.push(path)
      } else if (!isolate) throw error
      continue
    }
    if (!row) continue
    const { doc } = row
    ids.set(doc.id, (ids.get(doc.id) ?? 0) + 1)
    sources.set(doc.sourceId, (sources.get(doc.sourceId) ?? 0) + 1)
    rows.push({ path, ...row })
  }
  // A conflicting identity has no reliable winner. Retain both originals.
  for (const { path, doc, target } of rows) {
    if ((ids.get(doc.id) ?? 0) > 1 || (sources.get(doc.sourceId) ?? 0) > 1) {
      damaged.push(path)
      continue
    }
    if (ownership && path !== target) renameSync(path, target)
    docs.set(doc.id, doc)
  }
  return { docs, sources: new Set(sources.keys()), damaged }
}

// Read multiple enabled work threads without creating or updating their stores.
// Batch ACL verification across threads to avoid spawning a process per record.
export function readEpisodeCollections(resources: EpisodeStorageResources, owners: readonly string[]): EpisodeCollectionRow[] {
  const sets = owners.filter(isEpisodeId).map(ownerId => ({ ownerId, paths: episodePaths(resources, ownerId) }))
    .filter(({ paths }) => {
      try { return exists(paths.control) } catch { return false }
    })
  if (!sets.length) return []
  // An extraction or correction can replace a snapshot during verification.
  // Re-enumerate once, then exclude only the unreadable streams or records.
  try { return readCollections(sets, false) }
  catch { return readCollections(sets, true) }
}

function readCollections(
  sets: readonly { readonly ownerId: string; readonly paths: EpisodeStorePaths }[],
  isolate: boolean,
): EpisodeCollectionRow[] {
  function collect<T, R>(entries: readonly T[], read: (entry: T) => R[]): R[] {
    return entries.flatMap(entry => {
      try { return read(entry) }
      catch (error) {
        if (!isolate) throw error
        return []
      }
    })
  }
  const permissions = verifyRecords(sets.flatMap(({ paths: p }) => [p.base, p.root, p.records, p.control]), isolate)
  const ready = collect(sets, ({ paths, ownerId }) => {
    for (const dir of [paths.base, paths.root, paths.records]) inspectPrivateDirectory(dir, {}, permissions)
    return [{ ownerId, paths, files: recordFiles(paths.records) }]
  })
  const approved = verifyRecords(ready.flatMap(({ files }) => files), isolate)
  return collect(ready, ({ ownerId, paths, files }) => {
    const state = parseEpisodeState(readPrivateFile(paths.control, spec.maxBytes, permissions))
    if (!state || !isEpisodeId(state.generation) || !(state.pending === null || isEpisodeId(state.pending))) return []
    const { docs } = readRecords(paths, files, approved, { isolate, renaming: state.renaming })
    inspectPrivateFile(paths.control, permissions)
    // A crash after recording a deletion must not hide unrelated records. Read-only
    // clients see the committed deletion even before the next writer finishes it.
    if (state.pending) {
      docs.delete(state.pending)
      for (const doc of docs.values()) docs.set(doc.id, dropEpisodeReferences(doc, state.pending))
    }
    validateOrigins(docs, isolate)
    return [...docs.values()].map(doc => ({
      ownerId, generation: state.generation, record: episodeEvidence(doc, doc.link.prior ? docs.get(doc.link.prior) : undefined),
    }))
  })
}

// Small-store implementation. Reconcile the authoritative files while holding a single writer lock.
// Never serve stale index rows after a partial write, edit or missing file.
export function createEpisodeStore(
  resources: EpisodeStorageResources,
  ownerId: string,
  active: () => boolean = () => true,
): EpisodeStore {
  const paths = episodePaths(resources, ownerId)
  const dirs = [paths.base, paths.root, paths.records]
  for (const dir of dirs) if (!exists(dir)) inspectPrivateDirectory(dir, { create: true })
  const file = (doc: Pick<EpisodeDoc, 'id' | 'action' | 'topic'>): string => join(paths.records, nameOf(doc))
  function replace(path: string, text: string): void {
    requireEpisode(Buffer.byteLength(text) <= spec.maxBytes)
    writeFileSync(paths.temporary, text, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(paths.temporary, path)
  }

  function access<T>(operation: (ctx: {
    readonly state: EpisodeState
    readonly docs: Map<string, EpisodeDoc>
    readonly sources: Set<string>
    readonly damaged: string[]
    put(doc: EpisodeDoc): void
    forget(key: string): void
  }) => T): EpisodeStoreResult<T> {
    const sqlite = ['', '-wal', '-shm', '-journal'].map(suffix => paths.index + suffix).filter(exists)
    const permissions = verifyPrivatePaths([...dirs, ...sqlite])
    for (const dir of dirs) inspectPrivateDirectory(dir, {}, permissions)
    for (const path of sqlite) inspectPrivateFile(path, permissions)
    if (!exists(paths.index)) writeFileSync(paths.index, '', { flag: 'wx', mode: 0o600 })
    const db = new DatabaseSync(paths.index)
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA busy_timeout=' + spec.busyMs + '; BEGIN IMMEDIATE')
      if (exists(paths.temporary)) {
        inspectPrivateFileStat(paths.temporary)
        unlinkSync(paths.temporary)
      }
      const files = recordFiles(paths.records)
      const hasState = exists(paths.control)
      const acl = verifyRecords([...files, ...(hasState ? [paths.control] : []), paths.records])
      inspectPrivateDirectory(paths.records, {}, acl)
      const read = (path: string): string => readPrivateFile(path, spec.maxBytes, acl)
      const parsedState = hasState ? parseEpisodeState(read(paths.control)) : { generation: id(), pending: null }
      requireEpisode(parsedState && isEpisodeId(parsedState.generation) && (parsedState.pending === null || isEpisodeId(parsedState.pending)))
      const state: EpisodeState = parsedState
      const ownership = fileOwnership(db)
      const { docs, sources, damaged } = readRecords(paths, files, acl, { ownership, renaming: state.renaming })
      requireEpisode(hasState || (!docs.size && !damaged.length), 'MISSING_EPISODE_STATE')
      const saveState = () => replace(paths.control, JSON.stringify(state))
      function finishRename(): void {
        delete state.renaming
        saveState()
      }
      if (!hasState || state.renaming) finishRename()
      function put(doc: EpisodeDoc): void {
        const prev = docs.get(doc.id)
        docs.set(doc.id, doc)
        validateOrigins(docs)
        const current = file(prev || doc), next = file(doc)
        requireEpisode(canRename(current, next))
        if (current !== next) {
          state.renaming = { id: doc.id, from: basename(current).normalize('NFC') }
          saveState()
        }
        replace(current, encode(doc))
        if (current !== next) {
          renameSync(current, next)
          finishRename()
        }
      }
      function finishForget(): void {
        // Recovery may have several pending references to an already deleted
        // file. Dropping links never changes the title or introduces new links.
        const pending = state.pending
        if (!pending) return
        for (const doc of docs.values()) {
          const next = dropEpisodeReferences(doc, pending)
          if (next === doc) continue
          replace(file(doc), encode(next))
          docs.set(doc.id, next)
        }
        const forgotten = docs.get(pending)
        if (forgotten) unlinkSync(file(forgotten))
        docs.delete(pending)
      }
      if (state.pending) finishForget()
      for (const doc of validateOrigins(docs, true)) damaged.push(file(doc))
      requireEpisode(active(), 'EPISODE_DISABLED')
      const value = operation({ state, docs, sources, damaged, put, forget(key) {
        state.generation = id()
        state.pending = key
        saveState()
        finishForget()
      } })
      ownership.reconcile([...Array.from(docs.values(), file), ...damaged])
      db.exec('CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY, revision INTEGER, sourceId TEXT UNIQUE, prior TEXT)')
      const remove = db.prepare('DELETE FROM episodes WHERE id=?')
      const indexed = new Set<string>()
      for (const row of db.prepare('SELECT * FROM episodes').all()) {
        if (!isIndexRow(row)) {
          if (typeof row.id === 'string') remove.run(row.id)
          continue
        }
        const doc = docs.get(row.id)
        if (doc && doc.revision === row.revision && doc.sourceId === row.sourceId &&
            (doc.link.status === 'active' ? doc.link.prior : null) === row.prior) indexed.add(row.id)
        else remove.run(row.id)
      }
      const insert = db.prepare('INSERT INTO episodes VALUES (?,?,?,?)')
      for (const doc of docs.values()) {
        if (!indexed.has(doc.id)) insert.run(doc.id, doc.revision, doc.sourceId, doc.link.status === 'active' ? doc.link.prior : null)
      }
      const records: EpisodeEvidence[] = []
      for (const row of db.prepare('SELECT id, prior FROM episodes ORDER BY id').all()) {
        if (typeof row.id !== 'string') continue
        const doc = docs.get(row.id)
        if (!doc) continue
        const prior = typeof row.prior === 'string' ? docs.get(row.prior) : undefined
        records.push(episodeEvidence(doc, prior))
      }
      db.exec('COMMIT')
      if (state.pending) {
        state.pending = null
        saveState()
      }
      return { generation: state.generation, through: state.through, records, value }
    } finally { db.close() }
  }

  return {
    snapshot: () => access(() => {}),
    clear: () => access(({ docs, damaged, forget }) => {
      for (const key of [...docs.keys()]) forget(key)
      for (const path of damaged) {
        inspectPrivateFileStat(path)
        unlinkSync(path)
      }
      damaged.length = 0
    }),
    audit(key, revision) {
      return access(({ docs }) => {
        const doc = docs.get(key)
        requireEpisode(doc && (revision === undefined || doc.revision === revision), 'STALE_EPISODE')
        const evidence: EpisodeAuditEntry[] = []
        for (const link of [doc.link, ...doc.history]) {
          if (!link.prior || !link.quote || !docs.has(link.prior)) break
          evidence.push({ status: link.status, quote: link.quote })
        }
        return evidence
      }).value
    },
    form(generation, through, inputs, expectedThrough) {
      return access(({ state, sources, put }) => {
        requireEpisode(state.generation === generation, 'STALE_EPISODE')
        requireEpisode(through === null || isEpisodeId(through))
        if (through !== null) requireEpisode(state.through === expectedThrough, 'STALE_CURSOR')
        const docs = inputs.map(input => createEpisode(id(), input))
        const written: string[] = []
        for (const doc of docs) {
          if (sources.has(doc.sourceId)) continue
          requireEpisode(!exists(file(doc)))
          put(doc)
          sources.add(doc.sourceId)
          written.push(doc.id)
        }
        if (through !== null) {
          state.through = through
          replace(paths.control, JSON.stringify(state))
        }
        return written
      })
    },
    change(generation, key, revision, change) {
      return access(({ state, docs, put, forget }) => {
        const doc = docs.get(key)
        requireEpisode(state.generation === generation && doc && doc.revision === revision, 'STALE_EPISODE')
        if (change.type === 'forget') return forget(key)
        if (change.type === 'confirm') requireEpisode(docs.get(change.prior)?.revision === change.priorRevision, 'STALE_EPISODE')
        const next = reviseEpisode(doc, change)
        if (next !== doc) put(next)
      })
    },
  }
}
