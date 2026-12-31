import type { ChildProcessByStdio } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import type { AgentBridgeContext, AgentBridgeDeps } from './agent-bridge.ts'
import type { BackgroundEvent, BackgroundGroup } from './background-types.ts'
import type { QuickBrowser } from './browser.ts'
import type { DriverId } from './drivers.ts'
import type {
  CodexMultiplexer,
  CodexMultiplexerOptions,
  CodexPhysicalCli,
  CodexVirtualChild,
} from './protocol/codex-types.ts'
import type {
  ConnectionEvent,
  ConnectionOptions,
  TurnFailure,
  TurnResult as ProtocolTurnResult,
} from './protocol/rpc-types.ts'
import type { UsageProviderConfig } from './usage/service.ts'

export type ProviderDriver = DriverId
export type ProviderOperation = 'version' | 'login' | 'logout' | 'update' | 'status' | 'models' | 'usage'

export interface CliRuntime {
  readonly binaryPath?: string
  readonly homePath?: string
  readonly generation?: string | number
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly subagent?: boolean
}

export interface CliHealth {
  readonly available: boolean
  readonly checking?: true
  readonly reason: string
  readonly model: string
}

export interface ResolvedExecutable {
  readonly path: string
  readonly key: string
}

export type PipedChildProcess = ChildProcessByStdio<Writable, Readable, Readable>

export interface PhysicalCliChild extends Partial<Pick<EventEmitter, 'on' | 'once' | 'off' | 'removeListener'>> {
  readonly pid?: number
  readonly exitCode?: number | null
  readonly signalCode?: NodeJS.Signals | null
  readonly stdin?: (Writable & { readonly writable?: boolean; readonly destroyed?: boolean }) | null
  readonly stdout?: (Readable & { readonly readableEnded?: boolean; readonly destroyed?: boolean }) | null
  readonly stderr?: Readable | null
  kill?: (signal?: NodeJS.Signals | number) => boolean | void
}

export type CliChildLike = PhysicalCliChild | CodexVirtualChild

export interface CliHandle<TChild extends CliChildLike = CliChildLike> {
  readonly child: TChild
  readonly close: () => Promise<unknown> | void
}

export type LaunchCliFn = (
  provider: ProviderDriver,
  cwd: string,
  signal?: AbortSignal,
  tools?: Readonly<Record<string, string | undefined>>,
  runtime?: CliRuntime,
) => CliHandle<PhysicalCliChild>

export interface CodexStepEvent {
  readonly step: string
  readonly outcome: 'succeeded' | 'output-limit' | 'timeout' | 'cancelled' | 'stdin-failed' | 'failed'
  readonly timeoutMs: number
  readonly elapsedMs: number
  readonly exitCode?: number
  readonly stderrBytes: number
}

export interface PinnedCodexError extends Error {
  outcome?: CodexStepEvent['outcome']
  exitCode?: number
  category?: string
}

export interface PinnedCodexStepOptions {
  readonly path: string
  readonly key: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly args: readonly string[]
  readonly input?: string
  readonly signal: AbortSignal
  readonly timeoutMs?: number
  readonly route?: readonly string[]
  readonly step?: string
  readonly runtime?: CliRuntime
  readonly onStep?: (event: CodexStepEvent) => void
  readonly label?: string
  readonly classifyFailure?: (stdout: string) => string | undefined
}

export interface CodexBranchNameOptions {
  readonly cwd: string
  readonly model?: string
  readonly prompt: string
  readonly schema: string
  readonly output: string
  readonly signal: AbortSignal
  readonly runtime?: CliRuntime
  readonly source: string
  readonly timeoutMs?: number
  readonly onStep?: (event: CodexStepEvent) => void
  readonly memory?: boolean
}

export interface ProjectIdentity {
  readonly id?: string
  readonly path: string
  readonly device?: string | number | null
  readonly inode?: string | number | null
}

export interface CodexScope {
  readonly key: string
  readonly instanceId: string
  readonly generation: string | number
  readonly accountKey: string
}

export interface CodexScopeInput {
  readonly instanceId?: string
  readonly provider: ProviderDriver
  readonly cwd: string
  readonly project?: Pick<ProjectIdentity, 'device' | 'inode'> | null
  readonly binaryIdentity?: string | null
  readonly mcpServers?: readonly unknown[]
  readonly runtime?: CliRuntime
  readonly processEnv?: Readonly<Record<string, string | undefined>>
}

export type LeaseState = 'active' | 'parked'
export type DisconnectReason = 'disconnect' | 'stale'

export interface PoolProcess {
  readonly key: string
  readonly instanceId: string
  readonly generation: string | number
  readonly accountKey: string
  readonly cli: CliHandle<PhysicalCliChild>
  readonly controller: AbortController
  mux: CodexMultiplexer | null
  readonly leases: Set<LeaseRecord>
  readonly sessions: Set<string>
  activeCount: number
  bgCount: number
  dead: boolean
  draining: boolean
  closed: boolean
  registered: boolean
  stop: Promise<unknown> | null
  readonly onDisconnect?: (proc: PoolProcess, reason: DisconnectReason) => void
  onPhysicalClose: (() => void) | null
}

export interface LeaseRecord {
  state: LeaseState
  hasBackground: boolean
  closed: boolean
  stop: Promise<unknown> | undefined
}

export interface PoolLease {
  readonly cli: CliHandle<CodexVirtualChild>
  readonly process: PoolProcess
  readonly reused: boolean
  readonly setState: (nextState: LeaseState, nextBg?: boolean) => void
  readonly setBackground: (hasBackground: boolean) => void
  readonly rememberSession: (id: string) => void
  readonly isSolo: () => boolean
  readonly invalidate: () => Promise<unknown>
}

export interface PoolAcquireRequest extends CodexScope {
  readonly provider: ProviderDriver
  readonly cwd: string
  readonly runtime?: CliRuntime
  readonly onDisconnect?: (proc: PoolProcess, reason: DisconnectReason) => void
}

export interface CodexPoolStats {
  readonly launches: number
  readonly launchFailures: number
  readonly reuses: number
  readonly evictions: number
  readonly invalidations: number
  readonly closes: number
  readonly processes: number
  readonly emptyProcesses: number
  readonly parkedOnlyProcesses: number
  readonly handles: number
}

export interface CodexPool {
  readonly acquire: (request: PoolAcquireRequest) => PoolLease
  readonly prepareResume: (instanceId: string, id: string, key: string | null) => Promise<unknown> | undefined
  readonly retireStale: (instanceId: string, generation: string | number, accountKey: string) => void
  readonly trim: () => void
  readonly releaseInstance: (instanceId: string) => Promise<PromiseSettledResult<unknown>[]>
  readonly stats: () => CodexPoolStats
  readonly close: () => Promise<void>
}

export interface CodexPoolOptions {
  readonly launch: LaunchCliFn
  readonly createMultiplexer: (
    cli: CodexPhysicalCli | null | undefined,
    options?: CodexMultiplexerOptions,
  ) => CodexMultiplexer
  readonly maxIdleProcesses?: number
  readonly maxEmptyProcesses?: number
}

export interface ToolBridgeHandle<TBindArgs extends readonly unknown[] = readonly unknown[]> {
  readonly environment: Record<string, string>
  readonly bind: (...args: TBindArgs) => void
  readonly close: () => void
}

export interface TurnToolContext {
  readonly threadId: string
  readonly projectId: string
  readonly turnId: string
  readonly signal: AbortSignal
}

export type TurnToolExecutor = (
  command: string,
  args: Record<string, unknown>,
  turn: TurnToolContext & { readonly execute: TurnToolExecutor },
) => unknown

export interface OpenToolBridgeOptions<TTurn extends { readonly signal?: AbortSignal }> {
  readonly filename: string
  readonly prefix: string
  readonly socketName: string
  readonly variable: string
  readonly allowHalfOpen?: boolean
  readonly captureOnConnect?: boolean
  readonly rejectUnbound?: boolean
  readonly deniedFrame: string
  readonly normalizeBind: (...args: readonly unknown[]) => TTurn | null
  readonly handle: (
    data: unknown,
    turn: TTurn | null,
    active: () => boolean,
    reply: (value?: unknown) => void,
  ) => void
}

export interface TurnToolBridgeOptions {
  readonly filename: string
  readonly prefix: string
  readonly socketName: string
  readonly variable: string
  readonly commands: ReadonlySet<string>
  readonly denied: string
  readonly safeError: (error: unknown) => string
}

export interface ResidentSnapshot {
  readonly text?: string
  readonly fingerprint?: string
  readonly omittedCount?: number
}

export type AgentContextLike = Omit<AgentBridgeDeps, 'agentPath' | 'execute' | 'runner'> & AgentBridgeContext & {
  readonly runner: Partial<AgentBridgeDeps['runner']> & { readonly runtime?: (id: string) => CliRuntime | undefined }
}

export interface VisualEvent {
  readonly type: 'visual'
  readonly text: string
}

export type TurnEvent = ConnectionEvent | BackgroundEvent | VisualEvent

export type TurnResult =
  | ProtocolTurnResult
  | { readonly reopen: true }
  | (Omit<TurnFailure, 'error'> & { readonly error?: string; readonly keepHostBackground?: true })

type ForwardedConnectionOptions = Omit<
  ConnectionOptions,
  'child' | 'transport' | 'provider' | 'cwd' | 'text' | 'sessionId' | 'signal' | 'runtime' | 'background' | 'onEvent' | 'mcpServers'
>

export interface TurnOptions extends ForwardedConnectionOptions {
  readonly provider: ProviderDriver
  readonly instanceId?: string
  readonly project: ProjectIdentity
  readonly threadId?: string
  readonly turnId?: string
  readonly sessionId?: string | null
  readonly text: string
  readonly signal: AbortSignal
  readonly runtime?: CliRuntime
  readonly subagent?: boolean
  readonly wake?: boolean
  readonly monitorWake?: boolean
  readonly forceExclusive?: boolean
  readonly background?: BackgroundGroup
  readonly agentContext?: AgentContextLike
  readonly quickBrowser?: QuickBrowser
  readonly readIssue?: (id: number, cursor?: string) => unknown
  readonly panelCommand?: (...args: readonly unknown[]) => unknown
  readonly memoryCommand?: (...args: readonly unknown[]) => unknown
  readonly resident?: () => ResidentSnapshot | null | undefined
  readonly canResume?: () => boolean
  readonly onRetry?: (attempt: number, total: number) => void
  readonly onProcess: (pid: number) => void
  readonly onEvent: (event: TurnEvent) => void
}

export interface TurnExecutorOptions {
  readonly sharedCodex?: boolean
  readonly maxIdleProcesses?: number
  readonly maxEmptyProcesses?: number
  readonly clock?: { readonly now: () => number }
}

export type PluginEnabled = (plugin: unknown) => boolean

export interface TurnExecutor {
  readonly run: (options: TurnOptions) => Promise<TurnResult>
  readonly release: (threadId: string) => Promise<unknown> | undefined
  readonly releaseInstance: (instanceId: string) => Promise<PromiseSettledResult<unknown>[]> | undefined
  readonly codexStats: () => CodexPoolStats | null
  readonly close: () => Promise<void>
}

export interface RunnerEntryConfig {
  readonly id: string
  readonly driver: ProviderDriver
  readonly enabled?: boolean
  readonly usageAccess?: boolean
  readonly invalid?: boolean
  readonly binaryPath?: string
  readonly generation?: string | number
}

export interface RunnerRegistry {
  readonly entries: Map<string, RunnerEntryConfig>
  readonly runtime: (id: string) => CliRuntime
  readonly refreshSeconds?: number
  readonly inUse?: (id: string) => boolean
  readonly beginAccountChange?: (id: string) => (() => void) | undefined
}

export type UsageConfigItem = Omit<UsageProviderConfig, 'driver'> & Pick<RunnerEntryConfig, 'driver'> & {
  checking?: boolean
}

export interface AgentHistoryOptions {
  readonly provider?: ProviderDriver
  readonly instanceId?: string
  readonly sessionId?: string
  readonly childSessionId?: string
  readonly childId?: string
  readonly cwd?: string
  readonly name?: string
  readonly status?: string
  readonly turnStatus?: string
  readonly turnId?: string
  readonly nativeTurnId?: string | null
  readonly completedAt?: number
  readonly earlierTurns?: readonly { readonly completedAt: number; readonly nativeTurnId: string | null }[]
  readonly steps?: readonly Record<string, unknown>[]
}

export interface GenerateTextOptions {
  readonly provider: string
  readonly model?: string
  readonly prompt: string
  readonly signal: AbortSignal
  readonly timeoutMs?: number
  readonly maxOutputChars?: number
  readonly maxTokens?: number
  readonly onStep?: (event: CodexStepEvent) => void
  readonly memory?: boolean
}

export interface BranchNameRequest {
  readonly instanceId?: string
  readonly cwd: string
  readonly text: string
  readonly signal: AbortSignal
  readonly [key: string]: unknown
}
