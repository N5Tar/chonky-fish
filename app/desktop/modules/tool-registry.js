/**
 * 动态工具注册与缓存刷新：同步整批替换、冲突回滚、按文件 mtime/TTL 失效及工作台作用域保温。
 */
import { statSync } from 'node:fs'

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_TOOL_NAME_LENGTH = 64

export function cleanToolSegment(value) {
  return String(value || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

export function uniqueToolName(base, usedNames = new Set()) {
  let candidate = base
  let counter = 2
  while (usedNames.has(candidate)) {
    const suffix = `_${counter}`
    candidate = `${base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`
    counter += 1
  }
  usedNames.add(candidate)
  return candidate
}

function readMtimeMs(file) {
  if (!file) return null
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

export function createDynamicToolManager(runtime, {
  file,
  cacheTtlMs,
  now = Date.now,
  warn = () => {},
  logTag,
  readIdentity,
  load,
  onClose,
}) {
  const ttlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs > 0 ? cacheTtlMs : DEFAULT_CACHE_TTL_MS
  const registered = []
  const listRegistered = () => registered.map(entry => entry.def.name)
  const lifetime = new AbortController()
  let lastRefreshAt = 0
  let lastMtimeMs = null
  let lastIdentity
  let refreshing = null
  let closed = false

  function disposeCurrent() {
    while (registered.length) {
      const { dispose } = registered.pop()
      try { dispose() } catch { /* ignore */ }
    }
  }

  function registerBatch(defs) {
    try {
      for (const def of defs) registered.push({ def, dispose: runtime.tools.register(def) })
    } catch (error) {
      disposeCurrent()
      throw error
    }
  }

  function replaceTools(defs) {
    // 同步交换，不在半批工具可见时让出事件循环。冲突只撤销本插件的登记。
    const previous = registered.map(entry => entry.def)
    disposeCurrent()
    try {
      registerBatch(defs)
    } catch (error) {
      registerBatch(previous)
      throw error
    }
  }

  function refresh() {
    if (closed) return Promise.resolve([])
    if (refreshing) return refreshing
    refreshing = (async () => {
      const startedAt = now()
      const currentMtime = readMtimeMs(file)
      const { identity, defs } = await load({ signal: lifetime.signal })
      if (closed) return []
      if (defs) replaceTools(defs)
      else disposeCurrent()
      lastIdentity = identity
      lastRefreshAt = startedAt
      lastMtimeMs = currentMtime
      return defs ? listRegistered() : []
    })().finally(() => {
      refreshing = null
    })
    return refreshing
  }

  function isStale() {
    return !lastRefreshAt || now() - lastRefreshAt >= ttlMs || readMtimeMs(file) !== lastMtimeMs
  }

  const unsubscribeTurnStart = runtime.on('turn/start', () => {
    if (!closed && isStale()) void refresh().catch(error => warn(`${logTag} 刷新失败`, error))
  })

  return {
    signal: lifetime.signal,
    refresh,
    async init() {
      await refresh().catch(error => warn(`${logTag} 初始化刷新失败`, error))
    },
    changed(scope) {
      if (scope === 'work' && !refreshing && lastIdentity !== undefined && lastIdentity === readIdentity()) {
        lastMtimeMs = readMtimeMs(file)
        return Promise.resolve(listRegistered())
      }
      const pending = refreshing
      lastRefreshAt = 0
      // A save can arrive during discovery. Never leave the previous scope cached.
      return Promise.resolve(pending).catch(() => {}).then(refresh).catch(error => warn(`${logTag} 刷新失败`, error))
    },
    listRegistered,
    close() {
      closed = true
      lifetime.abort()
      try { unsubscribeTurnStart?.() } catch { /* ignore */ }
      disposeCurrent()
      onClose?.()
      return refreshing
    },
  }
}
