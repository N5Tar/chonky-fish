import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EPISODES as spec } from '../../../../core/contracts/spec.js'
import {
  compatibleOrigin, createEpisode, dropEpisodeReferences, episodeEvidence, isEpisodeId,
  requireEpisode, reviseEpisode, validateEpisode,
} from '../../../../core/modules/memory/episodes.js'
import { episodePaths } from '../../resources/episodes.js'
import { inspectPrivateDirectory, inspectPrivateFile, inspectPrivateFileStat, verifyPrivatePaths, readPrivateFile } from '../../platform/private-fs.js'

const id = () => randomUUID().replaceAll('-', '')
const exists = path => !!lstatSync(path, { throwIfNoEntry: false })
// A case-only title correction can resolve to the same file on a case-insensitive volume.
function canRename(from, to) {
  if (from === to || !exists(to)) return true
  const original = inspectPrivateFileStat(from), target = inspectPrivateFileStat(to)
  return original.dev === target.dev && original.ino === target.ino
}

const encode = ({ body, ...meta }) => '---\n' + JSON.stringify(meta) + '\n---\n' + body + '\n'

function nameOf(doc) {
  const title = value => Array.from(value.replace(/[^\p{L}\p{N}]+/gu, '-')).slice(0, spec.titleChars).join('')
  return [title(doc.action), title(doc.topic), doc.id.slice(0, spec.shortId)].join('-') + spec.extension
}

// A matching name is only a candidate. A dated note can have the same shape.
const titlePart = String.raw`[\p{L}\p{N}-]{1,${spec.titleChars}}`
const recordStem = new RegExp(`^${titlePart}-${titlePart}-[0-9a-f]{${spec.shortId}}$`, 'u')
function recordFiles(directory) {
  return readdirSync(directory)
    .filter(name => {
      if (!name.endsWith(spec.extension)) return false
      const stem = name.slice(0, -spec.extension.length)
      return recordStem.test(stem) || recordStem.test(stem.normalize('NFC'))
    })
    .map(name => join(directory, name))
}

function validateOrigin(doc, docs) {
  const visited = new Set()
  for (let next = doc; next; next = docs.get(next.link.prior)) {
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
function validateOrigins(docs, isolate = false) {
  const invalid = []
  let previousSize
  do {
    previousSize = docs.size
    for (const doc of docs.values()) {
      try { validateOrigin(doc, docs) }
      catch (error) {
        if (!isolate || !['INVALID_ORIGIN', 'CYCLIC_ORIGIN'].includes(error.code)) throw error
        docs.delete(doc.id)
        invalid.push(doc)
      }
    }
  } while (docs.size !== previousSize)
  return invalid
}

// The Windows ACL verifier transmits a JSON list in an environment variable.
// Bound each batch by its serialized size, including escaped path separators.
function verifyRecords(files, isolate = false) {
  const approved = new Map()
  let batch = [], size = 0
  function verify(group) {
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
  function flush() {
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
function fileOwnership(db) {
  db.exec('CREATE TABLE IF NOT EXISTS episodeFiles(token TEXT PRIMARY KEY)')
  const known = new Set(db.prepare('SELECT token FROM episodeFiles').all().map(row => row.token))
  function token(path) {
    const { dev, ino, birthtimeMs } = inspectPrivateFileStat(path)
    return createHash('sha256').update(JSON.stringify([basename(path).normalize('NFC'), dev, ino, birthtimeMs])).digest('hex')
  }
  return {
    has: path => known.has(token(path)),
    reconcile(paths) {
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

function readRecord(paths, path, acl, renaming) {
  const raw = readPrivateFile(path, spec.maxBytes, acl)
  const [, meta, , body] = raw.split('\n')
  const doc = validateEpisode({ ...JSON.parse(meta), body })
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

function readRecords(paths, files, acl, { ownership, isolate, renaming }) {
  const docs = new Map(), damaged = [], rows = []
  const ids = new Map(), sources = new Map()
  for (const path of files) {
    let row
    try { row = readRecord(paths, path, acl, renaming) }
    catch (error) {
      // A malformed document must not block unrelated writes. Keep the original
      // until an explicit clear. Permission and I/O failures still stop a writer.
      const malformed = error instanceof SyntaxError || error.code === 'INVALID_EPISODE' || error.code === 'PRIVATE_FILE_TOO_LARGE'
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
    if (ids.get(doc.id) > 1 || sources.get(doc.sourceId) > 1) {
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
export function readEpisodeCollections(resources, owners) {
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

function readCollections(sets, isolate) {
  function collect(entries, read) {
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
    return { ownerId, paths, files: recordFiles(paths.records) }
  })
  const approved = verifyRecords(ready.flatMap(({ files }) => files), isolate)
  return collect(ready, ({ ownerId, paths, files }) => {
    const state = JSON.parse(readPrivateFile(paths.control, spec.maxBytes, permissions))
    if (!isEpisodeId(state.generation) || !(state.pending === null || isEpisodeId(state.pending))) return []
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
      ownerId, generation: state.generation, record: episodeEvidence(doc, docs.get(doc.link.prior)),
    }))
  })
}

// Small-store implementation. Reconcile the authoritative files while holding a single writer lock.
// Never serve stale index rows after a partial write, edit or missing file.
export function createEpisodeStore(resources, ownerId, active = () => true) {
  const paths = episodePaths(resources, ownerId)
  const dirs = [paths.base, paths.root, paths.records]
  for (const dir of dirs) if (!exists(dir)) inspectPrivateDirectory(dir, { create: true })
  const file = doc => join(paths.records, nameOf(doc))
  function replace(path, text) {
    requireEpisode(Buffer.byteLength(text) <= spec.maxBytes)
    writeFileSync(paths.temporary, text, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(paths.temporary, path)
  }

  function access(operation) {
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
      const read = path => readPrivateFile(path, spec.maxBytes, acl)
      const state = hasState ? JSON.parse(read(paths.control)) : { generation: id(), pending: null }
      requireEpisode(isEpisodeId(state.generation) && (state.pending === null || isEpisodeId(state.pending)))
      const ownership = fileOwnership(db)
      const { docs, sources, damaged } = readRecords(paths, files, acl, { ownership, renaming: state.renaming })
      requireEpisode(hasState || (!docs.size && !damaged.length), 'MISSING_EPISODE_STATE')
      const saveState = () => replace(paths.control, JSON.stringify(state))
      function finishRename() {
        delete state.renaming
        saveState()
      }
      if (!hasState || state.renaming) finishRename()
      function put(doc) {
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
      function finishForget() {
        // Recovery may have several pending references to an already deleted
        // file. Dropping links never changes the title or introduces new links.
        for (const doc of docs.values()) {
          const next = dropEpisodeReferences(doc, state.pending)
          if (next === doc) continue
          replace(file(doc), encode(next))
          docs.set(doc.id, next)
        }
        const forgotten = docs.get(state.pending)
        if (forgotten) unlinkSync(file(forgotten))
        docs.delete(state.pending)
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
      const indexed = new Set()
      for (const row of db.prepare('SELECT * FROM episodes').all()) {
        const doc = docs.get(row.id)
        if (doc && doc.revision === row.revision && doc.sourceId === row.sourceId &&
            (doc.link.status === 'active' ? doc.link.prior : null) === row.prior) indexed.add(row.id)
        else remove.run(row.id)
      }
      const insert = db.prepare('INSERT INTO episodes VALUES (?,?,?,?)')
      for (const doc of docs.values()) {
        if (!indexed.has(doc.id)) insert.run(doc.id, doc.revision, doc.sourceId, doc.link.status === 'active' ? doc.link.prior : null)
      }
      const records = db.prepare('SELECT id, prior FROM episodes ORDER BY id').all()
        .map(row => episodeEvidence(docs.get(row.id), docs.get(row.prior)))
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
        const evidence = []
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
        const written = []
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
