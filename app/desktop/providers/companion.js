import { rejectModel } from './errors.js'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.js'
import { inspectPrivateDatabase } from '../../shared/platform/private-fs.js'
import { openDatabase } from '../work/database.js'
import { catalogRows, isEffort, isModelId } from '../work/models.js'
import { readModelCache } from '../work/model-cache.js'
import { defaults, providerModels, providerNames } from '../work/algorithms/provider-settings.js'
import { expand, providerEntries, providerSettings } from '../work/provider-settings.js'
import { textGeneration } from '../work/text-generation.js'
import { apiConnections } from './api.js'
import { apiId, connectionNames, safeCompanionConfig } from './algorithms/catalog.js'
import { choice, removedModels, saveChoice } from './references.js'

const stale = () => rejectModel('selection')
const same = (a,b) => a && b && a.provider === b.provider && a.generation === b.generation &&
  a.model === b.model && (a.effort || '') === (b.effort || '')

export function companionModels({ directory, modelsFile, enabled, codex, readOnly = false, standalone = () => false, signal }) {
  const file = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const exists = path => path && lstatSync(path, { throwIfNoEntry: false })
  function check() {
    if (signal?.aborted || !enabled()) stale()
  }
  function openWriter() {
    check()
    if (readOnly) rejectModel('readOnly')
    const database = openDatabase(directory, { configurationOnly: true })
    const api = apiConnections({ ...database, directory })
    try { api.migrate(modelsFile) } catch (error) { database.close(); throw error }
    return { ...database, api }
  }
  function read(fn) {
    check()
    const stat = exists(file)
    if (!stat && !exists(modelsFile)) return fn(null, null)
    // Upgrade old POSIX permissions through the same checked writer used for
    // schema upgrades. Read-only sessions never modify the database.
    const upgrade = stat && !readOnly && process.getuid && (stat.mode & 0o077)
    if (stat && !upgrade) {
      const verify = inspectPrivateDatabase(file)
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        verify()
        db.exec(`PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=${EPISODES.busyMs}; BEGIN`)
        const version = db.prepare('PRAGMA user_version').get().user_version
        if (version === DESKTOP.work.schema && (!exists(modelsFile) || choice(db, 'imported') || readOnly)) {
          const result = fn(db, apiConnections({ db, directory }))
          verify()
          return result
        }
        if (version > DESKTOP.work.schema) rejectModel('schema')
      } finally { db.close() }
    }
    if (readOnly) return fn(null, null)
    const writer = openWriter()
    try { return fn(writer.db, writer.api) } finally { writer.close() }
  }

  function instances(db) {
    if (!db) return new Map([['codex', defaults('codex')]])
    const entries = providerEntries(db, ['codex'])
    for (const { target } of db.prepare("SELECT target FROM modelReconfirm WHERE scope='account'").all()) {
      if (entries.has(target)) entries.get(target).enabled = false
    }
    return entries
  }
  function cliModels(config) {
    return providerModels(config, catalogRows('codex', readModelCache(directory, config.id, config.generation)) || [])
  }
  function cliTarget(db, ref, selecting = false) {
    const config = instances(db).get(ref.provider)
    if (!config?.enabled || !safeCompanionConfig(config) || (config.generation || '') !== ref.generation) stale()
    const item = ref.model && cliModels(config).find(row => row.id === ref.model)
    if (db && ref.model && !item && removedModels(db, ref.provider).includes(ref.model)) stale()
    if (ref.model && (!isModelId(ref.model) || (selecting && (!item || item.hidden)))) stale()
    if (ref.effort && (!isEffort(ref.effort) || !ref.model || ((item || selecting) && !item?.efforts?.includes(ref.effort)))) stale()
    const target = { ...ref, binaryPath: expand(config.binaryPath), homePath: expand(config.homePath) }
    if (!codex()?.adapter(target)) stale()
    return target
  }
  function resolve(db, api, ref, selecting = false) {
    if (!ref) stale()
    if (!apiId(ref.provider)) return { executor: 'codex', target: cliTarget(db, ref, selecting) }
    if (ref.effort || !api || typeof ref.generation !== 'string') stale()
    const provider = api.resolve(ref.provider, ref.model, ref.generation, true, selecting)
    return { executor: 'pi', provider }
  }
  function lock(executor, expected) {
    return read((db, api) => {
      const ref = db && choice(db, 'companion')
      if (expected !== undefined && !same(ref, expected)) stale()
      const result = resolve(db, api, ref)
      if (executor !== undefined && result.executor !== executor) stale()
      return { ...result, selection: ref, validateTarget: () => read((current, catalog) => resolve(current, catalog, ref)) }
    })
  }
  function selectedAdapter(target) {
    if (!codex()) return null
    if (target) return codex().adapter(target)
    return read((db, api) => {
      const ref = db && choice(db, 'companion')
      if (ref && !apiId(ref.provider)) return codex().adapter(cliTarget(db, ref))
      const config = instances(db).get('codex')
      return codex().adapter(cliTarget(db, { provider: 'codex', generation: config.generation || '', model: '' }))
    })
  }
  async function menu() {
    const { rows, selection } = read((db, api) => {
      const rows = (api?.list() || []).filter(row => row.chat && row.enabled).map(row => ({
        id: row.id, name: row.name, displayName: row.displayName, models: row.catalog, generation: row.generation, executor: 'pi',
      }))
      if (codex()) for (const config of instances(db).values()) {
        if (!config.enabled || !safeCompanionConfig(config)) continue
        const ref = { provider: config.id, generation: config.generation || '', model: '' }
        rows.push({ id: config.id, name: config.name || providerNames[config.id] || config.id, models: cliModels(config),
          generation: ref.generation, executor: 'codex', adapter: codex().adapter(cliTarget(db, ref)) })
      }
      return { rows, selection: db ? choice(db, 'companion') : null }
    })
    const providers = []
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
  async function select(input) {
    const { provider, model, effort = '', generation } = input
    const ref = { provider, model, effort, generation }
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
  async function codexSettings(writer, input) {
    const listing = ['read', 'refresh'].includes(input.action)
    if (!standalone() || !codex()) {
      if (listing) return []
      stale()
    }
    const service = providerSettings({ ...writer, directory }, null, ['codex'])
    let rows = service.handle({ action: 'read' })
    if (!listing) {
      const { id, action, config } = input
      const current = rows.find(row => row.id === id)
      if (!['add','save','delete'].includes(action) ||
          (current && (!safeCompanionConfig(current) || (current.generation || '') !== (input.generation ?? '')))) stale()
      if (action !== 'delete' && (!config || !safeCompanionConfig(config) || config.usageAccess !== (current?.usageAccess || false))) stale()
      rows = service.handle(input)
    }
    const result = []
    for (const row of rows) {
      if (!safeCompanionConfig(row)) continue
      const target = { provider: row.id, generation: row.generation || '',
        binaryPath: expand(row.binaryPath), homePath: expand(row.homePath) }
      const adapter = codex()?.adapter(target)
      const available = row.enabled && !!adapter && await adapter.available({ refresh: input.action === 'refresh' })
      check()
      if (!codex()) stale()
      result.push({ ...row, overrides: {}, plugin: true, restricted: true,
        available, models: cliModels(row), ...(row.enabled && { checkedAt: Date.now() }) })
    }
    return result
  }
  async function settings(input) {
    const writer = openWriter()
    const { api } = writer
    const service = textGeneration({ ...writer, directory, runner: {}, api, push() {},
      canManage: () => !signal?.aborted && enabled(), inspect: () => ({ enabled: false }) })
    const close = () => service.close()
    signal?.addEventListener('abort', close, { once: true })
    try {
      if (input.action !== 'textGenerators') return await codexSettings(writer, input)
      if (!['read','connect','remove','select','cleanup','test'].includes(input.op)) stale()
      return await service.handle(input)
    } finally {
      signal?.removeEventListener('abort', close)
      close()
      writer.close()
    }
  }
  return { menu, select, settings, lock, selectedAdapter,
    async legacy(input) {
      const writer = openWriter()
      try {
        if (input.providers) {
          if (choice(writer.db, 'imported')) rejectModel('useSettings')
          writer.api.importLegacy(input)
        }
        const row = writer.api.list().find(item => item.id === input.activeId || item.legacyId === input.activeId)
        if (!row) stale()
        return select({ provider: row.id, generation: row.generation, model: row.models[0] })
      } finally { writer.close() }
    },
    getProvider(id) {
      try {
        return read((db, api) => {
          const ref = db && choice(db, 'direct')
          if (!ref || (id && id !== ref.provider)) return null
          return resolve(db, api, ref).provider
        })
      } catch { return null }
    },
  }
}
