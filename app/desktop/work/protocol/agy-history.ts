// Read an agy child conversation via standard ACP v1 session/load.
// Strictly read-only: never prompts, approves, or follows unverified cwds.
import { sameDirectory } from '../project.ts'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { stepContent } from '../algorithms/step.ts'
import { agyStep, isTerminalToolStatus, mergeAgyToolFields, projectAgyStepMessage } from './agy-steps.ts'
import { extractAgyTextBlocks } from './agy-text.ts'
import { isRecord, isReference, isToken } from './rpc.ts'
import type { HistoryRpc } from './rpc-types.ts'
import {
  toAgyToolEvent,
  type AgyStepMessage,
  type AgyToolState,
  type AgyToolStatus,
} from './agy-types.ts'

const limits = DESKTOP.work
const body = (detail: string): string => stepContent({ detail }, limits).detail
const visibleKinds = new Set(['user_message', 'user_message_chunk', 'agent_message', 'agent_message_chunk', 'tool_call', 'tool_call_update'])

type HistoryItem = { readonly role: 'user' | 'assistant'; readonly text: string } | AgyStepMessage

interface HistoryAgent {
  readonly id: string
  readonly name: string
  readonly status: string
  readonly messages: HistoryItem[]
  readonly truncated: boolean
}

export interface AgyHistoryResult {
  readonly status: 'completed'
  readonly agents: HistoryAgent[]
}

export async function readAgyAgentHistory(rpc: HistoryRpc): Promise<AgyHistoryResult> {
  const { childSessionId, childId, cwd, name, status: recordedStatus, turnStatus } = rpc.options
  const empty: AgyHistoryResult = { status: 'completed', agents: [] }
  if (!isReference(childSessionId) || typeof cwd !== 'string' || !cwd) return empty
  const hello = await rpc.setup('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'chonkyfish_work', title: '大肥鱼工作台', version: '1.0.0' },
    clientCapabilities: {},
  })
  const caps = isRecord(hello.agentCapabilities) ? hello.agentCapabilities : {}
  const sessionCaps = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : undefined
  if (hello.protocolVersion !== 1 || (caps.loadSession !== true && !isRecord(sessionCaps?.load))) {
    return empty
  }
  rpc.setupDeadline('加载子会话超时（session/load）。')
  const loadId = rpc.send('session/load', { sessionId: childSessionId, cwd, mcpServers: [] })
  const items: HistoryItem[] = []
  const tools = new Map<string, AgyToolState>()
  const stepIndex = new Map<string, number>()
  let current: { role: 'user' | 'assistant'; key: string | null; text: string } | null = null
  let events = 0
  let frames = 0
  let truncated = false
  let streamTruncated = false
  function closeMessage(): void {
    if (!current) return
    const text = body(current.text)
    if (text) items.push({ role: current.role, text })
    current = null
  }
  function pushText(role: 'user' | 'assistant', text: string, chunk: boolean, messageId: unknown): void {
    if (!text) return
    const key = isToken(messageId) ? messageId : null
    if (current && current.role === role && (key ? current.key === key : chunk)) {
      current.text = (chunk ? current.text + text : text).slice(0, limits.maxMessageChars)
    } else {
      closeMessage()
      current = { role, key, text: text.slice(0, limits.maxMessageChars) }
    }
  }
  for (;;) {
    const msg = await rpc.next()
    if (msg.method) {
      if (msg.id != null) { rpc.unsupported({ id: msg.id }); continue }
      if (msg.method !== 'session/update' || msg.params?.sessionId !== childSessionId) continue
      const event = toAgyToolEvent(msg.params?.update)
      const kind = event?.sessionUpdate ?? ''
      if (++frames > limits.maxTurnEvents * 20) { truncated = streamTruncated = true; continue }
      if (!visibleKinds.has(kind) || !event) continue
      if (++events > limits.maxTurnEvents) { truncated = streamTruncated = true; continue }
      if (kind === 'user_message' || kind === 'user_message_chunk') {
        const chunk = kind === 'user_message_chunk'
        pushText('user', extractAgyTextBlocks(event.content, chunk), chunk, event.messageId)
      } else if (kind === 'agent_message' || kind === 'agent_message_chunk') {
        const chunk = kind === 'agent_message_chunk'
        pushText('assistant', extractAgyTextBlocks(event.content, chunk), chunk, event.messageId)
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        const id = event.toolCallId
        if (!isToken(id)) continue
        closeMessage()
        const tool = tools.get(id) ?? { status: 'pending' }
        mergeAgyToolFields(tool, event, limits.maxEntries)
        if (event._meta?.is_mcp_tool_call === true) tool.mcp = true
        const stepStatus: AgyToolStatus = isTerminalToolStatus(tool.status) ? tool.status : 'running'
        tools.set(id, tool)
        const step = agyStep(cwd, tool, event, stepStatus)
        if (!step) continue
        const entry = projectAgyStepMessage(step, limits)
        const existingIndex = stepIndex.get(id)
        if (existingIndex !== undefined) items[existingIndex] = entry
        else { stepIndex.set(id, items.length); items.push(entry) }
      }
      continue
    }
    if (msg.id !== loadId) continue
    if (msg.error || !isRecord(msg.result)) return empty
    if (msg.result.cwd != null && !sameDirectory(msg.result.cwd, cwd)) return empty
    break
  }
  closeMessage()
  const anyRunningTool = !streamTruncated && [...tools.values()].some(t => !isTerminalToolStatus(t.status))
  const lastRole = items.at(-1)?.role
  const status = turnStatus === 'running' && (anyRunningTool || (!recordedStatus && lastRole !== 'assistant'))
    ? 'running'
    : (recordedStatus || 'completed')
  const visible = items.length > limits.historyRows ? items.slice(-limits.historyRows) : items
  if (items.length > limits.historyRows) truncated = true
  return {
    status: 'completed',
    agents: [{ id: childId || childSessionId, name: name || '子智能体', status, messages: visible, truncated }],
  }
}
