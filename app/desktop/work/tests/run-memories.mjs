import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { openDatabase } from '../database.js'
import { createMemories } from '../memories/index.js'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.js'

const uuidA = '7daaf45f-5a12-468e-a214-2020d8809920'

function tempDirectory(t, prefix = 'cf-memory-test-', close) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), prefix))
  if (close) t.after(close)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  return root
}

test('redaction covers credentials and complete multiline environment values without swallowing later logs', () => {
  const input = [
    'set X_TOKEN="line one',
    'line two"',
    'ordinary log line',
    'Authorization: Bearer abcdefghijklmnop',
    'api_key=sk-proj-abcdefghijklmnop',
    'url https://alice:secret@example.invalid/path',
    '-----BEGIN PRIVATE KEY-----',
    'private bytes',
    '-----END PRIVATE KEY-----',
  ].join('\n')
  const clean = redactSecrets(input)
  assert.equal((clean.match(/\[REDACTED_SECRET\]/g) ?? []).length, 5)
  assert.match(clean, /ordinary log line/)
  assert.doesNotMatch(clean, /line one|line two|abcdefgh|sk-proj|alice:secret|private bytes/)

  const unclosed = redactSecrets('set X_TOKEN="unfinished\nordinary log line')
  assert.doesNotMatch(unclosed, /unfinished/)
  assert.match(unclosed, /ordinary log line/)

  const cookieForms = [
    '{Cookie: \'id=json-id-secret; session=json-session-secret\'}',
    '{"Cookie": "id=quoted-id-secret; session=quoted-session-secret"}',
    'Cookie: opaque-cookie-secret',
    'Set-Cookie: sid=set-cookie-secret; Path=/; HttpOnly',
    'Set-Cookie: opaque-set-cookie-secret; Path=/',
    'Cookie: "unclosed-cookie-secret',
  ]
  for (const value of cookieForms) {
    const cleanCookie = redactSecrets(value)
    assert.doesNotMatch(cleanCookie, /json-id-secret|json-session-secret|quoted-id-secret|quoted-session-secret|opaque-cookie-secret|set-cookie-secret|unclosed-cookie-secret/)
    assert.equal(redactSecrets(cleanCookie), cleanCookie)
  }
  assert.equal(redactSecrets(cookieForms[0]), "{Cookie: '[REDACTED_SECRET]'}")
  assert.match(redactSecrets(cookieForms[2]), /^Cookie: \[REDACTED_SECRET\]$/)
  assert.match(redactSecrets(cookieForms[3]), /^Set-Cookie: \[REDACTED_SECRET\]$/)
  assert.match(redactSecrets(cookieForms[4]), /^Set-Cookie: \[REDACTED_SECRET\]$/)
  assert.equal(redactSecrets(cookieForms[5]), 'Cookie: "[REDACTED_SECRET]')
  const authHeader = redactSecrets('{"Authorization":"Bearer json-auth-secret"}')
  assert.doesNotMatch(authHeader, /json-auth-secret/)
  assert.match(authHeader, /"Authorization":"\[REDACTED_SECRET\]"/)
  const spacedJsonHeaders = redactSecrets('{"Cookie" : "spaced-cookie-secret", "Authorization" : "Bearer spaced-auth-secret", "keep" : "tail"}')
  assert.doesNotMatch(spacedJsonHeaders, /spaced-cookie-secret|spaced-auth-secret/)
  assert.match(spacedJsonHeaders, /"keep" : "tail"/)
  const diffHeaders = redactSecrets('+Cookie: added-cookie-secret\n-Authorization: Bearer removed-auth-secret')
  assert.doesNotMatch(diffHeaders, /added-cookie-secret|removed-auth-secret/)
  assert.match(diffHeaders, /^\+Cookie: \[REDACTED_SECRET\]\n-Authorization: \[REDACTED_SECRET\]$/)
  assert.equal(redactSecrets('Basic setup is documented for this project.'), 'Basic setup is documented for this project.')
  const unclosedCli = redactSecrets('--token "unfinished-cli-secret\nordinary log line')
  assert.doesNotMatch(unclosedCli, /unfinished-cli-secret/)
  assert.match(unclosedCli, /ordinary log line/)

  const proseHeader = redactSecrets('This sentence documents Cookie: prose-cookie-secret and keeps the remaining explanation.')
  assert.doesNotMatch(proseHeader, /prose-cookie-secret/)
  assert.match(proseHeader, /and keeps the remaining explanation\./)
  const inlineCookieList = redactSecrets('The Cookie: session=inline-first-secret; cf_clearance=inline-second-secret and this explanation stays.')
  assert.doesNotMatch(inlineCookieList, /inline-first-secret|inline-second-secret/)
  assert.equal(inlineCookieList, 'The Cookie: [REDACTED_SECRET] and this explanation stays.')
})

test('redaction preserves command boundaries and quoted envelopes, and is idempotent', () => {
  const command = [
    'curl --api-key=cli-api-secret --token cli-token-secret --password="quoted-password-secret"',
    '--client-secret="first-line-client-secret',
    'second-line-client-secret" --mode secure',
    "-H 'Cookie: sid=single-session-secret; refresh_token=single-refresh-secret; theme=light' --retry 2",
    '-H "Cookie: csrf=double-csrf-secret; session=double-session-secret" --output response.json',
    '-H "Authorization: OAuth auth-payload-secret" --mode secure',
    'Cookie: sid=header-secret; theme=light',
    'ordinary log line --mode normal',
  ].join('\n')
  const clean = redactSecrets(command)
  for (const secret of [
    'cli-api-secret', 'cli-token-secret', 'quoted-password-secret', 'first-line-client-secret',
    'second-line-client-secret', 'single-session-secret', 'auth-payload-secret',
    'single-refresh-secret', 'double-csrf-secret', 'double-session-secret', 'header-secret',
  ]) assert.doesNotMatch(clean, new RegExp(secret))
  assert.match(clean, /--api-key=\[REDACTED_SECRET\]/)
  assert.match(clean, /--token \[REDACTED_SECRET\]/)
  assert.match(clean, /--password="\[REDACTED_SECRET\]"/)
  assert.match(clean, /--client-secret="\[REDACTED_SECRET\]" --mode secure/)
  assert.match(clean, /'Cookie: \[REDACTED_SECRET\]' --retry 2/)
  assert.match(clean, /"Cookie: \[REDACTED_SECRET\]" --output response\.json/)
  assert.match(clean, /"Authorization: \[REDACTED_SECRET\]" --mode secure/)
  assert.match(clean, /Cookie: \[REDACTED_SECRET\]\nordinary log line --mode normal/)
  assert.equal(redactSecrets(clean), clean)

  const technicalFields = [
    'primary_key: "id"',
    'cache_key: "user:123"',
    'i18n_key: "nav.home"',
    'shortcut_key=Cmd+K',
    'public_key: "ssh-ed25519 AAAA"',
    'token: 4096',
    'token: "4096"',
    'max_token: 8192',
    'cli --key foo --mode dev',
  ].join('\n')
  assert.equal(redactSecrets(technicalFields), technicalFields)
  assert.match(redactSecrets('secret_key=my-secret-value'), /secret_key=\[REDACTED_SECRET\]/)
  assert.match(redactSecrets('access_token: 123456'), /access_token: \[REDACTED_SECRET\]/)

  const escapedArgument = String.raw`--token escaped\ whitespace" with quote"' and' --mode keep`
  const escapedClean = redactSecrets(escapedArgument)
  assert.equal(escapedClean, '--token [REDACTED_SECRET] --mode keep')
  const equalsDashArgument = redactSecrets(String.raw`--token=--synthetic-flag\ with-space --mode keep`)
  assert.equal(equalsDashArgument, '--token=[REDACTED_SECRET] --mode keep')
  const multilineArgument = redactSecrets('--token "first line secret\nsecond line secret" --mode keep')
  assert.equal(multilineArgument, '--token "[REDACTED_SECRET]" --mode keep')
})

function seedConversation(db, directory) {
  const projectId = 'project-memory-test'
  const threadId = uuidA
  const turnId = 'turn-memory-test'
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)')
    .run(projectId, 'Memory fixture', join(directory, 'repo'), 'device', 'inode')
  db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES(?,?,?,?,?)')
    .run(threadId, projectId, 'codex', 'preserve this draft', '2026-12-22T10:00:00.000Z')
  db.prepare('INSERT INTO turn(id,threadId,inputId,status,error,updatedAt) VALUES(?,?,?,?,?,?)')
    .run(turnId, threadId, 'input-memory-test', 'completed', '', '2026-12-22T10:00:00.000Z')
  db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
    .run('message-memory-test', threadId, turnId, 'user', '', 'preserve this message', 'completed')
  return threadId
}

test('v43 仅在确认后串行补录未接入的旧会话，处理用户消息与完整最终回复，失败保留进度和原因', async t => {
  const directory = tempDirectory(t)
  const old = openDatabase(directory)
  try {
    seedConversation(old.db, directory)
    old.db.exec(`
      ALTER TABLE thread DROP COLUMN memoryHistoryThrough;
      ALTER TABLE episodeStream DROP COLUMN failureReason;
      ALTER TABLE thread ADD COLUMN memoryMode TEXT NOT NULL DEFAULT 'enabled' CHECK(memoryMode IN ('enabled','disabled'));
      INSERT INTO message(id,threadId,turnId,role,title,text,status,phase)
        SELECT 'process',threadId,id,'assistant','','过程','start','commentary' FROM turn;
      INSERT INTO message(id,threadId,turnId,role,title,text,status)
        SELECT 'step',threadId,id,'step','','工具输出','completed' FROM turn;
      INSERT INTO message(id,threadId,turnId,role,title,text,status,phase)
        SELECT 'answer',threadId,id,'assistant','','最终','start','final_answer' FROM turn;
      INSERT INTO message(id,threadId,turnId,role,title,text,status)
        SELECT 'end',threadId,id,'assistant','','答复','continuation' FROM turn;
      PRAGMA user_version=43;
    `)
    for (const id of ['other','off','enrolled','failed','retry','disabledLater']) {
      old.db.prepare(`INSERT INTO thread(id,projectId,provider,draft,updatedAt,memoryMode)
        SELECT ?,projectId,provider,'',updatedAt,? FROM thread WHERE id=?`).run(id, id === 'off' ? 'disabled' : 'enabled', uuidA)
      old.db.prepare(`INSERT INTO turn(id,threadId,inputId,status,updatedAt,retrySuggested)
        SELECT ?,?,?,?,updatedAt,? FROM turn WHERE id='turn-memory-test'`)
        .run(id,id,id,id === 'failed' ? 'failed' : 'completed',Number(id === 'retry'))
      old.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,'user','',?,'completed')")
        .run(id,id,id,id)
    }
    old.db.exec("INSERT INTO episodeStream(id,threadId) VALUES('enrolled','enrolled')")
  } finally { old.close() }
  const calls = []
  let offline = true, running = 0, maximum = 0
  const textGeneration = { async runPrompt(_, prompt) {
    const rows = JSON.parse(prompt.split('\n').at(-1)).messages.map(({ role, text }) => [role,text])
    calls.push(rows)
    maximum = Math.max(maximum, ++running)
    await Promise.resolve()
    running--
    if (offline && rows.length === 2) throw new Error('offline')
    return '{"events":[]}'
  } }
  const start = database => createMemories({ ...database, directory, enabled: () => true, textGeneration })
  let database = openDatabase(directory)
  let service = start(database)
  try {
    const { db } = database
    assert.equal(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryMode'), false)
    assert.equal(db.prepare('SELECT memoryHistoryThrough FROM thread WHERE id=?').get('off').memoryHistoryThrough, null)
    assert.equal(service.status().historyCount, 3)
    assert.equal(service.status().pendingCount, 0)
    assert.equal(service.setThreadMode, undefined)
    assert.equal(calls.length, 0)
    service.handle({ action: 'setSettings', useMemories: false })
    assert.throws(() => service.handle({ action: 'importHistory' }))
    db.exec(`INSERT INTO message(id,threadId,turnId,role,title,text,status)
      SELECT 'late',threadId,id,'user','','升级后暂停期间的消息','completed' FROM turn WHERE id='turn-memory-test'`)
    service.handle({ action: 'setSettings', useMemories: true })
    assert.throws(() => service.handle({ action: 'importHistory', extra: true }))
    const status = service.handle({ action: 'importHistory' })
    assert.equal(status.historyCount, 0)
    assert.equal(status.pendingCount, 4)
    db.prepare("UPDATE episodeStream SET failureReason='response' WHERE threadId=?").run(uuidA)
    assert.equal(service.status().lastError, '')
    service.handle({ action: 'importHistory' })
    await service.idle()
    assert.equal(maximum, 1)
    assert.deepEqual(calls.sort((a, b) => a.length - b.length || a[0][1].localeCompare(b[0][1])), [
      [['user','disabledLater']], [['user','other']], [['user','preserve this message'],['assistant','最终答复']],
    ])
    assert.equal(service.status().failureReason, 'model')
    assert.equal(service.status().pendingCount, 2)
    await service.close()
    database.close()
    database = openDatabase(directory)
    offline = false
    service = start(database)
    assert.equal(service.status().historyCount, 0)
    assert.equal(service.status().failureReason, 'model')
    service.onCompaction({ threadId: uuidA })
    await service.idle()
    assert.equal(calls.length, 4)
    assert.deepEqual(calls[3], calls[2])
    assert.equal(service.status().failureReason, '')
    assert.equal(service.status().pendingCount, 0)
    await service.handle({ action: 'reset' })
    assert.equal(service.status().historyCount, 0)
  } finally { await service.close(); database.close() }
})

test('schema 30 preserves conversations without replaying history or creating retired memory jobs', t => {
  const directory = tempDirectory(t, 'cf-memory-migration-', () => migrated.close())
  const store = openDatabase(directory)
  const threadId = seedConversation(store.db, directory)
  store.close()

  const databasePath = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const legacy = new DatabaseSync(databasePath)
  legacy.exec(`
    ALTER TABLE settings DROP COLUMN useMemories;
    DROP TABLE episodeInput;
    DROP TABLE episodeStream;
    PRAGMA user_version = 30;
  `)
  legacy.close()

  const migrated = openDatabase(directory)
  assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  assert.equal(migrated.db.prepare('SELECT draft FROM thread WHERE id=?').get(threadId).draft, 'preserve this draft')
  assert.equal(migrated.db.prepare('SELECT text FROM message WHERE id=?').get('message-memory-test').text, 'preserve this message')
  assert.equal(migrated.db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryMode'), false)
  assert.equal(migrated.db.prepare('SELECT useMemories FROM settings').get().useMemories, 1)
  assert.equal(migrated.db.prepare('SELECT count(*) n FROM episodeInput').get().n, 0)
  assert.equal(migrated.db.prepare('SELECT count(*) n FROM episodeStream').get().n, 0)
  assert.equal(migrated.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('memoryStage1','memoryJob')").get().n, 0)
  assert.equal(migrated.db.prepare("SELECT count(*) n FROM pragma_table_info('turn') WHERE name LIKE 'memory%'").get().n, 0)
})

test('升级旧工作库保留原文件和停用选择，不把旧摘要转成新记忆', t => {
  const directory = tempDirectory(t, 'cf-memory-legacy-', () => migrated.close())
  const old = openDatabase(directory)
  old.db.exec(`
    DROP TABLE episodeInput;
    DROP TABLE episodeStream;
    ALTER TABLE settings ADD COLUMN generateMemories INTEGER NOT NULL DEFAULT 1;
    UPDATE settings SET useMemories=0;
    CREATE TABLE memoryStage1(threadId TEXT, rawMemory TEXT);
    INSERT INTO memoryStage1 VALUES('legacy', 'untouched');
    PRAGMA user_version=40;
  `)
  old.close()
  const migrated = openDatabase(directory)
  assert.equal(migrated.db.prepare('SELECT useMemories FROM settings').get().useMemories, 0)
  assert.equal(migrated.db.prepare('SELECT rawMemory FROM memoryStage1').get().rawMemory, 'untouched')
  for (const table of ['episodeStream', 'episodeInput']) {
    assert.equal(migrated.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0)
  }
})

test('schema 40 preserves the opt-out from automatic generation even when reading was enabled', t => {
  const directory = tempDirectory(t)
  const old = openDatabase(directory)
  try {
    old.db.exec(`
      DROP TABLE episodeInput;
      DROP TABLE episodeStream;
      ALTER TABLE settings ADD COLUMN generateMemories INTEGER NOT NULL DEFAULT 1;
      UPDATE settings SET useMemories=1,generateMemories=0;
      PRAGMA user_version=40;
    `)
  } finally { old.close() }
  const migrated = openDatabase(directory)
  try {
    assert.equal(migrated.db.prepare('SELECT useMemories FROM settings').get().useMemories, 0)
  } finally { migrated.close() }
})

test('schema 41 applies the legacy opt-out once and drops only unbound extraction references', t => {
  const directory = tempDirectory(t)
  const old = openDatabase(directory)
  try {
    const threadId = seedConversation(old.db, directory)
    old.db.prepare("INSERT INTO episodeStream(id,threadId,count) VALUES('stream',?,2)").run(threadId)
    old.db.exec(`
      ALTER TABLE settings ADD COLUMN generateMemories INTEGER NOT NULL DEFAULT 1;
      UPDATE settings SET useMemories=1,generateMemories=0;
      INSERT INTO episodeInput(messageId,stream) VALUES('message-memory-test','stream');
      PRAGMA user_version=41;
    `)
  } finally { old.close() }
  const migrated = openDatabase(directory)
  try {
    const { db } = migrated
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.equal(db.prepare('SELECT useMemories FROM settings').get().useMemories, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM episodeInput').get().n, 0)
    assert.equal(db.prepare('SELECT count FROM episodeStream WHERE threadId=?').get(uuidA).count, 2)
    assert.equal(db.prepare('SELECT text FROM message').get().text, 'preserve this message')
    db.exec(`
      UPDATE settings SET useMemories=1;
      INSERT INTO episodeInput(messageId,stream) VALUES('message-memory-test','stream');
    `)
  } finally { migrated.close() }
  const reopened = openDatabase(directory)
  try {
    assert.equal(reopened.db.prepare('SELECT useMemories FROM settings').get().useMemories, 1)
    assert.equal(reopened.db.prepare('SELECT messageId FROM episodeInput').get().messageId, 'message-memory-test')
  } finally { reopened.close() }
})

test('v42 升级后保留排队原话，移除路由字段，不自动整理仅供引用或提示重试的输入', t => {
  const directory = tempDirectory(t)
  const old = openDatabase(directory)
  try {
    const thread = seedConversation(old.db, directory)
    old.db.prepare("INSERT INTO episodeStream(id,threadId) VALUES('stream',?)").run(thread)
    old.db.exec(`
      ALTER TABLE episodeInput ADD COLUMN generation TEXT;
      ALTER TABLE episodeInput ADD COLUMN model TEXT;
      INSERT INTO episodeInput VALUES('message-memory-test','stream','old-generation','old-model');
      INSERT INTO turn(id,threadId,inputId,status,updatedAt,retrySuggested)
        SELECT 'retry',threadId,'retry-input','completed',updatedAt,1 FROM turn WHERE id='turn-memory-test';
      INSERT INTO message(id,threadId,turnId,role,title,text,status)
        SELECT 'warning',threadId,'retry','user','','retry me','completed' FROM turn WHERE id='retry';
      INSERT INTO episodeInput VALUES('warning','stream','','broken-model');
      INSERT INTO message(id,threadId,turnId,role,title,text,status)
        SELECT 'quote',threadId,id,'user','','quote only','completed' FROM turn WHERE id='turn-memory-test';
      INSERT INTO episodeInput VALUES('quote','stream',NULL,NULL);
      PRAGMA user_version=42;
    `)
  } finally { old.close() }
  const migrated = openDatabase(directory)
  try {
    const { db } = migrated
    assert.deepEqual(db.prepare('PRAGMA table_info(episodeInput)').all().map(c => c.name), ['messageId', 'stream'])
    assert.deepEqual(db.prepare('SELECT messageId FROM episodeInput').all().map(r => r.messageId), ['message-memory-test'])
    assert.equal(db.prepare('SELECT count(*) n FROM message').get().n, 3)
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
  } finally { migrated.close() }
})

test('v44 升级创建严格的注入计量表，历史轮次不补造数据，删除轮次级联清理', t => {
  const directory = tempDirectory(t, 'cf-turn-context-', () => migrated.close())
  const old = openDatabase(directory)
  try {
    seedConversation(old.db, directory)
    old.db.exec('DROP TABLE turnContext; PRAGMA user_version=44')
  } finally { old.close() }
  const migrated = openDatabase(directory)
  const { db } = migrated
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name='turnContext'").get().strict, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM turnContext').get().n, 0)
  db.exec('INSERT INTO turnContext(turnId,projectId) SELECT id,threadId FROM turn')
  assert.deepEqual(Object.values(db.prepare('SELECT residentChars,memoryToolChars,workbenchChars,otherChars FROM turnContext').get()), [0, 0, 0, 0])
  db.exec('DELETE FROM turn')
  assert.equal(db.prepare('SELECT count(*) n FROM turnContext').get().n, 0)
})

test('v48 新库无 memoryMode 列；v47 旧库移除该列、不回溯禁用期历史或恢复已分离记忆，且原禁用会话参与后续读写', async t => {
  const freshDir = tempDirectory(t, 'cf-memory-v48-fresh-')
  const fresh = openDatabase(freshDir)
  try {
    assert.equal(DESKTOP.work.schema, 51)
    assert.equal(fresh.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    const cols = new Set(fresh.db.prepare('PRAGMA table_info(thread)').all().map(c => c.name))
    assert.equal(cols.has('memoryMode'), false)
    assert.equal(cols.has('memoryHistoryThrough'), true)
    assert.equal(fresh.db.prepare('SELECT useMemories FROM settings').get().useMemories, 1)
  } finally { fresh.close() }

  const directory = tempDirectory(t, 'cf-memory-v47-upgrade-')
  const legacy = openDatabase(directory)
  try {
    const enabledId = seedConversation(legacy.db, directory)
    legacy.db.exec(`
      ALTER TABLE thread ADD COLUMN memoryMode TEXT NOT NULL DEFAULT 'enabled' CHECK(memoryMode IN ('enabled','disabled'));
      UPDATE thread SET memoryHistoryThrough=(SELECT seq FROM message WHERE id='message-memory-test') WHERE id='${enabledId}';
      INSERT INTO episodeStream(id,threadId,count) VALUES('s-enabled','${enabledId}',1);
      INSERT INTO episodeInput(messageId,stream) VALUES('message-memory-test','s-enabled');

      INSERT INTO thread(id,projectId,provider,draft,updatedAt,title,memoryMode)
        VALUES('disabled-stale','project-memory-test','codex','keep stale draft','2026-12-22T10:01:00.000Z','Disabled stale','disabled');
      INSERT INTO turn(id,threadId,inputId,status,error,updatedAt)
        VALUES('turn-disabled-stale','disabled-stale','in-stale','completed','','2026-12-22T10:01:00.000Z');
      INSERT INTO message(id,threadId,turnId,role,title,text,status)
        VALUES('msg-disabled-stale','disabled-stale','turn-disabled-stale','user','','old disabled text','completed');
      UPDATE thread SET memoryHistoryThrough=(SELECT seq FROM message WHERE id='msg-disabled-stale') WHERE id='disabled-stale';
      INSERT INTO episodeStream(id,threadId,count) VALUES('s-disabled-stale','disabled-stale',2);
      INSERT INTO episodeInput(messageId,stream) VALUES('msg-disabled-stale','s-disabled-stale');

      INSERT INTO thread(id,projectId,provider,draft,updatedAt,title,memoryMode)
        VALUES('disabled-detached','project-memory-test','codex','keep detached draft','2026-12-22T10:02:00.000Z','Disabled detached','disabled');
      INSERT INTO turn(id,threadId,inputId,status,error,updatedAt)
        VALUES('turn-disabled-detached','disabled-detached','in-detached','completed','','2026-12-22T10:02:00.000Z');
      INSERT INTO message(id,threadId,turnId,role,title,text,status)
        VALUES('msg-disabled-detached','disabled-detached','turn-disabled-detached','user','','detached period chat','completed');
      INSERT INTO episodeStream(id,threadId,count) VALUES('s-detached',NULL,5);

      PRAGMA user_version = 47;
    `)
  } finally { legacy.close() }

  for (let i = 0; i < 2; i++) {
    const opened = openDatabase(directory)
    try {
      const { db } = opened
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
      assert.equal(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryMode'), false)
      assert.equal(db.prepare('PRAGMA table_info(thread)').all().some(c => c.name === 'memoryHistoryThrough'), true)
      assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
      assert.ok(db.prepare('SELECT memoryHistoryThrough FROM thread WHERE id=?').get(uuidA).memoryHistoryThrough > 0)
      assert.equal(db.prepare("SELECT memoryHistoryThrough FROM thread WHERE id='disabled-stale'").get().memoryHistoryThrough, null)
      assert.equal(db.prepare("SELECT draft FROM thread WHERE id='disabled-stale'").get().draft, 'keep stale draft')
      assert.equal(db.prepare("SELECT text FROM message WHERE id='msg-disabled-stale'").get().text, 'old disabled text')
      assert.equal(db.prepare("SELECT draft FROM thread WHERE id='disabled-detached'").get().draft, 'keep detached draft')
      assert.equal(db.prepare("SELECT text FROM message WHERE id='msg-disabled-detached'").get().text, 'detached period chat')
      assert.equal(db.prepare("SELECT threadId FROM episodeStream WHERE id='s-detached'").get().threadId, null)
      assert.deepEqual(db.prepare('SELECT messageId, stream FROM episodeInput').all().map(r => ({ ...r })), [
        { messageId: 'message-memory-test', stream: 's-enabled' },
      ])
    } finally { opened.close() }
  }

  const database = openDatabase(directory)
  const service = createMemories({ ...database, directory, enabled: () => true })
  try {
    assert.equal(service.setThreadMode, undefined)
    assert.equal(service.status().historyCount, 1)
    assert.equal(service.status().pendingCount, 1)
    const activeTurn = service.beginTurn({ threadId: 'disabled-stale', turnId: 'turn-disabled-stale', signal: new AbortController().signal })
    assert.ok(activeTurn, 'formerly disabled session participates once memories are enabled')
    activeTurn.end(false)
    const detachedTurn = service.beginTurn({ threadId: 'disabled-detached', turnId: 'turn-disabled-detached', signal: new AbortController().signal })
    assert.ok(detachedTurn, 'formerly disabled detached session participates in subsequent turns')
    detachedTurn.end(false)
    service.handle({ action: 'setSettings', useMemories: false })
    assert.equal(service.beginTurn({ threadId: uuidA, turnId: 'turn-memory-test', signal: new AbortController().signal }), undefined)
    assert.equal(service.beginTurn({ threadId: 'disabled-stale', turnId: 'turn-disabled-stale', signal: new AbortController().signal }), undefined)
    service.handle({ action: 'setSettings', useMemories: true })
    const resumedTurn = service.beginTurn({ threadId: 'disabled-stale', turnId: 'turn-disabled-stale', signal: new AbortController().signal })
    assert.ok(resumedTurn)
    resumedTurn.end(false)
  } finally { await service.close(); database.close() }
})
