import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createTaskRepository } from '../sqlite.js'

const directory = mkdtempSync(join(tmpdir(), 'chonkyfish-tasks-'))
const path = join(directory, 'tasks.db')
let repo, triggerDb
const owner = { namespaceId: 'host-uuid', conversationId: 'conversation-a' }
const makeTask = (id, conversationId = owner.conversationId) => ({ id, operationId: `op-${id}`, owner: { namespaceId: owner.namespaceId, conversationId }, sourceInputId: `in-${id}`, adapter: 'fixture', command: { name: 'write', args: {} }, commandDigest: `digest-${id}`, resources: ['file:shared'], status: 'accepted', version: 1, createdAt: 1, updatedAt: 1 })
const jsonClone = value => JSON.parse(JSON.stringify(value))
const rawTaskRow = (dbPath, id) => {
  const raw = new DatabaseSync(dbPath)
  try { return raw.prepare('SELECT payload_json, command_digest_elided FROM tasks WHERE id=?').get(id) }
  finally { raw.close() }
}
const rawOpRow = (dbPath, id) => {
  const raw = new DatabaseSync(dbPath)
  try { return raw.prepare('SELECT * FROM task_operations WHERE id=?').get(id) }
  finally { raw.close() }
}
const rawEvents = (dbPath, taskId) => {
  const raw = new DatabaseSync(dbPath)
  try { return raw.prepare('SELECT seq, task_id, version, type, payload_json, delivered FROM task_events WHERE task_id=? ORDER BY seq').all(taskId) }
  finally { raw.close() }
}
const assertExactTask = (actual, expected, label) => {
  assert.deepStrictEqual(actual, expected, label)
  assert.equal(Object.hasOwn(actual, 'commandDigest'), Object.hasOwn(expected, 'commandDigest'), `${label}: commandDigest presence`)
}
try {
  repo = createTaskRepository({ dbPath: path, DatabaseSync })
  const namespaceId = repo.namespaceId()
  assert.match(namespaceId, /^[0-9a-f-]{36}$/i, 'stable host namespace is a UUID')
  const first = makeTask('one')
  assert.equal(repo.createTask(first, { id: first.operationId, taskId: first.id, commandDigest: first.commandDigest, owner: first.owner }).duplicate, false)
  // Elided storage omits commandDigest from payload_json while keeping the start receipt intact.
  const firstRaw = rawTaskRow(path, 'one')
  assert.equal(firstRaw.command_digest_elided, 1)
  assert.equal(Object.hasOwn(JSON.parse(firstRaw.payload_json), 'commandDigest'), false)
  assert.equal(rawOpRow(path, first.operationId).command_digest, first.commandDigest)
  assert.equal(repo.recordOperation({ id: 'cancel-one', taskId: first.id, kind: 'cancel', owner: first.owner, commandDigest: 'cancel-digest', createdAt: 2 }), true)
  assert.equal(repo.getOperation('cancel-one').task.id, first.id, 'cancel idempotency receipt persists independently from the process')
  assert.equal(repo.getOperation('cancel-one').task.commandDigest, first.commandDigest, 'cancel operation returns task with restored start digest')
  const duplicateStart = repo.createTask(first, { id: first.operationId, taskId: first.id, commandDigest: first.commandDigest, owner: first.owner })
  assert.equal(duplicateStart.duplicate, true)
  assert.equal(duplicateStart.operation.commandDigest, first.commandDigest, 'duplicate createTask normalizes operation.commandDigest')
  assert.equal(duplicateStart.operation.owner.conversationId, first.owner.conversationId)
  assert.equal(duplicateStart.task.commandDigest, first.commandDigest)
  const conflict = makeTask('two', 'conversation-b')
  assert.equal(repo.createTask(conflict, { id: conflict.operationId, taskId: conflict.id, commandDigest: conflict.commandDigest, owner: conflict.owner }).busy, true, 'resource ownership is global across conversations')
  assertExactTask(repo.getTask('one'), first, 'getTask restores exact elided digest')
  assert.equal(repo.updateTask('one', 1, { status: 'outcome-unknown' }, 'unknown').version, 2)
  assert.equal(rawTaskRow(path, 'one').command_digest_elided, 1, 'update keeps matching digest elided')
  repo.close()
  repo = createTaskRepository({ dbPath: path, DatabaseSync })
  assert.equal(repo.namespaceId(), namespaceId)
  assert.equal(repo.createTask(conflict, { id: conflict.operationId, taskId: conflict.id, commandDigest: conflict.commandDigest, owner: conflict.owner }).busy, true, 'unknown lock survives restart')
  assert.equal(repo.getOperation('op-one').task.status, 'outcome-unknown')
  assert.equal(repo.getOperation('op-one').task.commandDigest, first.commandDigest)
  assert.equal(repo.listTasks(owner).find(t => t.id === 'one').commandDigest, first.commandDigest)
  assert.equal(repo.listAllTasks().find(t => t.id === 'one').commandDigest, first.commandDigest)
  assert.equal(repo.getOperation('cancel-one').commandDigest, 'cancel-digest')
  let eventVersion = repo.getTask('one').version
  for (let index = 0; index < 130; index++) eventVersion = repo.updateTask('one', eventVersion, { summary: `page event ${index}` }, 'progress').version
  assert.equal(repo.readEvents('one', 0, 50).length, 50, 'SQLite event queries enforce the requested page limit')
  assert.equal(repo.readEvents('one', 50, 200).length, 82, 'SQLite pages preserve the complete tail after the requested version')
  const cancelTask = { ...makeTask('atomic-cancel'), resources: [], status: 'running', version: 1 }
  repo.createTask(cancelTask, { id: cancelTask.operationId, taskId: cancelTask.id, commandDigest: cancelTask.commandDigest, owner: cancelTask.owner })
  const cancelIntent = { id: 'cancel-atomic', taskId: cancelTask.id, kind: 'cancel', owner: cancelTask.owner, commandDigest: 'atomic-cancel-digest', createdAt: 3 }
  triggerDb = new DatabaseSync(path)
  triggerDb.exec("CREATE TRIGGER reject_cancel_event BEFORE INSERT ON task_events WHEN NEW.task_id='atomic-cancel' AND NEW.type='task.stopping' BEGIN SELECT RAISE(ABORT, 'injected cancel commit failure'); END")
  assert.throws(() => repo.recordCancelIntent({ operation: cancelIntent, expectedVersion: cancelTask.version }), /injected cancel commit failure/)
  assert.equal(repo.getOperation(cancelIntent.id), null, 'a failed atomic cancellation writes no durable operation receipt')
  assert.equal(repo.getTask(cancelTask.id).status, 'running', 'a failed atomic cancellation leaves the task state untouched')
  assert.equal(repo.getTask(cancelTask.id).commandDigest, cancelTask.commandDigest)
  triggerDb.exec('DROP TRIGGER reject_cancel_event')
  triggerDb.close(); triggerDb = null
  const committedCancel = repo.recordCancelIntent({ operation: cancelIntent, expectedVersion: cancelTask.version })
  assert.equal(committedCancel.task.status, 'stopping')
  assert.equal(committedCancel.task.cancelOperationId, cancelIntent.id)
  assert.equal(committedCancel.task.commandDigest, cancelTask.commandDigest)
  assert.equal(rawTaskRow(path, cancelTask.id).command_digest_elided, 1)
  assert.equal(rawOpRow(path, cancelTask.operationId).command_digest, cancelTask.commandDigest)
  assert.equal(repo.getOperation(cancelIntent.id).task.cancelOperationId, cancelIntent.id, 'the operation receipt and stop intent commit together')
  assert.equal(repo.getOperation(cancelIntent.id).commandDigest, 'atomic-cancel-digest')
  assert.equal(repo.getOperation(cancelIntent.id).task.commandDigest, cancelTask.commandDigest)
  const duplicateCancel = repo.recordCancelIntent({ operation: cancelIntent, expectedVersion: cancelTask.version })
  assert.equal(duplicateCancel.duplicate, true, 'a duplicate atomic cancel intent returns the original operation and current task')
  assert.equal(duplicateCancel.operation.id, cancelIntent.id)
  assert.equal(duplicateCancel.task.cancelOperationId, cancelIntent.id)
  assert.equal(duplicateCancel.task.commandDigest, cancelTask.commandDigest)
  const pending = repo.getPendingEvents()
  assert.ok(pending.some(event => event.eventId === 'one:v2' && event.sourceInputId === 'in-one'))
  assert.equal(repo.markEventDelivered('one:v2'), true)
  assert.equal(repo.getPendingEvents().some(event => event.eventId === 'one:v2'), false)
  repo.close(); repo = null

  // Non-recomputable digest, empty string, NUL, emoji, lone surrogates, non-strings, mismatches, cross-owner, and identity mutations.
  const edgePath = join(directory, 'edges.db')
  repo = createTaskRepository({ dbPath: edgePath, DatabaseSync })
  const otherOwner = { namespaceId: 'other-ns', conversationId: 'other-conv' }
  const nonJsonTask = { ...makeTask('non-json'), resources: [], command: { name: 'test', args: { x: undefined } }, commandDigest: '["fixture",{"args":{"x":undefined},"name":"test"}]' }
  repo.createTask(nonJsonTask, { id: nonJsonTask.operationId, taskId: nonJsonTask.id, owner: nonJsonTask.owner, commandDigest: nonJsonTask.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'non-json').command_digest_elided, 1)
  assert.equal(repo.getTask('non-json').commandDigest, nonJsonTask.commandDigest, 'never recomputes commandDigest from JSON-normalized command')
  assert.deepStrictEqual(repo.getTask('non-json').command, { name: 'test', args: {} })

  const emptyDigest = { ...makeTask('empty-digest'), resources: [], commandDigest: '' }
  repo.createTask(emptyDigest, { id: emptyDigest.operationId, taskId: emptyDigest.id, owner: emptyDigest.owner, commandDigest: '' })
  assert.equal(rawTaskRow(edgePath, 'empty-digest').command_digest_elided, 1)
  assert.equal(repo.getTask('empty-digest').commandDigest, '')

  const nulDigest = { ...makeTask('nul-digest'), resources: [], commandDigest: 'a\u0000b中文🌊\n"\\' }
  repo.createTask(nulDigest, { id: nulDigest.operationId, taskId: nulDigest.id, owner: nulDigest.owner, commandDigest: nulDigest.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'nul-digest').command_digest_elided, 1)
  assert.equal(repo.getTask('nul-digest').commandDigest, nulDigest.commandDigest)

  const loneSurrogates = [
    ['lone-high', 'a\ud800b'],
    ['lone-low', 'a\udc00b'],
  ]
  for (const [id, digest] of loneSurrogates) {
    const task = { ...makeTask(id), resources: [], commandDigest: digest }
    repo.createTask(task, { id: task.operationId, taskId: id, owner: task.owner, commandDigest: digest })
    assert.equal(rawTaskRow(edgePath, id).command_digest_elided, 0, `${id} must not be elided across UTF-8 TEXT binding`)
    assert.equal(repo.getTask(id).commandDigest, digest, `${id} preserves exact UTF-16 code units`)
  }

  const noDigest = { ...makeTask('no-digest'), resources: [] }
  delete noDigest.commandDigest
  repo.createTask(noDigest, { id: noDigest.operationId, taskId: noDigest.id, owner: noDigest.owner, commandDigest: 'op-only-digest' })
  assert.equal(rawTaskRow(edgePath, 'no-digest').command_digest_elided, 0)
  assert.equal(Object.hasOwn(repo.getTask('no-digest'), 'commandDigest'), false)

  const undefDigest = { ...makeTask('undef-digest'), resources: [], commandDigest: undefined }
  repo.createTask(undefDigest, { id: undefDigest.operationId, taskId: undefDigest.id, owner: undefDigest.owner, commandDigest: 'op-only-undef' })
  assert.equal(rawTaskRow(edgePath, 'undef-digest').command_digest_elided, 0)
  assert.equal(Object.hasOwn(repo.getTask('undef-digest'), 'commandDigest'), false)

  for (const [id, value, opDigest] of [
    ['null-digest', null, 'null'],
    ['num-digest', 123, 123],
    ['bool-digest', true, 'true'],
    ['obj-digest', { a: 1 }, '{"a":1}'],
    ['arr-digest', [1, 2], '[1,2]'],
    ['diff-digest', 'task-digest', 'start-digest'],
    ['nfc-nfd', '\u00e9', 'e\u0301'],
  ]) {
    const task = { ...makeTask(id), resources: [], commandDigest: value }
    repo.createTask(task, { id: task.operationId, taskId: id, owner: task.owner, commandDigest: opDigest })
    assert.equal(rawTaskRow(edgePath, id).command_digest_elided, 0, `${id} stays in payload_json`)
    assert.deepStrictEqual(repo.getTask(id).commandDigest, value, `${id} round-trips verbatim`)
  }

  const nonEnum = { ...makeTask('non-enum'), resources: [] }
  Object.defineProperty(nonEnum, 'commandDigest', { value: 'hidden', enumerable: false })
  repo.createTask(nonEnum, { id: nonEnum.operationId, taskId: nonEnum.id, owner: nonEnum.owner, commandDigest: 'hidden' })
  assert.equal(rawTaskRow(edgePath, 'non-enum').command_digest_elided, 0)
  assert.equal(Object.hasOwn(repo.getTask('non-enum'), 'commandDigest'), false)

  const withToJson = { ...makeTask('to-json'), resources: [], toJSON() { return { id: 'to-json', commandDigest: 'from-tojson', owner, version: 1, status: 'accepted' } } }
  repo.createTask(withToJson, { id: withToJson.operationId, taskId: withToJson.id, owner: withToJson.owner, commandDigest: withToJson.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'to-json').command_digest_elided, 0)
  assert.equal(repo.getTask('to-json').commandDigest, 'from-tojson')

  const crossOwnerTask = { ...makeTask('cross-owner'), resources: [] }
  repo.createTask(crossOwnerTask, { id: crossOwnerTask.operationId, taskId: crossOwnerTask.id, owner: otherOwner, commandDigest: crossOwnerTask.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'cross-owner').command_digest_elided, 0)
  assert.equal(repo.getTask('cross-owner').commandDigest, crossOwnerTask.commandDigest)
  assert.equal(repo.listTasks(otherOwner).length, 0, 'cross-owner receipt never grants task visibility')

  const wrongKind = { ...makeTask('wrong-kind'), resources: [] }
  repo.createTask(wrongKind, { id: wrongKind.operationId, taskId: wrongKind.id, kind: 'cancel', owner: wrongKind.owner, commandDigest: wrongKind.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'wrong-kind').command_digest_elided, 0)

  const wrongOpId = { ...makeTask('wrong-op-id'), resources: [], operationId: 'op-other' }
  repo.createTask(wrongOpId, { id: 'op-actual', taskId: wrongOpId.id, owner: wrongOpId.owner, commandDigest: wrongOpId.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'wrong-op-id').command_digest_elided, 0)

  const wrongTaskIdOp = { ...makeTask('wrong-task-id-op'), resources: [] }
  repo.createTask(wrongTaskIdOp, { id: wrongTaskIdOp.operationId, taskId: 'other-task', owner: wrongTaskIdOp.owner, commandDigest: wrongTaskIdOp.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'wrong-task-id-op').command_digest_elided, 0)

  // Update transitions: elided -> different -> matching -> undefined -> null -> identity mutation -> terminal.
  const trans = { ...makeTask('transitions'), resources: ['res:trans'] }
  repo.createTask(trans, { id: trans.operationId, taskId: trans.id, owner: trans.owner, commandDigest: trans.commandDigest })
  assert.equal(rawTaskRow(edgePath, 'transitions').command_digest_elided, 1)
  repo.updateTask('transitions', 1, { commandDigest: 'changed' }, 'progress')
  assert.equal(rawTaskRow(edgePath, 'transitions').command_digest_elided, 0)
  assert.equal(repo.getTask('transitions').commandDigest, 'changed')
  assert.equal(rawOpRow(edgePath, trans.operationId).command_digest, trans.commandDigest, 'start receipt stays immutable')
  repo.updateTask('transitions', 2, { commandDigest: trans.commandDigest }, 'progress')
  assert.equal(rawTaskRow(edgePath, 'transitions').command_digest_elided, 1)
  assert.equal(repo.getTask('transitions').commandDigest, trans.commandDigest)
  repo.updateTask('transitions', 3, { commandDigest: undefined }, 'progress')
  assert.equal(rawTaskRow(edgePath, 'transitions').command_digest_elided, 0)
  assert.equal(Object.hasOwn(repo.getTask('transitions'), 'commandDigest'), false)
  repo.updateTask('transitions', 4, { commandDigest: null }, 'progress')
  assert.equal(rawTaskRow(edgePath, 'transitions').command_digest_elided, 0)
  assert.equal(repo.getTask('transitions').commandDigest, null)
  repo.updateTask('transitions', 5, { commandDigest: trans.commandDigest, operationId: 'mutated-op' }, 'progress')
  assert.equal(rawTaskRow(edgePath, 'transitions').command_digest_elided, 0, 'identity mismatch prevents elision')
  repo.updateTask('transitions', 6, { operationId: trans.operationId, status: 'completed' }, 'completed')
  assert.equal(rawTaskRow(edgePath, 'transitions').command_digest_elided, 1)
  assert.equal(repo.getTask('transitions').commandDigest, trans.commandDigest)
  // Trigger rollback on createTask and updateTask (including terminal resource release and elided flag flip).
  triggerDb = new DatabaseSync(edgePath)
  triggerDb.exec("CREATE TRIGGER reject_create_event BEFORE INSERT ON task_events WHEN NEW.task_id='rollback-create' BEGIN SELECT RAISE(ABORT, 'create fail'); END")
  const rbCreate = { ...makeTask('rollback-create'), resources: ['res:rb'] }
  assert.throws(() => repo.createTask(rbCreate, { id: rbCreate.operationId, taskId: rbCreate.id, owner: rbCreate.owner, commandDigest: rbCreate.commandDigest }), /create fail/)
  assert.equal(repo.getTask('rollback-create'), null)
  assert.equal(repo.getOperation(rbCreate.operationId), null)
  assert.equal(triggerDb.prepare('SELECT 1 FROM task_resources WHERE resource_key=?').get('res:rb'), undefined)
  triggerDb.exec("DROP TRIGGER reject_create_event; CREATE TRIGGER reject_update_event BEFORE INSERT ON task_events WHEN NEW.task_id='rb-update' AND NEW.type='completed' BEGIN SELECT RAISE(ABORT, 'update fail'); END")
  triggerDb.close(); triggerDb = null
  const rbUpdate = { ...makeTask('rb-update'), resources: ['res:rb-u'] }
  repo.createTask(rbUpdate, { id: rbUpdate.operationId, taskId: rbUpdate.id, owner: rbUpdate.owner, commandDigest: rbUpdate.commandDigest })
  assert.throws(() => repo.updateTask('rb-update', 1, { commandDigest: 'mutated', status: 'completed' }, 'completed'), /update fail/)
  assert.equal(rawTaskRow(edgePath, 'rb-update').command_digest_elided, 1, 'failed update rolls back elided flag')
  assert.equal(repo.getTask('rb-update').commandDigest, rbUpdate.commandDigest)
  assert.equal(repo.getTask('rb-update').status, 'accepted')
  const lockCheck = { ...makeTask('rb-lock', 'conversation-b'), resources: ['res:rb-u'] }
  assert.equal(repo.createTask(lockCheck, { id: lockCheck.operationId, taskId: lockCheck.id, owner: lockCheck.owner, commandDigest: lockCheck.commandDigest }).busy, true, 'failed terminal update keeps resource locked')
  triggerDb = new DatabaseSync(edgePath)
  triggerDb.exec('DROP TRIGGER reject_update_event')
  triggerDb.close(); triggerDb = null
  repo.close(); repo = null

  // Restart preserves every edge case, then test fail-closed receipt tampering and explicit payload precedence.
  repo = createTaskRepository({ dbPath: edgePath, DatabaseSync })
  assert.equal(repo.getTask('non-json').commandDigest, nonJsonTask.commandDigest)
  assert.equal(repo.getTask('empty-digest').commandDigest, '')
  assert.equal(repo.getTask('nul-digest').commandDigest, nulDigest.commandDigest)
  assert.equal(repo.getTask('lone-high').commandDigest, 'a\ud800b')
  assert.equal(Object.hasOwn(repo.getTask('no-digest'), 'commandDigest'), false)
  assert.equal(repo.getTask('diff-digest').commandDigest, 'task-digest')
  assert.equal(repo.getTask('cross-owner').commandDigest, crossOwnerTask.commandDigest)

  const tamperDb = new DatabaseSync(edgePath)
  tamperDb.exec("UPDATE task_operations SET owner_conversation='tampered' WHERE id='op-empty-digest'")
  assert.throws(() => repo.getTask('empty-digest'), /Missing start operation receipt/)
  assert.throws(() => repo.getOperation('op-empty-digest'), /Missing start operation receipt/)
  assert.throws(() => repo.listTasks(owner), /Missing start operation receipt/)
  assert.throws(() => repo.listAllTasks(), /Missing start operation receipt/)
  assert.throws(() => repo.updateTask('empty-digest', 1, { summary: 'x' }, 'progress'), /Missing start operation receipt/)
  assert.throws(() => repo.recordCancelIntent({ operation: { id: 'c-tamper', taskId: 'empty-digest', kind: 'cancel', owner, commandDigest: 'cd', createdAt: 9 }, expectedVersion: 1 }), /Missing start operation receipt/)
  tamperDb.exec("UPDATE task_operations SET owner_conversation='conversation-a' WHERE id='op-empty-digest'")
  // Explicit payload commandDigest takes precedence even if elided flag is 1 (e.g., downgrade write).
  tamperDb.prepare('UPDATE tasks SET payload_json=? WHERE id=?').run(JSON.stringify({ ...emptyDigest, commandDigest: 'explicit-override' }), 'empty-digest')
  assert.equal(repo.getTask('empty-digest').commandDigest, 'explicit-override')
  // Corrupt non-object JSON payload decodes safely without attempting property assignment.
  tamperDb.prepare('INSERT INTO tasks(id,owner_namespace,owner_conversation,operation_id,status,version,created_at,updated_at,payload_json,command_digest_elided) VALUES(?,?,?,?,?,?,?,?,?,1)').run('null-row', owner.namespaceId, owner.conversationId, 'op-null-row', 'accepted', 1, 1, 1, 'null')
  assert.equal(repo.getTask('null-row'), null)
  tamperDb.close()
  repo.close(); repo = null

  // Legacy v1 DB upgrade without full-table rewrite, safe reads without invented fields, and progressive slimming on update.
  const legacyPath = join(directory, 'legacy.db')
  const legacyDb = new DatabaseSync(legacyPath)
  legacyDb.exec(`
    CREATE TABLE task_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_namespace TEXT NOT NULL, owner_conversation TEXT NOT NULL, operation_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload_json TEXT NOT NULL);
    CREATE INDEX tasks_owner ON tasks(owner_namespace, owner_conversation, created_at DESC);
    CREATE TABLE task_operations (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, owner_namespace TEXT NOT NULL, owner_conversation TEXT NOT NULL, command_digest TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE task_resources (resource_key TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id));
    CREATE INDEX task_resources_task ON task_resources(task_id);
    CREATE TABLE task_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id), version INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, UNIQUE(task_id, version));
    PRAGMA user_version=1;
  `)
  const insLegacyTask = legacyDb.prepare('INSERT INTO tasks(id,owner_namespace,owner_conversation,operation_id,status,version,created_at,updated_at,payload_json) VALUES(?,?,?,?,?,?,?,?,?)')
  const insLegacyOp = legacyDb.prepare('INSERT INTO task_operations(id,task_id,kind,owner_namespace,owner_conversation,command_digest,created_at) VALUES(?,?,?,?,?,?,?)')
  const insLegacyEvent = legacyDb.prepare('INSERT INTO task_events(task_id,version,type,payload_json,delivered) VALUES(?,?,?,?,?)')
  const legacyMatch = { ...makeTask('legacy-match'), resources: [] }
  const legacyCancel = { ...makeTask('legacy-cancel'), resources: [], status: 'running' }
  const legacyNoDigest = { ...makeTask('legacy-no-digest'), resources: [] }; delete legacyNoDigest.commandDigest
  const legacyDiff = { ...makeTask('legacy-diff'), resources: [], commandDigest: 'legacy-other' }
  const legacyCrossOwner = { ...makeTask('legacy-cross'), resources: [] }; delete legacyCrossOwner.commandDigest
  for (const [task, opOwner, opKind, opDigest] of [
    [legacyMatch, owner, 'start', legacyMatch.commandDigest],
    [legacyCancel, owner, 'start', legacyCancel.commandDigest],
    [legacyNoDigest, owner, 'start', 'must-not-appear'],
    [legacyDiff, owner, 'start', 'start-diff'],
    [legacyCrossOwner, otherOwner, 'start', 'other-owner-digest'],
  ]) {
    insLegacyTask.run(task.id, owner.namespaceId, owner.conversationId, task.operationId, task.status, task.version, task.createdAt, task.updatedAt, JSON.stringify(task))
    insLegacyOp.run(task.operationId, task.id, opKind, opOwner.namespaceId, opOwner.conversationId, opDigest, 1)
    insLegacyEvent.run(task.id, 1, 'task.accepted', JSON.stringify({ eventId: `${task.id}:v1`, taskId: task.id, version: 1, type: 'task.accepted' }), 1)
  }
  const beforeLegacyPayload = legacyDb.prepare('SELECT id, payload_json FROM tasks ORDER BY id').all()
  const beforeLegacyOps = legacyDb.prepare('SELECT * FROM task_operations ORDER BY id').all()
  const beforeLegacyEvents = legacyDb.prepare('SELECT * FROM task_events ORDER BY seq').all()
  legacyDb.close()

  repo = createTaskRepository({ dbPath: legacyPath, DatabaseSync })
  const checkDb = new DatabaseSync(legacyPath)
  assert.equal(checkDb.prepare('PRAGMA user_version').get().user_version, 2)
  assert.deepStrictEqual(checkDb.prepare('SELECT id, payload_json FROM tasks ORDER BY id').all(), beforeLegacyPayload, 'open does not rewrite legacy rows')
  assert.ok(checkDb.prepare('SELECT command_digest_elided FROM tasks').all().every(row => row.command_digest_elided === 0))
  assert.deepStrictEqual(checkDb.prepare('SELECT * FROM task_operations ORDER BY id').all(), beforeLegacyOps, 'open preserves legacy receipts')
  assert.deepStrictEqual(checkDb.prepare('SELECT * FROM task_events ORDER BY seq').all(), beforeLegacyEvents, 'open preserves legacy events')
  checkDb.close()

  assertExactTask(repo.getTask('legacy-match'), legacyMatch, 'legacy matching task reads identically')
  assertExactTask(repo.getTask('legacy-no-digest'), legacyNoDigest, 'legacy task without digest never gains commandDigest')
  assertExactTask(repo.getTask('legacy-diff'), legacyDiff, 'legacy different digest reads verbatim')
  assertExactTask(repo.getTask('legacy-cross'), legacyCrossOwner, 'legacy cross-owner task never gains commandDigest')
  // Progressive slimming on update/cancel only for matching legacy task.
  repo.updateTask('legacy-match', 1, { summary: 'slimmed' }, 'progress')
  assert.equal(rawTaskRow(legacyPath, 'legacy-match').command_digest_elided, 1)
  assert.equal(Object.hasOwn(JSON.parse(rawTaskRow(legacyPath, 'legacy-match').payload_json), 'commandDigest'), false)
  assert.equal(repo.getTask('legacy-match').commandDigest, legacyMatch.commandDigest)
  repo.updateTask('legacy-no-digest', 1, { summary: 'still-no-digest' }, 'progress')
  assert.equal(rawTaskRow(legacyPath, 'legacy-no-digest').command_digest_elided, 0)
  assert.equal(Object.hasOwn(repo.getTask('legacy-no-digest'), 'commandDigest'), false)
  repo.updateTask('legacy-diff', 1, { summary: 'still-diff' }, 'progress')
  assert.equal(rawTaskRow(legacyPath, 'legacy-diff').command_digest_elided, 0)
  assert.equal(repo.getTask('legacy-diff').commandDigest, 'legacy-other')
  // Progressive slimming on atomic cancel intent, plus rollback preserving legacy state.
  triggerDb = new DatabaseSync(legacyPath)
  triggerDb.exec("CREATE TRIGGER reject_legacy_cancel BEFORE INSERT ON task_events WHEN NEW.task_id='legacy-cancel' AND NEW.type='task.stopping' BEGIN SELECT RAISE(ABORT, 'legacy cancel fail'); END")
  const legacyCancelOp = { id: 'c-legacy', taskId: 'legacy-cancel', kind: 'cancel', owner, commandDigest: 'c-legacy-digest', createdAt: 5 }
  assert.throws(() => repo.recordCancelIntent({ operation: legacyCancelOp, expectedVersion: 1 }), /legacy cancel fail/)
  assert.equal(rawTaskRow(legacyPath, 'legacy-cancel').command_digest_elided, 0)
  assert.equal(repo.getOperation('c-legacy'), null)
  triggerDb.exec('DROP TRIGGER reject_legacy_cancel')
  triggerDb.close(); triggerDb = null
  const legacyCancelled = repo.recordCancelIntent({ operation: legacyCancelOp, expectedVersion: 1 })
  assert.equal(legacyCancelled.task.commandDigest, legacyCancel.commandDigest)
  assert.equal(rawTaskRow(legacyPath, 'legacy-cancel').command_digest_elided, 1)
  assert.equal(repo.getOperation('c-legacy').commandDigest, 'c-legacy-digest')
  assert.equal(repo.getOperation('c-legacy').task.commandDigest, legacyCancel.commandDigest)
  repo.close(); repo = null

  // Unsupported future schema and corrupt v2 schema fail closed.
  const futurePath = join(directory, 'future.db')
  const futureDb = new DatabaseSync(futurePath)
  futureDb.exec('PRAGMA user_version=3')
  futureDb.close()
  assert.throws(() => createTaskRepository({ dbPath: futurePath, DatabaseSync }), /Unsupported tasks database schema/)
  const corruptPath = join(directory, 'corrupt-v2.db')
  const corruptDb = new DatabaseSync(corruptPath)
  corruptDb.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_namespace TEXT NOT NULL, owner_conversation TEXT NOT NULL, operation_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload_json TEXT NOT NULL); PRAGMA user_version=2;')
  corruptDb.close()
  assert.throws(() => createTaskRepository({ dbPath: corruptPath, DatabaseSync }), /Unsupported tasks database schema/)

  // Query plan and N+1 check using a counting DatabaseSync subclass.
  const perfPath = join(directory, 'perf.db')
  const counts = { prepare: 0, query: 0 }
  class CountingDb extends DatabaseSync {
    prepare(sql) {
      counts.prepare++
      const s = super.prepare(sql)
      return new Proxy(s, {
        get(target, prop) {
          const val = target[prop]
          if (prop === 'all' || prop === 'get' || prop === 'run') {
            return (...args) => { counts.query++; return val.apply(target, args) }
          }
          return typeof val === 'function' ? val.bind(target) : val
        },
      })
    }
  }
  repo = createTaskRepository({ dbPath: perfPath, DatabaseSync: CountingDb })
  for (let i = 0; i < 50; i++) {
    const t = { ...makeTask(`p-${i}`), resources: [], commandDigest: `p-digest-${i}` }
    repo.createTask(t, { id: t.operationId, taskId: t.id, owner: t.owner, commandDigest: t.commandDigest })
  }
  counts.prepare = 0; counts.query = 0
  assert.equal(repo.listTasks(owner).length, 50)
  assert.equal(counts.prepare, 0, 'steady-state listTasks prepares no new statements')
  assert.equal(counts.query, 1, 'listTasks avoids N+1 and executes one query')
  counts.query = 0
  assert.equal(repo.listAllTasks().length, 50)
  assert.equal(counts.query, 1, 'listAllTasks avoids N+1 and executes one query')
  counts.query = 0
  assert.equal(repo.getOperation('op-p-0').task.commandDigest, 'p-digest-0')
  assert.equal(counts.query, 1, 'getOperation avoids N+1 and executes one query')
  counts.query = 0
  assert.equal(repo.createTask(makeTask('p-0'), { id: 'op-p-0', taskId: 'p-0', owner, commandDigest: 'p-digest-0' }).duplicate, true)
  assert.equal(counts.query, 1, 'duplicate createTask executes one read query')
  repo.close(); repo = null

  const planDb = new DatabaseSync(perfPath)
  const listPlan = planDb.prepare("EXPLAIN QUERY PLAN SELECT t.payload_json, t.command_digest_elided, o.command_digest FROM tasks t LEFT JOIN task_operations o ON t.command_digest_elided = 1 AND o.id = t.operation_id AND o.task_id = t.id AND o.kind = 'start' AND o.owner_namespace = t.owner_namespace AND o.owner_conversation = t.owner_conversation WHERE t.owner_namespace=? AND t.owner_conversation=? ORDER BY t.created_at DESC LIMIT 100").all(owner.namespaceId, owner.conversationId)
  assert.ok(listPlan.some(row => /sqlite_autoindex_task_operations_1/.test(row.detail)), 'LEFT JOIN probes task_operations primary key')
  planDb.close()

  // Seeded generative property test across owners, digest shapes, updates, cancels, duplicates, and restarts.
  const propPath = join(directory, 'prop.db')
  let seed = 20261230
  const rand = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed * n / 2 ** 32) }
  const owners = [
    { namespaceId: 'ns-1', conversationId: 'c-1' },
    { namespaceId: 'ns-1', conversationId: 'c-2' },
    { namespaceId: 'ns-2', conversationId: 'c-1' },
  ]
  const digests = [
    () => '',
    () => `d-${rand(1e9)}`,
    () => 'x'.repeat(256 + rand(1024)),
    () => `["a",{"k":"中文🌊\\n\\"\\\\","u":undefined,"n":${rand(99)}}]`,
    () => `nul-\u0000-${rand(999)}`,
    () => `lone-\ud800-${rand(999)}`,
    () => null,
    () => rand(10000),
    () => ({ nested: rand(10) }),
    () => undefined,
  ]
  const oracle = new Map()
  const initialEvents = new Map()
  const initialOps = new Map()
  const activeLocks = new Map()
  const terminal = new Set(['completed', 'failed', 'cancelled'])
  const reopen = () => { repo?.close(); repo = createTaskRepository({ dbPath: propPath, DatabaseSync, now: () => 1800000000000 }) }
  reopen()
  for (let i = 0; i < 200; i++) {
    const tOwner = owners[rand(owners.length)]
    const oOwner = rand(10) === 0 ? owners[rand(owners.length)] : tOwner
    const id = `g-${i}`
    const opId = `gop-${i}`
    const hasDigest = rand(8) !== 0
    const digest = digests[rand(digests.length)]()
    const opDigest = rand(5) === 0 ? `mismatch-${rand(1e6)}` : (typeof digest === 'string' || typeof digest === 'number' ? digest : `fallback-${i}`)
    const kind = rand(12) === 0 ? 'cancel' : 'start'
    const resource = rand(3) === 0 ? `shared-${rand(12)}` : null
    const task = { id, operationId: opId, owner: tOwner, sourceInputId: `in-${i}`, adapter: 'prop', command: { name: 'run', args: { i, u: undefined } }, resources: resource ? [resource] : [], status: 'accepted', version: 1, createdAt: i, updatedAt: i }
    if (hasDigest) task.commandDigest = digest
    const res = repo.createTask(task, { id: opId, taskId: id, kind, owner: oOwner, commandDigest: opDigest, createdAt: i })
    if (resource && activeLocks.has(resource)) {
      assert.equal(res.busy, true)
      continue
    }
    assert.equal(res.duplicate, false)
    const stored = jsonClone(task)
    oracle.set(id, { task: stored, owner: tOwner, opId, opOwner: oOwner, kind, opDigest: String(opDigest) })
    if (resource) activeLocks.set(resource, id)
    initialEvents.set(id, rawEvents(propPath, id))
    initialOps.set(opId, rawOpRow(propPath, opId))
    const canElide = hasDigest && typeof digest === 'string' && digest.isWellFormed() && kind === 'start' && oOwner.namespaceId === tOwner.namespaceId && oOwner.conversationId === tOwner.conversationId && String(opDigest) === digest
    const raw = rawTaskRow(propPath, id)
    assert.equal(raw.command_digest_elided, canElide ? 1 : 0, `create elide invariant for ${id}`)
    assert.equal(Object.hasOwn(JSON.parse(raw.payload_json), 'commandDigest'), !canElide && hasDigest && digest !== undefined)
    assertExactTask(repo.getTask(id), stored, `create readback for ${id}`)
  }
  const ids = [...oracle.keys()]
  for (let step = 0; step < 300; step++) {
    if (step % 75 === 0) reopen()
    const id = ids[rand(ids.length)]
    const entry = oracle.get(id)
    const action = rand(4)
    if (action === 0 && !terminal.has(entry.task.status)) {
      const patch = { summary: `step-${step}` }
      const roll = rand(6)
      if (roll === 0) patch.commandDigest = digests[rand(digests.length)]()
      else if (roll === 1) patch.commandDigest = entry.opDigest
      else if (roll === 2) patch.status = ['running', 'outcome-unknown', 'completed', 'failed'][rand(4)]
      const updated = repo.updateTask(id, entry.task.version, patch, `ev.${step}`)
      assert.ok(updated)
      entry.task = jsonClone({ ...entry.task, ...patch, version: entry.task.version + 1, updatedAt: 1800000000000 })
      if (terminal.has(entry.task.status)) for (const r of entry.task.resources) activeLocks.delete(r)
    } else if (action === 1 && !terminal.has(entry.task.status)) {
      const cOpId = `gc-${step}`
      const cDigest = `cd-${step}`
      const res = repo.recordCancelIntent({ operation: { id: cOpId, taskId: id, kind: 'cancel', owner: entry.owner, commandDigest: cDigest, createdAt: step }, expectedVersion: entry.task.version })
      assert.equal(res.duplicate, false)
      entry.task = jsonClone({ ...entry.task, status: 'stopping', cancelOperationId: cOpId, summary: 'stop requested', version: entry.task.version + 1, updatedAt: 1800000000000 })
      assert.equal(repo.getOperation(cOpId).commandDigest, cDigest)
      assertExactTask(repo.getOperation(cOpId).task, entry.task, `cancel op readback for ${id}`)
    } else if (action === 2) {
      assertExactTask(repo.getOperation(entry.opId).task, entry.task, `op readback for ${id}`)
    } else {
      assertExactTask(repo.getTask(id), entry.task, `get readback for ${id}`)
    }
    const raw = rawTaskRow(propPath, id)
    const canElide = Object.hasOwn(entry.task, 'commandDigest')
      && typeof entry.task.commandDigest === 'string'
      && entry.task.commandDigest.isWellFormed()
      && entry.kind === 'start'
      && entry.opOwner.namespaceId === entry.owner.namespaceId
      && entry.opOwner.conversationId === entry.owner.conversationId
      && entry.opDigest === entry.task.commandDigest
    assert.equal(raw.command_digest_elided, canElide ? 1 : 0, `step ${step} elide invariant for ${id}`)
    assert.equal(Object.hasOwn(JSON.parse(raw.payload_json), 'commandDigest'), !canElide && Object.hasOwn(entry.task, 'commandDigest'))
  }
  reopen()
  const all = repo.listAllTasks()
  assert.equal(all.length, oracle.size)
  for (const task of all) assertExactTask(task, oracle.get(task.id).task, `final listAllTasks ${task.id}`)
  for (const o of owners) {
    const ownedTasks = repo.listTasks(o)
    for (const t of ownedTasks) {
      assert.deepStrictEqual(t.owner, o)
      assertExactTask(t, oracle.get(t.id).task, `final listTasks ${t.id}`)
    }
  }
  for (const [id, before] of initialEvents) {
    const after = rawEvents(propPath, id)
    assert.deepStrictEqual(after.slice(0, before.length), before, `events append-only for ${id}`)
  }
  for (const [opId, before] of initialOps) {
    assert.deepStrictEqual(rawOpRow(propPath, opId), before, `start receipt immutable for ${opId}`)
  }
  repo.close(); repo = null
  const finalDb = new DatabaseSync(propPath)
  assert.equal(finalDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(finalDb.prepare('PRAGMA foreign_key_check').get(), undefined)
  finalDb.close()
} finally { triggerDb?.close(); repo?.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
console.log('task sqlite ok')
