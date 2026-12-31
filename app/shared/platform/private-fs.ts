import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, type Stats } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'
import {
  requireWindowsPrivateDirectory,
  requireWindowsPrivateDatabase,
  requireWindowsPrivateFile,
  requireWindowsPrivatePaths,
  sameWindowsPrivateIdentity,
  sameWindowsPrivateSnapshot,
  type WindowsPrivateIdentity,
} from './windows-work-security.ts'

const win = process.platform === 'win32'
const SIDECAR_SUFFIXES: readonly string[] = ['-journal', '-shm', '-wal']

export interface InspectPrivateDirectoryOptions {
  readonly create?: boolean
}

export type VerifiedPrivatePaths = ReadonlyMap<string, WindowsPrivateIdentity>

function fail(message = '工作台记忆目录不可用。'): never {
  throw new Error(message)
}

function entryStat(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false })
}

function checkPosixOwner(stat: Stats): void {
  if (!win && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) fail()
}

function verifyApproved(path: string, aclVerified?: VerifiedPrivatePaths): Stats | null {
  if (!win || !aclVerified) return null
  const expected = aclVerified.get(path)
  if (!expected) fail()
  const stat = entryStat(path)
  const match = expected.directory ? sameWindowsPrivateIdentity(expected, stat) : sameWindowsPrivateSnapshot(expected, stat)
  if (!stat || !match) fail()
  return stat
}

export function verifyPrivatePaths(paths: readonly string[]): Map<string, WindowsPrivateIdentity> | undefined {
  return win ? requireWindowsPrivatePaths([...new Set(paths)]) : undefined
}

// Only a live SQLite reader may accept data changes during ACL verification.
export function inspectPrivateDatabase(file: string): () => void {
  const original = inspectPrivateFileStat(file)
  const sidecars = (): string[] => SIDECAR_SUFFIXES.map(suffix => file + suffix).filter(entryStat)
  const existing = sidecars()
  if (win) {
    let approved: WindowsPrivateIdentity
    try { approved = requireWindowsPrivateDatabase(file, existing) }
    catch (error: unknown) {
      // COMMIT can remove the journal and the next writer can recreate it under
      // the same name during the ACL check. Revalidate the entire set once.
      if (!existing.includes(file + '-journal')) throw error
      approved = requireWindowsPrivateDatabase(file, sidecars())
    }
    if (!sameWindowsPrivateIdentity(original, approved)) fail()
  } else {
    inspectPrivateDirectory(dirname(file))
    for (const path of existing) inspectPrivateFile(path)
  }
  return () => {
    if (!sameWindowsPrivateIdentity(original, inspectPrivateFileStat(file))) fail()
  }
}

export function inspectPrivateDirectory(
  path: string,
  { create = false }: InspectPrivateDirectoryOptions = {},
  aclVerified?: VerifiedPrivatePaths,
): void {
  if (win) {
    const approved = verifyApproved(path, aclVerified)
    if (approved) {
      if (!approved.isDirectory() || approved.isSymbolicLink()) fail()
      return
    }
    requireWindowsPrivateDirectory(path, { create })
    return
  }
  let stat = entryStat(path)
  if (!stat && create) {
    mkdirSync(path, { mode: 0o700 })
    stat = lstatSync(path)
  }
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) fail()
  checkPosixOwner(stat)
}

export function inspectPrivateFile(path: string, aclVerified?: VerifiedPrivatePaths): Stats {
  let stat: Stats | null | undefined
  if (win) {
    if (aclVerified) stat = verifyApproved(path, aclVerified)
    else {
      const approved = requireWindowsPrivateFile(path)
      stat = entryStat(path)
      if (!stat || !sameWindowsPrivateSnapshot(approved, stat)) fail()
    }
  }
  stat ??= entryStat(path)
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail()
  checkPosixOwner(stat)
  return stat
}

export function inspectPrivateFileStat(path: string): Stats {
  const stat = entryStat(path)
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail()
  checkPosixOwner(stat)
  return stat
}

export function readPrivateFile(path: string, maxBytes: number, aclVerified?: VerifiedPrivatePaths): string {
  const before = inspectPrivateFile(path, aclVerified)
  if (before.size > maxBytes) {
    throw Object.assign(new Error('记忆文件超出预览上限。'), { code: 'PRIVATE_FILE_TOO_LARGE' })
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(path, flags)
  try {
    const actual = fstatSync(fd)
    if (!sameWindowsPrivateSnapshot(before, actual) || !actual.isFile() || actual.nlink !== 1 || actual.size > maxBytes) fail()
    // Allocate only enough for the reported size plus one sentinel byte to detect concurrent growth.
    const content = Buffer.allocUnsafe(Math.min(actual.size + 1, maxBytes + 1))
    let used = 0
    while (used < content.length) {
      const bytesRead = readSync(fd, content, used, content.length - used, null)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used > maxBytes || used !== actual.size) throw new Error('记忆文件超出预览上限。')
    return content.subarray(0, used).toString('utf8')
  } finally {
    closeSync(fd)
  }
}
