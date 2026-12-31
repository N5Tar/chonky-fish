import type { QuestionAnswer, QuestionField } from '../algorithms/answers.ts'
import type { CallMonitorContextLengths } from '../algorithms/call-monitor.ts'
import type { BackgroundEventKey, BackgroundItem, BackgroundResultItem } from '../background-types.ts'
import type { ReadReply } from '../composer-types.ts'
import type { Connection, SessionTransport, readFrames, writeFrame } from './rpc.ts'

export type RpcId = string | number
export type AgentStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface RpcError {
  readonly code?: number
  readonly message?: string
  readonly data?: Record<string, unknown>
}

export interface RpcMessage {
  readonly jsonrpc?: string
  readonly id?: RpcId | null
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: unknown
  readonly error?: RpcError
}

export interface RpcOutgoingMessage {
  readonly id?: RpcId | null
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: RpcError
}

export type RpcReplyPayload =
  | { readonly result: unknown; readonly error?: never }
  | { readonly error: RpcError; readonly result?: never }

export type RpcFrameChunk = Buffer | Uint8Array | string

export type RpcFrameWriter = (
  message: RpcOutgoingMessage,
  acp: boolean,
  callback?: (error?: Error | null) => void,
) => unknown

export interface RpcFrameIterator {
  next(): Promise<IteratorResult<RpcMessage, void>>
  return(value?: unknown): Promise<IteratorResult<RpcMessage, void>>
  [Symbol.asyncIterator](): RpcFrameIterator
}

export interface RpcStdin {
  on(event: 'error', listener: (error: Error) => void): unknown
  removeListener(event: 'error', listener: (error: Error) => void): unknown
  write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void): unknown
  readonly [writeFrame]?: RpcFrameWriter
}

export interface RpcStdout extends AsyncIterable<RpcFrameChunk> {
  destroy(error?: Error): unknown
  readonly [readFrames]?: () => RpcFrameIterator
}

export interface RpcChild {
  readonly stdin: RpcStdin
  readonly stdout: RpcStdout
  readonly stderr?: { resume(): unknown } | null
  on(event: 'error', listener: (error: Error) => void): unknown
  removeListener(event: 'error', listener: (error: Error) => void): unknown
}

export interface SessionIdentity {
  readonly sessionId?: string
  readonly model?: string
}

export interface CreatedSession {
  readonly id: string
  readonly resumable: boolean
}

export interface TransportModelControl {
  readonly configId?: string
  readonly retryMessage?: (error: RpcError, params: { readonly modelId?: unknown }) => string | undefined | void
}

export interface TransportSession extends SessionIdentity {
  readonly supportsSteer?: boolean
  readonly images?: boolean
  readonly modelControl?: TransportModelControl
  reapplyModel?: boolean
}

export interface BackgroundGroup {
  readonly items: ReadonlyMap<string, BackgroundItem>
  readonly results?: BackgroundResultItem[]
  readonly active?: boolean
  stopping?: boolean
  lost?: boolean
  holding?: boolean
  receive?: ((msg: RpcMessage) => boolean) | null
  interrupt?: (() => void) | null
  onResult?: (() => void) | null
  syncLocal?: (() => void) | null
  dispose?: (() => void) | null
  verify?: (() => void | Promise<void>) | null
  canDeliverMonitor?: (() => boolean) | null
  deliverMonitor?: ((text: string) => { ok?: boolean; reason?: string } | undefined) | null
  accepts(event: BackgroundEventKey): boolean
  close(lost?: boolean): void
}

export interface RpcRequestHandle {
  readonly done: Promise<boolean | void>
  readonly withdraw: () => boolean
}

export interface TurnCancelled {
  readonly status: 'cancelled'
  readonly sessionId?: string
  readonly model?: string
}

export interface TurnFailure {
  readonly status: 'failed' | 'unknown'
  readonly error: string
  readonly sessionId?: string
  readonly model?: string
  readonly retrySetup?: boolean
  readonly resumeSetup?: string
  readonly protocolTurnEnded?: boolean
}

export interface TurnCompleted {
  readonly status: 'completed'
  readonly sessionId?: string
  readonly model?: string
  readonly compacted?: boolean
  readonly memoryFingerprint?: string
  readonly retrySuggested?: boolean
}

export interface TurnForceExclusive {
  readonly forceExclusive: true
}

export type TurnResult = TurnCompleted | TurnCancelled | TurnFailure | TurnForceExclusive

export interface SessionEvent extends SessionIdentity {
  readonly type: 'session'
}

export interface DeltaEvent {
  readonly type: 'delta'
  readonly id: RpcId
  readonly text: string
  readonly phase?: string
  readonly replace?: boolean
}

export interface StepEvent {
  readonly type: 'step'
  readonly id?: RpcId
  readonly kind: string
  readonly title: string
  readonly status: string
  readonly summary?: string
  readonly detail?: string
  readonly exitCode?: number | null
  readonly durationMs?: number | null
  readonly viewedImagePath?: string
  readonly appId?: string
  readonly backgroundKind?: string
  readonly processId?: string
  readonly awaited?: boolean
  readonly discard?: boolean
}

export interface DiffEvent {
  readonly type: 'diff'
  readonly id?: string
  readonly text: string
  readonly applied?: boolean
}

export interface AgentEventMessage {
  readonly id?: string
  readonly role: 'user' | 'assistant' | 'step'
  readonly text: string
  readonly kind?: string
  readonly title?: string
  readonly summary?: string
  readonly status?: AgentStatus
  readonly exitCode?: number | null
  readonly durationMs?: number | null
  readonly viewedImagePath?: string
  readonly appId?: string
}

export interface AgentEvent {
  readonly type: 'agent'
  readonly agentId: string
  readonly invocationId?: string
  readonly nativeTurnId?: string
  readonly nativeSessionId?: string
  readonly clearNativeSession?: true
  readonly name?: string
  readonly status?: string
  readonly message?: AgentEventMessage
}

export interface SteerEvent {
  readonly type: 'steered' | 'steerAccepted' | 'steerFailed'
  readonly id: string
}

export type ConnectionEvent = SessionEvent | DeltaEvent | StepEvent | DiffEvent | AgentEvent | SteerEvent

export interface ApprovalOption {
  readonly id: string
  readonly label: string
}

export interface ApprovalRequest {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly options: readonly ApprovalOption[]
}

export interface MemorySnapshot {
  readonly memoryInstructions?: string
  readonly memoryGuide?: string | null
  readonly residentText?: string | null
  readonly memoryUpdate?: string
  readonly fingerprint?: string
  readonly omittedCount?: number
  readonly injectMemory?: boolean
}

export interface EarlierTurn {
  readonly nativeTurnId?: string | null
  readonly completedAt?: number
}

export interface HistoryStep {
  readonly title?: string
  readonly summary?: string
  readonly startedAt?: number
}

export interface ForkSource {
  readonly sessionId: string
  readonly nativeId: string
}

export interface RuntimeInfo {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly binaryPath?: string
  readonly args?: readonly string[]
  readonly generation?: string
  readonly subagent?: boolean
}

export interface BrowserTool {
  readonly spec: { readonly name: string } & Readonly<Record<string, unknown>>
  readonly instructions?: string
  readonly call: (args: unknown, signal: AbortSignal) => Promise<unknown>
}

export type SteerCallback = ((inputId: string, text: string) => void) | null

export interface ConnectionOptions {
  readonly child: RpcChild
  readonly provider?: string
  readonly cwd?: string
  readonly text?: string
  readonly sessionId?: string
  readonly model?: string
  readonly changeModel?: boolean
  readonly effort?: string
  readonly signal?: AbortSignal
  readonly transport?: SessionTransport
  readonly setupUntil?: number
  readonly background?: BackgroundGroup
  readonly onEvent?: (event: ConnectionEvent) => void
  readonly approve?: (request: ApprovalRequest) => Promise<string | undefined> | string | undefined
  readonly canApprove?: () => boolean
  readonly ask?: (questions: readonly QuestionField[]) => Promise<readonly QuestionAnswer[] | null | undefined> | readonly QuestionAnswer[] | null | undefined
  readonly attachments?: boolean
  readonly images?: boolean
  readonly readReply?: ReadReply
  readonly issueTool?: boolean
  readonly checkIssue?: (id: number) => void
  readonly mcpServers?: readonly Record<string, unknown>[]
  readonly runtime?: RuntimeInfo
  readonly codexThreadConfig?: Readonly<Record<string, unknown>> | null
  readonly browserTool?: BrowserTool
  readonly fork?: ForkSource
  readonly handoff?: string
  readonly handoffError?: string
  readonly workbenchInstructions?: string
  readonly panelInstructions?: string
  readonly waitInstructions?: string
  readonly visualInstructions?: string
  readonly browserInstructions?: string
  readonly agentInstructions?: string
  readonly memoryInstructions?: string
  readonly memoryGuide?: string | null
  readonly residentText?: string | null
  readonly memoryUpdate?: string
  readonly injectMemory?: boolean
  readonly prepareMemory?: () => MemorySnapshot | null | undefined
  readonly restoreMemory?: () => MemorySnapshot | null | undefined
  readonly textOnly?: boolean
  readonly prompt?: string
  readonly maxOutputChars?: number
  readonly maxTokens?: number
  readonly childSessionId?: string
  readonly childId?: string
  readonly name?: string
  readonly status?: string
  readonly turnStatus?: string
  readonly steps?: readonly HistoryStep[]
  readonly nativeTurnId?: string | null
  readonly completedAt?: number
  readonly earlierTurns?: readonly EarlierTurn[]
  readonly onSessionCreated?: (sessionId: string) => void
  readonly onNativeFork?: () => void
  readonly onNativeTurn?: (turnId: string) => void
  readonly onHandoff?: () => void
  readonly onSteerReady?: (steer: SteerCallback) => void
  readonly onContext?: (metrics: CallMonitorContextLengths) => void
  readonly onUsage?: (usage: Record<string, unknown>) => void
  readonly onBackgroundChange?: () => void
}

export interface OpenSessionOptions extends ConnectionOptions {
  readonly cwd: string
}

export interface TurnConnectionOptions extends OpenSessionOptions {
  readonly text: string
}

export type RpcDriver<T extends object = TurnResult, O extends ConnectionOptions = TurnConnectionOptions> =
  (rpc: Connection<O>) => Promise<T>

export type RpcSetupHost = Pick<Connection, 'notify' | 'setup'>
export type OpenSessionHost = Pick<Connection<OpenSessionOptions>, 'options' | 'identity' | 'createdSession' | 'setup' | 'session'>
export type TurnRpc = Omit<Connection<TurnConnectionOptions>, 'run'>
export type HistoryRpc = Pick<Connection, 'options' | 'setup' | 'setupDeadline' | 'send' | 'next' | 'notify' | 'unsupported'>

export interface QuestionAskHost {
  readonly options: Pick<ConnectionOptions, 'ask'>
  readonly identity: SessionIdentity
}

export interface QuestionRequestHost {
  readonly options: Pick<ConnectionOptions, 'ask'>
  handle(msg: { readonly id: RpcId }, denied: RpcReplyPayload, action: () => unknown): RpcRequestHandle | undefined | void
}

export interface ApprovalRequestHost {
  readonly identity?: SessionIdentity
  readonly options: Pick<ConnectionOptions, 'canApprove' | 'approve'>
  handle(msg: { readonly id: RpcId }, denied: RpcReplyPayload, action: () => unknown): RpcRequestHandle | undefined | void
}

export interface TextPromptBlock {
  readonly type: 'text'
  readonly text: string
}

export interface SkillPromptBlock {
  readonly type: 'skill'
  readonly name: string | undefined
  readonly path: string
}

export interface LocalImagePromptBlock {
  readonly type: 'localImage'
  readonly path: string
}

export interface InlineImagePromptBlock {
  readonly type: 'image'
  readonly mimeType: string
  readonly data: string
}

export type PromptBlock = TextPromptBlock | SkillPromptBlock | LocalImagePromptBlock | InlineImagePromptBlock

export interface PromptBlocksOptions {
  readonly attachments?: boolean
  readonly images?: boolean
  readonly readReply?: ReadReply
  readonly issueTool?: boolean
  readonly checkIssue?: (id: number) => void
}
