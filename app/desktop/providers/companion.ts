import { rejectModel } from './errors.ts'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { inspectPrivateDatabase } from '../../shared/platform/private-fs.ts'
import { openDatabase } from '../work/database.ts'
import { catalogRows, isEffort, isModelId } from '../work/models.ts'
import { readModelCache } from '../work/model-cache.ts'
import { defaults, providerModels, providerNames, type ProviderConfig, type ProviderModelEntry } from '../work/algorithms/provider-settings.ts'
import { expand, providerEntries, providerSettings, type ProviderSettingsInput, type ProviderSettingsRow } from '../work/provider-settings.ts'
import { textGeneration, type TextHandleInput } from '../work/text-generation.ts'
import { apiConnections } from './api.ts'
import { apiId, connectionNames, safeCompanionConfig, type CompanionConfigLike } from './algorithms/catalog.ts'
import { choice, removedModels, saveChoice, type ModelSelectionRef, type ProviderDatabase } from './references.ts'
import type { ResolvedApiProvider } from './work-api.ts'

export interface CompanionCodexTarget {
  provider: string
  generation: string
  model?: string
  effort?: string
  binaryPath: string
  homePath: string
}

export interface CompanionCodexAdapter {
  available(options?: { refresh?: boolean }): Promise<boolean> | boolean
}

export interface CompanionCodexPool {
  adapter(target: CompanionCodexTarget): CompanionCodexAdapter | null | undefined
}

export interface CompanionModelsOptions {
  directory: string
  modelsFile?: string
  enabled: () => boolean
  codex: () => CompanionCodexPool | null | false | undefined
  standalone?: () => boolean
  signal?: AbortSignal
}

export interface CompanionMenuRow {
  id: string
  name: string
  displayName?: string
  models: readonly (ProviderModelEntry & { displayName?: string })[]
  generation: string
  executor: 'pi' | 'codex'
}

export interface CompanionMenuResult {
  selection: ModelSelectionRef | null
  unavailable: boolean
  providers: CompanionMenuRow[]
}

export interface CompanionSelectionInput {
  provider: string
  model: string
  effort?: string
  generation: string
}

export interface CompanionSettingsInput extends Omit<Partial<TextHandleInput>, 'enabled'>, Omit<Partial<ProviderSettingsInput>, 'enabled'> {
  action: string
  op?: string
  enabled?: boolean | null
}

type CompanionResolvedTarget =
  | { executor: 'codex'; target: CompanionCodexTarget; provider?: undefined }
  | { executor: 'pi'; provider: ResolvedApiProvider; target?: undefined }

type CompanionApi = ReturnType<typeof apiConnections>

const stale: () => never = () => rejectModel('selection')
const same = (a: ModelSelectionRef | null, b: ModelSelectionRef | null): boolean =>
  !!a && !!b && a.provider === b.provider && a.generation === b.generation &&
  a.model === b.model && (a.effort || '') === (b.effort || '')
const isSelectionRef = (val: unknown): val is ModelSelectionRef =>
  typeof val === 'object' && val !== null && !Array.isArray(val) &&
  typeof (val as ModelSelectionRef).provider === 'string'

export function companionModels({
  directory, modelsFile, enabled, codex, standalone = () => false, signal,
}: CompanionModelsOptions) {
  const file = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const exists = (path: string | undefined) => path ? lstatSync(path, { throwIfNoEntry: false }) : undefined
  function check(): void {
    if (signal?.aborted || !enabled()) stale()
  }
  function openWriter() {
    check()
    const database = openDatabase(directory, { configurationOnly: true })
    const api = apiConnections({ ...database, directory })
    try { api.migrate(modelsFile) } catch (error) { database.close(); throw error }
    return { ...database, api }
  }
  function read<T>(fn: (db: ProviderDatabase | null, api: CompanionApi | null) => T): T {
    check()
    const stat = exists(file)
    if (!stat && !exists(modelsFile)) return fn(null, null)
    // Upgrade old POSIX permissions through the same checked writer used for
    // schema upgrades.
    const upgrade = stat && process.getuid && (stat.mode & 0o077)
    if (stat && !upgrade) {
      const verify = inspectPrivateDatabase(file)
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        verify()
        db.exec(`PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=${EPISODES.busyMs}; BEGIN`)
        const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
        if (version === DESKTOP.work.schema && (!exists(modelsFile) || choice(db, 'imported'))) {
          const result = fn(db, apiConnections({ db, directory }))
          verify()
          return result
        }
        if (version > DESKTOP.work.schema) rejectModel('schema')
      } finally { db.close() }
    }
    const writer = openWriter()
    try { return fn(writer.db, writer.api) } finally { writer.close() }
  }

  function instances(db: ProviderDatabase | null): Map<string, ProviderConfig> {
    if (!db) return new Map([['codex', defaults('codex')]])
    const entries = providerEntries(db, ['codex'])
    for (const { target } of db.prepare("SELECT target FROM modelReconfirm WHERE scope='account'").all() as { target: string }[]) {
      const entry = entries.get(target)
      if (entry) entry.enabled = false
    }
    return entries
  }
  function cliModels(config: ProviderConfig) {
    return providerModels(config, catalogRows('codex', readModelCache(directory, config.id, config.generation)) || [])
  }
  function cliTarget(db: ProviderDatabase | null, ref: ModelSelectionRef, selecting = false): CompanionCodexTarget {
    const config = instances(db).get(ref.provider)
    if (!config?.enabled || !safeCompanionConfig(config) || (config.generation || '') !== ref.generation) stale()
    const item = ref.model ? cliModels(config).find(row => row.id === ref.model) : undefined
    if (db && ref.model && !item && removedModels(db, ref.provider).includes(ref.model)) stale()
    if (ref.model && (!isModelId(ref.model) || (selecting && (!item || item.hidden)))) stale()
    if (ref.effort && (!isEffort(ref.effort) || !ref.model || ((item || selecting) && !item?.efforts?.includes(ref.effort)))) stale()
    const target: CompanionCodexTarget = { ...ref, binaryPath: expand(config.binaryPath), homePath: expand(config.homePath) }
    const pool = codex()
    if (!pool || !pool.adapter(target)) stale()
    return target
  }
  function resolve(db: ProviderDatabase | null, api: CompanionApi | null, ref: ModelSelectionRef | null, selecting = false): CompanionResolvedTarget {
    if (!ref) stale()
    if (!apiId(ref.provider)) return { executor: 'codex', target: cliTarget(db, ref, selecting) }
    if (ref.effort || !api || typeof ref.generation !== 'string') stale()
    const provider = api.resolve(ref.provider, ref.model, ref.generation, true, selecting)
    return { executor: 'pi', provider }
  }
  function readSelection(db: ProviderDatabase | null, scope: string): ModelSelectionRef | null {
    if (!db) return null
    const val = choice(db, scope)
    return isSelectionRef(val) ? val : null
  }
  function lock(executor?: 'pi' | 'codex', expected?: ModelSelectionRef | null) {
    return read((db, api) => {
      const ref = readSelection(db, 'companion')
      if (expected !== undefined && !same(ref, expected)) stale()
      const result = resolve(db, api, ref)
      if (executor !== undefined && result.executor !== executor) stale()
      return { ...result, selection: ref, validateTarget: () => read((current, catalog) => resolve(current, catalog, ref)) }
    })
  }
  function selectedAdapter(target?: CompanionCodexTarget): CompanionCodexAdapter | null | undefined {
    const pool = codex()
    if (!pool) return null
    if (target) return pool.adapter(target)
    return read((db) => {
      const ref = readSelection(db, 'companion')
      if (ref && !apiId(ref.provider)) return pool.adapter(cliTarget(db, ref))
      const config = instances(db).get('codex')!
      return pool.adapter(cliTarget(db, { provider: 'codex', generation: config.generation || '', model: '' }))
    })
  }
  async function menu(): Promise<CompanionMenuResult> {
    const { rows, selection } = read((db, api) => {
      const items: (CompanionMenuRow & { adapter?: CompanionCodexAdapter | null })[] = (api?.list() || [])
        .filter(row => row.chat && row.enabled)
        .map(row => ({
          id: row.id, name: row.name, displayName: row.displayName,
          models: row.catalog, generation: row.generation, executor: 'pi',
        }))
      const pool = codex()
      if (pool) {
        for (const config of instances(db).values()) {
          if (!config.enabled || !safeCompanionConfig(config)) continue
          const ref: ModelSelectionRef = { provider: config.id, generation: config.generation || '', model: '' }
          items.push({
            id: config.id,
            name: config.name || (Object.hasOwn(providerNames, config.id) ? providerNames[config.id as keyof typeof providerNames] : config.id),
            models: cliModels(config),
            generation: ref.generation,
            executor: 'codex',
            adapter: pool.adapter(cliTarget(db, ref)),
          })
        }
      }
      return { rows: items, selection: readSelection(db, 'companion') }
    })
    const providers: CompanionMenuRow[] = []
    for (const { adapter, ...row } of rows) {
      if (!adapter || (await adapter.available() && codex())) providers.push(row)
    }
    check()
    let unavailable = false
    if (selection) {
      const row = providers.find(item => item.id === selection.provider)
      try { if (!row) stale(); lock(row.executor, selection) } catch { unavailable = true }
    }
    return { selection, unavailable, providers: connectionNames(providers) }
  }
  async function select(input: CompanionSelectionInput): Promise<CompanionMenuResult> {
    const { provider, model, effort = '', generation } = input
    const ref: ModelSelectionRef = { provider, model, effort, generation }
    if (typeof model !== 'string' || typeof effort !== 'string' || typeof generation !== 'string') stale()
    const result = read((db, api) => resolve(db, api, ref, true))
    if (result.target && !await selectedAdapter(result.target)?.available()) stale()
    const writer = openWriter()
    try {
      writer.transaction(() => {
        resolve(writer.db, writer.api, ref, true)
        saveChoice(writer.db, 'companion', ref)
        if (result.provider) saveChoice(writer.db, 'direct', ref)
      })
    } finally { writer.close() }
    return menu()
  }
  // This endpoint is not a work bridge. Permit only the independent, granted
  // Codex driver. Do not expose work variables, account commands or overrides.
  async function codexSettings(
    writer: { db: ProviderDatabase; transaction: <T>(fn: () => T) => T; directory?: string },
    input: CompanionSettingsInput,
  ): Promise<ProviderSettingsRow[]> {
    const listing = input.action === 'read' || input.action === 'refresh'
    if (!standalone() || !codex()) {
      if (listing) return []
      stale()
    }
    const service = providerSettings({ ...writer, directory }, null, ['codex'])
    let rows = service.handle({ action: 'read' })
    if (!listing) {
      const { id, action, config } = input
      const current = rows.find(row => row.id === id)
      if ((action !== 'add' && action !== 'save' && action !== 'delete') ||
          (current && (!safeCompanionConfig(current) || (current.generation || '') !== (input.generation ?? '')))) {
        stale()
      }
      if (action !== 'delete' && (!config || !safeCompanionConfig(config as CompanionConfigLike) || config.usageAccess !== (current?.usageAccess || false))) {
        stale()
      }
      rows = service.handle(input as ProviderSettingsInput)
    }
    const result: ProviderSettingsRow[] = []
    for (const row of rows) {
      if (!safeCompanionConfig(row)) continue
      const target: CompanionCodexTarget = {
        provider: row.id,
        generation: row.generation || '',
        binaryPath: expand(row.binaryPath),
        homePath: expand(row.homePath),
      }
      const pool = codex()
      const adapter = pool ? pool.adapter(target) : null
      const available = row.enabled && !!adapter && await adapter.available({ refresh: input.action === 'refresh' })
      check()
      if (!codex()) stale()
      result.push({
        ...row,
        overrides: {},
        plugin: true,
        restricted: true,
        available,
        models: cliModels(row),
        ...(row.enabled && { checkedAt: Date.now() }),
      })
    }
    return result
  }
  async function settings(input: CompanionSettingsInput) {
    const writer = openWriter()
    const { api } = writer
    const service = textGeneration({
      ...writer, directory, runner: {}, api, push() {},
      canManage: () => !signal?.aborted && enabled(),
      inspect: () => ({ enabled: false }),
    })
    const close = (): void => service.close()
    signal?.addEventListener('abort', close, { once: true })
    try {
      if (input.action !== 'textGenerators') return await codexSettings(writer, input)
      if (!input.op || !['read', 'connect', 'remove', 'select', 'cleanup', 'test'].includes(input.op)) stale()
      return await service.handle({ ...input, enabled: input.enabled ?? undefined } as TextHandleInput)
    } finally {
      signal?.removeEventListener('abort', close)
      close()
      writer.close()
    }
  }
  return {
    menu,
    select,
    settings,
    lock,
    selectedAdapter,
    async legacy(input: { providers?: unknown; activeId?: string }): Promise<CompanionMenuResult> {
      const writer = openWriter()
      try {
        if (input.providers) {
          if (choice(writer.db, 'imported')) rejectModel('useSettings')
          writer.api.importLegacy(input)
        }
        const row = writer.api.list().find(item => item.id === input.activeId || item.legacyId === input.activeId)
        if (!row) stale()
        return select({ provider: row.id, generation: row.generation, model: row.models[0]! })
      } finally { writer.close() }
    },
    getProvider(id?: string): ResolvedApiProvider | null {
      try {
        return read((db, api) => {
          const ref = readSelection(db, 'direct')
          if (!ref || (id && id !== ref.provider)) return null
          return resolve(db, api, ref).provider ?? null
        })
      } catch { return null }
    },
  }
}
