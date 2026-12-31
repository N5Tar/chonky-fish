import { homedir } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { platformNameFor } from './index.ts'

export type DesktopHomeEnv = Readonly<Record<string, string | undefined>>

export interface DesktopHomeOptions {
  readonly homeRoot?: string
  readonly env?: DesktopHomeEnv
  readonly host?: string
}

/** 产品根。调用方只在此路径下追加各自的目录名。 */
export function defaultDesktopHomeRoot({ env = process.env, host }: Pick<DesktopHomeOptions, 'env' | 'host'> = {}): string {
  if (platformNameFor(host) === 'win32') {
    const local = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : ''
    if (!local || !win32.isAbsolute(local)) throw new Error('缺少 Windows 本地应用数据目录')
    return win32.join(local, DESKTOP.windows.dataDir)
  }
  return join(env.HOME || homedir(), DESKTOP.productDir)
}

export function resolveDesktopHomeRoot({ homeRoot, env = process.env, host }: DesktopHomeOptions = {}): string {
  if (typeof homeRoot === 'string') {
    const trimmed = homeRoot.trim()
    if (trimmed) return trimmed
  }
  const override = env.CHONKYFISH_DESKTOP_HOME
  if (typeof override === 'string') {
    const trimmed = override.trim()
    if (trimmed) return trimmed
  }
  return defaultDesktopHomeRoot({ env, host })
}

/** 这些目录只用于隔离和保护独立 CLI 的数据。 */
export function dshCliHomeRoots(env: DesktopHomeEnv = process.env): string[] {
  const roots = new Set([join(homedir(), DESKTOP.files.dshHome)])
  const dshHome = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (dshHome) roots.add(resolve(dshHome))
  return [...roots]
}
