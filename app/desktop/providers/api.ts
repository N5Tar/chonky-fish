import { rejectModel } from './errors.ts'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { decrypt, encrypt } from '../work/provider-settings.ts'
import { generatorApi, generatorEndpoint } from '../work/text-api.ts'
import {
  apiId,
  catalogModels,
  connectionNames,
  editCatalog,
  supportsChat,
  validApiModel,
  type CatalogConfig,
  type CatalogEdit,
  type CatalogModel,
} from './algorithms/catalog.ts'
import { containsCredential } from './algorithms/credential-filter.ts'
import { choice, impact, invalidateBindings, saveChoice, type ProviderDatabase, type ProviderImpact } from './references.ts'
import type { ResolvedApiProvider } from './work-api.ts'

const { textGeneration: limits, providerSettings } = DESKTOP.work
const BAD_TEXT_RE = /[\x00-\x1f\x7f]/
const isValidText = (s: unknown, max: number): s is string =>
  typeof s === 'string' && s.isWellFormed() && s.length <= max && !BAD_TEXT_RE.test(s)
const stale: () => never = () => rejectModel('changed')
const unavailable: () => never = () => rejectModel('unavailable')

interface ApiConfig extends CatalogConfig {
  hidden?: string[]
  favorites?: string[]
  modelOrder?: string[]
  labels?: Record<string, string>
  contextWindow?: number
  enabled?: boolean
  generation?: string
  revision?: string
  legacyHttp?: boolean
}

interface TextGeneratorRow {
  id: string
  name: string
  kind: string
  endpoint: string
  secret: Uint8Array | null
  models: string
  config: string
  legacyId: string | null
}

export interface ApiConnectionInfo {
  id: string
  name: string
  displayName?: string
  kind: string
  endpoint: string
  hasKey: boolean
  enabled: boolean
  generation: string
  revision: string
  contextWindow: number | undefined
  models: string[]
  catalog: CatalogModel[]
  legacyId: string | null
  chat: boolean
  legacyHttp: boolean
}

export interface ApiConnectionSettings extends ApiConnectionInfo {
  impact: ProviderImpact
}

export interface ApiHealthInfo {
  driver?: 'api'
  name?: string
  displayName?: string
  available: boolean
  enabled: boolean
  generation?: string
  contextWindow?: number
  models?: CatalogModel[]
  modelsStatus?: 'ready'
  reason?: string
}

export interface ApiConnectInput {
  id?: string
  kind?: string
  name?: string
  endpoint?: string
  key?: string
  clearKey?: boolean
  revision?: string
  discover?: boolean
  models?: string[]
  hidden?: string[]
  favorites?: string[]
  modelOrder?: string[]
  labels?: Record<string, string>
  contextWindow?: number
  enabled?: boolean
  catalogEdit?: CatalogEdit
}

export interface ApiConnectionsDeps {
  db: ProviderDatabase
  directory: string
  transaction?: <T>(fn: () => T) => T
}

function toGeneratorRow(row: Record<string, unknown>): TextGeneratorRow {
  if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.kind !== 'string' ||
      typeof row.endpoint !== 'string' || typeof row.models !== 'string' || typeof row.config !== 'string') {
    rejectModel('corrupt')
  }
  const secret = row.secret instanceof Uint8Array ? row.secret : null
  const legacyId = typeof row.legacyId === 'string' ? row.legacyId : null
  return { id: row.id, name: row.name, kind: row.kind, endpoint: row.endpoint, secret, models: row.models, config: row.config, legacyId }
}

interface CatalogNormalizeInput {
  readonly hidden?: unknown
  readonly favorites?: unknown
  readonly modelOrder?: unknown
  readonly labels?: unknown
  readonly contextWindow?: unknown
  readonly enabled?: unknown
}

function normalizeCatalog(
  ids: unknown,
  previous: ApiConfig,
  input: CatalogNormalizeInput,
  key: string,
  allowEmpty = false,
): ApiConfig {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.length > limits.models) rejectModel('invalidIds')
  const idSet = new Set<string>()
  for (let i = 0; i < ids.length; i++) {
    const id: unknown = ids[i]
    if (!validApiModel(id, limits.modelChars) || containsCredential(id, key) || idSet.has(id)) rejectModel('invalidIds')
    idSet.add(id)
  }
  const config: ApiConfig = { ...previous }
  for (const field of ['hidden', 'favorites', 'modelOrder'] as const) {
    const values: unknown = input[field] ?? previous[field] ?? []
    if (!Array.isArray(values)) rejectModel('badList')
    config[field] = [...new Set(values.filter((id): id is string => typeof id === 'string' && idSet.has(id)))]
  }
  const labels = (input.labels ?? previous.labels ?? {}) as Record<string, unknown>
  const nextLabels: Record<string, string> = {}
  for (const id of idSet) {
    if (!Object.hasOwn(labels, id)) continue
    const label: unknown = labels[id]
    if (!isValidText(label, DESKTOP.work.maxModelNameChars) || containsCredential(label, key)) rejectModel('badName')
    Object.defineProperty(nextLabels, id, { value: label.trim(), enumerable: true, writable: true, configurable: true })
  }
  config.labels = nextLabels
  if (input.contextWindow !== undefined) {
    const ctx = input.contextWindow
    if (typeof ctx !== 'number' || !Number.isSafeInteger(ctx) || ctx < 0) rejectModel('badContext')
    config.contextWindow = ctx
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') rejectModel('badEnabled')
    config.enabled = input.enabled
  }
  return config
}

// Existing generator primary keys remain the encryption AAD. The single prefix
// is added at the storage boundary, never by a UI or a caller.
export function apiConnections({ db, directory, transaction }: ApiConnectionsDeps) {
  const query = 'SELECT g.*,a.config,a.legacyId FROM textGenerator g JOIN modelApi a ON a.id=g.id'
  const find = (id: unknown): TextGeneratorRow | undefined => {
    if (!apiId(id)) return undefined
    const raw = db.prepare(query + ' WHERE g.id=?').get(id.slice(4))
    return raw ? toGeneratorRow(raw) : undefined
  }
  const secret = (row: TextGeneratorRow): string => decrypt(directory, 'generator:' + row.id, row.secret).key || ''
  const describe = (row: TextGeneratorRow): ApiConnectionInfo => {
    const config = JSON.parse(row.config) as ApiConfig
    const models = JSON.parse(row.models) as string[]
    return {
      id: 'api.' + row.id,
      name: row.name,
      kind: row.kind,
      endpoint: row.endpoint,
      hasKey: !!row.secret,
      enabled: config.enabled !== false,
      generation: config.generation || '',
      revision: config.revision || '',
      contextWindow: config.contextWindow,
      models,
      catalog: catalogModels(config, models),
      legacyId: row.legacyId,
      chat: supportsChat(row.kind),
      legacyHttp: !!config.legacyHttp,
    }
  }
  function list(): ApiConnectionInfo[] {
    const rows = db.prepare(query + ' ORDER BY g.rowid').all().map(toGeneratorRow)
    return connectionNames(rows.map(describe))
  }
  function healthOf(row: ApiConnectionInfo | undefined): ApiHealthInfo {
    if (!row?.chat) return { available: false, enabled: false, reason: '此连接不可用于对话。' }
    return {
      driver: 'api',
      name: row.name,
      displayName: row.displayName,
      enabled: row.enabled,
      available: row.enabled,
      generation: row.generation,
      contextWindow: row.contextWindow,
      models: row.catalog,
      modelsStatus: 'ready',
      ...(!row.enabled && { reason: '此连接已停用，请在设置 → 模型中启用。' }),
    }
  }
  function resolve(id: string, model: string, generation?: string, chat = true, selecting = false): ResolvedApiProvider {
    const row = find(id)
    if (!row) unavailable()
    const item = describe(row)
    if (!item.enabled || (chat && !item.chat) || !item.models.includes(model)) unavailable()
    if (selecting && item.catalog.find(m => m.id === model)?.hidden) unavailable()
    if (generation !== undefined && item.generation !== generation) stale()
    return {
      id, model, name: item.name, generation: item.generation, contextWindow: item.contextWindow,
      kind: row.kind, baseUrl: row.endpoint, apiKey: secret(row),
    }
  }
  function store(
    id: string,
    name: string,
    kind: string,
    endpoint: string,
    key: string,
    models: readonly string[],
    config: ApiConfig,
    legacyId: string | null = null,
    savedSecret?: Uint8Array | null,
  ): void {
    const data = savedSecret === undefined ? encrypt(directory, 'generator:' + id, key ? { key } : {}, db) : savedSecret
    db.prepare(`INSERT INTO textGenerator VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,kind=excluded.kind,endpoint=excluded.endpoint,secret=excluded.secret,models=excluded.models`)
      .run(id, name, kind, endpoint, data, JSON.stringify(models))
    db.prepare(`INSERT INTO modelApi VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config`)
      .run(id, JSON.stringify({ ...config, revision: randomUUID() }), legacyId)
  }
  async function connect(rawInput: ApiConnectInput, signal: AbortSignal): Promise<string> {
    let input = rawInput
    const previous = input.id ? find(input.id) : undefined
    if (input.id && !previous) stale()
    const kind = input.kind ?? previous?.kind
    const name = input.name ?? previous?.name
    if (!isValidText(name, providerSettings.name) || !name.trim() || !isValidText(input.key ?? '', providerSettings.variableChars)) {
      rejectModel('nameKey')
    }
    const original = JSON.parse(previous?.config ?? '{}') as ApiConfig
    const address = input.endpoint ?? previous?.endpoint
    const legacyHttp = original.legacyHttp === true && !!previous && previous.endpoint === address && kind === previous.kind
    const endpoint = generatorEndpoint(kind, address, legacyHttp)
    if (input.revision !== undefined && input.revision !== (original.revision || '')) stale()
    const reuse = !!previous && previous.endpoint === endpoint && previous.kind === kind && !input.clearKey
    const key = input.key?.trim() || (reuse ? secret(previous) : '')
    if (!key && kind !== 'compatible') rejectModel('keyRequired')
    if (containsCredential(name, key) || containsCredential(endpoint, key)) rejectModel('exposed')
    const changed = !!previous && (!reuse || !!input.key?.trim())
    const id = previous?.id || randomUUID()
    const saved = previous ? (JSON.parse(previous.models) as string[]) : undefined
    if (input.catalogEdit) {
      const patch = saved && input.revision !== undefined ? editCatalog(saved, original, input.catalogEdit) : null
      if (!patch) stale()
      input = { ...input, ...patch }
    }
    let models = input.models ?? (!input.discover ? saved : undefined)
    if (!models) {
      const discovered = await generatorApi({ kind: kind!, endpoint, key }, signal).models()
      models = input.discover && saved ? [...new Set([...saved, ...discovered])] : discovered
    }
    signal.throwIfAborted()
    const config = normalizeCatalog(models, original, input, key, !!previous)
    if (!legacyHttp) delete config.legacyHttp
    if (!previous || changed) config.generation = randomUUID()
    transaction!(() => {
      if (previous && find(input.id)?.config !== previous.config) stale()
      if (!previous && list().length >= limits.generators) rejectModel('tooMany')
      if (changed) invalidateBindings(db, input.id!)
      store(id, name.trim(), kind!, endpoint, key, models, config, previous?.legacyId ?? null, changed ? undefined : previous?.secret)
      // Charge each stored ID once, as in v50. A rename adds only the label,
      // independent of sorting, favorite and hidden flags, or picker rendering.
      const dir = list().map(({ id: connId, name: connName, kind: connKind, endpoint: connEndpoint, models: connModels, catalog }) => ({
        id: connId, name: connName, kind: connKind, endpoint: connEndpoint, models: connModels,
        labels: catalog.filter(m => m.name !== m.id).map(m => m.name),
      }))
      if (Buffer.byteLength(JSON.stringify(dir)) > limits.maxBytes) rejectModel('tooLarge')
    })
    return 'api.' + id
  }
  function remove(id: string, revision?: string): void {
    transaction!(() => {
      const row = find(id)
      if (!row || (revision !== undefined && revision !== describe(row).revision)) stale()
      invalidateBindings(db, id)
      db.prepare('DELETE FROM modelApi WHERE id=?').run(row.id)
      db.prepare('DELETE FROM textGenerator WHERE id=?').run(row.id)
    })
  }
  // Keep the old file untouched. Import and marker
  // commit together. A parse/validation/key failure leaves no partial entries.
  function migrate(file?: string): void {
    if (!file || choice(db, 'imported')) return
    let raw: unknown
    try { raw = JSON.parse(readFileSync(file, 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      rejectModel('unreadable')
    }
    importLegacy(raw, true)
  }
  function importLegacy(raw: unknown, fromDisk = false): void {
    const payload = raw && typeof raw === 'object' ? raw as { providers?: unknown; activeId?: unknown } : undefined
    if (!Array.isArray(payload?.providers)) rejectModel('corrupt')
    transaction!(() => {
      if (choice(db, 'imported')) return
      let active: { provider: string; model: string; generation: string } | undefined
      for (const item of payload.providers as readonly (Record<string, unknown> | null | undefined)[]) {
        if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' ||
          !item.name.trim() || !validApiModel(item.model, limits.modelChars) ||
          (item.models != null && !Array.isArray(item.models))) rejectModel('invalid')
        const id = randomUUID()
        const generation = randomUUID()
        const endpoint = generatorEndpoint('compatible', item.baseUrl, fromDisk)
        const key = item.apiKey ?? ''
        if (typeof key !== 'string') rejectModel('oldKey')
        if ([item.name, item.id, endpoint].some(value => containsCredential(value, key))) rejectModel('oldExposed')
        const ids = [...new Set([item.model, ...((item.models as unknown[] | undefined) || [])])]
        const config = normalizeCatalog(ids, { generation }, item, key)
        if (fromDisk && endpoint.startsWith('http:') &&
            !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname)) {
          config.legacyHttp = true
        }
        store(id, item.name.trim(), 'compatible', endpoint, key, ids as string[], config, item.id)
        if (item.id === payload.activeId || (!payload.activeId && !active)) {
          active = { provider: 'api.' + id, model: item.model, generation }
        }
      }
      if (payload.activeId && !active) rejectModel('oldTarget')
      if (active && !choice(db, 'direct')) {
        saveChoice(db, 'direct', active)
        if (!choice(db, 'companion')) saveChoice(db, 'companion', active)
      }
      saveChoice(db, 'imported', true)
    })
  }
  return {
    list,
    resolve,
    connect,
    remove,
    migrate,
    importLegacy,
    inspect(id: string): ApiHealthInfo {
      const row = find(id)
      return healthOf(row && describe(row))
    },
    health: (): Record<string, ApiHealthInfo> =>
      Object.fromEntries(list().filter(row => row.chat).map(row => [row.id, healthOf(row)])),
    settings: (): ApiConnectionSettings[] => list().map(row => ({ ...row, impact: impact(db, row.id) })),
  }
}
