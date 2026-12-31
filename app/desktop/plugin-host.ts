/** Host-only control plane. There is deliberately no HTTP mutation endpoint. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../core/contracts/spec.ts'

const policy = DESKTOP.plugins
const VERSION_RE = /^\d+\.\d+\.\d+$/
const GRANT_HASH_RE = /^[a-f0-9]{64}$/
const UPGRADABLE_SCHEMAS: ReadonlySet<number> = new Set([
  policy.preComposerSchema,
  policy.preDetailsSchema,
  policy.preAppearanceSchema,
  policy.preTerminalSchema,
  policy.preUsageSchema,
  policy.preProvidersSchema,
  policy.preBackgroundSchema,
  policy.preCleanupSchema,
  policy.preIssuesSchema,
  policy.preMcpSchema,
  policy.preCuaSchema,
  policy.preTasksSchema,
  policy.preEpisodesSchema,
  policy.preWorkHandoffSchema,
  policy.preWorkHandoffReportSchema,
  policy.preScheduledTasksSchema,
])

export interface PluginRouteSpec {
  readonly path: string
  readonly kind: 'prefix' | 'exact'
}

export interface PluginGrantSpec {
  readonly id: string
  readonly version: string
  readonly permissions: readonly string[]
  readonly requires: readonly string[]
  readonly follows?: string
}

export interface PluginApiHandle {
  readonly ready?: Promise<unknown>
  getFailure?(): unknown
  close?(): Promise<unknown> | unknown
}

export interface PluginStartPayload<TEntry extends PluginDefinition = PluginDefinition> {
  track(release: () => unknown): () => unknown
  readonly active: Map<string, unknown>
  readonly entry: TEntry
  readonly signal: AbortSignal
  readonly [key: string]: unknown
}

export interface PluginDefinition {
  readonly id: string
  readonly version: string
  readonly permissions: readonly string[]
  readonly requires: readonly string[]
  readonly follows?: string
  readonly title: string
  readonly group: string
  readonly api: number
  readonly native?: string
  readonly views: readonly string[]
  readonly tools?: readonly string[]
  readonly toolPrefix?: string | null
  readonly paths?: readonly PluginRouteSpec[]
  readonly layout?: string
  readonly defaultEnabled?: boolean
  readonly defaultWith?: string
  readonly required?: boolean
  readonly recovery?: boolean
  readonly local?: boolean
  readonly introducedAfter?: number
  start(host: PluginStartPayload): unknown
}

export interface PluginOffer {
  readonly id: string
  readonly title: string
  readonly version: string
  readonly permissions: readonly string[]
}

export interface PluginCatalogRow {
  readonly id: string
  readonly title: string
  readonly group: string
  readonly native?: string
  readonly follows?: string
  readonly permissions: readonly string[]
  readonly version: string
  readonly requires: readonly string[]
  readonly views: readonly string[]
  readonly required?: boolean
  enabled: boolean
  status: 'disabled' | 'blocked' | 'active' | 'failed'
  error?: string
  pendingRestart?: boolean
  includes?: PluginOffer[]
}

export interface PluginHostCatalog {
  active: string[]
  revision: string
  plugins: PluginCatalogRow[]
}

export interface PluginHostOptions {
  readonly definitions: readonly PluginDefinition[]
  readonly directory: string
  readonly logger?: { warn?(...args: unknown[]): void }
  readonly recoveryReason?: string
}

export interface PluginHost {
  start(context?: object): Promise<void>
  settle(): Promise<void>
  readonly active: Map<string, unknown>
  readonly catalog: PluginHostCatalog
  setEnabled(input: unknown): string
  beginDrain(): void
  readonly needsData: boolean
  readonly planned: Set<string>
  readonly layout: Set<string>
  freeze(reason: string): void
  close(): Promise<void>
}

interface SelectionMap {
  [id: string]: string | false
}

interface ReadSelectionResult {
  selection: SelectionMap
  revision: string
  save?: boolean
  recovery?: boolean
}

interface GrantIndex {
  readonly byId: Map<string, PluginDefinition>
  readonly childrenByFollows: Map<string, PluginDefinition[]>
  readonly grants: Map<string, string>
}

function computeGrant(entry: Pick<PluginGrantSpec, 'id' | 'version' | 'permissions'>): string {
  return createHash('sha256').update(JSON.stringify([
    entry.id,
    entry.version,
    policy.api,
    [...entry.permissions].sort(),
  ])).digest('hex')
}

function buildGrantIndex(entries: readonly PluginDefinition[]): GrantIndex {
  const byId = new Map<string, PluginDefinition>()
  const childrenByFollows = new Map<string, PluginDefinition[]>()
  const grants = new Map<string, string>()
  for (const entry of entries) {
    byId.set(entry.id, entry)
    grants.set(entry.id, computeGrant(entry))
    if (entry.follows) {
      let list = childrenByFollows.get(entry.follows)
      if (!list) {
        list = []
        childrenByFollows.set(entry.follows, list)
      }
      list.push(entry)
    }
  }
  return { byId, childrenByFollows, grants }
}

function ownSelectionValue(selection: SelectionMap, id: string): string | false | undefined {
  return Object.hasOwn(selection, id) ? selection[id] : undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** SQLite's OS lock is released even on SIGKILL. */
export function acquireDesktopLock(directory: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, DESKTOP.files.pluginLock))
  try {
    db.exec('BEGIN IMMEDIATE')
    return () => db.close()
  } catch (cause) {
    db.close()
    throw new Error('另一桌面宿主正在使用此目录', { cause })
  }
}

export function planPlugins<T extends PluginDefinition>(definitions: readonly T[]): T[] {
  const byId = new Map<string, T>()
  const claims = new Set<string>()
  const exactPaths = new Set<string>([DESKTOP.routes.page, DESKTOP.routes.runtime])
  const prefixPaths: string[] = []
  for (const entry of definitions) {
    if (entry.api !== policy.api || !VERSION_RE.test(entry.version) || !entry.id || byId.has(entry.id)
        || typeof entry.start !== 'function' || ![entry.permissions, entry.views, entry.requires].every(Array.isArray)) {
      throw new Error(`插件清单无效或重复：${entry.id}`)
    }
    if (entry.follows && (!entry.required || !entry.requires.includes(entry.follows))) {
      throw new Error(`附属插件必须依赖其授权所有者 ${entry.id}`)
    }
    if (entry.required && !entry.recovery && !entry.follows) {
      throw new Error(`必需插件缺少授权所有者 ${entry.id}`)
    }
    byId.set(entry.id, entry)
    for (const route of entry.paths || []) {
      const path = route.path
      const validKind = route.kind === 'prefix' || route.kind === 'exact'
      const conflict = !path?.startsWith('/') || !validKind
        || exactPaths.has(path)
        || prefixPaths.some(prefix => path.startsWith(prefix) || prefix.startsWith(path))
        || (route.kind === 'prefix' && [...exactPaths].some(exact => exact.startsWith(path)))
      if (conflict) throw new Error(`插件路由冲突或无效 ${path}`)
      if (route.kind === 'prefix') prefixPaths.push(path)
      else exactPaths.add(path)
    }
    for (const view of entry.views) {
      const key = `view:${view}`
      if (claims.has(key)) throw new Error(`插件贡献归属重复：${key}`)
      claims.add(key)
    }
    for (const tool of entry.tools || []) {
      const key = `tool:${tool}`
      if (claims.has(key)) throw new Error(`插件贡献归属重复：${key}`)
      claims.add(key)
    }
    if (entry.native) {
      const key = `native:${entry.native}`
      if (claims.has(key)) throw new Error(`插件贡献归属重复：${key}`)
      claims.add(key)
    }
    if (entry.toolPrefix) {
      const key = `prefix:${entry.toolPrefix}`
      if (claims.has(key)) throw new Error(`插件贡献归属重复：${key}`)
      claims.add(key)
    }
  }
  const sorted: T[] = []
  const seen = new Set<string>()
  const visiting = new Set<string>()
  function visit(id: string): void {
    if (seen.has(id)) return
    if (visiting.has(id)) throw new Error(`插件循环依赖：${id}`)
    visiting.add(id)
    const entry = byId.get(id)
    if (entry) {
      for (const dependency of entry.requires) visit(dependency)
      sorted.push(entry)
    }
    visiting.delete(id)
    seen.add(id)
  }
  for (const id of byId.keys()) visit(id)

  const reachCache = new Map<string, Map<T, boolean>>()
  function dependsOn(entry: T, owner: string): boolean {
    let reachable = reachCache.get(owner)
    if (!reachable) {
      reachable = new Map<T, boolean>()
      reachCache.set(owner, reachable)
    }
    const cached = reachable.get(entry)
    if (cached !== undefined) return cached
    let result = false
    for (const id of entry.requires) {
      if (id === owner) { result = true; break }
      const dep = byId.get(id)
      if (dep && dependsOn(dep, owner)) { result = true; break }
    }
    reachable.set(entry, result)
    return result
  }
  for (const entry of sorted) {
    if (entry.defaultWith && (!entry.defaultEnabled || entry.required ||
        !byId.has(entry.defaultWith) || !dependsOn(entry, entry.defaultWith))) {
      throw new Error(`默认启用组必须属于插件依赖 ${entry.id}`)
    }
  }
  return sorted
}

// The parent's approval is a set of versioned permission fingerprints. Store
// them atomically. A changed mandatory contribution invalidates the whole set.
function isGranted(selection: SelectionMap, entry: PluginDefinition, index: GrantIndex): boolean {
  if (ownSelectionValue(selection, entry.id) !== index.grants.get(entry.id)) return false
  const children = index.childrenByFollows.get(entry.id)
  if (!children) return true
  for (const child of children) {
    if (!isGranted(selection, child, index)) return false
  }
  return true
}

// The original host never stored grants for mandatory children of the workbench.
// Only migrate an intact, enabled parent. A saved optional false is an opt-out.
function upgradeLegacySelection(selection: SelectionMap, entries: readonly PluginDefinition[], index: GrantIndex): void {
  const childrenByOwner = new Map<string, PluginDefinition[]>()
  for (const entry of entries) {
    if (entry.defaultWith) {
      let list = childrenByOwner.get(entry.defaultWith)
      if (!list) {
        list = []
        childrenByOwner.set(entry.defaultWith, list)
      }
      list.push(entry)
    }
    if (entry.follows && entry.follows !== entry.defaultWith) {
      let list = childrenByOwner.get(entry.follows)
      if (!list) {
        list = []
        childrenByOwner.set(entry.follows, list)
      }
      list.push(entry)
    }
  }
  const owners = new Set(entries.map(entry => entry.defaultWith).filter((id): id is string => Boolean(id)))
  for (const owner of entries) {
    if (!owners.has(owner.id) || !owner.defaultEnabled || ownSelectionValue(selection, owner.id) !== index.grants.get(owner.id)) continue
    const children = childrenByOwner.get(owner.id) ?? []
    if (children.some(child => child.follows && ownSelectionValue(selection, child.id))) continue
    for (const child of children) {
      const fingerprint = index.grants.get(child.id)
      if (child.follows && child.defaultEnabled && fingerprint) selection[child.id] = fingerprint
    }
    for (const child of children) {
      if (child.follows || !child.defaultEnabled || Object.hasOwn(selection, child.id)) continue
      const depsOk = child.requires.every(id => {
        const dep = index.byId.get(id)
        return dep !== undefined && isGranted(selection, dep, index)
      })
      const fingerprint = index.grants.get(child.id)
      if (depsOk && fingerprint) selection[child.id] = fingerprint
    }
  }
}

function readSelection(file: string, entries: readonly PluginDefinition[], index: GrantIndex): ReadSelectionResult {
  if (!existsSync(file)) {
    const selection: SelectionMap = {}
    for (const entry of entries) {
      selection[entry.id] = entry.defaultEnabled ? (index.grants.get(entry.id) ?? computeGrant(entry)) : false
    }
    return { selection, revision: randomUUID(), save: true }
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isPlainObject(parsed)) throw new Error()
    const { schema, revision, selection: rawSelection } = parsed
    if (typeof revision !== 'string' || !revision || !isPlainObject(rawSelection)) throw new Error()
    // Ignore obsolete values before validating grants for the remaining plugins.
    const retired = policy.retiredIds.filter(id => Object.hasOwn(rawSelection, id))
    for (const id of retired) delete rawSelection[id]
    const selection: SelectionMap = {}
    for (const [key, value] of Object.entries(rawSelection)) {
      if (value !== false && (typeof value !== 'string' || !GRANT_HASH_RE.test(value))) throw new Error()
      selection[key] = value
    }
    // Only the desktop host under its exclusive lock may upgrade the file.
    if (schema === policy.legacySchema && entries.length) {
      upgradeLegacySelection(selection, entries, index)
      return { selection, revision: randomUUID(), save: true }
    }
    if (typeof schema === 'number' && UPGRADABLE_SCHEMAS.has(schema) && entries.length) {
      // Only default newly introduced contributions under an intact owner.
      // Never recreate a lost grant, replace a stale fingerprint or undo an opt-out.
      for (const entry of entries) {
        if (entry.introducedAfter === undefined || !(entry.introducedAfter >= schema) || !entry.defaultWith || !entry.defaultEnabled ||
            Object.hasOwn(selection, entry.id)) continue
        const owner = index.byId.get(entry.defaultWith)
        const depsOk = entry.requires.every(id => {
          const dep = index.byId.get(id)
          return dep !== undefined && isGranted(selection, dep, index)
        })
        const fingerprint = index.grants.get(entry.id)
        if (owner && isGranted(selection, owner, index) && depsOk && fingerprint) selection[entry.id] = fingerprint
      }
      return { selection, revision: randomUUID(), save: true }
    }
    if (schema !== policy.schema) throw new Error()
    if (entries.length && retired.length) return { selection, revision: randomUUID(), save: true }
    return { selection, revision }
  } catch {
    // Fail closed. Never reconstruct sensitive grants from defaults after corruption.
    return { selection: {}, revision: randomUUID(), recovery: true }
  }
}

// Both sides of a mandatory attachment must bind, regardless of launch order.
export function activationRequirements(entry: PluginGrantSpec, definitions: readonly PluginGrantSpec[]): string[] {
  return [...entry.requires, ...definitions.filter(child => child.follows === entry.id).map(child => child.id)]
}

// The child only receives factories bound at launch. External dependencies
// (e.g. the avatar) are resolved by the desktop host before this handoff.
export function createPluginGrantReader(
  directory: string,
  definitions: readonly PluginGrantSpec[],
  activated: ReadonlySet<string>,
): (entry: unknown) => boolean {
  const file = join(directory, DESKTOP.files.pluginState)
  const local = new Set(definitions.map(entry => entry.id))
  const bindings = definitions.filter(entry => activated.has(entry.id)).map(entry => ({
    id: entry.id,
    fingerprint: computeGrant(entry),
    requires: activationRequirements(entry, definitions).filter(id => local.has(id)),
  }))
  const emptyIndex: GrantIndex = { byId: new Map(), childrenByFollows: new Map(), grants: new Map() }
  let last: string | undefined
  let allowed = new Set<string>()
  return entry => {
    if (!isPlainObject(entry) || typeof entry.id !== 'string' || !activated.has(entry.id)) return false
    // The host replaces this file atomically. Avoid parsing it and hashing
    // every manifest for each provider on each streamed work snapshot.
    let info: ReturnType<typeof statSync>
    try { info = statSync(file, { bigint: true }) } catch { return false }
    const key = `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`
    if (last !== key) {
      const { selection } = readSelection(file, [], emptyIndex)
      allowed = new Set(bindings.filter(b => ownSelectionValue(selection, b.id) === b.fingerprint).map(b => b.id))
      let previous: number
      do {
        previous = allowed.size
        for (const binding of bindings) {
          if (binding.requires.some(id => !allowed.has(id))) allowed.delete(binding.id)
        }
      } while (previous !== allowed.size)
      last = key
    }
    return allowed.has(entry.id)
  }
}

export function createPluginHost({ definitions, directory, logger, recoveryReason }: PluginHostOptions): PluginHost {
  const entries = planPlugins(definitions)
  const index = buildGrantIndex(entries)
  const file = join(directory, DESKTOP.files.pluginState)
  const state = readSelection(file, entries, index)
  function persist(selection: SelectionMap, revision: string): void {
    const tmp = `${file}.${revision}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ schema: policy.schema, revision, selection }),
        { flag: 'wx', mode: 0o600, flush: true })
      renameSync(tmp, file)
    } finally { rmSync(tmp, { force: true }) }
  }
  if (state.save) persist(state.selection, state.revision)
  const active = new Map<string, unknown>()
  const disposers = new Map<string, () => Promise<void>>()
  const lifetimes = new Set<AbortController>()
  const catalog: PluginHostCatalog = { active: [], revision: state.revision, plugins: [] }
  const rows = new Map<string, PluginCatalogRow>()
  const selected = (entry: PluginDefinition): boolean => Boolean(
    (entry.required && entry.recovery)
    || ((!entry.follows || rows.get(entry.follows)?.enabled) && isGranted(state.selection, entry, index)),
  )
  function contributions(id: string): PluginDefinition[] {
    const included = new Set<string>([id])
    const result: PluginDefinition[] = []
    for (const entry of entries) {
      if ((entry.follows && included.has(entry.follows))
          || (entry.defaultWith === id && !Object.hasOwn(state.selection, entry.id)
              && entry.requires.every(key => included.has(key) || rows.get(key)?.enabled))) {
        included.add(entry.id)
        result.push(entry)
      }
    }
    return result
  }
  function updateOffers(): void {
    for (const row of rows.values()) {
      row.includes = row.enabled || row.required
        ? []
        : contributions(row.id).map(({ id, title, version, permissions }) => ({ id, title, version, permissions }))
    }
  }
  for (const entry of entries) {
    const { id, title, group, permissions, version, requires, views, required } = entry
    const enabled = selected(entry)
    const row: PluginCatalogRow = {
      id, title, group, native: entry.native, follows: entry.follows,
      permissions, version, requires, views, required, enabled, status: 'disabled',
    }
    if (!enabled && state.recovery) row.error = '启用记录损坏，需重新授权'
    else if (!enabled && !entry.follows && ownSelectionValue(state.selection, id)) row.error = '插件版本或权限变化，需重新授权'
    rows.set(id, row)
    catalog.plugins.push(row)
  }
  updateOffers()
  const planned = new Set<string>()
  for (const entry of entries) {
    if ((!state.recovery || entry.recovery) && selected(entry)
        && entry.requires.every(key => planned.has(key))) planned.add(entry.id)
  }
  const original = new Map(catalog.plugins.map(row => [row.id, row.enabled]))

  function setEnabled(input: unknown): string {
    if (!started || draining) throw new Error('插件宿主未就绪')
    if (!isPlainObject(input) || typeof input.id !== 'string') throw new Error('无效插件或不可修改')
    const { id, enabled, revision } = input
    const row = rows.get(id)
    if (!row || row.required || typeof enabled !== 'boolean') throw new Error('无效插件或不可修改')
    if (revision !== catalog.revision) throw new Error('插件状态已变更，请刷新后重试')
    if (enabled && !row.requires.every(key => rows.get(key)?.enabled)) throw new Error('请先启用所需插件')
    if (enabled === row.enabled) return catalog.revision
    const rowGrant = index.grants.get(id) ?? computeGrant(row)
    const next: SelectionMap = { ...state.selection, [id]: enabled ? rowGrant : false }
    if (enabled) {
      for (const child of contributions(id)) {
        next[child.id] = index.grants.get(child.id) ?? computeGrant(child)
      }
    }
    const nextRevision = randomUUID()
    persist(next, nextRevision)
    state.selection = next
    catalog.revision = nextRevision
    for (const entry of entries) {
      const item = rows.get(entry.id)
      if (!item) continue
      item.enabled = selected(entry)
      if (item.enabled && item.status === 'disabled') delete item.error
      item.pendingRestart = item.enabled !== original.get(entry.id)
    }
    updateOffers()
    return nextRevision
  }

  async function dispose(stack: (() => unknown)[]): Promise<void> {
    while (stack.length) {
      const release = stack.pop()
      if (!release) continue
      try { await release() } catch (error) { logger?.warn?.('插件清理失败', error) }
    }
  }

  let started = false
  let draining = false
  function beginDrain(): void {
    draining = true
    for (const lifetime of lifetimes) lifetime.abort()
  }

  async function start(context: object = {}): Promise<void> {
    if (started || draining) throw new Error('桌面插件宿主不可重复启动')
    started = true
    for (const entry of entries) {
      const row = rows.get(entry.id)
      if (!row || !row.enabled) continue
      const missing = entry.requires.find(key => !active.has(key))
      if (((recoveryReason || state.recovery) && !entry.recovery) || missing) {
        row.status = 'blocked'
        row.error = recoveryReason || (state.recovery ? '启用记录损坏，需重新授权' : undefined) || `依赖不可用：${rows.get(missing ?? '')?.title || missing}`
        continue
      }
      const lifetime = new AbortController()
      const stack = new Set<() => unknown>()
      const track = (release: () => unknown): (() => unknown) => {
        if (typeof release !== 'function') throw new TypeError('缺少清理函数')
        const once = (): unknown => {
          if (stack.delete(once)) return release()
          return undefined
        }
        stack.add(once)
        return once
      }
      const rollback = async (): Promise<void> => {
        lifetime.abort()
        lifetimes.delete(lifetime)
        await dispose([...stack])
      }
      lifetimes.add(lifetime)
      try {
        const rawApi = await entry.start({ ...context, track, active, entry, signal: lifetime.signal })
        const api = isPlainObject(rawApi) ? rawApi : null
        if (api && typeof api.close === 'function') {
          const close = api.close.bind(api)
          track(() => close())
        }
        active.set(entry.id, api)
        catalog.active.push(entry.id)
        row.status = 'active'
        disposers.set(entry.id, async () => {
          active.delete(entry.id)
          disposers.delete(entry.id)
          catalog.active = [...active.keys()]
          await rollback()
        })
      } catch (error) {
        await rollback()
        row.status = 'failed'
        row.error = '加载失败，请检查本机环境后重启'
        logger?.warn?.(`[desktop] ${entry.id}`, error)
        if (entry.recovery) throw error
      }
    }
  }

  // 服务可能要等所有注册完成才能启动。屏障释放后、发布原生清单前撤销失败项及其必需下游。
  async function settle(): Promise<void> {
    for (const [id, rawApi] of active) {
      const api = rawApi && typeof rawApi === 'object' ? rawApi as PluginApiHandle : {}
      try {
        await api.ready
        const failure = api.getFailure?.()
        if (failure) throw failure
      } catch (error) {
        const revoked = new Set<string>([id])
        for (const entry of entries) {
          if (entry.requires.some(dep => revoked.has(dep))) revoked.add(entry.id)
        }
        for (const key of [...revoked].reverse()) {
          if (!active.has(key)) continue
          const row = rows.get(key)
          if (row) {
            row.status = key === id ? 'failed' : 'blocked'
            row.error = key === id ? '启动失败，请检查本机环境后重启' : `依赖启动失败：${rows.get(id)?.title ?? id}`
          }
          const stop = disposers.get(key)
          if (stop) await stop()
        }
        logger?.warn?.(`[desktop] ${id}`, error)
      }
    }
  }

  const layout = new Set<string>()
  for (const entry of entries) {
    if (entry.layout && planned.has(entry.id)) layout.add(entry.layout)
  }
  let closing: Promise<void> | undefined
  return {
    start,
    settle,
    active,
    catalog,
    setEnabled,
    beginDrain,
    needsData: entries.some(entry => !entry.local && planned.has(entry.id)),
    planned,
    layout,
    freeze(reason: string) { recoveryReason = reason },
    close() {
      beginDrain()
      return closing ??= dispose([...disposers.values()])
    },
  }
}
