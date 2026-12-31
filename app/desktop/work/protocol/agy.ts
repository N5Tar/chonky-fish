import { contextLengths } from '../algorithms/call-monitor.ts'
import { isCompactCommand, isNativeCommand } from '../algorithms/composer.ts'
import { promptBlocks } from './attachments.ts'
// https://antigravity.google/docs/ide/extensions/acp/ and ACP v1.
import { isAbsolute, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { sameDirectory } from '../project.ts'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { continuation } from '../algorithms/background.ts'
import { changePreview } from '../algorithms/change.ts'
import { authError, isRecord, isReference, isToken, ProtocolError } from './rpc.ts'
import type {
  DeltaEvent,
  MemorySnapshot,
  OpenSessionHost,
  PromptBlock,
  RpcError,
  RpcMessage,
  StepEvent,
  TransportModelControl,
  TurnCancelled,
  TurnCompleted,
  TurnFailure,
  TurnRpc,
} from './rpc-types.ts'
import { agyPlan, agyStep, isTerminalToolStatus } from './agy-steps.ts'
import { agyAgents } from './agy-agents.ts'
import { agyText } from './agy-text.ts'
import { agyForm, agyInteraction } from './questions.ts'
import {
  toAgyToolEvent,
  type AgyModelRow,
  type AgyPlanStep,
  type AgySessionCapabilities,
  type AgyToolEvent,
  type AgyToolState,
  type AgyToolStatus,
} from './agy-types.ts'

const cancelled: Record<string, unknown> = { outcome: { outcome: 'cancelled' } }
const selected = (optionId: string): Record<string, unknown> => ({ outcome: { outcome: 'selected', optionId } })
const stopReason = (msg: RpcMessage | undefined): unknown =>
  msg && isRecord(msg.result) ? msg.result.stopReason : undefined
const choices: Record<string, string> = {
  allow_once: '允许本次', reject_once: '拒绝本次',
  allow_always: '始终允许', reject_always: '始终拒绝',
}
const operations: Record<string, string> = {
  execute: '执行命令', read: '读取文件', edit: '修改文件', delete: '删除文件', move: '移动文件',
  search: '搜索', fetch: '访问网络', switch_mode: '切换模式',
}
const stopErrors: Record<string, string> = {
  max_tokens: '达到模型输出上限，回复已截断。',
  max_turn_requests: '达到本轮请求上限，工作尚未完成。',
  refusal: '执行器拒绝了本轮请求。',
}

type ContextBlockKey =
  | 'fish_instructions'
  | 'fish_panel'
  | 'fish_memory'
  | 'fish_wait'
  | 'fish_visual'
  | 'fish_browser'
  | 'fish_agents'

function option(config: unknown, category: string): Record<string, unknown> | undefined {
  if (!Array.isArray(config)) return
  for (const item of config) {
    if (isRecord(item) && (item.category === category || item.id === category)) return item
  }
}

// DSH's ACP option values are JSON-encoded [backend, model] pairs.
// Keep the opaque value inside the adapter, never use a user-supplied pair.
export function dshModels(result: Record<string, unknown>): AgyModelRow[] {
  const picker = option(result.configOptions, 'model')
  const models = isRecord(result.models) ? result.models : undefined
  const rows: unknown[] = Array.isArray(picker?.options)
    ? picker.options.flatMap(item => isRecord(item) && Array.isArray(item.options) ? item.options : [item])
    : Array.isArray(models?.availableModels)
      ? models.availableModels.map(m => isRecord(m) ? { value: m.modelId, name: m.name } : {})
      : []
  const current = picker?.currentValue ?? models?.currentModelId
  return rows.flatMap(item => {
    if (!isRecord(item) || typeof item.value !== 'string') return []
    const { value, name } = item
    let id = value
    if (value.startsWith('[')) {
      let pair: unknown
      try { pair = JSON.parse(value) } catch { return [] }
      if (!Array.isArray(pair) || pair[0] !== 'deepseek-official' || typeof pair[1] !== 'string') return []
      id = pair[1]
    }
    return [{ id, name, value, isDefault: value === current }]
  })
}

// agy 1.5 can return only the mode option when loadCodeAssist fails, then
// reject even a valid cached ID. Never expose the provider's error body.
function missingModelConfig(error: RpcError, { modelId }: { readonly modelId?: unknown }): string | undefined {
  if (error.code === -32602 && typeof modelId === 'string' && error.message === 'Unknown model ID: ' + modelId) {
    return 'agy 未能加载模型配置。请检查网络后重试，已保留所选模型。'
  }
}

async function setModel(
  rpc: OpenSessionHost,
  sessionId: string,
  value: string,
  { configId, retryMessage }: TransportModelControl,
): Promise<void> {
  const changed = configId
    ? await rpc.setup('session/set_config_option', { sessionId, configId, value })
    : await rpc.setup('session/set_model', { sessionId, modelId: value }, retryMessage)
  if (changed.sessionId != null && changed.sessionId !== sessionId) throw new ProtocolError('ACP 会话不匹配。')
}

export async function openSession(rpc: OpenSessionHost): Promise<AgySessionCapabilities> {
  const { sessionId, model, changeModel, cwd, provider = 'agy' } = rpc.options
  const previous = rpc.options.transport?.session
  if (previous?.sessionId) {
    if (previous.reapplyModel && model && previous.modelControl) {
      await setModel(rpc, previous.sessionId, model, previous.modelControl)
      previous.reapplyModel = false
    }
    rpc.session(previous.sessionId, previous.model)
    return { supportsSteer: Boolean(previous.supportsSteer), images: Boolean(previous.images) }
  }
  const hello = await rpc.setup('initialize', {
    protocolVersion: 1,
    ...(provider === 'grok' && { _meta: { clientType: 'extension' } }),
    clientInfo: { name: 'chonkyfish_work', title: '大肥鱼工作台', version: '1.0.0' },
    // agy owns files, commands and permissions. No editor-side replacements.
    clientCapabilities: { session: { notices: {}, compaction: {} },
      ...(provider === 'agy' && Boolean(rpc.options.ask) && { elicitation: { form: {} } }) },
  })
  const caps = isRecord(hello.agentCapabilities) ? hello.agentCapabilities : {}
  const sessionCaps = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : undefined
  const promptCaps = isRecord(caps.promptCapabilities) ? caps.promptCapabilities : undefined
  if (hello.protocolVersion !== 1) {
    throw new ProtocolError(provider + ' 未通过 ACP v1 握手。')
  }
  let method = 'session/new'
  if (sessionId) {
    if (isRecord(sessionCaps?.resume)) method = 'session/resume'
    else if (caps.loadSession === true) method = 'session/load'
    else throw new ProtocolError('当前执行器版本不支持继续原会话。')
  }
  // New, load and resume all take the client declarations. Auxiliary calls get none.
  const params: Record<string, unknown> = { cwd, mcpServers: rpc.options.mcpServers ?? [], ...(sessionId && { sessionId }) }
  let result: Record<string, unknown>
  try { result = await rpc.setup(method, params) }
  catch (error: unknown) {
    const message = error instanceof Error ? error.message : ''
    if (message !== authError || !['grok', 'cursor'].includes(provider)) throw error
    const hasKey = rpc.options.runtime?.env?.XAI_API_KEY ?? process.env.XAI_API_KEY
    const methodId = provider === 'cursor' ? 'cursor_login' : hasKey ? 'xai.api_key' : 'cached_token'
    if (Array.isArray(hello.authMethods) && !hello.authMethods.some(m => isRecord(m) && m.id === methodId && (!m.type || m.type === 'agent'))) throw error
    await rpc.setup('authenticate', { methodId })
    result = await rpc.setup(method, params)
  }
  if (result.cwd != null && !sameDirectory(result.cwd, cwd)) throw new ProtocolError('执行器返回的工作目录与所选项目不一致。')
  const id = result.sessionId ?? sessionId
  if (!isReference(id) || (sessionId && id !== sessionId)) throw new ProtocolError('ACP 会话不匹配。')
  if (!sessionId && model && !rpc.options.textOnly) {
    // The native session exists even if the following model request disconnects.
    const resumable = isRecord(sessionCaps?.resume) || caps.loadSession === true
    rpc.createdSession = { id, resumable }
    if (resumable) rpc.options.onSessionCreated?.(id)
  }
  const modes = isRecord(result.modes) ? result.modes : undefined
  if (rpc.options.textOnly) {
    const mode = option(result.configOptions, 'mode')
    if ((mode?.currentValue ?? modes?.currentModeId) !== 'default') {
      if (!mode && modes) await rpc.setup('session/set_mode', { sessionId: id, modeId: 'default' })
      else {
        const configId = typeof mode?.id === 'string' && mode.id ? mode.id : 'mode'
        const changed = await rpc.setup('session/set_config_option', { sessionId: id, configId, value: 'default' })
        const confirmed = option(changed.configOptions, 'mode')?.currentValue
        if (confirmed && confirmed !== 'default') throw new ProtocolError('未能切换到默认模式。')
      }
    }
  }
  // A saved choice describes the previous process. agy may restore a different
  // executor on resume/load, even when the returned model metadata matches.
  const modelOption = option(result.configOptions, 'model')
  const modelInfo = isRecord(result.models) ? result.models : undefined
  const modelControl: TransportModelControl = {
    configId: typeof modelOption?.id === 'string' ? modelOption.id : undefined,
    retryMessage: provider === 'agy' && !(Array.isArray(modelInfo?.availableModels) && modelInfo.availableModels.length) && !modelInfo?.currentModelId
      ? missingModelConfig : undefined,
  }
  if (model && (provider === 'agy' || !sessionId || changeModel)) {
    const value = provider === 'dsh'
      ? dshModels(result).find(row => row.id === model)?.value ?? JSON.stringify(['deepseek-official', model])
      : model
    await setModel(rpc, id, value, modelControl)
  }
  rpc.session(id, model)
  const agentInfo = isRecord(hello.agentInfo) ? hello.agentInfo : undefined
  const version = typeof agentInfo?.version === 'string' ? /^v?(\d+)\.(\d+)\./.exec(agentInfo.version) : null
  const supportsSteer = provider === 'agy' && !!version && (+version[1] > 1 || (+version[1] === 1 && +version[2] >= 5))
  const capabilities: AgySessionCapabilities = { supportsSteer, images: promptCaps?.image === true }
  if (rpc.options.transport) {
    rpc.options.transport.session = { sessionId: rpc.identity.sessionId ?? id, model: rpc.identity.model, ...capabilities, modelControl }
  }
  return capabilities
}

// ACP tool calls are executed by agy. Diffs are reports, never write instructions.
function preview(rpc: Pick<OpenSessionHost, 'options'>, part: unknown): { oversized?: true; text?: string } | undefined {
  if (!isRecord(part) || part.type !== 'diff' || typeof part.newText !== 'string' ||
      (part.oldText != null && typeof part.oldText !== 'string') ||
      typeof part.path !== 'string' || !part.path || /[\r\n\0]/.test(part.path)) return
  const path = isAbsolute(part.path) ? relative(rpc.options.cwd, part.path) : part.path
  const oldText = part.oldText ?? ''
  if (oldText === part.newText) return
  const text: string = changePreview(path, oldText, part.newText, part.oldText == null)
  if (Buffer.byteLength(text) > DESKTOP.work.maxFileBytes) return { oversized: true }
  return { text }
}

function describeContent(rpc: Pick<OpenSessionHost, 'options'>, content: readonly unknown[], reports?: string[]): string | null {
  const lines: string[] = []
  let oversized = false
  for (const part of content) {
    const diff = preview(rpc, part)
    if (diff?.oversized) oversized = true
    else if (diff?.text) {
      reports?.push(diff.text)
      lines.push(diff.text)
    } else if (isRecord(part) && part.type === 'content' && isRecord(part.content) && part.content.type === 'text' && typeof part.content.text === 'string') {
      lines.push(part.content.text)
    }
  }
  return oversized ? null : lines.join('\n')
}

const unsafeDisplay = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u

interface ValidPermissionOption {
  readonly optionId: string
  readonly kind: string
  readonly name?: unknown
}

// A request may contain only a toolCallId, referring to an earlier tool_call.
async function permission(rpc: TurnRpc, msg: RpcMessage, tools: Map<string, AgyToolState>): Promise<Record<string, unknown>> {
  const params = msg.params ?? {}
  const { sessionId, options, toolCall } = params
  const callObj = isRecord(toolCall) ? toolCall : undefined
  const callId = callObj?.toolCallId
  if (rpc.options.provider === 'agy' && sessionId === rpc.identity.sessionId &&
      isToken(callId) && callId.startsWith('interaction_')) {
    const id: unknown = await agyInteraction(rpc, { toolCall: params.toolCall, options: params.options })
    return typeof id === 'string' && id ? selected(id) : cancelled
  }
  if (sessionId !== rpc.identity.sessionId || !rpc.options.approve || !isToken(callId) ||
      !Array.isArray(options) || !options.length || options.length > DESKTOP.work.maxApprovalOptions) return cancelled
  const validOptions: ValidPermissionOption[] = []
  const optionIds = new Set<string>()
  for (const item of options) {
    if (!isRecord(item) || !isToken(item.optionId) || typeof item.kind !== 'string' ||
        !Object.hasOwn(choices, item.kind) || optionIds.has(item.optionId)) return cancelled
    optionIds.add(item.optionId)
    validOptions.push({ optionId: item.optionId, kind: item.kind, name: item.name })
  }
  const prior = tools.get(callId)
  const kind = typeof callObj?.kind === 'string' ? callObj.kind : typeof prior?.kind === 'string' ? prior.kind : ''
  if (isTerminalToolStatus(prior?.status) || isTerminalToolStatus(callObj?.status)) return cancelled
  const locations = Array.isArray(callObj?.locations) ? callObj.locations : (prior?.locations ?? [])
  const raw = callObj?.rawInput == null ? prior?.raw : JSON.stringify(callObj.rawInput, null, 2)
  const content = callObj?.content == null
    ? prior?.preview
    : (Array.isArray(callObj.content) ? describeContent(rpc, callObj.content) : null)
  if (raw === null || content === null) return cancelled
  const locationPaths = locations.map(loc => isRecord(loc) && typeof loc.path === 'string' ? loc.path : '')
  const detail = [
    callObj?.title ?? prior?.title, callObj?.name ?? prior?.name,
    ...locationPaths, raw, content,
  ].filter(Boolean).join('\n')
  const kindCounts = new Map<string, number>()
  for (const o of validOptions) kindCounts.set(o.kind, (kindCounts.get(o.kind) ?? 0) + 1)
  const buttons = validOptions.map(({ optionId, kind: optKind, name }) => {
    // Keep the scope of options remembered by agy and disambiguate duplicate kinds.
    const scoped = optKind.endsWith('_always') || (kindCounts.get(optKind) ?? 0) > 1
    return { id: optionId, label: choices[optKind] + (scoped && name ? ' · ' + String(name) : '') }
  })
  if (!detail.trim() || detail.length > DESKTOP.work.maxApprovalChars || unsafeDisplay.test(detail) ||
      buttons.some(o => o.label.length > DESKTOP.work.maxApprovalChars || unsafeDisplay.test(o.label)) ||
      new Set(buttons.map(o => o.label)).size !== buttons.length) return cancelled
  const choice = await rpc.options.approve({
    id: String(msg.id), title: rpc.options.provider + ' 请求' + (Object.hasOwn(operations, kind) ? operations[kind] : '授权'),
    detail, options: buttons,
  })
  return typeof choice === 'string' && optionIds.has(choice) ? selected(choice) : cancelled
}

function updateTool(rpc: TurnRpc, event: AgyToolEvent | undefined, tools: Map<string, AgyToolState>, agents: ReturnType<typeof agyAgents>): void {
  const id = event?.toolCallId
  if (!event || (event.sessionUpdate !== 'tool_call' && event.sessionUpdate !== 'tool_call_update') || !isToken(id)) return
  const tool = tools.get(id) ?? { status: 'pending' }
  if (isTerminalToolStatus(tool.status)) return
  if (event.name != null) tool.name = event.name
  if (event.kind != null) tool.kind = event.kind
  if (event.title != null) tool.title = event.title
  if (event.status != null) tool.status = typeof event.status === 'string' ? event.status : String(event.status)
  if (Array.isArray(event.locations)) {
    if (event.locations.length > DESKTOP.work.maxEntries) throw new ProtocolError('执行器返回的文件位置过多。')
    tool.locations = event.locations.map(loc => {
      if (!isRecord(loc)) throw new ProtocolError('执行器返回的文件位置无效。')
      return { path: loc.path, line: loc.line }
    })
  }
  const title = tool.title || tool.name || '执行步骤'
  if (typeof title !== 'string' || title.length > DESKTOP.work.maxMessageChars) {
    throw new ProtocolError('ACP 步骤无效。')
  }
  if (event.rawInput != null) tool.raw = JSON.stringify(event.rawInput, null, 2)
  const reports: string[] = []
  if (Array.isArray(event.content)) tool.preview = describeContent(rpc, event.content, tool.kind === 'think' ? undefined : reports)
  const status: AgyToolStatus = isTerminalToolStatus(tool.status) ? tool.status : 'running'
  // Do not retain large output between updates or offer an incomplete approval preview.
  if (status === 'running') {
    if (tool.raw && tool.raw.length > DESKTOP.work.maxApprovalChars) tool.raw = null
    if (tool.preview && tool.preview.length > DESKTOP.work.maxApprovalChars) tool.preview = null
    tools.set(id, tool)
  } else tools.set(id, { status })
  if (agents.observe(tool, event, status)) return
  const step = agyStep(rpc.options.cwd, tool, event, status)
  if (rpc.options.provider === 'agy') {
    if (isRecord(event.rawInput) && event.rawInput.IsDaemon === true) tool.daemon = true
    if (tool.title === 'Run schedule' || tool.title === 'Running schedule') tool.schedule = true
  }
  if (step && rpc.options.background && (step.kind === 'command' || tool.schedule)) {
    tool.background = true
    step.backgroundKind = tool.schedule ? 'background_task' : 'command'
    // AntigravityProtocol.antigravityToolOutlivesPrompt. agy sends its
    // own continuation for finite commands and schedules, even after end_turn.
    step.awaited = !!tool.schedule || (rpc.options.provider === 'agy' && tool.kind === 'execute' && !tool.daemon)
    if (tool.daemon) step.discard = true
  }
  if (step) rpc.emit(step)
  for (const text of reports) {
    // A final tool_call_update may repeat an already displayed edit.
    const fingerprint = createHash('sha256').update(text).digest('hex')
    tool.diffs ??= new Set()
    if (tool.diffs.has(fingerprint)) continue
    tool.diffs.add(fingerprint)
    rpc.emit({ type: 'diff', text })
  }
}

function terminal(response: RpcMessage, tools: readonly AgyToolState[]): TurnCompleted | TurnCancelled | TurnFailure {
  const rawReason = stopReason(response)
  const reason = typeof rawReason === 'string' ? rawReason : ''
  if (response.error) return { status: 'failed', error: response.error.code === -32000 ? authError : 'ACP 执行失败。', protocolTurnEnded: true }
  if (reason === 'cancelled') return { status: 'cancelled' }
  if (Object.hasOwn(stopErrors, reason)) return { status: 'failed', error: stopErrors[reason], protocolTurnEnded: true }
  if (reason !== 'end_turn') throw new ProtocolError('ACP 未返回可确认的结束原因。')
  // A failed tool is a finished step. Only the prompt determines the turn outcome.
  if (tools.some(tool => !isTerminalToolStatus(tool.status))) {
    throw new ProtocolError('仍有未结束的工具调用。')
  }
  return { status: 'completed' }
}

interface SteerReceipt {
  readonly id: string
  accepted?: boolean
}

type OrderedEntry = SteerReceipt | DeltaEvent
const isDeltaEntry = (entry: OrderedEntry): entry is DeltaEvent => 'type' in entry && entry.type === 'delta'

// A reply boundary determines where a steer belongs on screen. Only the
// matching session/prompt response can confirm its delivery. Hold subsequent
// reply text in order while leaving tools, questions and approvals live.
function steeringDisplay(rpc: TurnRpc) {
  const pending: SteerReceipt[] = []
  const ordered: OrderedEntry[] = []
  let chars = 0
  function checkCapacity(extra = 0): void {
    if (chars + extra > DESKTOP.work.maxTurnChars || pending.length + ordered.length >= DESKTOP.work.maxTurnEvents) {
      throw new ProtocolError('等待插话回执时，执行器返回的消息过多。')
    }
  }
  function flush(closing = false): void {
    let count = 0
    for (const item of ordered) {
      if (isDeltaEntry(item)) {
        chars -= item.text.length
        rpc.emit(item)
      } else if (item.accepted) rpc.emit({ type: 'steered', id: item.id })
      else if (!closing && item.accepted === undefined) break
      count++
    }
    if (count) ordered.splice(0, count)
  }
  return {
    checkCapacity,
    submit(id: string): SteerReceipt {
      const receipt: SteerReceipt = { id }
      pending.push(receipt)
      return receipt
    },
    settle(receipt: SteerReceipt, response: RpcMessage): void {
      const reason = stopReason(response)
      receipt.accepted = !response.error && reason === 'end_turn'
      // Acknowledge this write now. Only flush() places it in reply order.
      if (receipt.accepted) rpc.emit({ type: 'steerAccepted', id: receipt.id })
      else if (response.error || reason === 'refusal') rpc.emit({ type: 'steerFailed', id: receipt.id })
      flush()
    },
    boundary(closing = false): void {
      for (const receipt of pending) ordered.push(receipt)
      pending.length = 0
      flush(closing)
    },
    emit(event: DeltaEvent | (StepEvent & { readonly kind: 'reasoning'; readonly id: number; readonly title: '分析'; readonly status: 'running' | 'completed'; readonly summary: string; readonly detail: string })): void {
      if (event.type !== 'delta' || !ordered.length) return rpc.emit(event)
      checkCapacity(event.text.length)
      chars += event.text.length
      ordered.push(event)
    },
  }
}

export async function agy(rpc: TurnRpc): Promise<TurnCompleted | TurnCancelled | TurnFailure> {
  // agy takes the exact combined model ID. Never silently drop a Codex override.
  if (rpc.options.effort != null && rpc.options.effort !== '') {
    throw new ProtocolError('请使用 agy 模型对应的思考强度。')
  }
  const newUnderlyingSession = !rpc.options.sessionId && !rpc.options.transport?.session
  const { supportsSteer, images } = await openSession(rpc)
  const input = (text: string): PromptBlock[] => promptBlocks(text, rpc.options.provider, { ...rpc.options, images })
  const compactions = new Map<string, StepEvent>()
  const sessionId = rpc.identity.sessionId ?? ''
  const compact = isCompactCommand(rpc.options.text)
  const native = isNativeCommand(rpc.options.text)
  let compacted = compact
  const memory: MemorySnapshot = rpc.options.prepareMemory?.() ?? rpc.options
  const blocks: Partial<Record<ContextBlockKey, string>> = {}
  // ACP has no developer context field. Leave native commands first.
  if (!native && newUnderlyingSession && rpc.options.workbenchInstructions) {
    blocks.fish_instructions = rpc.options.workbenchInstructions
  }
  if (!native && rpc.options.panelInstructions) {
    blocks.fish_panel = rpc.options.panelInstructions
  }
  if (!native && (newUnderlyingSession || memory.injectMemory) && memory.memoryInstructions) {
    blocks.fish_memory = memory.memoryInstructions
  }
  if (!native && rpc.options.waitInstructions) {
    blocks.fish_wait = rpc.options.waitInstructions
  }
  if (!native && rpc.options.visualInstructions) {
    blocks.fish_visual = rpc.options.visualInstructions
  }
  if (!native && rpc.options.browserInstructions) {
    blocks.fish_browser = rpc.options.browserInstructions
  }
  if (!native && rpc.options.agentInstructions) {
    blocks.fish_agents = rpc.options.agentInstructions
  }
  const prompt: PromptBlock[] = Object.entries(blocks).map(([key, value]) => ({
    type: 'text', text: (key === 'fish_agents' ? value : '<' + key + '>\n' + value + '\n</' + key + '>') + '\n\n',
  }))
  const updateText = native ? '' : memory.memoryUpdate || ''
  if (updateText) prompt.push({ type: 'text', text: '<fish_memory_update>\n' + updateText + '\n</fish_memory_update>\n\n' })
  if (rpc.options.handoff) prompt.push({ type: 'text', text: rpc.options.handoff + '\n\nUser message:\n' })
  prompt.push(...input(rpc.options.text))
  const tools = new Map<string, AgyToolState>()
  const agents = agyAgents(rpc)
  const display = steeringDisplay(rpc)
  const stream = agyText({ options: rpc.options, next: timeout => rpc.next(timeout), emit: display.emit })
  let plan: AgyPlanStep | undefined
  const id = rpc.start('session/prompt', { sessionId, prompt })
  if (!native) rpc.options.onContext?.(contextLengths(blocks, memory, updateText))
  if (rpc.options.handoff) rpc.options.onHandoff?.()
  // agy >= 1.5 reads another prompt on the same ACP session as a steer.
  // Both prompts get responses, in either order. Never cancel to steer.
  const prompts = new Map<number, SteerReceipt | null>([[id, null]])
  rpc.interrupt = () => {
    rpc.notify('session/cancel', { sessionId, ...(rpc.options.provider === 'grok' && { _meta: { cancelTrigger: 'ctrl_c' } }) })
    return !prompts.size
  }
  const group = rpc.options.background
  const nativeWaits = () => group && rpc.options.provider === 'agy'
    ? [...group.items.values()].filter(task => task.native && task.awaited) : []
  let settled = false
  let replyOpen = false
  let nativeReplyActive = false
  function holding(value: boolean): void {
    if (!group || !!group.holding === value) return
    group.holding = value
    rpc.options.onBackgroundChange?.()
  }
  let boundary = false
  let last: RpcMessage | undefined
  let failure: RpcMessage | undefined
  function steer(inputId: string, text: string): void {
    display.checkCapacity()
    const request = rpc.send('session/prompt', { sessionId, prompt: input(text) })
    prompts.set(request, display.submit(inputId))
    holding(false)
  }
  function deliverHeldResults(): boolean {
    if (!group || !settled || prompts.size || !group.results?.length || group.stopping || compact || !nativeWaits().length) {
      return false
    }
    const items = group.results.splice(0)
    const text: string = continuation(items, DESKTOP.work.background)
    const request = rpc.send('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    prompts.set(request, null)
    holding(false)
    return true
  }
  function canDeliverMonitor(): boolean {
    return !!group && settled && !prompts.size && !rpc.waitingForInput && !nativeReplyActive &&
      !group.stopping && !group.results?.length && !compact && !rpc.signal?.aborted && nativeWaits().length > 0
  }
  function deliverMonitor(text: string): { ok: boolean; reason?: 'busy' | 'failed' } {
    if (!canDeliverMonitor()) return { ok: false, reason: 'busy' }
    try {
      const request = rpc.send('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
      prompts.set(request, null)
      holding(false)
      return { ok: true }
    } catch {
      return { ok: false, reason: 'failed' }
    }
  }
  if (group) {
    group.onResult = () => { queueMicrotask(() => { deliverHeldResults() }) }
    group.canDeliverMonitor = canDeliverMonitor
    group.deliverMonitor = deliverMonitor
    group.syncLocal = () => agents.sync()
  }
  rpc.options.onSteerReady?.(supportsSteer && !compact ? steer : null)
  let handedOff = false
  try {
    for (;;) {
      // The second reply has no matching JSON-RPC response. Mirror T3's
      // post-settle quiet periods and keep permissions and steering live.
      const waiting = settled && !prompts.size
      const held = waiting ? nativeWaits() : []
      const limits = DESKTOP.work.background
      const timeout = !waiting || held.some(t => t.kind === 'background_task') ? 0 :
        held.length ? limits.acpCommandIdleMs : replyOpen ? limits.acpReplyIdleMs : limits.acpSettleMs
      const msg = await stream.next(timeout)
      if (!msg) {
        if (prompts.size) continue
        for (const task of held) rpc.emit({ type: 'step', id: task.nativeId, kind: 'command',
          title: '执行命令', summary: task.label, detail: task.output, status: 'unknown', discard: true })
        holding(false)
        stream.close()
        agents.close('completed')
        if (plan?.status === 'running') rpc.emit({ ...plan, status: 'completed' })
        return { status: 'completed', ...(compacted && { compacted }) }
      }
      if (!msg.method && typeof msg.id === 'number' && prompts.has(msg.id)) {
        const steerInput = prompts.get(msg.id)
        prompts.delete(msg.id)
        if (steerInput) display.settle(steerInput, msg)
        if (!steerInput || !msg.error) {
          const reason = stopReason(msg)
          if (reason !== 'cancelled' && reason !== 'end_turn') failure = msg
          if (!last || (typeof last.id === 'number' && msg.id > last.id)) last = msg
          if (msg.id === id) boundary = true
        }
        if (prompts.size) continue
        stream.close()
        display.boundary()
        const remaining = [...tools.values()].filter(tool => !group || !(tool.background || tool.children))
        // agy can finish its prompt while a question on a native continuation
        // is still open. Keep the same RPC reader alive through the answer.
        if (rpc.options.provider === 'agy' && rpc.waitingForInput && !failure && stopReason(last) === 'end_turn') {
          settled = replyOpen = true
          nativeReplyActive = false
          continue
        }
        const finalResponse = failure || last
        if (!finalResponse) throw new ProtocolError('ACP 未返回可确认的结束原因。')
        let result = terminal(finalResponse, remaining)
        // A warning delivered as ordinary assistant text is only a manual retry hint.
        if (result.status === 'completed' && stream.suggestRetry()) {
          result = { ...result, retrySuggested: true }
          const session = rpc.options.transport?.session
          if (session && rpc.options.provider === 'agy') session.reapplyModel = true
        }
        if (result.status === 'completed' && nativeWaits().length) {
          settled = replyOpen = true
          nativeReplyActive = false
          if (!deliverHeldResults()) holding(true)
          continue
        }
        holding(false)
        if (result.status === 'completed' && group?.items.size) agents.sync()
        if (group && result.status === 'completed' && group.items.size) {
          handedOff = true
          const prevVerify = group.verify
          group.verify = () => {
            prevVerify?.()
            agents.sync()
          }
          const prevDispose = group.dispose
          group.dispose = () => {
            prevDispose?.()
            group.syncLocal = null
            agents.close(group.stopping ? 'cancelled' : group.lost ? 'failed' : 'completed')
          }
          group.receive = ({ method, params }) => {
            if (method !== 'session/update') return false
            const event = toAgyToolEvent(params?.update)
            if (params?.sessionId !== sessionId) {
              return agents.receive(params?.sessionId, event)
            }
            if (event?.sessionUpdate !== 'tool_call_update' || !isToken(event.toolCallId)) return false
            const prior = tools.get(event.toolCallId)
            if (!prior?.background && !prior?.children) return false
            updateTool(rpc, event, tools, agents)
            return true
          }
        } else {
          agents.close(result.status)
        }
        if (plan?.status === 'running') rpc.emit({ ...plan, status: result.status === 'completed' ? 'completed' : 'failed' })
        if (compacted && result.status === 'completed') result = { ...result, compacted: true }
        return result
      }
      if (msg.method && msg.id != null) {
        if (msg.method === 'elicitation/create' && rpc.options.provider === 'agy') {
          if (msg.params?.sessionId === sessionId) stream.close()
          rpc.handle({ id: msg.id }, { result: { action: 'cancel' } }, () => agyForm(rpc, msg.params))
        } else if (msg.method === 'session/request_permission') {
          if (msg.params?.sessionId === sessionId) stream.close()
          rpc.handle({ id: msg.id }, { result: cancelled }, () => permission(rpc, msg, tools))
        } else rpc.unsupported({ id: msg.id })
      } else if (msg.method === 'session/update') {
        const event = toAgyToolEvent(msg.params?.update)
        if (msg.params?.sessionId !== sessionId) {
          agents.receive(msg.params?.sessionId, event)
          continue
        }
        // usage_update ends a model reply. Do not split that reply at the
        // keystroke or mistake progress from an existing tool for a new reply.
        const kind = typeof event?.sessionUpdate === 'string' ? event.sessionUpdate : ''
        const isText = ['agent_message_chunk', 'agent_message', 'agent_thought_chunk', 'agent_thought'].includes(kind)
        const newTool = (kind === 'tool_call' || kind === 'tool_call_update') && !tools.has(typeof event?.toolCallId === 'string' ? event.toolCallId : '')
        if (waiting && (isText || newTool)) {
          replyOpen = true
          nativeReplyActive = true
        }
        if ((kind === 'compaction_update' || kind === 'compaction_summary_chunk') && event) {
          if (!isToken(event.compactionId)) continue
          stream.close()
          const compactionKey = 'compaction:' + event.compactionId
          const previous = compactions.get(compactionKey)
          if (previous && previous.status !== 'running') continue
          const status = event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled' ? event.status : 'running'
          let detail = previous?.detail || ''
          if (Array.isArray(event.summary)) {
            detail = event.summary
              .filter(c => isRecord(c) && c.type === 'text' && typeof c.text === 'string')
              .map(c => isRecord(c) && typeof c.text === 'string' ? c.text : '').join('\n')
          }
          if (kind === 'compaction_summary_chunk' && isRecord(event.content) && event.content.type === 'text' && typeof event.content.text === 'string') {
            detail += event.content.text
          }
          if (typeof event.error === 'string' && event.error) detail += '\n' + event.error
          const step: StepEvent = { type: 'step', id: compactionKey, kind: 'compaction', title: '压缩上下文', status,
            detail: detail.slice(0, DESKTOP.work.maxStepChars).toWellFormed() }
          if (kind === 'compaction_update' && status === 'completed') compacted = true
          compactions.set(compactionKey, step)
          rpc.emit(step)
          continue
        }
        if (kind === 'usage_update') {
          if (waiting && !held.length) replyOpen = false
          if (nativeReplyActive) {
            nativeReplyActive = false
            if (waiting) rpc.options.onBackgroundChange?.()
          }
          if (typeof event?.used === 'number' && Number.isFinite(event.used)) rpc.options.onUsage?.({ used: event.used, size: event.size })
          stream.close()
          boundary = true
        }
        if (isText || newTool) {
          if (newTool || boundary) stream.close()
          if (boundary) display.boundary()
          boundary = false
        }
        if (isText && event) stream.receive(event)
        else if (kind === 'plan' && event) {
          const next = agyPlan(event.entries)
          if (!next) continue
          stream.close()
          plan = next
          rpc.emit(plan)
        } else updateTool(rpc, event, tools, agents)
        if (waiting) holding(nativeWaits().length > 0)
      }
    }
  } finally {
    if (group) {
      if (group.onResult) group.onResult = null
      group.canDeliverMonitor = null
      group.deliverMonitor = null
      if (!handedOff) group.syncLocal = null
    }
    if (!handedOff) agents.close(rpc.signal?.aborted ? 'cancelled' : 'failed')
    // On EOF keep text and confirmed receipts. The queue owns unanswered inputs.
    display.boundary(true)
  }
}
