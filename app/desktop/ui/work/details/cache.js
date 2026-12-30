// Bounded, ownership-isolated cache for thread details.
// Shareable: git (projectId + projectPath + cwd), scripts (projectId).
// Private: usage, repositories (pinned flags), runtime (jobs/servers), turn state.
const EMPTY_ARR = Object.freeze([])
const EMPTY_RUNTIME = Object.freeze({ servers: EMPTY_ARR, jobs: EMPTY_ARR })

export function makeSessionKeys(project, thread, cwd, terminalOnly) {
  const projectId = project.id, projectPath = project.path || '', workspaceId = thread.workspaceId || '', dir = cwd || ''
  return {
    projectId, projectPath, threadId: thread.id, workspaceId, cwd: dir, terminalOnly: !!terminalOnly,
    sessionKey: JSON.stringify([projectId, projectPath, thread.id, workspaceId, dir, !!terminalOnly]),
    gitKey: !terminalOnly && dir ? JSON.stringify([projectId, projectPath, dir]) : '',
  }
}

const lruGet = (map, key) => {
  if (!key || !map.has(key)) return undefined
  const value = map.get(key)
  map.delete(key); map.set(key, value)
  return value
}
const lruSet = (map, key, value, max) => {
  if (!key) return value
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value)
  return value
}

export function createDetailsCache({ maxGitCache, maxScriptsCache, maxThreadCache, maxBranchCache, now = () => Date.now() }) {
  const gitCache = new Map(), scriptsCache = new Map(), threadCache = new Map(), branchByProject = new Map()
  const liveTokens = new Set(), listeners = new Set()
  const inflight = { info: new Map(), runtime: new Map(), shortcuts: new Map() }
  let globalEpoch = 0, tokenSeq = 0, repoSeq = 0, lastPanelRevision, lastProjects = null, lastThreads = null, lastSessionKey = ''
  let projectPaths = new Map(), threadIds = new Set()
  const emit = ev => { for (const fn of listeners) fn(ev) }
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }

  function clear() {
    globalEpoch++
    for (const tok of liveTokens) tok.cancelled = true
    liveTokens.clear(); inflight.info.clear(); inflight.runtime.clear(); inflight.shortcuts.clear()
    gitCache.clear(); scriptsCache.clear(); threadCache.clear(); branchByProject.clear()
    lastPanelRevision = undefined; lastProjects = lastThreads = null; lastSessionKey = ''
  }

  function invalidateGit(gitKey, projectId) {
    const match = x => gitKey ? x.gitKey === gitKey : x.projectId === projectId
    for (const [k, e] of gitCache) if (gitKey ? k === gitKey : e.projectId === projectId) e.dirty = true
    for (const e of threadCache.values()) if (match(e)) e.infoDirty = true
    for (const t of liveTokens) if (match(t)) { t.gitStale = true; t.threadStale = true }
  }

  function invalidateScripts(projectId) {
    if (projectId === undefined) scriptsCache.clear(); else scriptsCache.delete(projectId)
    for (const t of liveTokens) if (projectId === undefined || t.projectId === projectId) t.scriptsStale = true
  }

  function invalidateSession(sessionKey, { info = false, runtime = false } = {}) {
    const e = threadCache.get(sessionKey)
    if (e) { if (info) e.infoDirty = true; if (runtime) e.runtimeDirty = true }
    for (const t of liveTokens) {
      if (t.sessionKey !== sessionKey) continue
      if (info) t.threadStale = true
      if (runtime) t.runtimeStale = true
    }
  }

  function invalidateAction(keys, action, hasRepository = false) {
    if (action === 'imports') return
    if (action === 'git') {
      if (!hasRepository) invalidateGit(keys.gitKey)
      else {
        const e = threadCache.get(keys.sessionKey)
        if (e) e.infoDirty = true
        for (const t of liveTokens) if (t.sessionKey === keys.sessionKey) { t.gitStale = true; t.threadStale = true }
      }
      invalidateSession(keys.sessionKey, { info: true })
      emit({ type: 'invalidate', gitKey: keys.gitKey, projectId: keys.projectId, sessionKey: keys.sessionKey })
    } else if (action === 'pin') {
      invalidateSession(keys.sessionKey, { info: true })
    } else if (action === 'saveScript' || action === 'deleteScript' || action === 'run') {
      invalidateScripts(keys.projectId)
      invalidateSession(keys.sessionKey, { info: true, runtime: action === 'run' })
      emit({ type: 'invalidate', projectId: keys.projectId, sessionKey: keys.sessionKey })
    } else if (action === 'stopJob' || action === 'stopServer' || action === 'stdin') {
      invalidateSession(keys.sessionKey, { runtime: true })
    }
  }

  function forceRefresh(keys, { info = true, runtime = false, scripts = true } = {}) {
    if (info && keys.gitKey) invalidateGit(keys.gitKey)
    if (scripts && !keys.terminalOnly) invalidateScripts(keys.projectId)
    invalidateSession(keys.sessionKey, { info, runtime })
  }

  function ensureThread(keys) {
    let e = lruGet(threadCache, keys.sessionKey)
    if (!e) {
      e = { ...keys, cwd: '', tree: undefined, git: undefined, gitError: '', usage: undefined, repositories: undefined,
        infoAt: 0, infoDirty: true, repoSeq: 0, runtime: EMPTY_RUNTIME, runtimeAt: 0, runtimeScanAt: 0, runtimeDirty: true,
        status: undefined, turnId: undefined }
      lruSet(threadCache, keys.sessionKey, e, maxThreadCache)
    }
    return e
  }

  function sync(view, keys) {
    if (!view?.state?.details || view.disconnected) { clear(); return }
    const projects = view.state.projects || EMPTY_ARR, threads = view.state.threads || EMPTY_ARR
    const sessionChanged = !!keys && keys.sessionKey !== lastSessionKey
    // Skip rebuilding lookup sets and sweeping caches on streaming renders when projects/threads refs are unchanged.
    if (projects !== lastProjects || threads !== lastThreads) {
      lastProjects = projects; lastThreads = threads
      projectPaths = new Map()
      for (const p of projects) projectPaths.set(p.id, p.unavailable ? null : (p.path || ''))
      threadIds = new Set(threads.map(t => t.id))
      for (const [k, e] of gitCache) if (projectPaths.get(e.projectId) !== e.projectPath) gitCache.delete(k)
      for (const [pid, e] of scriptsCache) if (projectPaths.get(pid) !== e.projectPath) scriptsCache.delete(pid)
      for (const pid of branchByProject.keys()) if (projectPaths.get(pid) == null) branchByProject.delete(pid)
      for (const [k, e] of threadCache) {
        const alive = threadIds.has(e.threadId) || (keys && k === keys.sessionKey)
        if (!alive || projectPaths.get(e.projectId) !== e.projectPath || (keys && e.threadId === keys.threadId && k !== keys.sessionKey)) threadCache.delete(k)
      }
      for (const t of liveTokens) {
        if (projectPaths.get(t.projectId) !== t.projectPath) t.gitStale = t.scriptsStale = t.threadStale = t.runtimeStale = true
        else if ((!threadIds.has(t.threadId) && (!keys || t.sessionKey !== keys.sessionKey)) || (keys && t.threadId === keys.threadId && t.sessionKey !== keys.sessionKey)) {
          t.threadStale = t.runtimeStale = true
        }
      }
    } else if (sessionChanged) {
      for (const [k, e] of threadCache) if (e.threadId === keys.threadId && k !== keys.sessionKey) threadCache.delete(k)
      for (const t of liveTokens) if (t.threadId === keys.threadId && t.sessionKey !== keys.sessionKey) t.threadStale = t.runtimeStale = true
    }

    const panelRev = view.state.panelRevision
    if (lastPanelRevision !== undefined && panelRev !== lastPanelRevision) {
      invalidateScripts()
      for (const e of gitCache.values()) e.dirty = true
      for (const e of threadCache.values()) { e.infoDirty = true; e.runtimeDirty = true }
      for (const t of liveTokens) { t.gitStale = t.threadStale = t.runtimeStale = true }
    }
    lastPanelRevision = panelRev
    if (!keys) return
    lastSessionKey = keys.sessionKey

    const branch = view.git?.currentBranch
    if (branch !== undefined) {
      const prev = branchByProject.get(keys.projectId)
      if (prev !== branch) {
        if (prev !== undefined) invalidateGit(null, keys.projectId)
        lruSet(branchByProject, keys.projectId, branch, maxBranchCache)
      }
    }
    if (keys.terminalOnly) { threadCache.delete(keys.sessionKey); return }

    const existing = sessionChanged ? lruGet(threadCache, keys.sessionKey) : threadCache.get(keys.sessionKey)
    const status = view.thread?.status, turnId = view.thread?.turnId
    if (!existing) { const c = ensureThread(keys); c.status = status; c.turnId = turnId; return }
    if (existing.status !== status || existing.turnId !== turnId) {
      existing.status = status; existing.turnId = turnId; existing.infoDirty = existing.runtimeDirty = true
      if (keys.gitKey) invalidateGit(keys.gitKey)
      for (const t of liveTokens) if (t.sessionKey === keys.sessionKey) t.gitStale = t.threadStale = t.runtimeStale = true
    }
  }

  function begin(kind, keys, dedupeKey, track) {
    const tok = {
      id: ++tokenSeq, kind, sessionKey: keys.sessionKey, gitKey: keys.gitKey, projectId: keys.projectId,
      projectPath: keys.projectPath, threadId: keys.threadId, cwd: keys.cwd, terminalOnly: keys.terminalOnly,
      globalEpoch, dedupeKey, cancelled: false, gitStale: false, scriptsStale: false, threadStale: false, runtimeStale: false,
    }
    liveTokens.add(tok)
    if (track && dedupeKey) inflight[kind].set(dedupeKey, tok)
    return tok
  }

  const getInflight = (kind, dedupeKey) => {
    const tok = inflight[kind].get(dedupeKey)
    if (!tok || tok.cancelled || tok.globalEpoch !== globalEpoch) return null
    if (kind === 'info' ? (tok.gitStale || tok.scriptsStale || tok.threadStale) : kind === 'runtime' ? tok.runtimeStale : tok.scriptsStale) return null
    return tok
  }

  // Stamp superseding stale flags directly on older live tokens so LRU eviction cannot erase them.
  function markSuperseded(token, gitUpdated, scriptsUpdated, threadUpdated) {
    for (const tok of liveTokens) {
      if (tok.id >= token.id) continue
      if (gitUpdated && tok.gitKey === token.gitKey) tok.gitStale = true
      if (scriptsUpdated && tok.projectId === token.projectId) tok.scriptsStale = true
      if (threadUpdated && tok.sessionKey === token.sessionKey && tok.kind === token.kind) {
        if (token.kind === 'info') { tok.threadStale = true; tok.gitStale = true }
        else tok.runtimeStale = true
      }
    }
  }

  const dropToken = tok => {
    if (!liveTokens.delete(tok)) return false
    if (tok.dedupeKey && inflight[tok.kind].get(tok.dedupeKey) === tok) inflight[tok.kind].delete(tok.dedupeKey)
    return true
  }

  function finish(token, data, { logOnly = false } = {}) {
    const none = { applied: false, gitUpdated: false, scriptsUpdated: false, threadUpdated: false }
    if (!dropToken(token) || !data || token.cancelled || token.globalEpoch !== globalEpoch || token.terminalOnly) return none
    if (projectPaths.get(token.projectId) !== token.projectPath) return none
    const ts = now()
    let gitUpdated = false, scriptsUpdated = false, threadUpdated = false
    if ((token.kind === 'shortcuts' || token.kind === 'info') && !token.scriptsStale && Array.isArray(data.scripts)) {
      lruSet(scriptsCache, token.projectId, { projectId: token.projectId, projectPath: token.projectPath, scripts: data.scripts, at: ts, dirty: false }, maxScriptsCache)
      scriptsUpdated = true
    }
    const threadAlive = threadIds.has(token.threadId) || threadCache.has(token.sessionKey)
    if (token.kind === 'info') {
      const cwdMatches = data.cwd === token.cwd
      if (!token.gitStale && token.gitKey && cwdMatches) {
        lruSet(gitCache, token.gitKey, { projectId: token.projectId, projectPath: token.projectPath, cwd: data.cwd, tree: data.tree, git: data.git, gitError: data.gitError || '', at: ts, dirty: false }, maxGitCache)
        gitUpdated = true
      }
      if (!token.threadStale && threadAlive) {
        const e = ensureThread(token)
        e.cwd = data.cwd; e.tree = data.tree; e.git = cwdMatches ? undefined : data.git; e.gitError = cwdMatches ? '' : (data.gitError || '')
        e.usage = data.usage; e.repositories = data.repositories; e.infoAt = ts; e.infoDirty = false; e.repoSeq = ++repoSeq
        threadUpdated = true
      }
    } else if (token.kind === 'runtime' && !token.runtimeStale && threadAlive) {
      const e = ensureThread(token)
      e.runtime = { ...e.runtime, ...data }; e.runtimeAt = ts; e.runtimeDirty = false
      if (!logOnly) e.runtimeScanAt = ts
      threadUpdated = true
    }
    if (gitUpdated || scriptsUpdated || threadUpdated) markSuperseded(token, gitUpdated, scriptsUpdated, threadUpdated)
    return { applied: gitUpdated || scriptsUpdated || threadUpdated, gitUpdated, scriptsUpdated, threadUpdated }
  }

  const fail = token => dropToken(token) && !token.cancelled && token.globalEpoch === globalEpoch

  function readInfo(keys) {
    if (!keys || keys.terminalOnly) return null
    const g = keys.gitKey ? gitCache.get(keys.gitKey) : undefined, s = scriptsCache.get(keys.projectId), t = threadCache.get(keys.sessionKey)
    if (!g && !s && !t?.infoAt) return null
    const priv = t?.git !== undefined || !!t?.gitError
    return { cwd: t?.cwd || g?.cwd || '', tree: t?.tree ?? g?.tree, git: priv ? t.git : g?.git,
      gitError: priv ? t.gitError : (g?.gitError || ''), scripts: s?.scripts || [], usage: t?.usage, repositories: t?.repositories }
  }

  const remaining = (at, intervalMs) => { const age = now() - at; return age < 0 || age >= intervalMs ? 0 : intervalMs - age }
  const infoDelay = (keys, intervalMs) => {
    if (!keys || keys.terminalOnly) return intervalMs
    const t = threadCache.get(keys.sessionKey), g = keys.gitKey ? gitCache.get(keys.gitKey) : undefined, s = scriptsCache.get(keys.projectId)
    const gitReady = (g?.at && !g.dirty) || (t?.git !== undefined && !t.infoDirty)
    if (!t?.infoAt || t.infoDirty || !gitReady || !s?.at || s.dirty) return 0
    return remaining(Math.min(t.infoAt, t.git !== undefined ? t.infoAt : g.at, s.at), intervalMs)
  }
  const runtimeDelay = (keys, intervalMs) => {
    if (!keys || keys.terminalOnly) return intervalMs
    const t = threadCache.get(keys.sessionKey)
    return !t?.runtimeAt || t.runtimeDirty ? 0 : remaining(t.runtimeAt, intervalMs)
  }

  return {
    clear, sync, begin, attachInflight: (tok, p) => { tok.promise = p }, getInflight, finish, fail, subscribe,
    invalidateAction, forceRefresh, readInfo, infoDelay, runtimeDelay,
    readRuntime: keys => keys && !keys.terminalOnly ? (threadCache.get(keys.sessionKey)?.runtime || EMPTY_RUNTIME) : EMPTY_RUNTIME,
    readRepoSeq: keys => keys && !keys.terminalOnly ? (threadCache.get(keys.sessionKey)?.repoSeq || 0) : 0,
    lastScanAt: keys => keys && !keys.terminalOnly ? (threadCache.get(keys.sessionKey)?.runtimeScanAt || 0) : 0,
    needsShortcuts: keys => !!keys && !keys.terminalOnly && !scriptsCache.has(keys.projectId),
    stats: () => ({ git: gitCache.size, scripts: scriptsCache.size, threads: threadCache.size, branches: branchByProject.size, live: liveTokens.size, globalEpoch }),
  }
}
