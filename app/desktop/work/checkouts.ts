import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { draftSummary } from './algorithms/composer.ts'
import { locked, now, reject, WorkError } from './database.ts'
import type { BranchNameRequest, ProjectIdentity } from './executor-types.ts'
import { checkWorktree, createWorktree, gitWorktrees, removeWorktree, renameWorktreeBranch, restoreWorktree, switchBranch, type GitWorktreesSnapshot } from './git-worktrees.ts'
import { bindProject, checkDestinationPath, projectsOverlap, type ProjectBinding, type ProjectPolicy } from './project.ts'
import type { ScratchFolders } from './scratch.ts'
import { hasPrefixed, worktreeManager, type WorktreeManager, type WorktreeProjectRow } from './worktree-manager.ts'

export interface CheckoutRow {
  readonly threadId: string
  readonly id: string
  readonly mode: 'local' | 'worktree'
  readonly branch: string
  readonly isRemote: number
  readonly startFromOrigin: number
  readonly path: string | null
  readonly device: string | null
  readonly inode: string | null
  readonly cleaned: number
}

export interface ThreadRow {
  readonly id: string
  readonly projectId: string
  readonly turnId: string | null
  readonly status?: string
}

interface BusyOperation {
  readonly projectId: string
  readonly threadId?: string
  path?: string | null
  exclusive: boolean
}

export interface CheckoutPlan {
  readonly base: WorktreeProjectRow
  readonly target: WorktreeProjectRow
  readonly row: CheckoutRow | undefined
  readonly first: boolean
}

export interface CheckoutTask {
  readonly threadId: string
  readonly projectId: string
  readonly instanceId?: string
  readonly provider: string
  readonly text: string
  readonly turnId: string
  readonly controller: AbortController
  readonly plan: CheckoutPlan
  project: ProjectIdentity
  branchWarning?: boolean
}

export interface CheckoutThreadProjection {
  readonly workspaceId?: string
  readonly envMode?: 'local' | 'worktree'
  readonly branch?: string
  readonly isRemote?: boolean
  readonly startFromOrigin?: boolean
  readonly worktreePath?: string | null
  readonly worktreeUnavailable?: boolean
  readonly worktreeCleaned?: boolean
  readonly preparingWorktree?: boolean
  readonly canDeleteWorktree?: boolean
}

export interface CheckoutsGenerators {
  readonly hasWriter: () => boolean
  readonly branch?: (options: BranchNameRequest) => Promise<string | null | undefined>
}

export interface CheckoutsRunner {
  readonly release?: (threadId: string) => Promise<unknown> | void
  readonly branchName?: (options: BranchNameRequest) => Promise<string | null | undefined>
}

export interface CheckoutsOptions {
  readonly db: DatabaseSync
  readonly transaction: <T>(action: () => T) => T
  readonly directory: string
  readonly policy: ProjectPolicy
  readonly scratch: ScratchFolders
  readonly available: (project: ProjectIdentity) => boolean
  readonly push: () => void
  readonly runner?: CheckoutsRunner
  readonly generators?: CheckoutsGenerators
}

export interface CheckoutPlanSave {
  readonly envMode: 'local' | 'worktree'
  readonly branch?: string
  readonly isRemote?: boolean
  readonly startFromOrigin?: boolean
}

export type CheckoutUpdateRequest =
  | { readonly type: 'deleteThread'; readonly projectId?: string; readonly threadId: string; readonly expectedWorkspaceId?: string }
  | { readonly type: 'setWorkspace'; readonly projectId: string; readonly threadId: string; readonly envMode: 'local' | 'worktree'; readonly branch?: string; readonly isRemote?: boolean; readonly startFromOrigin?: boolean; readonly previousThreadId?: string }
  | { readonly type: 'switchBranch'; readonly projectId: string; readonly threadId: string; readonly branch?: string; readonly create?: boolean; readonly isRemote?: boolean }

export interface CheckoutsDetailsBinding {
  readonly projectId: string
  readonly threadId: string
  readonly workspaceId: string
}

export interface CheckoutsDetailsContext {
  readonly projectId: string
  readonly threadId: string
  readonly base: string
  readonly cwd: string
  readonly tree: boolean
  readonly item: ThreadRow | undefined
}

export interface CheckoutsService {
  readonly plan: (item: ThreadRow, expected?: string) => CheckoutPlan
  readonly prepare: (task: CheckoutTask) => Promise<void>
  readonly projectThreads: (projects: readonly WorktreeProjectRow[], check?: (project: ProjectIdentity) => boolean) => (item: { readonly id: string; readonly projectId: string; readonly status?: string }) => CheckoutThreadProjection
  readonly refs: (projectId: string) => Promise<{ git: GitWorktreesSnapshot | { isRepo: false; refs: []; worktrees: [] } }>
  readonly update: (request: CheckoutUpdateRequest) => Promise<{ threadId: string } | { warning: string | undefined }>
  readonly assertReady: (projectId: string, threadId?: string, sending?: boolean) => void
  readonly assertRetentionSafe: (projectId: string, threadId: string) => void
  readonly manager: WorktreeManager
  readonly detailsContext: (binding: CheckoutsDetailsBinding, write?: boolean, exclusive?: boolean) => CheckoutsDetailsContext
  readonly withProject: <T>(
    projectId: string,
    run: (operation: BusyOperation) => Promise<T>,
    options?: { readonly threadId?: string; readonly path?: string | null; readonly exclusive?: boolean },
  ) => Promise<T>
  readonly close: () => Promise<PromiseSettledResult<unknown>[]>
  generators?: CheckoutsGenerators
  details?: unknown
}

type SqlRow = Record<string, SQLOutputValue>

const asStr = (value: SQLOutputValue | undefined): string => typeof value === 'string' ? value : ''
const asOptStr = (value: SQLOutputValue | undefined): string | null => typeof value === 'string' ? value : null
const asNum = (value: SQLOutputValue | undefined): number => typeof value === 'number' ? value : Number(value ?? 0)

function toProjectRow(row: SqlRow | undefined): WorktreeProjectRow | undefined {
  if (!row) return undefined
  return {
    id: asStr(row.id), name: asStr(row.name), path: asStr(row.path),
    device: asStr(row.device), inode: asStr(row.inode), scratch: asNum(row.scratch),
  }
}

function toThreadRow(row: SqlRow | undefined): ThreadRow | undefined {
  if (!row) return undefined
  return {
    id: asStr(row.id), projectId: asStr(row.projectId),
    turnId: asOptStr(row.turnId), status: typeof row.status === 'string' ? row.status : undefined,
  }
}

function toCheckoutRow(row: SqlRow | undefined): CheckoutRow | undefined {
  if (!row) return undefined
  return {
    threadId: asStr(row.threadId), id: asStr(row.id),
    mode: row.mode === 'worktree' ? 'worktree' : 'local',
    branch: asStr(row.branch), isRemote: asNum(row.isRemote),
    startFromOrigin: asNum(row.startFromOrigin), path: asOptStr(row.path),
    device: asOptStr(row.device), inode: asOptStr(row.inode), cleaned: asNum(row.cleaned),
  }
}

const unavailable = '工作树已移动、被替换或不再属于当前项目。'
const changed = '工作区已变化，请核对当前会话。'
const pendingTree = (row: CheckoutRow | undefined): boolean => row?.mode === 'worktree' && !row.path
const directoryOf = (project: WorktreeProjectRow, row: CheckoutRow | ProjectBinding | undefined): WorktreeProjectRow => row?.path
  ? { ...project, name: basename(row.path), path: row.path, device: row.device ?? '', inode: row.inode ?? '' }
  : project
const inside = (path: string, root: string): boolean => path === root || path.startsWith(root + sep)

// Sessions can share a checkout. Only operations that replace or remove files need it idle.
export function checkouts({ db, transaction, directory, policy, scratch, available, push, runner, generators }: CheckoutsOptions): CheckoutsService {
  const root = join(dirname(realpathSync.native(directory)), DESKTOP.files.worktrees)
  const project = db.prepare('SELECT * FROM project WHERE id=?')
  const thread = db.prepare('SELECT * FROM thread WHERE id=?')
  const checkout = db.prepare('SELECT * FROM checkout WHERE threadId=?')
  const running = db.prepare(`SELECT DISTINCT h.projectId,h.id,t.status FROM thread h JOIN turn t ON h.id=t.threadId WHERE t.status IN ${locked}`)
  const active = db.prepare(`SELECT 1 FROM turn WHERE threadId=? AND status IN ${locked} AND (status!='background' OR ?)`)
  const busy = new Map<BusyOperation, Promise<unknown>>()
  const reads = new Map<string, Promise<GitWorktreesSnapshot>>()
  const manager = worktreeManager({ db, transaction, root, available, bind, checkFree, withProject, release: runner?.release })

  function resolve(id: string): WorktreeProjectRow {
    const item = toProjectRow(project.get(id) as SqlRow | undefined)
    if (!item || !available(item)) reject('项目目录已变化，无法发送。')
    if (item.scratch && item.path !== scratch.root) reject(changed)
    return item
  }

  function bind(path: string): ProjectBinding {
    try { return bindProject(path, policy) } catch { reject(unavailable) }
  }

  function checkFree(target: { readonly path: string }): void {
    for (const task of running.all() as SqlRow[]) {
      const row = toCheckoutRow(checkout.get(task.id) as SqlRow | undefined)
      if (pendingTree(row) || row?.cleaned) continue
      const base = toProjectRow(project.get(task.projectId) as SqlRow | undefined)
      if (!base) continue
      const other = directoryOf(base, row)
      if (available(other) && projectsOverlap(target, other)) reject('此目录有任务在运行，暂时无法切换分支、拉取或删除工作树。')
    }
  }

  function save(id: string, plan: CheckoutPlanSave, binding: ProjectBinding | WorktreeProjectRow | undefined): void {
    if (binding) manager.assertOutsideRemoval(binding.path)
    const previous = toCheckoutRow(checkout.get(id) as SqlRow | undefined)
    if (plan.envMode === 'worktree' || (previous?.path ?? null) !== (binding?.path ?? null)) {
      // A new cwd needs a fresh CLI session and the normal conversation handoff.
      db.prepare("UPDATE providerSession SET sessionId='',seenSeq=0,appliedModel='' WHERE threadId=?").run(id)
      db.prepare('DELETE FROM contextUsage WHERE threadId=?').run(id)
    }
    db.prepare(`INSERT OR REPLACE INTO checkout(threadId,id,mode,branch,isRemote,startFromOrigin,path,device,inode)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id, randomUUID(), plan.envMode, plan.branch || '', Number(!!plan.isRemote),
      Number(!!plan.startFromOrigin), binding?.path ?? null, binding?.device ?? null, binding?.inode ?? null)
    db.prepare('UPDATE thread SET updatedAt=? WHERE id=?').run(now(), id)
  }

  const shared = db.prepare(`SELECT path FROM checkout WHERE threadId<>? AND path IS NOT NULL
    UNION ALL SELECT path FROM project`)
  const all = db.prepare('SELECT * FROM checkout')

  function projectThreads(projects: readonly WorktreeProjectRow[], check: (project: ProjectIdentity) => boolean = available) {
    // A streamed turn produces many snapshots. Read checkout ownership once
    // per snapshot and validate a shared directory only once per identity.
    const rows = (all.all() as SqlRow[]).map(raw => toCheckoutRow(raw)!)
    const byThread = new Map(rows.map(row => [row.threadId, row]))
    const pathCounts = new Map<string, number>()
    for (const p of projects) pathCounts.set(p.path, (pathCounts.get(p.path) ?? 0) + 1)
    for (const row of rows) {
      if (row.path) pathCounts.set(row.path, (pathCounts.get(row.path) ?? 0) + 1)
    }
    const sortedPaths = [...pathCounts.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const scratchId = projects.find(p => p.scratch)?.id
    const valid = new Map<string, boolean>()
    return (item: { readonly id: string; readonly projectId: string; readonly status?: string }): CheckoutThreadProjection => {
      const row = byThread.get(item.id)
      if (!row) return {}
      const key = `${row.path}\0${row.device}\0${row.inode}`
      if (row.path && !row.cleaned && !valid.has(key)) {
        const identity = { path: row.path, name: basename(row.path), device: row.device, inode: row.inode }
        valid.set(key, check(identity))
      }
      const missing = !!row.path && !row.cleaned && !valid.get(key)
      const canDelete = item.projectId !== scratchId && !!row.path && !row.cleaned && !missing &&
        (pathCounts.get(row.path) ?? 0) <= 1 && !hasPrefixed(sortedPaths, row.path + sep)
      return {
        workspaceId: row.id, envMode: row.mode, branch: row.branch, isRemote: !!row.isRemote,
        startFromOrigin: !pendingTree(row) || !!row.startFromOrigin, worktreePath: row.path, worktreeUnavailable: missing,
        worktreeCleaned: !!row.cleaned,
        preparingWorktree: (pendingTree(row) || !!row.cleaned) && item.status === 'starting',
        canDeleteWorktree: canDelete,
      }
    }
  }

  function assertReady(projectId: string, threadId?: string, sending = false): void {
    for (const op of busy.keys()) {
      if (sending && op.path && !op.exclusive) continue
      if (op.projectId === projectId && (!threadId || op.threadId === threadId)) reject('正在更新工作区，请稍后重试。')
    }
  }

  function assertRetentionSafe(projectId: string, threadId: string): void {
    const base = resolve(projectId)
    const row = toCheckoutRow(checkout.get(threadId) as SqlRow | undefined)
    if (row?.path && !row.cleaned && !available(directoryOf(base, row))) reject(unavailable)
    checkDirectory(row?.path || base.path)
  }

  function checkDirectory(path: string, write = false): void {
    manager.assertOutsideRemoval(path)
    for (const op of busy.keys()) {
      if (op.path && (write || op.exclusive) && (inside(path, op.path) || inside(op.path, path))) {
        reject('此工作目录正在更新，请稍后重试。')
      }
    }
  }

  function plan(item: ThreadRow, expected?: string): CheckoutPlan {
    assertReady(item.projectId, item.id, true)
    const base = resolve(item.projectId)
    const row = toCheckoutRow(checkout.get(item.id) as SqlRow | undefined)
    if (expected !== undefined && expected !== row?.id) reject(changed)
    if (active.get(item.id, 0)) reject('此会话仍有工作在进行。')
    const target = directoryOf(base, row)
    if (base.scratch && row && (!row.path || dirname(row.path) !== base.path || row.cleaned)) reject(changed)
    if (row?.path && !row.cleaned && !available(target)) reject(unavailable)
    if (!pendingTree(row) && !row?.cleaned) checkDirectory(target.path)
    return { base, target, row, first: !item.turnId }
  }

  async function provision(task: CheckoutTask, signal: AbortSignal): Promise<void> {
    const { base, row, first } = task.plan
    if (!row) reject(changed)
    const stop = new AbortController()
    let proposed: Promise<string | null | undefined> | undefined
    try {
      const created = row.cleaned ? await restoreWorktree(base.path, row.path ?? '', row.branch, root, {
        signal,
        beforeCreate(path) {
          if (!available(base) || toCheckoutRow(checkout.get(task.threadId) as SqlRow | undefined)?.id !== row.id) reject(changed)
          try { checkDestinationPath(path, policy) } catch { reject(unavailable) }
        },
      }) : await createWorktree(base.path, {
        baseRef: row.branch, isRemote: !!row.isRemote, startFromOrigin: !!row.startFromOrigin, signal,
        beforeCreate(path) {
          try { checkDestinationPath(path, policy) } catch { reject('工作树存放目录不可用。') }
          const generate = generators?.hasWriter() ? generators.branch
            : task.provider === 'codex' && runner?.branchName ? runner.branchName : undefined
          if (first && generate) {
            proposed = generate({
              projectId: task.projectId, instanceId: task.instanceId, cwd: base.path, text: draftSummary(task.text),
              signal: AbortSignal.any([stop.signal, signal]),
            }).catch(() => null)
          }
        },
      }, root)
      const binding = bind(created.path)
      const name = await proposed
      if (name && !signal.aborted && available(base) && available(binding)) {
        try {
          const renamed = await renameWorktreeBranch(base.path, created.path, created.branch, name)
          created.branch = renamed.branch
        } catch { task.branchWarning = true }
      } else if (proposed && !signal.aborted) task.branchWarning = true
      const actual = await checkWorktree(base.path, created.path)
      if (actual.branch !== created.branch) reject(changed)
      // Keep a successfully created tree bound even if the user cancelled
      // while the branch name was being generated. Retry must not fork again.
      transaction(() => {
        if (toCheckoutRow(checkout.get(task.threadId) as SqlRow | undefined)?.id !== row.id || !available(base) || !available(binding)) reject(changed)
        save(task.threadId, { envMode: 'local', branch: created.branch ?? '' }, binding)
        if (row.cleaned) {
          db.prepare('UPDATE checkout SET cleaned=0,device=?,inode=? WHERE path=? AND branch=? AND cleaned=1')
            .run(binding.device, binding.inode, binding.path, created.branch)
        }
        const notice = (text: string): void => {
          db.prepare(`INSERT INTO message(id,threadId,turnId,role,title,text,status)
            VALUES(?,?,?,'notice','',?,'')`).run(randomUUID(), task.threadId, task.turnId, text)
        }
        if (task.branchWarning) notice('工作树分支未能自动命名，保留了临时名称。')
        if ('submoduleWarning' in created && created.submoduleWarning) notice('工作树的子模块未能全部检出，请检查子模块状态。')
      })
      task.project = directoryOf(base, binding)
      push()
    } finally {
      stop.abort()
      await proposed
    }
  }

  // Called after accepting the first message. Git I/O never holds the SQLite
  // write transaction. A failed or interrupted checkout cannot launch a CLI.
  async function prepare(task: CheckoutTask): Promise<void> {
    const { base, row } = task.plan
    const signal = task.controller.signal
    signal.throwIfAborted()
    if (!available(base)) reject('项目目录已变化，未启动执行器。')
    if (base.scratch) {
      if (!row) {
        // Claim once after the first send has been accepted. Forks inherit
        // the source binding, and retries resume in the same directory.
        const binding = scratch.claim(draftSummary(task.text), task.threadId)
        transaction(() => {
          if (!available(base) || !available(binding) || checkout.get(task.threadId)) reject(changed)
          save(task.threadId, { envMode: 'local' }, binding)
        })
        task.project = directoryOf(base, binding)
        push()
      } else scratch.checkRoot()
    } else if (pendingTree(row) || row?.cleaned) {
      await provision(task, signal)
    } else if (row?.path) {
      const actual = await checkWorktree(base.path, row.path)
      if (actual.branch !== row.branch) {
        transaction(() => db.prepare('UPDATE checkout SET branch=? WHERE path=? AND cleaned=0').run(actual.branch || '', row.path))
        push()
      }
    }
    signal.throwIfAborted()
    if (!available(base) || !available(task.project)) reject(unavailable)
    checkDirectory(task.project.path)
  }

  async function refs(projectId: string): Promise<{ git: GitWorktreesSnapshot | { isRepo: false; refs: []; worktrees: [] } }> {
    const base = resolve(projectId)
    if (base.scratch) return { git: { isRepo: false, refs: [], worktrees: [] } }
    let pending = reads.get(projectId)
    if (!pending) {
      pending = gitWorktrees(base.path).finally(() => reads.delete(projectId))
      reads.set(projectId, pending)
    }
    const git = await pending
    if (!available(base)) reject(changed)
    if (Buffer.byteLength(JSON.stringify(git)) > DESKTOP.work.maxResponseBytes - DESKTOP.work.maxRequestBytes) {
      reject('仓库分支过多，无法加载列表。')
    }
    return { git }
  }

  async function change(request: Exclude<CheckoutUpdateRequest, { type: 'deleteThread' }>, operation: BusyOperation): Promise<{ threadId: string }> {
    const { threadId: id, type, branch, projectId } = request
    const item = toThreadRow(thread.get(id) as SqlRow | undefined)
    if (!item || item.projectId !== projectId || active.get(id, 1)) reject(changed)
    const base = resolve(projectId)
    if (base.scratch) reject('无项目会话使用独立目录，无法切换项目工作树。')
    const previous = toCheckoutRow(checkout.get(id) as SqlRow | undefined)
    let next: CheckoutPlanSave
    let binding: ProjectBinding | WorktreeProjectRow | undefined
    let source: CheckoutRow | undefined
    if (type === 'setWorkspace') {
      if (request.envMode === 'worktree') {
        if (request.previousThreadId) reject(changed)
        const git = await gitWorktrees(base.path)
        const ref = git.refs.find(r => r.name === branch && r.isRemote === request.isRemote)
        if (!ref) reject('找不到工作树的起始分支。')
        next = request
      } else if (request.previousThreadId) {
        const previousThread = toThreadRow(thread.get(request.previousThreadId) as SqlRow | undefined)
        source = toCheckoutRow(checkout.get(request.previousThreadId) as SqlRow | undefined)
        if (previousThread?.projectId !== projectId || !source?.path || source.cleaned || !available(directoryOf(base, source))) reject(unavailable)
        const actual = await checkWorktree(base.path, source.path)
        binding = directoryOf(base, source)
        next = { envMode: 'local', branch: actual.branch ?? '' }
      } else next = { envMode: 'local' }
    } else if (previous?.path && (previous.cleaned || !available(directoryOf(base, previous)))) {
      // Only the user can select another registered checkout. Never run a
      // switch in a vanished directory or in its replacement.
      if (request.create || request.isRemote || !branch) reject(unavailable)
      const git = await gitWorktrees(base.path)
      const target = git.worktrees.find(tree => tree.branch === branch && tree.path !== previous.path)
      if (!target || (await checkWorktree(base.path, target.path)).branch !== branch) reject(unavailable)
      if (target.path !== base.path) binding = bind(target.path)
      next = { envMode: 'local', branch }
    } else {
      if (!branch) reject('请选择分支。')
      const actual = await switchBranch(base.path, previous?.path, {
        branch, create: request.create, isRemote: request.isRemote,
        beforeSwitch(path) {
          checkDirectory(path, true)
          if (!available(base) || (path !== base.path && (path !== previous?.path || !available(directoryOf(base, previous))))) reject(changed)
          checkFree(bind(path))
          operation.path = path
          operation.exclusive = true
        },
      })
      if (actual.path !== base.path) binding = bind(actual.path)
      next = { envMode: 'local', branch: actual.branch ?? '' }
    }
    if (!operation.path && next.envMode === 'local') checkDirectory(binding?.path || base.path)
    transaction(() => {
      if (!available(base) || (binding && !available(binding)) || toThreadRow(thread.get(id) as SqlRow | undefined)?.projectId !== projectId ||
          toCheckoutRow(checkout.get(id) as SqlRow | undefined)?.id !== previous?.id ||
          (source && toCheckoutRow(checkout.get(source.threadId) as SqlRow | undefined)?.id !== source.id)) reject(changed)
      save(id, next, binding)
      if (type === 'switchBranch') {
        db.prepare(`UPDATE checkout SET branch=? WHERE path IS ? AND mode='local' AND cleaned=0
          AND threadId IN (SELECT id FROM thread WHERE projectId=?)`).run(next.branch || '', binding?.path ?? null, projectId)
      }
    })
    return { threadId: id }
  }

  async function remove(request: Extract<CheckoutUpdateRequest, { type: 'deleteThread' }>): Promise<{ warning: string | undefined }> {
    const { threadId: id, expectedWorkspaceId } = request
    const item = toThreadRow(thread.get(id) as SqlRow | undefined)
    const row = toCheckoutRow(checkout.get(id) as SqlRow | undefined)
    if (!item || !row?.path || row.cleaned || row.id !== expectedWorkspaceId ||
        (shared.all(id) as SqlRow[]).some(other => inside(asStr(other.path), row.path!))) reject(changed)
    const base = resolve(item.projectId)
    if (base.scratch) reject(changed)
    const target = directoryOf(base, row)
    if (!available(target)) reject(unavailable)
    checkFree(target)
    let warning: string | undefined
    try {
      await removeWorktree(base.path, row.path, () => {
        if (!available(base) || !available(target) ||
            (shared.all(id) as SqlRow[]).some(other => inside(asStr(other.path), row.path!))) reject(changed)
        checkFree(target)
      })
    }
    catch (error) { warning = error instanceof WorkError ? error.message : '无法移除工作树，已保留目录。' }
    transaction(() => db.prepare('DELETE FROM thread WHERE id=?').run(id))
    return { warning }
  }

  function withProject<T>(
    projectId: string,
    run: (operation: BusyOperation) => Promise<T>,
    { threadId, path, exclusive = false }: { readonly threadId?: string; readonly path?: string | null; readonly exclusive?: boolean } = {},
  ): Promise<T> {
    if (!projectId) reject(changed)
    if (threadId) assertReady(projectId, threadId)
    if (path) checkDirectory(path, true)
    const operation: BusyOperation = { projectId, threadId, path, exclusive }
    const done = run(operation).finally(() => busy.delete(operation))
    busy.set(operation, done)
    return done
  }

  function update(request: CheckoutUpdateRequest): Promise<{ threadId: string } | { warning: string | undefined }> {
    const { threadId } = request
    const id = request.projectId ?? toThreadRow(thread.get(threadId) as SqlRow | undefined)?.projectId ?? ''
    if (request.type === 'deleteThread') {
      const row = toCheckoutRow(checkout.get(threadId) as SqlRow | undefined)
      return withProject(id, () => remove(request), { threadId, path: row?.path, exclusive: true })
    }
    return withProject(id, operation => change(request, operation), { threadId })
  }

  // Bind every details request to a host-owned directory. Unsaved drafts
  // have no database row and may only target their selected project root.
  function detailsContext({ projectId, threadId, workspaceId }: CheckoutsDetailsBinding, write = false, exclusive = false): CheckoutsDetailsContext {
    const base = resolve(projectId)
    const item = toThreadRow(thread.get(threadId) as SqlRow | undefined)
    const row = toCheckoutRow(checkout.get(threadId) as SqlRow | undefined)
    if ((item && item.projectId !== projectId) || (row?.id || '') !== workspaceId || row?.cleaned) reject(changed)
    if (base.scratch && (!row?.path || dirname(row.path) !== base.path)) reject('发送首条消息后才能使用会话目录。')
    const target = directoryOf(base, row)
    if (!available(target)) reject(unavailable)
    manager.assertOutsideRemoval(target.path)
    if (write) {
      assertReady(projectId, threadId)
      if (pendingTree(row)) reject('请先创建工作树，或在当前工作副本中操作。')
      if (exclusive) checkFree(target)
    }
    return { projectId, threadId, base: base.scratch ? target.path : base.path, cwd: target.path, tree: !!row?.path && !base.scratch, item }
  }

  return {
    plan, prepare, projectThreads, refs, update, assertReady, assertRetentionSafe, manager, detailsContext, withProject,
    close: () => Promise.allSettled([manager.close(), ...busy.values(), ...reads.values()]),
  }
}
