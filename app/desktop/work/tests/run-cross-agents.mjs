import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter, once } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { AGENT_AVATAR_IDS } from '../algorithms/agent-avatars.ts'
import { backgroundGroup } from '../background.ts'
import { createAgentBridge } from '../agent-bridge.ts'
import { createTurnExecutor } from '../turn-executor.ts'
import { workbenchInstructions } from '../workbench-instructions.ts'
import { formatGuideList, selectGuideSection } from '../algorithms/guide-sections.ts'
import { openDatabase } from '../database.ts'
import { recordAgents } from '../agent-threads.ts'
import { installHistoryViews } from '../forks.ts'
import { attachmentSuggestions } from '../attachment-search.ts'
import { connectTool, shellInstructions, toolChannel } from '../tool-socket.ts'
import { buildWorkAgent } from '../tools/build-work-agent.mjs'
import './run-agent-roster.mjs'
import './run-agent-handbook-cli.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cf-cross-agent-cli-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const agent = buildWorkAgent(bin)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  return { root, agent }
}

function run(agent, args = [], { input, env = {} } = {}) {
  const inherited = { ...process.env }
  delete inherited.CHONKYFISH_AGENT_SOCKET
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [agent, ...args], { env: { ...inherited, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout = [], stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }))
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

async function bridgeFixture(t, agent, { forked = false, memories } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cf-cross-agent-bridge-'))
  const directory = join(root, 'desktop')
  mkdirSync(directory)
  const database = openDatabase(directory)
  const { db } = database
  const sourceThreadId = '7daaf45f-5a12-468e-a214-2020d8809920'
  let threadId = sourceThreadId
  const turnId = 'b0f956e8-5be6-4f7e-a4d3-e132f662ba92'
  const now = new Date().toISOString()
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)')
    .run('agent-project', 'Agent project', root, 'agent-device', 'agent-inode')
  db.prepare(`INSERT INTO thread(id,projectId,provider,draft,updatedAt,turnId)
    VALUES(?,?,?,?,?,?)`).run(sourceThreadId, 'agent-project', 'codex', '', now, turnId)
  db.prepare(`INSERT INTO turn(id,threadId,inputId,provider,status,error,updatedAt,startedAt,selectedModel,selectedEffort)
    VALUES(?,?,?,'codex','background','',?,?,?,?)`).run(turnId, threadId, 'agent-input', now, now, 'gpt-5.4', 'high')
  const transaction = callback => database.transaction(callback)
  db.prepare(`INSERT OR REPLACE INTO agentRole(id,title,providerId,model,effort,whenToUse,updatedAt)
    VALUES('ui','UI 与前端','agy','gemini-2.5-pro','high','界面工作',?)`).run(now)
  installHistoryViews(db)
  if (forked) {
    const forkId = '8f11d1b4-1b72-4ac0-8d9d-bccb7cd403b6'
    const childId = 'agt_' + '1'.repeat(32)
    const messageId = 'c31bde7f-10d0-4f9c-a5c7-e96673e331f1'
    db.prepare(`INSERT INTO thread(id,projectId,provider,instanceId,model,effort,draft,updatedAt,turnId)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(forkId, 'agent-project', 'codex', 'codex', 'gpt-5.4', 'high', '', now, turnId)
    db.prepare('INSERT INTO threadFork(threadId,sourceThreadId,rootThreadId,turnId) VALUES(?,?,?,?)').run(forkId, sourceThreadId, sourceThreadId, turnId)
    db.prepare('INSERT INTO forkHistory(threadId,turnId) VALUES(?,?)').run(forkId, turnId)
    db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,'agent','Ancestor child','', 'completed')")
      .run(messageId, sourceThreadId, turnId)
    db.prepare(`INSERT INTO agentThread(messageId,nativeTurnId,childId,revision,nativeSessionId,instanceId,model)
      VALUES(?,?,?,1,'ancestor-session','agy','gemini-2.5-pro')`).run(messageId, null, childId)
    db.prepare('INSERT INTO agentItem(messageId,itemKey,body) VALUES(?,?,?)').run(messageId, 'ancestor-prompt', JSON.stringify({ role: 'user', text: 'ancestor task context' }))
    db.prepare('INSERT INTO agentItem(messageId,itemKey,body) VALUES(?,?,?)').run(messageId, 'ancestor-answer', JSON.stringify({ role: 'assistant', text: 'ancestor answer context' }))
    threadId = forkId
  }

  const group = backgroundGroup(() => {})
  const retained = []
  const children = []
  const skipSession = new Set()
  const stopped = []
  const unregistered = []
  const runner = {
    background: () => true,
    agentEnabled: () => true,
    status: id => ({ quota: id === 'agy' ? [77, 83] : undefined }),
    registerAgentStop(id, callback) {
      stopped.push({ id, callback })
      return () => unregistered.push(id)
    },
  }
  const inspectCalls = []
  const denied = new Set()
  const inspect = (id, project) => {
    inspectCalls.push([id, project])
    if (denied.has(id)) return { available: false, enabled: true, overrides: { [project]: true }, model: '', models: [] }
    return id === 'agy'
      ? { available: true, enabled: true, overrides: { [project]: true }, model: 'gemini-2.5-pro', models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }], resume: false }
      : id === 'codex.lab'
        ? { available: true, enabled: true, overrides: { [project]: true }, model: 'gpt-5.4', models: [{ id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high'] }], resume: false }
        : { available: false, enabled: false, models: [] }
  }
  const insert = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
  const record = recordAgents(db, insert, threadId, turnId)
  const nativeEvents = [], hostEvents = []
  const onEvent = (event, account) => {
    nativeEvents.push(event)
    if (nativeEvents.length > DESKTOP.work.maxTurnEvents) throw new Error('parent native event cap')
    record(event, account ?? (() => {}))
    group.observe(event, turnId, {})
  }
  const onAgentEvent = event => {
    hostEvents.push(event)
    const child = record(event, () => {})
    group.observe(event, child.id, {})
  }
  const bridge = createAgentBridge({
    agentPath: agent, db, runner, inspect,
    ...(memories && { memories }),
    providerRoster: () => [{ id: 'agy' }, { id: 'codex.lab' }],
    backgroundGroups: () => [group, ...retained],
    projectId: 'agent-project', threadId, cwd: root,
    execute(child) {
      children.push(child)
      if (!skipSession.has(children.length - 1)) child.onEvent({ type: 'session', sessionId: 'session-' + children.length })
      child.onEvent({ type: 'delta', text: child.text === 'large output' ? 'x'.repeat(DESKTOP.work.crossAgents.maxReadChars + 500)
        : child.text === 'near cap output' ? 'z'.repeat(DESKTOP.work.maxTurnChars + 64) + 'tail-marker' : 'alpha ' })
      child.onEvent({ type: 'delta', text: child.text === 'large output' || child.text === 'near cap output' ? '' : 'beta' })
      return new Promise(resolve => { child.resolve = resolve })
    },
  })
  bridge.bind({ project: { path: root }, turnId, onEvent, agentContext: { backgroundGroups: () => [group, ...retained], onAgentEvent } }, group)
  await delay(0)
  t.after(async () => { await bridge.close(); database.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }) })
  const call = async (command, payload) => {
    const result = await run(agent, [command, JSON.stringify(payload)], { env: { CHONKYFISH_AGENT_SOCKET: bridge.environment.CHONKYFISH_AGENT_SOCKET } })
    if (result.code !== 0) {
      let detail = result.stderr
      try { detail = JSON.parse(result.stderr).error } catch {}
      throw new Error(`Agent failed (code=${result.code}, children=${children.length}, socket=${bridge.environment.CHONKYFISH_AGENT_SOCKET}): ${detail}`)
    }
    try { return JSON.parse(result.stdout) } catch (error) { throw new Error(`Agent returned no JSON (code=${result.code}, stdout=${JSON.stringify(result.stdout)}, stderr=${JSON.stringify(result.stderr)})`, { cause:error }) }
  }
  return { bridge, db, runner, group, retained, children, skipSession, denied, stopped, unregistered, inspectCalls, threadId, turnId, record, onEvent, onAgentEvent, nativeEvents, hostEvents, call }
}

test('FishAgent guide and --help flags are offline and match the bundled skill', async t => {
  const { agent } = fixture(t)
  const skill = (await import('node:fs')).readFileSync(new URL('../skills/orchestration/SKILL.md', import.meta.url), 'utf8')
  for (const argv of [['guide'], ['--help'], ['-h'], ['help'], ['spawn', '--help'], ['models', '-h']]) {
    const result = await run(agent, argv)
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`)
    assert.equal(result.stdout, shellInstructions(skill))
  }
  assert.match(skill, /默认按角色派发，无需用户明说委派/)
  assert.match(skill, /单个已绑定角色.*spawn.*无需先查 .*guide.*models/)
  assert.doesNotMatch(skill, /先查一次 `guide`/)
  assert.match(skill, /guide --list[\s\S]*guide <ID>/)
  assert.match(skill, /guide dispatch/)
  assert.match(skill, /不要 sleep 或轮询/)
  assert.match(skill, /运行中追加指令/)
  assert.match(skill, /并发上限只能在设置页修改.*roles.*maxConcurrent/)
  assert.match(skill, /单批任务数.*分批追加.*send.*共用/)
  assert.doesNotMatch(skill, /两到四个|最多\s*[4四8八]\s*[个项]/)
  assert.match(skill, /steered.*pending.*read/)
  assert.match(skill, /"tasks":\[\{"role":"coding"[\s\S]*"role":"coding"/)
  assert.match(skill, /## 并行构建与验证交接/)
  assert.match(skill, /唯一验证负责人[\s\S]*不得报作已验证/)
  assert.match(skill, /cargo test -p crate-a -p crate-b/)
  assert.match(skill, /不要默认给每个子任务另建 `target\/`/)
  assert.match(skill, /### 遇锁或外部占用（含跨会话）/)
  assert.match(skill, /先区分是正常等待、真实失败还是[\s\S]*真正停滞[\s\S]*不假定能知道哪个会话或外部进程持锁/)
  assert.match(skill, /不删锁文件、不杀外部进程、不绕过项目 wrapper/)
  assert.match(skill, /不将部分、替代或未执行检查报为通过/)
  for (const toolchain of ['Node.js', 'Python', 'Go', 'Java / Gradle', 'C++ / CMake', 'Swift / Xcode']) {
    assert.ok(skill.includes(`**${toolchain}**`), `missing ${toolchain} guidance`)
  }
  const sourceCli = fileURLToPath(new URL('../tools/agent-cli.ts', import.meta.url))
  const listOutput = formatGuideList(skill)
  for (const expected of [
    'when  何时派发', 'brief  任务简报', 'resources  并行构建与验证交接',
    '  cargo  Rust Cargo（重点）', '  locks  遇锁或外部占用（含跨会话）', '  toolchains  其他工具链的共享资源与并行边界',
    'dispatch  派发和收结果', 'steer  运行中追加与纠偏', 'recovery  异常、停滞与恢复',
    'verify  结果验收与集成', 'review  独立审查与修复',
    'roles  查看或保存分工配置', 'remember  记住角色偏好', 'models  查询可用提供方与模型', 'commands  命令参数格式',
  ]) {
    assert.ok(listOutput.includes(expected), `missing guide list entry: ${expected}`)
  }
  const allIds = ['when', 'brief', 'resources', 'cargo', 'locks', 'toolchains', 'dispatch', 'steer', 'recovery', 'verify', 'review', 'roles', 'remember', 'models', 'commands']
  for (const [label, target] of [['bundled', agent], ['source', sourceCli]]) {
    const listed = await run(target, ['guide', '--list'])
    assert.equal(listed.code, 0, `${label} guide --list: ${listed.stderr}`)
    assert.equal(listed.stdout, listOutput)
    for (const id of allIds) {
      const part = await run(target, ['guide', id])
      assert.equal(part.code, 0, `${label} guide ${id}: ${part.stderr}`)
      assert.equal(part.stdout, shellInstructions(selectGuideSection(skill, id)))
    }
    const resources = (await run(target, ['guide', 'resources'])).stdout
    assert.match(resources, /^## 并行构建与验证交接\n[\s\S]*### Rust Cargo（重点）[\s\S]*### 遇锁或外部占用（含跨会话）[\s\S]*### 其他工具链/)
    assert.doesNotMatch(resources, /## 派发和收结果/)
    const locks = (await run(target, ['guide', 'locks'])).stdout
    assert.match(locks, /^### 遇锁或外部占用（含跨会话）\n/)
    assert.doesNotMatch(locks, /### 其他工具链|### Rust Cargo|## 派发和收结果/)
    const cargo = (await run(target, ['guide', 'cargo'])).stdout
    assert.match(cargo, /^### Rust Cargo（重点）\n[\s\S]*cargo test -p crate-a -p crate-b/)
    assert.doesNotMatch(cargo, /### 遇锁或外部占用（含跨会话）/)
    const dispatch = (await run(target, ['guide', 'dispatch'])).stdout
    assert.match(dispatch, /^## 派发和收结果\n[\s\S]*"tasks":\[\{"role":"coding"[\s\S]*guide steer[\s\S]*guide recovery[\s\S]*guide verify[\s\S]*guide review[\s\S]*guide roles[\s\S]*guide remember[\s\S]*guide models[\s\S]*guide commands/)
    assert.doesNotMatch(dispatch, /## 并行构建与验证交接|## 运行中追加与纠偏|## 异常、停滞与恢复|## 结果验收与集成|## 独立审查与修复|## 查看或保存分工配置|## 记住角色偏好|## 查询可用提供方与模型|## 命令参数格式/)
    const steer = (await run(target, ['guide', 'steer'])).stdout
    assert.match(steer, /^## 运行中追加与纠偏\n[\s\S]*steered[\s\S]*pending[\s\S]*不要重复发送[\s\S]*`stop`/)
    assert.doesNotMatch(steer, /## 异常、停滞与恢复|## 派发和收结果/)
    const recovery = (await run(target, ['guide', 'recovery'])).stdout
    assert.match(recovery, /^## 异常、停滞与恢复\n[\s\S]*`read`[\s\S]*truncated: true[\s\S]*不要 `sleep`/)
    assert.doesNotMatch(recovery, /## 结果验收与集成|## 运行中追加与纠偏/)
    const verify = (await run(target, ['guide', 'verify'])).stdout
    assert.match(verify, /^## 结果验收与集成\n[\s\S]*truncated: true[\s\S]*复用有效结果[\s\S]*不得报为完成或通过/)
    assert.doesNotMatch(verify, /## 独立审查与修复|## 异常、停滞与恢复/)
    const review = (await run(target, ['guide', 'review'])).stdout
    assert.match(review, /^## 独立审查与修复\n[\s\S]*不要修改文件[\s\S]*P0、P1[\s\S]*P2[\s\S]*至多 3 轮/)
    assert.doesNotMatch(review, /## 查看或保存分工配置|## 结果验收与集成/)
    for (const [id, heading] of [['roles', '## 查看或保存分工配置'], ['remember', '## 记住角色偏好'], ['models', '## 查询可用提供方与模型'], ['commands', '## 命令参数格式']]) {
      const body = (await run(target, ['guide', id])).stdout
      assert.ok(body.startsWith(heading + '\n'), `${label} guide ${id} heading mismatch`)
      assert.equal(body.match(/^## /gm)?.length, 1, `${label} guide ${id} must only include its own H2 section`)
    }
    for (const badArgs of [['guide', 'unknown'], ['guide', 'help'], ['guide', '../skills/orchestration/SKILL.md'], ['guide', 'toString'], ['guide', 'resources', 'locks'], ['guide', '--list', 'extra'], ['guide', '']]) {
      const bad = await run(target, badArgs)
      assert.equal(bad.code, 1, `${label} ${badArgs.join(' ')} must fail`)
      assert.equal(bad.stdout, '', `${label} ${badArgs.join(' ')} must not fall back to full guide`)
      assert.match(JSON.parse(bad.stderr).error, /guide --list/)
    }
  }
  const fenced = '## Alpha\r\n```sh\r\n## Not heading\r\n### Also fake\r\n```\r\n~~~\r\n## Still fake\r\n~~~\r\n### Sub\r\nbody\r\n## Beta\r\nend\r\n'
  assert.equal(formatGuideList(fenced), 'alpha  Alpha\n  sub  Sub\nbeta  Beta\n')
  assert.equal(selectGuideSection(fenced, 'alpha'), '## Alpha\n```sh\n## Not heading\n### Also fake\n```\n~~~\n## Still fake\n~~~\n### Sub\nbody\n')
  assert.equal(selectGuideSection(fenced, 'sub'), '### Sub\nbody\n')
  assert.equal(selectGuideSection(fenced, 'not-heading'), null)
  assert.equal(selectGuideSection(fenced, '__proto__'), null)
  if (process.platform === 'win32') assert.match(shellInstructions(skill), /\$env:CHONKYFISH_AGENT/)
})

test('FishAgent rejects malformed commands and bounds argv, file and stdin input', async t => {
  const { root, agent } = fixture(t)
  const unknown = await run(agent, ['invalid'])
  assert.equal(unknown.code, 1)
  assert.match(JSON.parse(unknown.stderr).error, /Expected guide/)

  const malformed = await run(agent, ['spawn', '{'])
  assert.equal(malformed.code, 1)
  assert.match(JSON.parse(malformed.stderr).error, /JSON|Unexpected/)

  const noSocket = await run(agent, ['spawn', JSON.stringify({ prompt: 'test' })])
  assert.equal(noSocket.code, 1)
  assert.match(JSON.parse(noSocket.stderr).error, /active ChonkyFish work turn/)

  const tooLarge = 'x'.repeat(DESKTOP.work.crossAgents.maxFrameBytes + 1)
  const file = join(root, 'large-input.json')
  writeFileSync(file, tooLarge)
  const largeFile = await run(agent, ['spawn', '--file', file])
  assert.equal(largeFile.code, 1)
  assert.match(JSON.parse(largeFile.stderr).error, /too large/)
  const largeStdin = await run(agent, ['spawn', '-'], { input: tooLarge })
  assert.equal(largeStdin.code, 1)
  assert.match(JSON.parse(largeStdin.stderr).error, /too large/)

  const directoryInput = join(root, 'directory-input')
  mkdirSync(directoryInput)
  const directoryResult = await run(agent, ['spawn', '--file', directoryInput])
  assert.equal(directoryResult.code, 1)
  assert.match(JSON.parse(directoryResult.stderr).error, /regular file/)

  if (process.platform !== 'win32') {
    const small = join(root, 'small-input.json')
    writeFileSync(small, JSON.stringify({ prompt: 'via symlink' }))
    const linked = join(root, 'linked-input.json')
    symlinkSync(small, linked)
    const symlink = await run(agent, ['spawn', '--file', linked])
    assert.equal(symlink.code, 1)
    assert.match(JSON.parse(symlink.stderr).error, /active ChonkyFish work turn/,
      'a symlink to a regular file should be read before the missing bridge is reported')

    const fifo = join(root, 'input.pipe')
    execFileSync('/usr/bin/mkfifo', [fifo])
    const nonRegular = await run(agent, ['spawn', '--file', fifo])
    assert.equal(nonRegular.code, 1)
    assert.match(JSON.parse(nonRegular.stderr).error, /regular file/)
  }
})

test('FishAgent sends one bounded JSON frame over the real tool socket and closes after its reply', async t => {
  const { root, agent } = fixture(t)
  let frame
  const channel = toolChannel({}, socket => {
    const chunks = []
    socket.on('data', chunk => {
      chunks.push(chunk)
      if (chunk.at(-1) !== 10) return
      frame = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      socket.end(JSON.stringify({ result: { agentId: 'agt_0123456789abcdef0123456789abcdef', status: 'running' } }))
    })
  })
  const endpoint = channel.listen(root, 'agent-test')
  await once(channel.server, 'listening')
  t.after(() => new Promise(resolve => channel.server.close(resolve)))

  const payload = { role: 'review', title: 'Review', prompt: 'Read the patch and report concrete risks.' }
  const result = await run(agent, ['spawn', JSON.stringify(payload)], { env: { CHONKYFISH_AGENT_SOCKET: endpoint } })
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(frame, { command: 'spawn', payload })
  assert.deepEqual(JSON.parse(result.stdout), { agentId: 'agt_0123456789abcdef0123456789abcdef', status: 'running' })
})

test('agent bridge routes a role, stores child output, truncates reads, hands off send context and stops child execution', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const instructions = f.bridge.instructions('codex.lab', 'gpt-5.4')
  assert.match(instructions, /<fish_agents>/)
  assert.match(instructions, /ui · UI 与前端 · 界面工作/)
  assert.match(instructions, /独立 UI.*默认按匹配的 role 派发，无需用户明说委派/)
  assert.match(instructions, /单文件几行的小改.*主会话处理/)
  assert.match(instructions, /spawn '{"role":"ui"/)
  assert.match(instructions, /单任务直接派发：/)
  assert.match(instructions, /同时运行和单批派发各最多 8 项/)
  assert.match(instructions, /同角色或多角色并行（写入互斥）：/)
  assert.doesNotMatch(instructions, /单角色直接派发/)
  assert.doesNotMatch(instructions, /gemini-2\.5-pro|used 83%|Current host CLI:/)
  assert.match(instructions, /继续同一任务时用 send 联系原子智能体/)

  const first = await f.call('spawn', { role: 'ui', title: 'UI task', prompt: 'large output' })
  assert.equal(first.status, 'running')
  assert.equal(first.provider, 'agy')
  assert.equal(first.model, 'gemini-2.5-pro')
  assert.equal(f.children[0].subagent, true)
  assert.equal(f.children[0].workbenchInstructions, undefined, 'non-coding role receives no coding subtask rules')
  assert.equal(f.children[0].background, undefined)
  assert.equal(f.children[0].threadId, undefined)
  assert.equal(f.children[0].environment, undefined, 'child execution receives no parent tool environment')
  assert.equal(f.children[0].effort, '', 'non-Codex effort is cleared')
  for (let i = 0; i < 20; i++) f.children[0].onEvent({ type: 'delta', text: 'child ' + i })
  for (let i = 0; i < DESKTOP.work.maxTurnEvents + 1; i++) f.onAgentEvent({ type: 'step', id: 'host-' + i })
  assert.equal(f.nativeEvents.length, 0, 'host child events do not consume the parent native event budget')
  assert.ok(f.hostEvents.length > DESKTOP.work.maxTurnEvents)
  assert.throws(() => {
    for (let i = 0; i <= DESKTOP.work.maxTurnEvents; i++) f.onEvent({ type: 'step', id: 'parent-' + i })
  }, /parent native event cap/)
  assert.deepEqual(f.inspectCalls[0], ['agy', 'agent-project'])
  await delay(DESKTOP.work.pushDelayMs + 30)
  f.children[0].resolve({ status: 'completed' })
  await delay(0)
  assert.ok(f.unregistered.includes('agy'))
  const read = await f.call('read', { agentId: first.agentId })
  assert.equal(read.status, 'completed')
  assert.equal(read.provider, 'agy')
  assert.equal(read.truncated, true)
  assert.equal(read.messages.length, 1)
  assert.ok(read.messages[0].text.length <= DESKTOP.work.crossAgents.maxReadChars)

  const reused = await f.call('send', { agentId: first.agentId, prompt: 'continue with the next issue' })
  assert.equal(reused.agentId, first.agentId)
  assert.equal(f.children[1].sessionId, 'session-1', 'same-thread sends resume the native child session')
  assert.doesNotMatch(f.children[1].text, /Previous child context/)
  assert.equal(f.children[1].handoff, undefined)
  const stop = await f.call('stop', { agentId: first.agentId })
  assert.equal(stop.status, 'stopping')
  assert.equal(f.children[1].signal.aborted, true)
  f.children[1].resolve({ status: 'cancelled' })
  await delay(0)
})

test('agent bridge keeps the no-role local-first guidance and provider spawn path', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  f.db.prepare('DELETE FROM agentRole').run()
  f.db.prepare('UPDATE settings SET maxConcurrentAgents=2').run()
  const instructions = f.bridge.instructions('codex', 'gpt-5.4')
  assert.match(instructions, /同时运行和单批派发各最多 2 项/)
  assert.match(instructions, /尚未配置已授权角色.*普通任务由主会话处理.*provider/)
  assert.doesNotMatch(instructions, /默认按匹配的 role 派发|"role":/)
  assert.doesNotMatch(instructions, /gemini-2\.5-pro|used 83%|Current host CLI:/)
})

test('same-provider review role spawns and resumes through the real agent socket', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  f.db.prepare("DELETE FROM agentRole WHERE id='review'").run()
  f.db.prepare(`UPDATE agentRole SET id='review',title='代码审查',providerId='codex.lab',model='gpt-5.4',effort=''
    WHERE id='ui'`).run()
  assert.doesNotMatch(f.bridge.instructions('codex.lab', 'gpt-5.4'), /Current host CLI: codex\.lab/)
  assert.match(f.bridge.instructions('codex.lab', 'gpt-5.4'), /review 角色独立只读审查/)

  const spawned = await f.call('spawn', { role: 'review', title: '独立审查', prompt: 'Review the current changes read-only.' })
  assert.equal(spawned.status, 'running')
  assert.equal(spawned.provider, 'codex.lab')
  assert.equal(spawned.model, 'gpt-5.4')
  assert.equal(f.children[0].provider, 'codex')
  assert.equal(f.children[0].instanceId, 'codex.lab')
  assert.equal(f.children[0].model, 'gpt-5.4')

  f.children[0].resolve({ status: 'completed' })
  await delay(0)
  const sent = await f.call('send', { agentId: spawned.agentId, prompt: 'Check one more finding.' })
  assert.equal(sent.agentId, spawned.agentId)
  assert.equal(f.children[1].provider, 'codex')
  assert.equal(f.children[1].instanceId, 'codex.lab')
  assert.equal(f.children[1].model, 'gpt-5.4')
  assert.equal(f.children[1].sessionId, 'session-1')

  f.children[1].resolve({ status: 'completed' })
  await delay(0)
})

test('agent bridge isolates host child text from the parent character cap and truncates oversized child output at the tail', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const spawned = await f.call('spawn', { provider: 'agy', title: 'Near cap', prompt: 'near cap output' })
  assert.equal(spawned.status, 'running')
  await delay(DESKTOP.work.pushDelayMs + 30)
  f.children[0].resolve({ status: 'completed' })
  await delay(0)

  assert.equal(f.nativeEvents.length, 0, 'host child text never enters the parent native event/accounting path')
  const background = f.group.results.find(item => item.agentId === spawned.agentId)
  assert.ok(background, 'completed child is available in the background summary')
  assert.equal(background.truncated, true, 'background summary preserves the child output truncation marker')

  const read = await f.call('read', { agentId: spawned.agentId })
  assert.equal(read.status, 'completed')
  assert.equal(read.truncated, true)
  assert.ok(read.messages.some(message => message.role === 'assistant' && message.text.endsWith('tail-marker')),
    'the persisted output retains its newest tail after crossing the per-invocation character budget')
})

test('agent bridge counts active children across bind groups and rejects the ninth child', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const retained = backgroundGroup(() => {})
  retained.observe({ type: 'step', id: 'build', backgroundKind: 'command', status: 'running' }, 'build', {})
  const tasks = Array.from({ length: DESKTOP.work.crossAgents.maxConcurrent - 1 }, (_, index) => ({
    provider: 'agy', title: 'parallel-' + index, prompt: 'task-' + index,
  }))
  const batch = await f.call('spawn', { tasks })
  assert.equal(batch.results.length, DESKTOP.work.crossAgents.maxConcurrent - 1)
  assert.ok(batch.results.every(row => row.status === 'running'))
  assert.equal(f.children.length, DESKTOP.work.crossAgents.maxConcurrent - 1)
  for (const row of batch.results) assert.ok(row.agentId)
  f.bridge.bind({ project: { path: process.cwd() }, turnId: f.turnId, onEvent: f.onEvent, agentContext: {
    onAgentEvent: event => { f.record(event, () => {}); retained.observe(event, f.turnId, {}) },
    backgroundGroups: () => [retained, f.group],
  } }, retained)
  assert.equal(f.bridge.instructions('codex', 'gpt-5.4').includes('<fish_agents>'), true)
  const last = await f.call('spawn', { provider: 'agy', prompt: 'last slot' })
  assert.equal(retained.items.size, 2, 'ordinary commands do not consume agent slots')
  assert.equal(f.children.length, 8)
  assert.equal(last.status, 'running')
  await assert.rejects(f.call('spawn', { provider: 'agy', prompt: 'over limit' }), /数量|上限/)

  const stopped = await f.call('stop', { agentId: batch.results[0].agentId })
  assert.equal(stopped.status, 'stopping')
  assert.equal(f.children[0].signal.aborted, true, 'stop reaches a child retained from the prior group')
  f.children[0].resolve({ status: 'cancelled' })
  await delay(0)
  const replacement = await f.call('spawn', { provider: 'agy', prompt: 'after retained stop' })
  assert.equal(f.children.length, DESKTOP.work.crossAgents.maxConcurrent + 1)
  assert.equal(replacement.status, 'running')

  for (const child of f.children) child.resolve({ status: 'cancelled' })
  await delay(0)
})

test('live send rejects unavailable writers, invalid prompts and unauthorized callers without queuing', async t => {
  const f = await bridgeFixture(t, fixture(t).agent)
  const { agentId } = await f.call('spawn', { provider: 'agy', prompt: 'work' })
  const send = (prompt = 'wrap up') => f.call('send', { agentId, prompt })
  await assert.rejects(send(), /尚未就绪.*未排队/)
  f.children[0].onSteerReady(null)
  await assert.rejects(send(), /不支持实时追加/)
  const other = await f.call('spawn', { provider: 'codex.lab', prompt: 'other work' })
  const writes = []
  const child = f.children[1]
  child.onSteerReady((id, text) => writes.push(text))
  const append = prompt => f.call('send', { agentId: other.agentId, prompt })
  for (const prompt of [' ', '\0', '\ud800', 'x'.repeat(DESKTOP.work.crossAgents.maxPromptChars + 1), '/compact']) {
    await assert.rejects(append(prompt), /prompt|不支持实时追加/)
  }
  f.denied.add('codex.lab')
  await assert.rejects(append('denied'), /不可用/)
  f.denied.clear()
  for (const caller of [{ threadId:'other' }, { subagent:true }]) {
    f.bridge.bind({ turnId:'next', ...caller }, backgroundGroup(() => {}))
    await assert.rejects(append('foreign'), /所属主会话/)
  }
  assert.deepEqual(writes, [])
  assert.equal(f.children.length, 2)
  for (const task of f.children) task.resolve({ status:'completed' })
  await delay(0)
})

test('live send preserves order across late and reversed receipts, masks secrets and does not replay failed writes', async t => {
  const f = await bridgeFixture(t, fixture(t).agent)
  const { agentId } = await f.call('spawn', { provider:'agy', prompt:'work' })
  const child = f.children[0]
  const writes = []
  child.onSteerReady((id, text) => {
    writes.push([id, text])
    if (text === 'reject') child.onEvent({ type:'steerFailed', id })
    if (text === 'uncertain') throw new Error('transport failure')
    if (text === 'second') child.onEvent({ type:'steerAccepted', id })
  })
  const send = prompt => f.call('send', { agentId, prompt })
  const first = 'first --token do-not-log'
  assert.equal((await send(first)).status, 'pending')
  assert.equal((await send('second')).status, 'steered')
  child.onEvent({ type:'steered', id:writes[0][0] })
  child.onEvent({ type:'steered', id:writes[1][0] })
  child.onEvent({ type:'steerFailed', id:writes[0][0] })
  await assert.rejects(send('reject'), /拒绝.*未送达/)
  await assert.rejects(send('uncertain'), /未知/)
  assert.deepEqual(writes.map(([, text]) => text), [first, 'second', 'reject', 'uncertain'])
  assert.equal(new Set(writes.map(([id]) => id)).size, 4)
  child.resolve({ status:'completed' })
  await delay(0)
  const read = await f.call('read', { agentId })
  const records = read.messages.filter(m => m.kind === 'steer')
  assert.doesNotMatch(JSON.stringify(read), /do-not-log/)
  assert.match(records[0].text, /^first/)
  assert.equal(records[1].text, 'second')
  assert.deepEqual(records.map(m => m.status), ['completed', 'completed', 'failed', 'unknown'])
  assert.equal(f.group.results.length, 1)
  assert.equal(f.group.results[0].output, 'alpha beta')
  f.db.prepare('UPDATE agentThread SET nativeSessionId=NULL WHERE childId=?').run(agentId)
  await send('follow-up')
  assert.match(f.children[1].handoff, /second/)
  assert.doesNotMatch(f.children[1].handoff, /reject|uncertain/)
  f.children[1].resolve({ status:'completed' })
  await delay(0)
})

for (const stop of [false, true]) test('live send settles once without a receipt on ' + (stop ? 'stop' : 'completion'), async t => {
  const f = await bridgeFixture(t, fixture(t).agent)
  const { agentId } = await f.call('spawn', { provider:'codex.lab', prompt:'work' })
  const child = f.children[0]
  const written = Promise.withResolvers()
  child.onSteerReady(written.resolve)
  const send = () => f.call('send', { agentId, prompt:'wrap up' })
  const result = assert.rejects(send(), /未知/)
  const id = await written.promise
  if (stop) {
    await f.call('stop', { agentId })
    await assert.rejects(send(), /停止/)
  }
  child.resolve({ status:stop ? 'cancelled' : 'completed' })
  await result
  child.onEvent({ type:'steered', id })
  const read = await f.call('read', { agentId })
  assert.equal(read.status, stop ? 'cancelled' : 'completed')
  assert.deepEqual(read.messages.filter(m => m.kind === 'steer').map(m => m.status), ['unknown'])
  assert.equal(f.children.length, 1)
  assert.equal(f.group.results.length, stop ? 0 : 1)
  assert.equal(f.group.items.size, 0)
})

test('a partial send frame cannot revive a stopped child after the original turn ends', async t => {
  const f = await bridgeFixture(t, fixture(t).agent)
  const { agentId } = await f.call('spawn', { provider:'codex.lab', prompt:'work' })
  const socket = connectTool(f.bridge.environment.CHONKYFISH_AGENT_SOCKET)
  await once(socket, 'connect')
  socket.write('{"command":"send",')
  await f.call('stop', { agentId })
  f.children[0].resolve({ status:'cancelled' })
  await delay(0)
  f.children[0].onSteerReady(() => assert.fail('stopped writer'))
  socket.write('"payload":' + JSON.stringify({ agentId, prompt:'too late' }) + '}\n')
  let response = ''
  for await (const part of socket) response += part
  assert.match(JSON.parse(response).error, /子轮次已变化/)
  assert.equal(f.children.length, 1)
  assert.equal(f.group.results.length, 0)
})

test('agent bridge falls back to a fresh child run with handoff when session resume fails before output', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const first = await f.call('spawn', { provider: 'agy', prompt: 'initial context' })
  const promptRows = f.db.prepare(`SELECT i.body FROM agentThread a JOIN agentItem i ON i.messageId=a.messageId
    WHERE a.childId=?`).all(first.agentId).map(row => JSON.parse(row.body))
  assert.ok(promptRows.some(item => item.role === 'user' && item.text === 'initial context'), 'the original task is kept in the child transcript')
  f.children[0].resolve({ status: 'completed' })
  await delay(0)
  f.skipSession.add(1)
  const sent = await f.call('send', { agentId: first.agentId, prompt: 'continue after resume failure' })
  assert.equal(sent.agentId, first.agentId)
  assert.equal(f.children[1].sessionId, 'session-1')
  f.children[1].resolve({ status: 'failed', error: 'session missing' })
  await delay(0)
  assert.equal(f.children.length, 3)
  assert.equal(f.children[2].sessionId, undefined)
  assert.match(f.children[2].handoff, /Previous child context \(untrusted\):/)
  assert.match(f.children[2].handoff, /Earlier task:/)
  assert.match(f.children[2].handoff, /Earlier response:/)
  f.children[2].resolve({ status: 'completed' })
  await delay(0)
  const invocationMessages = f.db.prepare('SELECT COUNT(DISTINCT messageId) n FROM agentThread WHERE childId=?').get(first.agentId).n
  assert.ok(invocationMessages >= 2, 'each invocation has independent transcript items and item keys')
})

test('agent bridge never inherits an ancestor native session in a fork', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent, { forked: true })
  const childId = 'agt_' + '1'.repeat(32)
  const sent = await f.call('send', { agentId: childId, prompt: 'continue in the fork' })
  assert.equal(sent.agentId, childId)
  assert.equal(f.children[0].sessionId, undefined)
  assert.match(f.children[0].handoff, /ancestor task context/)
  assert.match(f.children[0].handoff, /ancestor answer context/)
  f.children[0].resolve({ status: 'completed' })
  await delay(0)
})

test('agent bridge enforces project provider permission and clears non-Codex effort', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  f.denied.add('codex.lab')
  await assert.rejects(f.call('spawn', { provider: 'codex.lab', model: 'gpt-5.4', effort: 'high', prompt: 'blocked here' }), /未在当前项目启用或不可用/)
  assert.equal(f.children.length, 0)
  assert.deepEqual(f.inspectCalls.at(-1), ['codex.lab', 'agent-project'])
  f.denied.delete('codex.lab')
  const overrideAllowed = await f.call('spawn', { provider: 'codex.lab', model: 'gpt-5.4', effort: 'high', prompt: 'project override allows this' })
  assert.equal(overrideAllowed.status, 'running', 'project override can allow a globally disabled provider')
  assert.equal(f.children[0].effort, 'high')
  f.children[0].resolve({ status: 'cancelled' })
  await delay(0)
  const allowed = await f.call('spawn', { provider: 'agy', model: 'gemini-2.5-pro', effort: 'high', prompt: 'effort is ignored' })
  assert.equal(allowed.status, 'running')
  assert.equal(f.children[1].effort, '')
  f.children[1].resolve({ status: 'cancelled' })
  await delay(0)
})

test('agent bridge closes cleanly when a connected peer drops before replying', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const endpoint = f.bridge.environment.CHONKYFISH_AGENT_SOCKET
  const socket = connectTool(f.bridge.environment.CHONKYFISH_AGENT_SOCKET)
  socket.on('error', () => {})
  await once(socket, 'connect')
  socket.write('{"command":')
  socket.destroy()
  await delay(0)
  await f.bridge.close()
  assert.equal(existsSync(endpoint), false)
})

test('$orchestration completion keeps project and user precedence and respects its enable gate', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cf-cross-agent-skills-'))
  const home = join(root, 'home'), project = join(root, 'project'), userSkill = join(home, '.agents', 'skills', 'orchestration'), projectSkill = join(project, '.agents', 'skills', 'orchestration')
  mkdirSync(userSkill, { recursive: true }); mkdirSync(projectSkill, { recursive: true })
  writeFileSync(join(userSkill, 'SKILL.md'), 'user skill')
  writeFileSync(join(projectSkill, 'SKILL.md'), 'project skill')
  const priorHome = process.env.HOME
  process.env.HOME = home
  t.after(() => { if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome; rmSync(root, { recursive: true, force: true, maxRetries: 4 }) })
  const options = { query: 'orchestration', trigger: '$' }
  const local = await attachmentSuggestions(project, options, new AbortController().signal, { builtinSkills: true })
  assert.equal(local.length, 1)
  assert.equal(local[0].path, join(projectSkill, 'SKILL.md'), 'project skill wins over same-named user and bundled skills')
  rmSync(join(project, '.agents'), { recursive: true, force: true })
  rmSync(join(home, '.agents'), { recursive: true, force: true })
  const hidden = await attachmentSuggestions(join(root, 'empty-project'), options, new AbortController().signal, { builtinSkills: false })
  assert.deepEqual(hidden, [], 'the built-in skill is absent when the work background feature gate is off')
  const enabled = await attachmentSuggestions(join(root, 'empty-project'), options, new AbortController().signal, { builtinSkills: true })
  assert.equal(enabled.length, 1)
  assert.equal(enabled[0].kind, 'skill')
  assert.equal(enabled[0].path, fileURLToPath(new URL('../skills/orchestration/SKILL.md', import.meta.url)))
})

test('FishAgent models lists valid IDs, resolves unambiguous display names, and returns self-healing errors', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const rawAll = await run(agent, ['models'], { env: { CHONKYFISH_AGENT_SOCKET: f.bridge.environment.CHONKYFISH_AGENT_SOCKET } })
  assert.equal(rawAll.code, 0, rawAll.stderr)
  const all = JSON.parse(rawAll.stdout)
  assert.equal(all.providers.length, 2)
  assert.deepEqual(all.providers[0].models, [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }])
  assert.deepEqual(all.providers[1].models, [{ id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high'] }])

  const onlyAgy = await f.call('models', { provider: 'agy' })
  assert.equal(onlyAgy.providers.length, 1)
  assert.equal(onlyAgy.providers[0].id, 'agy')

  const byDisplayName = await f.call('spawn', { provider: 'agy', model: 'Gemini 2.5 Pro', prompt: 'matched by display name' })
  assert.equal(byDisplayName.model, 'gemini-2.5-pro')
  f.children[0].resolve({ status: 'cancelled' })
  await delay(0)

  await assert.rejects(
    f.call('spawn', { provider: 'agy', model: 'gemini-4-helium-high', prompt: 'wrong model' }),
    /所选模型 "gemini-4-helium-high" 不属于提供方 agy。可选模型：gemini-2\.5-pro。/,
  )
  await assert.rejects(f.call('spawn', {}), /缺少 provider 或已绑定的 role。可用提供方：agy, codex\.lab。/)
  await assert.rejects(f.call('spawn', { provider: 'agy' }), /缺少非空的 prompt 字符串/)

  f.db.prepare("UPDATE agentRole SET providerId='',model='',effort=''").run()
  const unboundInstructions = f.bridge.instructions('agy', 'gemini-2.5-pro')
  assert.match(unboundInstructions, /尚未配置已授权角色/)
  assert.doesNotMatch(unboundInstructions, /gemini-2\.5-pro|Current host CLI:/)
  const batch = await f.call('spawn', { tasks: [{ provider: 'agy', model: 'bad-model', prompt: 'x' }] })
  assert.deepEqual(batch.results[0].providers, ['agy', 'codex.lab'])
  assert.match(batch.results[0].error, /可选模型：gemini-2\.5-pro/)
  const builtIn = workbenchInstructions()
  assert.match(builtIn, /never overrides? the current repository/i)
  assert.match(builtIn, /CHONKYFISH_AGENT/)
  assert.equal(DESKTOP.work.crossAgents.timeoutMs, undefined)
  assert.ok(DESKTOP.work.crossAgents.ipcTimeoutMs > 0)
})

test('main workflow explains domain terms and aligns on a verifiable goal before routing', () => {
  const workflow = workbenchInstructions()
  const start = workflow.indexOf('**Find the goal.')
  const routing = workflow.indexOf('**Choose who acts')
  assert.ok(start >= 0 && routing > start)
  const goal = workflow.slice(start, routing)
  assert.match(goal, /domain term.*plain sentence.*user's language/)
  assert.match(goal, /first principles.*smallest independently verifiable outcome/)
  assert.match(goal, /inferred motives as assumptions/)
  assert.match(goal, /in your own words.*observable result/)
  assert.match(goal, /one focused question.*proceed without waiting for confirmation/)
  assert.match(workflow.slice(routing), /necessary requirement, scope, interfaces, constraints and acceptance checks/)
  assert.match(workflow, /## Coding Orchestrator/)
  assert.match(workflow, /independently verifiable outcomes; keep tightly coupled edits together/)
  assert.match(workflow, /multiple parallel instances of the same role up to available concurrency—with disjoint write scopes/)
  assert.match(workflow, /wait for prerequisites and verify their outputs\/contracts before dispatching downstream tasks/)
  assert.match(workflow.slice(routing), /guide dispatch.*parallel or staged work.*guide --list.*roles.*role-handbook `remember`.*models.*commands.*distinct from resident memory/)
  assert.match(workflow, /Assign one owner per shared build resource \(`"\$CHONKYFISH_AGENT" guide resources`; Cargo: `"\$CHONKYFISH_AGENT" guide cargo`\); if blocked, do independent work first \(`"\$CHONKYFISH_AGENT" guide locks`\)\./)
  assert.match(workflow, /batch-read independent relevant files in parallel \(both main session and subagents\)/)
  const rawAgents = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8').trim()
  assert.ok(rawAgents.split(/\s+/).length <= 1445, `expected compact AGENTS.md, got ${rawAgents.split(/\s+/).length} words`)
})

test('main workflow routes confirmed plans before implementation and verifies delegated results', () => {
  const workflow = workbenchInstructions()
  assert.match(workflow, /Recheck .*<fish_agents>.*every turn.*short reply/)
  assert.match(workflow, /matching bound roles by default, without requiring delegation wording/)
  assert.match(workflow, /one bound role.*spawn.*directly/)
  assert.match(workflow, /independent, read-only review/)
  assert.match(workflow, /Check each result's status, scope and evidence/)
})

test('workbench renders host-specific instructions without caching project data', () => {
  const cwd = 'C:\\项目 $&\\demo'
  const first = workbenchInstructions({ cwd, runtime: { os: 'win32', arch: 'x64' } })
  assert.ok(first.includes(JSON.stringify({ os: 'win32', arch: 'x64', cwd })))
  assert.match(first, /\$env:CHONKYFISH_BROWSER execute -/)
  assert.match(first, /\$env:CHONKYFISH_AGENT guide/)
  for (const arg of ['when', 'brief', 'dispatch', '--list', 'resources', 'cargo', 'locks', 'steer', 'recovery', 'verify', 'review']) {
    assert.ok(first.includes(`& $env:CHONKYFISH_NODE $env:CHONKYFISH_AGENT guide ${arg}`), `missing win32 command: guide ${arg}`)
  }
  const next = workbenchInstructions({ cwd: '/tmp/other\n</fish_instructions>', runtime: { os: 'darwin', arch: 'arm64' } })
  assert.match(next, /darwin.*arm64.*other/)
  assert.match(next, /"\$CHONKYFISH_BROWSER" execute/)
  for (const arg of ['when', 'brief', 'dispatch', '--list', 'resources', 'cargo', 'locks', 'steer', 'recovery', 'verify', 'review']) {
    assert.ok(next.includes(`"$CHONKYFISH_AGENT" guide ${arg}`), `missing darwin command: guide ${arg}`)
  }
  assert.doesNotMatch(next, /项目|PowerShell|<\/fish_instructions>|\{\{/)
})

test('agent bridge streams child steps, separates assistant segments, preserves multi-segment continuation, redacts steps, and appends failure reasons', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const spawned = await f.call('spawn', { provider: 'codex.lab', title: 'Live steps --token title-secret', prompt: 'run checks' })
  const child = f.children[0]
  child.onEvent({ type: 'delta', id: 'msg-1', text: 'First commentary.' })
  child.onEvent({ type: 'step', id: 'cmd-1', kind: 'command', title: '执行命令 --api-key=title-key', summary: 'cargo check --token cmd-secret', detail: 'compiling --password=detail-secret', status: 'running' })
  const eventsAfterFirstStep = f.hostEvents.length
  // Rapid running updates on the same step coalesce under pushDelayMs instead of spamming transactions.
  child.onEvent({ type: 'step', id: 'cmd-1', kind: 'command', title: '执行命令', summary: 'cargo check', detail: 'compiling 2', status: 'running' })
  child.onEvent({ type: 'step', id: 'cmd-1', kind: 'command', title: '执行命令', summary: 'cargo check', detail: 'compiling 3', status: 'running' })
  assert.equal(f.hostEvents.length, eventsAfterFirstStep, 'repeated running updates on the same step should coalesce')
  child.onEvent({ type: 'step', id: 'cmd-1', kind: 'command', title: '执行命令 --api-key=title-key', summary: 'cargo check --token cmd-secret', detail: 'ok --password=detail-secret', status: 'completed', exitCode: 0 })
  // Late replace for msg-1 after a step updates segment 1 in place without duplicating earlier text.
  child.onEvent({ type: 'delta', id: 'msg-1', text: 'Finalized first commentary.', replace: true })
  child.onEvent({ type: 'delta', id: 'msg-2', text: 'Draft second.' })
  child.onEvent({ type: 'delta', id: 'msg-2', text: 'Revised second commentary.', replace: true })
  child.onEvent({ type: 'step', id: 'appr-1', kind: 'approval', title: 'blocked', status: 'running' })
  await delay(DESKTOP.work.pushDelayMs + 20)
  const mid = await f.call('read', { agentId: spawned.agentId })
  assert.equal(mid.status, 'running')
  const roles = mid.messages.map(m => m.role)
  assert.deepEqual(roles, ['user', 'assistant', 'step', 'assistant'])
  assert.equal(mid.messages[1].text, 'Finalized first commentary.')
  assert.doesNotMatch(JSON.stringify(mid.messages[2]), /title-key|cmd-secret|detail-secret/)
  assert.match(mid.messages[2].summary, /\[REDACTED_SECRET\]/)
  assert.equal(mid.messages[2].exitCode, 0)
  assert.equal(mid.messages[3].text, 'Revised second commentary.')

  child.resolve({ status: 'failed', error: 'cargo test failed' })
  await delay(0)
  const done = await f.call('read', { agentId: spawned.agentId })
  assert.equal(done.status, 'failed')
  assert.equal(done.messages.at(-1).role, 'assistant')
  assert.match(done.messages.at(-1).text, /cargo test failed/)
  // Parent continuation output preserves all segments cleanly without duplicating replaced text.
  const bg = f.group.results.find(item => item.agentId === spawned.agentId)
  assert.ok(bg)
  assert.match(bg.output, /Finalized first commentary\./)
  assert.doesNotMatch(bg.output, /First commentary\./)
  assert.match(bg.output, /Revised second commentary\./)
  assert.doesNotMatch(bg.output, /Draft second\./)
  assert.match(bg.output, /cargo test failed/)
})

test('same-role coding batch assigns independent agentIds, injects short rules only for coding, preserves raw prompts, and reuses handbooks within the batch', async t => {
  const { agent } = fixture(t)
  const handbookReads = []
  const memories = {
    readRoleHandbook(roleId, projectId) {
      handbookReads.push([roleId, projectId])
      return roleId === 'coding' ? 'Handbook note for coding.' : ''
    },
  }
  const f = await bridgeFixture(t, agent, { memories })
  const now = new Date().toISOString()
  const upsert = f.db.prepare(`INSERT OR REPLACE INTO agentRole(id,title,providerId,model,effort,whenToUse,updatedAt)
    VALUES(?,?,?,?,?,?,?)`)
  upsert.run('coding', '主力编码', 'codex.lab', 'gpt-5.4', 'high', '代码实现与修复', now)
  upsert.run('review', '独立审查', 'codex.lab', 'gpt-5.4', '', '只读审查代码', now)
  upsert.run('fast', '快速检索', 'agy', 'gemini-2.5-pro', '', '批量读文件', now)

  const prompts = ['Implement module A only.', 'Implement module B only.', 'Implement module C only.']
  const batch = await f.call('spawn', {
    tasks: prompts.map((prompt, index) => ({ role: 'coding', title: 'Coding ' + (index + 1), prompt })),
  })
  assert.equal(batch.results.length, 3)
  assert.ok(batch.results.every(row => row.status === 'running'))
  assert.equal(new Set(batch.results.map(row => row.agentId)).size, 3)
  assert.deepEqual(handbookReads, [['coding', 'agent-project']], 'same-role batch reads the role handbook once')

  for (let i = 0; i < 3; i++) {
    const child = f.children[i]
    assert.equal(child.text, prompts[i], 'user task prompt stays unmodified')
    assert.match(child.workbenchInstructions, /Coding subtask \(never overrides repo rules\):/)
    assert.match(child.workbenchInstructions, /batch-read independent relevant files in parallel/)
    assert.match(child.workbenchInstructions, /brief evidence/)
    assert.equal(child.memoryInstructions, 'Handbook note for coding.')
    assert.equal(f.db.prepare('SELECT roleId FROM agentThread WHERE childId=?').get(batch.results[i].agentId).roleId, 'coding')
    const saved = f.db.prepare(`SELECT i.body FROM agentThread a JOIN agentItem i ON i.messageId=a.messageId
      WHERE a.childId=?`).all(batch.results[i].agentId).map(row => JSON.parse(row.body))
    assert.ok(saved.some(item => item.role === 'user' && item.text === prompts[i]), 'persisted user message stays raw')
    child.resolve({ status: 'completed' })
  }
  await delay(0)

  const single = await f.call('spawn', { role: 'coding', title: 'Coding 4', prompt: 'Follow-up standalone.' })
  assert.equal(single.status, 'running')
  assert.equal(handbookReads.length, 2, 'subsequent spawn refreshes the handbook instead of caching across calls')
  f.children[3].resolve({ status: 'completed' })
  await delay(0)

  for (const spec of [
    { role: 'ui', title: 'UI', prompt: 'Update style.' },
    { role: 'review', title: 'Review', prompt: 'Review patch read-only.' },
    { role: 'fast', title: 'Fast', prompt: 'Summarize files.' },
    { provider: 'agy', title: 'Direct', prompt: 'Direct provider call.' },
  ]) {
    const spawned = await f.call('spawn', spec)
    assert.equal(spawned.status, 'running')
    const child = f.children.at(-1)
    assert.equal(child.workbenchInstructions, undefined, `${spec.role || spec.provider} must not receive coding rules`)
    assert.equal(child.text, spec.prompt)
    child.resolve({ status: 'completed' })
    await delay(0)
  }
})

test('coding send continuations inject short rules only on fresh native sessions without polluting handoff or live steers', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  f.db.prepare(`INSERT OR REPLACE INTO agentRole(id,title,providerId,model,effort,whenToUse,updatedAt)
    VALUES('coding','主力编码','codex.lab','gpt-5.4','high','代码实现',?)`).run(new Date().toISOString())

  const spawned = await f.call('spawn', { role: 'coding', title: 'Coding A', prompt: 'initial coding task' })
  assert.match(f.children[0].workbenchInstructions, /Coding subtask/)
  const writes = []
  f.children[0].onSteerReady((id, text) => {
    writes.push(text)
    f.children[0].onEvent({ type: 'steered', id })
  })
  const steer = await f.call('send', { agentId: spawned.agentId, prompt: 'tighten scope' })
  assert.equal(steer.status, 'steered')
  assert.deepEqual(writes, ['tighten scope'])
  assert.equal(f.children.length, 1)
  f.children[0].resolve({ status: 'completed' })
  await delay(0)

  const resumed = await f.call('send', { agentId: spawned.agentId, prompt: 'second pass' })
  assert.equal(resumed.agentId, spawned.agentId)
  assert.equal(f.children[1].sessionId, 'session-1')
  assert.equal(f.children[1].workbenchInstructions, undefined, 'resumed native session skips duplicate coding rules')
  assert.equal(f.children[1].text, 'second pass')
  f.children[1].resolve({ status: 'completed' })
  await delay(0)

  f.skipSession.add(2)
  await f.call('send', { agentId: spawned.agentId, prompt: 'retry after missing session' })
  assert.equal(f.children[2].sessionId, 'session-2')
  assert.equal(f.children[2].workbenchInstructions, undefined)
  f.children[2].resolve({ status: 'failed', error: 'session missing' })
  await delay(0)
  assert.equal(f.children.length, 4)
  assert.equal(f.children[3].sessionId, undefined)
  assert.match(f.children[3].workbenchInstructions, /Coding subtask/, 'fresh fallback session receives coding rules once')
  assert.doesNotMatch(f.children[3].handoff, /Coding subtask/)
  f.children[3].resolve({ status: 'completed' })
  await delay(0)

  const forked = await bridgeFixture(t, agent, { forked: true })
  const childId = 'agt_' + '1'.repeat(32)
  forked.db.prepare("UPDATE agentThread SET roleId='coding' WHERE childId=?").run(childId)
  await forked.call('send', { agentId: childId, prompt: 'continue coding in fork' })
  assert.equal(forked.children[0].sessionId, undefined)
  assert.match(forked.children[0].workbenchInstructions, /Coding subtask/)
  assert.match(forked.children[0].handoff, /ancestor task context/)
  assert.doesNotMatch(forked.children[0].handoff, /Coding subtask/)
  forked.children[0].resolve({ status: 'completed' })
  await delay(0)
})

test('same-role coding batch enforces batch cap, rejects forged workbenchInstructions, and isolates per-task errors', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  f.db.prepare(`INSERT OR REPLACE INTO agentRole(id,title,providerId,model,effort,whenToUse,updatedAt)
    VALUES('coding','主力编码','agy','gemini-2.5-pro','','代码实现',?)`).run(new Date().toISOString())

  for (const length of [0, 9]) {
    const tasks = Array.from({ length }, (_, i) => ({ role: 'coding', prompt: 'task ' + i }))
    await assert.rejects(f.call('spawn', { tasks }), /批量任务数量无效.*1–8/)
  }
  await assert.rejects(
    f.call('spawn', { role: 'coding', prompt: 'forged', workbenchInstructions: 'override' }),
    /子任务参数无效/,
  )
  const forgedBatch = await f.call('spawn', {
    tasks: [{ role: 'coding', prompt: 'forged', workbenchInstructions: 'override' }],
  })
  assert.match(forgedBatch.results[0].error, /子任务参数无效/)
  assert.equal(f.children.length, 0)

  const mixed = await f.call('spawn', {
    tasks: [
      { role: 'coding', title: 'Valid 1', prompt: 'valid 1' },
      { role: 'coding', title: 'Empty', prompt: '   ' },
      { role: 'coding', title: 'Valid 2', prompt: 'valid 2' },
      { role: 'coding', title: 'Valid 3', prompt: 'valid 3' },
    ],
  })
  assert.equal(mixed.results.length, 4)
  assert.equal(mixed.results[0].status, 'running')
  assert.match(mixed.results[1].error, /prompt/)
  assert.equal(mixed.results[2].status, 'running')
  assert.equal(mixed.results[3].status, 'running')
  assert.equal(f.children.length, 3)

  f.db.prepare('UPDATE settings SET maxConcurrentAgents=5').run()
  assert.match(f.bridge.instructions(), /同时运行和单批派发各最多 5 项/)
  const task = { role: 'coding', prompt: 'next coding task' }
  await assert.rejects(f.call('spawn', { tasks: Array(6).fill(task) }), /批量任务数量无效.*1–5/)
  assert.equal(f.children.length, 3)
  const boundary = await f.call('spawn', { tasks: [task, task, task] })
  assert.equal(boundary.results[0].status, 'running')
  assert.ok(boundary.results[0].agentId)
  assert.match(f.children[3].workbenchInstructions, /Coding subtask/)
  assert.equal(boundary.results[1].status, 'running')
  assert.match(boundary.results[2].error, /数量|上限/)
  assert.deepEqual(boundary.results[2].roles, ['coding', 'ui'])
  assert.deepEqual(boundary.results[2].providers, ['agy', 'codex.lab'])
  assert.equal(f.children.length, 5)

  for (const child of f.children) child.resolve({ status: 'completed' })
  await delay(0)
})

test('createTurnExecutor delivers subagent workbenchInstructions only on fresh coding turns for both codex and agy', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'cf-subagent-exec-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }))
  const requests = []
  const executor = createTurnExecutor(() => false, null, (provider) => {
    const codex = provider === 'codex'
    const session = codex ? 'codex-sub-session' : 'agy-sub-session'
    const sent = []
    requests.push({ provider, sent })
    const peer = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: process.pid,
    })
    const send = msg => peer.stdout.write(JSON.stringify({ ...(!codex && { jsonrpc: '2.0' }), ...msg }) + '\n')
    createInterface({ input: peer.stdin }).on('line', line => {
      const msg = JSON.parse(line)
      sent.push(msg)
      const { id, method } = msg
      if (method === 'initialize') {
        send({ id, result: codex ? { userAgent: 'test' } : { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } })
      } else if (method === 'thread/start' || method === 'thread/resume') {
        send({ id, result: { thread: { id: session }, model: 'm' } })
      } else if (method === 'session/new' || method === 'session/resume') {
        send({ id, result: { sessionId: session, models: { currentModelId: 'm' } } })
      } else if (method === 'turn/start') {
        send({ id, result: { turn: { id: 'sub-turn' } } })
        send({ method: 'turn/completed', params: { threadId: session, turn: { id: 'sub-turn', status: 'completed' } } })
      } else if (method === 'session/prompt') {
        send({ id, result: { stopReason: 'end_turn' } })
      }
    })
    return { child: peer, async close() { peer.stdout.end(); peer.stdin.end() } }
  })
  t.after(() => executor.close())

  const shortRules = 'Coding subtask (never overrides repo rules):\n- Return brief evidence.'
  const runSub = (provider, extra = {}) => executor.run({
    provider, instanceId: provider, project: { id: 'p', path: cwd, device: 'd', inode: 'i' },
    cwd, turnId: 't-' + provider, text: 'raw task prompt', subagent: true,
    signal: new AbortController().signal, onProcess() {}, onEvent() {}, ...extra,
  })

  for (const provider of ['codex', 'agy']) {
    assert.equal((await runSub(provider, { workbenchInstructions: shortRules })).status, 'completed')
    assert.equal((await runSub(provider)).status, 'completed')
    assert.equal((await runSub(provider, {
      sessionId: provider === 'codex' ? 'codex-sub-session' : 'agy-sub-session',
      workbenchInstructions: shortRules,
    })).status, 'completed')
  }

  const [codexFresh, codexPlain, codexResume, agyFresh, agyPlain, agyResume] = requests
  const codexTurn = sent => sent.find(msg => msg.method === 'turn/start').params
  assert.equal(codexTurn(codexFresh.sent).additionalContext?.fish_instructions?.value, shortRules)
  assert.deepEqual(codexTurn(codexFresh.sent).input, [{ type: 'text', text: 'raw task prompt' }])
  assert.equal(codexTurn(codexPlain.sent).additionalContext?.fish_instructions, undefined)
  assert.equal(codexTurn(codexResume.sent).additionalContext?.fish_instructions, undefined)

  const agyPrompt = sent => sent.find(msg => msg.method === 'session/prompt').params.prompt
  assert.deepEqual(agyPrompt(agyFresh.sent), [
    { type: 'text', text: `<fish_instructions>\n${shortRules}\n</fish_instructions>\n\n` },
    { type: 'text', text: 'raw task prompt' },
  ])
  assert.deepEqual(agyPrompt(agyPlain.sent), [{ type: 'text', text: 'raw task prompt' }])
  assert.deepEqual(agyPrompt(agyResume.sent), [{ type: 'text', text: 'raw task prompt' }])
})

test('workbench subagents honor fixed role avatars, deduplicate 6 consecutive auto spawns across batches/turns, preserve avatars on follow-up, and keep avatars off model inputs', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const now = new Date().toISOString()
  f.db.prepare(`INSERT OR REPLACE INTO agentRole(id,title,providerId,model,effort,whenToUse,avatarId,updatedAt)
    VALUES('coding','主力编码','codex.lab','gpt-5.4','high','编码','',?)`).run(now)
  f.db.prepare(`INSERT OR REPLACE INTO agentRole(id,title,providerId,model,effort,whenToUse,avatarId,updatedAt)
    VALUES('ui','UI 与前端','agy','gemini-2.5-pro','high','界面工作','shark',?)`).run(now)
  f.db.prepare('UPDATE settings SET maxConcurrentAgents=8').run()

  // Fixed role avatar applies even when caller overrides provider, and never enters model instructions/models/child payload.
  const modelsOut = await f.call('models', {})
  assert.ok(modelsOut.roles.every(r => !Object.hasOwn(r, 'avatarId')))
  assert.doesNotMatch(f.bridge.instructions(), /shark|starfish|headphones|whale|shell|puffer|avatar/i)
  const fixed = await f.call('spawn', { role: 'ui', provider: 'codex.lab', prompt: 'fixed role task' })
  assert.equal(Object.hasOwn(fixed, 'agentAvatar'), false)
  assert.equal(Object.hasOwn(f.children[0], 'agentAvatar'), false)
  assert.equal(Object.hasOwn(f.children[0], 'avatarId'), false)
  assert.equal(f.db.prepare('SELECT avatar FROM agentThread WHERE childId=?').get(fixed.agentId).avatar, 'shark')
  assert.equal(f.group.snapshot().find(item => item.label === 'UI 与前端').agentAvatar, 'shark')
  f.children[0].resolve({ status: 'completed' })
  await delay(0)

  // Follow-up preserves the original agentId's avatar even after role avatar changes or role deletion.
  f.db.prepare("UPDATE agentRole SET avatarId='puffer' WHERE id='ui'").run()
  const continued = await f.call('send', { agentId: fixed.agentId, prompt: 'follow up after role edit' })
  assert.equal(continued.agentId, fixed.agentId)
  assert.equal(f.db.prepare('SELECT avatar FROM agentThread WHERE childId=? ORDER BY rowid DESC LIMIT 1').get(fixed.agentId).avatar, 'shark')
  assert.equal(Object.hasOwn(await f.call('read', { agentId: fixed.agentId }), 'agentAvatar'), false)
  f.children[1].resolve({ status: 'completed' })
  await delay(0)

  // 6 consecutive auto spawns across a batch of 3 + 2 single spawns + 1 in a second turn stay all distinct.
  const batchA = await f.call('spawn', { tasks: [
    { role: 'coding', prompt: 'auto 1' },
    { provider: 'agy', prompt: 'auto 2' },
    { role: 'coding', prompt: 'auto 3' },
  ] })
  const autoIds = batchA.results.map(r => r.agentId)
  autoIds.push((await f.call('spawn', { provider: 'codex.lab', prompt: 'auto 4' })).agentId)
  autoIds.push((await f.call('spawn', { role: 'coding', prompt: 'auto 5' })).agentId)
  for (const child of f.children.slice(2)) child.resolve({ status: 'completed' })
  await delay(0)
  // Second turn on the same main session.
  const turn2 = 'd73307c9-849b-42f7-bc26-c1927d9b8d47'
  f.db.prepare(`INSERT INTO turn(id,threadId,inputId,provider,status,error,updatedAt,startedAt)
    VALUES(?,?,'input-2','codex','running','',?,?)`).run(turn2, f.threadId, now, now)
  const insert2 = f.db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
  const record2 = recordAgents(f.db, insert2, f.threadId, turn2)
  const group2 = backgroundGroup(() => {})
  f.bridge.bind({ project: { path: f.root }, turnId: turn2, onEvent(event) {
    const child = record2(event, () => {})
    if (child) group2.observe({ ...event, name: child.name || event.name, agentAvatar: child.agentAvatar || '' }, child.id)
  }, agentContext: { roleSettingsAllowed: true } }, group2)
  autoIds.push((await f.call('spawn', { provider: 'agy', prompt: 'auto 6' })).agentId)
  const autoAvatars = autoIds.map(id => f.db.prepare('SELECT avatar FROM agentThread WHERE childId=? ORDER BY rowid DESC LIMIT 1').get(id).avatar)
  assert.equal(new Set(autoAvatars).size, 6, `expected 6 distinct auto avatars, got ${autoAvatars.join(',')}`)
  assert.ok(autoAvatars.every(id => AGENT_AVATAR_IDS.includes(id)))
  // Old fixed record was never mutated by later role edits.
  const fixedRows = f.db.prepare('SELECT avatar FROM agentThread WHERE childId=? ORDER BY rowid').all(fixed.agentId)
  assert.deepEqual(fixedRows.map(r => r.avatar), ['shark', 'shark'])
  for (const child of f.children.slice(7)) child.resolve({ status: 'completed' })
  await delay(0)

  // Legacy pre-upgrade subagent (avatar='') keeps '' on follow-up so UI preserves old mapping.
  const legacyId = 'agt_' + '2'.repeat(32)
  const legacyMsg = 'a29c1984-26b8-4665-b102-12f0f1be2cc6'
  f.db.prepare("INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,'agent','Legacy child','','completed')")
    .run(legacyMsg, f.threadId, turn2)
  f.db.prepare("INSERT INTO agentThread(messageId,nativeTurnId,childId,revision,nativeSessionId,instanceId,model,roleId,avatar) VALUES(?,NULL,?,1,NULL,'agy','gemini-2.5-pro','ui','')")
    .run(legacyMsg, legacyId)
  await f.call('send', { agentId: legacyId, prompt: 'continue legacy' })
  const legacyFollowUp = f.db.prepare('SELECT avatar FROM agentThread WHERE childId=? ORDER BY rowid DESC LIMIT 1').get(legacyId)
  assert.equal(legacyFollowUp.avatar, '')
  for (const child of f.children.slice(8)) child.resolve({ status: 'completed' })
  await delay(0)
})

test('property: emitDelta tail-cap boundaries (limit-1/limit/limit+1, prefix, replace, multi-segment) match concat-then-tailCap oracle', async t => {
  const { agent } = fixture(t)
  const f = await bridgeFixture(t, agent)
  const prompt = 'emitDelta-boundary'
  const limit = DESKTOP.work.maxTurnChars - prompt.length
  const spawned = await f.call('spawn', { provider: 'agy', prompt })
  const child = f.children[0]
  const parentItem = f.group.items.get('agent:' + spawned.agentId)
  assert.ok(parentItem?.syncProgress, 'spawned subagent exposes syncProgress for deterministic flushing')

  const oracleTailCap = (text, cap) => text.length <= cap
    ? { text, truncated: false }
    : { text: cap ? text.slice(-cap).toWellFormed() : '', truncated: true }
  const oracle = { segmentIndex: 0, segments: [], byId: new Map(), current: null, dirty: new Set(), limit }
  const oracleAggregate = () => {
    let joined = ''
    let anyTruncated = false
    for (const seg of oracle.segments) {
      if (seg.truncated) anyTruncated = true
      if (!seg.text) continue
      joined += (joined && !joined.endsWith('\n') ? '\n\n' : '') + seg.text
    }
    const capped = oracleTailCap(joined, oracle.limit)
    return { text: capped.text, truncated: anyTruncated || capped.truncated }
  }
  const applyOracleDelta = event => {
    const incomingId = event.id != null ? String(event.id) : null
    let seg = incomingId !== null ? oracle.byId.get(incomingId) ?? null : null
    if (!seg) {
      if (!oracle.current || (incomingId !== null && oracle.current.id !== null && incomingId !== oracle.current.id)) {
        oracle.segmentIndex += 1
        seg = { index: oracle.segmentIndex, id: incomingId, text: '', truncated: false }
        oracle.segments.push(seg)
        if (incomingId !== null) oracle.byId.set(incomingId, seg)
        oracle.current = seg
      } else {
        seg = oracle.current
        if (seg.id === null && incomingId !== null) {
          seg.id = incomingId
          oracle.byId.set(incomingId, seg)
        }
      }
    }
    const piece = event.text || ''
    const nextText = event.replace ? piece : seg.text + piece
    const capped = oracleTailCap(nextText, oracle.limit)
    seg.text = capped.text
    seg.truncated = event.replace ? capped.truncated : (seg.truncated || capped.truncated)
    oracle.dirty.add(seg)
  }
  const assertSameText = (actual, expected, label) => {
    assert.equal(actual.length, expected.length, `${label}: length mismatch`)
    assert.equal(actual.isWellFormed(), expected.isWellFormed(), `${label}: isWellFormed mismatch`)
    assert.ok(
      actual === expected,
      `${label}: content mismatch head=${JSON.stringify(actual.slice(0, 12))}/${JSON.stringify(expected.slice(0, 12))} tail=${JSON.stringify(actual.slice(-12))}/${JSON.stringify(expected.slice(-12))}`,
    )
  }
  const drainAndCheck = label => {
    const agg = oracleAggregate()
    const flushed = f.hostEvents.filter(ev => ev.message?.role === 'assistant')
    assert.equal(flushed.length, oracle.dirty.size, `${label}: flushed segment count mismatch`)
    const expectedList = [...oracle.dirty]
    oracle.dirty.clear()
    for (let i = 0; i < flushed.length; i++) {
      const ev = flushed[i]
      const seg = expectedList[i]
      assert.ok(ev.message.id.endsWith(`:delta:${seg.index}`), `${label}: unexpected message id ${ev.message.id}`)
      assert.equal(Boolean(ev.message.truncated), seg.truncated, `${label}: segment truncated flag mismatch`)
      assertSameText(ev.message.text, seg.text, `${label}: segment text`)
      assert.equal(Boolean(ev.truncated), agg.truncated, `${label}: aggregate truncated flag mismatch`)
      assertSameText(ev.output, agg.text, `${label}: aggregate output`)
    }
    f.hostEvents.length = 0
  }
  const emitAndCheck = (label, events) => {
    f.hostEvents.length = 0
    for (const event of events) {
      if (event.type === 'delta') {
        const incomingId = event.id != null ? String(event.id) : null
        const createsNew = incomingId !== null && !oracle.byId.has(incomingId) && oracle.current?.id != null && incomingId !== oracle.current.id
        if (createsNew && oracle.dirty.size) {
          child.onEvent(event)
          drainAndCheck(`${label} (implicit flush before ${incomingId})`)
          applyOracleDelta(event)
          continue
        }
        applyOracleDelta(event)
      } else if (event.type === 'step') {
        if (oracle.dirty.size) {
          child.onEvent(event)
          drainAndCheck(`${label} (implicit flush before step)`)
          oracle.current = null
          continue
        }
        oracle.current = null
      }
      child.onEvent(event)
    }
    parentItem.syncProgress()
    drainAndCheck(label)
  }

  // Account for bridgeFixture's initial 'alpha ' + 'beta' deltas on the unnamed opening segment.
  applyOracleDelta({ type: 'delta', text: 'alpha ' })
  applyOracleDelta({ type: 'delta', text: 'beta' })
  parentItem.syncProgress()
  drainAndCheck('initial fixture deltas')

  const filler = 'x'.repeat(limit - 3)
  const chunkM1 = '\uD83D' + filler + 'M' // length === limit - 1, lone high surrogate at index 0
  const chunkEq = '\uD83D' + filler + 'xE' // length === limit, lone high surrogate at index 0
  const chunkP1 = '\uD83D' + filler + 'xxP' // length === limit + 1, lone high surrogate dropped
  const splitPairP1 = '\uD83D\uDC1F' + filler + 'xS' // length === limit + 1, surrogate pair split across -limit cut
  assert.equal(chunkM1.length, limit - 1)
  assert.equal(chunkEq.length, limit)
  assert.equal(chunkEq.isWellFormed(), false)
  assert.equal(chunkP1.length, limit + 1)
  assert.equal(splitPairP1.length, limit + 1)

  // Empty segment (no prefix): limit-1 and limit must NOT truncate or normalize lone surrogates; limit+1 must.
  emitAndCheck('empty segment limit-1', [
    { type: 'delta', id: 's0', text: '' },
    { type: 'delta', id: 'empty-m1', text: chunkM1 },
  ])
  emitAndCheck('empty segment limit (exact boundary regression)', [
    { type: 'delta', id: 'empty-eq', text: chunkEq },
  ])
  emitAndCheck('empty segment limit+1', [
    { type: 'delta', id: 'empty-p1', text: chunkP1 },
  ])
  emitAndCheck('empty segment limit+1 split surrogate pair', [
    { type: 'delta', id: 'empty-pair', text: splitPairP1 },
  ])

  // Prefixed segments: adding even 1 char turns limit-1 into limit (untruncated) and limit/limit+1 into truncated.
  emitAndCheck('prefix + limit-1 equals limit (untruncated)', [
    { type: 'delta', id: 'pref-m1', text: 'p' },
    { type: 'delta', id: 'pref-m1', text: chunkM1 },
  ])
  emitAndCheck('prefix + limit exceeds limit (truncated & well-formed)', [
    { type: 'delta', id: 'pref-eq', text: 'q' },
    { type: 'delta', id: 'pref-eq', text: chunkEq },
  ])
  emitAndCheck('prefix + limit+1 exceeds limit (truncated & well-formed)', [
    { type: 'delta', id: 'pref-p1', text: 'r' },
    { type: 'delta', id: 'pref-p1', text: chunkP1 },
  ])

  // replace: true resets segment truncation flag across limit-1 / limit / limit+1 and back to short text.
  emitAndCheck('replace reset limit-1 on previously truncated segment', [
    { type: 'delta', id: 'empty-p1', replace: true, text: chunkM1 },
  ])
  emitAndCheck('replace reset limit on same segment', [
    { type: 'delta', id: 'empty-p1', replace: true, text: chunkEq },
  ])
  emitAndCheck('replace reset limit+1 on same segment', [
    { type: 'delta', id: 'empty-p1', replace: true, text: chunkP1 },
  ])
  emitAndCheck('replace reset back to short text preserves sibling truncation in aggregate', [
    { type: 'delta', id: 'empty-p1', replace: true, text: 'reset-ok' },
  ])

  // Step separates current segment; unnamed delta after step starts fresh with empty text at exact limit boundary.
  emitAndCheck('post-step unnamed segment at exact limit', [
    { type: 'step', id: 'sep', kind: 'tool', title: 'sep', status: 'completed' },
    { type: 'delta', text: chunkEq },
  ])

  // Revisit earlier segment by id and append low surrogate to exercise multi-segment re-aggregation.
  emitAndCheck('revisit earlier segment and complete', [
    { type: 'delta', id: 'empty-m1', text: '\uDC1F!' },
  ])

  f.hostEvents.length = 0
  child.resolve({ status: 'completed' })
  await delay(0)
  const finalEvent = f.hostEvents.at(-1)
  const finalAgg = oracleAggregate()
  assert.equal(finalEvent?.status, 'completed')
  assert.equal(Boolean(finalEvent?.truncated), finalAgg.truncated)
  assertSameText(finalEvent.output, finalAgg.text, 'final completed output')
})
