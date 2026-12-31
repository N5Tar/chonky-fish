// Bounded, ownership-isolated cache for thread details.
// Shareable: git (projectId + projectPath + cwd), scripts (projectId).
// Private: usage, repositories (pinned flags), runtime (jobs/servers), turn state.
import type {
  DetailsCacheLimits,
  DetailsCachePayload,
  DetailsInfo,
  DetailsProject,
  DetailsRepository,
  DetailsRuntime,
  DetailsScript,
  DetailsThread,
  DetailsUsage,
  DetailsView,
  GitInfo,
  SessionKeys,
} from './types.ts'

export type CacheRequestKind = 'info' | 'runtime' | 'shortcuts'

export interface CacheInvalidateEvent {
  readonly type: 'invalidate'
  readonly gitKey?: string
  readonly projectId: string
  readonly sessionKey: string
}

export interface CacheToken {
  readonly id: number
  readonly kind: CacheRequestKind
  readonly sessionKey: string
  readonly gitKey: string
  readonly projectId: string
  readonly projectPath: string
  readonly threadId: string
  readonly workspaceId: string
  readonly cwd: string
  readonly terminalOnly: boolean
  readonly globalEpoch: number
  readonly dedupeKey: string
  cancelled: boolean
  gitStale: boolean
  scriptsStale: boolean
  threadStale: boolean
  runtimeStale: boolean
  promise?: Promise<boolean>
}

export interface CacheFinishResult {
  readonly applied: boolean
  readonly gitUpdated: boolean
  readonly scriptsUpdated: boolean
  readonly threadUpdated: boolean
}

export interface CacheStats {
  readonly git: number
  readonly scripts: number
  readonly threads: number
  readonly branches: number
  readonly live: number
  readonly globalEpoch: number
}

interface GitCacheEntry {
  readonly projectId: string
  readonly projectPath: string
  readonly cwd: string
  readonly tree: boolean | undefined
  readonly git: GitInfo | undefined
  readonly gitError: string
  readonly at: number
  dirty: boolean
}

interface ScriptsCacheEntry {
  readonly projectId: string
  readonly projectPath: string
  readonly scripts: readonly DetailsScript[]
  readonly at: number
  dirty: boolean
}

interface ThreadCacheEntry {
  readonly projectId: string
  readonly projectPath: string
  readonly threadId: string
  readonly workspaceId: string
  readonly terminalOnly: boolean
  readonly sessionKey: string
  readonly gitKey: string
  cwd: string
  tree: boolean | undefined
  git: GitInfo | undefined
  gitError: string
  usage: DetailsUsage | undefined
  repositories: readonly DetailsRepository[] | undefined
  infoAt: number
  infoDirty: boolean
  repoSeq: number
  runtime: DetailsRuntime
  runtimeAt: number
  runtimeScanAt: number
  runtimeDirty: boolean
  status: string | undefined
  turnId: string | undefined
}

const EMPTY_ARR: readonly never[] = Object.freeze([])
const EMPTY_RUNTIME: DetailsRuntime = Object.freeze({ servers: EMPTY_ARR, jobs: EMPTY_ARR })

const encodePart = (value: string): string => value.length + ':' + value

export function makeSessionKeys(
  project: Pick<DetailsProject, 'id' | 'path'>,
  thread: Pick<DetailsThread, 'id' | 'workspaceId'>,
  cwd: string | null | undefined,
  terminalOnly: boolean,
): SessionKeys {
  const projectId = project.id
  const projectPath = project.path || ''
  const workspaceId = thread.workspaceId || ''
  const dir = cwd || ''
  const term = !!terminalOnly
  const prefix = encodePart(projectId) + encodePart(projectPath)
  return {
    projectId,
    projectPath,
    threadId: thread.id,
    workspaceId,
    cwd: dir,
    terminalOnly: term,
    sessionKey: prefix + encodePart(thread.id) + encodePart(workspaceId) + encodePart(dir) + (term ? '1' : '0'),
    gitKey: !term && dir ? prefix + encodePart(dir) : '',
  }
}

function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  if (!key) return undefined
  const value = map.get(key)
  if (value === undefined && !map.has(key)) return undefined
  map.delete(key)
  map.set(key, value as V)
  return value
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, max: number): V {
  if (!key) return value
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return value
}

export function createDetailsCache({
  maxGitCache,
  maxScriptsCache,
  maxThreadCache,
  maxBranchCache,
  now = () => Date.now(),
}: DetailsCacheLimits) {
  const gitCache = new Map<string, GitCacheEntry>()
  const scriptsCache = new Map<string, ScriptsCacheEntry>()
  const threadCache = new Map<string, ThreadCacheEntry>()
  const branchByProject = new Map<string, string>()
  const liveTokens = new Set<CacheToken>()
  const listeners = new Set<(event: CacheInvalidateEvent) => void>()
  const inflight: Record<CacheRequestKind, Map<string, CacheToken>> = {
    info: new Map(),
    runtime: new Map(),
    shortcuts: new Map(),
  }
  let globalEpoch = 0
  let tokenSeq = 0
  let repoSeq = 0
  let lastPanelRevision: number | undefined
  let lastProjects: readonly DetailsProject[] | null = null
  let lastThreads: readonly DetailsThread[] | null = null
  let lastSessionKey = ''
  const projectPaths = new Map<string, string | null>()
  const threadIds = new Set<string>()

  const emit = (ev: CacheInvalidateEvent) => {
    for (const fn of listeners) fn(ev)
  }
  const subscribe = (fn: (event: CacheInvalidateEvent) => void) => {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }

  function clear() {
    globalEpoch++
    for (const tok of liveTokens) tok.cancelled = true
    liveTokens.clear()
    inflight.info.clear()
    inflight.runtime.clear()
    inflight.shortcuts.clear()
    gitCache.clear()
    scriptsCache.clear()
    threadCache.clear()
    branchByProject.clear()
    projectPaths.clear()
    threadIds.clear()
    lastPanelRevision = undefined
    lastProjects = null
    lastThreads = null
    lastSessionKey = ''
  }

  function invalidateGit(gitKey: string | null, projectId?: string) {
    if (!gitKey && projectId === undefined) return
    const match = (x: { readonly gitKey: string; readonly projectId: string }) =>
      gitKey ? x.gitKey === gitKey : x.projectId === projectId
    for (const [k, e] of gitCache) if (gitKey ? k === gitKey : e.projectId === projectId) e.dirty = true
    for (const e of threadCache.values()) if (match(e)) e.infoDirty = true
    if (liveTokens.size) {
      for (const t of liveTokens) if (match(t)) { t.gitStale = true; t.threadStale = true }
    }
  }

  function invalidateScripts(projectId?: string) {
    if (projectId === undefined) scriptsCache.clear()
    else scriptsCache.delete(projectId)
    if (liveTokens.size) {
      for (const t of liveTokens) if (projectId === undefined || t.projectId === projectId) t.scriptsStale = true
    }
  }

  function invalidateSession(sessionKey: string, { info = false, runtime = false } = {}) {
    const e = threadCache.get(sessionKey)
    if (e) {
      if (info) e.infoDirty = true
      if (runtime) e.runtimeDirty = true
    }
    if (liveTokens.size) {
      for (const t of liveTokens) {
        if (t.sessionKey !== sessionKey) continue
        if (info) t.threadStale = true
        if (runtime) t.runtimeStale = true
      }
    }
  }

  function invalidateAction(keys: SessionKeys, action: string, hasRepository = false) {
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

  function forceRefresh(keys: SessionKeys, { info = true, runtime = false, scripts = true } = {}) {
    if (info && keys.gitKey) invalidateGit(keys.gitKey)
    if (scripts && !keys.terminalOnly) invalidateScripts(keys.projectId)
    invalidateSession(keys.sessionKey, { info, runtime })
  }

  function ensureThread(keys: SessionKeys): ThreadCacheEntry {
    let e = lruGet(threadCache, keys.sessionKey)
    if (!e) {
      e = {
        projectId: keys.projectId,
        projectPath: keys.projectPath,
        threadId: keys.threadId,
        workspaceId: keys.workspaceId,
        terminalOnly: keys.terminalOnly,
        sessionKey: keys.sessionKey,
        gitKey: keys.gitKey,
        cwd: '',
        tree: undefined,
        git: undefined,
        gitError: '',
        usage: undefined,
        repositories: undefined,
        infoAt: 0,
        infoDirty: true,
        repoSeq: 0,
        runtime: EMPTY_RUNTIME,
        runtimeAt: 0,
        runtimeScanAt: 0,
        runtimeDirty: true,
        status: undefined,
        turnId: undefined,
      }
      lruSet(threadCache, keys.sessionKey, e, maxThreadCache)
    }
    return e
  }

  function sync(view: DetailsView | null | undefined, keys?: SessionKeys | null) {
    if (!view?.state?.details || view.disconnected) { clear(); return }
    const projects = view.state.projects || EMPTY_ARR
    const threads = view.state.threads || EMPTY_ARR
    const sessionChanged = !!keys && keys.sessionKey !== lastSessionKey
    // Skip rebuilding lookup sets and sweeping caches on streaming renders when projects/threads refs are unchanged.
    if (projects !== lastProjects || threads !== lastThreads) {
      lastProjects = projects
      lastThreads = threads
      projectPaths.clear()
      for (const p of projects) projectPaths.set(p.id, p.unavailable ? null : (p.path || ''))
      threadIds.clear()
      for (const t of threads) threadIds.add(t.id)
      for (const [k, e] of gitCache) if (projectPaths.get(e.projectId) !== e.projectPath) gitCache.delete(k)
      for (const [pid, e] of scriptsCache) if (projectPaths.get(pid) !== e.projectPath) scriptsCache.delete(pid)
      for (const pid of branchByProject.keys()) if (projectPaths.get(pid) == null) branchByProject.delete(pid)
      for (const [k, e] of threadCache) {
        const alive = threadIds.has(e.threadId) || (!!keys && k === keys.sessionKey)
        if (!alive || projectPaths.get(e.projectId) !== e.projectPath || (keys && e.threadId === keys.threadId && k !== keys.sessionKey)) {
          threadCache.delete(k)
        }
      }
      if (liveTokens.size) {
        for (const t of liveTokens) {
          if (projectPaths.get(t.projectId) !== t.projectPath) {
            t.gitStale = t.scriptsStale = t.threadStale = t.runtimeStale = true
          } else if ((!threadIds.has(t.threadId) && (!keys || t.sessionKey !== keys.sessionKey)) ||
            (keys && t.threadId === keys.threadId && t.sessionKey !== keys.sessionKey)) {
            t.threadStale = t.runtimeStale = true
          }
        }
      }
    } else if (sessionChanged && keys) {
      for (const [k, e] of threadCache) if (e.threadId === keys.threadId && k !== keys.sessionKey) threadCache.delete(k)
      if (liveTokens.size) {
        for (const t of liveTokens) if (t.threadId === keys.threadId && t.sessionKey !== keys.sessionKey) t.threadStale = t.runtimeStale = true
      }
    }

    const panelRev = view.state.panelRevision
    if (lastPanelRevision !== undefined && panelRev !== lastPanelRevision) {
      invalidateScripts()
      for (const e of gitCache.values()) e.dirty = true
      for (const e of threadCache.values()) { e.infoDirty = true; e.runtimeDirty = true }
      if (liveTokens.size) {
        for (const t of liveTokens) { t.gitStale = t.threadStale = t.runtimeStale = true }
      }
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
    const status = view.thread?.status
    const turnId = view.thread?.turnId
    if (!existing) {
      const c = ensureThread(keys)
      c.status = status
      c.turnId = turnId
      return
    }
    if (existing.status !== status || existing.turnId !== turnId) {
      existing.status = status
      existing.turnId = turnId
      existing.infoDirty = existing.runtimeDirty = true
      if (keys.gitKey) invalidateGit(keys.gitKey)
      if (liveTokens.size) {
        for (const t of liveTokens) if (t.sessionKey === keys.sessionKey) t.gitStale = t.threadStale = t.runtimeStale = true
      }
    }
  }

  function begin(kind: CacheRequestKind, keys: SessionKeys, dedupeKey: string, track: boolean): CacheToken {
    const tok: CacheToken = {
      id: ++tokenSeq,
      kind,
      sessionKey: keys.sessionKey,
      gitKey: keys.gitKey,
      projectId: keys.projectId,
      projectPath: keys.projectPath,
      threadId: keys.threadId,
      workspaceId: keys.workspaceId,
      cwd: keys.cwd,
      terminalOnly: keys.terminalOnly,
      globalEpoch,
      dedupeKey,
      cancelled: false,
      gitStale: false,
      scriptsStale: false,
      threadStale: false,
      runtimeStale: false,
    }
    liveTokens.add(tok)
    if (track && dedupeKey) inflight[kind].set(dedupeKey, tok)
    return tok
  }

  const getInflight = (kind: CacheRequestKind, dedupeKey: string): CacheToken | null => {
    const tok = inflight[kind].get(dedupeKey)
    if (!tok || tok.cancelled || tok.globalEpoch !== globalEpoch) return null
    if (kind === 'info' ? (tok.gitStale || tok.scriptsStale || tok.threadStale) : kind === 'runtime' ? tok.runtimeStale : tok.scriptsStale) {
      return null
    }
    return tok
  }

  // Stamp superseding stale flags directly on older live tokens so LRU eviction cannot erase them.
  function markSuperseded(token: CacheToken, gitUpdated: boolean, scriptsUpdated: boolean, threadUpdated: boolean) {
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

  const dropToken = (tok: CacheToken): boolean => {
    if (!liveTokens.delete(tok)) return false
    if (tok.dedupeKey && inflight[tok.kind].get(tok.dedupeKey) === tok) inflight[tok.kind].delete(tok.dedupeKey)
    return true
  }

  function finish(token: CacheToken, data: DetailsCachePayload | null | undefined, { logOnly = false } = {}): CacheFinishResult {
    const none: CacheFinishResult = { applied: false, gitUpdated: false, scriptsUpdated: false, threadUpdated: false }
    if (!dropToken(token) || !data || token.cancelled || token.globalEpoch !== globalEpoch || token.terminalOnly) return none
    if (projectPaths.get(token.projectId) !== token.projectPath) return none
    const ts = now()
    let gitUpdated = false
    let scriptsUpdated = false
    let threadUpdated = false
    if ((token.kind === 'shortcuts' || token.kind === 'info') && !token.scriptsStale && Array.isArray(data.scripts)) {
      lruSet(scriptsCache, token.projectId, {
        projectId: token.projectId, projectPath: token.projectPath, scripts: data.scripts, at: ts, dirty: false,
      }, maxScriptsCache)
      scriptsUpdated = true
    }
    const threadAlive = threadIds.has(token.threadId) || threadCache.has(token.sessionKey)
    if (token.kind === 'info') {
      const cwdMatches = data.cwd === token.cwd
      if (!token.gitStale && token.gitKey && cwdMatches) {
        lruSet(gitCache, token.gitKey, {
          projectId: token.projectId, projectPath: token.projectPath, cwd: data.cwd ?? '',
          tree: data.tree, git: data.git, gitError: data.gitError || '', at: ts, dirty: false,
        }, maxGitCache)
        gitUpdated = true
      }
      if (!token.threadStale && threadAlive) {
        const e = ensureThread(token)
        e.cwd = data.cwd ?? ''
        e.tree = data.tree
        e.git = cwdMatches ? undefined : data.git
        e.gitError = cwdMatches ? '' : (data.gitError || '')
        e.usage = data.usage
        e.repositories = data.repositories
        e.infoAt = ts
        e.infoDirty = false
        e.repoSeq = ++repoSeq
        threadUpdated = true
      }
    } else if (token.kind === 'runtime' && !token.runtimeStale && threadAlive) {
      const e = ensureThread(token)
      e.runtime = {
        servers: data.servers ?? e.runtime.servers,
        jobs: data.jobs ?? e.runtime.jobs,
      }
      e.runtimeAt = ts
      e.runtimeDirty = false
      if (!logOnly) e.runtimeScanAt = ts
      threadUpdated = true
    }
    const applied = gitUpdated || scriptsUpdated || threadUpdated
    if (applied) markSuperseded(token, gitUpdated, scriptsUpdated, threadUpdated)
    return { applied, gitUpdated, scriptsUpdated, threadUpdated }
  }

  const fail = (token: CacheToken): boolean => dropToken(token) && !token.cancelled && token.globalEpoch === globalEpoch

  function readInfo(keys?: SessionKeys | null): DetailsInfo | null {
    if (!keys || keys.terminalOnly) return null
    const g = keys.gitKey ? gitCache.get(keys.gitKey) : undefined
    const s = scriptsCache.get(keys.projectId)
    const t = threadCache.get(keys.sessionKey)
    if (!g && !s && !t?.infoAt) return null
    const priv = !!t && (t.git !== undefined || !!t.gitError)
    return {
      cwd: t?.cwd || g?.cwd || '',
      tree: t?.tree ?? g?.tree,
      git: priv ? t.git : g?.git,
      gitError: priv ? t.gitError : (g?.gitError || ''),
      scripts: s?.scripts || EMPTY_ARR,
      usage: t?.usage,
      repositories: t?.repositories,
    }
  }

  const remaining = (at: number, intervalMs: number): number => {
    const age = now() - at
    return age < 0 || age >= intervalMs ? 0 : intervalMs - age
  }

  const infoDelay = (keys: SessionKeys | null | undefined, intervalMs: number): number => {
    if (!keys || keys.terminalOnly) return intervalMs
    const t = threadCache.get(keys.sessionKey)
    const g = keys.gitKey ? gitCache.get(keys.gitKey) : undefined
    const s = scriptsCache.get(keys.projectId)
    if (!t?.infoAt || t.infoDirty || !s?.at || s.dirty) return 0
    const gitAt = t.git !== undefined ? t.infoAt : (g && !g.dirty ? g.at : 0)
    if (!gitAt) return 0
    return remaining(Math.min(t.infoAt, gitAt, s.at), intervalMs)
  }

  const runtimeDelay = (keys: SessionKeys | null | undefined, intervalMs: number): number => {
    if (!keys || keys.terminalOnly) return intervalMs
    const t = threadCache.get(keys.sessionKey)
    return !t?.runtimeAt || t.runtimeDirty ? 0 : remaining(t.runtimeAt, intervalMs)
  }

  return {
    clear,
    sync,
    begin,
    attachInflight: (tok: CacheToken, p: Promise<boolean>) => { tok.promise = p },
    getInflight,
    finish,
    fail,
    subscribe,
    invalidateAction,
    forceRefresh,
    readInfo,
    infoDelay,
    runtimeDelay,
    readRuntime: (keys?: SessionKeys | null): DetailsRuntime =>
      keys && !keys.terminalOnly ? (threadCache.get(keys.sessionKey)?.runtime || EMPTY_RUNTIME) : EMPTY_RUNTIME,
    readRepoSeq: (keys?: SessionKeys | null): number =>
      keys && !keys.terminalOnly ? (threadCache.get(keys.sessionKey)?.repoSeq || 0) : 0,
    lastScanAt: (keys?: SessionKeys | null): number =>
      keys && !keys.terminalOnly ? (threadCache.get(keys.sessionKey)?.runtimeScanAt || 0) : 0,
    needsShortcuts: (keys?: SessionKeys | null): boolean =>
      !!keys && !keys.terminalOnly && !scriptsCache.has(keys.projectId),
    stats: (): CacheStats => ({
      git: gitCache.size,
      scripts: scriptsCache.size,
      threads: threadCache.size,
      branches: branchByProject.size,
      live: liveTokens.size,
      globalEpoch,
    }),
  }
}

export type DetailsCache = ReturnType<typeof createDetailsCache>
