import { contextLengths } from '../algorithms/call-monitor.ts'
import { isCompactCommand, isNativeCommand } from '../algorithms/composer.ts'
import { promptBlocks } from './attachments.ts'
// https://developers.openai.com/codex/app-server/ (v2).
import { sameDirectory } from '../project.ts'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { authError, isEffort, isRecord, isReference, isToken, ProtocolError } from './rpc.ts'
import { handleCodexApproval } from './codex-approval.ts'
import { handleCodexQuestion } from './questions.ts'
import { codexAgents } from './codex-agents.ts'
import { codexSteps } from './codex-steps.ts'
import { canShareCodexPolicy } from '../codex-environment.ts'
import { THREAD_UNLOAD_UNCONFIRMED_CODE } from './codex-multiplexer.ts'
import type {
  BrowserTool,
  MemorySnapshot,
  PromptBlock,
  RpcId,
  RpcMessage,
  RpcSetupHost,
  TurnResult,
  TurnRpc,
} from './rpc-types.ts'
import type {
  CodexAgentsHandle,
  CodexStepsHandler,
  CodexThreadParams,
  CodexThreadParamsInput,
} from './codex-types.ts'

type JsonRecord = Record<string, unknown>

interface PendingBrowserCall {
  readonly id: RpcId
  readonly callId: string
  readonly controller: AbortController
  readonly withdraw: () => boolean
}

function update(
  rpc: TurnRpc,
  msg: RpcMessage,
  streamed: Map<string, string | null>,
  steps: CodexStepsHandler,
): void {
  const { method, params: p } = msg
  if (method === 'item/agentMessage/delta' && typeof p?.delta === 'string' && p.delta && isToken(p.itemId)) {
    const previous = streamed.get(p.itemId)
    if (previous === null) return
    streamed.set(p.itemId, (previous ?? '') + p.delta)
    rpc.emit({ type: 'delta', id: p.itemId, text: p.delta })
  } else if (method === 'item/completed' && isRecord(p?.item) && p.item.type === 'agentMessage') {
    const { id, text } = p.item
    if (!isToken(id)) return
    const previous = streamed.get(id)
    streamed.set(id, null)
    if (previous === null) return
    const phase = p.item.delivery === 'async' ? 'async'
      : (p.item.phase === 'commentary' || p.item.phase === 'partial_answer' || p.item.phase === 'final_answer')
        ? p.item.phase
        : undefined
    if (typeof text === 'string' && text && text !== previous) {
      rpc.emit({ type: 'delta', id, text, ...(phase && { phase }), ...(previous && { replace: true }) })
    } else if (previous && phase) {
      rpc.emit({ type: 'delta', id, text: '', phase })
    }
  } else steps(msg)
}

// The app-server can wrap the service error as JSON in TurnError.message.
// Only use machine-readable fields. Never echo a server body into the timeline.
function unavailableModel(error: unknown): boolean {
  let detail: JsonRecord | undefined = isRecord(error) ? error : undefined
  if (typeof detail?.message === 'string' && detail.message.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(detail.message)
      if (isRecord(parsed) && isRecord(parsed.error)) detail = parsed.error
    } catch { /* Keep the structured error if the message is not JSON. */ }
  }
  return detail?.code === 'model_not_found' || detail?.subreason === 'model_not_in_accessible_catalog'
}

function failedTurn(error: unknown): { readonly status: 'failed'; readonly error: string } {
  const err = isRecord(error) ? error : undefined
  const data = isRecord(err?.data) ? err.data : undefined
  const info = data?.codexErrorInfo ?? err?.codexErrorInfo
  const unauthorized = info === 'unauthorized' ||
    (isRecord(info) && Object.values(info).some(value => isRecord(value) && value.httpStatusCode === 401))
  if (unauthorized) return { status: 'failed', error: authError }
  if (info === 'modelNotFound' || unavailableModel(data) || unavailableModel(err)) {
    return { status: 'failed', error: '当前账号无法使用该模型。请在输入框右下角选择模型列表中标记为「默认」的模型，再点击「重试」。' }
  }
  return { status: 'failed', error: 'Codex 执行失败，请检查连接和登录状态。' }
}

export async function initializeCodex(rpc: RpcSetupHost): Promise<void> {
  await rpc.setup('initialize', {
    clientInfo: { name: 'chonkyfish_work', title: '大肥鱼工作台', version: '1.0.0' },
    capabilities: { experimentalApi: true, requiredHumanApproval: true },
  })
  rpc.notify('initialized', {})
}

// Apply workbench permissions to both fresh and resumed threads. Keep local
// provider, tools, MCP servers, hooks and agent settings untouched.
export function threadParams({
  sessionId,
  model,
  changeModel,
  cwd,
  browserTool,
  codexThreadConfig,
}: CodexThreadParamsInput): CodexThreadParams {
  if (codexThreadConfig != null && !isRecord(codexThreadConfig)) {
    throw new ProtocolError('Codex 线程环境配置无效。')
  }
  const config = codexThreadConfig != null && isRecord(codexThreadConfig) && Object.keys(codexThreadConfig).length > 0
    ? { ...codexThreadConfig }
    : undefined
  return {
    ...(browserTool && !sessionId && { dynamicTools: [browserTool.spec] }),
    cwd, sandbox: 'danger-full-access',
    // "never" rejects app and browser access requests before they reach the user.
    approvalPolicy: { granular: { mcp_elicitations: true, request_permissions: false,
      rules: false, sandbox_approval: false, skill_approval: false } },
    approvalsReviewer: 'user',
    ...(model && (!sessionId || changeModel) && { model }),
    ...(sessionId && { threadId: sessionId, excludeTurns: true }),
    ...(config && { config }),
  }
}

// Codex thread/fork includes the boundary turn. Check the new tip before
// sending: older servers may silently ignore an unfamiliar lastTurnId.
async function nativeFork(rpc: TurnRpc, params: CodexThreadParams): Promise<JsonRecord | undefined> {
  const source = rpc.options.fork
  if (!source || rpc.options.sessionId) return
  try {
    const result = await rpc.setup('thread/fork', {
      ...params, threadId: source.sessionId, lastTurnId: source.nativeId, excludeTurns: true,
    })
    const thread = isRecord(result.thread) ? result.thread : undefined
    const id = thread?.id
    if (!isReference(id) || id === source.sessionId) return
    const tip = await rpc.setup('thread/turns/list', {
      threadId: id, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded',
    })
    const first = Array.isArray(tip.data) && isRecord(tip.data[0]) ? tip.data[0] : undefined
    if (first?.id === source.nativeId) return result
  } catch (error) {
    if (rpc.signal.aborted || !(error instanceof ProtocolError)) throw error
  }
}

async function canShareThreadEnv(rpc: TurnRpc, cwd: string | undefined): Promise<boolean> {
  let result: JsonRecord
  try {
    result = await rpc.setup('config/read', { cwd, includeLayers: true })
  } catch (error) {
    if (rpc.signal.aborted || (error as { constructor?: unknown } | null)?.constructor !== ProtocolError) throw error
    return false
  }
  return Array.isArray(result.layers) && Boolean(canShareCodexPolicy(result.config, result.layers))
}

async function openThread(rpc: TurnRpc): Promise<boolean | null> {
  const { sessionId, model } = rpc.options
  if (rpc.options.transport?.session) {
    const previous = rpc.options.transport.session
    rpc.session(previous.sessionId, previous.model)
    return false
  }
  await initializeCodex(rpc)
  const params = threadParams(rpc.options)
  if (params.config && !(await canShareThreadEnv(rpc, params.cwd))) return null
  const fork = await nativeFork(rpc, params)
  if (!fork && rpc.options.handoffError) throw new ProtocolError(rpc.options.handoffError)
  let unloadUnconfirmed = false
  let result: JsonRecord
  try {
    result = fork ?? await rpc.setup(
      sessionId ? 'thread/resume' : 'thread/start',
      params,
      sessionId
        ? error => {
          // The same Invalid Request code covers distinct failures. Never
          // expose raw server text or open a replacement thread for either.
          if (error?.code === -32600 && typeof error.message === 'string') {
            if (/already has an active writer/i.test(error.message)) {
              throw new ProtocolError('原会话仍被其他 Codex 进程占用，未发送本轮消息。请在会话释放后重试。')
            }
            if (/no rollout found for thread id/i.test(error.message)) {
              throw new ProtocolError('Codex 找不到原会话的历史记录，未发送本轮消息。')
            }
          }
          if (params.config && error?.code === THREAD_UNLOAD_UNCONFIRMED_CODE) {
            unloadUnconfirmed = true
            return 'Codex 会话环境尚未卸载。'
          }
        }
        : undefined,
    )
  } catch (error) {
    if (unloadUnconfirmed && !rpc.signal.aborted && !rpc.submitted) return null
    throw error
  }
  const thread = isRecord(result.thread) ? result.thread : undefined
  if (rpc.options.fork && thread?.id === rpc.options.fork.sessionId) throw new ProtocolError('Codex 未创建独立会话。')
  if ([result.cwd, thread?.cwd].some(path => path != null && !sameDirectory(path, params.cwd))) {
    throw new ProtocolError('Codex 返回的工作目录与所选项目不一致，未发送任务。')
  }
  rpc.session(thread?.id, model)
  if (rpc.options.transport) rpc.options.transport.session = rpc.identity
  return !!fork
}

// v2 uses two distinct identifiers: the transport request ID can be a
// number or a string, whereas the dynamic tool's callId is its item ID.
// Track only authorized browser requests. Approvals own their own lifetime.
function browserCalls(rpc: TurnRpc, threadId: string, tool: BrowserTool) {
  const pending = new Map<RpcId, PendingBrowserCall>()
  const failed = (text: string) => ({ success: false, contentItems: [{ type: 'inputText', text }] })
  const denied = failed('Browser tool unavailable for this request.')
  const isBrowser = (p: JsonRecord | undefined): boolean => p?.namespace == null && p?.tool === tool.spec.name
  const byItem = (callId: unknown): PendingBrowserCall | undefined => {
    for (const call of pending.values()) if (call.callId === callId) return call
  }
  function withdraw(call: PendingBrowserCall | undefined): void {
    if (!call) return
    pending.delete(call.id)
    if (call.withdraw()) call.controller.abort()
  }
  function completed(item: unknown): void {
    if (!isRecord(item) || item.type !== 'dynamicToolCall' || !isBrowser(item)) return
    if (item.success === false || item.status === 'failed' || item.status === 'cancelled' || item.status === 'completed') {
      withdraw(byItem(item.id))
    }
  }
  return {
    request(msg: RpcMessage, turnId: string | undefined, matches: boolean | undefined): void {
      const { params: p, id } = msg
      if (id == null) return
      if (!turnId || !matches || p?.threadId !== threadId || p.turnId !== turnId ||
          !isBrowser(p) || !isToken(p.callId) || byItem(p.callId)) {
        rpc.handle({ id }, { result: denied }, () => denied)
        return
      }
      const controller = new AbortController()
      const caller = AbortSignal.any([rpc.signal, controller.signal])
      const handle = rpc.handle({ id }, { result: denied }, async () => {
        try { return await tool.call(p.arguments, caller) }
        catch (error) {
          const message = error instanceof Error ? error.message : ''
          return failed(message || 'Browser action failed.')
        }
      })
      if (!handle) return
      pending.set(id, { id, callId: p.callId, controller, withdraw: handle.withdraw })
      handle.done.then(() => pending.delete(id))
    },
    resolved(p: JsonRecord | undefined, turnId: string | undefined): void {
      // serverRequest/resolved has threadId and requestId but no turnId in v2.
      if (p?.threadId === threadId && (p.turnId == null || p.turnId === turnId)) {
        const reqId = p.requestId
        if (typeof reqId === 'number' || typeof reqId === 'string') withdraw(pending.get(reqId))
      }
    },
    completed,
    end(turn: JsonRecord): void {
      if (Array.isArray(turn.items)) for (const item of turn.items) completed(item)
      // The server no longer expects a response after a failed or interrupted
      // turn. A successful turn without a terminal tool event still has to
      // pass assertIdle, rather than hiding an unconfirmed browser action.
      if (turn.status === 'interrupted' || turn.status === 'failed') {
        for (const call of pending.values()) withdraw(call)
      }
    },
  }
}

export async function codex(rpc: TurnRpc): Promise<TurnResult> {
  const { effort, text, handoff } = rpc.options
  if (effort != null && effort !== '' && !isEffort(effort)) throw new ProtocolError('Codex 思考强度无效。')
  const forked = await openThread(rpc)
  if (forked === null) return { forceExclusive: true }
  if (forked) rpc.options.onNativeFork?.()
  const threadId = rpc.identity.sessionId
  if (!threadId) throw new ProtocolError('Codex 未返回有效会话。')
  const browser = rpc.options.browserTool && browserCalls(rpc, threadId, rpc.options.browserTool)
  const compact = isCompactCommand(text)
  const native = isNativeCommand(text)
  const input: PromptBlock[] = []
  if (handoff && !forked) input.push({ type: 'text', text: handoff + '\n\nUser message:\n' })
  input.push(...promptBlocks(text, 'codex', rpc.options))
  const memory: MemorySnapshot = rpc.options.prepareMemory?.() ?? rpc.options
  const blocks: Record<string, string> = {}
  if (!native && !rpc.options.sessionId && rpc.options.workbenchInstructions) {
    blocks.fish_instructions = rpc.options.workbenchInstructions
  }
  if (!native && rpc.options.panelInstructions) {
    blocks.fish_panel = rpc.options.panelInstructions
  }
  if (rpc.options.waitInstructions) blocks.fish_wait = rpc.options.waitInstructions
  if (rpc.options.visualInstructions) blocks.fish_visual = rpc.options.visualInstructions
  if (rpc.options.browserInstructions) blocks.fish_browser = rpc.options.browserInstructions
  if (rpc.options.agentInstructions) blocks.fish_agents = rpc.options.agentInstructions
  if (!native && (!rpc.options.sessionId || memory.injectMemory) && memory.memoryInstructions) {
    blocks.fish_memory = memory.memoryInstructions
  }
  const updateText = native ? '' : memory.memoryUpdate || ''
  if (updateText) {
    rpc.send('thread/inject_items', { threadId, items: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: '<fish_memory_update>\n' + updateText + '\n</fish_memory_update>' }] }] })
  }
  const context = Object.fromEntries(Object.entries(blocks).map(([key, value]) => [key, { kind: 'application', value }]))
  const id = compact
    ? rpc.start('thread/compact/start', { threadId })
    : rpc.start('turn/start', {
      threadId, input, ...(Boolean(effort) && { effort }),
      ...(Object.keys(context).length && { additionalContext: context }),
    })
  if (!native) rpc.options.onContext?.(contextLengths(blocks, memory, updateText))
  if (!compact && handoff && !forked) rpc.options.onHandoff?.()
  rpc.deadline(DESKTOP.work.cliStartTimeoutMs, 'Codex 未能确认开始本轮。')
  let accepted = false
  let compactTurn: JsonRecord | undefined
  let compacted = false
  let turnId: string | undefined
  let agents: CodexAgentsHandle | undefined
  let steps: CodexStepsHandler | undefined
  let bufferedBytes = 0
  let bufferedHead = 0
  const buffered: (RpcMessage | undefined)[] = []
  const streamed = new Map<string, string | null>()
  const steers = new Set<string>()
  const requests = new Map<RpcId, string>()

  function steer(clientUserMessageId: string, steerText: string): void {
    const steerInput = promptBlocks(steerText, 'codex', rpc.options)
    steers.add(clientUserMessageId)
    const request = rpc.send('turn/steer', {
      threadId, expectedTurnId: turnId, clientUserMessageId, input: steerInput,
    })
    requests.set(request, clientUserMessageId)
  }

  for (;;) {
    let msg: RpcMessage
    if (turnId && bufferedHead < buffered.length) {
      msg = buffered[bufferedHead]!
      buffered[bufferedHead++] = undefined
      if (bufferedHead === buffered.length) { buffered.length = 0; bufferedHead = 0 }
    } else {
      msg = await rpc.next()
    }
    // compact/start acknowledges with {}. The turn id arrives separately,
    // and either notification may reach us first.
    if (compact && !turnId) {
      if (msg.method === 'turn/started' && msg.params?.threadId === threadId && isRecord(msg.params.turn)) {
        compactTurn = msg.params.turn
      }
      if (!msg.method && msg.id === id && !msg.error) {
        accepted = true
        if (!compactTurn) continue
      }
      if (accepted && compactTurn) msg = { id, result: { turn: compactTurn } }
    }
    if (!msg.method) {
      // An ACK can precede a Stop that drops the steer. Only a userMessage
      // recorded in this exact thread/turn proves delivery, even before ACK.
      if (msg.id != null && requests.has(msg.id)) {
        const inputId = requests.get(msg.id)!
        requests.delete(msg.id)
        if (msg.error && steers.delete(inputId)) rpc.emit({ type: 'steerFailed', id: inputId })
        continue
      }
      if (msg.id !== id || turnId) continue
      if (msg.error) return failedTurn(msg.error)
      const result = isRecord(msg.result) ? msg.result : undefined
      const turn = isRecord(result?.turn) ? result.turn : undefined
      const nextTurnId = turn?.id
      if (!isReference(nextTurnId)) throw new ProtocolError('Codex 未返回有效轮次。')
      turnId = nextTurnId
      rpc.options.onNativeTurn?.(turnId)
      agents = codexAgents(rpc, threadId, turnId)
      steps = codexSteps(rpc, agents)
      const confirmedTurnId = turnId
      rpc.interrupt = () => rpc.send('turn/interrupt', { threadId, turnId: confirmedTurnId })
      if (rpc.signal.aborted) rpc.interrupt()
      else {
        rpc.deadline(0)
        if (!compact) rpc.options.onSteerReady?.(steer)
      }
      continue
    }
    const { params: p } = msg
    // Some versions publish events before the turn/start result. Bind only
    // to its confirmed turn id and never authorize actions against history.
    if (!turnId && (p?.threadId || msg.method === 'thread/started')) {
      bufferedBytes += Buffer.byteLength(JSON.stringify(msg))
      if (bufferedBytes > DESKTOP.work.maxFrameBytes || buffered.length - bufferedHead >= DESKTOP.work.maxTurnEvents) {
        throw new ProtocolError('Codex 启动消息过多。')
      }
      buffered.push(msg)
      continue
    }
    if (msg.method === 'thread/tokenUsage/updated' && p?.threadId === threadId && (!p.turnId || p.turnId === turnId) && isRecord(p.tokenUsage)) {
      const last = isRecord(p.tokenUsage.last) ? p.tokenUsage.last : undefined
      const total = isRecord(p.tokenUsage.total) ? p.tokenUsage.total : undefined
      rpc.options.onUsage?.({ used: last?.totalTokens, size: p.tokenUsage.modelContextWindow, total: total?.totalTokens })
    }
    if (msg.method === 'account/rateLimits/updated' && isRecord(p?.rateLimits)) {
      const primary = isRecord(p.rateLimits.primary) ? p.rateLimits.primary : undefined
      const secondary = isRecord(p.rateLimits.secondary) ? p.rateLimits.secondary : undefined
      rpc.options.onUsage?.({ primary: primary?.usedPercent, secondary: secondary?.usedPercent })
    }
    const matches = agents?.matches(msg)
    if (browser && msg.method === 'serverRequest/resolved' && msg.id == null) {
      browser.resolved(p, turnId)
      continue
    }
    if (browser && msg.method === 'item/tool/call' && msg.id != null) {
      browser.request(msg, turnId, matches)
      continue
    }
    if (handleCodexQuestion(rpc, msg, matches)) continue
    if (handleCodexApproval(rpc, msg, matches)) continue
    if (msg.id != null) { rpc.unsupported({ id: msg.id }); continue }
    if (!matches || p?.threadId !== threadId) continue
    const item = isRecord(p.item) ? p.item : undefined
    if (msg.method === 'item/completed') browser?.completed(item)
    if ((msg.method === 'item/started' || msg.method === 'item/completed') && item?.type === 'userMessage') {
      if (typeof item.clientId === 'string' && steers.delete(item.clientId)) rpc.emit({ type: 'steered', id: item.clientId })
      continue
    }
    if (msg.method === 'item/completed' && item?.type === 'contextCompaction') compacted = true
    const turn = isRecord(p.turn) ? p.turn : undefined
    if (msg.method === 'turn/completed' && turn && turn.id === turnId) {
      browser?.end(turn)
      steps!(msg)
      // Codex drops developer messages on compaction and sends unchanged
      // additionalContext only once. Injecting mid-turn would sample again.
      let memoryFingerprint: string | undefined
      if (compacted && !rpc.signal.aborted) {
        const latest = rpc.options.restoreMemory?.()
        if (rpc.options.restoreMemory) {
          delete blocks.fish_memory
          if (latest?.memoryInstructions) blocks.fish_memory = latest.memoryInstructions
        }
        const items = Object.entries(blocks).map(([key, value]) => ({
          type: 'message', role: 'developer',
          content: [{ type: 'input_text', text: '<' + key + '>' + value + '</' + key + '>' }],
        }))
        // A failed restoration cannot change the outcome of an already completed turn.
        if (items.length) {
          try {
            rpc.send('thread/inject_items', { threadId, items })
            memoryFingerprint = latest?.fingerprint
            if (!native) rpc.options.onContext?.(contextLengths(blocks, latest ?? memory))
          } catch { /* Resend the baseline next turn. */ }
        }
      }
      if (turn.status === 'completed') {
        if (rpc.options.background?.items.size) retainCodexWork(rpc, threadId, turnId!, agents!, steps!)
        return { status: 'completed', ...((compacted || compact) && { compacted: true, memoryFingerprint }) }
      }
      if (turn.status === 'interrupted') return { status: 'cancelled' }
      if (turn.status === 'failed') return { ...failedTurn(turn.error), protocolTurnEnded: true }
      throw new ProtocolError('Codex 未确认本轮结果。')
    } else update(rpc, msg, streamed, steps!)
  }
}

// As in CodexAdapterV2, retain only the linked children and commands, never
// another turn's text, approvals or tools. Late frames use the original parser.
function retainCodexWork(
  rpc: TurnRpc,
  threadId: string,
  turnId: string,
  agents: CodexAgentsHandle,
  steps: CodexStepsHandler,
): void {
  const group = rpc.options.background!
  const transport = rpc.transport
  const commands = () => [...group.items.values()].filter(t => t.native && t.kind === 'command')
  group.receive = (msg: RpcMessage): boolean => {
    const p = msg.params
    if (!p) return false
    const turn = isRecord(p.turn) ? p.turn : undefined
    if (p.threadId !== threadId) {
      if (!group.items.has('agent:' + String(p.threadId))) return false
      if ((p.rootTurnId ?? turn?.rootTurnId ?? turnId) !== turnId) return false
      agents.matches(msg)
      return true
    }
    if ((p.turnId ?? turn?.id) !== turnId) return false
    if (!agents.matches(msg)) return true
    const item = isRecord(p.item) ? p.item : undefined
    if (item?.type === 'subAgentActivity' || item?.type === 'collabAgentToolCall' ||
        group.items.has('step:' + String(item?.id ?? p.itemId))) steps(msg)
    return true
  }
  group.interrupt = (): void => {
    for (const task of commands()) {
      if (!task.processId) continue
      void transport.request('thread/backgroundTerminals/terminate', { threadId, processId: task.processId })
        .then(result => { if (isRecord(result) && result.terminated) cancel(task) })
        .catch(() => group.close(true))
    }
    for (const task of group.items.values()) {
      if (task.kind !== 'subagent' || !task.nativeId) continue
      const childTurn = agents.childTurn(task.nativeId)
      if (childTurn) void transport.request('turn/interrupt', { threadId: task.nativeId, turnId: childTurn })
    }
  }

  function cancel(task: { readonly nativeId?: string; readonly label?: string; readonly output?: string }): void {
    rpc.emit({
      type: 'step', id: task.nativeId, kind: 'command', title: '执行命令',
      summary: task.label, detail: task.output, status: 'cancelled', discard: true,
    })
  }

  const prevSync = group.syncLocal
  group.syncLocal = (): void => {
    prevSync?.()
    if (!group.active || group.stopping || group.lost) return
    const stepIds: string[] = []
    for (const task of group.items.values()) {
      if (task.native && task.kind !== 'subagent' && task.nativeId) stepIds.push(task.nativeId)
    }
    if (stepIds.length) steps.flush?.(stepIds)
  }
  const prevDispose = group.dispose
  group.dispose = (): void => {
    prevDispose?.()
    group.syncLocal = null
  }

  // A missing item/completed doesn't prove a process is alive. Query once,
  // off the frame reader, only for outstanding commands, never on send.
  if (!commands().length) return
  async function reconcile(): Promise<void> {
    let cursor: unknown
    const running = new Set<string>()
    for (let page = 0; page < DESKTOP.work.background.maxPages; page++) {
      const result = await transport.request('thread/backgroundTerminals/list', { threadId, ...(cursor ? { cursor } : undefined) })
      if (!isRecord(result) || !Array.isArray(result.data) || !group.active || group.stopping) return
      for (const terminal of result.data) {
        const entry = isRecord(terminal) ? terminal : undefined
        if (!isToken(entry?.processId)) return
        running.add(entry.processId)
      }
      cursor = result.nextCursor
      if (cursor == null) break
      if (!isToken(cursor) || page + 1 === DESKTOP.work.background.maxPages) return
    }
    const liveIds = new Set(running)
    for (const pending of transport.background) {
      for (const task of pending.items.values()) if (task.processId) running.delete(task.processId)
    }
    for (const task of commands()) {
      if (!task.processId && running.size) continue
      if (task.processId && liveIds.has(task.processId)) continue
      cancel(task)
    }
  }
  group.verify = () => reconcile().catch(() => group.close(true))
}
