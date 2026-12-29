import { homedir } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { platformNameFor } from './index.js'

/** 产品根。调用方只在此路径下追加各自的目录名。 */
export function defaultDesktopHomeRoot({ env = process.env, host } = {}) {
  if (platformNameFor(host) === 'win32') {
    const local = env.LOCALAPPDATA?.trim()
    if (!local || !win32.isAbsolute(local)) throw new Error('缺少 Windows 本地应用数据目录')
    return win32.join(local, DESKTOP.windows.dataDir)
  }
  return join(env.HOME || homedir(), DESKTOP.productDir)
}

export function resolveDesktopHomeRoot({ homeRoot, env = process.env, host } = {}) {
  if (typeof homeRoot === 'string' && homeRoot.trim()) return homeRoot.trim()
  const override = env.CHONKYFISH_DESKTOP_HOME
  if (typeof override === 'string' && override.trim()) return override.trim()
  return defaultDesktopHomeRoot({ env, host })
}

/** 这些目录只用于隔离和保护独立 CLI 的数据。 */
export function dshCliHomeRoots(env = process.env) {
  const roots = new Set([join(homedir(), DESKTOP.files.dshHome)])
  if (env.DSH_HOME?.trim()) roots.add(resolve(env.DSH_HOME.trim()))
  return [...roots]
}
