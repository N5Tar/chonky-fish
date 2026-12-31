/**
 * ChonkyFish（大肥鱼）· Host 侧资源管理器。
 *
 * 职责（其它 Host 模块只从这里取路径/路由/限制/配置，不许再硬编码）：
 *   1. 从产品根解析陪伴资料目录；
 *   2. 建 home / 工作区目录、按默认值写 config.json（已存在不动）；
 *   3. 读取/更新可编辑的 config.json（消毒 + 临时文件 + rename 原子写）；
 *   4. 给页面注入 clientState（路径/路由/预设名，**不含 token**）。
 *
 * 设计约束：
 *   - 路径、文件名、路由、上限、版本、存储 key、默认配置全部来自 core/contracts/spec.ts；
 *   - 不做任何旧目录迁移：只使用 home 内的固定布局；
 *   - ensureLayout 里任何异常都只 warn，不让 Host 崩；
 *   - 所有写盘都是「临时文件 + rename」，进程被杀不会留下半截 JSON。
 */
import { randomUUID, createHash } from 'node:crypto'
import { sanitizeAbsConfig, mergeAbsConfig, type AbsConfig } from '../../../core/modules/abs/config.ts'
import { DEFAULT_VOICE_CONFIG, validateVoiceConfig, type VoiceConfig } from '../../../core/modules/voice/config.ts'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDesktopHomeRoot, type DesktopHomeEnv } from '../platform/desktop-home.ts'
import { perceptionTarget, type PerceptionTarget } from '../platform/index.ts'

import {
  ASSETS,
  DEFAULT_CONFIG,
  DIARY_DIR,
  PERSONAL_PROFILE_DIR,
  PERCEPTION_ASSETS,
  FILES,
  HOME_DIR,
  LIMITS,
  PRESET,
  ROUTES,
  SOCIAL,
  STORAGE_KEYS,
  VERSIONS,
  WORKSPACE_DIR,
} from '../../../core/contracts/spec.ts'

export interface ResourceLogger {
  warn?: (...args: unknown[]) => void
}

export interface ResourcesOptions {
  readonly env?: DesktopHomeEnv
  readonly homeRoot?: string
}

export interface EnsureLayoutOptions {
  readonly include?: ReadonlySet<string>
  readonly logger?: ResourceLogger
}

export interface UpdateConfigOptions {
  readonly expectedRevision?: string
}

export type ResourcePaths = {
  readonly home: string
  readonly config: string
  readonly hello: string
  readonly state: string
  readonly proactive: string
  readonly tasks: string
  readonly abs: string
  readonly absActivityDatabase: string
  readonly skills: string
  readonly perception: string
  readonly perceptionDatabase: string
  readonly perceptionPreferences: string
  readonly voice: string
  readonly voiceDatabase: string
  readonly voiceCredentials: string
  readonly diary: string
  readonly memory: string
  readonly schedule: string
  readonly models: string
  readonly mcp: string
  readonly cua: string
  readonly personalProfile: string
  readonly workspace: string
  readonly social: string
  readonly socialConfig: string
  readonly socialIdentities: string
  readonly socialInbox: string
  readonly socialBindings: string
  readonly socialMainDeliveries: string
  readonly socialReplies: string
  readonly socialPeerBindings: string
  readonly socialChannelReplies: string
  readonly socialWebhooks: string
  readonly socialOperations: string
  readonly socialWorkspace: string
  readonly migration: string
}

export type SanitizedConfig = {
  readonly version: typeof VERSIONS.config
  readonly abs: AbsConfig
  readonly skills: { readonly enabled: boolean }
  readonly perception: {
    readonly enabled: boolean
    readonly rawTtlMs: number
    readonly summaryTtlMs: number
  }
  readonly proactive: { readonly enabled: boolean }
  readonly diary: {
    readonly enabled: boolean
    readonly maxContentChars: number
  }
  readonly memory: { readonly enabled: boolean }
  readonly voice: VoiceConfig | Record<string, unknown>
}

export interface ResourceSpecSnapshot {
  readonly HOME_DIR: typeof HOME_DIR
  readonly WORKSPACE_DIR: typeof WORKSPACE_DIR
  readonly DIARY_DIR: typeof DIARY_DIR
  readonly PERSONAL_PROFILE_DIR: typeof PERSONAL_PROFILE_DIR
  readonly SOCIAL: typeof SOCIAL
  readonly PRESET: typeof PRESET
  readonly FILES: typeof FILES
  readonly ROUTES: typeof ROUTES
  readonly LIMITS: typeof LIMITS
  readonly VERSIONS: typeof VERSIONS
  readonly STORAGE_KEYS: typeof STORAGE_KEYS
  readonly ASSETS: typeof ASSETS
  readonly DEFAULT_CONFIG: typeof DEFAULT_CONFIG
}

export interface ClientState {
  readonly home: string
  readonly homeRoot: string
  readonly preset: typeof PRESET
  readonly routes: typeof ROUTES
  readonly paths: {
    readonly workspace: string
    readonly personalProfile: string
    readonly workspaceParent: string
    readonly workspaceName: typeof WORKSPACE_DIR
  }
}

export interface PerceptionCollectorInfo extends PerceptionTarget {
  readonly binaryPath: string | null
}

export interface Resources {
  readonly homeRoot: string
  readonly home: string
  readonly paths: ResourcePaths
  readonly routes: typeof ROUTES
  readonly limits: typeof LIMITS
  readonly versions: typeof VERSIONS
  readonly spec: ResourceSpecSnapshot
  ensureLayout(options?: EnsureLayoutOptions): Promise<{ home: string; workspace: string }>
  getConfig(): SanitizedConfig
  updateConfig(patch: unknown, options?: UpdateConfigOptions): Promise<SanitizedConfig>
  configRevision(): string
  setMigrationMaintenance(value: boolean): void
  isMigrationBusy(): boolean
  withMigrationWrite<T>(operation: () => T | Promise<T>): Promise<T>
  withMigrationRead<T>(operation: () => T | Promise<T>): Promise<T>
  waitForMigrationWrites(): Promise<void>
  waitForMigrationAccesses(): Promise<void>
  clientState(): ClientState
  perceptionCollector(): PerceptionCollectorInfo
}

type LayoutDirectoryKey = 'workspace' | 'diary' | 'personalProfile' | 'voice' | 'memory'

const LAYOUT_DIRECTORIES: readonly (readonly [LayoutDirectoryKey, string])[] = [
  ['workspace', '鱼鱼工作区'],
  ['diary', '日记'],
  ['personalProfile', '个人档案'],
  ['voice', '语音'],
  ['memory', '记忆'],
]

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/** logger 是可选的 best-effort：日志自己炸了不管。 */
function warn(logger: ResourceLogger | null | undefined, message: string, error: unknown): void {
  if (!logger || typeof logger.warn !== 'function') return
  try {
    logger.warn(message, error)
  } catch {
    /* logging is best effort */
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function lookupPerceptionAsset(os: string, arch: string): string | null {
  const assets: unknown = PERCEPTION_ASSETS
  if (!isPlainObject(assets) || !Object.hasOwn(assets, os)) return null
  const byArch = assets[os]
  if (!isPlainObject(byArch) || !Object.hasOwn(byArch, arch)) return null
  const entry = byArch[arch]
  return typeof entry === 'string' ? entry : null
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function voiceSchemaVersion(value: unknown): number {
  return isPlainObject(value) && typeof value.version === 'number' && Number.isInteger(value.version)
    ? value.version
    : 1
}

/**
 * 把任意输入收敛成 [min, max] 内的整数；非法输入回退默认值。
 * 允许数字字符串（手写配置文件常见），其余一律当非法。
 */
function clampInt(value: unknown, { min, max, fallback }: { min: number; max: number; fallback: number }): number {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/**
 * 原子写 JSON：同目录临时文件 + rename。
 * 失败时清掉临时文件；错误抛给调用方决定怎么处理。
 */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp'
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8')
    await rename(temporary, file)
  } catch (error: unknown) {
    try {
      await unlink(temporary)
    } catch {
      /* 临时文件可能都没创建成功 */
    }
    throw error
  }
}

/** 配置消毒：未知字段一律丢弃，非法字段回退默认值。 */
function sanitizeConfig(raw: unknown): SanitizedConfig {
  const source = isPlainObject(raw) ? raw : {}
  const skills = isPlainObject(source.skills) ? source.skills : {}
  const perception = isPlainObject(source.perception) ? source.perception : {}
  const proactive = isPlainObject(source.proactive) ? source.proactive : {}
  const diary = isPlainObject(source.diary) ? source.diary : {}
  const memory = isPlainObject(source.memory) ? source.memory : {}
  const voiceRaw = isPlainObject(source.voice) ? source.voice : {}
  const voiceTts = isPlainObject(voiceRaw.tts) ? voiceRaw.tts : {}
  const voiceVersion = voiceSchemaVersion(voiceRaw)
  // Preserve a future voice schema byte-for-byte through unrelated config edits.
  let voice: VoiceConfig | Record<string, unknown> = DEFAULT_VOICE_CONFIG
  if (voiceVersion > 1) {
    voice = structuredClone(voiceRaw)
  } else {
    try {
      voice = validateVoiceConfig({
        ...voiceRaw,
        version: 1,
        tts: { ...voiceTts, providerId: voiceTts.providerId || 'windows-system-speech' },
      })
    } catch {
      voice = DEFAULT_VOICE_CONFIG
    }
  }
  const defaults = DEFAULT_CONFIG
  return {
    version: VERSIONS.config,
    abs: sanitizeAbsConfig(source.abs),
    skills: { enabled: typeof skills.enabled === 'boolean' ? skills.enabled : defaults.skills.enabled },
    perception: {
      enabled: typeof perception.enabled === 'boolean' ? perception.enabled : defaults.perception.enabled,
      rawTtlMs: clampInt(perception.rawTtlMs, { min: 930000, max: 3600000, fallback: defaults.perception.rawTtlMs }),
      summaryTtlMs: clampInt(perception.summaryTtlMs, { min: 60000, max: 604800000, fallback: defaults.perception.summaryTtlMs }),
    },
    proactive: {
      enabled: typeof proactive.enabled === 'boolean' ? proactive.enabled : defaults.proactive.enabled,
    },
    diary: {
      enabled: typeof diary.enabled === 'boolean' ? diary.enabled : defaults.diary.enabled,
      maxContentChars: clampInt(diary.maxContentChars, {
        min: 1000,
        max: 200000,
        fallback: defaults.diary.maxContentChars,
      }),
    },
    memory: { enabled: typeof memory.enabled === 'boolean' ? memory.enabled : defaults.memory.enabled },
    voice,
  }
}

/** 顶层浅合并 + proactive/diary 深合并，然后整体消毒。非法 patch 按 {} 处理。 */
function mergeConfig(current: SanitizedConfig, patch: unknown): SanitizedConfig {
  const source = isPlainObject(patch) ? patch : {}
  const proactive = isPlainObject(source.proactive) ? source.proactive : {}
  const diary = isPlainObject(source.diary) ? source.diary : {}
  const currentVoice = isPlainObject(current.voice) ? current.voice : DEFAULT_CONFIG.voice
  const voicePatch = isPlainObject(source.voice) ? source.voice : null
  const mergedVoice: unknown = voicePatch && voiceSchemaVersion(voicePatch) > 1
    ? voicePatch
    : voiceSchemaVersion(currentVoice) > 1 && !voicePatch
      ? currentVoice
      : {
          ...currentVoice,
          ...(voicePatch ?? {}),
          tts: {
            ...(isPlainObject(currentVoice.tts) ? currentVoice.tts : {}),
            ...(voicePatch && isPlainObject(voicePatch.tts) ? voicePatch.tts : {}),
          },
        }
  return sanitizeConfig({
    version: VERSIONS.config,
    abs: mergeAbsConfig(current.abs, source.abs),
    skills: { ...current.skills, ...(isPlainObject(source.skills) ? source.skills : {}) },
    perception: { ...current.perception, ...(isPlainObject(source.perception) ? source.perception : {}) },
    proactive: { ...current.proactive, ...proactive },
    diary: { ...current.diary, ...diary },
    memory: { ...current.memory, ...(isPlainObject(source.memory) ? source.memory : {}) },
    voice: mergedVoice,
  })
}

function hashConfig(config: SanitizedConfig): string {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex')
}

/* ------------------------------------------------------------------ */
/* 资源管理器                                                          */
/* ------------------------------------------------------------------ */

/** 创建 Host 侧资源管理器。纯路径计算，不碰磁盘（ensureLayout 才建）。 */
export function createResources({ env = process.env, homeRoot: override }: ResourcesOptions = {}): Resources {
  const homeRoot = resolveDesktopHomeRoot({ env, homeRoot: override })
  const home = join(homeRoot, HOME_DIR)
  const abs = join(home, FILES.abs)
  const perception = join(home, FILES.perception)
  const voice = join(home, FILES.voice)
  const social = join(home, SOCIAL.directory)
  const paths: ResourcePaths = {
    home,
    config: join(home, FILES.config),
    hello: join(home, FILES.hello),
    state: join(home, FILES.state),
    proactive: join(home, FILES.proactive),
    tasks: join(home, FILES.tasks),
    abs,
    absActivityDatabase: join(abs, FILES.absActivityDatabase),
    skills: join(home, FILES.skills),
    perception,
    perceptionDatabase: join(perception, FILES.perceptionDatabase),
    perceptionPreferences: join(perception, FILES.perceptionPreferences),
    voice,
    voiceDatabase: join(voice, FILES.voiceDatabase),
    voiceCredentials: join(voice, FILES.voiceCredentials),
    diary: join(home, DIARY_DIR),
    memory: join(home, FILES.memory),
    schedule: join(home, FILES.schedule),
    models: join(home, FILES.models),
    mcp: join(home, FILES.mcp),
    cua: join(home, FILES.cua),
    personalProfile: join(home, PERSONAL_PROFILE_DIR),
    workspace: join(home, WORKSPACE_DIR),
    social,
    socialConfig: join(social, SOCIAL.files.config),
    socialIdentities: join(social, SOCIAL.files.identities),
    socialInbox: join(social, SOCIAL.files.inbox),
    socialBindings: join(social, SOCIAL.files.bindings),
    socialMainDeliveries: join(social, SOCIAL.files.mainDeliveries),
    socialReplies: join(social, SOCIAL.files.replies),
    socialPeerBindings: join(social, SOCIAL.files.peerBindings),
    socialChannelReplies: join(social, SOCIAL.files.channelReplies),
    socialWebhooks: join(social, SOCIAL.files.webhooks),
    socialOperations: join(social, SOCIAL.files.operations),
    socialWorkspace: join(social, SOCIAL.workspace),
    migration: join(home, FILES.migration),
  }

  /** ensureLayout 传进来的 logger 会留给 updateConfig 的写盘失败告警用。 */
  let activeLogger: ResourceLogger | null = null
  let migrationMaintenance = false
  let migrationConfigSnapshotJson: string | null = null
  let activeMigrationWrites = 0
  let migrationWriteWaiters: (() => void)[] = []
  let migrationReadWaiters: (() => void)[] = []

  function finishMigrationWrite(): void {
    activeMigrationWrites -= 1
    if (activeMigrationWrites === 0) {
      const waiters = migrationWriteWaiters
      migrationWriteWaiters = []
      for (const resolve of waiters) resolve()
    }
  }
  function withMigrationAccess<T>(operation: () => T | Promise<T>): Promise<T> {
    if (migrationMaintenance) throw Object.assign(new Error('Migration is replacing data'), { code: 'MIGRATION_BUSY' })
    activeMigrationWrites += 1
    let result: T | Promise<T>
    try {
      result = operation()
    } catch (error: unknown) {
      finishMigrationWrite()
      throw error
    }
    return Promise.resolve(result).finally(finishMigrationWrite)
  }
  const withMigrationWrite = withMigrationAccess
  async function withMigrationRead<T>(operation: () => T | Promise<T>): Promise<T> {
    while (migrationMaintenance) await new Promise<void>(resolve => { migrationReadWaiters.push(resolve) })
    return withMigrationAccess(operation)
  }
  async function waitForMigrationWrites(): Promise<void> {
    while (activeMigrationWrites > 0) await new Promise<void>(resolve => { migrationWriteWaiters.push(resolve) })
  }
  const waitForMigrationAccesses = waitForMigrationWrites

  /** 静态资源规格快照：给 index.ts / build 输出统一入口。 */
  const spec: ResourceSpecSnapshot = Object.freeze({
    HOME_DIR,
    WORKSPACE_DIR,
    DIARY_DIR,
    PERSONAL_PROFILE_DIR,
    SOCIAL,
    PRESET,
    FILES,
    ROUTES,
    LIMITS,
    VERSIONS,
    STORAGE_KEYS,
    ASSETS,
    DEFAULT_CONFIG,
  })

  /** 每次读完都消毒；维护期间返回迁移前的稳定快照。 */
  function readConfigFromDisk(): SanitizedConfig {
    let raw: unknown = null
    try {
      raw = JSON.parse(readFileSync(paths.config, 'utf8'))
    } catch {
      raw = null
    }
    return sanitizeConfig(raw)
  }
  function getConfig(): SanitizedConfig {
    if (migrationMaintenance && migrationConfigSnapshotJson !== null) {
      return JSON.parse(migrationConfigSnapshotJson)
    }
    return readConfigFromDisk()
  }

  /**
   * 合并 patch 后原子落盘，返回合并结果。
   * 非法 patch 不抛错；写盘失败会 warn 后抛出（由调用方转成失败响应）。
   */
  let configWriteChain: Promise<unknown> = Promise.resolve()
  function configRevision(): string {
    return hashConfig(getConfig())
  }
  function updateConfig(patch: unknown, { expectedRevision }: UpdateConfigOptions = {}): Promise<SanitizedConfig> {
    const operation = configWriteChain.catch(() => {}).then(() => withMigrationWrite(async () => {
      const current = getConfig()
      if (expectedRevision !== undefined && expectedRevision !== hashConfig(current)) {
        throw Object.assign(new Error('Configuration changed'), { code: 'STALE_TARGET', outcome: 'not_applied' })
      }
      if (isPlainObject(patch) && Object.prototype.hasOwnProperty.call(patch, 'voice') && voiceSchemaVersion(current.voice) > 1) {
        throw Object.assign(new Error('Voice config schema is newer than this plugin'), { code: 'VOICE_CONFIG_UNSUPPORTED', outcome: 'not_applied' })
      }
      const next = mergeConfig(current, patch)
      try {
        await writeJsonAtomic(paths.config, next)
      } catch (error: unknown) {
        warn(activeLogger, '[chonkyfish] config.json 写入失败', error)
        throw error
      }
      return next
    }))
    configWriteChain = operation.catch(() => {})
    return operation
  }

  /** config.json 不存在才写默认值；已存在（哪怕是用户手改成半坏）都不动。 */
  async function ensureConfigFile(): Promise<void> {
    try {
      readFileSync(paths.config, 'utf8')
      return
    } catch (error: unknown) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
    await writeJsonAtomic(paths.config, sanitizeConfig(null))
  }

  /**
   * 启动时准备 home 布局：home 目录、默认 config.json、鱼鱼工作区目录（幂等）。
   * 每一步独立 catch：任何一步失败都只 warn，返回尽力而为的结构。
   */
  async function ensureLayout({ logger, include }: EnsureLayoutOptions = {}): Promise<{ home: string; workspace: string }> {
    if (logger) activeLogger = logger
    try {
      await mkdir(paths.home, { recursive: true })
    } catch (error: unknown) {
      warn(logger, '[chonkyfish] 资源 home 目录创建失败', error)
    }
    if (!include || include.has('config')) {
      try {
        await ensureConfigFile()
      } catch (error: unknown) {
        warn(logger, '[chonkyfish] 默认 config.json 写入失败', error)
      }
    }
    for (const [key, label] of LAYOUT_DIRECTORIES) {
      if (include && !include.has(key)) continue
      try {
        await mkdir(paths[key], { recursive: true })
      } catch (error: unknown) {
        warn(logger, '[chonkyfish] ' + label + '目录创建失败', error)
      }
    }
    return { home: paths.home, workspace: paths.workspace }
  }

  /** 注入页面的资源信息；插件不再使用私有访问 token。 */
  function clientState(): ClientState {
    return {
      home: paths.home,
      homeRoot,
      preset: PRESET,
      routes: ROUTES,
      paths: {
        workspace: paths.workspace,
        personalProfile: paths.personalProfile,
        workspaceParent: dirname(paths.workspace),
        workspaceName: WORKSPACE_DIR,
      },
    }
  }

  return {
    homeRoot,
    home,
    paths,
    routes: ROUTES,
    limits: LIMITS,
    versions: VERSIONS,
    spec,
    ensureLayout,
    getConfig,
    updateConfig,
    configRevision,
    setMigrationMaintenance(value: boolean): void {
      const entering = value === true && !migrationMaintenance
      if (entering) migrationConfigSnapshotJson = JSON.stringify(readConfigFromDisk())
      migrationMaintenance = value === true
      if (!migrationMaintenance) {
        migrationConfigSnapshotJson = null
        const waiters = migrationReadWaiters
        migrationReadWaiters = []
        for (const resolve of waiters) resolve()
      }
    },
    isMigrationBusy(): boolean { return migrationMaintenance },
    withMigrationWrite,
    withMigrationRead,
    waitForMigrationWrites,
    waitForMigrationAccesses,
    clientState,
    perceptionCollector(): PerceptionCollectorInfo {
      const target = perceptionTarget()
      const relative = lookupPerceptionAsset(target.os, target.arch)
      return {
        ...target,
        binaryPath: relative ? fileURLToPath(new URL('../../../' + relative, import.meta.url)) : null,
      }
    },
  }
}
