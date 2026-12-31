/** 只检查用户所选目录和祖先的元数据，绑定不赋予执行或文件读取能力。 */
import { lstatSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'

export type ProjectErrorCode = 'WORK_PROJECT_INVALID' | 'WORK_PROJECT_PROTECTED' | 'WORK_PROJECT_CHANGED'

export interface ProjectError extends Error {
  code: ProjectErrorCode
}

export interface ProjectBinding {
  path: string
  name: string
  device: string
  inode: string
}

export interface ProjectPolicy {
  readonly protectedRoots: readonly string[]
}

interface InspectedPath {
  readonly stat: BigIntStats
  readonly canonical: string
  readonly ancestors: Set<string>
  readonly id: string | null
  readonly paths: Set<string>
}

const windows = sep === '\\'
const isRoot = (path: string): boolean => dirname(path) === path
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const WIN_SPLIT_RE = /[\\/]/
const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/
const WIN_INVALID_CHARS_RE = /[<>:"|?*]/
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
const WIN_TRAILING_RE = /[. ]$/

function failure(code: ProjectErrorCode): ProjectError {
  return Object.assign(new Error(code), { code })
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined
}

function isPlainRecord(value: unknown): value is { path?: unknown; name?: unknown; device?: unknown; inode?: unknown } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function absolute(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) || CONTROL_RE.test(value)
      || !value.isWellFormed() || value.split(windows ? WIN_SPLIT_RE : '/').some(part => part === '.' || part === '..')
      || (windows && (!WIN_DRIVE_RE.test(value) || WIN_INVALID_CHARS_RE.test(value.slice(2)) ||
          value.slice(3).split(WIN_SPLIT_RE).some(part => WIN_TRAILING_RE.test(part) || WIN_RESERVED_RE.test(part))))) {
    throw failure('WORK_PROJECT_INVALID')
  }
  const path = normalize(value)
  return isRoot(path) || !path.endsWith(sep) ? path : path.slice(0, -1)
}

const identity = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`
const folded = (path: string): string => path.normalize('NFD').toUpperCase()
const contains = (parent: string, child: string): boolean => child === parent || child.startsWith(isRoot(parent) ? parent : parent + sep)

function inspect(input: unknown, allowMissing: boolean, statCache?: Map<string, string>): InspectedPath {
  const path = absolute(input)
  let existing = path
  let stat: BigIntStats
  for (;;) {
    try {
      stat = statSync(existing, { bigint: true })
      break
    } catch (error) {
      if (!allowMissing || errorCode(error) !== 'ENOENT' || isRoot(existing)) throw error
      // 尚未建库时保留缺失的后缀。断链或不可核实的祖先不能按普通缺失目录处理。
      if (lstatSync(existing, { throwIfNoEntry: false })) throw error
      existing = dirname(existing)
    }
  }
  if (!stat.isDirectory()) throw failure('WORK_PROJECT_INVALID')
  const real = realpathSync.native(existing)
  const canonical = absolute(join(real, relative(existing, path)))
  const ancestors = new Set<string>()
  // 同时保留经选取路径和真实路径走过的目录身份，覆盖系统别名和卷挂载点。
  for (const start of new Set([existing, real])) {
    for (let dir = start; ; dir = dirname(dir)) {
      let id = statCache?.get(dir)
      if (id === undefined) {
        id = identity(statSync(dir, { bigint: true }))
        statCache?.set(dir, id)
      }
      ancestors.add(id)
      if (isRoot(dir)) break
    }
  }
  return {
    stat, canonical, ancestors,
    id: existing === path ? identity(stat) : null,
    paths: new Set([folded(path), folded(canonical)]),
  }
}

function overlaps(project: InspectedPath, root: InspectedPath): boolean {
  if ((project.id !== null && root.ancestors.has(project.id)) || (root.id !== null && project.ancestors.has(root.id))) {
    return true
  }
  for (const selected of project.paths) {
    for (const protectedPath of root.paths) {
      if (contains(protectedPath, selected) || contains(selected, protectedPath)) return true
    }
  }
  return false
}

function matchesBinding(current: ProjectBinding, binding: { path?: unknown; name?: unknown; device?: unknown; inode?: unknown }): boolean {
  return current.path === binding.path && current.name === binding.name &&
    current.device === binding.device && current.inode === binding.inode
}

// Check an as-yet nonexistent checkout destination against the same roots
// and aliases as an existing project, before Git creates any directories.
export function checkDestinationPath(path: string, { protectedRoots }: ProjectPolicy): void {
  const statCache = new Map<string, string>()
  const target = inspect(path, true, statCache)
  if (target.canonical !== path || protectedRoots.some(root => overlaps(target, inspect(root, true, statCache)))) {
    throw failure('WORK_PROJECT_PROTECTED')
  }
}

function bindProjectWith(path: unknown, inspectedRoots: readonly InspectedPath[], statCache?: Map<string, string>): ProjectBinding {
  let project: InspectedPath
  let protectedPath = false
  let changed: boolean
  try {
    if (typeof path !== 'string') throw failure('WORK_PROJECT_INVALID')
    project = inspect(path, false, statCache)
    if (isRoot(project.canonical)) throw failure('WORK_PROJECT_INVALID')
    for (const root of inspectedRoots) {
      if (overlaps(project, root)) protectedPath = true
    }
    changed = identity(statSync(project.canonical, { bigint: true })) !== project.id
      || identity(statSync(path, { bigint: true })) !== project.id
  } catch {
    // 原始文件系统异常可能包含项目或受保护根的完整路径。
    throw failure('WORK_PROJECT_INVALID')
  }
  if (protectedPath) throw failure('WORK_PROJECT_PROTECTED')
  if (changed) throw failure('WORK_PROJECT_CHANGED')
  return {
    path: project.canonical,
    name: basename(project.canonical),
    device: String(project.stat.dev),
    inode: String(project.stat.ino),
  }
}

export function bindProject(path: unknown, options: ProjectPolicy | null | undefined): ProjectBinding {
  const roots = options?.protectedRoots
  if (!Array.isArray(roots)) throw failure('WORK_PROJECT_INVALID')
  let inspectedRoots: InspectedPath[]
  try { inspectedRoots = roots.map(root => inspect(root, true)) }
  catch { throw failure('WORK_PROJECT_INVALID') }
  return bindProjectWith(path, inspectedRoots)
}

export function validateProject(binding: unknown, options: ProjectPolicy | null | undefined): boolean {
  if (!isPlainRecord(binding)) throw failure('WORK_PROJECT_INVALID')
  const current = bindProject(binding.path, options)
  if (!matchesBinding(current, binding)) throw failure('WORK_PROJECT_CHANGED')
  return true
}

// Single-snapshot validator: inspects protected roots and ancestor metadata once
// within one synchronous snapshot pass, while freshly re-validating every binding.
export function createProjectValidator(options: ProjectPolicy | null | undefined): (binding: unknown) => boolean {
  const roots = options?.protectedRoots
  const statCache = new Map<string, string>()
  let inspectedRoots: InspectedPath[] | null = null
  let invalidRoots = false
  return binding => {
    try {
      if (!isPlainRecord(binding) || !Array.isArray(roots) || invalidRoots) return false
      if (!inspectedRoots) {
        try { inspectedRoots = roots.map(root => inspect(root, true, statCache)) }
        catch { invalidRoots = true; return false }
      }
      const current = bindProjectWith(binding.path, inspectedRoots, statCache)
      return matchesBinding(current, binding)
    } catch { return false }
  }
}

export function sameDirectory(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'string' || !isAbsolute(left) || typeof right !== 'string' || !isAbsolute(right)) return false
  try {
    const a = statSync(left, { bigint: true })
    const b = statSync(right, { bigint: true })
    return a.isDirectory() && identity(a) === identity(b)
  } catch { return false }
}

// Ancestors and aliases conflict even on case-insensitive or mounted volumes.
export function projectsOverlap(left: { readonly path: string }, right: { readonly path: string }): boolean {
  const statCache = new Map<string, string>()
  return overlaps(inspect(left.path, false, statCache), inspect(right.path, false, statCache))
}
