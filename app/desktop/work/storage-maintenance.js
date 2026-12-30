/**
 * Explicit offline maintenance for the workbench SQLite store (`workspace.sqlite`).
 * Uses a single connection with `locking_mode = EXCLUSIVE` and SQLite-native in-place
 * `VACUUM` so no rename window can drop concurrent `configurationOnly` writes.
 * Never imports database.js/store.js, creates a new database, migrates, or recovers.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statfsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { dshCliHomeRoots } from '../../shared/platform/desktop-home.js'
import { platform } from '../../shared/platform/index.js'
import { inspectPrivateDatabase, inspectPrivateDirectory } from '../../shared/platform/private-fs.js'
import { requireWindowsPrivateDirectory, requireWindowsPrivateFile } from '../../shared/platform/windows-work-security.js'
import { acquireDesktopLock } from '../plugin-host.js'
import { evaluateCompactionPlan } from './algorithms/storage-maintenance.js'

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const SQLITE_HEADER_BYTES = 100
const SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm']
const CHECK_LIMIT = 5
const isWindows = platform.name === 'win32'

const REQUIRED_WORK_TABLES = Object.freeze([
  'agentItem', 'agentRole', 'agentThread', 'checkout', 'contextUsage',
  'episodeInput', 'episodeStream', 'followUp', 'forkHistory', 'issue',
  'issueNote', 'issueThread', 'message', 'modelApi', 'modelChoice',
  'modelReconfirm', 'nativeTurn', 'pending', 'project', 'providerOverride',
  'providerSession', 'sessionSettleAudit', 'sessionSettleExecution', 'settings',
  'spell', 'stepInfo', 'textGenerator', 'textTask', 'thread', 'threadFork', 'turn',
  'turnContext', 'usagePreferences', 'workProvider',
])
const ALLOWED_WORK_TABLES = new Set([
  ...REQUIRED_WORK_TABLES,
  'projectAction', 'threadRepository', 'sqlite_sequence', 'sqlite_stat1', 'sqlite_stat4',
])

export class MaintenanceError extends Error {
  constructor(code, message, { cause, details } = {}) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'MaintenanceError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

function fail(code, message, extra) {
  throw new MaintenanceError(code, message, extra)
}

function statNoFollow(path) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function sameIdentity(expected, actual) {
  return Boolean(expected && actual) &&
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.nlink === actual.nlink &&
    expected.size === actual.size &&
    (isWindows || expected.uid === actual.uid)
}

function openNoFollowRead(path) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  try { return openSync(path, flags) }
  catch (cause) { fail('UNSAFE_FILE', '无法安全打开目标文件（可能是链接或异常文件）。', { cause }) }
}

function assertFileIdentity(path, expectedStat, { checkMagic = false } = {}) {
  const fd = openNoFollowRead(path)
  try {
    const actual = fstatSync(fd)
    if (!actual.isFile() || actual.nlink !== 1 || !sameIdentity(expectedStat, actual)) {
      fail('UNSAFE_FILE', '目标文件在检查期间发生变化。')
    }
    if (!checkMagic) return
    if (actual.size < SQLITE_HEADER_BYTES) fail('CORRUPT_DATABASE', '工作台数据库文件过小或未完整初始化。')
    const header = Buffer.allocUnsafe(SQLITE_MAGIC.length)
    let read = 0
    while (read < header.length) {
      const n = readSync(fd, header, read, header.length - read, read)
      if (n <= 0) break
      read += n
    }
    if (read !== SQLITE_MAGIC.length || !header.equals(SQLITE_MAGIC)) {
      fail('CORRUPT_DATABASE', '工作台数据库文件头无效。')
    }
  } finally {
    closeSync(fd)
  }
}

function assertSafeSidecars(filePath, label, { allowJournal = false } = {}) {
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = filePath + suffix
    const stat = statNoFollow(sidecar)
    if (!stat) continue
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || (!isWindows && stat.uid !== process.getuid())) {
      fail('UNSAFE_FILE', `${label} 伴随文件异常或存在危险链接。`)
    }
    if (isWindows) {
      try { requireWindowsPrivateFile(sidecar) }
      catch (cause) { fail('UNSAFE_FILE', `${label} 伴随文件 Windows 权限校验未通过。`, { cause }) }
    }
    if (!allowJournal || suffix !== '-journal') {
      fail('DIRTY_SIDECAR', `${label} 存在未清理的 SQLite 伴随文件 (${suffix})，拒绝触发恢复或写入。`)
    }
  }
}

function assertParentDirectory(path, label) {
  const stat = statNoFollow(path)
  if (!stat) fail('MISSING_DATABASE', `${label} 不存在。`)
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('UNSAFE_FILE', `${label} 不是安全的真实目录。`)
  if (isWindows) {
    try { requireWindowsPrivateDirectory(path, { create: false }) }
    catch (cause) { fail('UNSAFE_FILE', `${label} Windows 权限校验未通过。`, { cause }) }
  } else if (stat.uid !== process.getuid() || (stat.mode & 0o022)) {
    fail('UNSAFE_FILE', `${label} 归属或写权限不安全。`)
  }
}

export function resolveWorkStoragePaths(homeRoot, { env = {} } = {}) {
  if (typeof homeRoot !== 'string' || !homeRoot.trim() || homeRoot.includes('\0') || !isAbsolute(homeRoot)) {
    fail('INVALID_ROOT', '必须显式传入绝对路径 --home-root，不支持默认真实 home。')
  }
  const root = resolve(homeRoot)
  if (dirname(root) === root) fail('INVALID_ROOT', '不能将文件系统根目录作为产品根。')
  // Lexical check only: never stat/realpath protected CLI homes.
  for (const protectedPath of dshCliHomeRoots(env)) {
    if (!protectedPath) continue
    const target = resolve(protectedPath)
    if (platform.isSamePath(root, target) || platform.isWithin(target, root) || platform.isWithin(root, target)) {
      fail('PROTECTED_ROOT', '产品根不能与受保护的 DSH CLI 目录重叠。')
    }
  }
  const desktopDir = join(root, DESKTOP.dataDir)
  const workDir = join(desktopDir, DESKTOP.files.workDirectory)
  return {
    homeRoot: root,
    desktopDir,
    workDir,
    dbPath: join(workDir, DESKTOP.files.workStore),
    desktopLockPath: join(desktopDir, DESKTOP.files.pluginLock),
    workLockPath: join(workDir, DESKTOP.files.pluginLock),
  }
}

function acquireLock(directory, lockPath, { createIfMissing }) {
  const before = statNoFollow(lockPath)
  if (before) {
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) {
      fail('UNSAFE_FILE', '宿主锁文件异常或存在危险链接。')
    }
    if (isWindows) {
      try { requireWindowsPrivateFile(lockPath) }
      catch (cause) { fail('UNSAFE_FILE', '宿主锁文件 Windows 权限校验未通过。', { cause }) }
    } else if (before.uid !== process.getuid()) {
      fail('UNSAFE_FILE', '宿主锁文件归属异常。')
    }
    // Live hosts holding BEGIN IMMEDIATE create a rollback -journal on desktop-host.sqlite.
    assertSafeSidecars(lockPath, '宿主锁文件', { allowJournal: true })
    assertFileIdentity(lockPath, before)
  } else if (!createIfMissing) {
    return null
  }
  let release
  try {
    release = acquireDesktopLock(directory)
  } catch (cause) {
    const errcode = cause?.cause?.errcode ?? cause?.errcode
    if (errcode === 11 || errcode === 26) fail('CORRUPT_DATABASE', '宿主锁文件已损坏。', { cause })
    if (errcode === 8 || errcode === 14) fail('UNSAFE_FILE', '无法打开宿主锁文件。', { cause })
    if (errcode === 5 || errcode === 6 || /另一桌面宿主正在使用此目录/.test(cause?.message || '')) {
      fail('HOST_RUNNING', '桌面或工作台宿主正在运行，拒绝执行离线维护。', { cause })
    }
    fail('LOCK_BUSY', '无法获取宿主互斥锁。', { cause })
  }
  const after = statNoFollow(lockPath)
  if (!after || after.isSymbolicLink() || !after.isFile() || after.nlink !== 1 ||
      (before && (after.dev !== before.dev || after.ino !== before.ino))) {
    try { release() } catch { /* best-effort cleanup */ }
    fail('UNSAFE_FILE', '宿主锁文件在加锁期间发生变化。')
  }
  return release
}

function acquireHostLocks(paths, { createWorkLock }) {
  // Match host startup order (desktopDir -> workDir) to avoid deadlocks.
  const releases = []
  try {
    const desktopRelease = acquireLock(paths.desktopDir, paths.desktopLockPath, { createIfMissing: false })
    if (desktopRelease) releases.push(desktopRelease)
    const workRelease = acquireLock(paths.workDir, paths.workLockPath, { createIfMissing: createWorkLock })
    if (workRelease) releases.push(workRelease)
    return () => {
      let firstError
      for (let i = releases.length - 1; i >= 0; i--) {
        try { releases[i]() } catch (error) { firstError ??= error }
      }
      if (firstError) throw firstError
    }
  } catch (error) {
    for (let i = releases.length - 1; i >= 0; i--) {
      try { releases[i]() } catch { /* preserve original error */ }
    }
    throw error
  }
}

function validateWorkspaceBoundary(paths) {
  assertParentDirectory(paths.homeRoot, '产品根目录')
  assertParentDirectory(paths.desktopDir, '桌面数据目录')
  try {
    inspectPrivateDirectory(paths.workDir, { create: false })
  } catch (cause) {
    fail(statNoFollow(paths.workDir) ? 'UNSAFE_FILE' : 'MISSING_DATABASE', '工作台目录不可用或权限不安全。', { cause })
  }
  if (!statNoFollow(paths.dbPath)) fail('MISSING_DATABASE', '工作台数据库文件不存在。')
  let verifyDb
  try {
    verifyDb = inspectPrivateDatabase(paths.dbPath)
  } catch (cause) {
    fail('UNSAFE_FILE', '工作台数据库权限、归属或链接不安全。', { cause })
  }
  assertSafeSidecars(paths.dbPath, '工作台数据库')
  const stat = statNoFollow(paths.dbPath)
  if (!stat || !stat.isFile()) fail('UNSAFE_FILE', '工作台数据库不是普通文件。')
  assertFileIdentity(paths.dbPath, stat, { checkMagic: true })
  return { stat, verifyDb }
}

function readDatabaseMeta(db) {
  return {
    userVersion: db.prepare('PRAGMA user_version').get().user_version,
    journalMode: String(db.prepare('PRAGMA journal_mode').get().journal_mode || '').toLowerCase(),
    pageSize: db.prepare('PRAGMA page_size').get().page_size,
    pageCount: db.prepare('PRAGMA page_count').get().page_count,
    freelistCount: db.prepare('PRAGMA freelist_count').get().freelist_count,
    autoVacuum: db.prepare('PRAGMA auto_vacuum').get().auto_vacuum,
  }
}

function assertWorkbenchDatabase(db, meta, expectedSchemaVersion) {
  if (meta.userVersion !== expectedSchemaVersion) {
    fail('SCHEMA_VERSION_MISMATCH',
      `工作库版本不匹配（当前 ${meta.userVersion}，期望 ${expectedSchemaVersion}），拒绝迁移或维护。`,
      { details: { schemaVersion: meta.userVersion, expectedSchemaVersion } })
  }
  if (meta.journalMode !== 'delete') {
    fail('UNSUPPORTED_JOURNAL_MODE',
      `工作库日志模式为 ${meta.journalMode}，当前仅支持干净的 delete 模式。`,
      { details: { journalMode: meta.journalMode } })
  }
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
  const missing = REQUIRED_WORK_TABLES.filter(name => !tables.has(name))
  const unknown = [...tables].filter(name => !ALLOWED_WORK_TABLES.has(name))
  if (missing.length || unknown.length) {
    fail('UNKNOWN_DATABASE', '数据库表结构与工作台不匹配，拒绝维护未知数据库。', { details: { missing, unknown } })
  }
}

function assertIntegrityAndForeignKeys(db, label) {
  const checks = db.prepare(`PRAGMA integrity_check(${CHECK_LIMIT})`).all()
  if (checks.length !== 1 || checks[0].integrity_check !== 'ok') {
    fail('CORRUPT_DATABASE', `${label}完整性检查未通过。`, {
      details: { issues: checks.slice(0, CHECK_LIMIT).map(row => row.integrity_check) },
    })
  }
  const fkIssues = []
  for (const row of db.prepare('PRAGMA foreign_key_check').iterate()) {
    fkIssues.push({ table: row.table, rowid: row.rowid, parent: row.parent, fkid: row.fkid })
    if (fkIssues.length >= CHECK_LIMIT) break
  }
  if (fkIssues.length) {
    fail('FOREIGN_KEY_VIOLATION', `${label}外键约束检查未通过。`, { details: { issues: fkIssues } })
  }
}

function readFreeDiskBytes(directory) {
  const stats = statfsSync(directory)
  const blockSize = Number(stats.frsize || stats.bsize)
  const availableBlocks = Number(stats.bavail)
  if (!Number.isFinite(blockSize) || !Number.isFinite(availableBlocks) || blockSize <= 0 || availableBlocks < 0) {
    return null
  }
  const bytes = Math.floor(blockSize * availableBlocks)
  return Number.isSafeInteger(bytes) ? bytes : null
}

function classifySqliteError(error) {
  if (error instanceof MaintenanceError) return error
  const code = error?.errcode
  if (code === 5 || code === 6) return new MaintenanceError('LOCK_BUSY', '工作台数据库正被其他连接占用，拒绝维护。', { cause: error })
  if (code === 11 || code === 26) return new MaintenanceError('CORRUPT_DATABASE', '工作台数据库已损坏。', { cause: error })
  if (code === 13) return new MaintenanceError('INSUFFICIENT_DISK_SPACE', '磁盘空间不足，维护已中止。', { cause: error })
  if (code === 8 || code === 14) return new MaintenanceError('UNSAFE_FILE', '工作台数据库或目录不可写入。', { cause: error })
  return new MaintenanceError('CORRUPT_DATABASE', '工作台数据库维护失败。', { cause: error })
}

export function maintainWorkStorage({
  homeRoot,
  apply = false,
  env = {},
  diskFreeBytesProvider = readFreeDiskBytes,
} = {}) {
  const startedAt = performance.now()
  const policy = DESKTOP.work.maintenance
  const expectedSchemaVersion = DESKTOP.work.schema
  const paths = resolveWorkStoragePaths(homeRoot, { env })
  // Validate before locking so missing or unsafe roots never create lock files.
  validateWorkspaceBoundary(paths)
  const releaseLocks = acquireHostLocks(paths, { createWorkLock: apply })
  let db
  let compacted = false
  let beforeMeta
  let afterMeta
  let beforeBytes = 0
  let plan
  try {
    const { stat, verifyDb } = validateWorkspaceBoundary(paths)
    beforeBytes = stat.size
    db = new DatabaseSync(paths.dbPath, { readOnly: !apply })
    verifyDb()
    assertSafeSidecars(paths.dbPath, '工作台数据库')
    db.exec(`PRAGMA busy_timeout = ${policy.busyTimeoutMs}; PRAGMA trusted_schema = OFF;`)
    db.exec(apply ? 'PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;' : 'PRAGMA query_only = ON; BEGIN;')
    beforeMeta = readDatabaseMeta(db)
    assertWorkbenchDatabase(db, beforeMeta, expectedSchemaVersion)
    assertIntegrityAndForeignKeys(db, '工作台数据库')
    plan = evaluateCompactionPlan({
      fileBytes: beforeBytes,
      pageSize: beforeMeta.pageSize,
      pageCount: beforeMeta.pageCount,
      freelistCount: beforeMeta.freelistCount,
      freeDiskBytes: diskFreeBytesProvider(paths.workDir),
      policy,
    })

    if (!apply || !plan.shouldCompact) {
      db.exec(apply ? 'ROLLBACK' : 'COMMIT')
      if (apply && plan.reason === 'insufficient_disk_space') {
        fail('INSUFFICIENT_DISK_SPACE', '磁盘剩余空间不足，拒绝执行离线压实。', { details: { plan } })
      }
      verifyDb()
      return {
        ok: true,
        mode: apply ? 'apply' : 'check',
        action: apply ? 'skipped' : (plan.shouldCompact ? 'eligible' : 'skipped'),
        reason: plan.reason,
        schemaVersion: beforeMeta.userVersion,
        expectedSchemaVersion,
        journalMode: beforeMeta.journalMode,
        autoVacuum: beforeMeta.autoVacuum,
        ...(apply && { beforeBytes, afterBytes: beforeBytes, savedBytes: 0 }),
        integrityOk: true,
        foreignKeysOk: true,
        elapsedMs: Number((performance.now() - startedAt).toFixed(3)),
        plan,
      }
    }

    // Commit ends the transaction while locking_mode=EXCLUSIVE retains the OS lock across VACUUM.
    db.exec('COMMIT')
    db.exec('VACUUM')
    db.exec('BEGIN EXCLUSIVE')
    assertIntegrityAndForeignKeys(db, '压实后工作台数据库')
    afterMeta = readDatabaseMeta(db)
    assertWorkbenchDatabase(db, afterMeta, expectedSchemaVersion)
    db.exec('COMMIT')
    verifyDb()
    compacted = true
  } catch (error) {
    throw classifySqliteError(error)
  } finally {
    try { db?.close() } catch { /* ignore close error */ }
    if (!compacted) releaseLocks()
  }

  try {
    inspectPrivateDatabase(paths.dbPath)
    assertSafeSidecars(paths.dbPath, '工作台数据库')
    const afterBytes = statNoFollow(paths.dbPath).size
    return {
      ok: true,
      mode: 'apply',
      action: 'compacted',
      reason: 'compacted',
      schemaVersion: afterMeta.userVersion,
      expectedSchemaVersion,
      journalMode: afterMeta.journalMode,
      autoVacuum: afterMeta.autoVacuum,
      beforeBytes,
      afterBytes,
      savedBytes: beforeBytes - afterBytes,
      freelistBytesBefore: plan.freelistBytes,
      freelistCountBefore: beforeMeta.freelistCount,
      freelistCountAfter: afterMeta.freelistCount,
      pageCountBefore: beforeMeta.pageCount,
      pageCountAfter: afterMeta.pageCount,
      pageSize: beforeMeta.pageSize,
      integrityOk: true,
      foreignKeysOk: true,
      elapsedMs: Number((performance.now() - startedAt).toFixed(3)),
      plan,
    }
  } finally {
    releaseLocks()
  }
}
