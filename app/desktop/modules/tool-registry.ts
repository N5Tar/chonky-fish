/**
 * 动态工具注册与缓存刷新：同步整批替换、冲突回滚、按文件 mtime/TTL 失效及工作台作用域保温。
 */
import { statSync } from 'node:fs'

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_TOOL_NAME_LENGTH = 64
const INVALID_SEGMENT_RE = /[^a-zA-Z0-9-]+/g
const EDGE_UNDERSCORES_RE = /^_+|_+$/g

export interface ToolTextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ToolExecContext {
  readonly signal?: AbortSignal
  readonly backgroundTask?: boolean
  readonly source?: unknown
}

export interface DynamicToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: object
  readonly output?: {
    render(args: unknown, value: unknown): ToolTextBlock[]
  }
  execute(args?: unknown, exec?: ToolExecContext): Promise<unknown> | unknown
}

export interface DynamicToolRuntime {
  readonly tools: {
    register(definition: DynamicToolDefinition): () => void
  }
  on(event: string, listener: () => void): (() => void) | undefined
}

export interface DynamicToolLoadResult {
  readonly identity: string | undefined
  readonly defs: readonly DynamicToolDefinition[] | null
}

export interface DynamicToolManagerOptions {
  readonly file: string | undefined
  readonly cacheTtlMs?: number
  readonly now?: () => number
  readonly warn?: (...args: unknown[]) => void
  readonly logTag: string
  readonly readIdentity: () => string | undefined
  readonly load: (options: { readonly signal: AbortSignal }) => Promise<DynamicToolLoadResult>
  readonly onClose?: () => void
}

export interface DynamicToolManager {
  readonly signal: AbortSignal
  refresh(): Promise<string[]>
  init(): Promise<void>
  changed(scope?: string): Promise<string[] | undefined>
  listRegistered(): string[]
  close(): Promise<string[]> | null
}

interface RegisteredToolEntry {
  readonly def: DynamicToolDefinition
  readonly dispose: () => void
}

export function cleanToolSegment(value: unknown): string {
  return String(value || '')
    .replace(INVALID_SEGMENT_RE, '_')
    .replace(EDGE_UNDERSCORES_RE, '')
}

export function uniqueToolName(base: string, usedNames: Set<string> = new Set()): string {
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

function readMtimeMs(file: string | undefined): number | null {
  if (!file) return null
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

export function createDynamicToolManager(
  runtime: DynamicToolRuntime,
  {
    file,
    cacheTtlMs,
    now = Date.now,
    warn = () => {},
    logTag,
    readIdentity,
    load,
    onClose,
  }: DynamicToolManagerOptions,
): DynamicToolManager {
  const ttlMs = typeof cacheTtlMs === 'number' && Number.isFinite(cacheTtlMs) && cacheTtlMs > 0
    ? cacheTtlMs
    : DEFAULT_CACHE_TTL_MS
  const registered: RegisteredToolEntry[] = []
  const listRegistered = (): string[] => registered.map(entry => entry.def.name)
  const lifetime = new AbortController()
  let lastRefreshAt = 0
  let lastMtimeMs: number | null = null
  let lastIdentity: string | undefined
  let refreshing: Promise<string[]> | null = null
  let closed = false

  function disposeCurrent(): void {
    while (registered.length) {
      const entry = registered.pop()
      if (!entry) continue
      try { entry.dispose() } catch { /* ignore */ }
    }
  }

  function registerBatch(defs: readonly DynamicToolDefinition[]): void {
    try {
      for (const def of defs) registered.push({ def, dispose: runtime.tools.register(def) })
    } catch (error) {
      disposeCurrent()
      throw error
    }
  }

  function replaceTools(defs: readonly DynamicToolDefinition[]): void {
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

  function refresh(): Promise<string[]> {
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

  function isStale(): boolean {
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
    changed(scope?: string) {
      if (scope === 'work' && !refreshing && lastIdentity !== undefined && lastIdentity === readIdentity()) {
        lastMtimeMs = readMtimeMs(file)
        return Promise.resolve(listRegistered())
      }
      const pending = refreshing
      lastRefreshAt = 0
      // A save can arrive during discovery. Never leave the previous scope cached.
      return Promise.resolve(pending)
        .catch(() => {})
        .then(refresh)
        .catch((error: unknown) => {
          warn(`${logTag} 刷新失败`, error)
          return undefined
        })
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
