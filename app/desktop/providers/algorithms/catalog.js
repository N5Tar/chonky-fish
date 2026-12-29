import { providerId, providerNames } from '../../work/algorithms/provider-settings.js'
import { modelDisplayNames } from './display-names.js'

// CLI driver registration stays closed. API IDs can never reach a CLI launcher.
export const apiId = id => typeof id === 'string' && /^api\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
export const conversationId = id => providerId(id) || apiId(id)
export const supportsChat = kind => kind === 'compatible' || kind === 'openai'
export const validApiModel = (id, max) => typeof id === 'string' && id.length > 0 && id.length <= max &&
  id.isWellFormed() && !/[\s\x00-\x1f\x7f]/.test(id)

export function catalogModels(config, ids) {
  const ranks = new Map((config.modelOrder || []).map((id, index) => [id, index]))
  const favorites = new Set(config.favorites)
  const hidden = new Set(config.hidden)
  return modelDisplayNames(ids.map(id => ({
    id, name: (Object.hasOwn(config.labels || {}, id) && config.labels[id]) || id,
    ...(favorites.has(id) && { favorite: true }), ...(hidden.has(id) && { hidden: true }),
  }))).sort((a,b) => Number(!!b.favorite) - Number(!!a.favorite) ||
    (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity))
}

// Send only the changed row through the native bridge. A catalog returned by
// discovery can be much larger than one settings request.
export function editCatalog(ids, config, { action, id, name, offset }) {
  if (action === 'hideAll' || action === 'showAll') return { hidden: action === 'hideAll' ? ids : [] }
  const exists = ids.includes(id)
  if (action === 'add' ? exists : !exists) return null
  if (action === 'remove') return { models: ids.filter(item => item !== id) }
  if (action === 'add' || action === 'rename') {
    const labels = { ...config.labels }
    if (name === id) delete labels[id]
    else Object.defineProperty(labels, id, { value: name, enumerable: true })
    return { labels, models: exists ? ids : [...ids, id] }
  }
  if (action === 'move' && (offset === 1 || offset === -1)) {
    const modelOrder = catalogModels(config, ids).map(m => m.id)
    const index = modelOrder.indexOf(id)
    if (index + offset < 0 || index + offset >= ids.length) return null
    modelOrder.splice(index, 1)
    modelOrder.splice(index + offset, 0, id)
    return { modelOrder }
  }
  if (['show', 'hide', 'star', 'unstar'].includes(action)) {
    const field = action === 'show' || action === 'hide' ? 'hidden' : 'favorites'
    const values = (config[field] || []).filter(item => item !== id)
    if (action === 'hide' || action === 'star') values.push(id)
    return { [field]: values }
  }
  return null
}

export function connectionNames(rows) {
  const label = row => row.name || providerNames[row.id] || row.id
  const names = new Map()
  for (const row of rows) names.set(label(row), (names.get(label(row)) || 0) + 1)
  return rows.map(row => {
    const name = label(row)
    if (names.get(name) < 2) return row
    const suffix = apiId(row.id) ? row.id.slice(0, 12) : row.id
    const unique = !rows.some(other => other !== row && other.id.startsWith(suffix) && label(other) === name)
    return { ...row, displayName: name + ' · ' + (unique ? suffix : row.id) }
  })
}

export function safeCompanionConfig(config) {
  return config.driver === 'codex' && !config.invalid && !config.launchArgs && Array.isArray(config.environment) && !config.environment.length
}
