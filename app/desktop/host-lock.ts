import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DESKTOP } from '../../core/contracts/spec.ts'
import { resolveDesktopHomeRoot } from '../shared/platform/desktop-home.ts'

export interface DesktopHomeOptions {
  readonly homeRoot?: string
  readonly env?: NodeJS.ProcessEnv
  readonly host?: string
}

// The same existing data root may be selected through a symlink.
export function desktopHomeRoot(options?: DesktopHomeOptions): string {
  const path = resolveDesktopHomeRoot(options)
  try { return realpathSync(path) } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return resolve(path)
    }
    throw error
  }
}

export function desktopDataDirectory(options?: DesktopHomeOptions): string {
  return join(resolveDesktopHomeRoot(options), DESKTOP.dataDir)
}
