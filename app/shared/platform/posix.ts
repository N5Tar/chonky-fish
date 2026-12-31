import { open } from 'node:fs/promises'

/**
 * POSIX（Linux / macOS / *BSD）平台实现。
 *
 * 目录持久化：rename 之后对目录句柄 fsync 是让这次重命名在掉电/崩溃后仍然可见的标准做法。
 * 只有「文件系统根本表达不了这个操作」的错误（ENOTSUP / ENOSYS）可以吞掉；
 * 其余错误照样抛出，避免把真正的 IO 故障当成正常情况。
 *
 * 路径归属：用 '/' 做前缀边界判断，大小写敏感。
 */
const UNSUPPORTED = new Set(['ENOTSUP', 'ENOSYS'])

export const name = 'posix'
export const directorySync = true
export const caseInsensitivePaths = false

export interface DirectoryHandleLike {
  sync(): Promise<void>
  close(): Promise<void>
}

export interface PosixPlatformOptions {
  readonly openFile?: (path: string, flags: string) => Promise<DirectoryHandleLike>
}

export interface PosixPlatform {
  readonly name: 'posix'
  readonly directorySync: true
  readonly caseInsensitivePaths: false
  isWithin(root: string, target: string): boolean
  isSamePath(left: string, right: string): boolean
  syncDirectory(directory: string): Promise<void>
}

function stripTrailingSeparators(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  if (end === 0) return value.length > 0 ? '/' : ''
  return end === value.length ? value : value.slice(0, end)
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

/** 只在绝对、已 resolve 的路径上使用；调用方负责 resolve。 */
export function isWithin(root: string, target: string): boolean {
  const base = stripTrailingSeparators(root)
  const full = stripTrailingSeparators(target)
  if (!base || !full || full.length <= base.length) return false
  if (base === '/') return full.charCodeAt(0) === 47
  return full.charCodeAt(base.length) === 47 && full.startsWith(base)
}

export function isSamePath(left: string, right: string): boolean {
  const base = stripTrailingSeparators(left)
  return base.length > 0 && base === stripTrailingSeparators(right)
}

export function createPosixPlatform({ openFile = open }: PosixPlatformOptions = {}): PosixPlatform {
  return {
    name,
    directorySync,
    caseInsensitivePaths,
    isWithin,
    isSamePath,
    /** Flush the directory entry so a just-completed rename survives a crash. */
    async syncDirectory(directory: string): Promise<void> {
      let handle: DirectoryHandleLike | undefined
      try {
        handle = await openFile(directory, 'r')
        await handle.sync()
      } catch (error: unknown) {
        const code = errorCode(error)
        if (!code || !UNSUPPORTED.has(code)) throw error
      } finally {
        await handle?.close()
      }
    },
  }
}

export const posixPlatform: PosixPlatform = createPosixPlatform()
