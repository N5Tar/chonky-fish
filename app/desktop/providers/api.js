import { rejectModel } from './errors.js'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { decrypt, encrypt } from '../work/provider-settings.js'
import { generatorApi, generatorEndpoint } from '../work/text-api.js'
import { apiId, catalogModels, connectionNames, editCatalog, supportsChat, validApiModel } from './algorithms/catalog.js'
import { containsCredential } from './algorithms/credential-filter.js'
import { choice, impact, invalidateBindings, saveChoice } from './references.js'

const { textGeneration: limits, providerSettings } = DESKTOP.work
const valid = (s, max) => typeof s === 'string' && s.isWellFormed() && s.length <= max && !/[\x00-\x1f\x7f]/.test(s)
const stale = () => rejectModel('changed')
const unavailable = () => rejectModel('unavailable')

function normalizeCatalog(ids, previous, input, key, allowEmpty = false) {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.length > limits.models ||
      ids.some(id => !validApiModel(id, limits.modelChars) || containsCredential(id, key)) ||
      new Set(ids).size !== ids.length) rejectModel('invalidIds')
  const config = { ...previous }
  for (const field of ['hidden', 'favorites', 'modelOrder']) {
    const values = input[field] ?? previous[field] ?? []
    if (!Array.isArray(values)) rejectModel('badList')
    config[field] = [...new Set(values.filter(id => ids.includes(id)))]
  }
  const labels = input.labels ?? previous.labels ?? {}
  config.labels = Object.fromEntries(ids.filter(id => Object.hasOwn(labels, id)).map(id => {
    if (!valid(labels[id], DESKTOP.work.maxModelNameChars) || containsCredential(labels[id], key)) rejectModel('badName')
    return [id, labels[id].trim()]
  }))
  if (input.contextWindow !== undefined) {
    if (!Number.isSafeInteger(input.contextWindow) || input.contextWindow < 0) rejectModel('badContext')
    config.contextWindow = input.contextWindow
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') rejectModel('badEnabled')
    config.enabled = input.enabled
  }
  return config
}

// Existing generator primary keys remain the encryption AAD. The single prefix
// is added at the storage boundary, never by a UI or a caller.
export function apiConnections({ db, directory, transaction }) {
  const query = 'SELECT g.*,a.config,a.legacyId FROM textGenerator g JOIN modelApi a ON a.id=g.id'
  const find = id => apiId(id) && db.prepare(query + ' WHERE g.id=?').get(id.slice(4))
  const secret = row => decrypt(directory, 'generator:' + row.id, row.secret).key || ''
  const describe = row => {
    const config = JSON.parse(row.config)
    const models = JSON.parse(row.models)
    const id = 'api.' + row.id
    return { id, name: row.name, kind: row.kind, endpoint: row.endpoint, hasKey: !!row.secret,
      enabled: config.enabled !== false, generation: config.generation || '', revision: config.revision || '',
      contextWindow: config.contextWindow, models, catalog: catalogModels(config, models),
      legacyId: row.legacyId, chat: supportsChat(row.kind), legacyHttp: !!config.legacyHttp }
  }
  function list() {
    return connectionNames(db.prepare(query + ' ORDER BY g.rowid').all().map(describe))
  }
  function health(row) {
    if (!row?.chat) return { available: false, enabled: false, reason: '此连接不可用于对话。' }
    return { driver: 'api', name: row.name, displayName: row.displayName, enabled: row.enabled, available: row.enabled,
      generation: row.generation, contextWindow: row.contextWindow, models: row.catalog, modelsStatus: 'ready',
      ...(!row.enabled && { reason: '此连接已停用，请在设置 → 模型中启用。' }) }
  }
  function resolve(id, model, generation, chat = true, selecting = false) {
    const row = find(id)
    if (!row) unavailable()
    const item = describe(row)
    if (!item.enabled || (chat && !item.chat) || !item.models.includes(model)) unavailable()
    if (selecting && item.catalog.find(m => m.id === model)?.hidden) unavailable()
    if (generation !== undefined && item.generation !== generation) stale()
    return { id, model, name: item.name, generation: item.generation, contextWindow: item.contextWindow,
      kind: row.kind, baseUrl: row.endpoint, apiKey: secret(row) }
  }
  function store(id, name, kind, endpoint, key, models, config, legacyId = null, savedSecret) {
    const data = savedSecret === undefined ? encrypt(directory, 'generator:' + id, key ? { key } : {}, db) : savedSecret
    db.prepare(`INSERT INTO textGenerator VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,kind=excluded.kind,endpoint=excluded.endpoint,secret=excluded.secret,models=excluded.models`)
      .run(id, name, kind, endpoint, data, JSON.stringify(models))
    db.prepare(`INSERT INTO modelApi VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config`)
      .run(id, JSON.stringify({ ...config, revision: randomUUID() }), legacyId)
  }
  async function connect(input, signal) {
    const previous = input.id ? find(input.id) : null
    if (input.id && !previous) stale()
    const kind = input.kind ?? previous?.kind
    const name = input.name ?? previous?.name
    if (!valid(name, providerSettings.name) || !name.trim() || !valid(input.key ?? '', providerSettings.variableChars)) rejectModel('nameKey')
    const original = JSON.parse(previous?.config ?? '{}')
    const address = input.endpoint ?? previous?.endpoint
    const legacyHttp = original.legacyHttp === true && previous?.endpoint === address && kind === previous.kind
    const endpoint = generatorEndpoint(kind, address, legacyHttp)
    if (input.revision !== undefined && input.revision !== (original.revision || '')) stale()
    const reuse = previous && previous.endpoint === endpoint && previous.kind === kind && !input.clearKey
    const key = input.key?.trim() || (reuse ? secret(previous) : '')
    if (!key && kind !== 'compatible') rejectModel('keyRequired')
    if (containsCredential(name, key) || containsCredential(endpoint, key)) rejectModel('exposed')
    const changed = previous && (!reuse || !!input.key?.trim())
    const id = previous?.id || randomUUID()
    const saved = previous && JSON.parse(previous.models)
    if (input.catalogEdit) {
      const patch = saved && input.revision !== undefined && editCatalog(saved, original, input.catalogEdit)
      if (!patch) stale()
      input = { ...input, ...patch }
    }
    let models = input.models ?? (!input.discover && saved)
    if (!models) {
      const discovered = await generatorApi({ kind, endpoint, key }, signal).models()
      models = input.discover && saved ? [...new Set([...saved, ...discovered])] : discovered
    }
    signal.throwIfAborted()
    const config = normalizeCatalog(models, original, input, key, !!previous)
    if (!legacyHttp) delete config.legacyHttp
    if (!previous || changed) config.generation = randomUUID()
    transaction(() => {
      if (previous && find(input.id)?.config !== previous.config) stale()
      if (!previous && list().length >= limits.generators) rejectModel('tooMany')
      if (changed) invalidateBindings(db, input.id)
      store(id, name.trim(), kind, endpoint, key, models, config, previous?.legacyId, changed ? undefined : previous?.secret)
      // Charge each stored ID once, as in v50. A rename adds only the label,
      // independent of sorting, favorite and hidden flags, or picker rendering.
      const directory = list().map(({ id, name, kind, endpoint, models, catalog }) => ({
        id, name, kind, endpoint, models, labels: catalog.filter(m => m.name !== m.id).map(m => m.name),
      }))
      if (Buffer.byteLength(JSON.stringify(directory)) > limits.maxBytes) rejectModel('tooLarge')
    })
    return 'api.' + id
  }
  function remove(id, revision) {
    transaction(() => {
      const row = find(id)
      if (!row || (revision !== undefined && revision !== describe(row).revision)) stale()
      invalidateBindings(db, id)
      db.prepare('DELETE FROM modelApi WHERE id=?').run(row.id)
      db.prepare('DELETE FROM textGenerator WHERE id=?').run(row.id)
    })
  }
  // Keep the old file untouched (it can belong to DSH). Import and marker
  // commit together. A parse/validation/key failure leaves no partial entries.
  function migrate(file) {
    if (!file || choice(db, 'imported')) return
    let raw
    try { raw = JSON.parse(readFileSync(file, 'utf8')) }
    catch (error) {
      if (error.code === 'ENOENT') return
      rejectModel('unreadable')
    }
    importLegacy(raw, true)
  }
  function importLegacy(raw, fromDisk = false) {
    if (!Array.isArray(raw?.providers)) rejectModel('corrupt')
    transaction(() => {
      if (choice(db, 'imported')) return
      let active
      for (const item of raw.providers) {
        if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' ||
          !item.name.trim() || !validApiModel(item.model, limits.modelChars) ||
          (item.models != null && !Array.isArray(item.models))) rejectModel('invalid')
        const id = randomUUID(), generation = randomUUID()
        const endpoint = generatorEndpoint('compatible', item.baseUrl, fromDisk)
        const key = item.apiKey ?? ''
        if (typeof key !== 'string') rejectModel('oldKey')
        if ([item.name, item.id, endpoint].some(value => containsCredential(value, key))) rejectModel('oldExposed')
        const ids = [...new Set([item.model, ...(item.models || [])])]
        const config = normalizeCatalog(ids, { generation }, item, key)
        if (fromDisk && endpoint.startsWith('http:') && !['localhost','127.0.0.1','[::1]'].includes(new URL(endpoint).hostname)) config.legacyHttp = true
        store(id, item.name.trim(), 'compatible', endpoint, key, ids, config, item.id)
        if (item.id === raw.activeId || (!raw.activeId && !active)) active = { provider: 'api.' + id, model: item.model, generation }
      }
      if (raw.activeId && !active) rejectModel('oldTarget')
      if (active && !choice(db, 'direct')) {
        saveChoice(db, 'direct', active)
        if (!choice(db, 'companion')) saveChoice(db, 'companion', active)
      }
      saveChoice(db, 'imported', true)
    })
  }
  return { list, resolve, connect, remove, migrate, importLegacy, inspect(id) {
    const row = find(id)
    return health(row && describe(row))
  }, health: () => Object.fromEntries(list().filter(row => row.chat).map(row => [row.id, health(row)])),
  settings: () => list().map(row => ({ ...row, impact: impact(db, row.id) })) }
}
