export const THREAD_MENU_ITEMS = ['rename', 'newWorktreeSession']

export function isReusableWorktreeThread(thread) {
  return Boolean(thread?.worktreePath && !thread.worktreeUnavailable && !thread.worktreeCleaned && !thread.preparingWorktree)
}

export function resolveThreadWorktreeTarget(state, thread, project) {
  if (!thread || thread.isDraft || !project || thread.projectId !== project.id) {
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
      previousThreadId: thread.id,
      worktreePath: thread.worktreePath,
    }
  }
  return { ok: true, kind: 'local', projectId: project.id, worktreePath: '' }
}

export function threadContextMenuSpec(view, threadId) {
  const thread = view?.state?.threads?.find(row => row.id === threadId)
  const project = thread && view?.state?.projects?.find(p => p.id === thread.projectId)
  const target = resolveThreadWorktreeTarget(view?.state, thread, project)
  const items = ['rename']
  const disabled = []
  if (!view?.ready || !thread || thread.isDraft) disabled.push('rename')
  if (target.ok || target.showInMenu) {
    items.push('newWorktreeSession')
    if (!view?.ready || !target.ok) disabled.push('newWorktreeSession')
  }
  return { items, disabled, target }
}

export function cachedWorktreeMatches(repo, path, branch) {
  return Boolean(
    repo?.isRepo &&
    !repo.error &&
    path &&
    repo.worktrees?.some(tree => tree.path === path && (tree.branch || '') === (branch || '')),
  )
}

export function normalizeThreadMenuRequest(body = {}, isEnglish = false) {
  const allowed = new Set(THREAD_MENU_ITEMS)
  const items = []
  if (Array.isArray(body?.items)) {
    for (const id of body.items) {
      if (allowed.has(id) && !items.includes(id)) items.push(id)
    }
  }
  if (!items.length) items.push('rename')
  const disabled = []
  if (Array.isArray(body?.disabled)) {
    for (const id of body.disabled) {
      if (allowed.has(id) && !disabled.includes(id)) disabled.push(id)
    }
  }
  const fallback = {
    rename: isEnglish ? 'Rename' : '重命名',
    newWorktreeSession: isEnglish ? 'New conversation in this worktree' : '在当前工作树新建会话',
  }
  const labels = {}
  for (const id of THREAD_MENU_ITEMS) {
    const custom = body?.labels?.[id]
    labels[id] = typeof custom === 'string' && custom.length ? custom : fallback[id]
  }
  return { items, disabled, labels }
}
