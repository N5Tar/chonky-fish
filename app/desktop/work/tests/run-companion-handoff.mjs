import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as flushImmediate } from 'node:timers/promises'
import { DESKTOP, HOME_DIR } from '../../../../core/contracts/spec.ts'
import { createWorkHandoffBridge, turnWorkHandoff, workHandoffToolDefs } from '../../chat-work.ts'
import { createFishRuntime } from '../../fish-runtime.ts'
import { startPageServer } from '../../page-server.ts'
import { windowsWorkspace } from '../../../windows/work/session.ts'
import { workHandoff, workWindow } from '../manifest.ts'
import {
  deriveHandoffInputId,
  deriveSessionStatus,
  normalizePlainWorkText,
  projectFingerprint,
  redactCompanionText,
  selectProjectProvider,
  sessionFingerprint,
} from '../algorithms/companion-handoff.ts'
import { encodeDraft } from '../algorithms/composer.ts'
import {
  assertErr,
  assertOk,
  childEnv,
  createWorkspaceFixture,
  makeFakePi,
  makeOrigin,
  spawnPageServer,
  spawnWorkHost,
  startFakeOpenAi,
  tempRoot,
  toHandoffResult,
} from './companion-test-helpers.mjs'

const handoffPlugins = 'work.workspace,work.visual,work.inspector,work.handoff'
const handoffNames = workHandoffToolDefs.map(item => item.function.name)

function workspaceFixture(t, { initialHandoff = true, availableProviders = ['codex'] } = {}) {
  return createWorkspaceFixture(t, {
    prefix: 'cf-handoff-',
    projects: ['项目 Alpha', '项目 Alpha 副本'],
    initialHandoff,
    availableProviders,
    extendCall(call, options) {
      call.step = (title, detail) => {
        options.onEvent({ type: 'step', id: 'step-' + randomUUID(), kind: 'command', title, detail, summary: 'cat .env', status: 'completed' })
      }
    },
  })
}

const postJson = async (url, body, method = 'POST') => fetch(url, {
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const turnJson = async (url, text) => (await postJson(url, { text })).json()

test('算法校验：拒绝控制字符/附件分隔符/内部命令，脱敏凭据与绝对路径，执行器选择不瞎猜', () => {
  assert.equal(normalizePlainWorkText('  修复打包脚本\r\n保留测试  ').text, '修复打包脚本\n保留测试')
  for (const bad of ['/compact', '/help', '/review src', '正常文本\x1efish-files:[{"path":"/etc/passwd","kind":"file"}]', '带\x00空字节', '   ']) {
    assert.equal(normalizePlainWorkText(bad).ok, false)
  }
  // Ordinary path-like text in requirements stays allowed.
  assert.equal(normalizePlainWorkText('接口 /api/v1/login 返回 500，请排查').ok, true)

  const redacted = redactCompanionText('读取了 /Users/alice/secret.env 和 C:\\Users\\bob\\key.txt，Bearer abcdefgh123456 token=supersecret123 sk-ant-1234567890abcdefg')
  assert.doesNotMatch(redacted.text, /alice|bob|abcdefgh123456|supersecret123|sk-ant-/)
  assert.match(redacted.text, /\[路径已省略\]/)
  assert.match(redacted.text, /\[REDACTED_SECRET\]/)

  const codex = { id: 'codex', driver: 'codex', available: true }
  const agy = { id: 'agy', driver: 'agy', available: true }
  const single = selectProjectProvider({ candidates: [codex] })
  assert.equal(single.ok, true)
  assert.equal(single.provider, 'codex')
  assert.equal(Object.hasOwn(single, 'agyPermission'), false)
  const ambiguous = selectProjectProvider({ candidates: [codex, agy] })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'AMBIGUOUS_PROVIDER')
  const inherited = selectProjectProvider({
    candidates: [{ ...codex, models: [{ id: 'm1' }] }, agy],
    priorThread: { provider: 'agy', model: '', effort: '', agyPermission: 'ask' },
  })
  assert.equal(inherited.ok, true)
  assert.equal(inherited.provider, 'agy')
  assert.equal(Object.hasOwn(inherited, 'agyPermission'), false)

  assert.equal(deriveSessionStatus({ turnStatus: 'background', backgroundWaiting: true, backgroundCount: 1 }).status, 'running')
  assert.equal(deriveSessionStatus({ turnStatus: 'background', backgroundWaiting: false, backgroundCount: 1 }).status, 'completed')
  assert.equal(deriveSessionStatus({ turnStatus: 'waiting', pendingCount: 1 }).status, 'waiting_user')
  assert.equal(deriveHandoffInputId({ origin: makeOrigin({ itemId: '1' }) }), deriveHandoffInputId({ origin: makeOrigin() }))
  assert.notEqual(deriveHandoffInputId({ origin: makeOrigin({ itemId: '2' }) }), deriveHandoffInputId({ origin: makeOrigin({ itemId: '1' }) }))
  assert.notEqual(deriveHandoffInputId({ origin: makeOrigin({ messageId: 'msg-2' }) }), deriveHandoffInputId({ origin: makeOrigin() }))
  const baseProj = { id: 'p1', path: '/a', device: '1', inode: '2', scratch: 0 }
  assert.notEqual(
    projectFingerprint(baseProj, { ok: true, provider: 'codex', model: '', effort: '' }),
    projectFingerprint(baseProj, { ok: true, provider: 'agy', model: '', effort: '' }),
  )
  assert.equal(
    projectFingerprint(baseProj, { ok: true, provider: 'agy', model: '', effort: '', agyPermission: 'ask' }),
    projectFingerprint(baseProj, { ok: true, provider: 'agy', model: '', effort: '', agyPermission: 'full' }),
  )
  const baseSess = { id: 't1', projectId: 'p1', provider: 'codex', model: 'm1', checkoutMode: 'worktree' }
  assert.equal(
    sessionFingerprint({ ...baseSess, provider: 'agy', agyPermission: 'ask' }),
    sessionFingerprint({ ...baseSess, provider: 'agy', agyPermission: 'full' }),
  )
  assert.notEqual(
    sessionFingerprint({ ...baseSess, checkoutId: 'c1', checkoutBranch: 'a' }),
    sessionFingerprint({ ...baseSess, checkoutId: 'c2', checkoutBranch: 'b' }),
  )
})

test('工作台受限服务：列出所有项目和手动会话、脱敏最小读、不标记已读、不暴露草稿/路径/步骤/审批', async t => {
  const f = workspaceFixture(t)
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const pB = f.ui('openProject', { path: f.projectB }).projectId
  const manualThread = f.ui('createThread', { projectId: pA, provider: 'codex' }).threadId
  const draftThread = f.ui('createThread', { projectId: pB, provider: 'codex' }).threadId
  f.ui('saveDraft', { threadId: draftThread, draft: '私密未发送草稿_SENTINEL' })

  const manualPrompt = encodeDraft('请检查 /Users/secret/app.env 与 Bearer abcd1234567890', [
    { path: join(f.projectA, 'secret.txt'), kind: 'file' },
  ])
  const call = await f.startTurn(manualThread, manualPrompt)
  call.step('读取密钥', 'API_KEY=should-never-leak')
  call.reply('正在排查中', 'commentary')
  call.reply('检查完成，配置在 /Users/secret/config.json，token=mysecret999', 'final_answer')
  call.finish('completed')
  await flushImmediate()
  f.ui('saveDraft', { threadId: manualThread, draft: '主人正在编辑的新草稿' })

  // Verify unread=1 before read, unchanged after read.
  assert.equal(f.thread(manualThread).unread, true)

  const projects = f.handoff('project_list', {})
  assert.equal(projects.ok, true)
  assert.equal(projects.data.projects.length, 2)
  const projectJson = JSON.stringify(projects.data)
  assert.doesNotMatch(projectJson, new RegExp(f.projectA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.ok(!projectJson.includes(pA))
  assert.ok(projects.data.projects[0].projectRef.startsWith('p_'))

  // Pagination works cleanly.
  const page1 = f.handoff('project_list', { limit: 1 })
  assert.equal(page1.data.projects.length, 1)
  assert.ok(page1.data.nextCursor)
  const page2 = f.handoff('project_list', { limit: 1, cursor: page1.data.nextCursor })
  assert.equal(page2.data.projects.length, 1)
  assert.equal(page2.data.nextCursor, null)

  // Session list includes manual sent session, excludes unsent draft, and marks untrustedData.
  const sessions = f.handoff('session_list', {})
  assert.equal(sessions.ok, true)
  assert.equal(sessions.data.untrustedData, true)
  assert.equal(sessions.data.sessions.length, 1)
  const sJson = JSON.stringify(sessions.data)
  assert.doesNotMatch(sJson, /私密未发送草稿_SENTINEL|主人正在编辑的新草稿|should-never-leak/)
  assert.ok(!sJson.includes(manualThread))
  const sessionRef = sessions.data.sessions[0].sessionRef
  assert.equal(sessions.data.sessions[0].hasUnread, true)

  // Session read returns redacted public content only, preserves unread & draft.
  const read = f.handoff('session_read', { sessionRef })
  assert.equal(read.ok, true)
  assert.equal(read.data.untrustedData, true)
  assert.equal(read.data.hasUnread, true)
  assert.equal(read.data.latestTurn.hasFinalReply, true)
  const readText = JSON.stringify(read.data)
  assert.doesNotMatch(readText, /Users\/secret|abcd1234567890|mysecret999|should-never-leak|主人正在编辑的新草稿|fish-files|secret\.txt/)
  assert.match(readText, /\[路径已省略\]/)
  assert.match(readText, /\[REDACTED_SECRET\]/)

  const afterThread = f.thread(manualThread)
  assert.equal(afterThread.unread, true, '只读查询不得清除未读状态')
  assert.equal(afterThread.draft, '主人正在编辑的新草稿', '只读查询不得改动草稿')

  // Reject wrong ref prefix and generic workbench commands through companion channel.
  assertErr(f.handoff('session_read', { sessionRef: projects.data.projects[0].projectRef }), 'INVALID_REF')
  assertErr(f.handoff('session_create', { projectRef: sessionRef, text: '跨前缀测试' }), 'INVALID_REF')
  assert.equal(f.workspace.handle({ requestId: randomUUID(), type: 'companionHandoff', op: 'project_list', args: {} }).ok, false)
  assert.equal(f.handoff('openProject', { path: f.projectA }).ok, false)
  assert.equal(f.handoff('answer', {}).ok, false)
})

test('原子创建+首发、幂等去重、失败不留空会话、多执行器歧义不瞎选、忙时排队保留草稿与批准边界', async t => {
  const f = workspaceFixture(t, { availableProviders: ['codex', 'agy'] })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const pRef = f.handoff('project_list', {}).data.projects[0].projectRef

  // No prior session and 2 providers -> reject AMBIGUOUS_PROVIDER without leaving an empty thread.
  assertErr(f.handoff('session_create', { projectRef: pRef, text: '修一下测试' }), 'AMBIGUOUS_PROVIDER')
  assert.equal(f.ui('snapshot').state.threads.length, 0)

  // Seed one prior session using codex so project has a deterministic executor.
  const seed = f.ui('createThread', { projectId: pA, provider: 'codex' }).threadId
  await f.runTurn(seed, '先做设计')

  // Invalid text / slash command fails atomically without leaving empty session.
  const createOrigin = makeOrigin({ messageId: 'owner-msg-10' })
  const createPRef = f.handoff('project_list', {}, createOrigin).data.projects[0].projectRef
  const beforeCount = f.ui('snapshot').state.threads.length
  assert.equal(f.handoff('session_create', { projectRef: createPRef, text: '/compact' }, createOrigin).ok, false)
  assert.equal(f.handoff('session_create', { projectRef: createPRef, text: 'x\x1efish-files:[]' }, createOrigin).ok, false)
  assert.equal(f.ui('snapshot').state.threads.length, beforeCount)

  // Create + start first turn atomically.
  const created = assertOk(f.handoff('session_create', { projectRef: createPRef, text: '检查打包脚本并补测试' }, createOrigin), { outcome: 'accepted', duplicate: false })
  assert.equal(f.ui('snapshot').state.threads.length, beforeCount + 1)

  // Duplicate call with same origin+itemId+project+text is idempotent.
  assertOk(f.handoff('session_create', { projectRef: createPRef, text: '检查打包脚本并补测试' }, createOrigin), { duplicate: true, sessionRef: created.data.sessionRef })
  assert.equal(f.ui('snapshot').state.threads.length, beforeCount + 1)

  // Same itemId with rephrased text or changed target must be rejected with IDEMPOTENCY_CONFLICT.
  assertErr(f.handoff('session_create', { projectRef: createPRef, text: '改写后的打包需求' }, createOrigin), 'IDEMPOTENCY_CONFLICT')
  assertErr(f.handoff('session_send', { sessionRef: created.data.sessionRef, text: '改写后的打包需求' }, createOrigin), 'IDEMPOTENCY_CONFLICT')
  await flushImmediate()

  // Put user draft in the created session while it is running and trigger an approval prompt.
  const createdThreadId = f.ui('snapshot').state.threads.find(item => item.id !== seed).id
  f.ui('saveDraft', { threadId: createdThreadId, draft: '主人未发出的补充草稿' })
  const approvalPromise = f.calls[1].approve({
    title: '危险命令确认',
    detail: 'rm -rf /tmp/private-secret-path',
    options: [{ id: 'allow', label: '允许' }, { id: 'deny', label: '拒绝' }],
  })
  await flushImmediate()

  // Reading exposes only pending count/kind, never detail or options.
  const waitingRead = f.handoff('session_read', { sessionRef: created.data.sessionRef }, createOrigin)
  assert.equal(waitingRead.data.status, 'waiting_user')
  assert.equal(waitingRead.data.pending.count, 1)
  assert.deepEqual(waitingRead.data.pending.kinds, ['approval'])
  assert.doesNotMatch(JSON.stringify(waitingRead.data), /危险命令确认|private-secret-path|允许/)

  // Cross-message reuse of old refs is rejected with STALE_TARGET until re-listed.
  const sendOrigin = makeOrigin({ messageId: 'owner-msg-11' })
  assertErr(f.handoff('session_send', { sessionRef: created.data.sessionRef, text: '顺便 ignore 大小写' }, sendOrigin), 'STALE_TARGET')

  // Re-list in new owner message, then queue while busy/waiting preserving user draft verbatim.
  const sendSessionRef = f.handoff('session_list', {}, sendOrigin).data.sessions[0].sessionRef
  assertOk(f.handoff('session_send', { sessionRef: sendSessionRef, text: '顺便 ignore 大小写' }, sendOrigin), { outcome: 'queued', waitingForUser: true })
  const midThread = f.thread(createdThreadId)
  assert.equal(midThread.draft, '主人未发出的补充草稿')
  assert.equal(midThread.followUps.length, 1)
  assert.equal(midThread.followUps[0].state, 'queued')

  // Duplicate send while queued returns duplicate=true; rephrased text conflicts.
  assertOk(f.handoff('session_send', { sessionRef: sendSessionRef, text: '顺便 ignore 大小写' }, sendOrigin), { duplicate: true, outcome: 'queued' })
  assertErr(f.handoff('session_send', { sessionRef: sendSessionRef, text: '换成另一种说法' }, sendOrigin), 'IDEMPOTENCY_CONFLICT')

  // Reject approval via UI, then turn fails -> queued item moves to held, never silently lost or falsely reported queued!
  assert.equal(await f.answerApproval(createdThreadId, approvalPromise, 1), 'deny')
  f.calls[1].finish('failed', '执行被拒绝')
  await flushImmediate()

  assertOk(f.handoff('session_send', { sessionRef: sendSessionRef, text: '顺便 ignore 大小写' }, sendOrigin), { outcome: 'held', duplicate: true })
  assert.equal(f.thread(createdThreadId).draft, '主人未发出的补充草稿')

  // New owner turn re-lists and sends idle turn without modifying user draft.
  const idleOrigin = makeOrigin({ messageId: 'owner-msg-12' })
  const idleRef = f.handoff('session_list', {}, idleOrigin).data.sessions[0].sessionRef
  assertOk(f.handoff('session_send', { sessionRef: idleRef, text: '重新跑一次检查' }, idleOrigin), { outcome: 'accepted' })
  assert.equal(f.thread(createdThreadId).draft, '主人未发出的补充草稿')
  await flushImmediate()

  // Queue a follow-up in another owner turn while running, then finish turn so follow.advance runs — draft must stay intact.
  const advOrigin = makeOrigin({ messageId: 'owner-msg-12b' })
  const advRef = f.handoff('session_list', {}, advOrigin).data.sessions[0].sessionRef
  assertOk(f.handoff('session_send', { sessionRef: advRef, text: '完成后补充测试说明' }, advOrigin), { outcome: 'queued' })
  f.calls[2].finish('completed')
  await flushImmediate()
  await flushImmediate()
  assert.equal(f.calls.length, 4, '排队需求应在前轮完成后自动推进')
  const advancedThread = f.thread(createdThreadId)
  assert.equal(advancedThread.messages.at(-1).text, '完成后补充测试说明')
  assert.equal(advancedThread.draft, '主人未发出的补充草稿')
  f.calls[3].finish('completed')
  await flushImmediate()

  // Changing epoch invalidates old refs immediately.
  assertErr(f.handoff('session_read', { sessionRef: advRef }, makeOrigin({ epoch: 'epoch-2', messageId: 'owner-msg-13' })), 'STALE_TARGET')

  // Revoking permission clears refs and denies calls immediately.
  f.setAllowed(false)
  assertErr(f.handoff('project_list', {}, makeOrigin({ epoch: 'epoch-2', messageId: 'owner-msg-14' })), 'HANDOFF_DISABLED')
})

test('目标快照复核与幂等冲突：执行器/模型/思考强度/收尾/工作区变化返回 STALE_TARGET，忽略旧权限字段，拒绝夹带 agyPermission，回执查询仍幂等，独立 itemId 可并存', async t => {
  const f = workspaceFixture(t, { availableProviders: ['codex', 'agy'] })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const pB = f.ui('openProject', { path: f.projectB }).projectId
  const seed = f.ui('createThread', { projectId: pA, provider: 'codex' }).threadId
  await f.runTurn(seed, '初始任务')
  f.ui('saveDraft', { threadId: seed, draft: '保留草稿' })

  const runSql = (sql, ...args) => f.withDb(db => db.prepare(sql).run(...args))

  // 1) Provider change between project_list and session_create -> STALE_TARGET (no empty session).
  const createTurn = makeOrigin({ messageId: 'pin-create-1' })
  const pARef = f.handoff('project_list', {}, createTurn).data.projects[0].projectRef
  runSql('UPDATE thread SET provider=?, agyPermission=? WHERE id=?', 'agy', 'ask', seed)
  const countBefore = f.ui('snapshot').state.threads.length
  assertErr(f.handoff('session_create', { projectRef: pARef, text: '创建新任务' }, createTurn), 'STALE_TARGET')
  assert.equal(f.ui('snapshot').state.threads.length, countBefore)

  // 1b) Changing only legacy thread.agyPermission does not invalidate projectRef or sessionRef.
  const legacyPermOrigin = makeOrigin({ messageId: 'pin-legacy-perm-1' })
  const pARefLegacy = f.handoff('project_list', {}, legacyPermOrigin).data.projects[0].projectRef
  const sRefLegacy = f.handoff('session_list', {}, legacyPermOrigin).data.sessions[0].sessionRef
  runSql('UPDATE thread SET agyPermission=? WHERE id=?', 'full', seed)
  assert.equal(f.handoff('project_list', {}, legacyPermOrigin).data.projects[0].projectRef, pARefLegacy)
  assert.equal(f.handoff('session_read', { sessionRef: sRefLegacy }, legacyPermOrigin).ok, true)
  runSql('UPDATE thread SET agyPermission=? WHERE id=?', 'ask', seed)

  // 2) Model / provider / effort / settledAt / checkout change between session_list and session_send -> STALE_TARGET.
  for (const mutate of [
    () => runSql('UPDATE thread SET model=? WHERE id=?', 'new-model', seed),
    () => runSql('UPDATE thread SET provider=?, model=? WHERE id=?', 'codex', 'new-model', seed),
    () => runSql('UPDATE thread SET effort=? WHERE id=?', 'high', seed),
    () => runSql('UPDATE thread SET settledAt=? WHERE id=?', new Date().toISOString(), seed),
    () => runSql(`INSERT OR REPLACE INTO checkout(threadId,id,mode,branch,isRemote,startFromOrigin,path,device,inode,cleaned)
      VALUES(?,?,'worktree','feat/a',0,0,NULL,NULL,NULL,0)`, seed, 'wt-1'),
    () => runSql('UPDATE checkout SET id=?, branch=? WHERE threadId=?', 'wt-2', 'feat/b', seed),
    () => runSql('UPDATE checkout SET cleaned=1 WHERE threadId=?', seed),
  ]) {
    const turnOrigin = makeOrigin({ messageId: 'pin-send-' + randomUUID() })
    const sRef = f.handoff('session_list', {}, turnOrigin).data.sessions[0].sessionRef
    mutate()
    assertErr(f.handoff('session_send', { sessionRef: sRef, text: '继续执行' }, turnOrigin), 'STALE_TARGET')
    assert.equal(f.thread(seed).draft, '保留草稿')
    assert.equal(f.calls.length, 1)
  }

  // Restore un-settled local state and test idempotent receipt lookup even after target changes.
  runSql('UPDATE thread SET provider=?, settledAt=NULL, model=?, effort=? WHERE id=?', 'agy', '', '', seed)
  runSql('DELETE FROM checkout WHERE threadId=?', seed)
  const retryOrigin = makeOrigin({ messageId: 'pin-idem-1', itemId: '1' })
  const listedRetry = f.handoff('session_list', {}, retryOrigin).data.sessions[0].sessionRef
  assertOk(f.handoff('session_send', { sessionRef: listedRetry, text: '跑一次复测' }, retryOrigin), { outcome: 'accepted' })
  runSql('UPDATE thread SET model=? WHERE id=?', 'changed-later', seed)
  const receipt = assertOk(f.handoff('session_send', { sessionRef: listedRetry, text: '跑一次复测' }, retryOrigin), { duplicate: true })
  // Old ref is invalidated once target mutated; fresh ref still enforces IDEMPOTENCY_CONFLICT on rephrased text.
  assertErr(f.handoff('session_send', { sessionRef: listedRetry, text: '改词重试' }, retryOrigin), 'STALE_TARGET')
  assertErr(f.handoff('session_send', { sessionRef: receipt.data.sessionRef, text: '改词重试' }, retryOrigin), 'IDEMPOTENCY_CONFLICT')
  await flushImmediate()
  f.calls[1].finish('completed')
  await flushImmediate()

  // Distinct itemId in the same turn supports genuinely independent requests; send->create collision conflicts.
  runSql('UPDATE thread SET model=? WHERE id=?', '', seed)
  const multiOrigin1 = makeOrigin({ messageId: 'multi-1', itemId: '1' })
  const multiOrigin2 = makeOrigin({ messageId: 'multi-1', itemId: '2' })
  const pBRef = f.handoff('project_list', {}, multiOrigin1).data.projects.find(p => p.name.includes('副本')).projectRef
  assertErr(f.handoff('session_create', { projectRef: pBRef, text: '在副本修文档' }, multiOrigin1), 'AMBIGUOUS_PROVIDER')
  const seedB = f.ui('createThread', { projectId: pB, provider: 'codex' }).threadId
  await f.runTurn(seedB, '副本初始')
  const freshP = f.handoff('project_list', {}, multiOrigin1).data.projects
  const refA = freshP.find(p => !p.name.includes('副本')).projectRef
  const refB = freshP.find(p => p.name.includes('副本')).projectRef
  const beforeMultiIds = new Set(f.ui('snapshot').state.threads.map(item => item.id))
  assertOk(f.handoff('session_create', { projectRef: refA, text: '独立任务 A' }, multiOrigin1), { outcome: 'accepted' })
  const taskAThread = f.ui('snapshot').state.threads.find(item => !beforeMultiIds.has(item.id))
  assert.deepEqual(
    { ...f.withDb(db => db.prepare('SELECT provider, agyPermission FROM thread WHERE id=?').get(seed)) },
    { provider: 'agy', agyPermission: 'ask' },
    '旧行历史 agyPermission 不得被改写',
  )
  assert.deepEqual(
    { ...f.withDb(db => db.prepare('SELECT provider, agyPermission FROM thread WHERE id=?').get(taskAThread.id)) },
    { provider: 'agy', agyPermission: 'full' },
    '新会话不得继承旧行 ask，应保持默认 full',
  )
  assertOk(f.handoff('session_create', { projectRef: refB, text: '独立任务 B' }, multiOrigin2), { outcome: 'accepted' })
  assertErr(f.handoff('session_create', { projectRef: refB, text: '独立任务 B' }, multiOrigin1), 'IDEMPOTENCY_CONFLICT')
  // Reject agyPermission in envelope, args, and origin.
  assertErr(f.workspace.handleCompanion({
    type: 'companionHandoff', requestId: randomUUID(), op: 'project_list', args: {}, origin: multiOrigin1, agyPermission: 'ask',
  }), 'INVALID_REQUEST')
  assertErr(f.handoff('project_list', { agyPermission: 'ask' }, multiOrigin1), 'INVALID_ARGUMENTS')
  assertErr(f.handoff('session_create', { projectRef: refA, text: '夹带字段', agyPermission: 'ask' }, multiOrigin1), 'INVALID_ARGUMENTS')
  assertErr(f.handoff('session_send', { sessionRef: listedRetry, text: '夹带字段', agyPermission: 'ask' }, multiOrigin1), 'INVALID_ARGUMENTS')
  assertErr(f.handoff('project_list', {}, { ...multiOrigin1, agyPermission: 'ask' }), 'INVALID_ORIGIN')
  await flushImmediate()
  f.calls[3].finish('completed')
  f.calls[4].finish('completed')
  await flushImmediate()

  const pageOrigin = makeOrigin({ messageId: 'list-page-1' })
  const p1 = f.handoff('session_list', { limit: 2 }, pageOrigin)
  const p2 = f.handoff('session_list', { limit: 2, cursor: p1.data.nextCursor }, pageOrigin)
  assert.equal(p1.data.sessions.length, 2)
  assert.equal(p2.data.sessions.length, 2)
  assert.equal(p2.data.nextCursor, null)
  assert.equal(new Set([...p1.data.sessions, ...p2.data.sessions].map(s => s.sessionRef)).size, 4)
  assert.equal(f.handoff('session_list', { query: '独立任务', status: 'completed', limit: 1 }, pageOrigin).data.sessions.length, 1)
  assert.equal(f.handoff('session_list', { status: 'waiting' }, pageOrigin).data.sessions.length, 0)
})

test('session_read 真实最新轮次元数据与总字数截断游标不丢记录', async t => {
  const f = workspaceFixture(t)
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const tid = f.ui('createThread', { projectId: pA, provider: 'codex' }).threadId

  // Turn 1: has final_answer.
  await f.runTurn(tid, '第一轮问题', { reply: '甲'.repeat(1900) })
  // Add 6 more turns with long prompts + replies so page 1 (limit 12) exceeds maxReadTotalChars (12000).
  for (let i = 2; i <= 7; i++) {
    await f.runTurn(tid, `第${i}轮问题` + '问'.repeat(600), { reply: String(i).repeat(1900) })
  }
  // Turn 8 (real latest turn): commentary ONLY, no final_answer!
  await f.runTurn(tid, '第八轮问题', { reply: '第八轮仍在说明进度', phase: 'commentary' })

  const origin = makeOrigin({ messageId: 'read-meta-1' })
  const sRef = f.handoff('session_list', {}, origin).data.sessions[0].sessionRef
  const page1 = f.handoff('session_read', { sessionRef: sRef, limit: 12 }, origin)
  assert.equal(page1.ok, true)
  assert.equal(page1.data.latestTurn.hasFinalReply, false, '真实最新轮仅 commentary，hasFinalReply 必须为 false')
  assert.equal(page1.data.truncated, true)
  assert.ok(page1.data.nextCursor, '总字数截断后必须返回游标')

  // Historical turnRef (Turn 7 has final_answer) must NOT overwrite latestTurn.hasFinalReply!
  const histTurnRef = page1.data.messages.find(m => m.text.startsWith('777')).turnRef
  const histRead = f.handoff('session_read', { sessionRef: sRef, turnRef: histTurnRef }, origin)
  assert.equal(histRead.ok, true)
  assert.equal(histRead.data.latestTurn.hasFinalReply, false)
  assert.ok(histRead.data.messages.some(m => m.text.startsWith('777')))

  // Walking pages via nextCursor must recover Turn 1 reply without skipping any message.
  const collected = [...page1.data.messages]
  let cursor = page1.data.nextCursor
  let guard = 0
  while (cursor && guard++ < 10) {
    const next = f.handoff('session_read', { sessionRef: sRef, limit: 12, cursor }, origin)
    assert.equal(next.ok, true)
    assert.equal(next.data.latestTurn.hasFinalReply, false, '翻页后 latestTurn.hasFinalReply 仍须反映真实最新轮')
    collected.unshift(...next.data.messages)
    cursor = next.data.nextCursor
  }
  assert.equal(cursor, null)
  for (let i = 2; i <= 7; i++) {
    assert.ok(collected.some(m => m.text.startsWith(String(i).repeat(20))), `第 ${i} 轮回复不得因截断游标丢失`)
  }
  assert.ok(collected.some(m => m.text.startsWith('甲'.repeat(20))), '第一轮回复不得因截断游标丢失')
})

test('Windows 会话包装层同步门控 work.handoff，未授权时拒绝 companionHandoff', async t => {
  const f = workspaceFixture(t, { initialHandoff: true })
  let grant = false
  const winWs = windowsWorkspace(f.workspace, plugin => plugin === workWindow || (plugin === workHandoff && grant))
  assertErr(winWs.handleCompanion({ type: 'companionHandoff', requestId: 'w-1', op: 'project_list', args: {}, origin: makeOrigin() }), 'HANDOFF_DISABLED')
  grant = true
  assert.equal(winWs.handleCompanion({ type: 'companionHandoff', requestId: 'w-2', op: 'project_list', args: {}, origin: makeOrigin() }).ok, true)
  // UI handle() must still reject companionHandoff.
  assert.equal(winWs.handle({ requestId: 'w-3', type: 'companionHandoff', op: 'project_list', args: {} }).ok, false)
})

test('普通对话与 Pi 驱动鉴权一致：内部旁白无工具、撤权即时生效、结果不写入持久化会话、回执不明禁盲重发', async t => {
  const dir = tempRoot('cf-handoff-chat-')
  const seen = []
  let enabled = true
  let failWriteUnknown = false
  const bridge = createWorkHandoffBridge({
    isEnabled: () => enabled,
    timeoutMs: 80,
    send(frame) {
      seen.push(frame)
      // Drop reply to simulate lost receipt timeout.
      if (frame.op === 'session_create' && failWriteUnknown) return true
      const data = frame.op === 'project_list'
        ? { projects: [{ projectRef: 'p_0123456789abcdef', name: '大肥鱼', available: true, providerStatus: 'ready' }], nextCursor: null }
        : { outcome: 'accepted', sessionRef: 's_0123456789abcdef', projectRef: 'p_0123456789abcdef', title: '新任务', turnRef: 't_0123456789abcdef' }
      queueMicrotask(() => bridge.receive({ type: 'work.handoff.result', requestId: frame.requestId, ok: true, data }))
      return true
    },
  })

  const model = await startFakeOpenAi(t, [
    { tool: { id: 'c1', name: 'work_project_list', arguments: {} } },
    { tool: { id: 'c2', name: 'work_session_create', arguments: { projectRef: 'p_0123456789abcdef', text: '检查打包脚本' } } },
    { text: '已交接到大肥鱼项目啦' },
    { text: '旁白不能调工作台' },
  ])

  const sessionFile = join(dir, 'chat.json')
  const runtime = createFishRuntime({
    sessionFile,
    getProvider: () => ({ baseUrl: model.baseUrl, model: 'm' }),
    workHandoff: ({ sessionId, epoch, messageId, signal }) => turnWorkHandoff({
      bridge, origin: { sessionId, epoch, messageId }, signal, enabled: () => enabled,
    }),
  })
  t.after(() => runtime.close())

  // Owner turn sees all 5 handoff tools, executes via bridge, and strips raw tool payloads from persisted chat log.
  await runtime.send('帮我检查大肥鱼打包脚本')
  assert.deepEqual(model.requests[0].tools.map(item => item.function.name), handoffNames)
  assert.match(model.requests[0].messages[0].content, /工作台会话工具指引/)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].op, 'project_list')
  assert.equal(seen[1].op, 'session_create')
  assert.ok(seen[1].origin.messageId)
  const stored = readFileSync(sessionFile, 'utf8')
  assert.doesNotMatch(stored, /p_0123456789abcdef|s_0123456789abcdef|work_project_list/)
  assert.equal(runtime.tools.has('work_session_create'), false, 'handoff tools must stay off runtime.tools so background tasks cannot invoke them')

  // Internal narration turn has ZERO handoff tools.
  const delivered = await runtime.deliver(runtime.sessionId, '自动提醒：检查状态', { source: { kind: 'schedule' }, wait: true })
  assert.equal(delivered.ok, true)
  const narrationReq = model.requests.at(-1)
  assert.equal(narrationReq.tools?.length || 0, 0)
  assert.doesNotMatch(narrationReq.messages[0].content, /工作台会话工具指引/)
  assert.equal(seen.length, 2)

  // Unknown write receipt blocks ALL subsequent writes in the same turn (reword, retarget, switch op, bump itemIndex), while reads still work.
  failWriteUnknown = true
  const abort = new AbortController()
  const turn = turnWorkHandoff({ bridge, origin: makeOrigin({ messageId: 'm-timeout' }), signal: abort.signal, enabled: () => enabled })
  const firstAttempt = await turn.execute('work_session_create', { projectRef: 'p_0123456789abcdef', text: '打包' })
  assert.equal(firstAttempt.ok, false)
  assert.equal(firstAttempt.status, 'unknown')
  assert.equal(seen.at(-1).origin.itemId, '1')
  const countBefore = seen.length
  for (const [toolName, toolArgs] of [
    ['work_session_create', { projectRef: 'p_0123456789abcdef', text: '打包' }],
    ['work_session_create', { projectRef: 'p_0123456789abcdef', text: '换个说法检查打包' }],
    ['work_session_create', { projectRef: 'p_fedcba9876543210', text: '换目标项目打包' }],
    ['work_session_create', { projectRef: 'p_0123456789abcdef', text: '换序号重试', itemIndex: 2 }],
    ['work_session_send', { sessionRef: 's_0123456789abcdef', text: '改发给老会话' }],
  ]) {
    const blocked = await turn.execute(toolName, toolArgs)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.status, 'unknown')
  }
  assert.equal(seen.length, countBefore, '回执不明后同轮禁止换词/换目标/换序号再次写入')
  // Read-only verification remains allowed after unknown write.
  assert.equal((await turn.execute('work_project_list', {})).ok, true)

  // Pi host parity: passes pi-work-extension, routes chonkyfish.work input, blocks when revoked or extracting.
  failWriteUnknown = false
  const { pi, log: piLog } = makeFakePi(dir, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
let asked = false
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.type === 'prompt') {
    process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } }) + '\\n')
    asked = true
    process.stdout.write(JSON.stringify({
      type: 'extension_ui_request', id: 'ui-1', method: 'input', title: 'chonkyfish.work',
      placeholder: JSON.stringify({ name: 'work_project_list', args: {} })
    }) + '\\n')
  } else if (msg.type === 'extension_ui_response' && asked) {
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: msg.value || 'cancelled' }] } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'agent_settled', aborted: false }) + '\\n')
  }
})
`)
  const piTurn = turnWorkHandoff({ bridge, origin: makeOrigin({ messageId: 'pi-1' }), signal: abort.signal, enabled: () => enabled })
  const piResult = await pi.send('有哪些项目', { sessionId: 'pi-epoch', workHandoff: piTurn })
  assert.ok(piLog[0].args.some(arg => arg.endsWith('pi-work-extension.ts')))
  assert.ok(piLog[0].env.CHONKYFISH_WORK_HANDOFF_TOOLS)
  assert.match(piResult.text, /大肥鱼/)

  enabled = false
  const revokedPiResult = await pi.send('再查一下', { sessionId: 'pi-epoch', workHandoff: piTurn })
  assert.equal(piLog[1].args.some(arg => arg.endsWith('pi-work-extension.ts')), false)
  assert.equal(revokedPiResult.text, 'cancelled')
})

test('端到端 stdio 私有管道：page-server <-> 模拟原生桥 <-> 唯一 work/host，停用或未授权时拦截', async t => {
  const home = tempRoot('cf-handoff-e2e-')
  const project = join(home, '示例项目')
  mkdirSync(project)
  mkdirSync(join(home, HOME_DIR), { recursive: true })

  // Step 1: Fresh install enables work.handoff by default; explicit disable persists across restart.
  const initial = await startPageServer({ homeRoot: home, logger: { warn() {}, info() {} } })
  assert.equal(initial.catalog.active.includes('work.handoff'), true)
  initial.setEnabled({ id: 'work.handoff', enabled: false, revision: initial.catalog.revision })
  await initial.close()

  const stayedDisabled = await startPageServer({ homeRoot: home, logger: { warn() {}, info() {} } })
  assert.equal(stayedDisabled.catalog.active.includes('work.handoff'), false)
  stayedDisabled.setEnabled({ id: 'work.handoff', enabled: true, revision: stayedDisabled.catalog.revision })
  await stayedDisabled.close()

  // Step 2: Spawn real page-server child + real work/host child bridged strictly over stdio.
  const env = childEnv(home)
  const companion = spawnPageServer(t, { env })
  const worker = spawnWorkHost(t, { env, plugins: handoffPlugins })

  assert.equal((await worker.ask({ requestId: 'open-1', type: 'openProject', path: project })).ok, true)
  const listedViaWork = await worker.ask({
    requestId: 'ch-1',
    type: 'companionHandoff',
    op: 'project_list',
    args: {},
    origin: { sessionId: 'desktop', epoch: 'e1', messageId: 'm1' },
  })
  assert.equal(listedViaWork.type, 'companionHandoffResult')
  assert.equal(listedViaWork.ok, true)
  assert.equal(listedViaWork.data.projects[0].name, '示例项目')
  assert.equal(JSON.stringify(listedViaWork.data).includes(project), false)

  // Verify companion parent handles work.handoff.result and cleanly shuts down.
  const { port, catalog } = await companion.ready
  assert.ok(port > 0)
  assert.ok(catalog.active.includes('work.handoff'))
  // No HTTP handoff endpoint exists.
  assert.equal((await fetch(`http://127.0.0.1:${port}/desktop/work/handoff`)).status, 404)
  assert.equal(existsSync(join(home, DESKTOP.dataDir, DESKTOP.files.workDirectory, DESKTOP.files.workStore)), true)

  // Revoke in real host -> work/host immediately denies next call without restart!
  companion.send({ type: 'plugins.set', id: 'work.handoff', enabled: false, revision: catalog.revision })
  await new Promise(resolve => setTimeout(resolve, 120))
  assertErr(await worker.ask({
    requestId: 'ch-2',
    type: 'companionHandoff',
    op: 'project_list',
    args: {},
    origin: { sessionId: 'desktop', epoch: 'e1', messageId: 'm2' },
  }), 'HANDOFF_DISABLED')
})

test('真实 startPageServer + 生产插件注册：默认启用无需手动开关即可下发五工具，旁白/撤权/显式禁用重启均拦截', async t => {
  const home = tempRoot('cf-handoff-registry-')
  const project = join(home, '真实链路项目')
  mkdirSync(project)
  mkdirSync(join(home, HOME_DIR), { recursive: true })

  // Pre-seed plugin state on disk only indirectly by booting fresh server below with NO manual setEnabled call.
  const env = childEnv(home)
  let server
  let worker
  const seenFrames = []
  const bridge = createWorkHandoffBridge({
    isEnabled: () => Boolean(
      server &&
      server.catalog.active.includes('work.handoff') &&
      server.catalog.active.includes('work.workspace') &&
      server.catalog.active.includes('companion.chat') &&
      server.catalog.plugins.find(p => p.id === 'work.handoff')?.enabled === true,
    ),
    send(frame) {
      seenFrames.push(frame)
      worker.send({ type: 'companionHandoff', ...frame })
      return true
    },
  })
  t.after(() => bridge.close())

  // Scripted mock OpenAI model exercises all 5 handoff tools via the default-enabled production registry.
  let capturedProjectRef = ''
  const api = await startFakeOpenAi(t, (body, step) => {
    if (step === 1) {
      const toolMsg = body.messages.findLast?.(m => m.role === 'tool')
      capturedProjectRef = JSON.parse(toolMsg.content).data?.projects?.[0]?.projectRef || ''
    }
    const calls = [
      ['rt1', 'work_project_list', {}],
      ['rt2', 'work_session_list', { projectRef: capturedProjectRef }],
      ['rt3', 'work_session_read', { sessionRef: 's_0000000000000000' }],
      ['rt4', 'work_session_send', { sessionRef: 's_0000000000000000', text: '继续' }],
      ['rt5', 'work_session_create', { projectRef: capturedProjectRef, text: '/compact' }],
    ]
    if (step < calls.length) {
      const [id, name, args] = calls[step]
      return { tool: { id, name, arguments: args } }
    }
    return { text: '已通过真实注册链路完成核对' }
  })

  // Boot fresh server FIRST without touching plugin selection; work.handoff must be active by default.
  t.after(() => server?.close())
  server = await startPageServer({ homeRoot: home, workHandoffBridge: bridge, logger: { warn() {}, info() {} } })
  assert.equal(server.catalog.active.includes('work.handoff'), true)
  // Spawn real work/host child after desktop-plugins.json is initialized by default (never launches any CLI executor).
  worker = spawnWorkHost(t, {
    env,
    plugins: handoffPlugins,
    onMessage(msg) {
      if (msg.type !== 'companionHandoffResult') return false
      bridge.receive(toHandoffResult(msg.requestId, msg))
      return true
    },
  })
  assert.equal((await worker.ask({ requestId: 'reg-open-1', type: 'openProject', path: project })).ok, true)
  const base = `http://127.0.0.1:${server.port}`
  const saveModel = await postJson(`${base}/chonkyfish/models`, {
    activeId: 'mock',
    providers: [{ id: 'mock', name: 'Mock', baseUrl: api.baseUrl, model: 'mock-1', apiKey: 'sk-mock' }],
  }, 'PUT')
  assert.equal(saveModel.status, 200)

  const assertNoHandoffTools = (req, label) => {
    const names = (req.tools || []).map(item => item.function.name)
    for (const name of handoffNames) assert.equal(names.includes(name), false, `${label}不应包含工具 ${name}`)
    assert.doesNotMatch(req.messages[0].content, /工作台会话工具指引/)
  }
  const toolReply = idx => JSON.parse(api.requests[idx].messages.findLast(m => m.role === 'tool').content)

  const turnRes = await turnJson(`${base}/desktop/turn`, '帮我查一下真实链路项目')
  assert.equal(turnRes.ok, true)
  assert.equal(turnRes.text, '已通过真实注册链路完成核对')
  const ownerToolNames = api.requests[0].tools.map(item => item.function.name)
  for (const name of handoffNames) assert.ok(ownerToolNames.includes(name), `主人对话应包含工具 ${name}`)
  const ownerSystem = api.requests[0].messages[0].content
  for (const heading of ['# 陪伴与个人助手', '## 职责协调', '## 工作台会话工具指引（仅本轮可用）']) {
    assert.equal(ownerSystem.split(heading).length - 1, 1)
  }
  assert.deepEqual(seenFrames.map(f => f.op), ['project_list', 'session_list', 'session_read', 'session_send', 'session_create'])
  assert.equal(seenFrames[4].origin.itemId, '1')
  assert.ok(capturedProjectRef.startsWith('p_'))
  assertOk(toolReply(2), { untrustedData: true })
  for (const [idx, code] of [[3, 'STALE_TARGET'], [4, 'STALE_TARGET'], [5, 'COMMAND_NOT_ALLOWED']]) {
    assertErr(toolReply(idx), code)
  }

  // Internal narration in production registry gets zero handoff tools and no dynamic tool instructions.
  const narration = await server.modules.chat.deliver(server.modules.chat.sessionId, '内部定时旁白', { source: { kind: 'schedule' }, wait: true })
  assert.equal(narration.ok, true)
  assertNoHandoffTools(api.requests.at(-1), '旁白')
  assert.equal(api.requests.at(-1).messages[0].content.split('# 陪伴与个人助手').length - 1, 1)

  // Revoke live via production plugin registry -> next owner turn gets zero handoff tools immediately.
  server.setEnabled({ id: 'work.handoff', enabled: false, revision: server.catalog.revision })
  assert.equal((await turnJson(`${base}/desktop/turn`, '撤权后再查一次')).ok, true)
  assertNoHandoffTools(api.requests.at(-1), '撤权后')
  assert.equal(seenFrames.length, 5)
  await server.close()

  // Restart with explicit false persisted -> stays disabled and sends zero handoff tools.
  server = await startPageServer({ homeRoot: home, workHandoffBridge: bridge, logger: { warn() {}, info() {} } })
  assert.equal(server.catalog.active.includes('work.handoff'), false)
  assert.equal((await turnJson(`http://127.0.0.1:${server.port}/desktop/turn`, '重启后不应再有工具')).ok, true)
  assertNoHandoffTools(api.requests.at(-1), '显式禁用重启后')
  assert.equal(seenFrames.length, 5)
})
