import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { link, lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { SKILL_LIMITS } from '../../../core/contracts/spec.ts'
import type { SkillState, SkillStoragePort } from '../../../core/modules/skills/core.ts'

type MigrationRunner = <T>(operation: () => T | Promise<T>) => Promise<T>

export interface SkillFileStorageOptions {
  directory?: string
  readOnly?: boolean
  maxFileBytes?: number
  isMigrationBusy?: () => boolean
  withMigrationWrite?: MigrationRunner
  withMigrationRead?: MigrationRunner
}

interface CodedError extends Error {
  code: string
}

const SKILL_FILE = /^([a-z][a-z0-9-]{0,63})\.json$/
const SKILL_ID = /^[a-z][a-z0-9-]{0,63}$/
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function fail(code: string, message: string): never {
  const error: CodedError = Object.assign(new Error(message), { code })
  throw error
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

const passThrough: MigrationRunner = (operation) => Promise.resolve(operation())

// Check every ancestor, including existing parents. Never traverse a symlink.
async function ensureDirectory(directory: string, readOnly: boolean): Promise<void> {
  const parsed = path.parse(directory)
  let current = parsed.root
  for (const part of directory.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    let info: Stats
    try {
      info = await lstat(current)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
      if (readOnly) return
      try {
        await mkdir(current, { mode: 0o700 })
      } catch (creationError) {
        if (errorCode(creationError) !== 'EEXIST') throw creationError
      }
      info = await lstat(current)
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      fail('UNSAFE_PATH', 'Storage ancestors must be real directories')
    }
  }
}

async function checkFile(filename: string, maxFileBytes: number): Promise<boolean> {
  try {
    const info = await lstat(filename)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
      fail('UNSAFE_PATH', 'State must be a regular, unlinked file')
    }
    if (info.size > maxFileBytes) fail('CORRUPT_STATE', 'Stored state exceeds the byte limit')
    return true
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false
    throw error
  }
}

/** Filesystem adapter for the local skill repository; business validation stays in core. */
export function createSkillFileStorage({
  directory,
  readOnly = false,
  maxFileBytes = SKILL_LIMITS.maxFileBytes,
  isMigrationBusy = () => false,
  withMigrationWrite = passThrough,
  withMigrationRead = passThrough,
}: SkillFileStorageOptions = {}): SkillStoragePort {
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    fail('INVALID_ARGUMENT', 'directory is required')
  }
  if (directory.split(/[\\/]/).includes('..')) {
    fail('UNSAFE_PATH', 'Parent traversal is not allowed')
  }
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new TypeError('maxFileBytes must be a positive integer')
  }
  const root = path.resolve(directory)
  const filename = (id: string): string => {
    if (typeof id !== 'string' || !SKILL_ID.test(id)) fail('INVALID_ARGUMENT', 'Invalid skillId')
    return path.join(root, `${id}.json`)
  }

  async function ensureReadyImpl(): Promise<void> {
    await ensureDirectory(root, readOnly)
  }

  async function listIdsImpl(): Promise<string[]> {
    let names: string[]
    try {
      names = await readdir(root)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return []
      throw error
    }
    const ids: string[] = []
    for (const name of names) {
      const id = SKILL_FILE.exec(name)?.[1]
      if (id !== undefined) ids.push(id)
    }
    return ids.sort()
  }

  async function existsImpl(id: string): Promise<boolean> {
    await ensureDirectory(root, readOnly)
    return checkFile(filename(id), maxFileBytes)
  }

  async function readImpl(id: string): Promise<unknown> {
    const file = filename(id)
    if (!await checkFile(file, maxFileBytes)) return undefined
    let handle: FileHandle | undefined
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await handle.stat()
      if (!info.isFile() || info.nlink !== 1) fail('UNSAFE_PATH', 'Unsafe state file')
      if (info.size > maxFileBytes) fail('CORRUPT_STATE', 'Stored state exceeds the byte limit')
      const buffer = Buffer.alloc(maxFileBytes + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length > maxFileBytes) fail('CORRUPT_STATE', 'Stored state exceeds the byte limit')
      try {
        return JSON.parse(UTF8_DECODER.decode(buffer.subarray(0, length)))
      } catch {
        fail('CORRUPT_STATE', 'Skill state is not valid JSON')
      }
    } catch (error) {
      if (errorCode(error) === 'ELOOP') fail('UNSAFE_PATH', 'Symlink state file refused')
      throw error
    } finally {
      await handle?.close()
    }
  }

  async function writeImpl(id: string, state: SkillState, { exclusive = false }: { exclusive?: boolean } = {}): Promise<void> {
    if (readOnly) fail('UNAVAILABLE', 'Storage is read-only')
    if (isMigrationBusy()) fail('UNAVAILABLE', 'Migration is replacing data')
    const file = filename(id)
    const data = JSON.stringify(state)
    if (Buffer.byteLength(data) > maxFileBytes) {
      fail('LIMIT_EXCEEDED', 'State byte limit reached; no changes saved')
    }
    await ensureDirectory(root, readOnly)
    await checkFile(file, maxFileBytes)
    const temporary = path.join(root, `.skill-${randomUUID()}.tmp`)
    let handle: FileHandle | undefined
    let created = false
    try {
      handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
      created = true
      await handle.writeFile(data, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await ensureDirectory(root, readOnly)
      await checkFile(file, maxFileBytes)
      if (isMigrationBusy()) fail('UNAVAILABLE', 'Migration is replacing data')
      if (exclusive) {
        try {
          await link(temporary, file)
        } catch (error) {
          if (errorCode(error) === 'EEXIST') fail('CONFLICT', 'Skill already exists; import never overwrites')
          throw error
        }
        await unlink(temporary)
      } else {
        await rename(temporary, file)
      }
      created = false
    } finally {
      await handle?.close()
      if (created) await unlink(temporary)
    }
  }

  return {
    lockKey: root,
    ensureReady: () => withMigrationRead(ensureReadyImpl),
    listIds: () => withMigrationRead(listIdsImpl),
    exists: (id) => withMigrationRead(() => existsImpl(id)),
    read: (id) => withMigrationRead(() => readImpl(id)),
    write: (id, state, options) => withMigrationWrite(() => writeImpl(id, state, options)),
  }
}

export default createSkillFileStorage
