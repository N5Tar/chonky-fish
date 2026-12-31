import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { EPISODES as spec } from '../../../../core/contracts/spec.ts'
import { isEpisodeId, requireEpisode } from '../../../../core/modules/memory/episodes.ts'
import { applyResidentChanges, emptyResident, validateResidentDocument } from '../../../../core/modules/memory/resident.ts'
import type {
  ExtractedClassification,
  ResidentApplyResult,
  ResidentChange,
  ResidentDocument,
} from '../../../../core/modules/memory/types.ts'
import { residentBase, residentPaths } from '../../resources/episodes.ts'
import {
  inspectPrivateDirectory, inspectPrivateFile,
  readPrivateFile, verifyPrivatePaths,
} from '../../platform/private-fs.ts'
import type { EpisodeStorageResources } from './episodes.ts'

interface ResidentPaths {
  readonly base: string
  readonly root: string
  readonly file: string
  readonly temporary: string
}

export type ResidentClassificationInput = Omit<ExtractedClassification, 'op'> & { readonly op?: 'classify' }

export interface ResidentClassifyResult extends ResidentApplyResult {
  readonly applied: number
}

export interface ResidentStore {
  readonly ownerId: string
  read(): ResidentDocument
  apply(changes: readonly ResidentChange[]): ResidentApplyResult
  classify(ops: readonly ResidentClassificationInput[]): ResidentClassifyResult
  clear(): void
}

const id = (): string => randomUUID().replaceAll('-', '')
const exists = (path: string): boolean => !!lstatSync(path, { throwIfNoEntry: false })
const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined

const SKIPPABLE_CLASSIFY = new Set([
  'MISSING_RESIDENT', 'STALE_RESIDENT', 'ALREADY_CLASSIFIED', 'INVALID_RESIDENT', 'INVALID_WORK_TOPICS',
])

function readStrictFile(paths: ResidentPaths): ResidentDocument {
  if (!exists(paths.file)) return emptyResident()
  const acl = verifyPrivatePaths([paths.base, paths.root, paths.file])
  inspectPrivateDirectory(paths.base, {}, acl)
  inspectPrivateDirectory(paths.root, {}, acl)
  const raw = readPrivateFile(paths.file, spec.maxResidentBytes, acl)
  return validateResidentDocument(JSON.parse(raw))
}

export function projectResidentId(projectId: string): string {
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 512) {
    throw new Error('Invalid project id for resident memory')
  }
  return createHash('sha256').update('project-resident:' + projectId).digest('hex').slice(0, 32)
}

export function readResidentSnapshot(resources: EpisodeStorageResources, ownerId: string): ResidentDocument {
  if (!isEpisodeId(ownerId)) return emptyResident()
  const paths = residentPaths(resources, ownerId)
  try { return readStrictFile(paths) }
  catch { return emptyResident() }
}

export function readResidentCollections(
  resources: EpisodeStorageResources,
  owners: readonly string[],
): Map<string, ResidentDocument> {
  const result = new Map<string, ResidentDocument>()
  for (const ownerId of new Set(owners.filter(isEpisodeId))) {
    const paths = residentPaths(resources, ownerId)
    try {
      if (!exists(paths.file)) continue
      result.set(ownerId, readStrictFile(paths))
    } catch {
      try {
        if (exists(paths.file)) result.set(ownerId, emptyResident())
      } catch { /* Skip unreadable owner entry. */ }
    }
  }
  return result
}

// A project may have been removed from SQLite before reset. Only touch managed files.
export function clearWorkResidents(paths: { readonly home: string }): void {
  const resources: EpisodeStorageResources = { paths, work: true }
  const base = residentBase(resources)
  if (!exists(base)) return
  inspectPrivateDirectory(base)
  let failure: unknown
  for (const ownerId of readdirSync(base).filter(isEpisodeId)) {
    try { createResidentStore(resources, ownerId).clear() }
    catch (error) { failure ??= error }
  }
  if (failure) throw failure
}

export function createResidentStore(
  resources: EpisodeStorageResources,
  ownerId: string,
  active: () => boolean = () => true,
): ResidentStore {
  const paths = residentPaths(resources, ownerId)
  const dirs = [paths.base, paths.root]

  function ensureDirs(): void {
    for (const dir of dirs) inspectPrivateDirectory(dir, { create: true })
  }

  function writeDoc(doc: ResidentDocument): void {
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
      try { return readStrictFile(paths) } catch { return emptyResident() }
    },
    apply(changes) {
      requireEpisode(active(), 'EPISODE_DISABLED')
      let current = emptyResident()
      if (exists(paths.file)) {
        try { current = readStrictFile(paths) }
        catch (error) {
          const malformed = error instanceof SyntaxError || errorCode(error) === 'INVALID_RESIDENT'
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
      let current: ResidentDocument
      try { current = readStrictFile(paths) }
      catch (error) {
        const malformed = error instanceof SyntaxError || errorCode(error) === 'INVALID_RESIDENT'
        if (!malformed) throw error
        return { doc: emptyResident(), changed: false, applied: 0 }
      }
      let doc = current
      let applied = 0
      for (const op of ops) {
        try {
          const result = applyResidentChanges(doc, [{ ...op, op: 'classify' }], { createId: id })
          if (result.changed) {
            doc = result.doc
            applied++
          }
        } catch (error) {
          const code = errorCode(error)
          if (!code || !SKIPPABLE_CLASSIFY.has(code)) throw error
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
