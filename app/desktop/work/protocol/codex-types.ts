// Shared structural types for Codex-specific projections, thread params,
// history rows and the virtual stdio multiplexer.
import type { AgentStatus, BrowserTool, RpcMessage, RpcOutgoingMessage } from './rpc-types.ts'
import type { readFrames, writeFrame } from './rpc.ts'

export type { CodexComputerProjection } from '../algorithms/codex-computer.ts'

export interface CodexStepProjection {
  readonly kind: string
  readonly title: string
  readonly summary?: string
  readonly prefix?: string
  readonly output?: string
  readonly appId?: string
  readonly viewedImagePath?: string
  readonly pendingScript?: boolean
}

export interface CodexChildMessage {
  readonly id: string
  readonly role: 'user' | 'assistant' | 'step'
  readonly text: string
  readonly kind?: string
  readonly title?: string
  readonly summary?: string
  readonly exitCode?: number | null
  readonly durationMs?: number | null
  readonly viewedImagePath?: string
  readonly appId?: string
  status?: AgentStatus
}

export interface CodexAgentHistoryRow {
  readonly id: string
  readonly name: string
  readonly status: string
  readonly messages: CodexChildMessage[]
}

export interface CodexAgentHistoryResult {
  readonly status: 'completed'
  readonly agents: CodexAgentHistoryRow[]
}

export interface CodexAgentsHandle {
  readonly matches: (msg: RpcMessage) => boolean
  readonly emit: (item: Record<string, unknown>) => void
  readonly childTurn: (id: string) => string | undefined
}

export interface CodexStepsHandler {
  (msg: RpcMessage): void
  flush?: (ids: Iterable<string>) => void
}

export interface CodexThreadParamsInput {
  readonly sessionId?: string
  readonly model?: string
  readonly changeModel?: boolean
  readonly cwd?: string
  readonly browserTool?: BrowserTool
  readonly codexThreadConfig?: Readonly<Record<string, unknown>> | null
}

export interface CodexThreadParams {
  readonly cwd?: string
  readonly sandbox: 'danger-full-access'
  readonly approvalPolicy: {
    readonly granular: {
      readonly mcp_elicitations: true
      readonly request_permissions: false
      readonly rules: false
      readonly sandbox_approval: false
      readonly skill_approval: false
    }
  }
  readonly approvalsReviewer: 'user'
  readonly dynamicTools?: readonly BrowserTool['spec'][]
  readonly model?: string
  readonly threadId?: string
  readonly excludeTurns?: true
  readonly config?: Record<string, unknown>
}

export interface CodexReadableStream extends AsyncIterable<Buffer> {
  readonly hasQueued: boolean
  readonly readableEnded: boolean
  destroy(error?: Error): void
  readonly [readFrames]: () => AsyncIterableIterator<RpcMessage>
}

export interface CodexWritableStream {
  readonly writable: boolean
  readonly destroyed?: boolean
  end: () => CodexWritableStream
  destroy: () => CodexWritableStream
  write: (
    chunk: string | Buffer | Uint8Array,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) => boolean
  [writeFrame]: (msg: RpcOutgoingMessage, acp?: boolean, cb?: (error?: Error | null) => void) => void
}

export interface CodexVirtualChild {
  readonly pid: number | undefined
  stdin: CodexWritableStream & NodeJS.EventEmitter
  stdout: CodexReadableStream
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  on: NodeJS.EventEmitter['on']
  once: NodeJS.EventEmitter['once']
  off: NodeJS.EventEmitter['off']
  removeListener: NodeJS.EventEmitter['removeListener']
  listenerCount: NodeJS.EventEmitter['listenerCount']
  emit: NodeJS.EventEmitter['emit']
}

export interface CodexVirtualClientHandle {
  readonly child: CodexVirtualChild
  readonly close: () => Promise<void>
}

export interface CodexPhysicalChild {
  readonly pid?: number
  readonly exitCode?: number | null
  readonly signalCode?: NodeJS.Signals | null
  readonly stdin?: {
    readonly writable?: boolean
    readonly destroyed?: boolean
    write: (chunk: string, cb?: (error?: Error | null) => void) => unknown
    on?: (event: string, listener: (err?: Error) => void) => unknown
    removeListener?: (event: string, listener: (err?: Error) => void) => unknown
  } | null
  readonly stdout?: AsyncIterable<Buffer | Uint8Array | string> | null
  on?: (event: string, listener: (err?: Error) => void) => unknown
  removeListener?: (event: string, listener: (err?: Error) => void) => unknown
}

export interface CodexPhysicalCli {
  readonly child?: CodexPhysicalChild | null
  readonly close?: () => unknown
}

export interface CodexMultiplexerOptions {
  readonly onClose?: (error?: unknown) => void
  readonly onRetire?: () => void
}

export interface CodexMultiplexer {
  readonly open: () => CodexVirtualClientHandle
  readonly close: () => Promise<void>
}
