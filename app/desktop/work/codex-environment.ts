import { workToolEnvKeys } from './cli.ts'

const allowedToolKeys: ReadonlySet<string> = new Set(workToolEnvKeys)
const configPrefix = 'shell_environment_policy.set.'
const reservedEnvKey = /^CHONKYFISH_/i
const knownPolicyKeys: ReadonlySet<string> = new Set([
  'inherit',
  'ignore_default_excludes',
  'exclude',
  'set',
  'include_only',
  'filters',
  'experimental_use_profile',
])

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isValidEnvValue(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

function hasSafeRuntimeEnv(runtime: unknown): boolean {
  if (runtime == null) return true
  if (!isPlainRecord(runtime)) return false
  const env = runtime.env
  if (env == null) return true
  if (!isPlainRecord(env) || Object.getOwnPropertySymbols(env).length > 0) return false
  return Object.keys(env).every(key => !reservedEnvKey.test(key))
}

function hasPolicyOrProfile(config: Record<string, unknown>): boolean {
  return Object.keys(config).some(key =>
    (key === 'profile' || key === 'shell_environment_policy' || key.startsWith('shell_environment_policy.')) &&
    config[key] != null)
}

/**
 * Inspect the effective `result.config` (and optional `result.layers`) returned
 * by `config/read` without retaining or logging them. Fail closed whenever
 * filtering, exclusions, non-all inheritance, profiles, CHONKYFISH_* presets,
 * unknown policy fields, or disabled/unmerged layers with policy/profile exist.
 */
export function canShareCodexPolicy(config: unknown, layers?: unknown): boolean {
  if (!isPlainRecord(config) || config.profile != null) return false
  if (!Object.hasOwn(config, 'shell_environment_policy')) return false
  const policy = config.shell_environment_policy
  if (!isPlainRecord(policy) || Object.getOwnPropertySymbols(policy).length > 0) return false
  for (const key of Object.keys(policy)) {
    if (!knownPolicyKeys.has(key) && policy[key] != null) return false
  }
  if (policy.inherit != null && policy.inherit !== 'all') return false
  if (policy.exclude != null && (!Array.isArray(policy.exclude) || policy.exclude.length > 0)) return false
  if (policy.include_only != null || policy.filters != null) return false
  if (policy.experimental_use_profile != null && policy.experimental_use_profile !== false) return false
  if (policy.ignore_default_excludes != null && typeof policy.ignore_default_excludes !== 'boolean') return false
  if (policy.set != null) {
    if (!isPlainRecord(policy.set) || Object.getOwnPropertySymbols(policy.set).length > 0) return false
    if (Object.keys(policy.set).some(key => reservedEnvKey.test(key))) return false
  }
  if (layers !== undefined) {
    if (!Array.isArray(layers)) return false
    for (const layer of layers) {
      if (!isPlainRecord(layer) || !isPlainRecord(layer.name) || !isPlainRecord(layer.config)) return false
      if (Object.getOwnPropertySymbols(layer.config).length > 0) return false
      if (layer.disabledReason != null && layer.disabledReason !== '' && hasPolicyOrProfile(layer.config)) return false
    }
  }
  return true
}

/**
 * Map per-thread CHONKYFISH_* tool bindings to dotted Codex thread config
 * overrides (`shell_environment_policy.set.<KEY>`) so threads can share one
 * app-server process without overwriting CLI `-c` or config.toml entries.
 * Effective policy compatibility is verified via `config/read` before opening
 * a thread. Returns null when isolation cannot be guaranteed locally.
 */
export function codexThreadConfig(environment?: unknown, runtime?: unknown): Record<string, string> | null {
  if (!hasSafeRuntimeEnv(runtime)) return null
  if (environment == null) return {}
  if (!isPlainRecord(environment) || Object.getOwnPropertySymbols(environment).length > 0) return null
  const config: Record<string, string> = {}
  let hasEntries = false
  for (const key of Object.keys(environment)) {
    if (!allowedToolKeys.has(key)) return null
    const value = environment[key]
    if (value === undefined || value === null || value === '') continue
    if (!isValidEnvValue(value)) return null
    config[configPrefix + key] = value
    hasEntries = true
  }
  if (!hasEntries) return {}
  if (process.platform === 'win32') {
    if (!process.execPath || !isValidEnvValue(process.execPath)) return null
    config[configPrefix + 'CHONKYFISH_NODE'] = process.execPath
  }
  return config
}
