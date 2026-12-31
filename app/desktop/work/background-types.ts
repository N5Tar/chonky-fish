import type { SQLInputValue, SQLOutputValue, StatementResultingChanges } from 'node:sqlite'
import type { AgentAvatarId, AgentAvatarValue } from './algorithms/agent-avatars.ts'
import type { SpellDeliveryMatch } from './spell-delivery.ts'

export type SqlRow = Record<string, SQLOutputValue>

export interface WorkStatement {
  get(...params: SQLInputValue[]): SqlRow | undefined
  all(...params: SQLInputValue[]): SqlRow[]
  iterate(...params: SQLInputValue[]): IterableIterator<SqlRow>
  run(...params: SQLInputValue[]): StatementResultingChanges
}

export interface WorkDatabase {
  prepare(sql: string): WorkStatement
}

export type TransactionFn = <T>(action: () => T) => T

export type { AgentAvatarId, AgentAvatarValue }
export type TurnSource = 'companion' | 'workbench'
export type ReportEventKind = 'needs_attention' | 'completed' | 'failed' | 'unknown' | 'held'
export type MonitorReason = 'stalled' | 'review'

export interface WaitHealthInput {
  readonly now: number
  readonly lastHeartbeatAt: number
  readonly lastOutputAt: number
  readonly exitedAt?: number | null
}

export interface WaitHealthLimits {
  readonly heartbeatTimeoutMs?: number
  readonly postExitDrainMs?: number
  readonly silentWarnMs?: number
}

export interface WaitHealthResult {
  readonly action: 'ok' | 'timeout' | 'drain_timeout'
  readonly reason: 'post_exit_pipe_held' | 'heartbeat_timeout' | null
  readonly silent: boolean
  readonly silentMs: number
}

export interface ProgressMessage {
  readonly id?: string
  readonly role?: string
  readonly kind?: string
  readonly status?: string
  readonly title?: string
  readonly summary?: string
  readonly text?: string
  readonly truncated?: boolean
}

export interface ProgressEvent {
  readonly silentHint?: boolean
  readonly output?: string
  readonly outputSeq?: number
  readonly progress?: string
  readonly message?: ProgressMessage
}

export interface ProgressUpdateInput {
  readonly kind: string
  readonly event?: ProgressEvent | null
  readonly output?: string
  readonly prevOutput?: string
  readonly prevSignal?: string
  readonly prevOutputSeq?: number
}

export interface ProgressUpdateResult {
  readonly progressed: boolean
  readonly signal: string
  readonly outputSeq: number
  readonly summary: string
}

export interface MonitorLimits {
  readonly checkIntervalMs?: number
  readonly stallTimeoutMs?: number
  readonly reviewIntervalMs?: number
  readonly retryDelaysMs?: readonly number[]
  readonly maxRetryBackoffMs?: number
  readonly maxTailChars?: number
  readonly maxPromptChars?: number
}

export interface CompletionTaskLike {
  readonly awaited?: boolean
  readonly kind?: string
}

export interface MonitorItemInput extends CompletionTaskLike {
  readonly key: string
  readonly id: string
  readonly kind: string
  readonly label?: string
  readonly startedAt: number
  readonly lastProgressAt: number
  readonly progressSeq: number
  readonly stallNotifiedSeq: number
  readonly agentId?: string
  readonly provider?: string
  readonly model?: string
  readonly native?: boolean
  readonly lastRealProgress?: string
  readonly output?: string
}

export interface EvaluatedMonitorItem {
  readonly key: string
  readonly id: string
  readonly kind: string
  readonly label: string | undefined
  readonly startedAt: number
  readonly lastProgressAt: number
  readonly progressSeq: number
  readonly elapsedMs: number
  readonly idleMs: number
  readonly stalled: boolean
  readonly stallNewlyDue: boolean
  readonly nextStallAt: number | null
  readonly agentId?: string
  readonly provider?: string
  readonly model?: string
  readonly native: boolean
  readonly latestProgress: string
  readonly output: string
}

export interface MonitorEvaluationInput {
  readonly now: number
  readonly originAt: number
  readonly lastCheckAt: number
  readonly reviewCount?: number
  readonly nextRetryAt?: number | null
  readonly items?: readonly MonitorItemInput[]
}

export interface MonitorEvaluationResult {
  readonly active: boolean
  readonly localCheckDue: boolean
  readonly wakeDue: boolean
  readonly backingOff: boolean
  readonly reasons: MonitorReason[]
  readonly stalledKeys: string[]
  readonly dueReviewCount: number
  readonly elapsedMs: number
  readonly items: EvaluatedMonitorItem[]
  readonly nextDeadlineAt: number | null
}

export interface MonitorPromptInput {
  readonly reasons?: readonly MonitorReason[]
  readonly elapsedMs?: number
  readonly reviewCount?: number
  readonly items?: readonly Partial<EvaluatedMonitorItem>[]
  readonly limits?: MonitorLimits
}

export interface ContinuationTask {
  readonly kind: string
  readonly label?: string
  readonly status: string
  readonly exitCode?: number | null
  readonly output?: string
  readonly agentId?: string
  readonly provider?: string
  readonly model?: string
  readonly truncated?: boolean
}

export interface ContinuationLimits {
  readonly tailChars: number
  readonly maxContinuationChars: number
}

export interface BackgroundClock {
  readonly now?: () => number
  readonly setTimeout?: typeof setTimeout
  readonly clearTimeout?: typeof clearTimeout
}

export interface BackgroundEventKey {
  readonly type: string
  readonly id?: string | number
  readonly agentId?: string
}

export interface BackgroundEvent {
  readonly type: string
  readonly id?: string
  readonly agentId?: string
  readonly backgroundKind?: string
  readonly kind?: string
  readonly title?: string
  readonly summary?: string
  readonly detail?: string
  readonly exitCode?: number | null
  readonly status?: string
  readonly awaited?: boolean
  readonly helper?: boolean
  readonly processId?: string
  readonly instanceId?: string
  readonly model?: string
  readonly name?: string
  readonly agentAvatar?: string
  readonly truncated?: boolean
  readonly message?: ProgressMessage
  readonly output?: string
  readonly outputSeq?: number
  readonly progress?: string
  readonly silentHint?: boolean
  readonly discard?: boolean
}

export interface BackgroundStepFields {
  readonly title?: string
  readonly summary?: string
  readonly detail?: string
  readonly exitCode?: number | null
}

export interface BackgroundItem {
  id: string
  kind: string
  startedAt: number
  updatedAt: number
  lastProgressAt: number
  progressSeq: number
  stallNotifiedSeq: number
  lastRealProgress: string
  progressSignal: string
  outputSeq: number
  awaited: boolean
  processId?: string
  native: boolean
  nativeId?: string
  agentId?: string
  provider?: string
  model?: string
  agentAvatar?: AgentAvatarId
  truncated?: boolean
  label?: string
  progress?: string
  output?: string
  exitCode?: number | null
  released?: boolean
  stop?: () => void
  syncProgress?: () => void
  send?: (prompt: string) => Promise<{ agentId?: string; status: string; detail?: string }>
}

export interface BackgroundResultItem extends BackgroundItem {
  status: string
}

export interface BackgroundSnapshotItem {
  id: string
  kind: string
  label?: string
  startedAt: number
  progress?: string
  updatedAt: number
  awaited: boolean
  agentAvatar?: AgentAvatarId
}

export interface BackgroundGroupOptions {
  readonly clock?: Pick<BackgroundClock, 'now'>
}

export interface BackgroundGroup {
  readonly items: Map<string, BackgroundItem>
  readonly results: BackgroundResultItem[]
  readonly active: boolean
  readonly detached: boolean
  readonly waiting: boolean
  stopping?: boolean
  lost?: boolean
  holding?: boolean
  wakePending?: boolean
  interrupt?: () => void
  dispose?: () => void
  onProgress?: () => void
  onResult?: () => void
  syncLocal?: () => void
  verify?: () => void
  canDeliverMonitor?: () => boolean
  deliverMonitor?: (prompt: string) => { ok?: boolean; reason?: string } | undefined
  accepts(event: BackgroundEventKey): boolean
  snapshot(): BackgroundSnapshotItem[]
  observe(event: BackgroundEvent, id: string, fields: BackgroundStepFields): void
  detach(): void
  stop(): void
  close(lost?: boolean): void
}

export interface BackgroundTaskIdentity {
  readonly sessionId?: string
  readonly provider?: string
  readonly instanceId?: string
  readonly model?: string
  readonly effort?: string
  readonly generation?: unknown
  readonly monitor?: boolean
}

export interface BackgroundStartInput {
  readonly threadId: string
  readonly expectedProjectId?: string
  readonly expectedWorkspaceId?: string
  readonly inputId: string
  readonly draft: string
}

export interface BackgroundStartResult {
  readonly turnId: string
  readonly afterCommit: () => void
}

export interface BackgroundLiveTask {
  readonly threadId: string
  readonly turnId: string
  readonly controller?: { readonly signal: AbortSignal }
  readonly background?: BackgroundGroup
  readonly provider?: string
  readonly instanceId?: string
  readonly model?: string
  readonly effort?: string
  readonly generation?: unknown
  readonly projectId?: string
  readonly plan?: { readonly row?: { readonly id?: string } | null }
  readonly source?: string
  identity?: BackgroundTaskIdentity
  settlementTurnId?: string
  stopTimer?: ReturnType<typeof setTimeout>
  terminalReported?: boolean
}

export interface MonitorEvent {
  readonly type: 'check' | 'wake' | 'backoff'
  readonly mode?: 'holding' | 'queue'
  readonly threadId: string
  readonly turnId?: string
  readonly at: number
  readonly checkCount?: number
  readonly failureCount?: number
  readonly nextRetryAt?: number
  readonly reason?: string
  readonly reasons?: readonly MonitorReason[]
  readonly stalledKeys?: readonly string[]
  readonly reviewCount?: number
  readonly elapsedMs?: number
  readonly items?: readonly EvaluatedMonitorItem[]
}

export interface BackgroundQueueSnapshot {
  background?: BackgroundSnapshotItem[]
  backgroundWaiting?: boolean
  backgroundHolding?: true
  backgroundStopping?: boolean
}

export interface DefaultAgentRole {
  readonly id: string
  readonly title: string
  readonly whenToUse: string
}

export interface AgentConcurrencyLimits {
  readonly minConcurrent: number
  readonly maxConcurrent: number
}

export interface AgentRoleNormalizeContext {
  readonly now: () => string
  readonly driverOf: (providerId: string) => string
  readonly resolveProvider: (providerId: string) => string
  readonly models: (providerId: string) => readonly { readonly id: string }[]
  readonly isEffort: (effort: string) => boolean
}

export interface NormalizedAgentRole {
  readonly id: string
  readonly title: string
  readonly providerId: string
  readonly model: string
  readonly effort: string
  readonly whenToUse: string
  readonly avatarId?: AgentAvatarValue
  readonly updatedAt: string
}

export interface AgentThreadMessage {
  readonly id?: string
  readonly role: string
  readonly text?: string
  readonly kind?: string
  readonly title?: string
  readonly summary?: string
  readonly status?: string
  readonly exitCode?: number | null
  readonly durationMs?: number | null
  readonly viewedImagePath?: string
  readonly appId?: string
  readonly truncated?: boolean
}

export interface AgentThreadEvent {
  readonly agentId?: string
  readonly invocationId?: string
  readonly nativeTurnId?: string
  readonly nativeSessionId?: string
  readonly clearNativeSession?: boolean
  readonly instanceId?: string
  readonly model?: string
  readonly roleId?: string
  readonly name?: string
  readonly status?: string
  readonly agentAvatar?: string
  readonly message?: AgentThreadMessage
}

export interface AgentThreadRecordResult {
  readonly id: string
  readonly name: string
  readonly created: boolean
  readonly agentAvatar?: AgentAvatarId
}

export interface FollowUpReceiptEntry {
  pendingText: string | null
  spellBody: string | null
  matched: SpellDeliveryMatch | null
  status?: 'delayed' | 'accepted'
  timer?: ReturnType<typeof setTimeout>
}

export interface FollowUpTask {
  readonly threadId: string
  readonly turnId: string
  readonly instanceId: string
  readonly model: string
  readonly effort: string
  readonly controller: { readonly signal: AbortSignal }
  readonly issueIds: Map<string, number | string>
  steer?: ((id: string, text: string) => void) | null
  steerReceipts?: Map<string, FollowUpReceiptEntry>
}

export interface FollowUpReceiptEvent {
  readonly id: string
  readonly type: string
}

export interface FollowUpSnapshotItem {
  readonly id: string
  readonly text: string
  readonly state: string
  readonly savedDraft: string | null
  receipt?: 'delayed' | 'accepted'
}
