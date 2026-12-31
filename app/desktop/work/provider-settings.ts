import { rejectModel } from '../providers/errors.ts'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { requireWindowsPrivateDirectory, requireWindowsPrivateFile } from '../../shared/platform/windows-work-security.ts'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import {
  argumentsOf,
  authMethods,
  defaults,
  driverOf,
  providerId,
  runtimeEnvironment,
  type AgyAuthMethod,
  type CustomModelConfig,
  type ProviderConfig,
  type ProviderEnvEntry,
} from './algorithms/provider-settings.ts'
import { isModelId, isEffort } from './models.ts'
import { providers } from './manifest.ts'
import { impact, invalidateBindings, removedModels, updateCustomModels, type ProviderDatabase, type ProviderImpact } from '../providers/references.ts'
import { locked, reject } from './database.ts'
import type { CliRuntime, RunnerRegistry } from './executor-types.ts'

export interface ProviderRunnerPort {
  configure(value: RunnerRegistry): void
  inspect(id: string): { available?: boolean; checking?: boolean; reason?: string; models?: readonly { readonly id: string }[]; modelsStatus?: string; model?: string; modelError?: string }
  status(id: string): { operation?: string; plugin?: boolean; available?: boolean; [key: string]: unknown }
  reconfigure(id: string, restart: boolean): void
  scheduleChecks(seconds: number): void
  checkProviders(): void
  manageProvider(id: string, operation: string): void
  releaseInstance?(id: string): void
}

export interface ProviderSettingsDeps {
  db: ProviderDatabase
  transaction: <T>(fn: () => T) => T
  directory: string
}

export interface ProviderSettingsInput {
  action: string
  id?: string
  seconds?: number
  generation?: string
  projects?: readonly string[]
  enabled?: boolean | null
  config?: Record<string, unknown>
}

export interface ProviderSettingsRow extends ProviderConfig {
  impact: ProviderImpact
  overrides: Record<string, boolean>
  plugin?: boolean
  available?: boolean
  reason?: string
  operation?: string
  [key: string]: unknown
}

export interface ProviderInspectResult {
  available: boolean
  enabled?: boolean
  reason?: string
  models?: readonly { readonly id: string }[]
  removed?: string[]
  driver?: ProviderConfig['driver']
  generation?: string
  name?: string
  color?: string
  overrides?: Record<string, boolean>
  [key: string]: unknown
}

const { work, files } = DESKTOP
const limits = work.providerSettings
const RESERVED_ENV_RE = /^(?:HOME|PATH|CODEX_HOME|GEMINI_HOME|CHONKYFISH_.*|DYLD_.*|LD_.*|NODE_OPTIONS|BASH_ENV|ENV|__proto__|apiKey)$/i
const WINDOWS_RESERVED_ENV_RE = /^(?:SystemRoot|WinDir|ComSpec|ProgramFiles.*|ProgramData|APPDATA|LocalAppData|UserProfile|PSModulePath|PathExt|Node_Path|TEMP|TMP)$/i
const ENV_NAME_RE = /^[A-Za-z_]\w*$/
const SENSITIVE_ENV_RE = /(?:API_?KEY|PASSWORD|TOKEN|SECRET|CREDENTIAL)/i
const COLOR_RE = /^#[0-9a-f]{6}$/i
const WIN_DRIVE_PATH_RE = /^[a-z]:[\\/][^:\0\r\n]+$/i
const CLAUDE_CODE_RE = /claude[\s_.:/-]*code/i
const BAD_STRING_RE = /[\x00-\x1f\x7f]/
const TEXT_FIELDS = {
  name: limits.name,
  binaryPath: work.maxPathChars,
  homePath: work.maxPathChars,
  launchArgs: limits.args,
  gcpProject: limits.name,
  gcpLocation: limits.name,
} as const

type TextField = keyof typeof TEXT_FIELDS
type SecretsMap = Record<string, string | undefined>

const isValidString = (s: unknown, length: number): s is string =>
  typeof s === 'string' && s.length <= length && s.isWellFormed() && !BAD_STRING_RE.test(s)

export const expand = (path: string): string => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path

function accountHome(config: ProviderConfig): string {
  if (config.driver !== 'codex') return config.driver
  const envHome = process.env.CODEX_HOME || ''
  const fallback = isAbsolute(envHome) ? envHome : join(homedir(), files.codexHome)
  const path = resolve(expand(config.homePath) || fallback)
  try { return realpathSync.native(path) } catch { return path }
}

function key(directory: string, create: boolean): Buffer {
  const path = join(directory, files.workDirectory, files.workProviderKey)
  if (process.platform === 'win32') requireWindowsPrivateDirectory(dirname(path))
  if (create) {
    try { writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  let fd: number
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    fd = openSync(path, flags)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !create) rejectModel('restoreKey')
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 32) throw new Error()
    if (process.platform === 'win32') requireWindowsPrivateFile(path, stat)
    else if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error()
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

function unseal(material: Buffer, id: string, data: Uint8Array): SecretsMap {
  const cipher = createDecipheriv('aes-256-gcm', material, data.subarray(0, 12))
  cipher.setAAD(Buffer.from(id))
  cipher.setAuthTag(data.subarray(12, 28))
  const parsed = JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8')) as SecretsMap
  return Object.assign(Object.create(null) as SecretsMap, parsed)
}

export function encrypt(
  directory: string,
  id: string,
  values: Readonly<Record<string, string | undefined>>,
  db?: ProviderDatabase,
): Buffer | null {
  if (!Object.keys(values).length) return null
  // Do not split an existing store across keys after a partial restore. One
  // authenticated row suffices, so an isolated corrupt entry stays isolated.
  const records = (db?.prepare(`SELECT 'generator:' || id AS aad,secret FROM textGenerator WHERE secret IS NOT NULL
    UNION ALL SELECT id,secrets FROM workProvider WHERE secrets IS NOT NULL`).all() as { aad: string; secret: Uint8Array }[] | undefined) ?? []
  const material = key(directory, !records.length)
  if (records.length && !records.some(record => {
    try { unseal(material, record.aad, record.secret); return true }
    catch { return false }
  })) rejectModel('restoreKey')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', material, iv)
  cipher.setAAD(Buffer.from(id))
  const data = Buffer.concat([cipher.update(JSON.stringify(values)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data])
}

export function decrypt(directory: string, id: string, data: Uint8Array | null | undefined): SecretsMap {
  if (!data) return Object.create(null) as SecretsMap
  return unseal(key(directory, false), id, data)
}

function normalize(id: string, input: unknown): { config: ProviderConfig }
function normalize(
  id: string,
  input: unknown,
  previous: ProviderConfig,
  stored: SecretsMap,
): { config: ProviderConfig; secrets: SecretsMap; changed: boolean }
function normalize(
  id: string,
  input: unknown,
  previous?: ProviderConfig,
  stored?: SecretsMap,
): { config: ProviderConfig; secrets?: SecretsMap; changed?: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) reject('提供方配置无效。')
  const src = input as Record<string, unknown>
  const config = defaults(id)
  const secrets = Object.create(null) as SecretsMap
  const codex = config.driver === 'codex'
  for (const field of Object.keys(TEXT_FIELDS) as TextField[]) {
    const raw = src[field] ?? ''
    if (!isValidString(raw, TEXT_FIELDS[field])) reject('设置内容过长或包含控制字符。')
    config[field] = raw.trim()
  }
  if (typeof src.enabled !== 'boolean' || typeof src.color !== 'string' || (src.color && !COLOR_RE.test(src.color))) {
    reject('提供方设置无效。')
  }
  config.enabled = src.enabled
  config.usageAccess = src.usageAccess === true
  config.color = src.color || ''
  const executableNames = config.driver === 'cursor' ? ['cursor-agent', 'agent'] : [config.driver]
  if (executableNames.includes(config.binaryPath)) config.binaryPath = ''
  if ([config.binaryPath, config.homePath].some(p => p && (process.platform === 'win32'
    ? !WIN_DRIVE_PATH_RE.test(expand(p))
    : !expand(p).startsWith('/')))) {
    reject('请输入绝对路径或以 ~/ 开头的路径。')
  }
  if (config.driver === 'dsh' && config.launchArgs) reject('DSH 使用固定的 ACP 启动参数。')
  if (!codex && config.homePath) reject('此提供方不支持 CODEX_HOME。')
  try { argumentsOf(config.launchArgs) } catch (error) { reject((error as Error).message) }
  if (config.driver === 'agy') {
    if (typeof src.authMethod !== 'string' || !Object.hasOwn(authMethods, src.authMethod)) reject('请选择登录方式。')
    config.authMethod = src.authMethod as AgyAuthMethod
    if (config.authMethod === 'gemini-api-key' || config.authMethod === 'agent-platform') {
      const val = src.apiKey ?? stored?.apiKey
      if (!stored && src.hasKey) config.hasKey = true
      if (val) {
        if (!isValidString(val, limits.variableChars)) reject('API 密钥格式无效。')
        secrets.apiKey = val
        config.hasKey = true
      }
    }
  }
  const names = new Set<string>()
  if (!Array.isArray(src.environment) || src.environment.length > limits.variables) reject('环境变量过多。')
  for (const raw of src.environment as readonly (Record<string, unknown> | null | undefined)[]) {
    const name = raw?.name
    const keyName = typeof name === 'string' && process.platform === 'win32' ? name.toUpperCase() : name
    if (!isValidString(name, work.maxRequestIdChars) || !ENV_NAME_RE.test(name) || RESERVED_ENV_RE.test(name) ||
        (process.platform === 'win32' && WINDOWS_RESERVED_ENV_RE.test(name)) ||
        names.has(keyName as string)) {
      reject('环境变量名无效、重复或由工作台管理。')
    }
    names.add(process.platform === 'win32' ? name.toUpperCase() : name)
    const sensitive = !!raw?.sensitive || SENSITIVE_ENV_RE.test(name)
    if (sensitive && !stored) {
      config.environment.push({ name, sensitive: true } satisfies ProviderEnvEntry)
      continue
    }
    const val = raw?.value ?? (sensitive && stored && Object.hasOwn(stored, name) ? stored[name] : undefined)
    if (!isValidString(val, limits.variableChars) || (sensitive && !val)) reject('请填写有效的环境变量值。')
    if (sensitive) secrets[name] = val
    config.environment.push(sensitive ? { name, sensitive } : { name, sensitive, value: val })
  }
  for (const field of ['customModels', 'hidden', 'favorites', 'modelOrder'] as const) {
    const ids = new Set<string>()
    const max = work.maxModelsPerProvider * (field === 'customModels' || field === 'hidden' ? 1 : 2)
    const list = src[field]
    if (!Array.isArray(list) || list.length > max) reject('模型数量超过限制。')
    for (const row of list as readonly unknown[]) {
      const rec = field === 'customModels' && row && typeof row === 'object' ? row as Record<string, unknown> : undefined
      const modelId = field === 'customModels' ? rec?.id : row
      if (!isModelId(modelId) || ids.has(modelId) || CLAUDE_CODE_RE.test(modelId)) reject('模型 ID 无效或重复。')
      ids.add(modelId)
      if (field !== 'customModels') { config[field].push(modelId); continue }
      if (!isValidString(rec?.name, work.maxModelNameChars) || CLAUDE_CODE_RE.test(rec.name)) rejectModel('badName')
      const model: CustomModelConfig = { id: modelId, name: rec.name.trim() || modelId }
      if (codex && Array.isArray(rec.efforts) && rec.efforts.length) {
        if (!rec.efforts.every(isEffort) || typeof rec.defaultEffort !== 'string' || !rec.efforts.includes(rec.defaultEffort)) {
          reject('思考强度无效。')
        }
        model.efforts = [...new Set(rec.efforts)]
        model.defaultEffort = rec.defaultEffort
      }
      config.customModels.push(model)
    }
  }
  const labelsInput = src.labels ?? {}
  if (typeof labelsInput !== 'object' || labelsInput === null) reject('模型显示名称无效。')
  const labels = Object.entries(labelsInput as Record<string, unknown>)
  if (labels.length > work.maxModelsPerProvider || labels.some(([labelId, label]) =>
    !isModelId(labelId) || !isValidString(label, work.maxModelNameChars) || !label.trim() ||
    CLAUDE_CODE_RE.test(labelId) || CLAUDE_CODE_RE.test(label))) {
    reject('模型显示名称无效。')
  }
  config.labels = Object.fromEntries(labels as [string, string][])
  // Loading display settings never decrypts credentials or changes the cache generation.
  if (!stored) {
    return { config: { ...config, ...(typeof src.generation === 'string' && { generation: src.generation }) } }
  }
  const runtimeKey = (c: ProviderConfig, s: SecretsMap): string =>
    JSON.stringify([c.binaryPath, c.homePath, c.launchArgs, c.authMethod, runtimeEnvironment(c, s)])
  const base = previous ?? defaults(id)
  const changed = runtimeKey(config, secrets) !== runtimeKey(base, stored)
  config.generation = changed ? randomUUID() : base.generation
  if (Buffer.byteLength(JSON.stringify(config)) > work.maxRequestBytes / 4) reject('提供方配置过大。')
  return { config, secrets, changed }
}

export function providerEntries(db: ProviderDatabase, driverList: readonly string[] = Object.keys(providers)): Map<string, ProviderConfig> {
  const entries = new Map<string, ProviderConfig>(driverList.map(id => [id, defaults(id)]))
  for (const row of db.prepare('SELECT id,config FROM workProvider ORDER BY rowid').all() as { id: string; config: string }[]) {
    if (!providerId(row.id) || !driverList.includes(driverOf(row.id))) continue // Keep records owned by unavailable drivers intact.
    try {
      const saved: unknown = JSON.parse(row.config)
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error()
      const { config } = normalize(row.id, { ...defaults(row.id), ...(saved as Record<string, unknown>) })
      entries.set(row.id, config)
    } catch {
      entries.set(row.id, { ...defaults(row.id), enabled: false, invalid: true })
    }
  }
  return entries
}

export function providerSettings(
  { db, transaction, directory }: ProviderSettingsDeps,
  runner?: ProviderRunnerPort | null,
  driverList: readonly string[] = Object.keys(providers),
) {
  const entries = providerEntries(db, driverList)
  const active = (id: string): unknown => db.prepare(`SELECT 1 FROM turn WHERE coalesce(instanceId,provider)=?
    AND status IN ${locked}`).get(id)
  const changing = (id: string): unknown => db.prepare("SELECT 1 FROM modelReconfirm WHERE scope='account' AND target=?").get(id)
  function invalidate(id: string): void {
    invalidateBindings(db, id)
    db.prepare('DELETE FROM providerSession WHERE provider=?').run(id)
    db.prepare('DELETE FROM contextUsage WHERE provider=?').run(id)
  }
  // Account commands may replace credentials on disk even if the command
  // later fails or is cancelled. Lock all aliases before launching the CLI.
  function beginAccountChange(id: string): () => void {
    const target = entries.get(id)!
    const homeDir = accountHome(target)
    const aliases = [...entries.values()].filter(c => !c.invalid && accountHome(c) === homeDir)
    for (const c of aliases) {
      const operation = runner?.status(c.id).operation
      if (active(c.id) || changing(c.id) || (operation && operation !== 'check')) rejectModel('otherAccount')
    }
    const updated = aliases.map(c => ({ ...c, generation: randomUUID() }))
    transaction(() => {
      for (const c of updated) {
        invalidate(c.id)
        db.prepare("INSERT INTO modelReconfirm VALUES('account',?)").run(c.id)
        db.prepare(`INSERT INTO workProvider VALUES(?,?,NULL) ON CONFLICT(id) DO UPDATE
          SET config=excluded.config`).run(c.id, JSON.stringify(c))
      }
    })
    for (const c of updated) {
      entries.set(c.id, c)
      runner?.releaseInstance?.(c.id)
      runner?.reconfigure(c.id, true)
    }
    return () => transaction(() => {
      for (const c of updated) db.prepare("DELETE FROM modelReconfirm WHERE scope='account' AND target=?").run(c.id)
    })
  }
  const overrides = (): Map<string, Record<string, boolean>> => {
    const result = new Map<string, Record<string, boolean>>()
    for (const row of db.prepare('SELECT * FROM providerOverride').all() as { provider: string; projectId: string; enabled: number }[]) {
      let map = result.get(row.provider)
      if (!map) { map = {}; result.set(row.provider, map) }
      map[row.projectId] = !!row.enabled
    }
    return result
  }
  const readSecrets = (id: string): SecretsMap =>
    decrypt(directory, id, (db.prepare('SELECT secrets FROM workProvider WHERE id=?').get(id) as { secrets?: Uint8Array | null } | undefined)?.secrets)
  runner?.configure({
    entries,
    beginAccountChange,
    refreshSeconds: (db.prepare('SELECT providerRefreshSeconds FROM settings').get() as { providerRefreshSeconds: number }).providerRefreshSeconds,
    inUse: id => !!db.prepare('SELECT 1 FROM providerOverride WHERE provider=? AND enabled=1').get(id),
    runtime(id: string): CliRuntime {
      const config = entries.get(id)!
      if (config.invalid) reject('提供方配置损坏，请重置此实例。')
      return {
        binaryPath: expand(config.binaryPath),
        homePath: expand(config.homePath),
        args: argumentsOf(config.launchArgs),
        env: runtimeEnvironment(config, readSecrets(id)),
        generation: config.generation,
      }
    },
  })
  function inspect(id: string, projectId?: string | null, scope: Map<string, Record<string, boolean>> = overrides()): ProviderInspectResult {
    const config = entries.get(id)
    if (!config) return { available: false, enabled: false, reason: '提供方已移除，请重新选择。' }
    if (config.invalid) return { available: false, enabled: false, models: [], reason: '提供方配置损坏，请重置此实例。' }
    const info = runner!.inspect(id)
    const projects = scope.get(id) ?? {}
    if (changing(id)) return { ...info, enabled: false, available: false, reason: '账号操作尚未完成。' }
    if (projectId && !(projects[projectId] ?? config.enabled)) return { ...info, available: false, reason: '此项目已停用该提供方。' }
    const removed = removedModels(db, id, info.models)
    return {
      ...info,
      available: !!info.available,
      ...(removed.length && { removed }),
      driver: config.driver,
      generation: config.generation || '',
      enabled: config.enabled,
      name: config.name,
      color: config.color,
      overrides: projects,
    }
  }
  function read(): ProviderSettingsRow[] {
    const scope = overrides()
    return [...entries].map(([id, c]) => ({
      ...c,
      impact: impact(db, id),
      overrides: scope.get(id) ?? {},
      ...(c.invalid
        ? { plugin: false, available: false, reason: '提供方配置损坏，请重置此实例。' }
        : runner?.status(id)),
    }))
  }
  function handle(input: ProviderSettingsInput): ProviderSettingsRow[] {
    const { action, id } = input
    if (action === 'read') return read()
    // The independent companion can edit safe Codex connection records only.
    // It never installs a work runner or invokes account/project commands.
    if (!runner && action !== 'add' && action !== 'save' && action !== 'delete') reject('请在工作台管理该操作。')
    if (action === 'interval') {
      const seconds = input.seconds
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) ||
          (seconds !== 0 && (seconds < limits.minCheckSeconds || seconds > limits.maxCheckSeconds))) {
        reject('请输入 0，或 ' + limits.minCheckSeconds + ' 到 ' + limits.maxCheckSeconds + ' 之间的整数。')
      }
      transaction(() => db.prepare('UPDATE settings SET providerRefreshSeconds=?').run(seconds))
      runner!.scheduleChecks(seconds)
      return read()
    }
    if (action === 'refresh') { runner!.checkProviders(); return read() }
    if (typeof id !== 'string' || !providerId(id) || !driverList.includes(driverOf(id)) ||
        id.length > limits.name || /claude/i.test(id)) {
      reject('实例 ID 只能使用字母、数字、短横线和下划线。')
    }
    const current = entries.get(id)
    if (input.generation !== undefined && input.generation !== (current?.generation || '')) rejectModel('reopen')
    if (current?.invalid && action !== 'reset' && action !== 'delete') reject('提供方配置损坏，请重置此实例。')
    if (action === 'add') {
      if (db.prepare('SELECT 1 FROM agentRole WHERE providerId=?').get(id)) reject('请先在子智能体分工中更改原账号引用。')
      if (current || entries.size >= limits.instances) reject('实例 ID 已存在或实例数达到上限。')
    } else if (!current) reject('提供方不存在。')
    if (action === 'scope') {
      if (!Array.isArray(input.projects) || !input.projects.length ||
          (input.enabled !== null && typeof input.enabled !== 'boolean')) {
        reject('项目设置无效。')
      }
      transaction(() => {
        for (const project of input.projects!) {
          if (!db.prepare('SELECT 1 FROM project WHERE id=?').get(project)) reject('项目已移除。')
          if (input.enabled === null) db.prepare('DELETE FROM providerOverride WHERE provider=? AND projectId=?').run(id, project)
          else db.prepare('INSERT OR REPLACE INTO providerOverride VALUES(?,?,?)').run(project, id, Number(input.enabled))
        }
      })
      return read()
    }
    if (action !== 'cancel' && changing(id)) rejectModel('pending')
    if (action === 'login' || action === 'logout' || action === 'update' || action === 'cancel') {
      if (action !== 'cancel' && active(id)) reject('请等待此 CLI 的任务结束。')
      if (action === 'update') runner!.releaseInstance?.(id)
      runner!.manageProvider(id, action)
      return read()
    }
    if (action !== 'delete' && action !== 'save' && action !== 'reset' && action !== 'add') reject('未知的提供方操作。')
    if (action === 'delete' && !id.includes('.')) reject('内置提供方只能重置。')
    const reset = action === 'reset' || action === 'delete'
    const { config, secrets, changed } = normalize(
      id,
      reset ? defaults(id) : input.config,
      current ?? defaults(id),
      reset ? (Object.create(null) as SecretsMap) : readSecrets(id),
    )
    if (action === 'add' || reset) config.generation = randomUUID()
    const restart = !!changed || reset
    const operation = current && runner?.status(id).operation
    if (restart && (active(id) || (operation && operation !== 'check'))) reject('请等待此 CLI 的任务或账号操作结束。')
    transaction(() => {
      if (reset) db.prepare('DELETE FROM providerOverride WHERE provider=?').run(id)
      updateCustomModels(db, id, current?.customModels || [], reset ? null : config.customModels)
      if (restart) invalidate(id)
      if (action === 'delete') {
        // Keep the existing work-only role lifecycle. An unbound role cannot
        // dispatch. Thread and purpose references remain visible but unusable.
        db.prepare("UPDATE agentRole SET providerId='',model='',effort='',updatedAt=? WHERE providerId=?").run(new Date().toISOString(), id)
        db.prepare('DELETE FROM workProvider WHERE id=?').run(id)
      } else {
        db.prepare(`INSERT INTO workProvider VALUES(?,?,?) ON CONFLICT(id) DO UPDATE
          SET config=excluded.config,secrets=excluded.secrets`).run(id, JSON.stringify(config), encrypt(directory, id, secrets, db))
      }
    })
    if (restart) runner?.releaseInstance?.(id)
    if (action === 'delete') entries.delete(id)
    else entries.set(id, config)
    if (restart || config.usageAccess !== current?.usageAccess || config.enabled !== current?.enabled) {
      runner?.reconfigure(id, restart)
    }
    return read()
  }
  return {
    handle,
    inspect,
    has: (id: string): boolean => entries.has(id),
    health() {
      const scope = overrides()
      return Object.fromEntries([...entries.keys()].map(id => [id, inspect(id, null, scope)]))
    },
  }
}
