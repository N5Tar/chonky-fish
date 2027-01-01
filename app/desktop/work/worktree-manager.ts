import { randomUUID } from 'node:crypto'
import { sep } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { locked, reject, WorkError } from './database.ts'
import { managedWorktrees, removeUnavailableWorktree, removeWorktree, type ManagedWorktreeEntry } from './git-worktrees.ts'
import type { ProjectBinding } from './project.ts'

export type WorktreeStatus = 'project' | 'running' | 'locked' | 'shared' | 'draft' | 'unavailable' | 'detached' | 'changed' | 'dirty' | 'linked' | 'clean'

export interface WorktreeProjectRow {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly device: string
  readonly inode: string
  readonly scratch?: number | boolean
}

interface OwnerRow {
  readonly id: string
  readonly threadId: string
  readonly projectId: string
  readonly mode: string
  readonly branch: string
  readonly path: string | null
  readonly device: string | null
  readonly inode: string | null
  readonly cleaned: number
  readonly turnId: string | null
  readonly hasDraft: number
  readonly active: number
}

interface CandidateEntry {
  readonly project: WorktreeProjectRow
  readonly tree: ManagedWorktreeEntry
  readonly status: WorktreeStatus
}

export interface ManagedWorktreeView {
  readonly id: string
  readonly projectId: string
  readonly projectName: string
  readonly path: string
  readonly branch: string | null
  readonly status: WorktreeStatus
  readonly threadCount: number
  readonly canClean: true
}

export interface WorktreeListResult {
  readonly worktrees: ManagedWorktreeView[]
  readonly skippedProjects: number
  readonly maxSelection: number
}

export interface WorktreeCleanResult {
  readonly removed: number
  readonly failures: { readonly id: string; readonly error: string; readonly code?: 'WORKTREE_CLEANUP_FAILED' }[]
}

export interface WorktreeManagerOptions {
  readonly db: DatabaseSync
  readonly transaction: <T>(action: () => T) => T
  readonly root: string
  readonly available: (project: ProjectBinding | WorktreeProjectRow) => boolean
  readonly bind: (path: string) => ProjectBinding
  readonly checkFree?: (target: ProjectBinding) => void
  readonly withProject: <T>(
    projectId: string,
    run: () => Promise<T>,
    options?: { readonly threadId?: string; readonly path?: string | null; readonly exclusive?: boolean },
  ) => Promise<T>
  readonly release?: ((threadId: string) => Promise<unknown> | void) | undefined
}

export interface WorktreeManager {
  readonly list: () => Promise<WorktreeListResult>
  readonly clean: (ids: readonly string[]) => Promise<WorktreeCleanResult>
  readonly assertOutsideRemoval: (path: string) => void
  readonly close: () => Promise<unknown> | undefined
}

type SqlRow = Record<string, SQLOutputValue>

const asStr = (value: SQLOutputValue | undefined): string => typeof value === 'string' ? value : ''
const asOptStr = (value: SQLOutputValue | undefined): string | null => typeof value === 'string' ? value : null
const asNum = (value: SQLOutputValue | undefined): number => typeof value === 'number' ? value : Number(value ?? 0)

function toProjectRow(row: SqlRow): WorktreeProjectRow {
  return {
    id: asStr(row.id), name: asStr(row.name), path: asStr(row.path),
    device: asStr(row.device), inode: asStr(row.inode), scratch: asNum(row.scratch),
  }
}

function toOwnerRow(row: SqlRow): OwnerRow {
  return {
    id: asStr(row.id), threadId: asStr(row.threadId), projectId: asStr(row.projectId),
    mode: asStr(row.mode), branch: asStr(row.branch), path: asOptStr(row.path),
    device: asOptStr(row.device), inode: asOptStr(row.inode), cleaned: asNum(row.cleaned),
    turnId: asOptStr(row.turnId), hasDraft: asNum(row.hasDraft), active: asNum(row.active),
  }
}

const stale = '工作树或关联会话已变化，请刷新后重新选择。'
const within = (path: string, parent: string): boolean => path === parent || path.startsWith(parent + sep)

function sortUnique(values: Iterable<string>): string[] {
  const unique = [...new Set(values)]
  unique.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return unique
}

export function hasPrefixed(sorted: readonly string[], prefix: string): boolean {
  let lo = 0, hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]! < prefix) lo = mid + 1
    else hi = mid
  }
  return lo < sorted.length && sorted[lo]!.startsWith(prefix)
}

function hasWithin(sorted: readonly string[], exact: ReadonlySet<string>, parent: string): boolean {
  return exact.has(parent) || hasPrefixed(sorted, parent + sep)
}

// The renderer can only select opaque IDs from the latest inspection. Paths,
// filesystem identities and the owning checkout stay in the work process.
export function worktreeManager({ db, transaction, root, available, bind, withProject, release }: WorktreeManagerOptions): WorktreeManager {
  const projects = db.prepare('SELECT * FROM project ORDER BY rowid')
  const owners = db.prepare(`SELECT c.*,h.projectId,h.turnId,h.draft <> '' AS hasDraft,
      EXISTS(SELECT 1 FROM turn t WHERE t.threadId=h.id AND t.status IN ${locked}) AS active
    FROM checkout c JOIN thread h ON h.id=c.threadId`)
  const checkoutState = db.prepare('SELECT cleaned FROM checkout WHERE id=?')
  const markCleaned = db.prepare('UPDATE checkout SET id=?,cleaned=1,device=NULL,inode=NULL WHERE id=? AND cleaned=0')
  const candidates = new Map<string, CandidateEntry>()
  let operation: Promise<unknown> | null = null
  let removing: string | null = null
  let closing = false

  function assertOutsideRemoval(path: string): void {
    if (removing && within(path, removing)) reject('正在清理此工作树，请稍后重试。')
  }

  function classify(
    tree: ManagedWorktreeEntry,
    project: WorktreeProjectRow,
    target: ProjectBinding | undefined,
    linked: readonly OwnerRow[],
    rootSet: ReadonlySet<string>,
    sortedRoots: readonly string[],
    sortedRowPaths: readonly string[],
    activePendingProjects: ReadonlySet<string>,
  ): { status: WorktreeStatus; threadCount: number } {
    const owner = linked[0]
    const threadCount = linked.length
    let status: WorktreeStatus
    if (hasWithin(sortedRoots, rootSet, tree.path)) status = 'project'
    else if (linked.some(row => row.active) ||
      // Git can register a new directory before its first turn saves the binding.
      (!owner && activePendingProjects.has(project.id))) status = 'running'
    else if (tree.locked) status = 'locked'
    else if (threadCount > 1 || hasPrefixed(sortedRowPaths, tree.path + sep)) status = 'shared'
    else if (owner && (!owner.turnId || owner.hasDraft)) status = 'draft'
    else if (!target || tree.unavailable) status = 'unavailable'
    else if (!tree.branch) status = 'detached'
    else if (owner && (owner.cleaned || owner.branch !== tree.branch || owner.projectId !== project.id ||
      owner.device !== target.device || owner.inode !== target.inode)) status = 'changed'
    else if (tree.dirty) status = 'dirty'
    else status = owner ? 'linked' : 'clean'
    return { status, threadCount }
  }

  async function list(): Promise<WorktreeListResult> {
    candidates.clear()
    const found = new Map<string, { project: WorktreeProjectRow; tree: ManagedWorktreeEntry }>()
    let skippedProjects = 0
    // Run on demand only. Git bounds parallel status probes within a repository.
    for (const rawProject of projects.all() as SqlRow[]) {
      const project = toProjectRow(rawProject)
      if (project.scratch) continue
      if (closing) reject(stale)
      if (!available(project)) { skippedProjects++; continue }
      try {
        const trees = await managedWorktrees(project.path, root)
        if (!available(project)) { skippedProjects++; continue }
        for (const tree of trees) {
          if (!found.has(tree.path)) found.set(tree.path, { project, tree })
        }
      } catch { skippedProjects++ }
    }
    const roots = (projects.all() as SqlRow[]).map(toProjectRow)
    const rows = (owners.all() as SqlRow[]).map(toOwnerRow)
    const rootIds = new Set(roots.map(p => p.id))
    const rootPaths = roots.map(p => p.path)
    const rootSet = new Set(rootPaths)
    const sortedRoots = sortUnique(rootPaths)
    const rowsByPath = new Map<string, OwnerRow[]>()
    const activePendingProjects = new Set<string>()
    for (const row of rows) {
      if (row.path) {
        let bucket = rowsByPath.get(row.path)
        if (!bucket) { bucket = []; rowsByPath.set(row.path, bucket) }
        bucket.push(row)
      } else if (row.active && row.mode === 'worktree') {
        activePendingProjects.add(row.projectId)
      }
    }
    const sortedRowPaths = sortUnique(rowsByPath.keys())
    const worktrees: ManagedWorktreeView[] = []
    for (const { project, tree } of found.values()) {
      if (!rootIds.has(project.id)) continue
      let target: ProjectBinding | undefined
      try { if (!tree.unavailable) target = bind(tree.path) } catch { /* Display protected or replaced entries as unavailable. */ }
      const { status, threadCount } = classify(tree, project, target, rowsByPath.get(tree.path) ?? [], rootSet, sortedRoots, sortedRowPaths, activePendingProjects)
      const id = randomUUID()
      const canClean = true as const
      candidates.set(id, { project, tree, status })
      worktrees.push({
        id, projectId: project.id, projectName: project.name, path: tree.path,
        branch: tree.branch, status, threadCount, canClean,
      })
    }
    if (Buffer.byteLength(JSON.stringify(worktrees)) > DESKTOP.work.maxResponseBytes - DESKTOP.work.maxRequestBytes) {
      candidates.clear()
      reject('工作树列表过大，无法载入。')
    }
    return { worktrees, skippedProjects, maxSelection: DESKTOP.work.maxEntries }
  }

  async function cleanOne({ project, tree, status: initialStatus }: CandidateEntry): Promise<void> {
    const unavailable = initialStatus === 'unavailable' || tree.unavailable
    function verify(actual: { readonly path: string }): void {
      if (closing || actual.path !== tree.path || !available(project)) reject(stale)
      const roots = (projects.all() as SqlRow[]).map(toProjectRow)
      if (!roots.some(p => p.id === project.id)) reject(stale)
    }
    removing = tree.path
    try {
      verify(tree)
      const linked = (owners.all() as SqlRow[]).map(toOwnerRow).filter(row => row.path === tree.path)
      for (const row of linked) await release?.(row.threadId)
      if (unavailable) {
        await removeUnavailableWorktree(project.path, tree.path, root, verify, { force: true })
      } else {
        try {
          await removeWorktree(project.path, tree.path, verify, { force: true })
        } catch {
          await removeUnavailableWorktree(project.path, tree.path, root, verify, { force: true })
        }
      }
      const toMark = (owners.all() as SqlRow[]).map(toOwnerRow).filter(row => row.path === tree.path && !row.cleaned)
      if (toMark.length) transaction(() => {
        for (const row of toMark) {
          const state = checkoutState.get(row.id) as SqlRow | undefined
          if (state && !state.cleaned) markCleaned.run(randomUUID(), row.id)
        }
      })
    } finally { removing = null }
  }

  async function clean(ids: readonly string[]): Promise<WorktreeCleanResult> {
    const selected = ids.map(id => candidates.get(id))
    candidates.clear()
    if (!selected.every((entry): entry is CandidateEntry => entry !== undefined)) reject(stale)
    let removed = 0
    const failures: WorktreeCleanResult['failures'] = []
    for (let index = 0; index < selected.length; index++) {
      if (closing) break
      const entry = selected[index]!
      try {
        await withProject(entry.project.id, () => cleanOne(entry), { path: entry.tree.path, exclusive: true })
        removed++
      } catch (error) {
        failures.push(error instanceof WorkError
          ? { id: ids[index]!, error: error.message }
          : { id: ids[index]!, error: '未能清理工作树，请检查 Git 状态。', code: 'WORKTREE_CLEANUP_FAILED' })
      }
    }
    return { removed, failures }
  }

  function run<T>(action: () => Promise<T>): Promise<T> {
    if (operation || closing) reject('正在检查或清理工作树，请稍后重试。')
    const task = action().finally(() => { operation = null })
    operation = task
    return task
  }

  return {
    list: () => run(list),
    clean: ids => run(() => clean(ids)),
    assertOutsideRemoval,
    close() { closing = true; return operation ?? undefined },
  }
}
