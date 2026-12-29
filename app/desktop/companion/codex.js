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
import {
  cliEnvironment,
  createInstallationMonitor,
  disableCodexMcpOverrides,
  resolveExecutable,
  runPinnedCodexStep,
} from '../work/cli.js'

const { work } = DESKTOP
const codex = DESKTOP.chat.codex

const REQUIRED_EXEC_FLAGS = Object.freeze([
  '--ignore-user-config',
  '--ignore-rules',
  '--no-read-memories',
  '--no-subagents',
  '--ephemeral',
  '--skip-git-repo-check',
  '--sandbox',
  'read-only',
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
  '--ignore-user-config',
  '--ignore-rules',
  '--no-read-memories',
  '--no-subagents',
  '--ephemeral',
  '--skip-git-repo-check',
  '--sandbox', 'read-only',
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

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function abortError(message = 'Codex 对话已取消。') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('')
  }
  return ''
}

function truncateText(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return value.slice(0, limit) + `\n…（已截断，共 ${value.length} 字）`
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
      parameters: isPlainObject(def.function.parameters)
        ? def.function.parameters
        : { type: 'object', properties: {} },
    })
  }
  return out
}

function formatHistoryEntries(messages) {
  const out = []
  for (const msg of messages) {
    if (msg?.role !== 'user' && msg?.role !== 'assistant') continue
    if (msg.tool_calls?.length) continue
    const content = textFromContent(msg.content)
    if (content) out.push({ role: msg.role, content })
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
  const currentUser = last?.role === 'user' ? textFromContent(last.content) : ''
  const history = last?.role === 'user' ? rest.slice(0, -1) : rest
  return {
    systemText: systems.join('\n\n'),
    history: formatHistoryEntries(history),
    currentUser,
  }
}

function buildStepPrompt({ systemText, history, currentUser, authorizedTools, toolTrace, allowTools }) {
  const sections = [
    '<mode>',
    '你是大肥鱼桌宠的对话后端，运行在无内置工具的受限模式中。',
    '不要尝试执行命令、读写文件、联网搜索、调用 MCP、启用插件或派发子智能体。',
    '严格只输出符合 JSON Schema 的单个 JSON 对象，不要附加解释或 Markdown 代码块。',
    '</mode>',
  ]
  if (systemText) {
    sections.push('<persona_and_host_instructions>', systemText, '</persona_and_host_instructions>')
  }
  if (history.length) {
    sections.push(
      '<conversation_history note="仅供参考的可见历史记录，不要重放历史工具调用">',
      JSON.stringify(history),
      '</conversation_history>',
    )
  }
  sections.push(
    '<current_user_message>',
    currentUser,
    '</current_user_message>',
  )
  if (toolTrace.length) {
    sections.push(
      '<current_turn_tool_trace note="本轮已由宿主处理或拒绝的工具记录，请勿重复调用相同操作">',
      JSON.stringify(toolTrace),
      '</current_turn_tool_trace>',
    )
  }
  if (allowTools) {
    sections.push(
      '<authorized_tools note="仅可从以下列表选择工具名称，由宿主确认后执行">',
      JSON.stringify(authorizedTools),
      '</authorized_tools>',
      '<output_contract>',
      '输出格式二选一：',
      '1. 直接回复用户：{"kind":"reply","text":"最终回复内容","call":null}',
      '2. 请求宿主调用一个已授权工具：{"kind":"tool_call","text":null,"call":{"name":"工具名","arguments_json":"合法JSON对象字符串"}}',
      '禁止在 kind="reply" 中夹带工具调用过程或伪造工具结果；kind="tool_call" 时 text 必须为 null。',
      '</output_contract>',
    )
  } else {
    sections.push(
      '<output_contract>',
      toolTrace.length
        ? '本轮不再允许调用工具。请仅根据已有上下文和本轮工具结果直接回复用户：{"text":"最终回复内容"}'
        : '当前没有可用工具。请直接回复用户：{"text":"最终回复内容"}',
      '</output_contract>',
    )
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
    if (typeof itemType === 'string' && BLOCKED_NATIVE_ITEM_TYPES.has(itemType)) {
      const violation = new Error('Codex 触发了未授权的内置工具，已拦截本次回复。')
      violation.code = 'CODEX_ISOLATION_VIOLATION'
      throw violation
    }
    if (event?.type === 'turn.failed' || event?.type === 'error') {
      const raw = String(event?.error?.message ?? event?.message ?? '')
      if (raw && !errorMessage) errorMessage = raw
    }
  }
  return errorMessage
}

function classifyJsonlErrorText(detail) {
  const text = String(detail || '')
  if (/unauthorized|401|auth|login|api key|credential|token expired/i.test(text)) return 'auth'
  if (/rate.?limit|429|quota|usage limit/i.test(text)) return 'rate-limit'
  if (/network|connect|timeout|econn|enotfound|fetch failed/i.test(text)) return 'network'
  if (/model_not_found|model.*not.*found|unknown model/i.test(text)) return 'model'
  return ''
}

function classifyCliError(error, jsonlError = '') {
  if (error?.name === 'AbortError' || error?.outcome === 'cancelled') {
    return abortError('Codex 对话已取消。')
  }
  if (error?.outcome === 'timeout') {
    return new Error('Codex 响应超时，请稍后再试。')
  }
  if (error?.outcome === 'output-limit') {
    return new Error('Codex 输出超过缓冲区上限，请缩短输入或稍后再试。')
  }
  const category = error?.category || classifyJsonlErrorText(jsonlError)
  if (category === 'isolation') {
    const violation = new Error('Codex 触发了未授权的内置工具，已拦截本次回复。')
    violation.code = 'CODEX_ISOLATION_VIOLATION'
    return violation
  }
  if (category === 'auth') {
    return new Error('Codex 登录状态无效或已过期，请先在终端完成 codex login。')
  }
  if (category === 'rate-limit') {
    return new Error('Codex 当前已达到速率或额度限制，请稍后再试。')
  }
  if (category === 'network') {
    return new Error('Codex 网络连接失败，请检查本机网络与代理设置。')
  }
  if (category === 'model') {
    return new Error('Codex 默认模型当前不可用，请检查 Codex 账号或默认模型配置。')
  }
  return new Error('Codex 执行失败，请检查本机 Codex 登录状态与网络连接。')
}

async function readStructuredOutput(outputPath, signal) {
  let file
  try {
    file = await open(outputPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > work.maxFileBytes) {
      throw new Error('Codex 输出文件无效或超过大小上限。')
    }
    const raw = await file.readFile('utf8')
    signal?.throwIfAborted()
    return JSON.parse(raw)
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw abortError()
    if (error instanceof SyntaxError) throw new Error('Codex 未返回有效的结构化回复。')
    throw new Error('Codex 未生成有效的回复输出。')
  } finally {
    await file?.close()
  }
}

function validateStepPayload(payload, allowTools) {
  if (!isPlainObject(payload)) throw new Error('Codex 未返回有效的结构化回复。')
  const keys = Object.keys(payload)
  if (!allowTools) {
    if (keys.length !== 1 || keys[0] !== 'text' || typeof payload.text !== 'string' || !payload.text.trim()) {
      throw new Error('Codex 未返回有效的最终文本回复。')
    }
    return { kind: 'reply', text: payload.text.trim() }
  }
  if (keys.length !== 3 || !keys.includes('kind') || !keys.includes('text') || !keys.includes('call')) {
    throw new Error('Codex 返回的响应结构不符合约定。')
  }
  if (payload.kind === 'reply') {
    if (payload.call !== null || typeof payload.text !== 'string' || !payload.text.trim()) {
      throw new Error('Codex 未返回有效的最终文本回复。')
    }
    return { kind: 'reply', text: payload.text.trim() }
  }
  if (payload.kind === 'tool_call') {
    if (payload.text !== null || !isPlainObject(payload.call)) {
      throw new Error('Codex 返回的工具调用格式无效。')
    }
    const callKeys = Object.keys(payload.call)
    if (callKeys.length !== 2 || !callKeys.includes('name') || !callKeys.includes('arguments_json') ||
        typeof payload.call.name !== 'string' || !payload.call.name.trim() ||
        typeof payload.call.arguments_json !== 'string') {
      throw new Error('Codex 返回的工具调用参数格式无效。')
    }
    return { kind: 'tool_call', name: payload.call.name.trim(), argumentsJson: payload.call.arguments_json }
  }
  throw new Error('Codex 返回了未知的响应类型。')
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

  function withAbort(signal) {
    if (!signal) return lifetime.signal
    return AbortSignal.any([lifetime.signal, signal])
  }

  async function probeCapabilities(target, signal) {
    let probeDir
    try {
      probeDir = await mkdtemp(join(tmpdir(), codex.tempPrefix + 'probe-'))
      const env = companionCodexEnv(runtime)
      const run = (step, args) => runPinnedCodexStep({
        runtime, path: target.path,
        key: target.key,
        cwd: probeDir,
        env,
        args,
        signal,
        timeoutMs: work.branchListTimeoutMs,
        step,
        label: 'Codex 能力探测',
      })

      const versionText = (await run('version', ['--version'])).trim()
      const version = /^codex-cli (\d+)\.(\d+)\.\d+$/.exec(versionText)
      if (!version || (+version[1] === 0 && +version[2] < 161)) {
        return { ok: false, key: target.key, reason: '当前 Codex CLI 版本过低，不支持桌宠受限隔离模式。' }
      }

      const help = await run('help', ['exec', '--help'])
      if (!REQUIRED_EXEC_FLAGS.every(flag => help.includes(flag))) {
        return { ok: false, key: target.key, reason: '当前 Codex CLI 缺少受限隔离参数，未启用。' }
      }

      const baseFeatures = parseFeatureStates(await run('features-base', ['features', 'list']))
      const featuresToDisable = [
        ...REQUIRED_DISABLED_FEATURES,
        ...EXTRA_DISABLED_FEATURES.filter(name => baseFeatures.has(name)),
      ]
      const overrides = [
        ...featuresToDisable.map(name => `features.${name}=false`),
        ...STATIC_CONFIG_OVERRIDES,
      ].flatMap(setting => ['--config', setting])

      const effectiveFeatures = parseFeatureStates(await run('features', [...overrides, 'features', 'list']))
      for (const name of featuresToDisable) {
        if (effectiveFeatures.get(name) !== false) {
          return { ok: false, key: target.key, reason: `Codex 无法确认关闭内置能力（${name}），未启用。` }
        }
      }

      const mcpDisabled = await disableCodexMcpOverrides(run, overrides)
      if (!mcpDisabled) {
        return { ok: false, key: target.key, reason: 'Codex 无法确认禁用本机 MCP 服务，未启用。' }
      }

      return { ok: true, key: target.key, overrides }
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') throw abortError()
      return { ok: false, key: target.key, reason: '当前 Codex CLI 版本或隔离能力验证未通过，未启用。' }
    } finally {
      if (probeDir) await rm(probeDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function ensureCapability(signal) {
    if (closed || lifetime.signal.aborted) {
      return { ok: false, reason: 'Codex 执行器已关闭。' }
    }
    let target
    try {
      target = resolveExecutable('codex', binaryPath)
    } catch {
      return { ok: false, reason: '未找到可用的官方签名 Codex CLI，请检查本机安装。' }
    }
    const verified = await monitor.ready('codex', binaryPath)
    if (!verified) {
      return { ok: false, reason: '未找到可用的官方签名 Codex CLI，请检查本机安装。' }
    }
    if (capabilityCache?.key === target.key) return capabilityCache
    if (!probing || probing.key !== target.key) {
      const probeSignal = withAbort(signal)
      const promise = probeCapabilities(target, probeSignal)
        .then(result => {
          if (!closed && !lifetime.signal.aborted) capabilityCache = result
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
    if (closed || lifetime.signal.aborted) return false
    if (refresh) { capabilityCache = null; monitor.retryHealth() }
    try {
      const result = await ensureCapability()
      return result.ok === true
    } catch {
      return false
    }
  }

  async function runTurn({
    messages, model, effort, validateTarget,
    tools = [],
    refreshTools,
    executeTool,
    maxSteps = DESKTOP.chat.maxToolSteps,
    signal,
    onDelta,
    onToolCallStart,
    onToolCall,
    onToolResult,
    onMessage,
  } = {}) {
    if (closed || lifetime.signal.aborted) throw new Error('Codex 执行器已关闭。')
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
    if (!currentUser.trim()) {
      throw new Error('缺少当前用户输入，未调用 Codex CLI。')
    }

    const target = resolveExecutable('codex', binaryPath)
    if (target.key !== capability.key) {
      capabilityCache = null
      throw new Error('Codex CLI 在启动前发生变化，请重试。')
    }

    const env = companionCodexEnv(runtime)
    const maxAllowedSteps = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : DESKTOP.chat.maxToolSteps
    let activeDefs = normalizeToolDefs(tools)
    const toolTrace = []
    let finalSummary = false
    let step = 0
    let tempDir

    try {
      tempDir = await mkdtemp(join(tmpdir(), codex.tempPrefix))
      const schemaPath = join(tempDir, codex.schemaFile)
      const outputPath = join(tempDir, codex.outputFile)

      while (true) {
        if (combinedSignal.aborted) throw abortError()
        step += 1
        if (step > 1 && !finalSummary && typeof refreshTools === 'function') {
          activeDefs = normalizeToolDefs(refreshTools())
        }
        const allowTools = !finalSummary && activeDefs.length > 0
        const schema = allowTools ? TOOL_OR_REPLY_SCHEMA : REPLY_ONLY_SCHEMA
        await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 })
        await rm(outputPath, { force: true }).catch(() => {})

        const prompt = buildStepPrompt({
          systemText,
          history,
          currentUser,
          authorizedTools: allowTools ? activeDefs : [],
          toolTrace,
          allowTools,
        })

        const timeoutSignal = AbortSignal.timeout(stepTimeoutMs)
        const stepSignal = AbortSignal.any([combinedSignal, timeoutSignal])
        const args = [
          'exec',
          ...STATIC_EXEC_FLAGS,
          ...capability.overrides,
          ...(model ? ['--model', model] : []),
          ...(model && effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),
          '--output-schema', schemaPath,
          '--output-last-message', outputPath,
          '-',
        ]

        let stdout = ''
        try {
          validateTarget?.()
          stdout = await runPinnedCodexStep({
            runtime, path: target.path,
            key: target.key,
            cwd: tempDir,
            env,
            args,
            input: prompt,
            signal: stepSignal,
            timeoutMs: stepTimeoutMs,
            step: allowTools ? `turn-step-${step}` : `turn-final-${step}`,
            label: 'Codex 对话',
            classifyFailure(failureStdout) {
              try {
                return classifyJsonlErrorText(inspectJsonlEvents(failureStdout))
              } catch (err) {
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
        if (jsonlError) {
          throw classifyCliError({ outcome: 'failed' }, jsonlError)
        }

        const payload = await readStructuredOutput(outputPath, combinedSignal)
        const decision = validateStepPayload(payload, allowTools)

        if (decision.kind === 'reply') {
          if (combinedSignal.aborted) throw abortError()
          try { onDelta?.(decision.text, decision.text) } catch { /* listener must not break turn */ }
          try { onMessage?.({ role: 'assistant', content: decision.text }) } catch { /* listener must not break turn */ }
          return { text: decision.text, steps: step }
        }

        // Re-check dynamic authorization right before calling executeTool.
        if (typeof refreshTools === 'function') {
          activeDefs = normalizeToolDefs(refreshTools())
        }
        const authorizedNames = new Set(activeDefs.map(def => def.name))
        const callId = `codex_call_${randomUUID().slice(0, 12)}`

        if (!authorizedNames.has(decision.name)) {
          toolTrace.push({
            call_id: callId,
            name: decision.name,
            status: 'denied',
            result: '该工具未授权或当前不可用，已拒绝执行。',
          })
        } else {
          let parsedArgs = null
          try {
            const candidate = JSON.parse(decision.argumentsJson)
            if (isPlainObject(candidate)) parsedArgs = candidate
          } catch {
            parsedArgs = null
          }
          if (!parsedArgs) {
            toolTrace.push({
              call_id: callId,
              name: decision.name,
              status: 'error',
              result: '工具参数不是合法的 JSON 对象，未执行。',
            })
          } else if (typeof executeTool !== 'function') {
            toolTrace.push({
              call_id: callId,
              name: decision.name,
              status: 'denied',
              result: '宿主未提供工具执行确认通道，未执行。',
            })
          } else {
            const normalizedArgs = JSON.stringify(parsedArgs)
            const call = { id: callId, name: decision.name, arguments: normalizedArgs }
            try { onToolCallStart?.() } catch { /* ignore */ }
            try { onToolCall?.(call) } catch { /* ignore */ }
            let resultText = ''
            let status = 'ok'
            try {
              combinedSignal.throwIfAborted()
              const rawResult = await executeTool(call)
              combinedSignal.throwIfAborted()
              const serialized = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult ?? '')
              resultText = truncateText(serialized, DESKTOP.chat.maxToolResultChars)
            } catch (error) {
              if (combinedSignal.aborted || error?.name === 'AbortError') throw abortError()
              status = 'error'
              resultText = truncateText(`工具执行失败：${String(error?.message || error)}`, DESKTOP.chat.maxToolResultChars)
            }
            try { onToolResult?.(call, resultText) } catch { /* ignore */ }
            toolTrace.push({
              call_id: callId,
              name: decision.name,
              arguments_json: normalizedArgs,
              status,
              result: resultText,
            })
          }
        }

        if (step >= maxAllowedSteps) {
          finalSummary = true
        }
      }
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function run(turnInput) {
    const promise = runTurn(turnInput)
    activeRuns.add(promise)
    try {
      return await promise
    } finally {
      activeRuns.delete(promise)
    }
  }

  async function close() {
    if (closed) return
    closed = true
    lifetime.abort()
    const pending = [...activeRuns]
    if (probing?.promise) pending.push(probing.promise)
    await Promise.allSettled(pending)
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
