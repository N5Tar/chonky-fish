import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PERSONAL_PROFILE_OVERVIEW_FILE } from '../../../core/contracts/spec.ts'

export function readProfileOverview(profileDirectory: string, warn: (message: string, error: unknown) => void): string {
  try {
    // A named pipe at this path must not block synchronous prompt assembly.
    const file = openSync(
      join(profileDirectory, PERSONAL_PROFILE_OVERVIEW_FILE),
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
    )
    try {
      return fstatSync(file).isFile() ? readFileSync(file, 'utf8') : ''
    } finally {
      closeSync(file)
    }
  } catch (error: unknown) {
    const isMissing = error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
    if (!isMissing) warn('[chonkyfish/persona] 读取常驻速览失败', error)
    return ''
  }
}
