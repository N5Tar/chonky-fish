// The workspace owns the private directory and its lifetime lock. The catalog
// is disposable and must never block a workspace because it is missing or bad.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { providerId } from './algorithms/provider-settings.ts'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { requireWindowsPrivateDirectory, requireWindowsPrivateFile } from '../../shared/platform/windows-work-security.ts'

const { files, work } = DESKTOP
const utf8 = new TextDecoder('utf-8', { fatal: true })

function cachePath(directory: string, provider: string): string {
  const parent = join(directory, files.workDirectory)
  const stat = lstatSync(parent)
  if (process.platform === 'win32') requireWindowsPrivateDirectory(parent)
  else if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error()
  if (!providerId(provider)) throw new Error()
  const dot = provider.indexOf('.')
  const driver = dot === -1 ? provider : provider.slice(0, dot)
  const instance = dot === -1 ? '' : provider.slice(dot + 1)
  return join(parent, driver + files.workModelCacheSuffix + (instance ? '.' + Buffer.from(instance).toString('hex') : ''))
}

export function readModelCache(directory: string | undefined, provider: string, generation?: string): unknown {
  if (!directory) return
  try {
    const path = cachePath(directory, provider)
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const fd = openSync(path, flags)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > work.maxModelCacheBytes) return
      if (process.platform === 'win32') requireWindowsPrivateFile(path, stat)
      else if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return
      const data = Buffer.alloc(stat.size + 1)
      if (readSync(fd, data) !== stat.size) return
      const record = JSON.parse(utf8.decode(data.subarray(0, stat.size))) as { provider?: unknown; generation?: unknown; models?: unknown } | null
      if (record?.provider === provider && record.generation === generation) return record.models
    } finally { closeSync(fd) }
  } catch { /* Cold start. */ }
}

export function writeModelCache(
  directory: string | undefined,
  provider: string,
  models: readonly unknown[],
  generation?: string,
): void {
  // Bound fresh lists as well. A single oversized CLI response must not fill
  // the native snapshot pipe or supersede a usable list in memory.
  const data = JSON.stringify({ provider, models, generation })
  if (Buffer.byteLength(data) > work.maxModelCacheBytes) throw new Error()
  if (!directory) return
  try {
    const path = cachePath(directory, provider)
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
      renameSync(temp, path)
    } finally { rmSync(temp, { force: true }) }
  } catch { /* Keep the fresh in-memory list and any previous file. */ }
}
