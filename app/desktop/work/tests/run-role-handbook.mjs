import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { openDatabase } from '../database.js'
import { createMemories } from '../memories/index.js'

function fixture(t, { enabled = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-role-')))
  const directory = join(root, 'desktop')
  mkdirSync(directory, { mode: 0o700 })
  const database = openDatabase(directory)
  const service = createMemories({ ...database, directory, enabled: () => enabled })
  t.after(async () => {
    await service.close()
    database.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  return { directory, db: database.db, database, service }
}

test('role handbook is scoped by role and project, deduplicates evidence and persists preferences for later tasks', t => {
  const f = fixture(t)
  assert.equal(f.service.rememberRolePreference({ roleId: 'coding', topic: 'change-scope', preference: 'Use small, reviewable changes.' }), true)
  assert.equal(f.service.rememberRolePreference({ roleId: 'coding', topic: 'change-scope', preference: 'Use small, reviewable changes.' }), false, 'same value is a no-op')
  assert.equal(f.service.rememberRolePreference({ roleId: 'coding', projectId: 'memory-project', topic: 'validation', preference: 'Run the focused suite.' }), true)
  const expected = f.service.readRoleHandbook('coding', 'memory-project')
  assert.match(expected, /Use small, reviewable changes/)
  assert.match(expected, /Run the focused suite/)
  assert.doesNotMatch(f.service.readRoleHandbook('review', 'memory-project'), /reviewable|focused suite/)
  assert.doesNotMatch(f.service.readRoleHandbook('coding', 'other-project'), /Run the focused suite/)
  assert.equal(f.service.rememberRolePreference({ roleId: 'coding', projectId: 'memory-project', topic: 'validation',
    preference: 'Run the focused suite.' }), false, 'same explicit preference is a no-op')
})

test('pausing conversation memory leaves authorized role handbook reads and writes available', t => {
  const { service } = fixture(t)
  const entry = { roleId: 'coding', topic: 'validation', preference: 'Run focused checks.' }
  service.rememberRolePreference(entry)
  service.handle({ action: 'setSettings', useMemories: false })
  assert.match(service.readRoleHandbook('coding'), /Run focused checks/)
  assert.equal(service.rememberRolePreference({ ...entry, preference: 'Check both platforms.' }), true)
  assert.match(service.readRoleHandbook('coding'), /Check both platforms/)
  assert.throws(() => service.readRoleHandbook('missing'), /角色已不存在/)
  assert.equal(service.status().useMemories, false)
  service.handle({ action: 'setSettings', useMemories: true })
  assert.match(service.readRoleHandbook('coding'), /Check both platforms/)
})

test('route changes and memory reset preserve explicit handbooks, role deletion clears them', async t => {
  const f = fixture(t)
  f.service.rememberRolePreference({ roleId: 'coding', topic: 'diff-style', preference: 'Prefer concise diffs.' })
  f.db.prepare("UPDATE agentRole SET providerId='agy',model='gemini-2.5-pro',effort='' WHERE id='coding'").run()
  assert.match(f.service.readRoleHandbook('coding'), /Prefer concise diffs/)
  assert.equal(f.service.removeRoleHandbook('coding'), true)
  assert.equal(f.service.readRoleHandbook('coding'), '')
  f.service.rememberRolePreference({ roleId: 'coding', topic: 'test-scope', preference: 'Keep tests focused.' })
  f.db.prepare("DELETE FROM agentRole WHERE id='fast'").run()
  await f.service.handle({ action: 'reset' })
  assert.match(f.service.readRoleHandbook('coding'), /Keep tests focused/)
  assert.equal(f.db.prepare("SELECT 1 FROM agentRole WHERE id='fast'").get(), undefined,
    'memory reset does not recreate a deleted preset role')
})

test('disabled memory restart can remove an old handbook without initializing storage; absent storage remains absent', async t => {
  const f = fixture(t)
  const entry = { roleId: 'coding', topic: 'validation', preference: 'Run focused checks.' }
  assert.equal(f.service.rememberRolePreference(entry), true)
  await f.service.close()
  const restartedDisabled = createMemories({ ...f.database, directory: f.directory,
    enabled: () => false })
  try {
    for (const service of [f.service, restartedDisabled]) {
      assert.throws(() => service.readRoleHandbook('coding'), /工作台记忆未启用/)
      assert.throws(() => service.rememberRolePreference(entry), /工作台记忆未启用/)
    }
    assert.equal(restartedDisabled.removeRoleHandbook('coding'), true)
    assert.equal(restartedDisabled.removeRoleHandbook('coding'), false)
    const handbookRoot = join(f.directory, DESKTOP.files.workDirectory, DESKTOP.files.workMemories,
      DESKTOP.work.memories.roleHandbooksDirectory)
    assert.equal(existsSync(join(handbookRoot, 'coding')), false)
  } finally { await restartedDisabled.close() }

  const absent = fixture(t, { enabled: false })
  const handbookRoot = join(absent.directory, DESKTOP.files.workDirectory, DESKTOP.files.workMemories,
    DESKTOP.work.memories.roleHandbooksDirectory)
  assert.equal(existsSync(handbookRoot), false)
  assert.equal(absent.service.removeRoleHandbook('coding'), false)
  assert.equal(existsSync(handbookRoot), false, 'cleanup lookup must not create the memory or handbook directory')
})

test('schema 35 child history migrates with an unassigned legacy role', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-role-handbook-migration-')))
  const directory = join(root, 'desktop')
  mkdirSync(directory, { mode: 0o700 })
  const old = openDatabase(directory)
  const now = new Date().toISOString()
  old.db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)')
    .run('legacy-project', 'Legacy fixture', root, 'legacy-device', 'legacy-inode')
  old.db.prepare(`INSERT INTO thread(id,projectId,provider,draft,updatedAt,turnId,memoryMode)
    VALUES('4faaf45f-5a12-468e-a214-2020d8809923','legacy-project','codex','',?,'5faaf45f-5a12-468e-a214-2020d8809924','enabled')`).run(now)
  old.db.prepare(`INSERT INTO turn(id,threadId,inputId,status,error,updatedAt,startedAt)
    VALUES('5faaf45f-5a12-468e-a214-2020d8809924','4faaf45f-5a12-468e-a214-2020d8809923','legacy-input','completed','',?,?)`).run(now, now)
  old.db.prepare(`INSERT INTO message(id,threadId,turnId,role,title,text,status)
    VALUES('legacy-agent','4faaf45f-5a12-468e-a214-2020d8809923','5faaf45f-5a12-468e-a214-2020d8809924','agent','','Old child history','completed')`).run()
  old.db.prepare(`INSERT INTO agentThread(messageId,nativeTurnId,childId,revision,nativeSessionId,instanceId,model,roleId)
    VALUES('legacy-agent',NULL,'agt_33333333333333333333333333333333',1,'legacy-session','codex.lab','gpt-5.4','coding')`).run()
  old.db.exec('ALTER TABLE agentThread DROP COLUMN roleId; PRAGMA user_version=35;')
  old.close()
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))

  const migrated = openDatabase(directory)
  try {
    assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.ok(migrated.db.prepare('PRAGMA table_info(agentThread)').all().some(column => column.name === 'roleId'))
    assert.equal(migrated.db.prepare("SELECT roleId FROM agentThread WHERE messageId='legacy-agent'").get().roleId, null)
  } finally { migrated.close() }
})
