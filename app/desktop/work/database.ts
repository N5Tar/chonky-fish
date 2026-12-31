import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { requireWindowsPrivateDirectory, requireWindowsPrivateFile } from '../../shared/platform/windows-work-security.ts'
import { defaultAgentRoles, isValidAgentConcurrency } from './algorithms/agent-routing.ts'
import { viewedImagePath } from './algorithms/step.ts'
import type { SqlRow, TransactionFn, WorkDatabase, WorkStatement } from './background-types.ts'
import { acquireDesktopLock } from '../plugin-host.ts'
import { issueVisuals } from './issue-visuals.ts'

export interface WorkModelMessage {
  key: string
  values?: Record<string, unknown>
}

export class WorkError extends Error {
  declare code?: string
  declare modelMessage?: WorkModelMessage
}

export interface OpenDatabaseOptions {
  configurationOnly?: boolean
}

export interface OpenedWorkDatabase {
  db: DatabaseSync
  close: () => void
  transaction: TransactionFn
}

export function reject(message: string, code?: string): never {
  const error = new WorkError(message)
  if (typeof code === 'string' && code) error.code = code
  throw error
}

export const locked = "('starting','running','waiting','cancelling','background')"
export const now = (): string => new Date().toISOString()

const errorCode = (error: unknown): string | undefined =>
  error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined

const readString = (row: SqlRow | undefined, key: string): string | null => {
  const value = row?.[key]
  return typeof value === 'string' ? value : null
}

const readSafeInt = (row: SqlRow | undefined, key: string): number | null => {
  const value = row?.[key]
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

function columnNames(db: DatabaseSync, table: string): string[] {
  const names: string[] = []
  for (const row of db.prepare('PRAGMA table_info(' + table + ')').iterate()) {
    if (typeof row.name === 'string') names.push(row.name)
  }
  return names
}

function hasColumn(db: DatabaseSync, table: string, name: string): boolean {
  for (const row of db.prepare('PRAGMA table_info(' + table + ')').iterate()) {
    if (row.name === name) return true
  }
  return false
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
}

const agentConcurrencyStmts = new WeakMap<WorkDatabase, WorkStatement>()

export function readAgentConcurrency(db: WorkDatabase): number {
  let stmt = agentConcurrencyStmts.get(db)
  if (!stmt) {
    // A damaged 64-bit integer can exceed node:sqlite's safe JS integer range.
    stmt = db.prepare('SELECT CAST(maxConcurrentAgents AS REAL) AS value FROM settings')
    agentConcurrencyStmts.set(db, stmt)
  }
  const value = stmt.get()?.value
  const limits = DESKTOP.work.crossAgents
  return isValidAgentConcurrency(value, limits) ? value : limits.maxConcurrent
}

export function openDatabase(directory: string, { configurationOnly = false }: OpenDatabaseOptions = {}): OpenedWorkDatabase {
  if (!lstatSync(directory).isDirectory()) reject('工作目录不可用。')
  const data = join(directory, DESKTOP.files.workDirectory)
  const uid = process.platform === 'win32' ? undefined : process.getuid?.()
  if (process.platform === 'win32') requireWindowsPrivateDirectory(data, { create: true })
  else {
    mkdirSync(data, { recursive: true, mode: 0o700 })
    const folder = lstatSync(data)
    if (!folder.isDirectory() || uid === undefined || folder.uid !== uid || (folder.mode & 0o077)) reject('工作目录不可用。')
  }
  for (const name of [DESKTOP.files.workStore, DESKTOP.files.pluginLock]) {
    const path = join(data, name)
    if (process.platform === 'win32') {
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        if (lstatSync(path + suffix, { throwIfNoEntry: false })) requireWindowsPrivateFile(path + suffix)
      }
    } else {
      for (const suffix of name === DESKTOP.files.workStore ? ['', '-journal', '-wal', '-shm'] : ['']) {
        const target = path + suffix
        const stat = lstatSync(target, { throwIfNoEntry: false })
        if (!stat) continue
        if (!stat.isFile() || uid === undefined || stat.uid !== uid || stat.nlink !== 1) reject('工作记录不可用。')
        // Older SQLite builds created the database with the caller's umask.
        // Tighten only an owned, single-link file under the private directory.
        if (name === DESKTOP.files.workStore && !suffix && (stat.mode & 0o077)) {
          const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          try {
            const actual = fstatSync(fd)
            if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.nlink !== 1 || actual.uid !== stat.uid) reject('工作记录不可用。')
            fchmodSync(fd, 0o600)
          } finally { closeSync(fd) }
        }
      }
    }
  }
  // Only one work host can schedule turns against this database.
  const release: () => void = configurationOnly ? () => {} : acquireDesktopLock(data)
  let db: DatabaseSync | undefined
  let closed = false
  function close(): void {
    if (closed) return
    closed = true
    try { db?.close() } finally { release() }
  }
  function createTransaction(conn: DatabaseSync): TransactionFn {
    return function transaction<T>(action: () => T): T {
      conn.exec('BEGIN IMMEDIATE')
      try {
        conn.exec('UPDATE settings SET revision = revision + 1')
        const result = action()
        conn.exec('COMMIT')
        return result
      } catch (error) {
        if (conn.isTransaction) {
          try { conn.exec('ROLLBACK') } catch {}
        }
        throw error
      }
    }
  }
  try {
    const file = join(data, DESKTOP.files.workStore)
    if (!existsSync(file)) {
      try { closeSync(openSync(file, 'wx', 0o600)) }
      catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
    }
    const conn = new DatabaseSync(file)
    db = conn
    const transaction = createTransaction(conn)
    // Let short-lived readers finish before COMMIT needs an exclusive lock.
    // SQLite waits on the lock without replaying any transaction callbacks.
    conn.exec('PRAGMA busy_timeout = 1500')
    conn.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = OFF; PRAGMA secure_delete = ON; BEGIN IMMEDIATE')
    const version = readSafeInt(conn.prepare('PRAGMA user_version').get(), 'user_version')
    if (version === null || version > DESKTOP.work.schema || version < 0) reject('工作库版本不兼容。')
    if (version === 0) conn.exec(`
      CREATE TABLE project(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT UNIQUE NOT NULL,
        device TEXT NOT NULL, inode TEXT NOT NULL, UNIQUE(device, inode)
      ) STRICT;
      CREATE TABLE thread(
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        draft TEXT NOT NULL DEFAULT '', updatedAt TEXT NOT NULL
      ) STRICT;
    `)
    if (version < 2) conn.exec(`
      ALTER TABLE thread ADD COLUMN title TEXT NOT NULL DEFAULT '';
      ALTER TABLE thread ADD COLUMN sessionId TEXT;
      ALTER TABLE thread ADD COLUMN accountKey TEXT;
      ALTER TABLE thread ADD COLUMN model TEXT NOT NULL DEFAULT '';
      ALTER TABLE thread ADD COLUMN turnId TEXT;
      CREATE TABLE settings(revision INTEGER NOT NULL, noticeLevel TEXT NOT NULL) STRICT;
      INSERT INTO settings VALUES(0, 'off');
      CREATE TABLE turn(
        id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        inputId TEXT NOT NULL UNIQUE, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
        pid INTEGER, updatedAt TEXT NOT NULL
      ) STRICT;
      CREATE INDEX turn_lock ON turn(status,threadId);
      CREATE TABLE message(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, threadId TEXT NOT NULL,
        turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
        role TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL
      ) STRICT;
      CREATE INDEX timeline ON message(threadId,seq);
      CREATE INDEX by_turn ON message(turnId,role);
      CREATE TABLE pending(
        id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE, body TEXT NOT NULL
      ) STRICT;
    `)
    if (version < 4) {
      // Previous CLI session IDs belonged to private homes. They must never
      // select a session in the user's local CLI or trigger replay of old text.
      if (version >= 2) {
        const linked = conn.prepare(`SELECT t.id,t.turnId FROM thread t
          JOIN turn ON turn.id=t.turnId AND turn.threadId=t.id WHERE t.sessionId IS NOT NULL`).all()
        const note = conn.prepare(`INSERT INTO message(id,threadId,turnId,role,title,text,status)
          VALUES(?,?,?,'system','','工作台已改用本机 CLI 登录。旧消息仅供查看，下一条消息会开启新的 CLI 上下文。','')`)
        for (const row of linked) {
          const id = readString(row, 'id')
          const turnId = readString(row, 'turnId')
          if (id !== null && turnId !== null) note.run(randomUUID(), id, turnId)
        }
        conn.exec(`
          UPDATE thread SET sessionId=NULL,accountKey=NULL,model='';
          UPDATE turn SET error='上次未能连接执行器。再次发送会使用本机 CLI 登录。'
            WHERE status='failed' AND error IN (
              '执行器尚未登录或登录已失效，请在对应的隔离环境中登录。',
              '无法确认当前 Codex 账号与原线程一致，请使用原账号重新登录。',
              '无法验证或启动隔离执行器。'
            );
          DROP TABLE IF EXISTS retire;
        `)
      }
      if (version === 3) conn.exec('ALTER TABLE thread DROP COLUMN legacyProvider')
    }
    if (version < 5) conn.exec(`
      ALTER TABLE thread ADD COLUMN effort TEXT NOT NULL DEFAULT ''
        CHECK(effort='' OR (provider='codex' AND model!=''));
    `)
    if (version < 6) conn.exec(`
      ALTER TABLE turn ADD COLUMN provider TEXT;
      UPDATE turn SET provider=(SELECT provider FROM thread WHERE id=turn.threadId);
      CREATE TABLE providerSession(
        threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        sessionId TEXT NOT NULL, accountKey TEXT, seenSeq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(threadId,provider)
      ) STRICT;
      INSERT INTO providerSession(threadId,provider,sessionId,accountKey,seenSeq)
        SELECT id,provider,sessionId,accountKey,coalesce((SELECT max(seq) FROM message WHERE threadId=thread.id),0)
        FROM thread WHERE sessionId IS NOT NULL;
      ALTER TABLE thread DROP COLUMN sessionId;
      ALTER TABLE thread DROP COLUMN accountKey;
    `)
    // Pre-v7 CLI history contains the workbench's old tool restrictions. Start
    // clean on the next explicit send, retaining local history.
    if (version < 7) conn.exec("UPDATE providerSession SET sessionId='',seenSeq=0")
    // Pre-v8 steps may only have a title. Never infer historical tool output.
    if (version < 8) conn.exec(`
      CREATE TABLE IF NOT EXISTS stepInfo(
        messageId TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, summary TEXT NOT NULL, startedAt INTEGER NOT NULL,
        exitCode INTEGER, durationMs INTEGER
      ) STRICT;
    `)
    if (version < 9) conn.exec(`
      CREATE TABLE IF NOT EXISTS agentThread(
        messageId TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
        nativeTurnId TEXT, childId TEXT NOT NULL, revision INTEGER NOT NULL, observedAt TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agentItem(
        seq INTEGER PRIMARY KEY, messageId TEXT NOT NULL REFERENCES agentThread(messageId) ON DELETE CASCADE,
        itemKey TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(messageId,itemKey)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_timeline ON agentItem(messageId,seq);
    `)
    if (version < 10) conn.exec(`
      CREATE TABLE IF NOT EXISTS checkout(
        threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
        id TEXT UNIQUE NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('local','worktree')),
        branch TEXT NOT NULL, isRemote INTEGER NOT NULL, startFromOrigin INTEGER NOT NULL,
        path TEXT, device TEXT, inode TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS checkout_path ON checkout(path);
    `)
    // A missing directory alone must never authorize recreating a worktree.
    if (version < 11 && !hasColumn(conn, 'checkout', 'cleaned')) {
      conn.exec('ALTER TABLE checkout ADD COLUMN cleaned INTEGER NOT NULL DEFAULT 0 CHECK(cleaned IN (0,1))')
    }
    // Settlement is an explicit conversation choice, independent of a turn's outcome.
    if (version < 12 && !hasColumn(conn, 'thread', 'settledAt')) {
      conn.exec('ALTER TABLE thread ADD COLUMN settledAt TEXT')
    }
    if (version < 13) {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS followUp(
          seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL,
          threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
          turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
          text TEXT NOT NULL, savedDraft TEXT, state TEXT NOT NULL CHECK(state IN ('queued','steering','held','unconfirmed'))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS followUp_thread ON followUp(threadId,seq);
      `)
      if (!hasColumn(conn, 'settings', 'followUpMode')) {
        conn.exec("ALTER TABLE settings ADD COLUMN followUpMode TEXT NOT NULL DEFAULT 'steer'")
      }
    }
    if (version < 14) {
      // updatedAt changes during approvals. Old turns have no reliable start time.
      if (!hasColumn(conn, 'turn', 'startedAt')) {
        conn.exec('ALTER TABLE turn ADD COLUMN startedAt TEXT')
      }
      const columns = new Set(columnNames(conn, 'message'))
      if (!columns.has('steeredAt')) conn.exec('ALTER TABLE message ADD COLUMN steeredAt TEXT')
      if (!columns.has('phase')) conn.exec('ALTER TABLE message ADD COLUMN phase TEXT')
    }
    if (version < 15 && !hasColumn(conn, 'stepInfo', 'viewedImagePath')) {
      conn.exec('ALTER TABLE stepInfo ADD COLUMN viewedImagePath TEXT')
      // Before v15, only Codex imageView had a dedicated, path-only label.
      // Never grant external access based on general tool summaries or prose.
      const prior = conn.prepare(`SELECT s.messageId,s.summary FROM stepInfo s JOIN message m ON m.id=s.messageId
        JOIN turn t ON t.id=m.turnId WHERE t.provider='codex' AND s.kind='read' AND m.title='查看图片'`)
      const save = conn.prepare('UPDATE stepInfo SET viewedImagePath=? WHERE messageId=?')
      for (const row of prior.iterate()) {
        const messageId = readString(row, 'messageId')
        const path = viewedImagePath(row.summary, DESKTOP.work)
        if (messageId !== null && path) save.run(path, messageId)
      }
    }
    if (version < 16) {
      if (!hasColumn(conn, 'settings', 'providerRefreshSeconds')) {
        conn.exec('ALTER TABLE settings ADD COLUMN providerRefreshSeconds INTEGER NOT NULL DEFAULT 0')
      }
      for (const table of ['thread', 'turn']) {
        if (!hasColumn(conn, table, 'instanceId')) {
          conn.exec('ALTER TABLE ' + table + ' ADD COLUMN instanceId TEXT')
        }
      }
      // Keep the concrete driver constraints on turns/threads. A native session
      // belongs to one instance of that driver, even inside a shared account.
      conn.exec(`CREATE TABLE instanceSession(
        threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        provider TEXT NOT NULL, sessionId TEXT NOT NULL, accountKey TEXT, seenSeq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(threadId,provider)
      ) STRICT;
      INSERT INTO instanceSession SELECT threadId,provider,sessionId,accountKey,seenSeq FROM providerSession;
      DROP TABLE providerSession;
      ALTER TABLE instanceSession RENAME TO providerSession;
      CREATE TABLE IF NOT EXISTS workProvider(id TEXT PRIMARY KEY, config TEXT NOT NULL, secrets BLOB) STRICT;
      CREATE TABLE IF NOT EXISTS providerOverride(
        projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, provider TEXT NOT NULL,
        enabled INTEGER NOT NULL, PRIMARY KEY(projectId,provider)
      ) STRICT;`)
    }
    if (version < 17) conn.exec(`
      CREATE TABLE IF NOT EXISTS contextUsage(
        threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
        provider TEXT NOT NULL, model TEXT NOT NULL, used INTEGER NOT NULL, size INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS textGenerator(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, endpoint TEXT NOT NULL,
        secret BLOB, models TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS textTask(task TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL) STRICT;
    `)
    if (version < 19) conn.exec('CREATE TABLE IF NOT EXISTS usagePreferences(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL) STRICT')
    // The request boundary checks the current registry. A stored driver ID is history,
    // including IDs of plugins that are no longer installed. Remove the old closed list
    // while preserving rowids (timeline order), child references and secondary indexes.
    if (version > 0 && version < 23) {
      for (const table of ['thread', 'turn']) {
        const sql = readString(conn.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table), 'sql')
        if (sql === null) reject('工作库结构异常。')
        const indices = conn.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table)
        const expanded = sql.replace(/\s+CHECK\s*\(\s*provider\s+IN\s*\([^)]+\)\s*\)/i, '')
        if (expanded === sql) continue
        conn.exec(expanded.replace(/^CREATE TABLE [^(]+/, 'CREATE TABLE expanded'))
        const columns = columnNames(conn, table).join(',')
        conn.exec('INSERT INTO expanded(rowid,' + columns + ') SELECT rowid,* FROM ' + table)
        conn.exec('DROP TABLE ' + table + '; ALTER TABLE expanded RENAME TO ' + table)
        for (const index of indices) {
          const indexSql = readString(index, 'sql')
          if (indexSql !== null) conn.exec(indexSql)
        }
      }
      if (conn.prepare('PRAGMA foreign_key_check').get()) reject('工作库迁移后引用异常。')
    }
    if (version < 20) conn.exec(`
      CREATE TABLE IF NOT EXISTS threadFork(
        threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
        sourceThreadId TEXT NOT NULL, rootThreadId TEXT NOT NULL, turnId TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS forkHistory(
        threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
        PRIMARY KEY(threadId,turnId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inherited_turn ON forkHistory(turnId);
      CREATE TABLE IF NOT EXISTS nativeTurn(
        turnId TEXT PRIMARY KEY REFERENCES turn(id) ON DELETE CASCADE,
        sessionId TEXT NOT NULL, nativeId TEXT NOT NULL, accountKey TEXT, cwd TEXT NOT NULL
      ) STRICT;
    `)
    // Existing native sessions already have a model. Seed the local selection
    // so the first resume after upgrading does not configure it again.
    if (version < 21 && !hasColumn(conn, 'providerSession', 'appliedModel')) conn.exec(`
      ALTER TABLE providerSession ADD COLUMN appliedModel TEXT NOT NULL DEFAULT '';
      UPDATE providerSession SET appliedModel=t.model FROM thread t
      WHERE t.id=providerSession.threadId AND coalesce(t.instanceId,t.provider)=providerSession.provider
        AND providerSession.sessionId<>'';
    `)
    // Only a live adapter can suggest retrying a completed turn. Never infer status from stored prose.
    if (version < 23 && !hasColumn(conn, 'turn', 'retrySuggested')) {
      conn.exec('ALTER TABLE turn ADD COLUMN retrySuggested INTEGER NOT NULL DEFAULT 0')
    }
    if (version < 24) {
      // A thread's current picker cannot tell us which model produced a past reply.
      const columns = new Set(columnNames(conn, 'turn'))
      if (!columns.has('selectedModel')) conn.exec('ALTER TABLE turn ADD COLUMN selectedModel TEXT')
      if (!columns.has('forkHandoffFrom')) conn.exec('ALTER TABLE turn ADD COLUMN forkHandoffFrom TEXT')
    }
    if (version < 25) {
      const columns = new Set(columnNames(conn, 'project'))
      if (!columns.has('scratch')) conn.exec('ALTER TABLE project ADD COLUMN scratch INTEGER NOT NULL DEFAULT 0')
      if (!columns.has('pinned')) conn.exec('ALTER TABLE project ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
      conn.exec('CREATE UNIQUE INDEX IF NOT EXISTS one_scratch_project ON project(scratch) WHERE scratch=1')
    }
    if (version < 26 && !hasColumn(conn, 'stepInfo', 'appId')) {
      conn.exec('ALTER TABLE stepInfo ADD COLUMN appId TEXT')
    }
    if (version < 27) {
      // A delayed draft must never resolve to a different issue after deletion.
      conn.exec(`
        CREATE TABLE IF NOT EXISTS issue(
          id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, createdAt TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS issueThread(
          threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
          issueId INTEGER NOT NULL REFERENCES issue(id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX IF NOT EXISTS issue_threads ON issueThread(issueId);
        CREATE TABLE IF NOT EXISTS issueNote(
          id INTEGER PRIMARY KEY AUTOINCREMENT, issueId INTEGER NOT NULL REFERENCES issue(id) ON DELETE CASCADE,
          threadId TEXT REFERENCES thread(id) ON DELETE SET NULL,
          messageId TEXT REFERENCES message(id) ON DELETE SET NULL,
          kind TEXT NOT NULL CHECK(kind IN ('answer','selection')), text TEXT NOT NULL, createdAt TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS issue_notes ON issueNote(issueId, id);
        CREATE INDEX IF NOT EXISTS issue_source_thread ON issueNote(threadId);
        CREATE INDEX IF NOT EXISTS issue_source_message ON issueNote(messageId);
      `)
    }
    // Older queues stored the body alongside the draft. The draft itself
    // already carries the stable issue ID, including for retries and steers.
    if (version < 29) {
      for (const table of ['turn', 'followUp']) {
        if (hasColumn(conn, table, 'issueSnapshot')) {
          conn.exec('ALTER TABLE ' + table + ' DROP COLUMN issueSnapshot')
        }
      }
    }
    // Only new completions should light up the inbox after an upgrade.
    if (version < 28 && !hasColumn(conn, 'thread', 'unread')) {
      conn.exec('ALTER TABLE thread ADD COLUMN unread INTEGER NOT NULL DEFAULT 0')
    }
    if (version < 29 && !hasColumn(conn, 'issueNote', 'visuals')) {
      conn.exec('ALTER TABLE issueNote ADD COLUMN visuals TEXT')
      // Recover only whole answers whose original messages still exist.
      const update = conn.prepare('UPDATE issueNote SET visuals=? WHERE id=?')
      const answers = conn.prepare("SELECT id,messageId FROM issueNote WHERE kind='answer' AND messageId IS NOT NULL")
      for (const note of answers.all()) {
        const id = readSafeInt(note, 'id')
        const messageId = readString(note, 'messageId')
        if (id === null || messageId === null) continue
        const visuals = issueVisuals(conn, messageId)
        if (visuals) update.run(JSON.stringify(visuals), id)
      }
    }
    if (version < 30 && !hasColumn(conn, 'agentThread', 'nativeSessionId')) {
      conn.exec('ALTER TABLE agentThread ADD COLUMN nativeSessionId TEXT')
    }
    if (version < 31 && !hasColumn(conn, 'settings', 'useMemories')) {
      conn.exec('ALTER TABLE settings ADD COLUMN useMemories INTEGER NOT NULL DEFAULT 1 CHECK(useMemories IN (0,1))')
    }
    if (version < 32) {
      const agentThreadColumns = new Set(columnNames(conn, 'agentThread'))
      if (!agentThreadColumns.has('instanceId')) conn.exec("ALTER TABLE agentThread ADD COLUMN instanceId TEXT NOT NULL DEFAULT ''")
      if (!agentThreadColumns.has('model')) conn.exec("ALTER TABLE agentThread ADD COLUMN model TEXT NOT NULL DEFAULT ''")
      if (!hasColumn(conn, 'turn', 'selectedEffort')) {
        conn.exec('ALTER TABLE turn ADD COLUMN selectedEffort TEXT')
      }
      conn.exec(`CREATE TABLE IF NOT EXISTS agentRole(
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        providerId TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        effort TEXT NOT NULL DEFAULT '',
        whenToUse TEXT NOT NULL DEFAULT '',
        locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)),
        updatedAt TEXT NOT NULL
      ) STRICT`)
      const insertRole = conn.prepare('INSERT OR IGNORE INTO agentRole(id,title,whenToUse,updatedAt) VALUES(?,?,?,?)')
      const timestamp = now()
      for (const role of defaultAgentRoles) insertRole.run(role.id, role.title, role.whenToUse, timestamp)
    }
    if (version < 33 && hasColumn(conn, 'agentRole', 'locked')) {
      conn.exec('ALTER TABLE agentRole DROP COLUMN locked')
    }
    if (version < 36 && !hasColumn(conn, 'agentThread', 'roleId')) {
      conn.exec('ALTER TABLE agentThread ADD COLUMN roleId TEXT')
    }
    // Refresh on every open so deleting an owning thread always fences
    // inherited fork history before transferring ownership.
    conn.exec(`DROP TRIGGER IF EXISTS temp.retain_fork_history;
      CREATE TEMP TRIGGER retain_fork_history BEFORE DELETE ON thread
      WHEN EXISTS(SELECT 1 FROM turn t JOIN forkHistory h ON h.turnId=t.id WHERE t.threadId=OLD.id)
      BEGIN
        UPDATE turn SET threadId=(SELECT threadId FROM forkHistory WHERE turnId=turn.id LIMIT 1)
          WHERE threadId=OLD.id AND EXISTS(SELECT 1 FROM forkHistory WHERE turnId=turn.id);
        UPDATE message SET threadId=(SELECT threadId FROM turn WHERE id=message.turnId)
          WHERE threadId=OLD.id AND EXISTS(SELECT 1 FROM forkHistory WHERE turnId=message.turnId);
        DELETE FROM forkHistory WHERE (threadId,turnId) IN (SELECT threadId,id FROM turn);
      END;
    `)
    if (version < 40 && !hasColumn(conn, 'thread', 'agyPermission')) {
      conn.exec("ALTER TABLE thread ADD COLUMN agyPermission TEXT NOT NULL DEFAULT 'full' CHECK(agyPermission IN ('full','ask'))")
    }
    // Enrol only new owner messages. Never retroactively process pre-upgrade conversations.
    if (version < 41) conn.exec(`
      CREATE TABLE IF NOT EXISTS episodeStream(
        id TEXT PRIMARY KEY, threadId TEXT UNIQUE REFERENCES thread(id) ON DELETE SET NULL,
        count INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS episodeInput(
        messageId TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
        stream TEXT NOT NULL REFERENCES episodeStream(id) ON DELETE CASCADE
      ) STRICT;
    `)
    if (version < 42) {
      // v41 kept the old generation switch on upgraded databases but ignored it.
      // Honor either opt-out once, then leave subsequent single-switch choices alone.
      if (hasColumn(conn, 'settings', 'generateMemories')) {
        conn.exec('UPDATE settings SET useMemories=0 WHERE generateMemories=0')
      }
      // Entries predating the unified opt-out were never eligible for replay.
      if (version === 41) conn.exec('DELETE FROM episodeInput')
    }
    if (version === 42) {
      // Keep the enrolled queue. v42 also kept quote-only references for
      // drivers without a helper, which were never queued for extraction.
      conn.exec(`
        DELETE FROM episodeInput WHERE generation IS NULL;
        ALTER TABLE episodeInput DROP COLUMN generation;
        ALTER TABLE episodeInput DROP COLUMN model;
      `)
    }
    if (version < 44) {
      // Freeze the optional history range once. Upgrading never queues a message.
      if (!hasColumn(conn, 'thread', 'memoryHistoryThrough')) {
        conn.exec('ALTER TABLE thread ADD COLUMN memoryHistoryThrough INTEGER')
      }
      if (!hasColumn(conn, 'episodeStream', 'failureReason')) {
        conn.exec('ALTER TABLE episodeStream ADD COLUMN failureReason TEXT')
      }
      const modeFilter = hasColumn(conn, 'thread', 'memoryMode') ? "memoryMode='enabled' AND " : ''
      conn.exec(`UPDATE thread SET memoryHistoryThrough=(
        SELECT max(m.seq) FROM message m JOIN turn t ON t.id=m.turnId
        WHERE m.threadId=thread.id AND t.threadId=thread.id AND t.status='completed' AND t.retrySuggested=0
          AND (m.role='user' OR (m.role='assistant' AND coalesce(m.phase,'') IN ('','final_answer')))
      ) WHERE ${modeFilter}NOT EXISTS(SELECT 1 FROM episodeStream s WHERE s.threadId=thread.id)`)
    }
    if (version < 46) {
      conn.exec(`CREATE TABLE IF NOT EXISTS turnContext(
        turnId TEXT PRIMARY KEY REFERENCES turn(id) ON DELETE CASCADE, projectId TEXT NOT NULL,
        residentChars INTEGER NOT NULL DEFAULT 0, memoryToolChars INTEGER NOT NULL DEFAULT 0,
        workbenchChars INTEGER NOT NULL DEFAULT 0, otherChars INTEGER NOT NULL DEFAULT 0
      ) STRICT;`)
      if (!hasColumn(conn, 'settings', 'settledRetentionDays')) {
        const { defaultDays, disabledValue, minDays, maxDays } = DESKTOP.work.settledRetention
        conn.exec(`ALTER TABLE settings ADD COLUMN settledRetentionDays INTEGER NOT NULL DEFAULT ${defaultDays}
          CHECK(settledRetentionDays=${disabledValue} OR settledRetentionDays BETWEEN ${minDays} AND ${maxDays})`)
      }
    }
    // Task Hub (work.tasks) is retired. Drop its tables in dependency order on
    // upgraded databases; SQLite drops attached indexes automatically and
    // secure_delete zeroes freed pages without rewriting the whole database.
    if (version > 0 && version < 47) {
      conn.exec(`
        DROP TABLE IF EXISTS projectTaskCommentSync;
        DROP TABLE IF EXISTS workTaskComment;
        DROP TABLE IF EXISTS workTask;
        DROP TABLE IF EXISTS projectTaskConfig;
      `)
      if (conn.prepare('PRAGMA foreign_key_check').get()) reject('工作库迁移后引用异常。')
    }
    // Per-thread memory disablement is retired. Clear any stale disabled-period
    // history authorization and queued inputs before dropping the column so
    // upgrading never retroactively processes previously disabled chats or
    // restores detached streams.
    if (version > 0 && version < 48 && hasColumn(conn, 'thread', 'memoryMode')) {
      conn.exec(`
        UPDATE thread SET memoryHistoryThrough=NULL WHERE memoryMode='disabled' AND memoryHistoryThrough IS NOT NULL;
        DELETE FROM episodeInput WHERE stream IN (
          SELECT s.id FROM episodeStream s JOIN thread t ON t.id=s.threadId WHERE t.memoryMode='disabled'
        );
        ALTER TABLE thread DROP COLUMN memoryMode;
      `)
      if (conn.prepare('PRAGMA foreign_key_check').get()) reject('工作库迁移后引用异常。')
    }
    // Pre-v49 rows have no trustworthy origin record. Default them to 'unknown'
    // so upgrading never retroactively triggers proactive companion reports.
    if (version < 49) {
      if (!hasColumn(conn, 'turn', 'source')) {
        conn.exec("ALTER TABLE turn ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown' CHECK(source IN ('workbench','companion','unknown'))")
      }
      if (!hasColumn(conn, 'followUp', 'source')) {
        conn.exec("ALTER TABLE followUp ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown' CHECK(source IN ('workbench','companion','unknown'))")
      }
    }
    // Additive v50 tables for companion-initiated session settlement idempotency
    // and persistent audit. Deliberately omit foreign-key cascades on threadId so
    // audit rows survive later physical cleanup by settled-retention.
    if (version < 50) {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS sessionSettleExecution(
          executionKey TEXT PRIMARY KEY,
          previewId TEXT NOT NULL UNIQUE,
          requestHash TEXT NOT NULL,
          actorKind TEXT NOT NULL CHECK(actorKind IN ('companion')),
          actorSessionId TEXT NOT NULL,
          actorEpoch TEXT NOT NULL,
          actorMessageId TEXT NOT NULL,
          actorItemId TEXT NOT NULL,
          rule TEXT NOT NULL CHECK(rule IN ('explicit_refs','inactive_days')),
          thresholdDays INTEGER,
          retentionDays INTEGER NOT NULL,
          executedAt TEXT NOT NULL,
          resultJson TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sessionSettleAudit(
          id TEXT PRIMARY KEY,
          executionKey TEXT NOT NULL REFERENCES sessionSettleExecution(executionKey) ON DELETE CASCADE,
          previewId TEXT NOT NULL,
          threadId TEXT NOT NULL,
          projectId TEXT NOT NULL,
          actorKind TEXT NOT NULL CHECK(actorKind IN ('companion')),
          actorSessionId TEXT NOT NULL,
          actorEpoch TEXT NOT NULL,
          actorMessageId TEXT NOT NULL,
          actorItemId TEXT NOT NULL,
          rule TEXT NOT NULL CHECK(rule IN ('explicit_refs','inactive_days')),
          thresholdDays INTEGER,
          retentionDays INTEGER NOT NULL,
          settledAt TEXT NOT NULL,
          UNIQUE(executionKey, threadId)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS session_settle_audit_thread ON sessionSettleAudit(threadId, settledAt);
      `)
    }
    if (version < 51) {
      // Keep legacy generator keys and encryption AAD intact. The public
      // namespace prevents collisions with CLI instances and imported vendors.
      conn.exec(`
        CREATE TABLE IF NOT EXISTS modelApi(
          id TEXT PRIMARY KEY REFERENCES textGenerator(id) ON DELETE CASCADE,
          config TEXT NOT NULL, legacyId TEXT UNIQUE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS modelChoice(scope TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS modelReconfirm(
          scope TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(scope,target)
        ) STRICT;
        INSERT OR IGNORE INTO modelApi(id,config) SELECT id,'{}' FROM textGenerator;
        UPDATE textTask SET provider='api.'||provider WHERE provider IN (SELECT id FROM textGenerator)
          AND provider NOT LIKE 'api.%';
      `)
    }
    // 收尾后即使手动恢复，也必须由主人重新选择定时任务目标。
    if (version < 52 && !hasColumn(conn, 'thread', 'scheduleGeneration')) {
      conn.exec('ALTER TABLE thread ADD COLUMN scheduleGeneration INTEGER NOT NULL DEFAULT 0')
    }
    if (version < 53 && !hasColumn(conn, 'settings', 'maxConcurrentAgents')) {
      const { minConcurrent, maxConcurrent } = DESKTOP.work.crossAgents
      conn.exec(`ALTER TABLE settings ADD COLUMN maxConcurrentAgents INTEGER NOT NULL DEFAULT ${maxConcurrent}
        CHECK(maxConcurrentAgents BETWEEN ${minConcurrent} AND ${maxConcurrent})`)
    }
    if (version < 54) {
      if (!hasColumn(conn, 'agentRole', 'avatarId')) {
        conn.exec("ALTER TABLE agentRole ADD COLUMN avatarId TEXT NOT NULL DEFAULT ''")
      }
      if (!hasColumn(conn, 'agentThread', 'avatar')) {
        conn.exec("ALTER TABLE agentThread ADD COLUMN avatar TEXT NOT NULL DEFAULT ''")
      }
      conn.exec("CREATE INDEX IF NOT EXISTS message_agent_timeline ON message(threadId, seq) WHERE role='agent'")
    }
    if (version < 55 && !hasColumn(conn, 'stepInfo', 'detailZstd')) {
      conn.exec('ALTER TABLE stepInfo ADD COLUMN detailZstd BLOB')
    }
    if (version < 56) {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS spell(
          id TEXT PRIMARY KEY,
          cmd TEXT NOT NULL,
          hint TEXT NOT NULL,
          body TEXT NOT NULL,
          category TEXT NOT NULL CHECK(category IN ('debug','refactor','guard','ship','spark')),
          revision INTEGER NOT NULL CHECK(revision > 0),
          uses INTEGER NOT NULL DEFAULT 0 CHECK(uses >= 0),
          deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS spell_active_cmd ON spell(cmd) WHERE deleted=0;
        CREATE INDEX IF NOT EXISTS spell_active_order ON spell(deleted, revision DESC);
      `)
      if (!hasColumn(conn, 'turn', 'spellBody')) {
        conn.exec('ALTER TABLE turn ADD COLUMN spellBody TEXT')
      }
      if (!hasColumn(conn, 'followUp', 'spellBody')) {
        conn.exec('ALTER TABLE followUp ADD COLUMN spellBody TEXT')
      }
    }
    if (version < 58) {
      // Older stores have no monitoring ledger. Only the v57 gap layout needs a data copy.
      const legacyGap = hasColumn(conn, 'observabilityGap', 'gapId')
      if (legacyGap) conn.exec(`
        CREATE TEMP TABLE observabilityGapLegacy AS SELECT * FROM observabilityGap;
        DROP TABLE observabilityGap;
      `)
      conn.exec(`
        CREATE TABLE IF NOT EXISTS contextObservation(
          eventId TEXT PRIMARY KEY,
          scope TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          streamId TEXT NOT NULL,
          seq INTEGER NOT NULL,
          occurredAt TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type='context.injected'),
          eventVersion INTEGER NOT NULL CHECK(eventVersion=1),
          turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
          residentChars INTEGER NOT NULL CHECK(residentChars >= 0),
          memoryToolChars INTEGER NOT NULL CHECK(memoryToolChars >= 0),
          workbenchChars INTEGER NOT NULL CHECK(workbenchChars >= 0),
          otherChars INTEGER NOT NULL CHECK(otherChars >= 0)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS context_observation_stream_seq ON contextObservation(streamId, seq);
        CREATE TABLE IF NOT EXISTS contextObservationStream(
          streamId TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK(status IN ('open','closed','unknown')),
          openedAt TEXT NOT NULL,
          closedAt TEXT,
          lastSeq INTEGER NOT NULL DEFAULT 0 CHECK(lastSeq >= 0)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS context_observation_scope_turn ON contextObservation(scope,turnId);
        CREATE TABLE IF NOT EXISTS contextObservationConflict(
          id TEXT PRIMARY KEY, eventId TEXT NOT NULL, scope TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          reason TEXT NOT NULL CHECK(reason IN ('payload-conflict','sequence-conflict')), detectedAt TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS contextObservationUnknownGap(
          id TEXT PRIMARY KEY, streamId TEXT NOT NULL REFERENCES contextObservationStream(streamId) ON DELETE CASCADE,
          scope TEXT REFERENCES project(id) ON DELETE CASCADE, detectedAt TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS observabilityGap(
          id TEXT PRIMARY KEY, scope TEXT REFERENCES project(id) ON DELETE CASCADE,
          streamId TEXT NOT NULL, firstSeq INTEGER NOT NULL, lastSeq INTEGER NOT NULL,
          eventCount INTEGER NOT NULL CHECK(eventCount > 0), discontinuous INTEGER NOT NULL CHECK(discontinuous IN (0,1)),
          reason TEXT NOT NULL CHECK(reason IN ('overflow','write-failed','close-timeout')), recordedAt TEXT NOT NULL
        ) STRICT;
      `)
      if (legacyGap) conn.exec(`
        INSERT INTO observabilityGap(id,scope,streamId,firstSeq,lastSeq,eventCount,discontinuous,reason,recordedAt)
          SELECT gapId,scope,streamId,firstSeq,lastSeq,eventCount,0,reason,recordedAt FROM temp.observabilityGapLegacy;
        DROP TABLE temp.observabilityGapLegacy;
        INSERT OR IGNORE INTO contextObservationStream(streamId,status,openedAt,closedAt,lastSeq)
          SELECT streamId,'unknown',min(occurredAt),NULL,max(seq) FROM (
            SELECT streamId,occurredAt,seq FROM contextObservation
            UNION ALL SELECT streamId,recordedAt,lastSeq FROM observabilityGap
          ) GROUP BY streamId;
        INSERT OR IGNORE INTO contextObservationUnknownGap(id,streamId,scope,detectedAt)
          SELECT streamId||':'||scope,streamId,scope,'' FROM (
            SELECT streamId,scope FROM contextObservation
            UNION SELECT streamId,scope FROM observabilityGap WHERE scope IS NOT NULL
          );
      `)
    }
    if (version < 59) conn.exec(`
      CREATE TABLE IF NOT EXISTS taskAnalysis(
        taskId TEXT PRIMARY KEY REFERENCES turn(id) ON DELETE CASCADE,
        projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        sessionId TEXT,
        turns INTEGER NOT NULL CHECK(turns > 0),
        updatedAt TEXT NOT NULL,
        relation TEXT NOT NULL CHECK(relation IN ('new','continue','refine','review','rework','unknown'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_analysis_recent ON taskAnalysis(updatedAt DESC);
      CREATE TABLE IF NOT EXISTS taskAnalysisInput(
        inputId TEXT PRIMARY KEY,
        taskId TEXT NOT NULL REFERENCES taskAnalysis(taskId) ON DELETE CASCADE,
        turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
        waitStartedAt TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_analysis_input_turn ON taskAnalysisInput(turnId);
      CREATE INDEX IF NOT EXISTS task_analysis_input_task ON taskAnalysisInput(taskId,turnId);
      CREATE TRIGGER IF NOT EXISTS task_analysis_thread_delete AFTER DELETE ON thread BEGIN
        DELETE FROM taskAnalysis WHERE threadId=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS task_analysis_project_delete AFTER DELETE ON project BEGIN
        DELETE FROM taskAnalysis WHERE projectId=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS task_analysis_task_delete AFTER DELETE ON taskAnalysis BEGIN
        DELETE FROM taskAnalysisInput WHERE taskId=OLD.taskId;
      END;
      CREATE TRIGGER IF NOT EXISTS task_analysis_turn_delete AFTER DELETE ON turn BEGIN
        DELETE FROM taskAnalysisInput WHERE turnId=OLD.id;
      END;
    `)
    if (version < 60 && hasTable(conn, 'observabilityGap') && !hasColumn(conn, 'observabilityGap', 'turnId')) {
      conn.exec('ALTER TABLE observabilityGap ADD COLUMN turnId TEXT REFERENCES turn(id) ON DELETE SET NULL')
    }
    if (version < 60 && hasTable(conn, 'taskAnalysisInput') && !hasColumn(conn, 'taskAnalysisInput', 'isRetry')) {
      conn.exec('ALTER TABLE taskAnalysisInput ADD COLUMN isRetry INTEGER CHECK(isRetry IN (0,1))')
    }
    if (hasTable(conn, 'agentThread') && !hasColumn(conn, 'agentThread', 'observedAt')) {
      conn.exec('ALTER TABLE agentThread ADD COLUMN observedAt TEXT')
    }
    if (hasTable(conn, 'taskAnalysisInput') && !hasColumn(conn, 'taskAnalysisInput', 'waitStartedAt')) {
      conn.exec('ALTER TABLE taskAnalysisInput ADD COLUMN waitStartedAt TEXT')
    }
    if (version < 61) conn.exec(`
      CREATE TABLE IF NOT EXISTS monitorTurnAggregate(
        turnId TEXT PRIMARY KEY REFERENCES turn(id) ON DELETE CASCADE,
        data TEXT NOT NULL CHECK(length(data) <= ${DESKTOP.work.monitor.maxAggregateBytes})
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_message_before_insert BEFORE INSERT ON message BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId=(SELECT turnId FROM message WHERE id=NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_message_insert AFTER INSERT ON message BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId=NEW.turnId;
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_message_update AFTER UPDATE ON message BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId IN (OLD.turnId,NEW.turnId);
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_message_delete AFTER DELETE ON message BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId=OLD.turnId;
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_step_insert AFTER INSERT ON stepInfo BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId=(SELECT turnId FROM message WHERE id=NEW.messageId);
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_step_update AFTER UPDATE ON stepInfo BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId IN (SELECT turnId FROM message WHERE id IN (OLD.messageId,NEW.messageId));
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_step_delete AFTER DELETE ON stepInfo BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId=(SELECT turnId FROM message WHERE id=OLD.messageId);
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_turn_update AFTER UPDATE ON turn BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId IN (OLD.id,NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS monitor_aggregate_turn_delete AFTER DELETE ON turn BEGIN
        DELETE FROM monitorTurnAggregate WHERE turnId=OLD.id;
      END;
    `)
    if (version < 62) conn.exec(`
      CREATE TABLE IF NOT EXISTS monitorTimeAggregate(
        projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        zone TEXT NOT NULL,
        hourStart INTEGER NOT NULL,
        dayKey TEXT NOT NULL,
        data TEXT CHECK(data IS NULL OR length(data) <= ${DESKTOP.work.monitor.maxAggregateBytes}),
        turns INTEGER NOT NULL CHECK(turns >= 0),
        skillTurns INTEGER NOT NULL CHECK(skillTurns >= 0 AND skillTurns <= turns),
        PRIMARY KEY(projectId,zone,hourStart)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS monitorTimeAggregateTurn(
        turnId TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        zone TEXT NOT NULL,
        hourStart INTEGER,
        hasAggregate INTEGER NOT NULL CHECK(hasAggregate IN (0,1))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS monitor_time_turn_bucket ON monitorTimeAggregateTurn(projectId,zone,hourStart);
      CREATE TABLE IF NOT EXISTS monitorTimeAggregateProject(
        projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        zone TEXT NOT NULL,
        PRIMARY KEY(projectId,zone)
      ) STRICT;
    `)
    if (version < 63 && hasTable(conn, 'monitorTimeAggregate') && !hasColumn(conn, 'monitorTimeAggregate', 'dayKey')) {
      conn.exec("ALTER TABLE monitorTimeAggregate ADD COLUMN dayKey TEXT NOT NULL DEFAULT ''")
    }
    if (version < 63 && hasTable(conn, 'monitorTimeAggregate')) {
      conn.exec('CREATE INDEX IF NOT EXISTS monitor_time_day ON monitorTimeAggregate(projectId,zone,dayKey)')
    }
    if (version < 63) conn.exec(`
      CREATE TABLE IF NOT EXISTS monitorTimeAggregateState(
        id INTEGER PRIMARY KEY CHECK(id=1), zone TEXT NOT NULL
      ) STRICT;
      DROP TRIGGER IF EXISTS monitor_bucket_turn_insert;
      DROP TRIGGER IF EXISTS monitor_bucket_turn_update;
      DROP TRIGGER IF EXISTS monitor_bucket_turn_delete;
      DROP TRIGGER IF EXISTS monitor_bucket_thread_update;
      DROP TRIGGER IF EXISTS monitor_bucket_message_insert;
      DROP TRIGGER IF EXISTS monitor_bucket_message_update;
      DROP TRIGGER IF EXISTS monitor_bucket_message_delete;
      DROP TRIGGER IF EXISTS monitor_bucket_step_insert;
      DROP TRIGGER IF EXISTS monitor_bucket_step_update;
      DROP TRIGGER IF EXISTS monitor_bucket_step_delete;
      DROP TRIGGER IF EXISTS monitor_bucket_member_invalidate;
      DROP TRIGGER IF EXISTS monitor_bucket_thread_project_update;
      DELETE FROM monitorTimeAggregate;
      DELETE FROM monitorTimeAggregateTurn;
      DELETE FROM monitorTimeAggregateProject;
      DELETE FROM monitorTimeAggregateState;
      CREATE TRIGGER monitor_bucket_member_invalidate AFTER DELETE ON monitorTurnAggregate BEGIN
        DELETE FROM monitorTimeAggregate WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
          AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
          AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId);
        DELETE FROM monitorTimeAggregateTurn WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
          AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId)
          AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId);
        DELETE FROM monitorTimeAggregateTurn WHERE turnId=OLD.turnId;
      END;
      CREATE TRIGGER monitor_bucket_turn_delete BEFORE DELETE ON turn BEGIN
        DELETE FROM monitorTimeAggregate WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
          AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
          AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.id);
        DELETE FROM monitorTimeAggregateTurn WHERE projectId=(SELECT projectId FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
          AND zone=(SELECT zone FROM monitorTimeAggregateTurn WHERE turnId=OLD.id)
          AND hourStart=(SELECT hourStart FROM monitorTimeAggregateTurn WHERE turnId=OLD.id);
        DELETE FROM monitorTimeAggregateTurn WHERE turnId=OLD.id;
      END;
      CREATE TRIGGER monitor_bucket_thread_project_update AFTER UPDATE OF projectId ON thread BEGIN
        DELETE FROM monitorTimeAggregate WHERE projectId=OLD.projectId AND (zone,hourStart) IN (
          SELECT m.zone,m.hourStart FROM monitorTimeAggregateTurn m JOIN turn t ON t.id=m.turnId
          WHERE t.threadId=NEW.id AND m.projectId=OLD.projectId AND m.hourStart IS NOT NULL
        );
        DELETE FROM monitorTimeAggregateTurn WHERE projectId=OLD.projectId AND (zone,hourStart) IN (
          SELECT m.zone,m.hourStart FROM monitorTimeAggregateTurn m JOIN turn t ON t.id=m.turnId
          WHERE t.threadId=NEW.id AND m.projectId=OLD.projectId AND m.hourStart IS NOT NULL
        );
      END;
    `)
    if (version < 64) conn.exec(`
      CREATE TABLE IF NOT EXISTS taskAnalysisProgress(
        threadId TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
        baselineSeq INTEGER NOT NULL DEFAULT 0 CHECK(baselineSeq >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS taskAnalysisPending(
        inputId TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        turnId TEXT NOT NULL REFERENCES turn(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL CHECK(seq > 0),
        sessionId TEXT,
        retryOfTurnId TEXT,
        waitStartedAt TEXT,
        settledAt INTEGER,
        due INTEGER NOT NULL DEFAULT 0 CHECK(due IN (0,1)),
        processed INTEGER NOT NULL DEFAULT 0 CHECK(processed IN (0,1)),
        UNIQUE(threadId,seq)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_analysis_pending_batch ON taskAnalysisPending(threadId,settledAt,seq);
      CREATE INDEX IF NOT EXISTS task_analysis_pending_turn ON taskAnalysisPending(turnId);
    `)
    if (version < DESKTOP.work.schema) conn.exec(`PRAGMA user_version = ${DESKTOP.work.schema}`)
    // A companion configuration write shares SQLite transactions only. Never
    // acquire the scheduler lock, recover live turns or initialize a workspace.
    if (configurationOnly) {
      conn.exec('COMMIT; PRAGMA foreign_keys = ON')
      return { db: conn, close, transaction }
    }
    // Crash recovery is a view-only transition. Replaying a prompt or old approval is unsafe.
    conn.exec(`
      DELETE FROM modelReconfirm WHERE scope='account';
      CREATE INDEX IF NOT EXISTS turn_thread ON turn(threadId);
      CREATE INDEX IF NOT EXISTS episode_input_stream ON episodeInput(stream);
      -- Accepted turns restore the thread. Repair any stale marker before
      -- recovery changes an interrupted turn to an idle status.
      UPDATE thread SET settledAt=NULL WHERE settledAt IS NOT NULL
        AND id IN (SELECT threadId FROM turn WHERE status IN ${locked});
      UPDATE turn SET status='unknown',error='连接已中断，上次执行结果未知。'
        WHERE status IN ('starting','running','waiting','cancelling');
      UPDATE turn SET status='cancelled',error='执行器已断开，后台任务未恢复。' WHERE status='background';
      DELETE FROM episodeInput WHERE messageId IN (
        SELECT i.messageId FROM episodeInput i JOIN message m ON m.id=i.messageId
        JOIN turn t ON t.id=m.turnId WHERE t.status!='completed' OR t.retrySuggested=1
      );
      UPDATE message SET status='failed' WHERE status='running';
      DELETE FROM pending;
      UPDATE followUp SET state='unconfirmed' WHERE state='steering';
      UPDATE followUp SET state='held' WHERE state='queued';
      UPDATE settings SET revision = revision + 1;
      COMMIT;
      PRAGMA foreign_keys = ON;
    `)
    return { db: conn, close, transaction }
  } catch (error) { close(); throw error }
}
