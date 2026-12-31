// One independent conversation per linked child. A V2 turn can start before
// the parent announces it. Buffer its public messages until both links agree.
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { stepContent } from '../algorithms/step.ts'
import { isRecord, isReference, isToken } from './rpc.ts'
import { publicChildItem } from './codex-steps.ts'
import type { AgentEvent, AgentStatus, ConnectionOptions, RpcMessage } from './rpc-types.ts'
import type { CodexAgentsHandle, CodexChildMessage } from './codex-types.ts'

type JsonRecord = Record<string, unknown>

interface StreamState {
  readonly item: JsonRecord
  text: string
  last?: number
}

interface ChildRun {
  readonly id: string
  readonly invocation: string
  status: AgentStatus
  readonly messages: Map<string, CodexChildMessage>
  readonly streams: Map<string, StreamState>
  readonly completed: Set<string>
  linked?: boolean
  sentStatus?: AgentStatus
  sentName?: string
  name?: string
  turn?: string
  requested?: unknown
  expected?: string
  provisional?: boolean
  legacy?: boolean
  verified?: boolean
  done?: boolean
  closed?: boolean
  prompt?: string
}

const limits = DESKTOP.work
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
let nextInvocation = 0

const create = (id: string): ChildRun => ({
  id, invocation: id + '#' + (++nextInvocation), status: 'running',
  messages: new Map(), streams: new Map(), completed: new Set(),
})

function terminal(status: unknown): AgentStatus | undefined {
  switch (status) {
    case 'completed': return 'completed'
    case 'failed': case 'errored': case 'notFound': return 'failed'
    case 'cancelled': case 'interrupted': case 'shutdown': return 'cancelled'
  }
}

function hasRole(messages: Map<string, CodexChildMessage>, role: CodexChildMessage['role']): boolean {
  for (const message of messages.values()) if (message.role === role) return true
  return false
}

const shortSummary = (summary: string): string => stepContent({ summary }, limits).summary

export function codexAgents(
  rpc: { readonly options: Pick<ConnectionOptions, 'cwd'>; emit(event: AgentEvent): void },
  root: string,
  rootTurn: string,
): CodexAgentsHandle {
  const names = new Map<string, string>()
  const children = new Map<string, ChildRun>()
  const seen = new Set<string>()
  const project = (item: unknown, previous?: CodexChildMessage, done?: boolean): CodexChildMessage | undefined =>
    publicChildItem(item, rpc.options.cwd, previous, done)
  const messageKey = (run: ChildRun, id: string): string => (run.turn || 'collab') + '/' + id

  function publish(run: ChildRun, message?: CodexChildMessage): void {
    if (!run.linked) return
    const name = run.name || names.get(run.id) || ''
    if (!message && run.sentStatus === run.status && run.sentName === name) return
    run.sentName = name
    run.sentStatus = run.status
    rpc.emit({
      type: 'agent', agentId: run.id, invocationId: run.invocation, nativeTurnId: rootTurn, name, status: run.status,
      ...(message && { message }),
    })
  }

  function append(run: ChildRun, message: CodexChildMessage | undefined): void {
    if (!message) return
    // Native item IDs can repeat on a follow-up turn.
    const id = messageKey(run, message.id)
    const previous = run.messages.get(id)
    if (previous?.text === message.text && previous.status === message.status) return
    const next: CodexChildMessage = { ...message, id }
    run.messages.set(id, next)
    publish(run, next)
  }

  function link(run: ChildRun): void {
    const first = !run.linked
    run.linked = true
    children.set(run.id, run)
    publish(run)
    if (first) for (const message of run.messages.values()) publish(run, message)
  }

  function emit(item: JsonRecord): void {
    if (item.type === 'subAgentActivity') {
      const id = item.agentThreadId
      if (!isReference(id) || id === root) return
      let run = children.get(id)
      // `interacted` records an invitation, but a retained child may still
      // belong to another parent turn. Keep it provisional until scoped start.
      const provisional = item.kind === 'interacted' &&
        (!run || (run.done && (!run.verified || !run.turn || (run.linked && run.requested !== item.id))))
      if (provisional) run = create(id)
      run ??= create(id)
      if (item.kind === 'started' || item.kind === 'interacted') {
        if (run.done && run.requested && run.requested !== item.id) run = create(id)
        run.requested = item.id
        if (item.kind === 'started') run.provisional = false
      } else {
        if (item.kind === 'completed' && typeof item.id === 'string' && item.id.startsWith('subagent-completed-')) {
          const target = item.id.slice('subagent-completed-'.length)
          if (!isReference(target) || (run.turn && run.turn !== target)) return
          run.expected = target
        }
        // "completed" on the parent closes the activity. The child's own
        // turn still determines whether that work succeeded.
        if (!run.done) run.status = terminal(item.kind) ?? run.status
        run.closed = run.status !== 'running'
      }
      if (isToken(item.agentPath)) run.name = shortSummary(item.agentPath)
      if (item.kind === 'interacted' && (provisional || run.provisional)) {
        run.provisional = true
        children.set(id, run)
        return
      }
      link(run)
      return
    }
    // Older app-servers send explicit receivers, prompts and results on a
    // parent collab call. A wait without receivers does not create a row.
    const states = isRecord(item.agentsStates) ? item.agentsStates : {}
    const receivers = new Set(list(item.receiverThreadIds))
    for (const id of new Set([...receivers, ...Object.keys(states)])) {
      if (!isReference(id) || id === root) continue
      let run = children.get(id)
      const prompt = receivers.has(id) &&
        (item.tool === 'spawnAgent' || item.tool === 'sendInput' || item.tool === 'followupTask')
      if (!run && !prompt) continue
      if (!run || (prompt && run.done && run.requested && run.requested !== item.id)) run = create(id)
      if (prompt) {
        run.legacy = true
        run.requested = item.id
      }
      const state = isRecord(states[id]) ? states[id] : undefined
      run.status = terminal(state?.status) ?? run.status
      if (run.status !== 'running') run.closed = true
      if (prompt && item.prompt && !hasRole(run.messages, 'user')) {
        const initial = project({ id: item.id, type: 'userMessage', content: [{ type: 'text', text: item.prompt }] })
        run.prompt = initial?.text
        append(run, initial)
      }
      if (state?.message && !hasRole(run.messages, 'assistant')) {
        append(run, project({ id: 'result', type: 'agentMessage', text: state.message }))
      }
      link(run)
    }
  }

  function itemEvent(run: ChildRun, rawItem: unknown, done: boolean): void {
    if (!isRecord(rawItem) || !isToken(rawItem.id) || run.completed.has(rawItem.id)) return
    let item = rawItem
    const stream = run.streams.get(rawItem.id)
    if (done) {
      run.completed.add(rawItem.id)
      run.streams.delete(rawItem.id)
      if (stream && !item.text) item = { ...item, text: stream.text }
    } else if (item.type === 'agentMessage') {
      run.streams.set(rawItem.id, { item, text: '' })
    }
    const message = project(item, run.messages.get(messageKey(run, rawItem.id)), done)
    if (message?.role === 'user' && run.prompt === message.text) return
    if (message?.role === 'step' && !done) message.status = 'running'
    append(run, message)
  }

  function child({ method, params: p, id }: RpcMessage & { readonly params: JsonRecord }, threadId: string): boolean {
    const turnObj = isRecord(p.turn) ? p.turn : undefined
    let run = children.get(threadId)
    if (method === 'turn/started' && id == null) {
      const turn = turnObj?.id
      // Some older versions omit rootTurnId. An explicit parent receiver
      // binds those events. Never use an unconfirmed child for approvals.
      const rootMatches = turnObj?.rootTurnId === rootTurn
      // A provisional V2 interaction is not a receiver binding. Let only a
      // scoped start claim it; legacy parent `started` bindings remain valid.
      if (run?.provisional && !rootMatches) return false
      if (!rootMatches && !(run?.requested && turnObj?.rootTurnId === undefined)) return false
      if (run?.done && rootMatches && run.turn !== turn) run = create(threadId)
      if (!isReference(turn) || turn === rootTurn || seen.has(turn) || run?.turn ||
          (run?.expected && run.expected !== turn)) return false
      run ??= create(threadId)
      run.turn = turn
      run.verified = rootMatches || !!run.legacy
      if (rootMatches && run.provisional) {
        // Publish only after both the parent invitation and child root agree.
        run.provisional = false
        link(run)
      }
      seen.add(turn)
      children.set(threadId, run)
    }
    if (!run?.turn || run.done) return false
    const authorized = !!run.requested && !!run.verified && !run.closed
    if (method === 'mcpServer/elicitation/request' && p.turnId == null) return authorized
    if ((p.turnId ?? turnObj?.id) !== run.turn) return false
    if (id != null) return authorized
    if (method === 'item/started' || method === 'item/completed') {
      itemEvent(run, p.item, method === 'item/completed')
    } else if (method === 'item/agentMessage/delta') {
      const stream = typeof p.itemId === 'string' ? run.streams.get(p.itemId) : undefined
      if (stream && typeof p.delta === 'string') {
        stream.text = (stream.text + p.delta).slice(0, limits.maxMessageChars)
        const now = Date.now()
        if (!stream.last || now - stream.last >= limits.pushDelayMs) {
          stream.last = now
          append(run, project({ ...stream.item, text: stream.text }))
        }
      }
    } else if (method === 'turn/completed' && turnObj?.id === run.turn) {
      for (const item of list(turnObj.items)) itemEvent(run, item, true)
      for (const stream of run.streams.values()) append(run, project({ ...stream.item, text: stream.text }))
      run.done = true
      run.status = terminal(turnObj.status) ?? run.status
      publish(run)
    }
    return authorized && !run.done
  }

  function matches(msg: RpcMessage): boolean {
    const { method, params: p, id } = msg
    if (!p) return false
    if (method === 'thread/started' && id == null) {
      const thread = isRecord(p.thread) ? p.thread : undefined
      const source = isRecord(thread?.source) ? thread.source : undefined
      const subAgent = isRecord(source?.subAgent) ? source.subAgent : undefined
      const spawn = isRecord(subAgent?.thread_spawn) ? subAgent.thread_spawn : undefined
      const parent = thread?.parentThreadId ?? spawn?.parent_thread_id
      if (parent === root && isReference(thread?.id) && isToken(thread.agentNickname)) {
        names.set(thread.id, shortSummary(thread.agentNickname))
        const run = children.get(thread.id)
        if (run) publish(run)
      }
      return false
    }
    const turnObj = isRecord(p.turn) ? p.turn : undefined
    if (!isReference(p.threadId) || (turnObj?.rootTurnId != null && turnObj.rootTurnId !== rootTurn) ||
        (p.rootTurnId != null && p.rootTurnId !== rootTurn) ||
        (p.turnId != null && turnObj?.id != null && p.turnId !== turnObj.id)) return false
    if (p.threadId !== root) return child({ ...msg, params: p }, p.threadId)
    return (method === 'mcpServer/elicitation/request' && p.turnId == null) || (p.turnId ?? turnObj?.id) === rootTurn
  }

  return { matches, emit, childTurn: (id: string) => children.get(id)?.turn }
}
