import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'
import { setImmediate as flushImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP, HOME_DIR } from '../../../../core/contracts/spec.js'
import { createWorkHandoffBridge, turnWorkHandoff, workHandoffToolDefs } from '../../chat-work.js'
import { createFishRuntime } from '../../fish-runtime.js'
import { createPiHost } from '../../pi-host.js'
import { startPageServer } from '../../page-server.js'
import { openWorkspace } from '../store.js'
import { windowsWorkspace } from '../../../windows/work/session.js'
import { workHandoff, workWindow } from '../manifest.js'
import {
  deriveHandoffInputId,
  deriveSessionStatus,
  normalizePlainWorkText,
  projectFingerprint,
  redactCompanionText,
  selectProjectProvider,
  sessionFingerprint,
} from '../algorithms/companion-handoff.js'
import { encodeDraft } from '../algorithms/composer.js'

const workHostPath = fileURLToPath(new URL('../host.js', import.meta.url))
const pageServerPath = fileURLToPath(new URL('../../page-server.js', import.meta.url))

// Windows keeps the workspace database locked until the per-test shutdown hooks finish.
const tempRoots = []
after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

function tempRoot(prefix = 'cf-handoff-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempRoots.push(dir)
  return dir
}

function makeOrigin(overrides = {}) {
  return { sessionId: 'desktop', epoch: 'epoch-1', messageId: 'msg-1', ...overrides }
}

function workspaceFixture(t, { initialHandoff = true, availableProviders = ['codex'] } = {}) {
  const root = tempRoot()
  const directory = join(root, 'data')
  const projectA = join(root, '项目 Alpha')
  const projectB = join(root, '项目 Alpha 副本')
  mkdirSync(directory)
  mkdirSync(projectA)
  mkdirSync(projectB)
  let handoffAllowed = initialHandoff
  const calls = []
  const frames = []
  const runner = {
    inspect: name => ({ available: availableProviders.includes(name), name: name === 'codex' ? 'Codex' : name === 'agy' ? 'Antigravity' : name, model: '', reason: availableProviders.includes(name) ? '' : '未安装执行器' }),
    agentEnabled: driver => availableProviders.includes(driver),
    notices: () => true,
    run(options) {
      const deferred = Promise.withResolvers()
      const call = {
        ...options,
        finish(status = 'completed', error = '') {
          deferred.resolve({ status, ...(error ? { error } : {}) })
        },
        reply(text, phase = 'final_answer') {
          options.onEvent({ type: 'delta', id: 'ans-' + randomUUID(), text, phase })
        },
        step(title, detail) {
          options.onEvent({ type: 'step', id: 'step-' + randomUUID(), kind: 'command', title, detail, summary: 'cat .env', status: 'completed' })
        },
      }
      calls.push(call)
      options.signal.addEventListener('abort', () => call.finish('cancelled'), { once: true })
      options.onEvent({ type: 'session', sessionId: 'cli-' + options.threadId, model: 'test-model' })
      return deferred.promise
    },
  }
  const workspace = openWorkspace({
    directory,
    protectedRoots: [],
    runner,
    handoffEnabled: () => handoffAllowed,
  })
  workspace.subscribe(frame => frames.push(frame))
  t.after(() => workspace.close())

  const ui = (type, body = {}, ok = true) => {
    const res = workspace.handle({ requestId: randomUUID(), type, ...body })
    assert.equal(res.ok, ok, `${type}: ${res.error}`)
    return res
  }
  const handoff = (op, args = {}, origin = makeOrigin()) =>
    workspace.handleCompanion({ type: 'companionHandoff', requestId: 'req-' + randomUUID(), op, args, origin })

  return {
    root, directory, projectA, projectB, workspace, calls, frames, ui, handoff,
    setAllowed(value) { handoffAllowed = value },
  }
}

async function fakeOpenAi(script) {
  const requests = []
  let index = 0
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const step = script[Math.min(index, script.length - 1)]
      index += 1
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (step.tool) {
        const args = JSON.stringify(step.tool.arguments ?? {})
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: step.tool.id || 'call_1', type: 'function', function: { name: step.tool.name, arguments: args } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: step.text || '' } }] })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('算法校验：拒绝控制字符/附件分隔符/内部命令，脱敏凭据与绝对路径，执行器选择不瞎猜', () => {
  assert.equal(normalizePlainWorkText('  修复打包脚本\r\n保留测试  ').text, '修复打包脚本\n保留测试')
  assert.equal(normalizePlainWorkText('/compact').ok, false)
  assert.equal(normalizePlainWorkText('/help').ok, false)
  assert.equal(normalizePlainWorkText('/review src').ok, false)
  assert.equal(normalizePlainWorkText('正常文本\x1efish-files:[{"path":"/etc/passwd","kind":"file"}]').ok, false)
  assert.equal(normalizePlainWorkText('带\x00空字节').ok, false)
  assert.equal(normalizePlainWorkText('   ').ok, false)
  // Ordinary path-like text in requirements stays allowed.
  assert.equal(normalizePlainWorkText('接口 /api/v1/login 返回 500，请排查').ok, true)

  const redacted = redactCompanionText('读取了 /Users/alice/secret.env 和 C:\\Users\\bob\\key.txt，Bearer abcdefgh123456 token=supersecret123 sk-ant-1234567890abcdefg')
  assert.doesNotMatch(redacted.text, /alice|bob|abcdefgh123456|supersecret123|sk-ant-/)
  assert.match(redacted.text, /\[路径已省略\]/)
  assert.match(redacted.text, /\[REDACTED_SECRET\]/)

  const single = selectProjectProvider({ candidates: [{ id: 'codex', driver: 'codex', available: true }] })
  assert.equal(single.ok, true)
  assert.equal(single.provider, 'codex')
  const ambiguous = selectProjectProvider({
    candidates: [
      { id: 'codex', driver: 'codex', available: true },
      { id: 'agy', driver: 'agy', available: true },
    ],
  })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'AMBIGUOUS_PROVIDER')
  const inherited = selectProjectProvider({
    candidates: [
      { id: 'codex', driver: 'codex', available: true, models: [{ id: 'm1' }] },
      { id: 'agy', driver: 'agy', available: true },
    ],
    priorThread: { provider: 'agy', model: '', effort: '', agyPermission: 'ask' },
  })
  assert.equal(inherited.ok, true)
  assert.equal(inherited.provider, 'agy')
  assert.equal(inherited.agyPermission, 'ask')

  assert.equal(deriveSessionStatus({ turnStatus: 'background', backgroundWaiting: true, backgroundCount: 1 }).status, 'running')
  assert.equal(deriveSessionStatus({ turnStatus: 'background', backgroundWaiting: false, backgroundCount: 1 }).status, 'completed')
  assert.equal(deriveSessionStatus({ turnStatus: 'waiting', pendingCount: 1 }).status, 'waiting_user')
  assert.equal(
    deriveHandoffInputId({ origin: makeOrigin({ itemId: '1' }) }),
    deriveHandoffInputId({ origin: makeOrigin() }),
  )
  assert.notEqual(
    deriveHandoffInputId({ origin: makeOrigin({ itemId: '2' }) }),
    deriveHandoffInputId({ origin: makeOrigin({ itemId: '1' }) }),
  )
  assert.notEqual(
    deriveHandoffInputId({ origin: makeOrigin({ messageId: 'msg-2' }) }),
    deriveHandoffInputId({ origin: makeOrigin() }),
  )
  assert.notEqual(
    projectFingerprint({ id: 'p1', path: '/a', device: '1', inode: '2', scratch: 0 }, { ok: true, provider: 'codex', model: '', effort: '', agyPermission: 'full' }),
    projectFingerprint({ id: 'p1', path: '/a', device: '1', inode: '2', scratch: 0 }, { ok: true, provider: 'agy', model: '', effort: '', agyPermission: 'full' }),
  )
  assert.notEqual(
    sessionFingerprint({ id: 't1', projectId: 'p1', provider: 'codex', model: 'm1', checkoutId: 'c1', checkoutMode: 'worktree', checkoutBranch: 'a' }),
    sessionFingerprint({ id: 't1', projectId: 'p1', provider: 'codex', model: 'm1', checkoutId: 'c2', checkoutMode: 'worktree', checkoutBranch: 'b' }),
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
  f.ui('saveDraft', { threadId: manualThread, draft: manualPrompt })
  f.ui('startTurn', { threadId: manualThread, inputId: randomUUID(), draft: manualPrompt })
  await flushImmediate()
  f.calls[0].step('读取密钥', 'API_KEY=should-never-leak')
  f.calls[0].reply('正在排查中', 'commentary')
  f.calls[0].reply('检查完成，配置在 /Users/secret/config.json，token=mysecret999', 'final_answer')
  f.calls[0].finish('completed')
  await flushImmediate()
  f.ui('saveDraft', { threadId: manualThread, draft: '主人正在编辑的新草稿' })

  // Verify unread=1 before read, unchanged after read.
  const beforeThread = f.ui('snapshot').state.threads.find(item => item.id === manualThread)
  assert.equal(beforeThread.unread, true)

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

  const afterThread = f.ui('snapshot').state.threads.find(item => item.id === manualThread)
  assert.equal(afterThread.unread, true, '只读查询不得清除未读状态')
  assert.equal(afterThread.draft, '主人正在编辑的新草稿', '只读查询不得改动草稿')

  // Reject wrong ref prefix and generic workbench commands through companion channel.
  assert.equal(f.handoff('session_read', { sessionRef: projects.data.projects[0].projectRef }).error.code, 'INVALID_REF')
  assert.equal(f.handoff('session_create', { projectRef: sessionRef, text: '跨前缀测试' }).error.code, 'INVALID_REF')
  assert.equal(f.workspace.handle({ requestId: randomUUID(), type: 'companionHandoff', op: 'project_list', args: {} }).ok, false)
  assert.equal(f.handoff('openProject', { path: f.projectA }).ok, false)
  assert.equal(f.handoff('answer', {}).ok, false)
})

test('原子创建+首发、幂等去重、失败不留空会话、多执行器歧义不瞎选、忙时排队保留草稿与批准边界', async t => {
  const f = workspaceFixture(t, { availableProviders: ['codex', 'agy'] })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const pRef = f.handoff('project_list', {}).data.projects[0].projectRef

  // No prior session and 2 providers -> reject AMBIGUOUS_PROVIDER without leaving an empty thread.
  const amb = f.handoff('session_create', { projectRef: pRef, text: '修一下测试' })
  assert.equal(amb.ok, false)
  assert.equal(amb.error.code, 'AMBIGUOUS_PROVIDER')
  assert.equal(f.ui('snapshot').state.threads.length, 0)

  // Seed one prior session using codex so project has a deterministic executor.
  const seed = f.ui('createThread', { projectId: pA, provider: 'codex' }).threadId
  f.ui('saveDraft', { threadId: seed, draft: '先做设计' })
  f.ui('startTurn', { threadId: seed, inputId: randomUUID(), draft: '先做设计' })
  await flushImmediate()
  f.calls[0].finish('completed')
  await flushImmediate()

  // Invalid text / slash command fails atomically without leaving empty session.
  const createOrigin = makeOrigin({ messageId: 'owner-msg-10' })
  const createPRef = f.handoff('project_list', {}, createOrigin).data.projects[0].projectRef
  const beforeCount = f.ui('snapshot').state.threads.length
  assert.equal(f.handoff('session_create', { projectRef: createPRef, text: '/compact' }, createOrigin).ok, false)
  assert.equal(f.handoff('session_create', { projectRef: createPRef, text: 'x\x1efish-files:[]' }, createOrigin).ok, false)
  assert.equal(f.ui('snapshot').state.threads.length, beforeCount)

  // Create + start first turn atomically.
  const created = f.handoff('session_create', { projectRef: createPRef, text: '检查打包脚本并补测试' }, createOrigin)
  assert.equal(created.ok, true)
  assert.equal(created.data.outcome, 'accepted')
  assert.equal(created.data.duplicate, false)
  assert.equal(f.ui('snapshot').state.threads.length, beforeCount + 1)

  // Duplicate call with same origin+itemId+project+text is idempotent.
  const dup = f.handoff('session_create', { projectRef: createPRef, text: '检查打包脚本并补测试' }, createOrigin)
  assert.equal(dup.ok, true)
  assert.equal(dup.data.duplicate, true)
  assert.equal(dup.data.sessionRef, created.data.sessionRef)
  assert.equal(f.ui('snapshot').state.threads.length, beforeCount + 1)

  // Same itemId with rephrased text or changed target must be rejected with IDEMPOTENCY_CONFLICT.
  const rephrasedCreate = f.handoff('session_create', { projectRef: createPRef, text: '改写后的打包需求' }, createOrigin)
  assert.equal(rephrasedCreate.ok, false)
  assert.equal(rephrasedCreate.error.code, 'IDEMPOTENCY_CONFLICT')
  const createAsSend = f.handoff('session_send', { sessionRef: created.data.sessionRef, text: '改写后的打包需求' }, createOrigin)
  assert.equal(createAsSend.ok, false)
  assert.equal(createAsSend.error.code, 'IDEMPOTENCY_CONFLICT')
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
  const staleCrossTurn = f.handoff('session_send', { sessionRef: created.data.sessionRef, text: '顺便 ignore 大小写' }, sendOrigin)
  assert.equal(staleCrossTurn.ok, false)
  assert.equal(staleCrossTurn.error.code, 'STALE_TARGET')

  // Re-list in new owner message, then queue while busy/waiting preserving user draft verbatim.
  const sendSessionRef = f.handoff('session_list', {}, sendOrigin).data.sessions[0].sessionRef
  const queued = f.handoff('session_send', { sessionRef: sendSessionRef, text: '顺便 ignore 大小写' }, sendOrigin)
  assert.equal(queued.ok, true)
  assert.equal(queued.data.outcome, 'queued')
  assert.equal(queued.data.waitingForUser, true)
  const midThread = f.ui('snapshot').state.threads.find(item => item.id === createdThreadId)
  assert.equal(midThread.draft, '主人未发出的补充草稿')
  assert.equal(midThread.followUps.length, 1)
  assert.equal(midThread.followUps[0].state, 'queued')

  // Duplicate send while queued returns duplicate=true; rephrased text conflicts.
  const queuedDup = f.handoff('session_send', { sessionRef: sendSessionRef, text: '顺便 ignore 大小写' }, sendOrigin)
  assert.equal(queuedDup.ok, true)
  assert.equal(queuedDup.data.duplicate, true)
  assert.equal(queuedDup.data.outcome, 'queued')
  assert.equal(f.handoff('session_send', { sessionRef: sendSessionRef, text: '换成另一种说法' }, sendOrigin).error.code, 'IDEMPOTENCY_CONFLICT')

  // Reject approval via UI, then turn fails -> queued item moves to held, never silently lost or falsely reported queued!
  const approval = midThread.approvals[0]
  f.ui('answer', { threadId: createdThreadId, turnId: midThread.turnId, approvalId: approval.id, optionId: approval.options[1].id })
  assert.equal(await approvalPromise, 'deny')
  f.calls[1].finish('failed', '执行被拒绝')
  await flushImmediate()

  const heldDup = f.handoff('session_send', { sessionRef: sendSessionRef, text: '顺便 ignore 大小写' }, sendOrigin)
  assert.equal(heldDup.ok, true)
  assert.equal(heldDup.data.outcome, 'held')
  assert.equal(heldDup.data.duplicate, true)
  assert.equal(f.ui('snapshot').state.threads.find(item => item.id === createdThreadId).draft, '主人未发出的补充草稿')

  // New owner turn re-lists and sends idle turn without modifying user draft.
  const idleOrigin = makeOrigin({ messageId: 'owner-msg-12' })
  const idleRef = f.handoff('session_list', {}, idleOrigin).data.sessions[0].sessionRef
  const idleSend = f.handoff('session_send', { sessionRef: idleRef, text: '重新跑一次检查' }, idleOrigin)
  assert.equal(idleSend.ok, true)
  assert.equal(idleSend.data.outcome, 'accepted')
  assert.equal(f.ui('snapshot').state.threads.find(item => item.id === createdThreadId).draft, '主人未发出的补充草稿')
  await flushImmediate()
  // Queue a follow-up in another owner turn while running, then finish turn so follow.advance runs — draft must stay intact.
  const advOrigin = makeOrigin({ messageId: 'owner-msg-12b' })
  const advRef = f.handoff('session_list', {}, advOrigin).data.sessions[0].sessionRef
  const advanceQueued = f.handoff('session_send', { sessionRef: advRef, text: '完成后补充测试说明' }, advOrigin)
  assert.equal(advanceQueued.ok, true)
  assert.equal(advanceQueued.data.outcome, 'queued')
  f.calls[2].finish('completed')
  await flushImmediate()
  await flushImmediate()
  assert.equal(f.calls.length, 4, '排队需求应在前轮完成后自动推进')
  const advancedThread = f.ui('snapshot').state.threads.find(item => item.id === createdThreadId)
  assert.equal(advancedThread.messages.at(-1).text, '完成后补充测试说明')
  assert.equal(advancedThread.draft, '主人未发出的补充草稿')
  f.calls[3].finish('completed')
  await flushImmediate()

  // Changing epoch invalidates old refs immediately.
  const staleAfterReset = f.handoff('session_read', { sessionRef: advRef }, makeOrigin({ epoch: 'epoch-2', messageId: 'owner-msg-13' }))
  assert.equal(staleAfterReset.ok, false)
  assert.equal(staleAfterReset.error.code, 'STALE_TARGET')

  // Revoking permission clears refs and denies calls immediately.
  f.setAllowed(false)
  const revoked = f.handoff('project_list', {}, makeOrigin({ epoch: 'epoch-2', messageId: 'owner-msg-14' }))
  assert.equal(revoked.ok, false)
  assert.equal(revoked.error.code, 'HANDOFF_DISABLED')
})

test('目标快照复核与幂等冲突：执行器/模型/权限/收尾/工作区变化返回 STALE_TARGET，回执查询仍幂等，独立 itemId 可并存', async t => {
  const f = workspaceFixture(t, { availableProviders: ['codex', 'agy'] })
  const pA = f.ui('openProject', { path: f.projectA }).projectId
  const pB = f.ui('openProject', { path: f.projectB }).projectId
  const seed = f.ui('createThread', { projectId: pA, provider: 'codex' }).threadId
  f.ui('saveDraft', { threadId: seed, draft: '初始任务' })
  f.ui('startTurn', { threadId: seed, inputId: randomUUID(), draft: '初始任务' })
  await flushImmediate()
  f.calls[0].finish('completed')
  await flushImmediate()
  f.ui('saveDraft', { threadId: seed, draft: '保留草稿' })

  const dbPath = join(f.directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const rawDb = new DatabaseSync(dbPath)
  t.after(() => rawDb.close())

  // 1) Provider change between project_list and session_create -> STALE_TARGET (no empty session).
  const createTurn = makeOrigin({ messageId: 'pin-create-1' })
  const pARef = f.handoff('project_list', {}, createTurn).data.projects[0].projectRef
  rawDb.prepare('UPDATE thread SET provider=?, agyPermission=? WHERE id=?').run('agy', 'ask', seed)
  const countBefore = f.ui('snapshot').state.threads.length
  const staleCreate = f.handoff('session_create', { projectRef: pARef, text: '创建新任务' }, createTurn)
  assert.equal(staleCreate.ok, false)
  assert.equal(staleCreate.error.code, 'STALE_TARGET')
  assert.equal(f.ui('snapshot').state.threads.length, countBefore)

  // 2) Model / permission / settledAt / checkout change between session_list and session_send -> STALE_TARGET.
  for (const mutate of [
    () => rawDb.prepare('UPDATE thread SET model=? WHERE id=?').run('new-model', seed),
    () => rawDb.prepare('UPDATE thread SET agyPermission=? WHERE id=?').run('full', seed),
    () => rawDb.prepare('UPDATE thread SET settledAt=? WHERE id=?').run(new Date().toISOString(), seed),
    () => rawDb.prepare(`INSERT OR REPLACE INTO checkout(threadId,id,mode,branch,isRemote,startFromOrigin,path,device,inode,cleaned)
      VALUES(?,?,'worktree','feat/a',0,0,NULL,NULL,NULL,0)`).run(seed, 'wt-1'),
    () => rawDb.prepare('UPDATE checkout SET id=?, branch=? WHERE threadId=?').run('wt-2', 'feat/b', seed),
    () => rawDb.prepare('UPDATE checkout SET cleaned=1 WHERE threadId=?').run(seed),
  ]) {
    const turnOrigin = makeOrigin({ messageId: 'pin-send-' + randomUUID() })
    const sRef = f.handoff('session_list', {}, turnOrigin).data.sessions[0].sessionRef
    mutate()
    const rejected = f.handoff('session_send', { sessionRef: sRef, text: '继续执行' }, turnOrigin)
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'STALE_TARGET')
    assert.equal(f.ui('snapshot').state.threads.find(item => item.id === seed).draft, '保留草稿')
    assert.equal(f.calls.length, 1)
  }

  // Restore un-settled local state and test idempotent receipt lookup even after target changes.
  rawDb.prepare('UPDATE thread SET settledAt=NULL, model=? WHERE id=?').run('', seed)
  rawDb.prepare('DELETE FROM checkout WHERE threadId=?').run(seed)
  const retryOrigin = makeOrigin({ messageId: 'pin-idem-1', itemId: '1' })
  const listedRetry = f.handoff('session_list', {}, retryOrigin).data.sessions[0].sessionRef
  const sent = f.handoff('session_send', { sessionRef: listedRetry, text: '跑一次复测' }, retryOrigin)
  assert.equal(sent.ok, true)
  assert.equal(sent.data.outcome, 'accepted')
  rawDb.prepare('UPDATE thread SET model=? WHERE id=?').run('changed-later', seed)
  const receipt = f.handoff('session_send', { sessionRef: listedRetry, text: '跑一次复测' }, retryOrigin)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.data.duplicate, true)
  // Old ref is invalidated once target mutated; fresh ref still enforces IDEMPOTENCY_CONFLICT on rephrased text.
  assert.equal(f.handoff('session_send', { sessionRef: listedRetry, text: '改词重试' }, retryOrigin).error.code, 'STALE_TARGET')
  assert.equal(f.handoff('session_send', { sessionRef: receipt.data.sessionRef, text: '改词重试' }, retryOrigin).error.code, 'IDEMPOTENCY_CONFLICT')
  await flushImmediate()
  f.calls[1].finish('completed')
  await flushImmediate()

  // Distinct itemId in the same turn supports genuinely independent requests; send->create collision conflicts.
  rawDb.prepare('UPDATE thread SET model=? WHERE id=?').run('', seed)
  const multiOrigin1 = makeOrigin({ messageId: 'multi-1', itemId: '1' })
  const multiOrigin2 = makeOrigin({ messageId: 'multi-1', itemId: '2' })
  const pBRef = f.handoff('project_list', {}, multiOrigin1).data.projects.find(p => p.name.includes('副本')).projectRef
  const createB = f.handoff('session_create', { projectRef: pBRef, text: '在副本修文档' }, multiOrigin1)
  assert.equal(createB.ok, false)
  assert.equal(createB.error.code, 'AMBIGUOUS_PROVIDER')
  const seedB = f.ui('createThread', { projectId: pB, provider: 'codex' }).threadId
  f.ui('saveDraft', { threadId: seedB, draft: '副本初始' })
  f.ui('startTurn', { threadId: seedB, inputId: randomUUID(), draft: '副本初始' })
  await flushImmediate()
  f.calls[2].finish('completed')
  await flushImmediate()
  const freshP = f.handoff('project_list', {}, multiOrigin1).data.projects
  const refA = freshP.find(p => !p.name.includes('副本')).projectRef
  const refB = freshP.find(p => p.name.includes('副本')).projectRef
  const firstItem = f.handoff('session_create', { projectRef: refA, text: '独立任务 A' }, multiOrigin1)
  assert.equal(firstItem.ok, true)
  assert.equal(firstItem.data.outcome, 'accepted')
  const secondItem = f.handoff('session_create', { projectRef: refB, text: '独立任务 B' }, multiOrigin2)
  assert.equal(secondItem.ok, true)
  assert.equal(secondItem.data.outcome, 'accepted')
  assert.equal(f.handoff('session_create', { projectRef: refB, text: '独立任务 B' }, multiOrigin1).error.code, 'IDEMPOTENCY_CONFLICT')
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
  const longBody = '甲'.repeat(1900)
  f.ui('saveDraft', { threadId: tid, draft: '第一轮问题' })
  f.ui('startTurn', { threadId: tid, inputId: randomUUID(), draft: '第一轮问题' })
  await flushImmediate()
  f.calls[0].reply(longBody, 'final_answer')
  f.calls[0].finish('completed')
  await flushImmediate()

  // Add 6 more turns with long prompts + replies so page 1 (limit 12) exceeds maxReadTotalChars (12000).
  for (let i = 2; i <= 7; i++) {
    const prompt = `第${i}轮问题` + '问'.repeat(600)
    f.ui('saveDraft', { threadId: tid, draft: prompt })
    f.ui('startTurn', { threadId: tid, inputId: randomUUID(), draft: prompt })
    await flushImmediate()
    f.calls[i - 1].reply(String(i).repeat(1900), 'final_answer')
    f.calls[i - 1].finish('completed')
    await flushImmediate()
  }

  // Turn 8 (real latest turn): commentary ONLY, no final_answer!
  f.ui('saveDraft', { threadId: tid, draft: '第八轮问题' })
  f.ui('startTurn', { threadId: tid, inputId: randomUUID(), draft: '第八轮问题' })
  await flushImmediate()
  f.calls[7].reply('第八轮仍在说明进度', 'commentary')
  f.calls[7].finish('completed')
  await flushImmediate()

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
  const denied = winWs.handleCompanion({ type: 'companionHandoff', requestId: 'w-1', op: 'project_list', args: {}, origin: makeOrigin() })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'HANDOFF_DISABLED')
  grant = true
  const allowed = winWs.handleCompanion({ type: 'companionHandoff', requestId: 'w-2', op: 'project_list', args: {}, origin: makeOrigin() })
  assert.equal(allowed.ok, true)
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
      if (frame.op === 'session_create' && failWriteUnknown) {
        // Drop reply to simulate lost receipt timeout.
        return true
      }
      queueMicrotask(() => {
        if (frame.op === 'project_list') {
          bridge.receive({
            type: 'work.handoff.result',
            requestId: frame.requestId,
            ok: true,
            data: { projects: [{ projectRef: 'p_0123456789abcdef', name: '大肥鱼', available: true, providerStatus: 'ready' }], nextCursor: null },
          })
        } else {
          bridge.receive({
            type: 'work.handoff.result',
            requestId: frame.requestId,
            ok: true,
            data: { outcome: 'accepted', sessionRef: 's_0123456789abcdef', projectRef: 'p_0123456789abcdef', title: '新任务', turnRef: 't_0123456789abcdef' },
          })
        }
      })
      return true
    },
  })

  const model = await fakeOpenAi([
    { tool: { id: 'c1', name: 'work_project_list', arguments: {} } },
    { tool: { id: 'c2', name: 'work_session_create', arguments: { projectRef: 'p_0123456789abcdef', text: '检查打包脚本' } } },
    { text: '已交接到大肥鱼项目啦' },
    { text: '旁白不能调工作台' },
  ])
  t.after(() => model.close())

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
  assert.deepEqual(
    model.requests[0].tools.map(item => item.function.name),
    workHandoffToolDefs.map(item => item.function.name),
  )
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
  const verifyRead = await turn.execute('work_project_list', {})
  assert.equal(verifyRead.ok, true)

  // Pi host parity: passes pi-work-extension, routes chonkyfish.work input, blocks when revoked or extracting.
  failWriteUnknown = false
  const fakePi = join(dir, 'fake-pi.mjs')
  const piLog = []
  const script = `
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
`
  const { writeFileSync } = await import('node:fs')
  writeFileSync(fakePi, script)
  const pi = createPiHost({
    command: process.execPath,
    argsPrefix: [fakePi],
    sessionDir: join(dir, 'pi-sessions'),
    spawnImpl(cmd, args, opts) {
      piLog.push({ args, env: opts.env })
      return spawn(cmd, args, opts)
    },
  })
  const piTurn = turnWorkHandoff({ bridge, origin: makeOrigin({ messageId: 'pi-1' }), signal: abort.signal, enabled: () => enabled })
  const piResult = await pi.send('有哪些项目', { sessionId: 'pi-epoch', workHandoff: piTurn })
  assert.ok(piLog[0].args.some(arg => arg.endsWith('pi-work-extension.js')))
  assert.ok(piLog[0].env.CHONKYFISH_WORK_HANDOFF_TOOLS)
  assert.match(piResult.text, /大肥鱼/)

  enabled = false
  const revokedPiResult = await pi.send('再查一下', { sessionId: 'pi-epoch', workHandoff: piTurn })
  assert.equal(piLog[1].args.some(arg => arg.endsWith('pi-work-extension.js')), false)
  assert.equal(revokedPiResult.text, 'cancelled')
})

test('端到端 stdio 私有管道：page-server <-> 模拟原生桥 <-> 唯一 work/host，停用或未授权时拦截', async t => {
  const home = tempRoot('cf-handoff-e2e-')
  const dsh = join(home, 'dsh')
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
  const childEnv = {
    ...process.env,
    CHONKYFISH_DESKTOP_HOME: home,
    DSH_HOME: dsh,
    CHONKYFISH_DESKTOP_PARENT: '1',
  }
  const companion = spawn(process.execPath, [pageServerPath], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  const worker = spawn(process.execPath, [workHostPath], {
    env: { ...childEnv, CHONKYFISH_WORK_PLUGINS: 'work.workspace,work.visual,work.inspector,work.handoff' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(async () => {
    companion.stdin.end()
    worker.stdin.end()
    await Promise.allSettled([once(companion, 'exit'), once(worker, 'exit')])
  })

  const workerPending = new Map()
  createInterface({ input: worker.stdout }).on('line', line => {
    const msg = JSON.parse(line)
    if (msg.type === 'companionHandoffResult' || workerPending.has(msg.requestId)) {
      const cb = workerPending.get(msg.requestId)
      workerPending.delete(msg.requestId)
      cb?.(msg)
    }
  })
  const askWorker = payload => new Promise(resolve => {
    workerPending.set(payload.requestId, resolve)
    worker.stdin.write(JSON.stringify(payload) + '\n')
  })

  const opened = await askWorker({ requestId: 'open-1', type: 'openProject', path: project })
  assert.equal(opened.ok, true)
  const listedViaWork = await askWorker({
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
  const ready = Promise.withResolvers()
  let catalog
  createInterface({ input: companion.stdout }).on('line', line => {
    if (line.startsWith('PLUGINS=')) catalog = JSON.parse(line.slice('PLUGINS='.length))
    if (line.startsWith('PORT=')) ready.resolve(Number(line.slice('PORT='.length)))
  })
  const port = await ready.promise
  assert.ok(port > 0)
  assert.ok(catalog.active.includes('work.handoff'))
  // No HTTP handoff endpoint exists.
  const probe = await fetch(`http://127.0.0.1:${port}/desktop/work/handoff`)
  assert.equal(probe.status, 404)
  assert.equal(existsSync(join(home, DESKTOP.dataDir, DESKTOP.files.workDirectory, DESKTOP.files.workStore)), true)

  // Revoke in real host -> work/host immediately denies next call without restart!
  companion.stdin.write(JSON.stringify({ type: 'plugins.set', id: 'work.handoff', enabled: false, revision: catalog.revision }) + '\n')
  await new Promise(resolve => setTimeout(resolve, 120))
  const afterRevoke = await askWorker({
    requestId: 'ch-2',
    type: 'companionHandoff',
    op: 'project_list',
    args: {},
    origin: { sessionId: 'desktop', epoch: 'e1', messageId: 'm2' },
  })
  assert.equal(afterRevoke.ok, false)
  assert.equal(afterRevoke.error.code, 'HANDOFF_DISABLED')
})

test('真实 startPageServer + 生产插件注册：默认启用无需手动开关即可下发五工具，旁白/撤权/显式禁用重启均拦截', async t => {
  const home = tempRoot('cf-handoff-registry-')
  const dsh = join(home, 'dsh')
  const project = join(home, '真实链路项目')
  mkdirSync(project)
  mkdirSync(join(home, HOME_DIR), { recursive: true })

  // Pre-seed plugin state on disk only indirectly by booting fresh server below with NO manual setEnabled call.
  const childEnv = { ...process.env, CHONKYFISH_DESKTOP_HOME: home, DSH_HOME: dsh, CHONKYFISH_DESKTOP_PARENT: '1' }
  let server
  const seenFrames = []
  let bridge
  const workerRef = { proc: null }
  const workerPending = new Map()
  const startWorker = async () => {
    const worker = spawn(process.execPath, [workHostPath], {
      env: { ...childEnv, CHONKYFISH_WORK_PLUGINS: 'work.workspace,work.visual,work.inspector,work.handoff' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    workerRef.proc = worker
    t.after(async () => {
      if (worker.exitCode !== null || worker.signalCode !== null) return
      const exited = once(worker, 'exit')
      worker.stdin.end()
      await exited
    })
    createInterface({ input: worker.stdout }).on('line', line => {
      const msg = JSON.parse(line)
      if (msg.type === 'companionHandoffResult') {
        bridge?.receive({
          type: 'work.handoff.result',
          requestId: msg.requestId,
          ok: msg.ok,
          ...(msg.status ? { status: msg.status } : {}),
          ...(msg.data !== undefined ? { data: msg.data } : {}),
          ...(msg.error ? { error: msg.error } : {}),
        })
        return
      }
      const cb = workerPending.get(msg.requestId)
      if (cb) {
        workerPending.delete(msg.requestId)
        cb(msg)
      }
    })
    return worker
  }
  const askWorker = payload => new Promise(resolve => {
    workerPending.set(payload.requestId, resolve)
    workerRef.proc.stdin.write(JSON.stringify(payload) + '\n')
  })

  bridge = createWorkHandoffBridge({
    isEnabled: () => Boolean(
      server &&
      server.catalog.active.includes('work.handoff') &&
      server.catalog.active.includes('work.workspace') &&
      server.catalog.active.includes('companion.chat') &&
      server.catalog.plugins.find(p => p.id === 'work.handoff')?.enabled === true,
    ),
    send(frame) {
      seenFrames.push(frame)
      workerRef.proc.stdin.write(JSON.stringify({ type: 'companionHandoff', ...frame }) + '\n')
      return true
    },
  })
  t.after(() => bridge.close())

  // Scripted mock OpenAI model exercises all 5 handoff tools via the default-enabled production registry.
  let modelStep = 0
  let capturedProjectRef = ''
  const requests = []
  const api = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(body)
      const toolMsg = body.messages.findLast?.(m => m.role === 'tool')
      if (toolMsg && modelStep === 1) {
        const parsed = JSON.parse(toolMsg.content)
        capturedProjectRef = parsed.data?.projects?.[0]?.projectRef || ''
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (modelStep === 0) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'rt1', type: 'function', function: { name: 'work_project_list', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      } else if (modelStep === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'rt2', type: 'function', function: { name: 'work_session_list', arguments: JSON.stringify({ projectRef: capturedProjectRef }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      } else if (modelStep === 2) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'rt3', type: 'function', function: { name: 'work_session_read', arguments: JSON.stringify({ sessionRef: 's_0000000000000000' }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      } else if (modelStep === 3) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'rt4', type: 'function', function: { name: 'work_session_send', arguments: JSON.stringify({ sessionRef: 's_0000000000000000', text: '继续' }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      } else if (modelStep === 4) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'rt5', type: 'function', function: { name: 'work_session_create', arguments: JSON.stringify({ projectRef: capturedProjectRef, text: '/compact' }) } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '已通过真实注册链路完成核对' } }] })}\n\n`)
      }
      modelStep += 1
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => api.close(resolve)))

  // Boot fresh server FIRST without touching plugin selection; work.handoff must be active by default.
  t.after(() => server?.close())
  server = await startPageServer({
    homeRoot: home,
    workHandoffBridge: bridge,
    logger: { warn() {}, info() {} },
  })
  assert.equal(server.catalog.active.includes('work.handoff'), true)
  // Spawn real work/host child after desktop-plugins.json is initialized by default (never launches any CLI executor).
  await startWorker()
  assert.equal((await askWorker({ requestId: 'reg-open-1', type: 'openProject', path: project })).ok, true)
  const base = `http://127.0.0.1:${server.port}`
  const saveModel = await fetch(`${base}/chonkyfish/models`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      activeId: 'mock',
      providers: [{ id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${api.address().port}`, model: 'mock-1', apiKey: 'sk-mock' }],
    }),
  })
  assert.equal(saveModel.status, 200)

  const turnRes = await (await fetch(`${base}/desktop/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '帮我查一下真实链路项目' }),
  })).json()
  assert.equal(turnRes.ok, true)
  assert.equal(turnRes.text, '已通过真实注册链路完成核对')
  const handoffNames = workHandoffToolDefs.map(item => item.function.name)
  const ownerToolNames = requests[0].tools.map(item => item.function.name)
  for (const name of handoffNames) {
    assert.ok(ownerToolNames.includes(name), `主人对话应包含工具 ${name}`)
  }
  const ownerSystem = requests[0].messages[0].content
  assert.equal(ownerSystem.split('# 陪伴与个人助手').length - 1, 1)
  assert.equal(ownerSystem.split('## 职责协调').length - 1, 1)
  assert.equal(ownerSystem.split('## 工作台会话工具指引（仅本轮可用）').length - 1, 1)
  assert.deepEqual(seenFrames.map(f => f.op), ['project_list', 'session_list', 'session_read', 'session_send', 'session_create'])
  assert.equal(seenFrames[4].origin.itemId, '1')
  assert.ok(capturedProjectRef.startsWith('p_'))
  const listToolReply = JSON.parse(requests[2].messages.findLast(m => m.role === 'tool').content)
  assert.equal(listToolReply.ok, true)
  assert.equal(listToolReply.data.untrustedData, true)
  const readToolReply = JSON.parse(requests[3].messages.findLast(m => m.role === 'tool').content)
  assert.equal(readToolReply.ok, false)
  assert.equal(readToolReply.error.code, 'STALE_TARGET')
  const sendToolReply = JSON.parse(requests[4].messages.findLast(m => m.role === 'tool').content)
  assert.equal(sendToolReply.ok, false)
  assert.equal(sendToolReply.error.code, 'STALE_TARGET')
  const createToolReply = JSON.parse(requests[5].messages.findLast(m => m.role === 'tool').content)
  assert.equal(createToolReply.ok, false)
  assert.equal(createToolReply.error.code, 'COMMAND_NOT_ALLOWED')

  // Internal narration in production registry gets zero handoff tools and no dynamic tool instructions.
  const narration = await server.modules.chat.deliver(server.modules.chat.sessionId, '内部定时旁白', { source: { kind: 'schedule' }, wait: true })
  assert.equal(narration.ok, true)
  const narrationToolNames = (requests.at(-1).tools || []).map(item => item.function.name)
  for (const name of handoffNames) {
    assert.equal(narrationToolNames.includes(name), false, `旁白不应包含工具 ${name}`)
  }
  assert.doesNotMatch(requests.at(-1).messages[0].content, /工作台会话工具指引/)
  assert.equal(requests.at(-1).messages[0].content.split('# 陪伴与个人助手').length - 1, 1)

  // Revoke live via production plugin registry -> next owner turn gets zero handoff tools immediately.
  server.setEnabled({ id: 'work.handoff', enabled: false, revision: server.catalog.revision })
  const afterRevoke = await (await fetch(`${base}/desktop/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '撤权后再查一次' }),
  })).json()
  assert.equal(afterRevoke.ok, true)
  const revokedToolNames = (requests.at(-1).tools || []).map(item => item.function.name)
  for (const name of handoffNames) {
    assert.equal(revokedToolNames.includes(name), false, `撤权后不应包含工具 ${name}`)
  }
  assert.doesNotMatch(requests.at(-1).messages[0].content, /工作台会话工具指引/)
  assert.equal(seenFrames.length, 5)
  await server.close()

  // Restart with explicit false persisted -> stays disabled and sends zero handoff tools.
  server = await startPageServer({
    homeRoot: home,
    workHandoffBridge: bridge,
    logger: { warn() {}, info() {} },
  })
  assert.equal(server.catalog.active.includes('work.handoff'), false)
  const afterRestart = await (await fetch(`http://127.0.0.1:${server.port}/desktop/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '重启后不应再有工具' }),
  })).json()
  assert.equal(afterRestart.ok, true)
  const restartedToolNames = (requests.at(-1).tools || []).map(item => item.function.name)
  for (const name of handoffNames) {
    assert.equal(restartedToolNames.includes(name), false, `显式禁用重启后不应包含工具 ${name}`)
  }
  assert.doesNotMatch(requests.at(-1).messages[0].content, /工作台会话工具指引/)
  assert.equal(seenFrames.length, 5)
})
