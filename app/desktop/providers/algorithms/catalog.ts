import { providerId, providerNames } from '../../work/algorithms/provider-settings.ts'
import { modelDisplayNames } from './display-names.ts'

export interface CatalogConfig {
  readonly modelOrder?: readonly string[]
  readonly favorites?: readonly string[]
  readonly hidden?: readonly string[]
  readonly labels?: Readonly<Record<string, string>>
}

export interface CatalogModel {
  id: string
  name: string
  displayName?: string
  favorite?: boolean
  hidden?: boolean
}

export interface CatalogEdit {
  readonly action: string
  readonly id?: string
  readonly name?: string
  readonly offset?: number
}

export type CatalogEditPatch =
  | { readonly hidden: string[] }
  | { readonly favorites: string[] }
  | { readonly models: string[] }
  | { readonly labels: Record<string, string>; readonly models: string[] }
  | { readonly modelOrder: string[] }

export interface NamedConnection {
  readonly id: string
  readonly name?: string
  readonly displayName?: string
}

export interface CompanionConfigLike {
  readonly driver?: string
  readonly invalid?: boolean
  readonly launchArgs?: string
  readonly environment?: readonly unknown[]
}

const API_ID_RE = /^api\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const BAD_MODEL_RE = /[\s\x00-\x1f\x7f]/

// CLI driver registration stays closed. API IDs can never reach a CLI launcher.
export const apiId = (id: unknown): id is string => typeof id === 'string' && API_ID_RE.test(id)
export const conversationId = (id: unknown): id is string => providerId(id) || apiId(id)
export const supportsChat = (kind: unknown): boolean => kind === 'compatible' || kind === 'openai'
function isWellFormedString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false
      const next = value.charCodeAt(++i)
      if (next < 0xdc00 || next > 0xdfff) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

export const validApiModel = (id: unknown, max: number): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= max && !BAD_MODEL_RE.test(id) && isWellFormedString(id)

function rankMap(modelOrder: readonly string[] | undefined): Map<string, number> {
  const ranks = new Map<string, number>()
  if (!modelOrder) return ranks
  for (let i = 0; i < modelOrder.length; i++) ranks.set(modelOrder[i]!, i)
  return ranks
}

export function catalogModels(config: CatalogConfig, ids: readonly string[]): CatalogModel[] {
  const ranks = rankMap(config.modelOrder)
  const favorites = new Set(config.favorites)
  const hidden = new Set(config.hidden)
  const labels = config.labels || {}
  const rows: CatalogModel[] = []
  for (const id of ids) {
    const row: CatalogModel = { id, name: (Object.hasOwn(labels, id) && labels[id]) || id }
    if (favorites.has(id)) row.favorite = true
    if (hidden.has(id)) row.hidden = true
    rows.push(row)
  }
  return modelDisplayNames(rows).sort((a, b) =>
    Number(!!b.favorite) - Number(!!a.favorite) ||
    (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity))
}

// Send only the changed row through the native bridge. A catalog returned by
// discovery can be much larger than one settings request.
export function editCatalog(
  ids: readonly string[],
  config: CatalogConfig,
  { action, id, name, offset }: CatalogEdit,
): CatalogEditPatch | null {
  if (action === 'hideAll' || action === 'showAll') return { hidden: action === 'hideAll' ? ids.slice() : [] }
  if (typeof id !== 'string') return null
  const exists = ids.includes(id)
  if (action === 'add' ? exists : !exists) return null
  if (action === 'remove') return { models: ids.filter(item => item !== id) }
  if (action === 'add' || action === 'rename') {
    const labels: Record<string, string> = { ...config.labels }
    if (name === id) delete labels[id]
    else if (typeof name === 'string') Object.defineProperty(labels, id, { value: name, enumerable: true })
    else return null
    return { labels, models: exists ? ids.slice() : [...ids, id] }
  }
  if (action === 'move' && (offset === 1 || offset === -1)) {
    const ranks = rankMap(config.modelOrder)
    const favorites = new Set(config.favorites)
    const modelOrder = ids.toSorted((a, b) =>
      Number(favorites.has(b)) - Number(favorites.has(a)) ||
      (ranks.get(a) ?? Infinity) - (ranks.get(b) ?? Infinity))
    const index = modelOrder.indexOf(id)
    if (index + offset < 0 || index + offset >= ids.length) return null
    modelOrder.splice(index, 1)
    modelOrder.splice(index + offset, 0, id)
    return { modelOrder }
  }
  if (action === 'show' || action === 'hide' || action === 'star' || action === 'unstar') {
    const isHidden = action === 'show' || action === 'hide'
    const current = isHidden ? config.hidden : config.favorites
    const values = (current || []).filter(item => item !== id)
    if (action === 'hide' || action === 'star') values.push(id)
    return isHidden ? { hidden: values } : { favorites: values }
  }
  return null
}

function connectionLabel(row: NamedConnection): string {
  if (row.name) return row.name
  return Object.hasOwn(providerNames, row.id) ? providerNames[row.id as keyof typeof providerNames] : row.id
}

export function connectionNames<T extends NamedConnection>(rows: readonly T[]): (T & { displayName?: string })[] {
  const counts = new Map<string, number>()
  const labels: string[] = []
  let hasDup = false
  for (const row of rows) {
    const name = connectionLabel(row)
    labels.push(name)
    const next = (counts.get(name) ?? 0) + 1
    counts.set(name, next)
    if (next > 1) hasDup = true
  }
  if (!hasDup) return rows.slice()
  const prefix12ByName = new Map<string, Map<string, number>>()
  for (let i = 0; i < rows.length; i++) {
    const name = labels[i]!
    if ((counts.get(name) ?? 0) < 2) continue
    const id = rows[i]!.id
    if (id.length < 12) continue
    let map = prefix12ByName.get(name)
    if (!map) { map = new Map(); prefix12ByName.set(name, map) }
    const prefix = id.slice(0, 12)
    map.set(prefix, (map.get(prefix) ?? 0) + 1)
  }
  return rows.map((row, i) => {
    const name = labels[i]!
    if ((counts.get(name) ?? 0) < 2) return row
    let suffix = row.id
    if (apiId(row.id)) {
      const prefix = row.id.slice(0, 12)
      if ((prefix12ByName.get(name)?.get(prefix) ?? 0) < 2) suffix = prefix
    }
    return { ...row, displayName: name + ' · ' + suffix }
  })
}

export function safeCompanionConfig(config: CompanionConfigLike): boolean {
  return config.driver === 'codex' && !config.invalid && !config.launchArgs &&
    Array.isArray(config.environment) && !config.environment.length
}
