import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, rename, rm, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import {
  mergeMigrationPreferences,
  migrationFail,
  validateMemoryRelative,
} from '../../../../core/modules/migration/policy.ts'
import type { MigrationStoragePort } from '../../../../core/modules/migration/core.ts'
import { platform } from '../../platform/index.ts'

export interface MigrationPlanEntry {
  kind: 'file' | 'directory'
  content?: Buffer
  files?: ReadonlyMap<string, Buffer>
}

export interface MigrationRepository extends MigrationStoragePort {
  saveExport(id: string, bytes: Buffer): Promise<void>
  saveImport(id: string, plan: ReadonlyMap<string, MigrationPlanEntry>): Promise<void>
  writePlan(directory: string, plan: ReadonlyMap<string, MigrationPlanEntry>): Promise<void>
  recover(): Promise<void>
  readCommittedImport(): Promise<string | null>
}

export interface MigrationRepositoryResources {
  readonly paths: {
    readonly migration: string
    readonly state: string
    readonly config: string
    readonly personalProfile: string
    readonly diary: string
    readonly skills: string
    readonly perceptionPreferences: string
    readonly memory: string
  }
}

export interface CreateMigrationRepositoryOptions {
  resources: MigrationRepositoryResources
  beforeExclusive?: () => unknown
  beforePublish?: () => unknown
  onExclusive?: (busy: boolean) => void
  onCommitted?: () => unknown
  faultInjector?: (point: string, info: Record<string, unknown>) => Promise<unknown>
}

interface PreservedRule {
  readonly directory: string
  readonly name: string
  readonly marker: string
  readonly caseInsensitive: boolean
}

interface TargetRecord {
  readonly target: string
  readonly stage: string
  readonly backup: string
  readonly existed: boolean
  readonly preserve: string[]
}

function fail(code: string): never {
  return migrationFail(code)
}
const SESSIONS_INVALID_RE = /[/\\\0]/

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toImportError(cause: unknown): Error & { code: string } {
  if (cause instanceof Error) {
    const code = errorCode(cause) || 'IMPORT_FAILED'
    return Object.assign(cause, { code })
  }
  const message = typeof cause === 'string' ? cause : 'IMPORT_FAILED'
  return Object.assign(new Error(message), { code: errorCode(cause) || 'IMPORT_FAILED' })
}

async function readRegular(file: string, maxBytes: number): Promise<Buffer | null> {
  try {
    const st = await lstat(file)
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > maxBytes) fail('UNSAFE_PATH')
    return await readFile(file)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

async function readJournalFile(journal: string): Promise<Record<string, unknown>> {
  const info = await lstat(journal)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('RECOVERY_REQUIRED')
  const parsed: unknown = JSON.parse(await readFile(journal, 'utf8'))
  if (!isRecord(parsed)) fail('RECOVERY_REQUIRED')
  return parsed
}

function asUnknownArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value)) return null
  const items: readonly unknown[] = value
  return items
}

async function fingerprint(targets: readonly string[], preservedByDir: ReadonlyMap<string, PreservedRule>): Promise<string> {
  const hash = createHash('sha256')
  async function visit(p: string): Promise<void> {
    let info: Stats
    try {
      info = await lstat(p)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        hash.update('missing')
        return
      }
      throw error
    }
    if (info.isSymbolicLink()) fail('UNSAFE_PATH')
    if (info.isFile()) {
      if (info.nlink !== 1) fail('UNSAFE_PATH')
      hash.update(path.basename(p))
      hash.update(await readFile(p))
      return
    }
    if (!info.isDirectory()) fail('UNSAFE_PATH')
    const rule = preservedByDir.get(path.resolve(p))
    const names = (await readdir(p)).sort()
    for (const name of names) {
      if (rule && (rule.caseInsensitive ? name.toLowerCase() === rule.name : name === rule.name)) {
        // 只记下被保留的目录名，不把浏览器缓存或本机会话索引的内容算进迁移指纹。
        hash.update(name)
        hash.update(rule.marker)
        continue
      }
      hash.update(name)
      await visit(path.join(p, name))
    }
  }
  for (const p of targets) {
    hash.update(p)
    await visit(p)
  }
  return hash.digest('hex')
}

function isMigrationPlan(value: unknown): value is ReadonlyMap<string, MigrationPlanEntry> {
  if (!(value instanceof Map)) return false
  let valid = true
  value.forEach((entry: unknown, key: unknown) => {
    if (!valid) return
    if (typeof key !== 'string' || !isRecord(entry)) { valid = false; return }
    if (entry.kind !== 'file' && entry.kind !== 'directory') { valid = false; return }
    if (entry.content !== undefined && !Buffer.isBuffer(entry.content)) { valid = false; return }
    if (entry.files !== undefined && !(entry.files instanceof Map)) { valid = false }
  })
  return valid
}

export function createMigrationRepository({
  resources,
  beforeExclusive = async () => {},
  beforePublish = async () => {},
  onExclusive = () => {},
  onCommitted = async () => {},
  faultInjector = async () => {},
}: CreateMigrationRepositoryOptions): MigrationRepository {
  let busy = false
  const root = resources.paths.migration
  const targets = [
    resources.paths.state,
    resources.paths.config,
    resources.paths.personalProfile,
    resources.paths.diary,
    resources.paths.skills,
    resources.paths.perceptionPreferences,
    resources.paths.memory,
  ]
  const preservedByDir = new Map<string, PreservedRule>([
    [path.resolve(resources.paths.personalProfile), { directory: resources.paths.personalProfile, name: 'browser-profile', marker: 'preserved-runtime-profile', caseInsensitive: true }],
    [path.resolve(resources.paths.memory), { directory: resources.paths.memory, name: 'sessions', marker: 'preserved-local-session-index', caseInsensitive: true }],
  ])

  async function safeFiles(
    directory: string,
    prefix: string,
    maxFiles: number,
    filter?: RegExp | null,
    skipRootName?: (name: string) => boolean,
  ): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>()
    async function walk(current: string, rel: string): Promise<void> {
      let names: string[]
      try {
        names = await readdir(current)
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return
        throw error
      }
      for (const name of names) {
        // This is a runtime browser profile, not personal knowledge: it contains
        // login state, caches, databases and open lock files and must never migrate.
        if (prefix === 'profile' && rel === '' && name.toLowerCase() === 'browser-profile') continue
        if (rel === '' && skipRootName && skipRootName(name)) continue
        const full = path.join(current, name)
        const st = await lstat(full)
        if (st.isSymbolicLink() || (st.isFile() && st.nlink !== 1)) fail('UNSAFE_PATH')
        const child = rel ? `${rel}/${name}` : name
        if (st.isDirectory()) {
          await walk(full, child)
        } else if (st.isFile() && (!filter || filter.test(name))) {
          if (st.size > 16 * 1024 * 1024 || result.size >= maxFiles) fail('LIMIT_EXCEEDED')
          result.set(`${prefix}/${child}`, await readFile(full))
        } else {
          fail('UNSAFE_PATH')
        }
      }
    }
    await walk(directory, '')
    return result
  }

  async function exists(p: string): Promise<boolean> {
    return lstat(p).then(
      () => true,
      (error: unknown) => (errorCode(error) === 'ENOENT' ? false : Promise.reject(error)),
    )
  }

  async function durableWrite(file: string, content: Buffer): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${randomUUID()}.tmp`
    let handle: FileHandle | undefined
    let renamed = false
    try {
      handle = await open(temporary, 'wx', 0o600)
      await handle.writeFile(content)
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(temporary, file)
      renamed = true
      await platform.syncDirectory(path.dirname(file))
    } catch (error) {
      await handle?.close().catch(() => {})
      if (!renamed) await unlink(temporary).catch(() => {})
      throw error
    }
  }

  async function writeJournal(directory: string, value: Record<string, unknown>): Promise<void> {
    await durableWrite(path.join(directory, 'transaction.json'), Buffer.from(JSON.stringify(value, null, 2) + '\n'))
  }

  async function syncDirectoryTree(directory: string): Promise<void> {
    let names: string[]
    try {
      names = await readdir(directory)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return
      throw error
    }
    for (const name of names) {
      const child = path.join(directory, name)
      const info = await lstat(child)
      if (info.isDirectory() && !info.isSymbolicLink()) await syncDirectoryTree(child)
    }
    await platform.syncDirectory(directory)
  }

  async function syncRename(from: string, to: string): Promise<void> {
    await platform.syncDirectory(path.dirname(from))
    if (path.dirname(to) !== path.dirname(from)) await platform.syncDirectory(path.dirname(to))
  }

  async function preservedProfileNames(directory: string): Promise<string[]> {
    try {
      return (await readdir(directory)).filter((name) => name.toLowerCase() === 'browser-profile')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return []
      throw error
    }
  }

  function validPreserve(record: { target: string; preserve?: unknown }): boolean {
    const preserve = asUnknownArray(record.preserve ?? [])
    if (preserve === null) return false
    if (record.target === resources.paths.personalProfile) {
      return preserve.every((relative) => typeof relative === 'string' && relative.toLowerCase() === 'browser-profile')
    }
    if (record.target === resources.paths.memory) {
      return preserve.every((relative) => typeof relative === 'string' && relative.toLowerCase() === 'sessions' && !SESSIONS_INVALID_RE.test(relative))
    }
    return preserve.length === 0
  }

  async function localPreserve(target: string, targetInfo: unknown): Promise<string[]> {
    if (!targetInfo) return []
    if (target === resources.paths.personalProfile) return preservedProfileNames(target)
    if (target === resources.paths.memory) {
      let names: string[]
      try {
        names = await readdir(target)
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return []
        throw error
      }
      const preserved: string[] = []
      for (const name of names) {
        if (name.toLowerCase() !== 'sessions') continue
        const info = await lstat(path.join(target, name))
        if (info.isSymbolicLink() || !info.isDirectory()) fail('UNSAFE_PATH')
        preserved.push(name)
      }
      return preserved
    }
    return []
  }

  async function restoreRecord(record: TargetRecord): Promise<void> {
    const backupExists = await exists(record.backup)
    if (backupExists) {
      for (const relative of record.preserve) {
        const backupPath = path.join(record.backup, relative)
        if (await exists(backupPath)) continue
        const candidates = [path.join(record.target, relative), path.join(record.stage, relative)]
        let preservedFrom: string | undefined
        for (const candidate of candidates) {
          if (await exists(candidate)) {
            preservedFrom = candidate
            break
          }
        }
        if (preservedFrom) {
          await mkdir(path.dirname(backupPath), { recursive: true })
          await rename(preservedFrom, backupPath)
          await syncRename(preservedFrom, backupPath)
        }
      }
      await rm(record.target, { recursive: true, force: true })
      await rename(record.backup, record.target)
      await syncRename(record.backup, record.target)
    } else if (!record.existed && !(await exists(record.stage))) {
      await rm(record.target, { recursive: true, force: true })
      await platform.syncDirectory(path.dirname(record.target))
    }
  }

  async function writeTree(directory: string, files: ReadonlyMap<string, Buffer>): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await platform.syncDirectory(path.dirname(directory))
    for (const [relative, content] of files) {
      if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) fail('UNSAFE_PATH')
      const dest = path.join(directory, ...relative.split('/'))
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
      await durableWrite(dest, content)
    }
    await syncDirectoryTree(directory)
    await platform.syncDirectory(path.dirname(directory))
  }

  async function writePlan(directory: string, plan: ReadonlyMap<string, MigrationPlanEntry>): Promise<void> {
    for (const [target, value] of plan) {
      const index = targets.indexOf(target)
      if (index < 0) fail('UNSAFE_PATH')
      if (value.kind === 'directory' && value.files) {
        await writeTree(path.join(directory, String(index)), value.files)
      } else if (value.kind === 'file' && value.content) {
        await writeFile(path.join(directory, `${index}.bin`), value.content, { flag: 'wx', mode: 0o600 })
      }
    }
  }

  return {
    readRegular,
    readDirectory: (directory, prefix, maxFiles, filter, skipRootName) =>
      safeFiles(directory, prefix, maxFiles, filter, skipRootName),
    async saveExport(id, bytes) {
      const dir = path.join(root, 'exports')
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, `${id}.fishpack`), bytes, { flag: 'wx', mode: 0o600 })
    },
    async saveImport(id, plan) {
      const dir = path.join(root, 'staging', id)
      await mkdir(dir, { recursive: true })
      await writePlan(dir, plan)
    },
    writePlan,
    async removeImport(id) {
      await rm(path.join(root, 'staging', id), { recursive: true, force: true })
    },
    fingerprintTarget: () => fingerprint(targets, preservedByDir),
    async recover() {
      const txRoot = path.join(root, 'transactions')
      await mkdir(txRoot, { recursive: true, mode: 0o700 })
      const txRootInfo = await lstat(txRoot)
      if (!txRootInfo.isDirectory() || txRootInfo.isSymbolicLink()) fail('RECOVERY_REQUIRED')
      for (const id of await readdir(txRoot)) {
        const dir = path.join(txRoot, id)
        const journal = path.join(dir, 'transaction.json')
        const dirInfo = await lstat(dir).catch(() => null)
        if (!dirInfo || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) fail('RECOVERY_REQUIRED')
        const journalInfo = await lstat(journal).catch((error: unknown) =>
          errorCode(error) === 'ENOENT' ? null : Promise.reject(error),
        )
        if (!journalInfo) {
          // An empty directory can only be left by a crash before the durable
          // prepared marker. Any artifact without its journal is ambiguous.
          if ((await readdir(dir)).length !== 0) fail('RECOVERY_REQUIRED')
          await rm(dir, { recursive: true, force: true })
          await platform.syncDirectory(txRoot)
          continue
        }
        let tx: Record<string, unknown>
        try {
          tx = await readJournalFile(journal)
        } catch {
          fail('RECOVERY_REQUIRED')
        }
        if (tx.phase === 'committed' || tx.phase === 'rolled-back') continue
        if (tx.phase === 'prepared' || tx.phase === 'staged') {
          await rm(dir, { recursive: true, force: true })
          await platform.syncDirectory(txRoot)
          continue
        }
        const rawTargets = asUnknownArray(tx.targets)
        if (tx.phase !== 'publishing' || rawTargets === null) fail('RECOVERY_REQUIRED')
        try {
          const seenTargets = new Set<string>()
          const entries = [...rawTargets].reverse()
          for (const rawRecord of entries) {
            if (
              !isRecord(rawRecord) ||
              typeof rawRecord.target !== 'string' ||
              typeof rawRecord.backup !== 'string' ||
              typeof rawRecord.stage !== 'string' ||
              typeof rawRecord.existed !== 'boolean'
            ) {
              fail('RECOVERY_REQUIRED')
            }
            const index = targets.indexOf(rawRecord.target)
            if (
              index < 0 ||
              seenTargets.has(rawRecord.target) ||
              rawRecord.backup !== path.join(dir, 'backup', String(index)) ||
              rawRecord.stage !== path.join(dir, 'stage', String(index)) ||
              !validPreserve({ target: rawRecord.target, preserve: rawRecord.preserve })
            ) {
              fail('RECOVERY_REQUIRED')
            }
            const rawPreserve = asUnknownArray(rawRecord.preserve)
            const preserve: string[] = []
            if (rawPreserve !== null) {
              for (const item of rawPreserve) {
                if (typeof item === 'string') preserve.push(item)
              }
            }
            seenTargets.add(rawRecord.target)
            await restoreRecord({
              target: rawRecord.target,
              stage: rawRecord.stage,
              backup: rawRecord.backup,
              existed: rawRecord.existed,
              preserve,
            })
          }
          await writeJournal(dir, { phase: 'rolled-back', id })
        } catch {
          fail('RECOVERY_REQUIRED')
        }
      }
    },
    // Read-only durable evidence for consumers such as first-use onboarding.
    // A pending/ambiguous transaction must be recovered before any completion
    // is inferred, even when an older import committed successfully.
    async readCommittedImport(): Promise<string | null> {
      const txRoot = path.join(root, 'transactions')
      let ids: string[]
      try {
        ids = await readdir(txRoot)
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return null
        throw error
      }
      let committed: string | null = null
      for (const id of ids.sort()) {
        const dir = path.join(txRoot, id)
        const journal = path.join(dir, 'transaction.json')
        const info = await lstat(dir)
        if (!info.isDirectory() || info.isSymbolicLink()) fail('RECOVERY_REQUIRED')
        let tx: Record<string, unknown>
        try {
          tx = await readJournalFile(journal)
        } catch {
          fail('RECOVERY_REQUIRED')
        }
        if (tx.id !== id || (tx.phase !== 'committed' && tx.phase !== 'rolled-back')) {
          fail('RECOVERY_REQUIRED')
        }
        if (tx.phase === 'committed') committed = id
      }
      return committed
    },
    async isBusy() {
      return busy
    },
    async withExclusive<T>(fn: () => Promise<T>): Promise<T> {
      if (busy) fail('MIGRATION_BUSY')
      busy = true
      onExclusive(true)
      try {
        await beforeExclusive()
        return await fn()
      } finally {
        onExclusive(false)
        busy = false
      }
    },
    async buildPlan(data, snapshot) {
      if (data.includeMemory) {
        for (const name of data.memory.keys()) validateMemoryRelative(name)
      }
      const prevGeneration = typeof snapshot.stateWrap.generation === 'number' ? snapshot.stateWrap.generation : 0
      const state = {
        ...snapshot.stateWrap,
        version: 1,
        generation: prevGeneration + 1,
        state: {
          ...snapshot.stateWrap.state,
          ...data.identity,
          ...data.wallet,
          profileDirectory: resources.paths.personalProfile,
        },
      }
      const config = mergeMigrationPreferences(snapshot.config, data.preferences)
      const collectionPreference = Buffer.from(JSON.stringify({ version: 1, collectionEnabled: false }) + '\n')
      const diaries = new Map<string, Buffer>()
      for (const [name, content] of data.diaries) diaries.set(name.slice(8), content)
      const skills = new Map<string, Buffer>()
      for (const [name, content] of data.skills) skills.set(name.slice(7), content)
      const plan = new Map<string, MigrationPlanEntry>([
        [resources.paths.state, { kind: 'file', content: Buffer.from(JSON.stringify(state, null, 2) + '\n') }],
        [resources.paths.config, { kind: 'file', content: Buffer.from(JSON.stringify(config, null, 2) + '\n') }],
        [resources.paths.personalProfile, { kind: 'directory', files: data.profile }],
        [resources.paths.diary, { kind: 'directory', files: diaries }],
        [resources.paths.skills, { kind: 'directory', files: skills }],
        [resources.paths.perceptionPreferences, { kind: 'file', content: collectionPreference }],
      ])
      if (data.includeMemory) plan.set(resources.paths.memory, { kind: 'directory', files: data.memory })
      return plan
    },
    async commitPlan(id, rawPlan, expectedVersion) {
      if (!isMigrationPlan(rawPlan)) fail('INVALID_DATA')
      const plan = rawPlan
      const txRoot = path.join(root, 'transactions', id)
      const transactions = path.dirname(txRoot)
      const stageRoot = path.join(txRoot, 'stage')
      const backupRoot = path.join(txRoot, 'backup')
      const initialVersion = await fingerprint(targets, preservedByDir)
      if (expectedVersion && initialVersion !== expectedVersion) fail('STALE_TARGET')
      const records: TargetRecord[] = []
      for (const [target] of plan) {
        const index = targets.indexOf(target)
        if (index < 0) fail('UNSAFE_PATH')
        const stage = path.join(stageRoot, String(index))
        const backup = path.join(backupRoot, String(index))
        const targetInfo = await lstat(target).catch((error: unknown) =>
          errorCode(error) === 'ENOENT' ? null : Promise.reject(error),
        )
        records.push({ target, stage, backup, existed: targetInfo !== null, preserve: await localPreserve(target, targetInfo) })
      }
      const journalTargets = records.map(({ target, stage, backup, existed, preserve }) => ({
        target, stage, backup, existed, preserve,
      }))
      const journal = (phase: string): Record<string, unknown> => ({ phase, id, targets: journalTargets })
      let publishingStarted = false
      let publishComplete = false
      let transactionCreated = false
      try {
        await mkdir(transactions, { recursive: true, mode: 0o700 })
        await platform.syncDirectory(path.dirname(transactions))
        await mkdir(txRoot, { mode: 0o700 })
        transactionCreated = true
        await platform.syncDirectory(transactions)
        await writeJournal(txRoot, journal('prepared'))
        await faultInjector('journal-prepared', { id, txRoot })

        await mkdir(stageRoot, { mode: 0o700 })
        await mkdir(backupRoot, { mode: 0o700 })
        await platform.syncDirectory(txRoot)
        for (const [target, value] of plan) {
          const index = targets.indexOf(target)
          const stage = path.join(stageRoot, String(index))
          if (value.kind === 'directory' && value.files) await writeTree(stage, value.files)
          else if (value.kind === 'file' && value.content) await durableWrite(stage, value.content)
          else fail('INVALID_DATA')
        }
        await syncDirectoryTree(stageRoot)
        await platform.syncDirectory(txRoot)
        await writeJournal(txRoot, journal('staged'))
        await faultInjector('journal-staged', { id, txRoot })
        await beforePublish()
        await writeJournal(txRoot, journal('publishing'))
        await faultInjector('journal-publishing', { id, txRoot })
        publishingStarted = true
        if (await fingerprint(targets, preservedByDir) !== (expectedVersion || initialVersion)) {
          fail('STALE_TARGET')
        }

        for (const record of records) {
          await mkdir(path.dirname(record.target), { recursive: true, mode: 0o700 })
          if (record.existed) {
            await rename(record.target, record.backup)
            await syncRename(record.target, record.backup)
            await faultInjector('target-backed-up', { id, target: record.target })
          }
          for (const relative of record.preserve) {
            const from = path.join(record.backup, relative)
            const to = path.join(record.stage, relative)
            if (await exists(from)) {
              if (await exists(to)) fail('UNSAFE_PATH')
              await mkdir(path.dirname(to), { recursive: true, mode: 0o700 })
              await rename(from, to)
              await syncRename(from, to)
              await faultInjector('runtime-preserved', { id, target: record.target, relative })
            }
          }
          await rename(record.stage, record.target)
          await syncRename(record.stage, record.target)
          await faultInjector('target-published', { id, target: record.target })
        }
        publishComplete = true
        await faultInjector('all-targets-published', { id, txRoot })
        await onCommitted()
        await writeJournal(txRoot, journal('committed'))
        await faultInjector('commit-marker', { id, txRoot })
        return { state: 'committed', backupDirectory: backupRoot, restartRequired: true }
      } catch (cause) {
        if (!publishingStarted) {
          if (transactionCreated) {
            try {
              await rm(txRoot, { recursive: true, force: true })
              await platform.syncDirectory(transactions)
            } catch {
              fail('RECOVERY_REQUIRED')
            }
          }
          throw toImportError(cause)
        }
        // Once every target is published, keep the complete new set. If the
        // commit marker cannot be durably written, startup recovery will choose
        // either the old complete set (publishing) or this new complete set.
        if (publishComplete) fail('RECOVERY_REQUIRED')
        let rollbackError: unknown = null
        for (const record of [...records].reverse()) {
          try {
            await restoreRecord(record)
          } catch (error) {
            rollbackError = error
          }
        }
        if (rollbackError) fail('RECOVERY_REQUIRED')
        try {
          await writeJournal(txRoot, { phase: 'rolled-back', id })
        } catch {
          fail('RECOVERY_REQUIRED')
        }
        throw toImportError(cause)
      }
    },
  }
}
