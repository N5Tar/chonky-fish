import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DESKTOP } from '../../core/contracts/spec.js'
import { resolveDesktopHomeRoot } from '../shared/platform/desktop-home.js'

// The same existing data root may be selected through a symlink.
export function desktopHomeRoot(options) {
  const path = resolveDesktopHomeRoot(options)
  try { return realpathSync(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return resolve(path)
  }
}

export function desktopDataDirectory(options) {
  return join(resolveDesktopHomeRoot(options), DESKTOP.dataDir)
}
