import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import { DESKTOP, HOME_DIR } from '../../../core/contracts/spec.ts'
import { dshCliHomeRoots, type DesktopHomeEnv } from './desktop-home.ts'
import { win32Platform } from './win32.ts'
import { requireWindowsPrivateDirectory } from './windows-work-security.ts'

interface InspectedPath {
  readonly path: string
  readonly real: string
  readonly ancestors: Set<string>
  readonly id: string | null
}

function denied(): never {
  throw new Error('Windows 独立资料目录不可用或与现有宿主重叠。')
}
const id = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`

// Resolve a missing leaf through its nearest verified ancestor. A broken link,
// inaccessible directory or name alias cannot be treated as an unused root.
function inspect(path: string): InspectedPath {
  let parent = path
  const missing: string[] = []
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    if (dirname(parent) === parent) denied()
    missing.unshift(basename(parent))
    parent = dirname(parent)
  }
  const real = realpathSync.native(parent)
  const ancestors = new Set<string>()
  for (const start of [real, parent]) {
    for (let dir = start; ; dir = dirname(dir)) {
      const stat = statSync(dir, { bigint: true })
      if (!stat.isDirectory()) denied()
      ancestors.add(id(stat))
      if (dirname(dir) === dir) break
    }
  }
  return {
    path,
    real: join(real, ...missing),
    ancestors,
    id: missing.length ? null : id(statSync(parent, { bigint: true })),
  }
}

function overlaps(a: InspectedPath, b: InspectedPath): boolean {
  if ((b.id !== null && a.ancestors.has(b.id)) || (a.id !== null && b.ancestors.has(a.id))) return true
  for (const x of [a.path, a.real]) {
    for (const y of [b.path, b.real]) {
      if (win32Platform.isSamePath(x, y) || win32Platform.isWithin(x, y) || win32Platform.isWithin(y, x)) return true
    }
  }
  return false
}

// A private root can still contain a junction to the DSH profile or a hard
// link to an existing database. Inspect managed storage before opening SQLite.
function verifyStorage(directory: string, descend: boolean): void {
  const pending = [directory]
  while (pending.length) {
    const dir = pending.pop()
    if (dir === undefined) continue
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isDirectory() || stat.isSymbolicLink()) denied()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name)
      if (entry.isSymbolicLink()) denied()
      if (entry.isDirectory()) {
        // Project contents in the separate work store use the work host's
        // own ACL / link checks. Do not crawl arbitrary project files here.
        if (descend) pending.push(target)
      } else if (!entry.isFile() || lstatSync(target).nlink !== 1) denied()
    }
  }
}

/** Keep the Windows product root separate from protected CLI directories. */
export function requireWindowsDesktopHome(env: DesktopHomeEnv = process.env): string {
  const raw = env.CHONKYFISH_DESKTOP_HOME
  if (process.platform !== 'win32' || typeof raw !== 'string' || !/^[a-z]:[\\/]/i.test(raw) ||
      raw.slice(2).includes(':') || raw.split(/[\\/]/).some(part => /[. ]$/.test(part))) return denied()
  const root = normalize(resolve(raw))
  if (root === dirname(root)) denied()
  const target = inspect(root)
  const protectedPaths = [join(homedir(), DESKTOP.productDir, DESKTOP.dataDir), ...dshCliHomeRoots(env)]
  for (const path of protectedPaths) if (overlaps(target, inspect(path))) denied()
  verifyStorage(join(root, HOME_DIR), true)
  verifyStorage(join(root, DESKTOP.dataDir), false)
  return requireWindowsPrivateDirectory(root, { create: true })
}
