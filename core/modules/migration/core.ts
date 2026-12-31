import { randomUUID } from 'node:crypto'
import { SKILL_ID_PATTERN } from '../skills/core.ts'
import {
  MIGRATION_FORMAT,
  MIGRATION_SECTIONS,
  MIGRATION_VERSION,
  assertSkillArchive,
  migrationFail,
  projectPreferences,
  validateDiaryPath,
  validateIdentity,
  validateMemoryRelative,
  validatePreferences,
  validateWallet,
  type MigrationIdentity,
  type MigrationPreferences,
  type MigrationSection,
  type MigrationWallet,
} from './policy.ts'

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const MAX_ENTRY_BYTES = 16 * 1024 * 1024
const MAX_SKILLS = 128
const MAX_PROFILE_OR_MEMORY_FILES = 10000
const OPERATION_TTL_MS = 10 * 60 * 1000
const SHA256_RE = /^[a-f0-9]{64}$/
const DIARY_NAME_RE = /^\d{4}-\d{2}-\d{2}\.md$/
const SKILL_FILE_RE = /^[a-z][a-z0-9-]{0,63}\.json$/
const REQUIRED_FILES = ['identity.json', 'wallet.json', 'preferences.json'] as const
const REQUIRED_FILE_SET: ReadonlySet<string> = new Set(REQUIRED_FILES)
const DEFAULT_WARNINGS = Object.freeze([
  'custom-profile-path-not-included',
  'browser-profile-excluded',
  'autonomous-actions-disabled-on-import',
])

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export interface MigrationManifestFile {
  path: string
  bytes: number
  sha256: string
}

export interface MigrationManifest {
  format: string
  version: number
  createdAt?: string
  pluginVersion?: string
  sections: Partial<Record<MigrationSection, number>> & Record<string, unknown>
  files: MigrationManifestFile[]
  warnings?: readonly string[]
}

export interface MigrationArchiveCodec {
  parseJson(buffer: Buffer): unknown
  sha256(buffer: Buffer): string
  createZip(entries: readonly (readonly [string, Buffer])[]): Buffer
  readZip(buffer: Buffer): Map<string, Buffer>
}

export interface MigrationResources {
  paths: {
    state: string
    config: string
    personalProfile: string
    diary: string
    skills: string
    memory: string
  }
  limits: {
    migrationArchiveBytes: number
  }
  getConfig(): unknown
}

export interface MigrationSnapshot {
  payload: Map<string, Buffer>
  stateWrap: { version?: number; state: Record<string, unknown>; [key: string]: unknown }
  config: Record<string, unknown>
  counts: Record<MigrationSection, number>
}

export interface ValidatedMigrationArchive {
  manifest: MigrationManifest
  identity: MigrationIdentity
  wallet: MigrationWallet
  preferences: MigrationPreferences
  profile: Map<string, Buffer>
  diaries: Map<string, Buffer>
  skills: Map<string, Buffer>
  memory: Map<string, Buffer>
  includeMemory: boolean
  pluginVersion: string
}

export interface MigrationStoragePort {
  readRegular(file: string, maxBytes: number): Promise<Buffer | null>
  readDirectory(
    directory: string,
    prefix: string,
    maxFiles: number,
    filter?: RegExp | null,
    skipRootName?: (name: string) => boolean,
  ): Promise<Map<string, Buffer>>
  withExclusive<T>(fn: () => Promise<T>): Promise<T>
  fingerprintTarget(): Promise<string>
  buildPlan(data: ValidatedMigrationArchive, snapshot: MigrationSnapshot): Promise<unknown>
  commitPlan(id: string, plan: unknown, targetVersion: string): Promise<Record<string, unknown>>
  isBusy(): Promise<boolean>
  removeImport(id: string): Promise<unknown>
}

export interface MigrationServiceOptions {
  resources: MigrationResources
  storage: MigrationStoragePort
  archiveCodec: MigrationArchiveCodec
  pluginVersion?: string
  now?: () => Date
}

type StoredOperation =
  | { type: 'export'; expiresAt: number; archive: Buffer; counts: Record<MigrationSection, number>; done?: false }
  | { type: 'import'; expiresAt: number; data: ValidatedMigrationArchive; plan: unknown; targetVersion: string; done?: false }
  | { type: 'import'; expiresAt: number; data: ValidatedMigrationArchive; plan: unknown; targetVersion: string; done: true; result: Record<string, unknown> }

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value, null, 2) + '\n')

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function error(code: string, message = code): never {
  return migrationFail(code, message)
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function isValidProfileRelative(name: string): boolean {
  if (!name) return false
  const parts = name.split('/')
  const first = parts[0]
  if (!first || first.toLowerCase() === 'browser-profile') return false
  for (const part of parts) {
    if (!part || part.startsWith('.') || part === '..') return false
  }
  return true
}

function parseManifest(manifestBytes: Buffer, archiveCodec: MigrationArchiveCodec): MigrationManifest {
  if (manifestBytes.length > MAX_MANIFEST_BYTES) error('LIMIT_EXCEEDED')
  const manifest = archiveCodec.parseJson(manifestBytes)
  if (!isObject(manifest) || manifest.format !== MIGRATION_FORMAT || manifest.version !== MIGRATION_VERSION) {
    error(isObject(manifest) && manifest.format === MIGRATION_FORMAT ? 'UNSUPPORTED_VERSION' : 'INVALID_ARCHIVE')
  }
  if (!isObject(manifest.sections)) error('INVALID_ARCHIVE')
  const sections: Partial<Record<MigrationSection, number>> & Record<string, unknown> = { ...manifest.sections }
  for (const key of MIGRATION_SECTIONS) {
    if (key === 'memory' && !Object.hasOwn(manifest.sections, key)) continue
    const count = manifest.sections[key]
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) error('INVALID_ARCHIVE')
  }
  if (!isUnknownArray(manifest.files)) error('INVALID_ARCHIVE')
  const files: MigrationManifestFile[] = []
  for (const item of manifest.files) {
    if (
      !isObject(item) ||
      typeof item.path !== 'string' ||
      typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) ||
      typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)
    ) {
      error('INVALID_ARCHIVE')
    }
    files.push({ path: item.path, bytes: item.bytes, sha256: item.sha256 })
  }
  return {
    format: manifest.format,
    version: manifest.version,
    createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : undefined,
    pluginVersion: typeof manifest.pluginVersion === 'string' ? manifest.pluginVersion : undefined,
    sections,
    files,
    warnings: isUnknownArray(manifest.warnings) ? manifest.warnings.filter((w): w is string => typeof w === 'string') : undefined,
  }
}

function validateArchive(entries: Map<string, Buffer>, pluginVersion: string, archiveCodec: MigrationArchiveCodec): ValidatedMigrationArchive {
  const manifestBytes = entries.get('manifest.json')
  if (!manifestBytes) error('INVALID_ARCHIVE')
  const manifest = parseManifest(manifestBytes, archiveCodec)
  const listed = new Map<string, MigrationManifestFile>()
  for (const item of manifest.files) {
    if (listed.has(item.path)) error('INVALID_ARCHIVE')
    listed.set(item.path, item)
  }
  if (listed.size !== entries.size - 1) error('INVALID_ARCHIVE')
  for (const [path, buffer] of entries) {
    if (path === 'manifest.json') continue
    const item = listed.get(path)
    if (!item || item.bytes !== buffer.length || item.sha256 !== archiveCodec.sha256(buffer)) error('INVALID_ARCHIVE')
  }
  const identityBytes = entries.get('identity.json')
  const walletBytes = entries.get('wallet.json')
  const preferencesBytes = entries.get('preferences.json')
  if (!identityBytes || !walletBytes || !preferencesBytes) error('INVALID_ARCHIVE')
  const identity = validateIdentity(archiveCodec.parseJson(identityBytes))
  const wallet = validateWallet(archiveCodec.parseJson(walletBytes))
  const preferences = validatePreferences(archiveCodec.parseJson(preferencesBytes))
  const profile = new Map<string, Buffer>()
  const diaries = new Map<string, Buffer>()
  const skills = new Map<string, Buffer>()
  const memory = new Map<string, Buffer>()
  for (const [path, buffer] of entries) {
    if (path === 'manifest.json') continue
    if (buffer.length > MAX_ENTRY_BYTES) error('LIMIT_EXCEEDED')
    if (path.startsWith('profile/')) {
      const name = path.slice(8)
      if (!isValidProfileRelative(name)) error('UNSAFE_PATH')
      profile.set(name, buffer)
    } else if (path.startsWith('diaries/')) {
      const name = path.slice(8)
      validateDiaryPath(name)
      diaries.set(name, buffer)
    } else if (path.startsWith('skills/')) {
      const name = path.slice(7)
      if (!name.endsWith('.json') || !SKILL_ID_PATTERN.test(name.slice(0, -5))) error('UNSAFE_PATH')
      const skill = assertSkillArchive(archiveCodec.parseJson(buffer))
      if (skill.skillId + '.json' !== name) error('INVALID_DATA')
      skills.set(name, buffer)
    } else if (path.startsWith('memory/')) {
      const name = path.slice(7)
      validateMemoryRelative(name)
      memory.set(name, buffer)
    } else if (!REQUIRED_FILE_SET.has(path)) {
      error('INVALID_ARCHIVE')
    }
  }
  if (skills.size > MAX_SKILLS) error('LIMIT_EXCEEDED')
  const includeMemory = Object.hasOwn(manifest.sections, 'memory')
  for (const key of MIGRATION_SECTIONS) {
    const actual = key === 'identity' || key === 'wallet' || key === 'preferences'
      ? 1
      : key === 'profile'
        ? profile.size
        : key === 'diaries'
          ? diaries.size
          : key === 'skills'
            ? skills.size
            : memory.size
    const declared = key === 'memory' && !includeMemory ? 0 : manifest.sections[key]
    if (declared !== actual) error('INVALID_ARCHIVE')
  }
  return { manifest, identity, wallet, preferences, profile, diaries, skills, memory, includeMemory, pluginVersion }
}

export function createMigrationService({
  resources,
  storage,
  archiveCodec,
  pluginVersion = '0.0.0',
  now = () => new Date(),
}: MigrationServiceOptions) {
  const operations = new Map<string, StoredOperation>()

  function pruneExpired(): void {
    const current = Date.now()
    for (const [id, operation] of operations) {
      if (operation.expiresAt < current && !operation.done) operations.delete(id)
    }
  }

  async function collect(): Promise<MigrationSnapshot> {
    const stateRaw = await storage.readRegular(resources.paths.state, 8 * 1024 * 1024)
    let stateWrap: { version?: number; state: Record<string, unknown>; [key: string]: unknown } = { version: 1, state: {} }
    if (stateRaw) {
      let parsed: unknown
      try {
        parsed = JSON.parse(UTF8_DECODER.decode(stateRaw))
      } catch {
        error('INVALID_DATA')
      }
      if (!isObject(parsed) || !isObject(parsed.state)) error('INVALID_DATA')
      stateWrap = { ...parsed, state: parsed.state }
    }
    const state = stateWrap.state
    const configRaw = await storage.readRegular(resources.paths.config, 4 * 1024 * 1024)
    let rawConfig: unknown
    try {
      rawConfig = configRaw ? JSON.parse(UTF8_DECODER.decode(configRaw)) : resources.getConfig()
    } catch {
      error('INVALID_DATA')
    }
    if (!isObject(rawConfig)) error('INVALID_DATA')
    const config = rawConfig
    const identity = validateIdentity({
      name: Object.hasOwn(state, 'name') ? state.name : '大肥鱼',
      prompt: Object.hasOwn(state, 'prompt') ? state.prompt : '',
    })
    const wallet = validateWallet({
      balance: Object.hasOwn(state, 'balance') ? state.balance : 0,
      ledger: Object.hasOwn(state, 'ledger') ? state.ledger : [],
    })
    const payload = new Map<string, Buffer>([
      ['identity.json', json(identity)],
      ['wallet.json', json(wallet)],
      ['preferences.json', json(validatePreferences(projectPreferences(config)))],
    ])
    const files = await storage.readDirectory(resources.paths.personalProfile, 'profile', MAX_PROFILE_OR_MEMORY_FILES)
    for (const [name, bytes] of files) payload.set(name, bytes)
    const diaryFiles = await storage.readDirectory(resources.paths.diary, 'diaries', MAX_PROFILE_OR_MEMORY_FILES, DIARY_NAME_RE)
    for (const [name, bytes] of diaryFiles) {
      validateDiaryPath(name.slice(8))
      payload.set(name, bytes)
    }
    const skillFiles = await storage.readDirectory(resources.paths.skills, 'skills', MAX_SKILLS, SKILL_FILE_RE)
    for (const [name, bytes] of skillFiles) {
      assertSkillArchive(archiveCodec.parseJson(bytes))
      payload.set(name, bytes)
    }
    const memoryFiles = await storage.readDirectory(
      resources.paths.memory,
      'memory',
      MAX_PROFILE_OR_MEMORY_FILES,
      null,
      name => name.toLowerCase() === 'sessions',
    )
    for (const [name, bytes] of memoryFiles) {
      validateMemoryRelative(name.slice(7))
      payload.set(name, bytes)
    }
    return {
      payload,
      stateWrap,
      config,
      counts: {
        identity: 1,
        wallet: 1,
        profile: files.size,
        diaries: diaryFiles.size,
        skills: skillFiles.size,
        preferences: 1,
        memory: memoryFiles.size,
      },
    }
  }

  async function prepareExport() {
    pruneExpired()
    const snapshot = await storage.withExclusive(async () => {
      const before = await storage.fingerprintTarget()
      const collected = await collect()
      if (before !== await storage.fingerprintTarget()) error('STALE_TARGET')
      return collected
    })
    const files: MigrationManifestFile[] = []
    const entries: [string, Buffer][] = [['manifest.json', Buffer.alloc(0)]]
    for (const [path, bytes] of snapshot.payload) {
      files.push({ path, bytes: bytes.length, sha256: archiveCodec.sha256(bytes) })
      entries.push([path, bytes])
    }
    const sections = snapshot.counts
    const manifest: MigrationManifest = {
      format: MIGRATION_FORMAT,
      version: MIGRATION_VERSION,
      createdAt: now().toISOString(),
      pluginVersion,
      sections,
      files,
      warnings: DEFAULT_WARNINGS,
    }
    entries[0] = ['manifest.json', json(manifest)]
    const archive = archiveCodec.createZip(entries)
    if (archive.length > resources.limits.migrationArchiveBytes) error('LIMIT_EXCEEDED')
    const id = randomUUID()
    operations.set(id, { type: 'export', expiresAt: Date.now() + OPERATION_TTL_MS, archive, counts: sections })
    return { exportId: id, bytes: archive.length, sections, expiresInMs: OPERATION_TTL_MS, warnings: manifest.warnings }
  }

  async function inspect(buffer: Buffer) {
    pruneExpired()
    const entries = archiveCodec.readZip(buffer)
    const data = validateArchive(entries, pluginVersion, archiveCodec)
    const prepared = await storage.withExclusive(async () => {
      const before = await storage.fingerprintTarget()
      const snapshot = await collect()
      const targetVersion = await storage.fingerprintTarget()
      if (before !== targetVersion) error('STALE_TARGET')
      const plan = await storage.buildPlan(data, snapshot)
      return { plan, targetVersion }
    })
    const id = randomUUID()
    const expiresAt = Date.now() + OPERATION_TTL_MS
    const { plan, targetVersion } = prepared
    operations.set(id, { type: 'import', expiresAt, data, plan, targetVersion })
    return {
      importId: id,
      sections: data.manifest.sections,
      bytes: buffer.length,
      expiresInMs: OPERATION_TTL_MS,
      targetVersion,
      warnings: data.manifest.warnings,
    }
  }

  async function commit(id: string) {
    const op = operations.get(id)
    if (!op || op.type !== 'import' || op.expiresAt < Date.now()) error('NOT_FOUND')
    if (op.done) return { operationId: id, ...op.result }
    return storage.withExclusive(async () => {
      if (await storage.fingerprintTarget() !== op.targetVersion) error('STALE_TARGET')
      const result = await storage.commitPlan(id, op.plan, op.targetVersion)
      operations.set(id, { ...op, result, done: true })
      return { operationId: id, ...result }
    })
  }

  async function status(id?: string) {
    if (!id) return { busy: await storage.isBusy() }
    const op = operations.get(id)
    if (!op) return null
    return op.done
      ? { operationId: id, state: 'committed', ...op.result }
      : { operationId: id, state: 'ready', expiresAt: op.expiresAt }
  }

  async function download(id: string): Promise<Buffer> {
    const op = operations.get(id)
    if (!op || op.type !== 'export' || op.expiresAt < Date.now()) error('NOT_FOUND')
    return op.archive
  }

  async function cancel(id: string) {
    const op = operations.get(id)
    if (!op || op.type !== 'import' || op.done) error('NOT_FOUND')
    operations.delete(id)
    await storage.removeImport(id)
    return { cancelled: true }
  }

  return { prepareExport, inspect, commit, status, download, cancel }
}
