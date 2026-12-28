import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { EPISODES as spec } from '../../../../core/contracts/spec.js'
import { isEpisodeId, requireEpisode } from '../../../../core/modules/memory/episodes.js'
import { applyResidentChanges, emptyResident, validateResidentDocument } from '../../../../core/modules/memory/resident.js'
import { residentBase, residentPaths } from '../../resources/episodes.js'
import {
  inspectPrivateDirectory, inspectPrivateFile,
  readPrivateFile, verifyPrivatePaths,
} from '../../platform/private-fs.js'

const id = () => randomUUID().replaceAll('-', '')
const exists = path => !!lstatSync(path, { throwIfNoEntry: false })

export function projectResidentId(projectId) {
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 512) {
    throw new Error('Invalid project id for resident memory')
  }
  return createHash('sha256').update('project-resident:' + projectId).digest('hex').slice(0, 32)
}

export function readResidentSnapshot(resources, ownerId) {
  if (!isEpisodeId(ownerId)) return emptyResident()
  const paths = residentPaths(resources, ownerId)
  try {
    if (!exists(paths.file)) return emptyResident()
    const targets = [paths.base, paths.root, paths.file]
    const acl = verifyPrivatePaths(targets)
    inspectPrivateDirectory(paths.base, {}, acl)
    inspectPrivateDirectory(paths.root, {}, acl)
    const raw = readPrivateFile(paths.file, spec.maxResidentBytes, acl)
    return validateResidentDocument(JSON.parse(raw))
  } catch {
    return emptyResident()
  }
}

export function readResidentCollections(resources, owners) {
  const unique = [...new Set(owners.filter(isEpisodeId))]
  const present = unique.map(ownerId => ({ ownerId, paths: residentPaths(resources, ownerId) }))
    .filter(({ paths }) => {
      try { return exists(paths.file) } catch { return false }
    })
  if (!present.length) return new Map()
  const result = new Map()
  for (const { ownerId } of present) {
    result.set(ownerId, readResidentSnapshot(resources, ownerId))
  }
  return result
}

// A project may have been removed from SQLite before reset. Only touch managed files.
export function clearWorkResidents(paths) {
  const resources = { paths, work: true }
  const base = residentBase(resources)
  if (!exists(base)) return
  inspectPrivateDirectory(base)
  let failure
  for (const ownerId of readdirSync(base).filter(isEpisodeId)) {
    try { createResidentStore(resources, ownerId).clear() }
    catch (error) { failure ??= error }
  }
  if (failure) throw failure
}

export function createResidentStore(resources, ownerId, active = () => true) {
  const paths = residentPaths(resources, ownerId)
  const dirs = [paths.base, paths.root]

  function ensureDirs() {
    for (const dir of dirs) inspectPrivateDirectory(dir, { create: true })
  }

  function readStrict() {
    if (!exists(paths.file)) return emptyResident()
    const targets = [...dirs, paths.file]
    const acl = verifyPrivatePaths(targets)
    for (const dir of dirs) inspectPrivateDirectory(dir, {}, acl)
    const raw = readPrivateFile(paths.file, spec.maxResidentBytes, acl)
    return validateResidentDocument(JSON.parse(raw))
  }

  function writeDoc(doc) {
    const text = JSON.stringify(validateResidentDocument(doc), null, 2) + '\n'
    requireEpisode(Buffer.byteLength(text) <= spec.maxResidentBytes, 'RESIDENT_TOO_LARGE')
    ensureDirs()
    if (exists(paths.temporary)) {
      inspectPrivateFile(paths.temporary)
      unlinkSync(paths.temporary)
    }
    writeFileSync(paths.temporary, text, { mode: 0o600, flag: 'wx', flush: true })
    inspectPrivateFile(paths.temporary)
    renameSync(paths.temporary, paths.file)
  }

  return {
    ownerId,
    read() {
      if (!active()) return emptyResident()
      try { return readStrict() } catch { return emptyResident() }
    },
    apply(changes) {
      requireEpisode(active(), 'EPISODE_DISABLED')
      let current = emptyResident()
      if (exists(paths.file)) {
        try { current = readStrict() }
        catch (error) {
          const malformed = error instanceof SyntaxError || error.code === 'INVALID_RESIDENT'
          if (!malformed) throw error
        }
      }
      const result = applyResidentChanges(current, changes, { createId: id })
      if (result.changed) writeDoc(result.doc)
      return result
    },
    classify(ops) {
      requireEpisode(active(), 'EPISODE_DISABLED')
      if (!Array.isArray(ops) || !ops.length) return { doc: emptyResident(), changed: false, applied: 0 }
      if (!exists(paths.file)) return { doc: emptyResident(), changed: false, applied: 0 }
      let current
      try { current = readStrict() }
      catch (error) {
        const malformed = error instanceof SyntaxError || error.code === 'INVALID_RESIDENT'
        if (!malformed) throw error
        return { doc: emptyResident(), changed: false, applied: 0 }
      }
      let doc = current
      let applied = 0
      const skippable = new Set(['MISSING_RESIDENT', 'STALE_RESIDENT', 'ALREADY_CLASSIFIED', 'INVALID_RESIDENT', 'INVALID_WORK_TOPICS'])
      for (const op of ops) {
        try {
          const result = applyResidentChanges(doc, [{ ...op, op: 'classify' }], { createId: id })
          if (result.changed) {
            doc = result.doc
            applied++
          }
        } catch (error) {
          if (!skippable.has(error?.code)) throw error
        }
      }
      if (applied > 0) writeDoc(doc)
      return { doc, changed: applied > 0, applied }
    },
    clear() {
      if (!exists(paths.base)) return
      inspectPrivateDirectory(paths.base)
      if (!exists(paths.root)) return
      inspectPrivateDirectory(paths.root)
      if (exists(paths.temporary)) {
        inspectPrivateFile(paths.temporary)
        unlinkSync(paths.temporary)
      }
      if (exists(paths.file)) {
        inspectPrivateFile(paths.file)
        unlinkSync(paths.file)
      }
    },
  }
}
