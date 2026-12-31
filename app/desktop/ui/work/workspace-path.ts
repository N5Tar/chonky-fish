// The shared scratch container is never a thread's working directory.
export interface WorkspacePathProject {
  readonly scratch?: boolean
  readonly unavailable?: boolean
  readonly path?: string
}

export interface WorkspacePathThread {
  readonly worktreePath?: string | null
  readonly worktreeUnavailable?: boolean
  readonly worktreeCleaned?: boolean
}

export function workspacePath(
  project: WorkspacePathProject | null | undefined,
  thread: WorkspacePathThread | null | undefined,
): string | undefined {
  if (project?.scratch) {
    if (project.unavailable || thread?.worktreeUnavailable || thread?.worktreeCleaned) return undefined
    return thread?.worktreePath ?? undefined
  }
  return thread?.worktreePath || project?.path
}
