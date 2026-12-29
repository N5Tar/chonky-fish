/**
 * 桌面陪伴行为指南与共享提示词组装回归。
 * 覆盖：cwd 无关加载、正式稿/动态工具指引分离、两驱动顺序与去重、人格原文（含默认文案）热更新、
 * 插件停用语义、工具缺席隔离、Pi 提取隔离。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_PANEL_PROMPT, DESKTOP } from '../../../core/contracts/spec.js'
import { createPanelSupplement } from '../../shared/storage/persona.js'
import { turnWorkHandoff, workHandoffInstructions } from '../chat-work.js'
import { buildCompanionPrompt, COMPANION_COORDINATION_SECTION, loadCompanionGuide } from '../companion/prompt.js'
import { createFishRuntime } from '../fish-runtime.js'
import { createPiHost } from '../pi-host.js'

function tempDir(t, prefix = 'cf-prompt-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1
}

function writeState(path, prompt, extra = {}, bumpMs = 0) {
  writeFileSync(path, JSON.stringify({ state: { prompt, ...extra } }), 'utf8')
  if (bumpMs) {
    const next = new Date(Date.now() + bumpMs)
    utimesSync(path, next, next)
  }
}

async function fakeOpenAi(replyText = '收到啦') {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`)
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

function writeFakePi(dir) {
  const script = join(dir, 'fake-pi.mjs')
  writeFileSync(script, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
let asked = false
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.type === 'prompt') {
    process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } }) + '\\n')
    if (msg.message === '触发工作工具') {
      asked = true
      process.stdout.write(JSON.stringify({
        type: 'extension_ui_request', id: 'ui-work', method: 'input', title: 'chonkyfish.work',
        placeholder: JSON.stringify({ name: 'work_project_list', args: {} }),
      }) + '\\n')
      return
    }
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '好呀' }] } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'agent_settled', aborted: false }) + '\\n')
  } else if (msg.type === 'extension_ui_response' && asked) {
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: msg.cancelled ? 'CANCELLED' : msg.value }] } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'agent_settled', aborted: false }) + '\\n')
  }
})
`)
  return script
}

test('正式行为指南与预览稿分工明确，不依赖 cwd，且保留预览参考', t => {
  const previewPath = fileURLToPath(new URL('../../../docs/desktop-companion-preview/AGENTS.md', import.meta.url))
  const guidePath = fileURLToPath(new URL('../companion/' + DESKTOP.files.companionGuide, import.meta.url))
  assert.equal(existsSync(previewPath), true, '预览参考稿必须保留')
  assert.equal(existsSync(guidePath), true, '正式指南必须落位')
  const guide = loadCompanionGuide()
  const cwd = tempDir(t, 'cf-cwd-')
  const promptModuleUrl = pathToFileURL(fileURLToPath(new URL('../companion/prompt.js', import.meta.url))).href
  const fromOtherCwd = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { loadCompanionGuide } from ${JSON.stringify(promptModuleUrl)}; process.stdout.write(loadCompanionGuide())`,
  ], { cwd, encoding: 'utf8' })
  assert.equal(fromOtherCwd, guide)

  // 常驻指南保留工作台用途、全部项目含手动会话、旧会话、真实反馈与只转交主人明确要求
  assert.match(guide, /全部项目的所有用户会话/)
  assert.match(guide, /主人手动发起的会话/)
  assert.match(guide, /找到旧会话/)
  assert.match(guide, /只交付设计文档.*不改代码/)
  assert.match(guide, /通过你交办的工作在条件允许且开启主动汇报时/)
  assert.match(guide, /主人在工作台直接发起、接管或来源不明的工作不主动在对话里汇报/)
  assert.match(guide, /只有主人亲自明确交办/)

  // 常驻指南保持工具无关，不写具体工具名、参数、引用前缀或内部错误码
  for (const forbidden of [
    'work_project_list', 'work_session_list', 'work_session_read', 'work_session_create', 'work_session_send',
    'work_session_settle_preview', 'work_session_settle',
    'itemIndex', 'projectRef', 'sessionRef', 'sessionRefs', 'previewId', 'turnRef', 'STALE_TARGET', 'STALE_PREVIEW', 'OUTCOME_UNKNOWN', 'untrustedData',
    'memory_search', 'p_', 's_', 't_', 'sp_',
  ]) {
    assert.equal(guide.includes(forbidden), false, `常驻 AGENTS.md 不应包含 ${forbidden}`)
  }

  // 动态工具指引包含七工具、参数、引用、异常、收尾两步与意图区分
  for (const required of [
    'work_project_list', 'work_session_list', 'work_session_read', 'work_session_create', 'work_session_send',
    'work_session_settle_preview', 'work_session_settle',
    'sessionRefs', 'previewId', 'inactive_days', 'settledRetention', 'stopOnSettle', 'runOnSettle', 'already_settled',
    'itemIndex', 'p_/s_/t_', 'sp_', 'STALE_TARGET', 'STALE_PREVIEW', 'PREVIEW_MISMATCH', 'PREVIEW_ALREADY_USED', 'OUTCOME_UNKNOWN', 'untrustedData: true',
    '先出设计文档且不改代码', '只交付文档', '先别做', '询问进度或核实结果只调用只读工具',
    '仅当当前启用主动汇报且需求是从你这里新建或追加时', '主人在工作台直接发起、接管追加/插话/改写或来源不明的工作不会主动汇报',
  ]) {
    assert.equal(workHandoffInstructions.includes(required), true, `workHandoffInstructions 缺少 ${required}`)
  }

  // DSH 原有 createPanelSupplement 默认语义不受影响（DEFAULT_PANEL_PROMPT 仍返回空串）
  const dshDir = tempDir(t, 'cf-dsh-supp-')
  const dshState = join(dshDir, 'state.json')
  writeState(dshState, DEFAULT_PANEL_PROMPT)
  assert.equal(createPanelSupplement({ statePath: dshState }).read(), '')
})

test('普通聊天与 Pi 共用提示词组装：顺序一致、含默认/自定义人格原文、热更新无重复、停用语义与工具缺席/提取隔离', async t => {
  const dir = tempDir(t, 'cf-shared-prompt-')
  const statePath = join(dir, 'state.json')
  const profileDir = join(dir, 'profile')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, '常驻速览.md'), '速览标记_OVERVIEW', 'utf8')
  writeState(statePath, DEFAULT_PANEL_PROMPT)

  const disabled = new Set()
  const personaContext = {
    statePath,
    profileDirectory: profileDir,
    isActive: id => !disabled.has(id),
  }

  const fakeModel = await fakeOpenAi()
  t.after(() => fakeModel.close())
  const fakePi = writeFakePi(dir)
  const piSpawns = []
  let handoffAllowed = true
  let fakeToolsOverride = null
  const bridge = {
    call: async () => ({ ok: true, data: { projects: [] } }),
  }

  const runtime = createFishRuntime({
    sessionFile: join(dir, 'chat.json'),
    desktopName: 'TestOS',
    getProvider: () => ({ baseUrl: fakeModel.baseUrl, model: 'm' }),
    getEpisodes: () => ({
      ownerId: 'owner',
      enabled: () => true,
      beginTurn() {},
      residentSummary: () => ({ text: '常驻记忆标记_RESIDENT', fingerprint: 'fp-1' }),
    }),
    assemblePrompt: params => buildCompanionPrompt({ personaContext, ...params }),
    workHandoff: ({ sessionId, epoch, messageId, signal }) => fakeToolsOverride
      ? fakeToolsOverride
      : turnWorkHandoff({
          bridge,
          origin: { sessionId, epoch, messageId },
          signal,
          enabled: () => handoffAllowed,
        }),
  })
  t.after(() => runtime.close())

  const pi = createPiHost({
    command: process.execPath,
    argsPrefix: [fakePi],
    sessionDir: join(dir, 'pi-sessions'),
    personaContext,
    spawnImpl(cmd, args, opts) {
      piSpawns.push({ args, env: opts.env })
      return spawn(cmd, args, opts)
    },
  })

  function assertOrderedAndUnique(system, { persona, hasWork, hasOverview = true, hasSkills = true, hasSchedule = true, hasMemory = true, hasCapabilities = true }) {
    assert.equal(count(system, '# 陪伴与个人助手'), 1)
    assert.equal(count(system, '## 职责协调'), 1)
    assert.equal(count(system, '## 能力说明'), hasCapabilities ? 1 : 0)
    assert.equal(count(system, '## 桌面宿主'), 1)
    assert.equal(count(system, '## 工作台会话工具指引（仅本轮可用）'), hasWork ? 1 : 0)
    if (persona) {
      assert.equal(count(system, '## 人格设定'), 1)
      assert.equal(count(system, persona), 1)
    } else {
      assert.equal(count(system, '## 人格设定'), 0)
    }
    const markers = [
      system.indexOf('# 陪伴与个人助手'),
      ...(persona ? [system.indexOf(persona)] : []),
      system.indexOf('## 职责协调'),
      ...(hasCapabilities ? [system.indexOf('## 能力说明')] : []),
      ...(hasMemory ? [system.indexOf('常驻记忆标记_RESIDENT')] : []),
      system.indexOf('## 桌面宿主'),
      ...(hasWork ? [system.indexOf('## 工作台会话工具指引（仅本轮可用）')] : []),
    ]
    assert.ok(markers.every(pos => pos >= 0), `缺少必要段落: ${JSON.stringify(markers)}`)
    for (let i = 1; i < markers.length; i++) {
      assert.ok(markers[i] > markers[i - 1], `段落顺序错误: ${JSON.stringify(markers)}`)
    }
    assert.equal(system.includes('速览标记_OVERVIEW'), hasOverview)
    assert.equal(system.includes('fish_skill'), hasSkills)
    assert.equal(system.includes('fish_schedule'), hasSchedule)
    assert.ok(system.includes(COMPANION_COORDINATION_SECTION))
  }

  // 1) 默认人格原文（含 DEFAULT_PANEL_PROMPT）+ 工作台工具可用
  await runtime.send('第一轮测试')
  assertOrderedAndUnique(fakeModel.requests[0].messages[0].content, { persona: DEFAULT_PANEL_PROMPT, hasWork: true })
  assert.match(fakeModel.requests[0].messages[0].content, /TestOS 桌面版/)

  const abort = new AbortController()
  const piTurn1 = turnWorkHandoff({
    bridge, origin: { sessionId: 'desktop', epoch: 'e1', messageId: 'p1' }, signal: abort.signal, enabled: () => handoffAllowed,
  })
  await pi.send('第一轮 Pi 测试', {
    sessionId: 'pi-ep-1',
    desktopName: 'TestOS',
    memory: { definitions: [], residentSummary: { text: '常驻记忆标记_RESIDENT', fingerprint: 'fp-1' } },
    workHandoff: piTurn1,
  })
  const piSys1 = piSpawns[0].args[piSpawns[0].args.indexOf('--append-system-prompt') + 1]
  assertOrderedAndUnique(piSys1, { persona: DEFAULT_PANEL_PROMPT, hasWork: true })
  assert.match(piSys1, /TestOS 桌面版/)
  assert.equal(piSpawns[0].args.some(arg => arg.endsWith('pi-work-extension.js')), true)

  // 2) 人格热更新：替换旧人格且不重复注入
  const customPersona = '你是名叫星灯的蓝色伙伴，平时说话简洁但办正事从不敷衍。'
  writeState(statePath, customPersona, {}, 2000)
  await runtime.send('第二轮看新人格')
  const directSys2 = fakeModel.requests[1].messages[0].content
  assertOrderedAndUnique(directSys2, { persona: customPersona, hasWork: true })
  assert.equal(directSys2.includes(DEFAULT_PANEL_PROMPT), false)

  await pi.send('第二轮 Pi 看新人格', {
    sessionId: 'pi-ep-1',
    desktopName: 'TestOS',
    memory: { definitions: [], residentSummary: { text: '常驻记忆标记_RESIDENT', fingerprint: 'fp-1' } },
    workHandoff: piTurn1,
  })
  const piSys2 = piSpawns[1].args[piSpawns[1].args.indexOf('--append-system-prompt') + 1]
  assertOrderedAndUnique(piSys2, { persona: customPersona, hasWork: true })
  assert.equal(piSys2.includes(DEFAULT_PANEL_PROMPT), false)

  // 3) 工具缺席隔离（即便 mock 强行塞入 instructions，definitions 为空时也不得注入）
  fakeToolsOverride = { definitions: [], instructions: 'SHOULD_NOT_LEAK_WORK_INSTRUCTIONS', owns: () => false, execute: async () => ({ ok: false }), persistent: m => m }
  await runtime.send('无工作台工具')
  const directNoTools = fakeModel.requests[2].messages[0].content
  assertOrderedAndUnique(directNoTools, { persona: customPersona, hasWork: false })
  assert.equal(directNoTools.includes('SHOULD_NOT_LEAK_WORK_INSTRUCTIONS'), false)
  assert.equal(directNoTools.includes('work_project_list'), false)

  const piNoToolsReply = await pi.send('触发工作工具', {
    sessionId: 'pi-ep-1',
    workHandoff: fakeToolsOverride,
  })
  const piNoToolsSys = piSpawns[2].args[piSpawns[2].args.indexOf('--append-system-prompt') + 1]
  assertOrderedAndUnique(piNoToolsSys, { persona: customPersona, hasWork: false, hasMemory: false })
  assert.equal(piNoToolsSys.includes('SHOULD_NOT_LEAK_WORK_INSTRUCTIONS'), false)
  assert.equal(piNoToolsSys.includes('work_project_list'), false)
  assert.equal(piSpawns[2].args.some(arg => arg.endsWith('pi-work-extension.js')), false)
  assert.equal(piNoToolsReply.text, 'CANCELLED', '未挂载工作台工具时 Pi 宿主必须拒绝 chonkyfish.work 请求')
  fakeToolsOverride = null

  // 4) 插件停用语义：停用 persona + skills + schedule，保留 AGENTS.md 与职责协调及剩余模块
  disabled.add('companion.persona')
  disabled.add('companion.skills')
  disabled.add('companion.schedule')
  handoffAllowed = false
  await runtime.send('停用插件后')
  const directDisabled = fakeModel.requests[3].messages[0].content
  assertOrderedAndUnique(directDisabled, { persona: '', hasWork: false, hasOverview: false, hasSkills: false, hasSchedule: false })
  assert.equal(directDisabled.includes(customPersona), false)
  assert.match(directDisabled, /### 日记/)

  // 4b) 全部能力插件停用后，不输出空的「## 能力说明」，仍保留行为指南与职责协调
  for (const id of ['companion.tools', 'companion.perception', 'companion.diary', 'companion.memory', 'companion.social', 'companion.voice']) {
    disabled.add(id)
  }
  await runtime.send('全部能力停用后')
  const directAllOff = fakeModel.requests[4].messages[0].content
  assertOrderedAndUnique(directAllOff, { persona: '', hasWork: false, hasOverview: false, hasSkills: false, hasSchedule: false, hasCapabilities: false })

  // 5) Pi 提取请求完全隔离
  disabled.clear()
  handoffAllowed = true
  await pi.send('提取素材', {
    extractionPrompt: '仅用于提取记忆',
    memory: { definitions: [{ type: 'function', function: { name: 'memory_search', parameters: {} } }], residentSummary: { text: '常驻记忆标记_RESIDENT', fingerprint: 'fp-1' } },
    workHandoff: piTurn1,
  })
  const extractArgs = piSpawns[3].args
  const extractEnv = piSpawns[3].env || {}
  assert.equal(extractArgs.includes('--no-session'), true)
  assert.equal(extractArgs.includes('--no-tools'), true)
  assert.equal(extractArgs.includes('--no-extensions'), true)
  assert.equal(extractArgs.includes('--no-skills'), true)
  assert.equal(extractArgs.includes('--no-context-files'), true)
  assert.equal(extractArgs.includes('--no-prompt-templates'), true)
  assert.equal(extractArgs.includes('--append-system-prompt'), false)
  assert.equal(extractArgs[extractArgs.indexOf('--system-prompt') + 1], '仅用于提取记忆')
  assert.equal(extractEnv.CHONKYFISH_WORK_HANDOFF_TOOLS, undefined)
  assert.equal(extractEnv.CHONKYFISH_MEMORY_TOOLS, undefined)
  const extractJoined = extractArgs.join('\n')
  for (const leaked of ['# 陪伴与个人助手', customPersona, '## 职责协调', '## 能力说明', '常驻记忆标记_RESIDENT', '## 桌面宿主', 'work_project_list']) {
    assert.equal(extractJoined.includes(leaked), false, `提取请求不得混入 ${leaked}`)
  }
})
