export const THREAD_MENU_ITEMS = ['rename', 'newWorktreeSession'] as const
export type ThreadMenuItemId = (typeof THREAD_MENU_ITEMS)[number]

export interface WorktreeThreadLike {
  readonly id?: string
  readonly projectId?: string
  readonly isDraft?: boolean
  readonly envMode?: string
  readonly worktreePath?: string
  readonly worktreeUnavailable?: boolean
  readonly worktreeCleaned?: boolean
  readonly preparingWorktree?: boolean
}

export interface WorktreeProjectLike {
  readonly id?: string
  readonly scratch?: boolean
  readonly unavailable?: boolean
}

export interface WorktreeStateLike {
  readonly supportsWorktrees?: boolean
  readonly threads?: readonly WorktreeThreadLike[]
  readonly projects?: readonly WorktreeProjectLike[]
}

export interface ThreadMenuViewLike {
  readonly ready?: boolean
  readonly state?: WorktreeStateLike | null
}

export interface CachedWorktreeEntry {
  readonly path?: string
  readonly branch?: string | null
}

export interface CachedRepoLike {
  readonly isRepo?: boolean
  readonly error?: unknown
  readonly worktrees?: readonly CachedWorktreeEntry[]
}

export type WorktreeTargetFailureReason =
  | 'missing'
  | 'scratch'
  | 'projectUnavailable'
  | 'preparingWorktree'
  | 'worktreeUnavailable'
  | 'worktreeCleaned'
  | 'worktreesUnsupported'

export type WorktreeTargetResult =
  | {
      readonly ok: true
      readonly kind: 'worktree'
      readonly projectId: string
      readonly previousThreadId: string
      readonly worktreePath: string
    }
  | {
      readonly ok: true
      readonly kind: 'local'
      readonly projectId: string
      readonly worktreePath: ''
    }
  | {
      readonly ok: false
      readonly reason: WorktreeTargetFailureReason
      readonly showInMenu: boolean
    }

export interface ThreadContextMenuSpec {
  readonly items: ThreadMenuItemId[]
  readonly disabled: ThreadMenuItemId[]
  readonly target: WorktreeTargetResult
}

export interface ThreadMenuRequestInput {
  readonly items?: readonly unknown[]
  readonly disabled?: readonly unknown[]
  readonly labels?: Readonly<Record<string, unknown>>
}

export interface NormalizedThreadMenuRequest {
  readonly items: ThreadMenuItemId[]
  readonly disabled: ThreadMenuItemId[]
  readonly labels: Record<ThreadMenuItemId, string>
}

const ALLOWED_MENU_ITEMS: ReadonlySet<unknown> = new Set<ThreadMenuItemId>(THREAD_MENU_ITEMS)
const isMenuItemId = (value: unknown): value is ThreadMenuItemId => ALLOWED_MENU_ITEMS.has(value)

export function isReusableWorktreeThread(thread: WorktreeThreadLike | null | undefined): boolean {
  return Boolean(thread?.worktreePath && !thread.worktreeUnavailable && !thread.worktreeCleaned && !thread.preparingWorktree)
}

export function resolveThreadWorktreeTarget(
  state: WorktreeStateLike | null | undefined,
  thread: WorktreeThreadLike | null | undefined,
  project: WorktreeProjectLike | null | undefined,
): WorktreeTargetResult {
  if (!thread || thread.isDraft || !project || thread.projectId !== project.id || typeof project.id !== 'string') {
    return { ok: false, reason: 'missing', showInMenu: false }
  }
  if (project.scratch) {
    return { ok: false, reason: 'scratch', showInMenu: false }
  }
  if (project.unavailable) {
    return { ok: false, reason: 'projectUnavailable', showInMenu: true }
  }
  if (thread.preparingWorktree || (thread.envMode === 'worktree' && !thread.worktreePath)) {
    return { ok: false, reason: 'preparingWorktree', showInMenu: true }
  }
  if (thread.worktreePath) {
    if (thread.worktreeUnavailable) {
      return { ok: false, reason: 'worktreeUnavailable', showInMenu: true }
    }
    if (thread.worktreeCleaned) {
      return { ok: false, reason: 'worktreeCleaned', showInMenu: true }
    }
    if (!state?.supportsWorktrees) {
      return { ok: false, reason: 'worktreesUnsupported', showInMenu: true }
    }
    return {
      ok: true,
      kind: 'worktree',
      projectId: project.id,
      previousThreadId: thread.id ?? '',
      worktreePath: thread.worktreePath,
    }
  }
  return { ok: true, kind: 'local', projectId: project.id, worktreePath: '' }
}

export function threadContextMenuSpec(
  view: ThreadMenuViewLike | null | undefined,
  threadId: string,
): ThreadContextMenuSpec {
  const thread = view?.state?.threads?.find(row => row.id === threadId)
  const project = thread && view?.state?.projects?.find(p => p.id === thread.projectId)
  const target = resolveThreadWorktreeTarget(view?.state, thread, project)
  const items: ThreadMenuItemId[] = ['rename']
  const disabled: ThreadMenuItemId[] = []
  if (!view?.ready || !thread || thread.isDraft) disabled.push('rename')
  if (target.ok || target.showInMenu) {
    items.push('newWorktreeSession')
    if (!view?.ready || !target.ok) disabled.push('newWorktreeSession')
  }
  return { items, disabled, target }
}

export function cachedWorktreeMatches(
  repo: CachedRepoLike | null | undefined,
  path: string | null | undefined,
  branch: string | null | undefined,
): boolean {
  return Boolean(
    repo?.isRepo &&
    !repo.error &&
    path &&
    repo.worktrees?.some(tree => tree.path === path && (tree.branch || '') === (branch || '')),
  )
}

export function normalizeThreadMenuRequest(
  body: ThreadMenuRequestInput = {},
  isEnglish = false,
): NormalizedThreadMenuRequest {
  const items: ThreadMenuItemId[] = []
  if (Array.isArray(body?.items)) {
    for (const id of body.items) {
      if (isMenuItemId(id) && !items.includes(id)) items.push(id)
    }
  }
  if (!items.length) items.push('rename')
  const disabled: ThreadMenuItemId[] = []
  if (Array.isArray(body?.disabled)) {
    for (const id of body.disabled) {
      if (isMenuItemId(id) && !disabled.includes(id)) disabled.push(id)
    }
  }
  const fallback: Record<ThreadMenuItemId, string> = {
    rename: isEnglish ? 'Rename' : '重命名',
    newWorktreeSession: isEnglish ? 'New conversation in this worktree' : '在当前工作树新建会话',
  }
  const labels: Record<ThreadMenuItemId, string> = { rename: fallback.rename, newWorktreeSession: fallback.newWorktreeSession }
  for (const id of THREAD_MENU_ITEMS) {
    const custom = body?.labels?.[id]
    if (typeof custom === 'string' && custom.length) labels[id] = custom
  }
  return { items, disabled, labels }
}
