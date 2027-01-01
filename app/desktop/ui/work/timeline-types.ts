import type { AgentAvatarId, AgentPersona, AgentRole } from './algorithms/agent-persona.ts'
import type { AssistantCitation, AssistantTextSelector } from '../../work/composer-types.ts'
import type { SelectionActionPoint } from './algorithms/selection-actions.ts'
import type { TurnFoldReplyEntry } from './algorithms/turn-fold-replies.ts'

export type { AssistantCitation, DraftCitationEntry, ReplyReference } from '../../work/composer-types.ts'
export type {
  AgentAvatarId,
  AgentPersona,
  AgentRole,
  AssistantTextSelector,
  SelectionActionPoint,
  TurnFoldReplyEntry,
}

export type ThreadStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'cancelling'
  | 'background'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown'

export type StepStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown' | ''

export type WorkTranslate = (key: string, params?: Readonly<Record<string, unknown>>) => string

export type StepKind =
  | 'read'
  | 'edit'
  | 'list'
  | 'search'
  | 'command'
  | 'web'
  | 'reasoning'
  | 'plan'
  | 'computer'
  | 'mcp'
  | 'tool'
  | 'compaction'

export type BackgroundTaskKind = 'subagent' | 'command' | 'monitor' | 'background_task'
export type AgentStatus = 'completed' | 'failed' | 'cancelled' | 'running' | 'unknown'
export type RetryState = 'ready' | 'disabled'
export type TimelineLayout = 'inline' | 'split' | 'full'
export type ReviewLayout = Exclude<TimelineLayout, 'inline'>

export type SpeakerKind = 'owner' | 'main' | 'agent'
export type MessageAvatarLayout = 'outside' | 'header'

export interface MessageSpeaker {
  readonly kind: SpeakerKind
  readonly character: string
  readonly persona: AgentPersona | null
  readonly continued: boolean
  readonly showAvatar: boolean
}

export interface MessageSpeakerContext {
  readonly persona?: AgentPersona | null
  readonly threadAvatar?: string
}

export interface SpeakerRowInput {
  readonly id?: string
  readonly role?: string
  readonly turnId?: string
  readonly provider?: string
}

export interface CitationAnchor {
  readonly source: HTMLElement
  readonly range: Range
}

export type RevealReference =
  | (AssistantTextSelector & { readonly version: 1; readonly messageId: string })
  | {
      readonly version?: undefined
      readonly messageId: string
      readonly text?: string
      readonly agents?: readonly string[]
    }

export interface IssueSummary {
  readonly id: number
  readonly title: string
  readonly threadIds: readonly string[]
}

export interface ForkOrigin {
  readonly threadId: string
  readonly turnId: string
}

export interface ForkSelection {
  readonly provider: string
  readonly model?: string
  readonly effort?: string
}

export interface ForkHandoff {
  readonly from: ForkSelection
  readonly to: ForkSelection
}

export interface ForkEndpoint {
  readonly driver: string
  readonly label: string
  readonly name: string
}

export interface CompletedTurn {
  readonly startedAt?: string | null
  readonly completedAt?: string | null
}

export type TurnFoldMap = Map<string, boolean>

export interface ViewedImage {
  readonly path: string
  readonly href: string
  readonly line?: number
  readonly viewed: boolean
  readonly name: string
  readonly pending: boolean
}

interface TimelineRowMeta {
  readonly id: string
  readonly turnId?: string
  readonly forkHandoff?: ForkHandoff
}

export interface UserMessage extends TimelineRowMeta {
  readonly role: 'user'
  readonly text: string
  readonly inputId?: string
  readonly status?: string
  readonly pending?: boolean
  readonly steeredAt?: string | null
  readonly updatedAt?: string
  readonly startedAt?: string
  readonly completedAt?: string
  readonly forking?: boolean
}

export interface AssistantMessage extends TimelineRowMeta {
  readonly role: 'assistant'
  readonly text: string
  readonly provider?: string
  readonly model?: string
  readonly status?: string
  readonly phase?: string
  readonly updatedAt?: string
  readonly startedAt?: string
  readonly completedAt?: string | null
  readonly hideMeta?: boolean
  readonly forkable?: boolean
  readonly retry?: RetryState | null
  readonly forking?: boolean
  readonly issue?: IssueSummary
}

export interface VisualMessage extends TimelineRowMeta {
  readonly role: 'visual'
  readonly text: string
  readonly status?: string
  readonly updatedAt?: string
}

export interface StepMessage extends TimelineRowMeta {
  readonly role: 'step'
  readonly provider?: string
  readonly kind?: StepKind | (string & {})
  readonly title?: string
  readonly summary?: string
  readonly text?: string | null
  readonly status?: StepStatus | (string & {})
  readonly startedAt?: string | null
  readonly exitCode?: number | null
  readonly durationMs?: number | null
  readonly viewedImagePath?: string | null
  readonly appId?: string | null
}

export interface AgentMessage extends TimelineRowMeta {
  readonly role: 'agent'
  readonly provider?: string
  readonly status?: AgentStatus | (string & {})
  readonly title?: string
  readonly summary?: string
  readonly name?: string
  readonly agentHistory?: boolean
  readonly agentRevision?: number | string
  readonly agentInstanceId?: string
  readonly agentModel?: string
  readonly agentRole?: string
  readonly roleId?: string
  readonly agentAvatar?: string
  readonly model?: string
}

export interface DiffMessage extends TimelineRowMeta {
  readonly role: 'diff'
  readonly title?: string
  readonly text: string
  readonly status?: string
  readonly compact?: boolean
}

export interface SystemMessage extends TimelineRowMeta {
  readonly role: 'system' | 'notice'
  readonly text: string
  readonly status?: string
}

export type TimelineMessage =
  | UserMessage
  | AssistantMessage
  | VisualMessage
  | StepMessage
  | AgentMessage
  | DiffMessage
  | SystemMessage

export interface ActivityRow extends TimelineRowMeta {
  readonly role: 'activity'
  readonly provider?: string
  steps: StepMessage[]
  live?: StepMessage
  preview?: string
}

export interface CompactionRow extends TimelineRowMeta {
  readonly role: 'compaction'
  readonly provider?: string
  readonly title?: string
  readonly summary?: string
  readonly text?: string | null
  readonly status?: StepStatus | (string & {})
  readonly kind?: string
}

export interface AgentsRow extends TimelineRowMeta {
  readonly role: 'agents'
  readonly provider?: string
  agents: AgentMessage[]
  readonly legacy?: boolean
}

export interface WorkingRow extends TimelineRowMeta {
  readonly role: 'working'
  readonly startedAt?: string | null
  readonly text: string
}

export interface ThinkingRow extends TimelineRowMeta {
  readonly role: 'thinking'
  readonly text: string
}

export interface TurnFoldRow extends TimelineRowMeta {
  readonly role: 'turn-fold'
  readonly expanded: boolean
  readonly text: string
}

export interface ForkDividerRow extends TimelineRowMeta {
  readonly role: 'fork'
  readonly source: string
}

export interface ForkHandoffRow extends TimelineRowMeta {
  readonly role: 'fork-handoff'
  readonly from: ForkEndpoint
  readonly to: ForkEndpoint
}

export type TimelineRow =
  | UserMessage
  | AssistantMessage
  | VisualMessage
  | DiffMessage
  | SystemMessage
  | ActivityRow
  | CompactionRow
  | AgentsRow
  | WorkingRow
  | ThinkingRow
  | TurnFoldRow
  | ForkDividerRow
  | ForkHandoffRow

export interface BackgroundTask {
  readonly id: string
  readonly kind: BackgroundTaskKind | (string & {})
  readonly label?: string
  readonly startedAt?: number
  readonly progress?: string
  readonly updatedAt: number
  readonly awaited?: boolean
  readonly agentAvatar?: string
}

export interface PresentedBackground {
  readonly rows: BackgroundTask[]
  readonly title: string
  readonly description: string | undefined
  readonly startedAt: number | undefined
  readonly command: boolean
}

export interface TimelineApproval {
  readonly id: string
  readonly title?: string
  readonly detail?: string
}

export interface TimelineThread {
  readonly id: string
  readonly provider?: string
  readonly status?: ThreadStatus | (string & {})
  readonly turnId?: string
  readonly startedAt?: string | null
  readonly preparingWorktree?: boolean
  readonly background?: readonly BackgroundTask[]
  readonly backgroundWaiting?: boolean
  readonly backgroundHolding?: boolean
  readonly backgroundStopping?: boolean
  readonly historyTruncated?: boolean
  readonly isDraft?: boolean
  readonly messages?: readonly TimelineMessage[]
  readonly approvals?: readonly TimelineApproval[]
  readonly completedTurns?: Readonly<Record<string, CompletedTurn>>
  readonly forkedFrom?: ForkOrigin | null
  readonly retrySuggested?: boolean
  readonly canRetry?: boolean
}

export interface TimelineProviderModel {
  readonly id: string
  readonly name?: string
  readonly displayName?: string
  readonly familyId?: string
  readonly familyName?: string
  readonly effort?: string
  readonly favorite?: boolean
}

export interface TimelineProviderInfo {
  readonly name?: string
  readonly models?: readonly TimelineProviderModel[]
}

export interface TimelineState {
  readonly threads: readonly TimelineThread[]
  readonly issues?: readonly IssueSummary[]
  readonly providers?: Readonly<Record<string, TimelineProviderInfo>>
}

export interface TimelineHistoryIndexItem {
  readonly id: string
  readonly user: string
  readonly assistant: string
}

export interface TimelineHistoryPage {
  readonly ok?: boolean
  readonly items?: readonly TimelineHistoryIndexItem[]
  readonly more?: boolean
}

export interface TimelineHistory {
  index(before: string): Promise<TimelineHistoryPage | null | undefined>
  loadThrough(messageId: string, signal?: AbortSignal): Promise<boolean>
  loadThroughTurn?(turnId: string, signal?: AbortSignal): Promise<boolean>
}

export type TimelineStepRead = (stepId: string) => Promise<string | null>

export interface ResolvedAgent {
  readonly id?: string
  readonly name?: string
  readonly title?: string
  readonly status?: AgentStatus | (string & {})
  readonly messages?: readonly TimelineMessage[]
  readonly truncated?: boolean
  readonly provider?: string
  readonly agentInstanceId?: string
  readonly agentModel?: string
  readonly model?: string
  readonly agentRole?: string
  readonly roleId?: string
  readonly agentAvatar?: string
}

export type TimelineAgentRead = (messageId: string) => Promise<ResolvedAgent[] | null>

export interface TimelineActions {
  readonly fork?: (id: string) => void
  readonly correct?: (id: string) => void
  readonly retry?: (turnId: string) => void
  readonly openThread?: (threadId: string) => void
  readonly reply?: (message: AssistantMessage, body: HTMLElement | null) => void
  readonly cite: (citation: AssistantCitation, anchor: CitationAnchor) => boolean
  readonly publish?: (
    issueId: number,
    messageId: string,
    text: string,
    selector?: AssistantTextSelector,
  ) => void
}

export interface BackgroundViewInput {
  readonly thread: TimelineThread | null | undefined
  readonly ready?: boolean
  readonly busy?: boolean
  readonly running?: boolean
}

export interface BackgroundWorkspace {
  readStep: TimelineStepRead
  action(type: 'cancel' | 'stopBackground', payload: { threadId: string; turnId?: string }): void
}

export interface BackgroundViewController {
  sync(view: BackgroundViewInput): void
}

export interface SelectionToolbarController {
  dismiss(): void
  beforeUpdate(row: HTMLElement): (() => void) | undefined
  syncPublication(): void
  readonly selecting: boolean
}

export interface TimelineMinimapController {
  update(rows: readonly TimelineRow[], thread?: TimelineThread | null): void
  refresh(): void
  revealRow(target: Element | Range): void
  navigating(): boolean
}

export interface TimelineRowHandle<TItem = TimelineRow> {
  readonly row: HTMLElement
  hasAvatar?: boolean
  pending?: boolean
  avatarSignature?: string
  locale?: string
  streaming?: boolean
  context?: string
  message?: TItem
  readonly updateAvatar?: ((speaker: MessageSpeaker | null) => void) | null
  update(item: TItem, streaming?: boolean, context?: string): void
  dispose?(): void
}

export interface TimelinePosition {
  layout: TimelineLayout
  bottom: boolean
  scrollTop: number
  reviewTop: number
  anchor?: { id: string; offset: number } | null
  previousTail?: string
  readonly open: TurnFoldMap
  readonly toggleFold: (id: string, button: HTMLButtonElement) => void
  readonly readStep: TimelineStepRead
  readonly toolbar: SelectionToolbarController
  readonly agentCard: (position: TimelinePosition) => TimelineRowHandle<TimelineRow>
  readonly responses: TimelineActions & { reveal: (reference: RevealReference) => Promise<void> }
  readonly item?: AgentMessage
  readonly persona?: AgentPersona
}

export interface AgentViewController {
  card(position: TimelinePosition): TimelineRowHandle<TimelineRow>
  close(restore?: boolean): void
  open(
    trigger: HTMLElement,
    item: AgentMessage,
    resolveHistory?: ((agents: ResolvedAgent[]) => void) | null,
    cached?: ResolvedAgent | null,
  ): void
  sync(thread: TimelineThread | null | undefined): void
}

export interface TimelineController {
  capture(): void
  show(
    thread: TimelineThread | null | undefined,
    state: TimelineState,
    directory?: string,
    forking?: string | null,
    canRetry?: boolean,
    layoutOnly?: boolean,
    pendingMessage?: UserMessage | null,
  ): void
  reveal(reference: RevealReference): Promise<void>
  revealTurn(turnId: string): Promise<boolean>
  openAgent: AgentViewController['open']
  dismissSelection: SelectionToolbarController['dismiss']
}
