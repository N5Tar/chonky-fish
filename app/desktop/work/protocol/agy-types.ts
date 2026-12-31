import { isRecord } from './rpc.ts'
import type { AgentEvent, AgentStatus, ConnectionOptions, DeltaEvent, RpcMessage, RuntimeInfo, SessionIdentity, StepEvent } from './rpc-types.ts'

export type { RuntimeInfo as AgyRuntime } from './rpc-types.ts'

export function toAgyToolEvent(value: unknown): AgyToolEvent | undefined {
  if (!isRecord(value)) return undefined
  return {
    ...value,
    sessionUpdate: typeof value.sessionUpdate === 'string' ? value.sessionUpdate : undefined,
  }
}

export interface AgyToolLocation {
  readonly path?: unknown
  readonly line?: unknown
}

export interface AgyCuaProjection {
  readonly kind: 'computer'
  readonly title: string
  readonly summary: string
  readonly appId?: string
}

export interface AgyToolInputSummary {
  readonly command?: string
  readonly query?: string
  readonly path?: string
  readonly image?: string
  readonly url?: string
  readonly cwd?: string
}

export interface AgyToolState {
  status: string
  name?: unknown
  kind?: unknown
  title?: unknown
  mcp?: boolean | { readonly server?: unknown; readonly tool?: unknown }
  server?: unknown
  locations?: AgyToolLocation[]
  rawInput?: unknown
  input?: AgyToolInputSummary
  cuaPrevious?: AgyCuaProjection
  changed?: string
  exitCode?: number
  durationMs?: number
  output?: string
  raw?: string | null
  preview?: string | null
  diffs?: Set<string>
  daemon?: boolean
  schedule?: boolean
  background?: boolean
  children?: AgyAgentCard[]
}

export interface AgyToolEvent {
  readonly sessionUpdate?: string
  readonly toolCallId?: unknown
  readonly name?: unknown
  readonly kind?: unknown
  readonly title?: unknown
  readonly status?: unknown
  readonly locations?: unknown
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly content?: unknown
  readonly messageId?: unknown
  readonly _meta?: Record<string, unknown>
  readonly entries?: unknown
  readonly compactionId?: unknown
  readonly summary?: unknown
  readonly error?: unknown
  readonly used?: unknown
  readonly size?: unknown
}

export type AgyStepKind = 'command' | 'read' | 'search' | 'list' | 'edit' | 'web' | 'mcp' | 'tool' | 'computer'
export type AgyTerminalToolStatus = 'completed' | 'failed'
export type AgyToolStatus = AgyTerminalToolStatus | 'running'

export interface AgyStep extends StepEvent {
  readonly kind: AgyStepKind
  readonly summary: string
  readonly status: AgyToolStatus
  readonly detail: string
  readonly exitCode?: number
  readonly durationMs?: number
  backgroundKind?: 'background_task' | 'command'
  awaited?: boolean
  discard?: boolean
}

export interface AgyPlanStep extends StepEvent {
  readonly id: 'turn/plan'
  readonly kind: 'plan'
  readonly title: '执行计划'
  readonly status: 'running' | 'completed' | 'failed'
  readonly summary: string
  readonly detail: string
}

export interface AgyStepMessage {
  readonly id?: string
  readonly role: 'step'
  readonly kind: AgyStepKind
  readonly title: string
  readonly summary: string
  readonly text: string
  readonly status: AgyToolStatus
  readonly exitCode?: number
  readonly durationMs?: number
  readonly viewedImagePath?: string
  readonly appId?: string
}

export interface AgyAgentMessage {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
}

export type AgyAgentEventMessage = AgyAgentMessage | AgyStepMessage

export interface AgyAgentCard {
  readonly native: boolean
  readonly asyncLaunch: boolean
  readonly reused: boolean
  readonly recipient: string
  readonly toolCallId: string
  readonly agentId: string
  name: string
  prompt: string
  promptForMatch: string
  promptSummary: { readonly totalBytes: number; readonly prefixBytes: number; readonly prefixDigest: string } | null
  readonly identity: {
    readonly toolName: string
    readonly name: string
    readonly promptDigest: string
    readonly hasPrompt: boolean
  }
  readonly tools: Map<string, AgyToolState>
  minCompletionLine: number
  terminal: boolean
  session?: string
  bindingSource?: string
  status?: AgentStatus | string
  failed?: boolean
  lastId?: string
  text?: string
}

export interface AgyModelRow {
  readonly id: string
  readonly name?: unknown
  readonly value: string
  readonly isDefault: boolean
}

export interface AgySessionCapabilities {
  readonly supportsSteer: boolean
  readonly images: boolean
}

export interface AgyTextRpc {
  readonly options: Pick<ConnectionOptions, 'provider' | 'text'> & { readonly text: string }
  next(timeout?: number): Promise<RpcMessage | null>
  emit(event: DeltaEvent | (StepEvent & { readonly kind: 'reasoning'; readonly id: number; readonly title: '分析'; readonly status: 'running' | 'completed'; readonly summary: string; readonly detail: string })): void
}

export interface AgyAgentsRpc {
  readonly identity: SessionIdentity
  readonly options: { readonly provider?: string; readonly cwd: string; readonly runtime?: RuntimeInfo }
  emit(event: AgentEvent): void
}
