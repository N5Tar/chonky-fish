import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import './run-role-handbook.mjs'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { openDatabase } from '../database.js'
import { AGENT_AVATAR_IDS, isFixedAgentAvatarId, isValidAgentAvatarId, pickNextAgentAvatar } from '../algorithms/agent-avatars.js'
import { defaultAgentRoles, normalizeAgentRole } from '../algorithms/agent-routing.js'
import { defaults } from '../algorithms/provider-settings.js'
import { providerRuntime } from '../provider-runtime.js'
import { openWorkspace } from '../store.js'

function tempRoot(t, prefix = 'cf-agent-routing-', close) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  if (close) t.after(close)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  return root
}

function roleRow(db, id, providerId, model, effort) {
  db.prepare(`INSERT OR REPLACE INTO agentRole(id,title,providerId,model,effort,whenToUse,updatedAt)
    VALUES(?,?,?,?,?,?,?)`).run(id, id, providerId, model, effort, id + ' work', new Date().toISOString())
}

test('SQLite v31 upgrades idempotently and adds all role and turn fields', t => {
  const directory = join(tempRoot(t), 'work')
  mkdirSync(directory)
  const initial = openDatabase(directory)
  assert.equal(initial.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  initial.db.exec(`
    DROP TABLE agentRole;
    ALTER TABLE agentThread DROP COLUMN instanceId;
    ALTER TABLE agentThread DROP COLUMN model;
    ALTER TABLE turn DROP COLUMN selectedEffort;
    PRAGMA user_version=31;
  `)
  initial.close()

  const migrated = openDatabase(directory)
  assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  assert.deepEqual(new Set(migrated.db.prepare('PRAGMA table_info(agentRole)').all().map(row => row.name)),
    new Set(['id', 'title', 'providerId', 'model', 'effort', 'whenToUse', 'avatarId', 'updatedAt']))
  for (const table of ['agentThread', 'turn']) {
    const names = new Set(migrated.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name))
    for (const column of table === 'turn' ? ['selectedEffort'] : ['instanceId', 'model']) assert.ok(names.has(column))
  }
  migrated.close()

  const reopened = openDatabase(directory)
  assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
  assert.deepEqual(reopened.db.prepare('SELECT id FROM agentRole ORDER BY id').all().map(row => row.id),
    ['coding', 'fast', 'review', 'ui'], 'the agentRole migration seeds defaults once')
  reopened.close()
})

test('SQLite v32 drops manual pinning and preserves existing role settings', t => {
  const directory = tempRoot(t)
  const initial = openDatabase(directory)
  roleRow(initial.db, 'review', 'codex.lab', 'gpt-5.4', 'high')
  roleRow(initial.db, 'research', 'agy', 'gemini-2.5-pro', '')
  const previous = initial.db.prepare('SELECT * FROM agentRole ORDER BY id').all()
  initial.db.exec(`ALTER TABLE agentRole ADD COLUMN locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1));
    UPDATE agentRole SET locked=1 WHERE id='review';
    PRAGMA user_version=32;`)
  initial.close()
  const migrated = openDatabase(directory)
  try {
    assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.deepEqual(migrated.db.prepare('SELECT * FROM agentRole ORDER BY id').all(), previous)
  } finally { migrated.close() }
})

test('routing normalization enforces provider/model/effort rules', () => {
  let stamp = 0
  const context = {
    now: () => `t${++stamp}`,
    resolveProvider: id => ({ codex: 'codex', 'codex.lab': 'codex.lab', agy: 'agy' })[id] ?? '',
    driverOf: id => id.startsWith('codex') ? 'codex' : id === 'agy' ? 'agy' : '',
    models: id => id.startsWith('codex') ? [{ id: 'gpt-5.4' }] : id === 'agy' ? [{ id: 'gemini-2.5-pro' }] : [],
    isEffort: effort => ['low', 'medium', 'high', 'xhigh'].includes(effort),
  }
  const normalized = normalizeAgentRole({ id: 'UI', title: ' UI 角色 ', providerId: 'codex.lab',
    model: 'gpt-5.4', effort: 'high', whenToUse: '前端工作' }, context)
  assert.equal(normalized.id, 'ui')
  assert.equal(normalized.title, 'UI 角色')
  assert.equal(normalized.effort, 'high')
  assert.equal(normalizeAgentRole({ id: 'bad role', title: 'x', whenToUse: '' }, context), null)
  assert.equal(normalizeAgentRole({ id: 'ui', title: 'UI', providerId: 'gone', model: 'gpt-5.4',
    effort: 'high', whenToUse: '' }, context), null, 'unknown providers are discarded')
  assert.equal(normalizeAgentRole({ id: 'ui', title: 'UI', providerId: 'agy', model: 'missing',
    effort: 'high', whenToUse: '' }, context).model, '')
  assert.equal(normalizeAgentRole({ id: 'ui', title: 'UI', providerId: 'agy', model: 'gemini-2.5-pro',
    effort: 'high', whenToUse: '' }, context).effort, '')

  assert.deepEqual(defaultAgentRoles.map(role => role.id), ['coding', 'ui', 'review', 'fast'])
})

test('agent avatar catalog, selection, and v53->v54 migration keep auto defaults and reject invalid IDs', async t => {
  assert.equal(Object.isFrozen(AGENT_AVATAR_IDS), true)
  assert.deepEqual(AGENT_AVATAR_IDS, ['starfish', 'headphones', 'whale', 'shell', 'shark', 'puffer'])
  for (const id of AGENT_AVATAR_IDS) {
    assert.equal(isFixedAgentAvatarId(id), true)
    assert.equal(isValidAgentAvatarId(id), true)
  }
  assert.equal(isFixedAgentAvatarId(''), false)
  assert.equal(isValidAgentAvatarId(''), true)
  for (const bad of [null, undefined, 0, true, {}, [], 'dolphin', 'STARFISH', ' whale', '__proto__', 'constructor', 'toString']) {
    assert.equal(isFixedAgentAvatarId(bad), false)
    assert.equal(isValidAgentAvatarId(bad), false)
  }

  // First 6 auto picks stay distinct; random edge values clamp cleanly; legacy/unknown values are ignored.
  const used = []
  for (const sample of [0.99, 0, 1, -0.5, Number.NaN, 0.5]) {
    used.push(pickNextAgentAvatar(used, { random: () => sample }))
  }
  assert.equal(new Set(used).size, 6)
  assert.deepEqual(new Set(used), new Set(AGENT_AVATAR_IDS))
  // Most-recent-first input: once all 6 have been used, least recently used wins.
  assert.equal(pickNextAgentAvatar(['legacy', 'puffer', 'shark', 'shell', 'whale', 'headphones', 'starfish']), 'starfish')
  assert.equal(pickNextAgentAvatar(['starfish', 'starfish', 'whale'], { random: () => 0 }),
    pickNextAgentAvatar(['starfish', 'whale'], { random: () => 0 }))

  const context = {
    now: () => 't1',
    resolveProvider: id => id === 'agy' ? 'agy' : '',
    driverOf: id => id === 'agy' ? 'agy' : '',
    models: () => [{ id: 'gemini-2.5-pro' }],
    isEffort: () => false,
  }
  assert.equal(Object.hasOwn(normalizeAgentRole({ id: 'ui', title: 'UI', providerId: '', model: '', effort: '', whenToUse: '' }, context), 'avatarId'), false)
  assert.equal(normalizeAgentRole({ id: 'ui', title: 'UI', providerId: '', model: '', effort: '', whenToUse: '', avatarId: 'whale' }, context).avatarId, 'whale')
  assert.equal(normalizeAgentRole({ id: 'ui', title: 'UI', providerId: 'agy', model: 'gemini-2.5-pro', effort: '', whenToUse: '', avatarId: '' }, context).avatarId, '')
  for (const bad of [null, undefined, 1, true, 'octopus', 'WHALE', ' whale', '__proto__', 'constructor', {}]) {
    assert.equal(normalizeAgentRole({ id: 'ui', title: 'UI', providerId: '', model: '', effort: '', whenToUse: '', avatarId: bad }, context), null)
  }

  const directory = tempRoot(t, 'cf-agent-avatar-mig-')
  const old = openDatabase(directory)
  const ts = new Date().toISOString()
  old.db.prepare("INSERT INTO project(id,name,path,device,inode) VALUES('p1','P',?, '1', '1')").run(directory)
  old.db.prepare("INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES('th1','p1','codex','',?)").run(ts)
  old.db.prepare("INSERT INTO turn(id,threadId,inputId,provider,status,updatedAt) VALUES('tu1','th1','in1','codex','completed',?)").run(ts)
  old.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES('m1','th1','tu1','agent','Legacy','','completed')").run()
  old.db.prepare("INSERT INTO agentThread(messageId,nativeTurnId,childId,revision,nativeSessionId,instanceId,model,roleId) VALUES('m1',NULL,'agt_old',1,NULL,'codex','gpt-5.4','coding')").run()
  roleRow(old.db, 'coding', '', '', '')
  old.db.exec(`
    DROP INDEX IF EXISTS message_agent_timeline;
    ALTER TABLE agentRole DROP COLUMN avatarId;
    ALTER TABLE agentThread DROP COLUMN avatar;
    PRAGMA user_version=53;
  `)
  old.close()

  const migrated = openDatabase(directory)
  try {
    assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.equal(migrated.db.prepare("SELECT avatarId FROM agentRole WHERE id='coding'").get().avatarId, '')
    assert.equal(migrated.db.prepare("SELECT avatar FROM agentThread WHERE messageId='m1'").get().avatar, '')
    assert.ok(migrated.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='message_agent_timeline'").get())
    const plan = migrated.db.prepare(`EXPLAIN QUERY PLAN SELECT a.avatar FROM message m JOIN agentThread a ON a.messageId=m.id
      WHERE m.threadId='th1' AND m.role='agent' AND a.avatar<>'' ORDER BY m.seq DESC LIMIT 64`).all()
    assert.ok(plan.some(step => /message_agent_timeline/.test(step.detail)), JSON.stringify(plan))
  } finally { migrated.close() }
  const reopened = openDatabase(directory)
  try {
    assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, DESKTOP.work.schema)
    assert.equal(reopened.db.prepare("SELECT avatar FROM agentThread WHERE messageId='m1'").get().avatar, '')
  } finally { reopened.close() }
})

test('agentRoles migrates v52 settings, persists valid concurrency and falls back on damaged values', async t => {
  const directory = tempRoot(t, 'cf-agent-limit-', async () => { await workspace.close() })
  const old = openDatabase(directory)
  old.db.exec('ALTER TABLE settings DROP COLUMN maxConcurrentAgents; PRAGMA user_version=52')
  old.close()

  let workspace = openWorkspace({ directory, protectedRoots: [] })
  const request = input => workspace.handle({ requestId: randomUUID(), type: 'agentRoles', input })
  const read = () => request({ action: 'read' }).data
  const set = maxConcurrent => request({ action: 'setMaxConcurrent', maxConcurrent })
  const initial = read()
  assert.equal(initial.minConcurrent, 1)
  assert.equal(initial.maxConcurrentLimit, 8)
  assert.equal(initial.maxConcurrent, 8)
  assert.deepEqual(set(1).data, { ...initial, maxConcurrent: 1 })
  for (const value of [0, -1, 9, 1.5, '2', true, null, undefined, NaN, Infinity, {}, [2]]) {
    assert.equal(set(value).ok, false)
  }
  assert.equal(request({ action: 'setMaxConcurrent' }).ok, false)
  assert.equal(request({ action: 'setMaxConcurrent', maxConcurrent: 3, extra: true }).ok, false)
  assert.deepEqual(read(), { ...initial, maxConcurrent: 1 })
  assert.deepEqual(set(8).data, initial)
  assert.equal(set(3).ok, true)
  await workspace.close()
  workspace = openWorkspace({ directory, protectedRoots: [] })
  assert.deepEqual(read(), { ...initial, maxConcurrent: 3 })
  await workspace.close()

  const damaged = openDatabase(directory)
  damaged.db.exec('PRAGMA ignore_check_constraints=ON; UPDATE settings SET maxConcurrentAgents=9223372036854775807')
  damaged.close()
  workspace = openWorkspace({ directory, protectedRoots: [] })
  assert.deepEqual(read(), initial)
  assert.equal(Object.hasOwn(request({ action: 'read' }).state, 'maxConcurrentAgents'), false)
  assert.equal(set(2).data.maxConcurrent, 2)
})

test('agentRoles RPC validates and resets roles, and provider deletion clears routing in SQLite', async t => {
  const root = tempRoot(t, 'cf-agent-rpc-', async () => { await workspace.close() })
  const directory = join(root, 'work')
  mkdirSync(directory)
  const runtime = providerRuntime(directory, () => false)
  const released = []
  const runner = {
    ...runtime,
    notices: () => false,
    inspect(id) { return { ...runtime.inspect(id), available: true, reason: '', modelsStatus: 'ready' } },
    releaseInstance(id) { released.push(id) },
  }
  const workspace = openWorkspace({ runner, directory, protectedRoots: [] })
  const request = (type, input, ok = true) => {
    const result = workspace.handle({ requestId: randomUUID(), type, ...(input && { input }) })
    assert.equal(result.ok, ok, result.error)
    if (ok) assert.ok(result.data, JSON.stringify(result))
    return result.data
  }
  const roles = (action, body = {}, ok = true) => request('agentRoles', { action, ...body }, ok)

  const initial = roles('read')
  assert.equal(initial.roles.length, 4)
  assert.equal(initial.maxRoles, DESKTOP.work.crossAgents.maxRoles)
  assert.deepEqual(initial.roles.map(role => role.id), ['coding', 'fast', 'review', 'ui'])
  assert.deepEqual(roles('setMaxConcurrent', { maxConcurrent: 1 }), { ...initial, maxConcurrent: 1 })

  const added = roles('save', { role: { id: 'research', title: '资料整理', providerId: '', model: '', effort: 'high',
    whenToUse: '批量检索与归纳' } })
  assert.equal(added.roles.find(role => role.id === 'research').title, '资料整理')
  assert.equal(added.roles.find(role => role.id === 'research').avatarId, '')
  assert.equal(added.maxConcurrent, 1)
  assert.equal(added.roles.find(role => role.id === 'research').effort, '', 'effort requires a Codex model')
  roles('save', { role: { id: 'research', title: '资料整理', providerId: '', model: '', effort: '',
    whenToUse: '批量检索与归纳', avatarId: 'shark' } })
  assert.equal(roles('read').roles.find(role => role.id === 'research').avatarId, 'shark')
  // Omitting avatarId on edit preserves the existing selection.
  roles('save', { role: { id: 'RESEARCH', title: '资料整理 2', providerId: '', model: '', effort: '',
    whenToUse: '批量检索与归纳' } })
  assert.equal(roles('read').roles.find(role => role.id === 'research').avatarId, 'shark')
  for (const badAvatar of [null, undefined, 123, true, 'dolphin', 'SHARK', ' shark', '__proto__', 'constructor', {}]) {
    roles('save', { role: { id: 'research', title: '资料整理', providerId: '', model: '', effort: '',
      whenToUse: '批量检索与归纳', avatarId: badAvatar } }, false)
  }
  roles('save', { role: { id: 'research', title: '资料整理', providerId: '', model: '', effort: '',
    whenToUse: '批量检索与归纳', avatarId: '' } })
  assert.equal(roles('read').roles.find(role => role.id === 'research').avatarId, '')
  roles('save', { role: { id: 'research', title: '资料整理', providerId: '', model: '', effort: '',
    whenToUse: '批量检索与归纳', avatarId: 'whale' } })
  roles('save', { role: { id: 'research', title: '资料整理', providerId: '', model: '', effort: '',
    whenToUse: '批量检索与归纳', locked: false } }, false)
  roles('save', { role: { id: 'invalid role', title: 'bad', providerId: '', model: '', effort: '', whenToUse: '' } }, false)

  const instanceId = 'codex.routing-test'
  request('providerSettings', { action: 'add', id: instanceId, config: { ...defaults(instanceId), name: 'Routing test' } })
  roles('save', { role: { id: 'research', title: '资料整理', providerId: instanceId, model: '', effort: 'high',
    whenToUse: '批量检索与归纳' } })
  assert.equal(roles('read').roles.find(role => role.id === 'research').providerId, instanceId)
  assert.equal(roles('read').roles.find(role => role.id === 'research').avatarId, 'whale')
  request('providerSettings', { action: 'delete', id: instanceId })
  const afterProviderDelete = roles('read').roles.find(role => role.id === 'research')
  assert.deepEqual([afterProviderDelete.providerId, afterProviderDelete.model, afterProviderDelete.effort, afterProviderDelete.avatarId], ['', '', '', 'whale'])
  assert.ok(released.includes(instanceId), 'deleting an instance releases its runner')

  assert.equal(roles('delete', { id: 'research' }).maxConcurrent, 1)
  assert.equal(roles('read').roles.some(role => role.id === 'research'), false)
  roles('delete', { id: 'coding' })
  roles('delete', { id: 'fast' })
  roles('delete', { id: 'review' })
  roles('delete', { id: 'ui' })
  assert.deepEqual(roles('read').roles, [], 'reads preserve an empty role list')
  roles('save', { role: { id: 'research', title: '资料整理', providerId: '', model: '', effort: '', whenToUse: '检索', avatarId: 'puffer' } })
  const reset = roles('reset')
  assert.equal(reset.maxConcurrent, 1)
  assert.deepEqual(reset.roles.map(role => role.id), ['coding', 'fast', 'review', 'ui'])
  assert.ok(reset.roles.every(role => role.providerId === '' && role.avatarId === ''))
})

test('settings UI exposes agent roles and sends changes without pinning', () => {
  const module = readFileSync(new URL('../../ui/work/agent-roles-settings.js', import.meta.url), 'utf8')
  const settings = readFileSync(new URL('../../ui/work/settings.js', import.meta.url), 'utf8')
  const body = readFileSync(new URL('../../ui/work/body.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../../ui/work/agent-roles-settings.css', import.meta.url), 'utf8')
  assert.match(settings, /mountAgentRolesSettings\(get\('agentRolesSettings'\), workspace\)/)
  assert.match(settings, /agentRoles\.show\(id === 'agentRoles'\)/)
  assert.match(body, /data-panel="agentRoles"/)
  assert.match(body, /id="agentRolesSettings"/)
  assert.match(module, /workspace\.agentRoles\(input\)/)
  assert.match(module, /aria-label', t\('agentRoles\.provider'\)/)
  assert.match(module, /aria-label', t\('agentRoles\.model'\)/)
  assert.match(module, /aria-label', t\('agentRoles\.effort'\)/)
  assert.doesNotMatch(module, /\blocked\b|agentRoles\.follow/)
  assert.match(module, /action: 'delete'/)
  assert.match(module, /action: 'reset'/)
  assert.match(module, /agent-role-empty/)
  assert.ok(module.indexOf('actions.append(reset, add)') < module.lastIndexOf("    if (!snapshot.roles.length) {"),
    'add and restore actions remain mounted for an empty roster')
  assert.match(module, /request\(\{ action: 'save', role:/, 'the empty state can create a role')
  assert.doesNotMatch(module, /if\s*\(!BUILTIN\.has\(current\.id\)\)/, 'preset and custom roles share the delete action')
  assert.match(module, /agent-role-confirm/)
  assert.match(css, /\.agent-role-route/)
  assert.match(css, /\[data-panel=agentRoles\]\s*\{\s*container-type:\s*inline-size/)
  assert.match(css, /@container \(max-width: 620px\)/)
})

test('deleted preset roles stay absent across reads and workspace restart until explicit reset', async t => {
  const root = tempRoot(t, 'cf-agent-empty-', async () => { await workspace.close() })
  const directory = join(root, 'work')
  mkdirSync(directory)
  const runtime = providerRuntime(directory, () => false)
  const runner = { ...runtime, notices: () => false,
    inspect(id) { return { ...runtime.inspect(id), available: true, reason: '', modelsStatus: 'ready' } } }
  let workspace = openWorkspace({ runner, directory, protectedRoots: [] })
  const read = () => workspace.handle({ requestId: randomUUID(), type: 'agentRoles', input: { action: 'read' } })
  const remove = id => workspace.handle({ requestId: randomUUID(), type: 'agentRoles', input: { action: 'delete', id } })
  for (const id of ['coding', 'fast', 'review', 'ui']) assert.equal(remove(id).ok, true)
  assert.deepEqual(read().data.roles, [])
  await workspace.close()
  workspace = openWorkspace({ runner, directory, protectedRoots: [] })
  assert.deepEqual(read().data.roles, [], 'startup and read do not recreate deleted presets')
  const restored = workspace.handle({ requestId: randomUUID(), type: 'agentRoles', input: { action: 'reset' } })
  assert.deepEqual(restored.data.roles.map(role => role.id), ['coding', 'fast', 'review', 'ui'])
})
