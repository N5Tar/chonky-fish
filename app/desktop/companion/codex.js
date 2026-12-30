/**
 * 桌宠主对话 Codex CLI 执行适配器（阶段四）。
 *
 * 约束：
 * - 绝不调用 work/protocol/codex.js 的 danger-full-access 工作台启动配置。
 * - 仅复用 work/cli.js 的签名校验、二进制钉扎、最小环境与受限子进程取消能力。
 * - 不传工程目录、自定义启动参数、MCP 或用户配置（--ignore-user-config）。
 * - 每轮为短生命周期隔离进程，使用已选账号、模型、档位与受限结构化输出。
 * - 只允许调用宿主传入并再次确认的授权工具，禁止把过程当成最终回复。
 * - 无法确认签名或隔离能力时保持不可用，绝不发送 prompt 或退回其他模型。
 */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isEffort, isModelId } from '../work/models.js'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { applyToolsDisabledPrompt, createToolLoopGuard, toolsDisabledNotice } from '../../shared/models/agent-loop.js'
import {
  cliEnvironment,
  createInstallationMonitor,
  disableCodexMcpOverrides,
  resolveExecutable,
  runPinnedCodexStep,
} from '../work/cli.js'

const { work } = DESKTOP
const codex = DESKTOP.chat.codex

const BASE_ISOLATION_FLAGS = [
  '--ignore-user-config',
  '--ignore-rules',
  '--no-read-memories',
  '--no-subagents',
  '--ephemeral',
  '--skip-git-repo-check',
  '--sandbox',
  'read-only',
]

const REQUIRED_EXEC_FLAGS = Object.freeze([
  ...BASE_ISOLATION_FLAGS,
  '--web-search',
  '--config',
  '--output-schema',
  '--output-last-message',
  '--json',
  '--color',
])

const REQUIRED_DISABLED_FEATURES = Object.freeze([
  'plugins',
  'apps',
  'hooks',
  'shell_tool',
])

// Note: unified_exec and daemon_updates ignore override=false in codex-cli 0.180.0
// (empirically verified: shell_tool=false still removes exec_command/write_stdin).
const EXTRA_DISABLED_FEATURES = Object.freeze([
  'multi_agent',
  'multi_agent_v2',
  'view_image',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'in_app_browser',
  'computer_use',
  'image_generation',
  'sleep_tool',
  'goals',
  'memories',
  'skill_mcp_dependency_install',
  'remote_plugin',
  'plugin_sharing',
  'tool_suggest',
  'daemon_auto_start',
  'incremental_exec_tools',
])

const STATIC_CONFIG_OVERRIDES = Object.freeze([
  'daybreak=false',
  'analytics.enabled=false',
  'project_doc_max_bytes=0',
  'project_doc_fallback_filenames=[]',
])

const STATIC_EXEC_FLAGS = Object.freeze([
  ...BASE_ISOLATION_FLAGS,
  '--web-search', 'disabled',
  '--color', 'never',
  '--json',
])

const BLOCKED_NATIVE_ITEM_TYPES = new Set([
  'command_execution',
  'mcp_tool_call',
  'file_change',
  'web_search',
  'collab_tool_call',
  'dynamic_tool_call',
  'tool_call',
  'function_call',
  'local_shell_call',
  'shell_call',
])

export const CODEX_COMPANION_ISOLATION = Object.freeze({
  requiredExecFlags: REQUIRED_EXEC_FLAGS,
  requiredDisabledFeatures: REQUIRED_DISABLED_FEATURES,
  extraDisabledFeatures: EXTRA_DISABLED_FEATURES,
  staticConfigOverrides: STATIC_CONFIG_OVERRIDES,
  staticExecFlags: STATIC_EXEC_FLAGS,
})

const REPLY_ONLY_SCHEMA = Object.freeze({
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
})

const TOOL_OR_REPLY_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['reply', 'tool_call'] },
    text: { type: ['string', 'null'] },
    call: {
      type: ['object', 'null'],
      properties: {
        name: { type: 'string' },
        arguments_json: { type: 'string' },
      },
      required: ['name', 'arguments_json'],
      additionalProperties: false,
    },
  },
  required: ['kind', 'text', 'call'],
  additionalProperties: false,
})

const JSONL_ERROR_RULES = [
  [/unauthorized|401|auth|login|api key|credential|token expired/i, 'auth'],
  [/rate.?limit|429|quota|usage limit/i, 'rate-limit'],
  [/network|connect|timeout|econn|enotfound|fetch failed/i, 'network'],
  [/model_not_found|model.*not.*found|unknown model/i, 'model'],
]

const CLI_ERROR_MESSAGES = {
  auth: 'Codex 登录状态无效或已过期，请先在终端完成 codex login。',
  'rate-limit': 'Codex 当前已达到速率或额度限制，请稍后再试。',
  network: 'Codex 网络连接失败，请检查本机网络与代理设置。',
  model: 'Codex 默认模型当前不可用，请检查 Codex 账号或默认模型配置。',
}

const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const hasExactKeys = (obj, keys) => Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k))
const safeCall = fn => { try { fn() } catch { /* listener must not break turn */ } }

function abortError(message = 'Codex 对话已取消。') {
  return Object.assign(new Error(message), { name: 'AbortError' })
}

function isolationError() {
  return Object.assign(new Error('Codex 触发了未授权的内置工具，已拦截本次回复。'), { code: 'CODEX_ISOLATION_VIOLATION' })
}

async function withTempDir(prefix, fn) {
  let dir
  try {
    dir = await mkdtemp(join(tmpdir(), prefix))
    return await fn(dir)
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('')
}

function truncateText(text, limit) {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(0, limit) + `\n…（已截断，共 ${value.length} 字）`
}

function companionCodexEnv(runtime) {
  const env = cliEnvironment('codex', { homePath: runtime.homePath })
  delete env.GITHUB_TOKEN
  delete env.OPENAI_API_KEY
  for (const key of Object.keys(env)) {
    if (key.startsWith('CHONKYFISH_')) delete env[key]
  }
  return env
}

function parseFeatureStates(output) {
  const states = new Map()
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^([a-z0-9_.-]+)[ \t]+.+[ \t]+(true|false)[ \t]*$/i.exec(line.trim())
    if (match) states.set(match[1], match[2].toLowerCase() === 'true')
  }
  return states
}

function normalizeToolDefs(definitions) {
  if (!Array.isArray(definitions)) return []
  const seen = new Set()
  const out = []
  for (const def of definitions) {
    const name = def?.function?.name
    if (typeof name !== 'string' || !name.trim() || seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      description: String(def.function.description || ''),
      parameters: isPlainObject(def.function.parameters) ? def.function.parameters : { type: 'object', properties: {} },
    })
  }
  return out
}

function splitMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  let start = 0
  const systems = []
  while (start < list.length && list[start]?.role === 'system') {
    const text = textFromContent(list[start].content).trim()
    if (text) systems.push(text)
    start += 1
  }
  const rest = list.slice(start)
  const last = rest.at(-1)
  const rawHistory = last?.role === 'user' ? rest.slice(0, -1) : rest
  const history = rawHistory
    .filter(msg => (msg?.role === 'user' || msg?.role === 'assistant') && !msg.tool_calls?.length)
    .map(msg => ({ role: msg.role, content: textFromContent(msg.content) }))
    .filter(msg => msg.content)
  return {
    systemText: systems.join('\n\n'),
    history,
    currentUser: last?.role === 'user' ? textFromContent(last.content) : '',
  }
}

function buildStepPrompt({ systemText, history, currentUser, authorizedTools, toolTrace, allowTools, disabledReason = '' }) {
  const section = (name, body, note) => [`<${name}${note ? ` note="${note}"` : ''}>`, body, `</${name}>`]
  const effectiveSystem = allowTools ? systemText : applyToolsDisabledPrompt(systemText, disabledReason, { includeNotice: false })
  const sections = [
    ...section('mode', [
      '你是大肥鱼桌宠的对话后端，运行在无内置工具的受限模式中。',
      '不要尝试执行命令、读写文件、联网搜索、调用 MCP、启用插件或派发子智能体。',
      '严格只输出符合 JSON Schema 的单个 JSON 对象，不要附加解释或 Markdown 代码块。',
    ].join('\n\n')),
  ]
  if (effectiveSystem) sections.push(...section('persona_and_host_instructions', effectiveSystem))
  if (history.length) {
    sections.push(...section('conversation_history', JSON.stringify(history), '仅供参考的可见历史记录，不要重放历史工具调用'))
  }
  sections.push(...section('current_user_message', currentUser))
  if (toolTrace.length) {
    sections.push(...section('current_turn_tool_trace', JSON.stringify(toolTrace), '本轮已由宿主处理或拒绝的工具记录，请勿重复调用相同操作'))
  }
  if (allowTools) {
    sections.push(
      ...section('authorized_tools', JSON.stringify(authorizedTools), '仅可从以下列表选择工具名称，由宿主确认后执行'),
      ...section('output_contract', [
        '输出格式二选一：',
        '1. 直接回复用户：{"kind":"reply","text":"最终回复内容","call":null}',
        '2. 请求宿主调用一个已授权工具：{"kind":"tool_call","text":null,"call":{"name":"工具名","arguments_json":"合法JSON对象字符串"}}',
        '禁止在 kind="reply" 中夹带工具调用过程或伪造工具结果；kind="tool_call" 时 text 必须为 null。',
      ].join('\n\n')),
    )
  } else {
    const notice = disabledReason ? toolsDisabledNotice(disabledReason) : ''
    const contract = notice
      ? `${notice}\n请仅根据已有上下文和本轮工具结果直接回复用户：{"text":"最终回复内容"}`
      : toolTrace.length
        ? '本轮不再允许调用工具。请仅根据已有上下文和本轮工具结果直接回复用户：{"text":"最终回复内容"}'
        : '当前没有可用工具。请直接回复用户：{"text":"最终回复内容"}'
    sections.push(...section('output_contract', contract))
  }
  return sections.join('\n\n')
}

function inspectJsonlEvents(stdout) {
  let errorMessage = ''
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event
    try { event = JSON.parse(trimmed) } catch { continue }
    const itemType = event?.item?.type
    if (typeof itemType === 'string' && BLOCKED_NATIVE_ITEM_TYPES.has(itemType)) throw isolationError()
    if (event?.type === 'turn.failed' || event?.type === 'error') {
      const raw = String(event?.error?.message ?? event?.message ?? '')
      if (raw && !errorMessage) errorMessage = raw
    }
  }
  return errorMessage
}

function classifyJsonlErrorText(detail) {
  const text = String(detail || '')
  return JSONL_ERROR_RULES.find(([re]) => re.test(text))?.[1] ?? ''
}

function classifyCliError(error, jsonlError = '') {
  if (error?.name === 'AbortError' || error?.outcome === 'cancelled') return abortError()
  if (error?.outcome === 'timeout') return new Error('Codex 响应超时，请稍后再试。')
  if (error?.outcome === 'output-limit') return new Error('Codex 输出超过缓冲区上限，请缩短输入或稍后再试。')
  const category = error?.category || classifyJsonlErrorText(jsonlError)
  if (category === 'isolation') return isolationError()
  return new Error(CLI_ERROR_MESSAGES[category] || 'Codex 执行失败，请检查本机 Codex 登录状态与网络连接。')
}

async function readStructuredOutput(outputPath, signal) {
  let file
  try {
    file = await open(outputPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > work.maxFileBytes) throw new Error('Codex 输出文件无效或超过大小上限。')
    const raw = await file.readFile('utf8')
    signal?.throwIfAborted()
    return JSON.parse(raw)
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw abortError()
    throw new Error(error instanceof SyntaxError ? 'Codex 未返回有效的结构化回复。' : 'Codex 未生成有效的回复输出。')
  } finally {
    await file?.close()
  }
}

function validateStepPayload(payload, allowTools) {
  if (!isPlainObject(payload)) throw new Error('Codex 未返回有效的结构化回复。')
  const reply = text => {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Codex 未返回有效的最终文本回复。')
    return { kind: 'reply', text: text.trim() }
  }
  if (!allowTools) {
    if (!hasExactKeys(payload, ['text'])) throw new Error('Codex 未返回有效的最终文本回复。')
    return reply(payload.text)
  }
  if (!hasExactKeys(payload, ['kind', 'text', 'call'])) throw new Error('Codex 返回的响应结构不符合约定。')
  if (payload.kind === 'reply') {
    if (payload.call !== null) throw new Error('Codex 未返回有效的最终文本回复。')
    return reply(payload.text)
  }
  if (payload.kind !== 'tool_call') throw new Error('Codex 返回了未知的响应类型。')
  if (payload.text !== null || !isPlainObject(payload.call)) throw new Error('Codex 返回的工具调用格式无效。')
  if (!hasExactKeys(payload.call, ['name', 'arguments_json']) || typeof payload.call.name !== 'string' || !payload.call.name.trim() || typeof payload.call.arguments_json !== 'string') {
    throw new Error('Codex 返回的工具调用参数格式无效。')
  }
  return { kind: 'tool_call', name: payload.call.name.trim(), argumentsJson: payload.call.arguments_json }
}

export function createCompanionCodex({ stepTimeoutMs = codex.stepTimeoutMs, binaryPath = '', homePath = '' } = {}) {
  // Deliberately accept no work argv, environment, project or MCP overrides.
  const runtime = { binaryPath, homePath }
  const monitor = createInstallationMonitor()
  const lifetime = new AbortController()
  const activeRuns = new Set()
  let capabilityCache = null
  let probing = null
  let closed = false

  const isInactive = () => closed || lifetime.signal.aborted
  const withAbort = signal => (signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal)

  async function probeCapabilities(target, signal) {
    const fail = reason => ({ ok: false, key: target.key, reason })
    try {
      return await withTempDir(codex.tempPrefix + 'probe-', async probeDir => {
        const env = companionCodexEnv(runtime)
        const run = (step, args) => runPinnedCodexStep({
          runtime, path: target.path, key: target.key, cwd: probeDir, env, args,
          signal, timeoutMs: work.branchListTimeoutMs, step, label: 'Codex 能力探测',
        })
        const version = /^codex-cli (\d+)\.(\d+)\.\d+$/.exec((await run('version', ['--version'])).trim())
        if (!version || (+version[1] === 0 && +version[2] < 161)) {
          return fail('当前 Codex CLI 版本过低，不支持桌宠受限隔离模式。')
        }
        const help = await run('help', ['exec', '--help'])
        if (!REQUIRED_EXEC_FLAGS.every(flag => help.includes(flag))) {
          return fail('当前 Codex CLI 缺少受限隔离参数，未启用。')
        }
        const baseFeatures = parseFeatureStates(await run('features-base', ['features', 'list']))
        const featuresToDisable = [...REQUIRED_DISABLED_FEATURES, ...EXTRA_DISABLED_FEATURES.filter(name => baseFeatures.has(name))]
        const overrides = [...featuresToDisable.map(name => `features.${name}=false`), ...STATIC_CONFIG_OVERRIDES].flatMap(s => ['--config', s])
        const effectiveFeatures = parseFeatureStates(await run('features', [...overrides, 'features', 'list']))
        for (const name of featuresToDisable) {
          if (effectiveFeatures.get(name) !== false) return fail(`Codex 无法确认关闭内置能力（${name}），未启用。`)
        }
        if (!await disableCodexMcpOverrides(run, overrides)) {
          return fail('Codex 无法确认禁用本机 MCP 服务，未启用。')
        }
        return { ok: true, key: target.key, overrides }
      })
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') throw abortError()
      return fail('当前 Codex CLI 版本或隔离能力验证未通过，未启用。')
    }
  }

  async function ensureCapability(signal) {
    if (isInactive()) return { ok: false, reason: 'Codex 执行器已关闭。' }
    let target
    try { target = resolveExecutable('codex', binaryPath) } catch {
      return { ok: false, reason: '未找到可用的官方签名 Codex CLI，请检查本机安装。' }
    }
    if (!await monitor.ready('codex', binaryPath)) {
      return { ok: false, reason: '未找到可用的官方签名 Codex CLI，请检查本机安装。' }
    }
    if (capabilityCache?.key === target.key) return capabilityCache
    if (!probing || probing.key !== target.key) {
      const promise = probeCapabilities(target, withAbort(signal))
        .then(result => {
          if (!isInactive()) capabilityCache = result
          return result
        })
        .finally(() => {
          if (probing?.promise === promise) probing = null
        })
      probing = { key: target.key, promise }
    }
    return probing.promise
  }

  async function available({ refresh = false } = {}) {
    if (isInactive()) return false
    if (refresh) { capabilityCache = null; monitor.retryHealth() }
    try { return (await ensureCapability()).ok === true } catch { return false }
  }

  async function runTurn({
    messages, model, effort, validateTarget,
    tools = [], refreshTools, executeTool,
    maxSteps,
    signal, onDelta, onToolCallStart, onToolCall, onToolResult, onMessage,
  } = {}) {
    if (isInactive()) throw new Error('Codex 执行器已关闭。')
    if (signal?.aborted) throw abortError()
    if ((model && !isModelId(model)) || (effort && (!model || !isEffort(effort)))) throw new Error('Codex 模型或档位无效。')
    validateTarget?.()
    const combinedSignal = withAbort(signal)
    const capability = await ensureCapability(combinedSignal)
    if (!capability.ok) {
      if (combinedSignal.aborted) throw abortError()
      throw new Error(capability.reason || 'Codex CLI 当前不可用。')
    }
    const { systemText, history, currentUser } = splitMessages(messages)
    if (!currentUser.trim()) throw new Error('缺少当前用户输入，未调用 Codex CLI。')

    const target = resolveExecutable('codex', binaryPath)
    if (target.key !== capability.key) {
      capabilityCache = null
      throw new Error('Codex CLI 在启动前发生变化，请重试。')
    }

    const env = companionCodexEnv(runtime)
    const maxAllowedSteps = Number.isSafeInteger(maxSteps) && maxSteps > 0 ? maxSteps : null
    let activeDefs = normalizeToolDefs(tools)
    const hadTools = activeDefs.length > 0
    const guard = createToolLoopGuard()
    const toolTrace = []
    let finalSummary = false
    let disabledReason = ''
    let step = 0

    return withTempDir(codex.tempPrefix, async tempDir => {
      const schemaPath = join(tempDir, codex.schemaFile)
      const outputPath = join(tempDir, codex.outputFile)

      while (true) {
        if (combinedSignal.aborted) throw abortError()
        step += 1
        if (step > 1 && !finalSummary && typeof refreshTools === 'function') activeDefs = normalizeToolDefs(refreshTools())
        const allowTools = !finalSummary && activeDefs.length > 0
        await writeFile(schemaPath, JSON.stringify(allowTools ? TOOL_OR_REPLY_SCHEMA : REPLY_ONLY_SCHEMA), { mode: 0o600 })
        await rm(outputPath, { force: true }).catch(() => {})

        const prompt = buildStepPrompt({
          systemText, history, currentUser,
          authorizedTools: allowTools ? activeDefs : [],
          toolTrace, allowTools,
          disabledReason: allowTools ? '' : (disabledReason || (hadTools ? 'revoked' : '')),
        })
        const timeoutSignal = AbortSignal.timeout(stepTimeoutMs)
        const args = [
          'exec', ...STATIC_EXEC_FLAGS, ...capability.overrides,
          ...(model ? ['--model', model] : []),
          ...(model && effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),
          '--output-schema', schemaPath, '--output-last-message', outputPath, '-',
        ]

        let stdout = ''
        try {
          validateTarget?.()
          stdout = await runPinnedCodexStep({
            runtime, path: target.path, key: target.key, cwd: tempDir, env, args,
            input: prompt, signal: AbortSignal.any([combinedSignal, timeoutSignal]),
            timeoutMs: stepTimeoutMs,
            step: allowTools ? `turn-step-${step}` : `turn-final-${step}`,
            label: 'Codex 对话',
            classifyFailure(failureStdout) {
              try { return classifyJsonlErrorText(inspectJsonlEvents(failureStdout)) } catch (err) {
                return err?.code === 'CODEX_ISOLATION_VIOLATION' ? 'isolation' : ''
              }
            },
          })
        } catch (error) {
          if (combinedSignal.aborted) throw abortError()
          if (timeoutSignal.aborted) throw new Error('Codex 响应超时，请稍后再试。')
          throw classifyCliError(error)
        }

        const jsonlError = inspectJsonlEvents(stdout)
        if (jsonlError) throw classifyCliError({ outcome: 'failed' }, jsonlError)
        const decision = validateStepPayload(await readStructuredOutput(outputPath, combinedSignal), allowTools)
        if (decision.kind === 'reply') {
          if (combinedSignal.aborted) throw abortError()
          safeCall(() => onDelta?.(decision.text, decision.text))
          safeCall(() => onMessage?.({ role: 'assistant', content: decision.text }))
          return { text: decision.text, steps: step }
        }

        // Re-check dynamic authorization right before calling executeTool.
        if (typeof refreshTools === 'function') activeDefs = normalizeToolDefs(refreshTools())
        const callId = `codex_call_${randomUUID().slice(0, 12)}`
        const pushTrace = (status, result, argsJson) => toolTrace.push({
          call_id: callId,
          name: decision.name,
          ...(argsJson !== undefined ? { arguments_json: argsJson } : {}),
          status,
          result,
        })

        const preCheck = guard.check({ name: decision.name, rawArgs: decision.argumentsJson })
        if (preCheck.blocked) {
          pushTrace('blocked', preCheck.message)
          if (preCheck.exhausted) {
            finalSummary = true
            disabledReason = 'repeated_blocked'
          } else if (maxAllowedSteps !== null && step >= maxAllowedSteps) {
            finalSummary = true
            disabledReason = 'step_limit'
          }
          continue
        }

        const recordTrace = (status, result, { rawArgs, argsJson } = {}) => {
          const check = guard.record({
            name: decision.name,
            rawArgs: argsJson ?? rawArgs,
            resultText: result,
            isError: status !== 'ok',
          })
          pushTrace(status, check.newlyBlocked ? `${result}\n\n${check.message}` : result, argsJson)
        }

        if (!activeDefs.some(def => def.name === decision.name)) {
          recordTrace('denied', '该工具未授权或当前不可用，已拒绝执行。', { rawArgs: decision.argumentsJson })
        } else {
          let parsedArgs = null
          try {
            const candidate = JSON.parse(decision.argumentsJson)
            if (isPlainObject(candidate)) parsedArgs = candidate
          } catch { parsedArgs = null }
          if (!parsedArgs) {
            recordTrace('error', '工具参数不是合法的 JSON 对象，未执行。', { rawArgs: decision.argumentsJson })
          } else if (typeof executeTool !== 'function') {
            recordTrace('denied', '宿主未提供工具执行确认通道，未执行。', { rawArgs: decision.argumentsJson })
          } else {
            const normalizedArgs = JSON.stringify(parsedArgs)
            const call = { id: callId, name: decision.name, arguments: normalizedArgs }
            safeCall(() => onToolCallStart?.())
            safeCall(() => onToolCall?.(call))
            let resultText = ''
            let status = 'ok'
            try {
              combinedSignal.throwIfAborted()
              const rawResult = await executeTool(call)
              combinedSignal.throwIfAborted()
              resultText = truncateText(typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult ?? ''), DESKTOP.chat.maxToolResultChars)
            } catch (error) {
              if (combinedSignal.aborted || error?.name === 'AbortError') throw abortError()
              status = 'error'
              resultText = truncateText(`工具执行失败：${String(error?.message || error)}`, DESKTOP.chat.maxToolResultChars)
            }
            safeCall(() => onToolResult?.(call, resultText))
            recordTrace(status, resultText, { argsJson: normalizedArgs })
          }
        }
        if (maxAllowedSteps !== null && step >= maxAllowedSteps) {
          finalSummary = true
          disabledReason = 'step_limit'
        }
      }
    })
  }

  async function run(turnInput) {
    const promise = runTurn(turnInput)
    activeRuns.add(promise)
    try { return await promise } finally { activeRuns.delete(promise) }
  }

  async function close() {
    if (closed) return
    closed = true
    lifetime.abort()
    await Promise.allSettled([...activeRuns, ...(probing?.promise ? [probing.promise] : [])])
    capabilityCache = null
    await monitor.close()
  }

  return { available, run, close }
}

// Probe results contain account-specific MCP exclusions. Never share them
// across homes, even for the same signed executable.
export function companionCodexPool() {
  const adapters = new Map()
  return {
    adapter({ provider, generation, binaryPath, homePath }) {
      const current = adapters.get(provider)
      if (current?.generation === generation) return current.adapter
      void current?.adapter.close()
      const adapter = createCompanionCodex({ binaryPath, homePath })
      adapters.set(provider, { generation, adapter })
      return adapter
    },
    async close() {
      await Promise.allSettled([...adapters.values()].map(item => item.adapter.close()))
      adapters.clear()
    },
  }
}
