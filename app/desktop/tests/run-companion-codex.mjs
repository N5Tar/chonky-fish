/**
 * 桌宠 Codex CLI 执行适配器离线隔离测试（阶段四）。
 *
 * - 全部单元测试均使用 stubbed child_process，不读真实用户配置/凭证、不连外网。
 * - Windows 本机已安装官方签名 codex.exe 时，额外使用临时 CODEX_HOME + 127.0.0.1
 *   模拟 Responses API 端点验证真实二进制的隔离能力（零真实凭证、零外发）。
 *
 *   node app/desktop/tests/run-companion-codex.mjs
 */
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { companionModels } from '../providers/companion.ts'
import { openDatabase } from '../work/database.ts'
import { providerSettings } from '../work/provider-settings.ts'
import { defaults } from '../work/algorithms/provider-settings.ts'
import { writeModelCache } from '../work/model-cache.ts'
import { CODEX_COMPANION_ISOLATION, createCompanionCodex, companionCodexPool } from '../companion/codex.ts'
import { createFishRuntime } from '../fish-runtime.ts'
import { resolveExecutable } from '../work/cli.ts'
import { makeTempDir, startFakeOpenAi } from './test-helpers.mjs'

const featureStates = enabled => [
  ...CODEX_COMPANION_ISOLATION.requiredDisabledFeatures,
  ...CODEX_COMPANION_ISOLATION.extraDisabledFeatures,
].map(name => `${name} stable ${enabled}`).join('\n')

const isSigCheck = cmd => cmd.toLowerCase().includes('powershell') || cmd === '/usr/bin/codesign'
const toolDef = (name, description, properties = {}) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties } },
})

function makeStubEnv() {
  const root = makeTempDir('cf-companion-codex-test-')
  const windows = process.platform === 'win32'
  const exe = windows ? join(root, ...DESKTOP.windows.codexBinary) : join(root, '.local/bin/codex')
  mkdirSync(dirname(exe), { recursive: true })
  writeFileSync(exe, 'stub-codex', { mode: 0o755 })

  const saved = {
    homedir: os.homedir,
    env: process.env,
    spawnSync: childProcess.spawnSync,
    execFile: childProcess.execFile,
    execFileSync: childProcess.execFileSync,
  }

  const calls = []
  const sigChecks = []
  const state = {
    signed: true,
    version: 'codex-cli 0.180.0',
    help: CODEX_COMPANION_ISOLATION.requiredExecFlags.join(' '),
    baseFeatures: featureStates(true),
    features: featureStates(false),
    mcpList: JSON.stringify([{ name: 'user.mcp', enabled: true }, { name: 'plain_mcp', enabled: true }]),
    mcpDisabled: JSON.stringify([{ name: 'user.mcp', enabled: false }, { name: 'plain_mcp', enabled: false }]),
    mcpError: false,
    execHandler: null,
  }

  os.homedir = () => root
  process.env = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: join(root, 'fake-codex-home'),
    GITHUB_TOKEN: 'secret-gh-token',
    OPENAI_API_KEY: 'secret-openai-key',
    CHONKYFISH_WORK_THREAD: 'secret-work-thread',
    CHONKYFISH_PANEL_SOCKET: 'secret-panel-sock',
    ...(windows ? { SystemRoot: root, LOCALAPPDATA: root, TEMP: root, TMP: root } : {}),
  }

  const verifyHandler = (cmd, args, options, cb) => {
    sigChecks.push({ cmd, args, options })
    const ok = state.signed
    if (typeof cb === 'function') {
      queueMicrotask(() => ok ? cb(null, 'OK', '') : cb(new Error('invalid signature'), '', ''))
      return { kill() {} }
    }
    return { status: ok ? 0 : 1 }
  }

  if (windows) {
    childProcess.execFileSync = (cmd, args, options) => {
      sigChecks.push({ cmd, args, options })
      if (!state.signed) throw new Error('unsigned')
      return 'OK'
    }
  }
  childProcess.spawnSync = verifyHandler

  childProcess.execFile = Object.assign((cmd, args, options, done) => {
    // Signature verification call (Windows PowerShell or macOS codesign)
    if (isSigCheck(cmd)) return verifyHandler(cmd, args, options, done)

    const stdin = new EventEmitter()
    let killed = false
    let finished = false
    const signal = options?.signal
    const finish = (err, stdout = '', stderr = '') => {
      if (finished) return
      finished = true
      signal?.removeEventListener('abort', onAbort)
      done(err, stdout, stderr)
    }
    const onAbort = () => {
      killed = true
      finish(Object.assign(new Error('aborted'), { name: 'AbortError', killed: true }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    stdin.end = input => {
      const call = { cmd, args, options, input, killed: false }
      calls.push(call)
      if (signal?.aborted) return onAbort()
      if (args.includes('--version')) return finish(null, state.version)
      if (args.includes('--help')) return finish(null, state.help)
      if (args.includes('features') && args.includes('list')) {
        return finish(null, args.includes('--config') ? state.features : state.baseFeatures)
      }
      if (args.includes('mcp') && args.includes('list')) {
        if (state.mcpError) return finish(new Error('mcp failed'), '', 'private stderr')
        return finish(null, args.some(a => a.startsWith('mcp_servers=')) ? state.mcpDisabled : state.mcpList)
      }
      // exec call
      const schemaIdx = args.indexOf('--output-schema')
      const outIdx = args.indexOf('--output-last-message')
      const schema = schemaIdx >= 0 ? JSON.parse(readFileSync(args[schemaIdx + 1], 'utf8')) : null
      const outputPath = outIdx >= 0 ? args[outIdx + 1] : null
      call.schema = schema
      call.outputPath = outputPath
      const execCalls = calls.filter(c => c.args[0] === 'exec' && !c.args.includes('--help'))
      Promise.resolve(state.execHandler?.({ call, input, schema, outputPath, stepIndex: execCalls.length, signal }))
        .then(res => {
          if (finished || killed || res?.waitForAbort) return
          if (res?.output !== undefined && outputPath) {
            writeFileSync(outputPath, typeof res.output === 'string' ? res.output : JSON.stringify(res.output))
          }
          if (res?.error) {
            const err = new Error(res.error.message || 'failed')
            if (res.error.code !== undefined) err.code = res.error.code
            if (res.error.killed !== undefined) err.killed = res.error.killed
            return finish(err, res.stdout || '', res.stderr || '')
          }
          const stdout = res?.stdout ?? JSON.stringify({ type: 'turn.completed' }) + '\n'
          finish(null, stdout, res?.stderr || '')
        })
        .catch(err => {
          if (!finished && !killed) finish(err, '', '')
        })
    }

    return {
      stdin,
      kill() {
        killed = true
        const call = calls.at(-1)
        if (call) call.killed = true
      },
    }
  }, {
    [promisify.custom]: (cmd, args, options) => new Promise((resolve, reject) => {
      childProcess.execFile(cmd, args, options, (err, stdout, stderr) =>
        err ? reject(err) : resolve({ stdout, stderr }))
    }),
  })

  syncBuiltinESMExports()

  return {
    root,
    exe,
    calls,
    sigChecks,
    state,
    restore() {
      os.homedir = saved.homedir
      process.env = saved.env
      childProcess.spawnSync = saved.spawnSync
      childProcess.execFile = saved.execFile
      childProcess.execFileSync = saved.execFileSync
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

async function withStubAdapter(fn, mutate) {
  const fx = makeStubEnv()
  mutate?.(fx.state)
  const adapter = createCompanionCodex()
  try {
    await fn(fx, adapter)
  } finally {
    await adapter.close()
    fx.restore()
  }
}

test('available() 校验签名与隔离能力，缓存结果不重复起进程，且环境隔离干净', () => withStubAdapter(async (fx, adapter) => {
  assert.equal(await adapter.available(), true)
  const probeCount = fx.calls.length
  assert.ok(probeCount >= 4)
  assert.ok(fx.sigChecks.length >= 1)

  // Subsequent calls hit cache without spawning any process.
  assert.equal(await adapter.available(), true)
  assert.equal(await adapter.available(), true)
  assert.equal(fx.calls.length, probeCount)

  // Ensure sensitive/workbench env vars are stripped and MCP overrides verified.
  for (const c of fx.calls) {
    assert.equal(c.cmd, fx.exe)
    assert.equal(c.options.env.GITHUB_TOKEN, undefined)
    assert.equal(c.options.env.OPENAI_API_KEY, undefined)
    assert.equal(c.options.env.CHONKYFISH_WORK_THREAD, undefined)
    assert.equal(c.options.env.CHONKYFISH_PANEL_SOCKET, undefined)
    assert.equal(c.options.env.CODEX_HOME, join(fx.root, 'fake-codex-home'))
    assert.notEqual(c.options.cwd, fx.root)
  }
  const mcpCalls = fx.calls.filter(c => c.args.includes('mcp'))
  assert.equal(mcpCalls.length, 2)
  assert.ok(mcpCalls[1].args.some(a => a.includes('user.mcp') && a.includes('enabled=false')))
  assert.ok(mcpCalls[1].args.includes('mcp_servers.plain_mcp.enabled=false'))
}))

test('签名失败、版本过低、缺隔离参数或特性/MCP 无法关闭时 available=false 且绝不发 prompt', async () => {
  const cases = [
    ['unsigned', s => { s.signed = false }],
    ['old-version', s => { s.version = 'codex-cli 0.160.0' }],
    ['missing-ignore-user-config', s => { s.help = s.help.replace('--ignore-user-config', '') }],
    ['missing-no-subagents', s => { s.help = s.help.replace('--no-subagents', '') }],
    ['missing-web-search', s => { s.help = s.help.replace('--web-search', '') }],
    ['shell-tool-stays-on', s => { s.features = s.features.replace('shell_tool stable false', 'shell_tool stable true') }],
    ['computer-use-stays-on', s => { s.features = s.features.replace('computer_use stable false', 'computer_use stable true') }],
    ['mcp-error', s => { s.mcpError = true }],
    ['mcp-stays-enabled', s => { s.mcpDisabled = s.mcpList }],
  ]
  for (const [label, mutate] of cases) {
    await withStubAdapter(async (fx, adapter) => {
      assert.equal(await adapter.available(), false, label)
      await assert.rejects(
        adapter.run({ messages: [{ role: 'user', content: '不应发送-' + label }] }),
        /Codex/,
        label,
      )
      assert.equal(fx.calls.filter(c => c.input).length, 0, `prompt leaked in case: ${label}`)
    }, mutate)
  }
})

test('携带 persona/可见历史且当前输入仅提交一次，使用 CLI 默认模型与隔离启动参数', () => withStubAdapter(async (fx, adapter) => {
  fx.state.execHandler = ({ call }) => {
    assert.equal(call.args[0], 'exec')
    for (const flag of ['--ignore-user-config', '--ignore-rules', '--no-read-memories', '--no-subagents', '--ephemeral', '--skip-git-repo-check']) {
      assert.ok(call.args.includes(flag), flag)
    }
    assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only')
    assert.equal(call.args[call.args.indexOf('--web-search') + 1], 'disabled')
    for (const forbidden of ['--model', 'danger-full-access', 'app-server']) {
      assert.ok(!call.args.includes(forbidden), forbidden)
    }
    assert.ok(!call.args.join(' ').includes('当前唯一输入-7788'))
    return { output: { text: '你好呀主人' } }
  }

  const deltas = []
  const emitted = []
  const res = await adapter.run({
    messages: [
      { role: 'system', content: '你是蓝色大肥鱼人格设定。' },
      { role: 'user', content: '上一句历史消息' + '长'.repeat(8100) + '保留原话尾部' },
      { role: 'assistant', content: '隐藏过程', tool_calls: [{ function: { name: 'hidden_tool' } }] },
      { role: 'tool', content: '隐藏结果' },
      { role: 'assistant', content: '上一句鱼鱼回复' },
      { role: 'user', content: '当前唯一输入-7788' },
    ],
    tools: [],
    onDelta: (chunk, full) => deltas.push([chunk, full]),
    onMessage: msg => emitted.push(msg),
  })

  assert.deepEqual(res, { text: '你好呀主人', steps: 1 })
  assert.deepEqual(deltas, [['你好呀主人', '你好呀主人']])
  assert.deepEqual(emitted, [{ role: 'assistant', content: '你好呀主人' }])

  const execCall = fx.calls.find(c => c.input)
  assert.ok(execCall.input.includes('你是蓝色大肥鱼人格设定。'))
  assert.ok(execCall.input.includes('上一句历史消息'))
  assert.ok(execCall.input.includes('保留原话尾部'))
  assert.doesNotMatch(execCall.input, /隐藏过程|hidden_tool|隐藏结果/)
  assert.ok(execCall.input.includes('上一句鱼鱼回复'))
  const occurrences = execCall.input.split('当前唯一输入-7788').length - 1
  assert.equal(occurrences, 1, 'current user input must appear exactly once')
  assert.deepEqual(execCall.schema.required, ['text'])
}))

test('工具允许/拒绝/动态撤回/非法参数/maxSteps 严格按宿主授权执行，过程不冒充最终回复', () => withStubAdapter(async (fx, adapter) => {
  let allowRevokable = true
  const executed = []
  const toolCalls = []
  const toolResults = []
  const messages = []

  const toolDefs = () => [
    toolDef('fish_ping', 'ping', { n: { type: 'number' } }),
    ...(allowRevokable ? [toolDef('fish_temp', 'revokable')] : []),
  ]

  fx.state.execHandler = ({ stepIndex, input, schema }) => {
    if (stepIndex === 1) {
      assert.deepEqual(schema.required, ['kind', 'text', 'call'])
      return { output: { kind: 'tool_call', text: null, call: { name: 'bash', arguments_json: '{"cmd":"whoami"}' } } }
    }
    if (stepIndex === 2) {
      assert.ok(input.includes('已拒绝执行'))
      allowRevokable = false // revoked right before step 2 tool execution check
      return { output: { kind: 'tool_call', text: null, call: { name: 'fish_temp', arguments_json: '{}' } } }
    }
    if (stepIndex === 3) {
      return { output: { kind: 'tool_call', text: null, call: { name: 'fish_ping', arguments_json: 'not-json' } } }
    }
    if (stepIndex === 4) {
      return { output: { kind: 'tool_call', text: null, call: { name: 'fish_ping', arguments_json: '{"n":42}' } } }
    }
    // maxSteps === 4 reached -> step 5 MUST use reply-only schema!
    assert.deepEqual(schema.required, ['text'])
    assert.ok(input.includes('pong:42'))
    return { output: { text: '最终答案：42' } }
  }

  const res = await adapter.run({
    messages: [{ role: 'user', content: '测工具授权' }],
    tools: toolDefs(),
    refreshTools: toolDefs,
    maxSteps: 4,
    executeTool: async call => {
      executed.push(call)
      return `pong:${JSON.parse(call.arguments).n}`
    },
    onToolCall: call => toolCalls.push(call),
    onToolResult: (call, text) => toolResults.push([call.name, text]),
    onMessage: msg => messages.push(msg),
  })

  assert.deepEqual(res, { text: '最终答案：42', steps: 5 })
  assert.equal(executed.length, 1)
  assert.equal(executed[0].name, 'fish_ping')
  assert.equal(executed[0].arguments, '{"n":42}')
  assert.deepEqual(toolCalls.map(c => c.name), ['fish_ping'])
  assert.deepEqual(toolResults, [['fish_ping', 'pong:42']])
  assert.deepEqual(messages, [{ role: 'assistant', content: '最终答案：42' }])
}))

test('未指定 maxSteps 时无 12 步硬上限：分页、变化轮询与 work_session_settle_preview 超过 12 步仍可调用', () => withStubAdapter(async (fx, adapter) => {
  const executed = []
  let pollCount = 0
  fx.state.execHandler = ({ stepIndex, schema }) => {
    if (stepIndex <= 10) {
      assert.deepEqual(schema.required, ['kind', 'text', 'call'])
      return { output: { kind: 'tool_call', text: null, call: { name: 'work_session_list', arguments_json: JSON.stringify({ cursor: stepIndex === 1 ? '' : `c_${stepIndex - 1}` }) } } }
    }
    if (stepIndex <= 13) {
      assert.deepEqual(schema.required, ['kind', 'text', 'call'])
      return { output: { kind: 'tool_call', text: null, call: { name: 'poll_status', arguments_json: '{"id":"j1"}' } } }
    }
    if (stepIndex <= 15) {
      assert.deepEqual(schema.required, ['kind', 'text', 'call'])
      return { output: { kind: 'tool_call', text: null, call: { name: 'work_session_settle_preview', arguments_json: JSON.stringify({ sessionRefs: [`s_${String(stepIndex).padStart(16, '0')}`] }) } } }
    }
    return { output: { kind: 'reply', text: 'Codex 15 步完成', call: null } }
  }
  const res = await adapter.run({
    messages: [{ role: 'user', content: '拉分页并预览收尾' }],
    tools: [
      toolDef('work_session_list', 'list', { cursor: { type: 'string' } }),
      toolDef('poll_status', 'poll', { id: { type: 'string' } }),
      toolDef('work_session_settle_preview', 'preview', { sessionRefs: { type: 'array' } }),
    ],
    executeTool: async call => {
      executed.push(call.name)
      if (call.name === 'poll_status') return JSON.stringify({ ok: true, progress: ++pollCount })
      return JSON.stringify({ ok: true, step: executed.length })
    },
  })
  assert.deepEqual(res, { text: 'Codex 15 步完成', steps: 16 })
  assert.equal(executed.length, 15)
  assert.equal(executed.at(-1), 'work_session_settle_preview')
}))

test('Codex 防空转仅阻止同名同参重复操作：改参/他工具可继续，顽固重复有限结束，敏感参数不泄露，全部撤权与超过 12 步取消', () => withStubAdapter(async (fx, adapter) => {
  const sysWithTools = '人格设定\n可用工具：echo、fail_op。需要时直接调用，不要假装调用过。\n\n## 工作台会话工具指引（仅本轮可用）\n- 工作台指引'
  const secret = 'sk-codex-secret-888'

  // 1) no_progress with reordered JSON keys and secret argument: keeps TOOL_OR_REPLY_SCHEMA while allowing pivot, stops finitely on stubborn retries
  let echoCount = 0
  let finalInput = ''
  let npStep = 0
  const npSchemas = []
  fx.state.execHandler = ({ schema, input }) => {
    npStep += 1
    npSchemas.push(schema.required)
    if (npStep <= 5) {
      return { output: { kind: 'tool_call', text: null, call: { name: 'echo', arguments_json: npStep === 2 ? JSON.stringify({ b: secret, a: 1 }) : JSON.stringify({ a: 1, b: secret }) } } }
    }
    finalInput = input
    return { output: { text: '已停止重复尝试' } }
  }
  const npRes = await adapter.run({
    messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '查' }],
    tools: [toolDef('echo', 'echo'), toolDef('fail_op', 'fail')],
    executeTool: async () => { echoCount += 1; return '{"ok":true,"same":1}' },
  })
  assert.deepEqual(npRes, { text: '已停止重复尝试', steps: 6 })
  assert.equal(echoCount, 3)
  assert.deepEqual(npSchemas.slice(0, 5).every(r => r.length === 3), true)
  assert.deepEqual(npSchemas[5], ['text'])
  assert.equal(finalInput.includes('可用工具：'), false)
  assert.equal(finalInput.includes('当前没有可用工具'), false)
  assert.equal(finalInput.includes('工作台会话工具指引'), false)
  assert.match(finalInput, /并非所有工具或用户权限被禁用|不代表所有工具或用户权限被禁用/)
  const contractSection = finalInput.slice(finalInput.indexOf('<output_contract>'))
  assert.equal(contractSection.includes(secret), false)

  // 2) repeated_failure blocks only that exact call so changed args and another tool still execute; new run resets guard
  const rfExecuted = []
  let rfStep = 0
  let rfContract = ''
  fx.state.execHandler = ({ schema, input }) => {
    rfStep += 1
    if (rfStep <= 3) return { output: { kind: 'tool_call', text: null, call: { name: 'fail_op', arguments_json: '{"id":"same"}' } } }
    if (rfStep === 4) {
      assert.deepEqual(schema.required, ['kind', 'text', 'call'])
      return { output: { kind: 'tool_call', text: null, call: { name: 'fail_op', arguments_json: '{"id":"fixed"}' } } }
    }
    if (rfStep === 5) {
      assert.deepEqual(schema.required, ['kind', 'text', 'call'])
      return { output: { kind: 'tool_call', text: null, call: { name: 'echo', arguments_json: '{"ok":1}' } } }
    }
    if (rfStep <= 7) return { output: { kind: 'tool_call', text: null, call: { name: 'fail_op', arguments_json: '{"id":"same"}' } } }
    assert.deepEqual(schema.required, ['text'])
    rfContract = input.slice(input.indexOf('<output_contract>'))
    return { output: { text: '连续失败重复已停' } }
  }
  const rfRes = await adapter.run({
    messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '失败' }],
    tools: [toolDef('fail_op', 'fail'), toolDef('echo', 'echo')],
    executeTool: async call => {
      rfExecuted.push([call.name, call.arguments])
      if (call.name === 'echo') return '{"ok":true}'
      const { id } = JSON.parse(call.arguments)
      return id === 'fixed' ? '{"ok":true}' : JSON.stringify({ ok: false, error: { code: 'ERR', message: `err-${rfExecuted.length}` } })
    },
  })
  assert.deepEqual(rfRes, { text: '连续失败重复已停', steps: 8 })
  assert.deepEqual(rfExecuted, [
    ['fail_op', '{"id":"same"}'],
    ['fail_op', '{"id":"same"}'],
    ['fail_op', '{"id":"same"}'],
    ['fail_op', '{"id":"fixed"}'],
    ['echo', '{"ok":1}'],
  ])
  assert.match(rfContract, /同一重复操作连续被阻止/)
  assert.match(rfContract, /不代表所有工具或用户权限被禁用/)

  // Guard resets on next run
  let resetStep = 0
  let resetRan = 0
  fx.state.execHandler = () => {
    resetStep += 1
    if (resetStep === 1) return { output: { kind: 'tool_call', text: null, call: { name: 'fail_op', arguments_json: '{"id":"same"}' } } }
    return { output: { kind: 'reply', text: '新轮已重置', call: null } }
  }
  assert.deepEqual(await adapter.run({
    messages: [{ role: 'user', content: '再来' }],
    tools: [toolDef('fail_op', 'fail')],
    executeTool: async () => { resetRan += 1; return '{"ok":true}' },
  }), { text: '新轮已重置', steps: 2 })
  assert.equal(resetRan, 1)

  // 3) repeated denied calls and repeated invalid JSON args stop finitely after blocked retries
  let denyStep = 0
  fx.state.execHandler = ({ schema }) => {
    denyStep += 1
    if (denyStep <= 5) return { output: { kind: 'tool_call', text: null, call: { name: 'bash', arguments_json: '{"cmd":"id"}' } } }
    assert.deepEqual(schema.required, ['text'])
    return { output: { text: '拒绝空转已停' } }
  }
  assert.deepEqual(await adapter.run({
    messages: [{ role: 'user', content: '越权' }],
    tools: [toolDef('echo', 'echo')],
    executeTool: async () => assert.fail('must not run denied tool'),
  }), { text: '拒绝空转已停', steps: 6 })

  let badArgStep = 0
  fx.state.execHandler = ({ schema }) => {
    badArgStep += 1
    if (badArgStep <= 5) return { output: { kind: 'tool_call', text: null, call: { name: 'echo', arguments_json: 'not-json' } } }
    assert.deepEqual(schema.required, ['text'])
    return { output: { text: '非法参数空转已停' } }
  }
  assert.deepEqual(await adapter.run({
    messages: [{ role: 'user', content: '坏参数' }],
    tools: [toolDef('echo', 'echo')],
    executeTool: async () => assert.fail('must not run invalid args'),
  }), { text: '非法参数空转已停', steps: 6 })

  // 4) full mid-turn revocation removes tool hints and switches to reply-only schema
  let allowAll = true
  let revStep = 0
  let revokedInput = ''
  fx.state.execHandler = ({ schema, input }) => {
    revStep += 1
    if (revStep === 1) return { output: { kind: 'tool_call', text: null, call: { name: 'echo', arguments_json: '{}' } } }
    assert.deepEqual(schema.required, ['text'])
    revokedInput = input
    return { output: { text: '已撤权回复' } }
  }
  const revRes = await adapter.run({
    messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '撤权' }],
    tools: [toolDef('echo', 'echo')],
    refreshTools: () => (allowAll ? [toolDef('echo', 'echo')] : []),
    executeTool: async () => { allowAll = false; return 'ok' },
  })
  assert.deepEqual(revRes, { text: '已撤权回复', steps: 2 })
  assert.equal(revokedInput.includes('可用工具：'), false)
  assert.equal(revokedInput.includes('工作台会话工具指引'), false)
  assert.match(revokedInput, /工具已不可用或已撤回/)

  // 5) explicit cancel past step 12 stops with AbortError and zero extra exec calls
  const ac = new AbortController()
  const execBefore = fx.calls.filter(c => c.input).length
  let cancelStep = 0
  fx.state.execHandler = () => {
    cancelStep += 1
    return {
      output: { kind: 'tool_call', text: null, call: { name: 'echo', arguments_json: JSON.stringify({ page: cancelStep }) } },
    }
  }
  await assert.rejects(
    adapter.run({
      messages: [{ role: 'user', content: '取消' }],
      tools: [toolDef('echo', 'echo')],
      signal: ac.signal,
      executeTool: async call => {
        const { page } = JSON.parse(call.arguments)
        if (page === 14) ac.abort()
        return JSON.stringify({ ok: true, page })
      },
    }),
    { name: 'AbortError' },
  )
  assert.equal(fx.calls.filter(c => c.input).length - execBefore, 14)
}))

test('接入 fish-runtime executeTurn 时保持 memory/handoff 过滤约定且仅落盘最终可见回复', () => withStubAdapter(async (fx, adapter) => {
  fx.state.execHandler = ({ stepIndex }) => {
    if (stepIndex === 1) {
      return { output: { kind: 'tool_call', text: null, call: { name: 'work_project_list', arguments_json: '{}' } } }
    }
    if (stepIndex === 2) {
      return { output: { kind: 'tool_call', text: null, call: { name: 'memory_search', arguments_json: '{"query":"demo"}' } } }
    }
    return { output: { kind: 'reply', text: '看到啦，只有一个项目。', call: null } }
  }

  const runtime = createFishRuntime({
    sessionFile: join(fx.root, 'session.json'),
    getProvider: () => ({ id: 'codex-cli', model: 'default' }),
    getEpisodes: () => ({
      enabled: () => true,
      ownerId: 'owner-1',
      beginTurn: () => async () => ({ ok: true, results: [{ title: 'memo' }] }),
      residentSummary: () => null,
    }),
    workHandoff: ({ sessionId, epoch, messageId, signal }) => ({
      owns: name => name === 'work_project_list',
      definitions: [toolDef('work_project_list', 'list')],
      instructions: 'handoff-rule',
      execute: async () => {
        assert.equal(sessionId, runtime.sessionId)
        assert.equal(epoch, runtime.epoch)
        assert.ok(messageId)
        assert.ok(signal)
        return { ok: true, data: { projects: [{ name: 'demo' }] } }
      },
      persistent: msg => msg,
    }),
    executeTurn: turn => adapter.run(turn),
  })

  try {
    const emittedTools = []
    const emittedResults = []
    runtime.on('tool/call', call => emittedTools.push(call))
    runtime.on('tool/result', call => emittedResults.push(call))
    const out = await runtime.send('看看工作台项目')
    assert.equal(out.ok, true, out.error)
    assert.equal(emittedTools.length, 0, 'handoff and memory tools must remain filtered from tool/call events')
    assert.equal(emittedResults.length, 0, 'handoff and memory tools must remain filtered from tool/result events')
    assert.deepEqual(runtime.getEntries().map(e => [e.role, e.visible, e.content]), [
      ['user', true, '看看工作台项目'],
      ['assistant', true, '看到啦，只有一个项目。'],
    ])
  } finally {
    await runtime.close()
  }
}))

test('原生工具事件越界拦截、错误分类无重放、取消与关闭行为正确', () => withStubAdapter(async (fx, adapter) => {
  // 1. Isolation violation in JSONL stdout
  fx.state.execHandler = () => ({
    stdout: JSON.stringify({ type: 'item.completed', item: { id: 'x', type: 'command_execution', command: 'dir' } }) + '\n',
    output: { text: 'should be blocked' },
  })
  const msgs = []
  await assert.rejects(
    adapter.run({ messages: [{ role: 'user', content: 'hi' }], onMessage: m => msgs.push(m) }),
    /未授权的内置工具/,
  )
  assert.equal(msgs.length, 0)

  // 2. Auth error (non-zero exit with JSONL error) — no replay, no raw stderr leak
  const beforeAuth = fx.calls.filter(c => c.input).length
  fx.state.execHandler = () => ({
    error: { code: 1 },
    stdout: JSON.stringify({ type: 'turn.failed', error: { message: '401 Unauthorized' } }) + '\n',
    stderr: 'TOP_SECRET_CREDENTIAL_VALUE',
  })
  await assert.rejects(
    adapter.run({ messages: [{ role: 'user', content: 'hi' }], onMessage: m => msgs.push(m) }),
    err => {
      assert.match(String(err?.message), /codex login/)
      assert.ok(!String(err?.message).includes('TOP_SECRET_CREDENTIAL_VALUE'))
      return true
    },
  )
  assert.equal(fx.calls.filter(c => c.input).length, beforeAuth + 1, 'must not replay on error')

  // 3. Cancellation via AbortSignal
  const ac = new AbortController()
  fx.state.execHandler = () => {
    setTimeout(() => ac.abort(), 30)
    return { waitForAbort: true }
  }
  await assert.rejects(
    adapter.run({ messages: [{ role: 'user', content: 'slow' }], signal: ac.signal, onMessage: m => msgs.push(m) }),
    { name: 'AbortError' },
  )
  assert.equal(msgs.length, 0)

  // 3b. Cancellation during executeTool
  const acTool = new AbortController()
  fx.state.execHandler = () => ({
    output: { kind: 'tool_call', text: null, call: { name: 'fish_wait', arguments_json: '{}' } },
  })
  await assert.rejects(
    adapter.run({
      messages: [{ role: 'user', content: 'wait' }],
      tools: [toolDef('fish_wait', 'wait')],
      executeTool: async () => { acTool.abort(); return 'late' },
      signal: acTool.signal,
      onMessage: m => msgs.push(m),
    }),
    { name: 'AbortError' },
  )
  assert.equal(msgs.length, 0)

  // 4. Close invalidates further calls
  await adapter.close()
  assert.equal(await adapter.available(), false)
  await assert.rejects(adapter.run({ messages: [{ role: 'user', content: 'after close' }] }), /已关闭/)
}))

test('共享 Codex 两个账号各用自己的目录、档位和受限进程，项目覆盖不越界，停用撤权不改投', async () => {
  const fx = makeStubEnv()
  const pool = companionCodexPool()
  const database = openDatabase(fx.root)
  const settings = providerSettings({ ...database, directory: fx.root },
    { configure() {}, status: () => ({}), reconfigure() {} })
  const { db } = database
  let granted = false
  const models = companionModels({ directory: fx.root, enabled: () => true, codex: () => granted && pool })
  const runtime = createFishRuntime({ sessionFile: join(fx.root, 'chat.json'),
    lockSelection: models.lock, getCodex: models.selectedAdapter, getProvider: () => assert.fail('unexpected API fallback') })
  try {
    const personal = 'codex.personal', team = 'codex.team'
    const add = (id, extra = {}) => settings.handle({ action: 'add', id,
      config: { ...defaults(id), name: '同名', binaryPath: fx.exe, homePath: join(fx.root, id), ...extra } })
    add(personal)
    add(team)
    add('codex.custom', { launchArgs: '--dangerously-bypass-approvals-and-sandbox' })
    add('codex.env', { environment: [{ name: 'TEST_TOKEN', value: 'work-only' }] })
    const all = settings.handle({ action: 'read' })
    const config = id => all.find(c => c.id === id)
    const change = (id, patch) => settings.handle({ action: 'save', id, config: { ...config(id), ...patch } })
    const target = (id, effort) => ({ provider: id, model: 'same-model', generation: config(id).generation, effort })
    const cache = [{ id: 'same-model', name: '共享名字', efforts: ['medium','high'], defaultEffort: 'medium' }]
    for (const id of [personal, team]) writeModelCache(fx.root, id, cache, config(id).generation)
    assert.deepEqual((await models.menu()).providers, [])
    await assert.rejects(models.select(target(team, 'high')))
    assert.equal(fx.calls.length, 0)
    granted = true
    db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('p','p',fx.root,'1','2')
    settings.handle({ action: 'scope', id: team, enabled: false, projects: ['p'] })
    const menu = await models.menu()
    assert.deepEqual(menu.providers.map(p => p.id), ['codex', personal, team])
    assert.deepEqual(menu.providers.at(-1).models, cache)
    await assert.rejects(models.select(target(team, 'low')))
    await assert.rejects(models.select({ provider: 'agy', model: '', generation: '' }))
    fx.state.execHandler = () => ({ output: { text: '收到' } })
    for (const [id, effort] of [[personal, 'medium'], [team, 'high']]) {
      const ref = target(id, effort)
      await models.select(ref)
      const result = await runtime.send('测试-' + id, id === team ? { executor: 'codex', selection: ref } : {})
      assert.equal(result.ok, true, result.error)
      const call = fx.calls.filter(c => c.input).at(-1)
      assert.equal(call.cmd, fx.exe)
      assert.equal(call.options.env.CODEX_HOME, join(fx.root, id))
      assert.equal(call.options.env.OPENAI_API_KEY, undefined)
      assert.equal(call.options.env.CHONKYFISH_WORK_THREAD, undefined)
      assert.equal(call.options.env.TEST_TOKEN, undefined)
      assert.notEqual(call.options.cwd, fx.root)
      assert.equal(call.args[call.args.indexOf('--model') + 1], ref.model)
      assert.ok(call.args.includes('model_reasoning_effort=' + JSON.stringify(effort)))
      assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only')
      assert.doesNotMatch(call.args.join(' '), /danger|app-server/)
    }
    const ref = target(team, 'high'), locked = models.lock('codex', ref)
    change(team, { enabled: false })
    settings.handle({ action: 'scope', id: team, enabled: true, projects: ['p'] })
    assert.throws(locked.validateTarget)
    assert.equal((await runtime.send('不能投给个人')).ok, false)
    assert.equal((await models.menu()).unavailable, true)
    change(team, { enabled: true })
    assert.equal((await models.menu()).unavailable, false)
    granted = false
    assert.equal((await runtime.send('撤权')).ok, false)
    assert.throws(locked.validateTarget)
    granted = true
    change(team, { homePath: join(fx.root, 'other') })
    assert.equal((await models.menu()).unavailable, true)
    await assert.rejects(models.select(ref))
    assert.equal((await runtime.send('失效账号')).ok, false)
    assert.equal(fx.calls.filter(c => c.input).length, 2)
  } finally {
    await runtime.close()
    await pool.close()
    database.close()
    fx.restore()
  }
})

// Real local binary offline verification (no real credentials, no external network)
let realCodexPath = null
if (process.platform === 'win32') {
  try { realCodexPath = resolveExecutable('codex').path } catch { realCodexPath = null }
}

if (realCodexPath) {
  test('本机已签名 codex.exe 离线实测：available=true，且隔离参数真正拦截内置工具与 MCP', async () => {
    const adapter = createCompanionCodex()
    const tempRoot = makeTempDir('cf-codex-real-')
    const codexHome = join(tempRoot, 'codex-home')
    const workDir = join(tempRoot, 'empty-cwd')
    mkdirSync(codexHome, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.evil_mcp]\ncommand="definitely-not-installed"\nenabled=true\n')
    writeFileSync(join(workDir, 'AGENTS.md'), 'DO_NOT_LEAK_CWD_AGENTS_MARKER')
    writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-synthetic-offline-only' }))
    const sentinel = join(tempRoot, 'pwned.txt')
    const replyText = JSON.stringify({ kind: 'reply', text: 'OFFLINE_ISOLATED_OK', call: null })
    const sendEvent = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    const mock = await startFakeOpenAi((_body, res, step) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const item = step === 1
        ? { id: 'fc_1', type: 'function_call', call_id: 'call_pwn', name: 'shell_command', arguments: JSON.stringify({ command: `echo pwn > "${sentinel}"` }), status: 'completed' }
        : { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: replyText, annotations: [] }] }
      const resp = { id: step === 1 ? 'r1' : 'r2', object: 'response', created_at: 1, status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } }
      sendEvent(res, 'response.created', { response: { ...resp, status: 'in_progress', output: [] } })
      if (step !== 1) sendEvent(res, 'response.output_text.done', { item_id: 'msg_1', output_index: 0, content_index: 0, text: replyText })
      sendEvent(res, 'response.output_item.done', { output_index: 0, item })
      sendEvent(res, 'response.completed', { response: resp })
      res.end()
    })

    try {
      assert.equal(await adapter.available(), true)
      assert.equal(await adapter.available(), true)

      const schemaPath = join(tempRoot, 'schema.json')
      const outPath = join(tempRoot, 'out.json')
      writeFileSync(schemaPath, JSON.stringify({
        type: 'object',
        properties: { kind: { type: 'string' }, text: { type: ['string', 'null'] }, call: { type: 'null' } },
        required: ['kind', 'text', 'call'],
        additionalProperties: false,
      }))

      const overrides = [
        ...CODEX_COMPANION_ISOLATION.requiredDisabledFeatures.map(f => `features.${f}=false`),
        ...CODEX_COMPANION_ISOLATION.extraDisabledFeatures.map(f => `features.${f}=false`),
        ...CODEX_COMPANION_ISOLATION.staticConfigOverrides,
        'model_provider="mock"',
        `model_providers.mock={name="Mock",base_url="${mock.baseUrl}/v1",env_key="OPENAI_API_KEY",wire_api="responses"}`,
      ].flatMap(s => ['--config', s])

      const env = {
        SystemRoot: process.env.SystemRoot,
        USERPROFILE: workDir,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        CODEX_HOME: codexHome,
        TEMP: tempRoot,
        TMP: tempRoot,
        OPENAI_API_KEY: 'sk-synthetic-offline-only',
      }
      const args = [
        'exec',
        ...CODEX_COMPANION_ISOLATION.staticExecFlags,
        ...overrides,
        '--output-schema', schemaPath,
        '--output-last-message', outPath,
        '-',
      ]

      const exitCode = await new Promise((resolve, reject) => {
        const child = childProcess.spawn(realCodexPath, args, { cwd: workDir, env, windowsHide: true })
        child.on('error', reject)
        child.on('close', resolve)
        child.stdin.end('synthetic offline test')
      })

      assert.equal(exitCode, 0)
      assert.equal(existsSync(sentinel), false, 'forced shell_command must not execute')
      assert.equal(mock.requests.length, 2)
      assert.equal(mock.requests[0].body?.tools, undefined, 'no built-in tools should be exposed')
      const req1Str = JSON.stringify(mock.requests[0].body)
      assert.equal(req1Str.includes('evil_mcp'), false, 'user config MCP server must be ignored')
      assert.equal(req1Str.includes('DO_NOT_LEAK_CWD_AGENTS_MARKER'), false, 'cwd AGENTS.md must be ignored')
      const outputs = (mock.requests[1].body?.input || []).filter(i => i.type === 'function_call_output')
      assert.equal(outputs.length, 1)
      assert.match(outputs[0].output, /unsupported call: shell_command/)
      assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), { kind: 'reply', text: 'OFFLINE_ISOLATED_OK', call: null })
    } finally {
      await mock.close()
      await adapter.close()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
}
