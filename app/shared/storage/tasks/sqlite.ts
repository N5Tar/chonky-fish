import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { VERSIONS } from '../../../../core/contracts/spec.ts'
import type {
  CreateTaskResult,
  RecordCancelIntentResult,
  TaskEvent,
  TaskOperationInput,
  TaskOperationRecord,
  TaskOwner,
  TaskPatch,
  TaskRecord,
  TaskRepository,
} from '../../../../core/modules/tasks/service.ts'

export type DatabaseSyncConstructor = new (path: string) => DatabaseSync

export interface CreateTaskRepositoryOptions {
  dbPath: string
  DatabaseSync: DatabaseSyncConstructor
  now?: () => number
}

export interface SqliteTaskRepository extends Required<Pick<
  TaskRepository,
  | 'namespaceId'
  | 'createTask'
  | 'getTask'
  | 'getOperation'
  | 'recordCancelIntent'
  | 'updateTask'
  | 'listTasks'
  | 'listAllTasks'
  | 'readEvents'
  | 'getPendingEvents'
  | 'markEventDelivered'
  | 'close'
>> {
  recordOperation: (operation: TaskOperationInput) => boolean
}

type SqlRow = Record<string, SQLOutputValue>

interface StartOpIdentity {
  id: string
  taskId: string
  kind: string
  owner: TaskOwner
  commandDigest: unknown
}

const SCHEMA_VERSION = VERSIONS.tasks
const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled'])
const CANONICAL_INT_RE = /^-?(?:0|[1-9]\d*)$/
const json = (value: unknown): string => JSON.stringify(value ?? null)
const hasEnumerable = (object: object, key: string): boolean => Object.prototype.propertyIsEnumerable.call(object, key)
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameOwner = (a: TaskOwner | null | undefined, b: TaskOwner | null | undefined): boolean =>
  a?.namespaceId === b?.namespaceId && a?.conversationId === b?.conversationId
const sqlInput = (value: unknown): SQLInputValue =>
  value === null || value === undefined ? null
    : typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' ? value
      : String(value)

const isMatchingStartOp = (task: Record<string, unknown>, digest: unknown, startOp: StartOpIdentity): boolean => (
  typeof digest === 'string'
  && digest.isWellFormed()
  && startOp.kind === 'start'
  && startOp.id === task.operationId
  && startOp.taskId === task.id
  && sameOwner(startOp.owner, isRecord(task.owner) ? { namespaceId: String(task.owner.namespaceId), conversationId: String(task.owner.conversationId) } : null)
  && typeof startOp.commandDigest === 'string'
  && startOp.commandDigest === digest
)

const START_JOIN_ON = "o.id = t.operation_id AND o.task_id = t.id AND o.kind = 'start' AND o.owner_namespace = t.owner_namespace AND o.owner_conversation = t.owner_conversation"
const TASK_READ_COLS = 't.payload_json, t.command_digest_elided, o.command_digest AS start_command_digest'
const TASK_READ_FROM = `FROM tasks t LEFT JOIN task_operations o ON t.command_digest_elided = 1 AND ${START_JOIN_ON}`
const TASK_WRITE_FROM = `FROM tasks t LEFT JOIN task_operations o ON ${START_JOIN_ON}`

function encodeTask(task: unknown, startOp: StartOpIdentity | null): { payload: string; elided: 0 | 1 } {
  if (!isRecord(task) || typeof task.toJSON === 'function' || !hasEnumerable(task, 'commandDigest') || !startOp) {
    return { payload: json(task), elided: 0 }
  }
  const { commandDigest, ...rest } = task
  return isMatchingStartOp(task, commandDigest, startOp)
    ? { payload: json(rest), elided: 1 }
    : { payload: json(task), elided: 0 }
}

function decodeTask(row: SqlRow | undefined): TaskRecord | null {
  if (!row || row.payload_json == null) return null
  const task: unknown = JSON.parse(String(row.payload_json))
  if (row.command_digest_elided === 1 && isRecord(task) && !Object.hasOwn(task, 'commandDigest')) {
    if (typeof row.start_command_digest !== 'string') {
      throw new Error('Missing start operation receipt for elided commandDigest')
    }
    task.commandDigest = row.start_command_digest
  }
  return task as TaskRecord | null
}

function rowStartOp(row: SqlRow | undefined): StartOpIdentity | null {
  if (!row || typeof row.start_command_digest !== 'string') return null
  if (typeof row.operation_id !== 'string' || typeof row.id !== 'string' ||
      typeof row.owner_namespace !== 'string' || typeof row.owner_conversation !== 'string') {
    return null
  }
  return {
    id: row.operation_id,
    taskId: row.id,
    kind: 'start',
    owner: { namespaceId: row.owner_namespace, conversationId: row.owner_conversation },
    commandDigest: row.start_command_digest,
  }
}

function formatOperation(row: SqlRow | undefined): TaskOperationRecord | null {
  if (!row) return null
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    kind: String(row.kind),
    owner: { namespaceId: String(row.owner_namespace), conversationId: String(row.owner_conversation) },
    commandDigest: row.command_digest,
    createdAt: Number(row.created_at),
    task: decodeTask(row),
  }
}

function parseEventId(eventId: string): { taskId: string; version: number } | null {
  const sep = eventId.lastIndexOf(':v')
  if (sep < 0) return null
  const versionText = eventId.slice(sep + 2)
  if (!CANONICAL_INT_RE.test(versionText)) return null
  const version = Number(versionText)
  if (!Number.isSafeInteger(version) || String(version) !== versionText) return null
  return { taskId: eventId.slice(0, sep), version }
}

/** Durable task ledger and namespace scoped resource mutexes. */
export function createTaskRepository({ dbPath, DatabaseSync: SqliteDatabaseSync, now = Date.now }: CreateTaskRepositoryOptions): SqliteTaskRepository {
  if (typeof SqliteDatabaseSync !== 'function') throw new TypeError('SQLite DatabaseSync adapter required')
  const db = new SqliteDatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version > SCHEMA_VERSION) {
      throw new Error('Unsupported tasks database schema')
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, owner_namespace TEXT NOT NULL, owner_conversation TEXT NOT NULL, operation_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload_json TEXT NOT NULL, command_digest_elided INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(owner_namespace, owner_conversation, created_at DESC);
      CREATE TABLE IF NOT EXISTS task_operations (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, owner_namespace TEXT NOT NULL, owner_conversation TEXT NOT NULL, command_digest TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_resources (resource_key TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id));
      CREATE INDEX IF NOT EXISTS task_resources_task ON task_resources(task_id);
      CREATE TABLE IF NOT EXISTS task_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id), version INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, UNIQUE(task_id, version));
    `)
    let hasElidedCol = false
    for (const col of db.prepare('PRAGMA table_info(tasks)').iterate()) {
      if (col.name === 'command_digest_elided') { hasElidedCol = true; break }
    }
    if (!hasElidedCol) {
      if (version >= SCHEMA_VERSION) throw new Error('Unsupported tasks database schema')
      db.exec('ALTER TABLE tasks ADD COLUMN command_digest_elided INTEGER NOT NULL DEFAULT 0')
    }
    if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
    if (!db.prepare("SELECT value FROM task_meta WHERE key='namespace_id'").get()) {
      db.prepare("INSERT INTO task_meta(key,value) VALUES('namespace_id',?)").run(randomUUID())
    }
    db.exec('COMMIT')
    db.exec('PRAGMA journal_mode=WAL')
    return taskRepository(db, now)
  } catch (error) { db.close(); throw error }
}

function taskRepository(db: DatabaseSync, now: () => number): SqliteTaskRepository {
  let closed = false
  const stmt = {
    namespace: db.prepare("SELECT value FROM task_meta WHERE key='namespace_id'"),
    taskRead: db.prepare(`SELECT ${TASK_READ_COLS} ${TASK_READ_FROM} WHERE t.id=?`),
    taskWrite: db.prepare(`SELECT t.id, t.owner_namespace, t.owner_conversation, t.operation_id, ${TASK_READ_COLS} ${TASK_WRITE_FROM} WHERE t.id=?`),
    listOwner: db.prepare(`SELECT ${TASK_READ_COLS} ${TASK_READ_FROM} WHERE t.owner_namespace=? AND t.owner_conversation=? ORDER BY t.created_at DESC LIMIT 100`),
    listAll: db.prepare(`SELECT ${TASK_READ_COLS} ${TASK_READ_FROM} ORDER BY t.created_at`),
    operation: db.prepare(`SELECT op.id, op.task_id, op.kind, op.owner_namespace, op.owner_conversation, op.command_digest, op.created_at, t.payload_json, t.command_digest_elided, o.command_digest AS start_command_digest FROM task_operations op LEFT JOIN tasks t ON t.id = op.task_id LEFT JOIN task_operations o ON t.command_digest_elided = 1 AND ${START_JOIN_ON} WHERE op.id=?`),
    operationId: db.prepare('SELECT id FROM task_operations WHERE id=?'),
    insertTask: db.prepare('INSERT INTO tasks(id,owner_namespace,owner_conversation,operation_id,status,version,created_at,updated_at,payload_json,command_digest_elided) VALUES(?,?,?,?,?,?,?,?,?,?)'),
    updateTask: db.prepare('UPDATE tasks SET status=?,version=?,updated_at=?,payload_json=?,command_digest_elided=? WHERE id=? AND version=?'),
    insertOperation: db.prepare('INSERT INTO task_operations(id,task_id,kind,owner_namespace,owner_conversation,command_digest,created_at) VALUES(?,?,?,?,?,?,?)'),
    selectResource: db.prepare('SELECT 1 AS locked FROM task_resources WHERE resource_key=?'),
    insertResource: db.prepare('INSERT INTO task_resources(resource_key,task_id) VALUES(?,?)'),
    deleteResources: db.prepare('DELETE FROM task_resources WHERE task_id=?'),
    insertEvent: db.prepare('INSERT INTO task_events(task_id,version,type,payload_json) VALUES(?,?,?,?)'),
    readEvents: db.prepare('SELECT payload_json FROM task_events WHERE task_id=? AND version>? ORDER BY version LIMIT ?'),
    pendingEvents: db.prepare('SELECT payload_json FROM task_events WHERE delivered=0 ORDER BY seq'),
    markDeliveredByKey: db.prepare('UPDATE task_events SET delivered=1 WHERE task_id=? AND version=? AND delivered=0'),
    markDeliveredRaw: db.prepare("UPDATE task_events SET delivered=1 WHERE task_id || ':v' || version=? AND delivered=0"),
  }
  const assertOpen = (): void => { if (closed) throw new Error('Task repository is closed') }
  const insertEvent = (task: TaskRecord, type: string): void => {
    stmt.insertEvent.run(
      task.id,
      task.version,
      type,
      json({
        eventId: `${task.id}:v${task.version}`,
        taskId: task.id,
        version: task.version,
        type,
        status: task.status,
        owner: task.owner,
        sourceInputId: task.sourceInputId,
        summary: task.summary ?? '',
        createdAt: now(),
      }),
    )
  }
  const decodeTasks = (rows: SqlRow[]): TaskRecord[] => {
    const out: TaskRecord[] = []
    for (const row of rows) {
      const task = decodeTask(row)
      if (task !== null) out.push(task)
    }
    return out
  }
  const decodeEvents = (rows: SqlRow[]): TaskEvent[] =>
    rows.map(row => JSON.parse(String(row.payload_json)) as TaskEvent)
  const runTx = <T>(fn: () => { commit: boolean; value: T }): T => {
    assertOpen()
    db.exec('BEGIN IMMEDIATE')
    try {
      const { commit, value } = fn()
      db.exec(commit ? 'COMMIT' : 'ROLLBACK')
      return value
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }
  return {
    namespaceId: () => {
      assertOpen()
      const value = stmt.namespace.get()?.value
      if (typeof value !== 'string') throw new Error('Missing task namespace id')
      return value
    },
    createTask: (task: TaskRecord, operation: TaskOperationInput): CreateTaskResult => runTx<CreateTaskResult>(() => {
      const previous = formatOperation(stmt.operation.get(operation.id))
      if (previous) return { commit: false, value: { duplicate: true, operation: previous, task: previous.task } }
      const busy = task.resources.find(key => stmt.selectResource.get(key))
      if (busy) return { commit: false, value: { busy: true, resource: busy } }
      const kind = operation.kind ?? 'start'
      const startOp: StartOpIdentity | null = (operation.taskId === undefined || operation.taskId === task.id)
        ? { id: operation.id, taskId: task.id, kind, owner: operation.owner, commandDigest: operation.commandDigest }
        : null
      const { payload, elided } = encodeTask(task, startOp)
      stmt.insertTask.run(task.id, task.owner.namespaceId, task.owner.conversationId, task.operationId, task.status, task.version, task.createdAt, task.updatedAt, payload, elided)
      stmt.insertOperation.run(operation.id, task.id, kind, operation.owner.namespaceId, operation.owner.conversationId, sqlInput(operation.commandDigest), operation.createdAt ?? now())
      for (const key of task.resources) stmt.insertResource.run(key, task.id)
      insertEvent(task, 'task.accepted')
      return { commit: true, value: { duplicate: false, operation, task } }
    }),
    getTask: (id: string) => { assertOpen(); return decodeTask(stmt.taskRead.get(id)) },
    getOperation: (id: string) => { assertOpen(); return formatOperation(stmt.operation.get(id)) },
    recordOperation: (operation: TaskOperationInput) => runTx(() => {
      if (stmt.operationId.get(operation.id)) return { commit: false, value: false }
      stmt.insertOperation.run(operation.id, operation.taskId, operation.kind ?? 'start', operation.owner.namespaceId, operation.owner.conversationId, sqlInput(operation.commandDigest), operation.createdAt ?? now())
      return { commit: true, value: true }
    }),
    recordCancelIntent: ({ operation, expectedVersion }): RecordCancelIntentResult => runTx<RecordCancelIntentResult>(() => {
      const row = stmt.taskWrite.get(operation.taskId)
      const task = decodeTask(row)
      if (!task) return { commit: false, value: { stale: true, task: null } }
      const existing = formatOperation(stmt.operation.get(operation.id))
      if (existing) return { commit: false, value: { duplicate: true, operation: existing, task } }
      if (TERMINAL.has(task.status)) return { commit: false, value: { terminal: true, task } }
      if (task.version !== expectedVersion) return { commit: false, value: { stale: true, task } }
      stmt.insertOperation.run(operation.id, operation.taskId, operation.kind ?? 'cancel', operation.owner.namespaceId, operation.owner.conversationId, sqlInput(operation.commandDigest), operation.createdAt ?? now())
      const next: TaskRecord = { ...task, status: 'stopping', cancelOperationId: operation.id, summary: 'stop requested', version: task.version + 1, updatedAt: now() }
      const { payload, elided } = encodeTask(next, rowStartOp(row))
      stmt.updateTask.run(next.status, next.version, next.updatedAt, payload, elided, next.id, task.version)
      insertEvent(next, 'task.stopping')
      return { commit: true, value: { duplicate: false, operation, task: next } }
    }),
    updateTask: (id: string, version: number, patch: TaskPatch, type: string) => runTx(() => {
      const row = stmt.taskWrite.get(id)
      const old = decodeTask(row)
      if (!old || old.version !== version) return { commit: false, value: null }
      const next: TaskRecord = { ...old, ...patch, version: old.version + 1, updatedAt: now() }
      const { payload, elided } = encodeTask(next, rowStartOp(row))
      stmt.updateTask.run(next.status, next.version, next.updatedAt, payload, elided, id, version)
      if (TERMINAL.has(next.status)) stmt.deleteResources.run(id)
      insertEvent(next, type)
      return { commit: true, value: next }
    }),
    listTasks: (owner: TaskOwner) => { assertOpen(); return decodeTasks(stmt.listOwner.all(owner.namespaceId, owner.conversationId)) },
    listAllTasks: () => { assertOpen(); return decodeTasks(stmt.listAll.all()) },
    readEvents: (taskId: string, afterVersion = 0, limit = 50) => {
      assertOpen()
      const pageSize = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, limit)) : 50
      return decodeEvents(stmt.readEvents.all(taskId, afterVersion, pageSize))
    },
    getPendingEvents: () => { assertOpen(); return decodeEvents(stmt.pendingEvents.all()) },
    markEventDelivered: (eventId: string) => {
      assertOpen()
      if (typeof eventId === 'string') {
        const parsed = parseEventId(eventId)
        if (parsed) return Number(stmt.markDeliveredByKey.run(parsed.taskId, parsed.version).changes) > 0
      }
      return Number(stmt.markDeliveredRaw.run(sqlInput(eventId)).changes) > 0
    },
    close() { if (closed) return; try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } finally { closed = true; db.close() } },
  }
}
