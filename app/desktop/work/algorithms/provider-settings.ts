import { drivers, type DriverId } from '../drivers.ts'
import { modelDisplayNames, type NamedModelRow } from '../../providers/algorithms/display-names.ts'
export { providerNames } from '../drivers.ts'

export type AgyAuthMethod = 'oauth-personal' | 'oauth-business' | 'gemini-api-key' | 'agent-platform'

export interface ProviderEnvEntry {
  name: string
  sensitive?: boolean
  value?: string
}

export interface CustomModelConfig {
  id: string
  name?: string
  efforts?: string[]
  defaultEffort?: string
}

export interface ProviderConfig {
  id: string
  driver: DriverId
  enabled: boolean
  usageAccess: boolean
  name: string
  color: string
  binaryPath: string
  homePath: string
  launchArgs: string
  authMethod: AgyAuthMethod
  gcpProject: string
  gcpLocation: string
  environment: ProviderEnvEntry[]
  customModels: CustomModelConfig[]
  labels: Record<string, string>
  hidden: string[]
  favorites: string[]
  modelOrder: string[]
  hasKey?: boolean
  generation?: string
  invalid?: boolean
}

export interface ProviderModelEntry extends NamedModelRow {
  custom?: boolean
  favorite?: boolean
  hidden?: boolean
  isDefault?: boolean
  efforts?: string[]
  defaultEffort?: string
  familyId?: string
  familyName?: string
  effort?: string
}

export interface EffectiveInfo {
  readonly enabled?: boolean
  readonly overrides?: Readonly<Record<string, boolean | undefined>>
  readonly [key: string]: unknown
}

// The instance is a picker/session identity, never an executable name.
export function driverOf(id: string): string
export function driverOf(id: string | null | undefined): string | undefined
export function driverOf(id?: string | null): string | undefined {
  if (typeof id !== 'string') return undefined
  const dot = id.indexOf('.')
  return dot === -1 ? id : id.slice(0, dot)
}

const PROVIDER_ID_RE = /^[a-z0-9_-]+(?:\.[a-zA-Z0-9_-]+)?$/
const NON_ID_CHARS_RE = /[^a-z0-9_-]+/g
const EDGE_DASH_RE = /^-+|-+$/g
const WS_RE = /\s/

export function providerId(id: unknown): id is string {
  return typeof id === 'string' && Object.hasOwn(drivers, driverOf(id)) && PROVIDER_ID_RE.test(id)
}

export const authMethods: Readonly<Record<AgyAuthMethod, string>> = {
  'oauth-personal': 'Google 账号',
  'oauth-business': 'Gemini Enterprise',
  'gemini-api-key': 'Gemini API 密钥',
  'agent-platform': 'Agent Platform (Vertex AI)',
}

export function defaults(id: string): ProviderConfig {
  const driver = driverOf(id) as DriverId
  return {
    id, driver, enabled: true, usageAccess: false, name: '', color: '', binaryPath: '', homePath: '', launchArgs: '',
    authMethod: 'oauth-personal', gcpProject: '', gcpLocation: '',
    environment: [], customModels: [], labels: {}, hidden: [], favorites: [], modelOrder: [],
  }
}

export function suggestInstance(driver: string, name: string, existing: readonly { readonly id: string }[], limit: number): string {
  const base = name.toLowerCase().replace(NON_ID_CHARS_RE, '-').replace(EDGE_DASH_RE, '') || driver
  const stem = base.slice(0, limit - driver.length - 5)
  const taken = new Set(existing.map(row => row.id))
  let suffix = stem
  for (let n = 2; taken.has(driver + '.' + suffix); n++) suffix = stem + '-' + n
  return suffix
}

export function effective(info: EffectiveInfo | null | undefined, projectId: string | null | undefined): boolean {
  return (projectId != null ? info?.overrides?.[projectId] : undefined) ?? info?.enabled ?? true
}

function isWhitespace(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  if (code === 32 || (code >= 9 && code <= 13)) return true
  return code >= 128 && WS_RE.test(text[index]!)
}

// Tokenize once, never invoke a shell. A literal quoted argument may contain spaces.
export function argumentsOf(value: string): string[] {
  const trimmed = value.trim()
  const args: string[] = []
  let quote: string | null = null
  let escape = false
  let word: string | null = null
  let runStart = -1
  const flushRun = (end: number): void => {
    if (runStart === -1) return
    word = (word ?? '') + trimmed.slice(runStart, end)
    runStart = -1
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (escape) {
      word = (word ?? '') + trimmed[i]!
      escape = false
    } else if (code === 92 && quote !== "'") {
      flushRun(i)
      escape = true
    } else if (quote && trimmed[i] === quote) {
      flushRun(i)
      quote = null
    } else if (!quote && (code === 34 || code === 39)) {
      flushRun(i)
      quote = trimmed[i]!
      word ??= ''
    } else if (!quote && isWhitespace(trimmed, i)) {
      flushRun(i)
      if (word !== null) { args.push(word); word = null }
    } else if (runStart === -1) {
      runStart = i
    }
  }
  flushRun(trimmed.length)
  if (quote || escape) throw new Error('启动参数中的引号或转义未结束。')
  if (word !== null) args.push(word)
  return args
}

export function providerModels<T extends ProviderModelEntry>(
  config: Pick<ProviderConfig, 'customModels' | 'favorites' | 'modelOrder' | 'labels' | 'hidden'>,
  reported: readonly T[],
): (ProviderModelEntry & { displayName?: string })[] {
  const known = new Set<string>()
  for (let i = 0; i < reported.length; i++) known.add(reported[i]!.id)
  const favorite = new Set(config.favorites)
  const hidden = new Set(config.hidden)
  const rank = new Map<string, number>()
  for (let i = 0; i < config.modelOrder.length; i++) rank.set(config.modelOrder[i]!, i)
  const labels = config.labels || {}
  const rows: ProviderModelEntry[] = []
  for (let i = 0; i < reported.length; i++) {
    const row = reported[i]!
    const hasLabel = !row.custom && Object.hasOwn(labels, row.id)
    const isFav = favorite.has(row.id)
    const isHidden = !row.custom && hidden.has(row.id)
    rows.push(hasLabel || isFav || isHidden
      ? { ...row, ...(hasLabel && { name: labels[row.id]! }), ...(isFav && { favorite: true }), ...(isHidden && { hidden: true }) }
      : row)
  }
  for (let i = 0; i < config.customModels.length; i++) {
    const model = config.customModels[i]!
    if (known.has(model.id)) continue
    const isFav = favorite.has(model.id)
    rows.push({ ...model, custom: true, ...(isFav && { favorite: true }) })
  }
  const group = (row: ProviderModelEntry): number => row.favorite ? 0 : row.hidden ? 2 : 1
  return modelDisplayNames(rows)
    .sort((a, b) => group(a) - group(b) || (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
}

export function authIssue(c: Pick<ProviderConfig, 'authMethod' | 'hasKey' | 'gcpProject' | 'gcpLocation'>): string {
  if (c.authMethod === 'gemini-api-key' && !c.hasKey) return '请填写 Gemini API 密钥。'
  if (c.gcpProject && c.gcpLocation) return ''
  if (c.authMethod === 'oauth-business') return '请填写 GCP 项目和区域。'
  if (c.authMethod === 'agent-platform' && !c.hasKey) return '请填写 API 密钥，或同时填写 GCP 项目和区域。'
  return ''
}

export function runtimeEnvironment(
  config: Pick<ProviderConfig, 'environment' | 'driver' | 'authMethod' | 'gcpProject' | 'gcpLocation'>,
  secrets: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = Object.create(null)
  for (let i = 0; i < config.environment.length; i++) {
    const v = config.environment[i]!
    env[v.name] = v.sensitive ? secrets[v.name] : v.value
  }
  const result = { ...env }
  if (config.driver === 'agy') {
    if (config.authMethod === 'gemini-api-key' && secrets.apiKey) result.GEMINI_API_KEY = secrets.apiKey
    if (config.authMethod === 'agent-platform') {
      result.GOOGLE_GENAI_USE_VERTEXAI = 'true'
      if (secrets.apiKey) result.GOOGLE_API_KEY = secrets.apiKey
    }
    if (config.authMethod === 'agent-platform' || config.authMethod === 'oauth-business') {
      if (config.gcpProject) result.GOOGLE_CLOUD_PROJECT = config.gcpProject
      if (config.gcpLocation) result.GOOGLE_CLOUD_LOCATION = config.gcpLocation
    }
  }
  return result
}
