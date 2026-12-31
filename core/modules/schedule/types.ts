export type Recurrence = 'once' | 'daily' | 'weekly'
export type MisfirePolicy = 'skip' | 'catchup_latest'
export type ScheduleSourceKind = 'owner' | 'yueyue'
export type ScheduleActor = 'yueyue' | 'work'
export type InvalidTargetReason = 'project_missing' | 'thread_missing' | 'thread_settled' | 'project_changed'
export type FireOutcome =
  | 'delivered'
  | 'accepted'
  | 'queued'
  | 'skipped'
  | 'skipped_busy'
  | 'skipped_no_session'
  | 'flush_failed'
  | 'skipped_missed_on_boot'
  | 'skipped_missed'
  | 'unknown'
  | 'dropped_crossed_slot'

export type ErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ONCE_IN_PAST'
  | 'INVALID_TARGET'
  | 'WORK_UNAVAILABLE'
  | 'LIMIT_REACHED'
  | 'DISABLED'
  | 'INTERNAL'
  | 'CORRUPT'

export type RunTrigger = 'scheduled' | 'catchup_latest' | 'trial'
export type RunStatus = 'queued' | 'dispatching' | 'running' | 'success' | 'failed' | 'skipped' | 'unknown'
export type RunDelivery = 'accepted' | 'delivered'

export interface ScheduleError extends Error {
  code: ErrorCode
}

export interface PublicError {
  code: ErrorCode
  message: string
}

export interface WorkTarget {
  projectId: string
  threadId: string | null
  generation: number
}

export interface PanelTarget {
  sessionId: string
  epoch: string
  busy?: boolean
}

export type DispatchTarget = (WorkTarget & { busy?: boolean }) | PanelTarget

export interface TargetLike {
  projectId?: string | null
  threadId?: string | null
  sessionId?: string | null
  epoch?: string | null
}

interface ScheduleItemBase {
  id: string
  version: number
  enabled: boolean
  title: string
  prompt: string
  delivery: 'session'
  source?: ScheduleSourceKind
  misfirePolicy?: MisfirePolicy
  catchUp?: true
  recurrence: Recurrence
  at: string
  timezone: string
  daysOfWeek?: number[]
  nextFireAt: string | null
  lastFiredAt: string | null
  activeFireId: string | null
  backoffUntil: string | null
  backoffStep: number
  backoffOriginAt: string | null
  createdAt?: string
  updatedAt?: string
}

export interface YueyueScheduleItem extends ScheduleItemBase {
  actor?: 'yueyue'
  target?: undefined
  pauseReason?: undefined
}

export interface WorkScheduleItem extends ScheduleItemBase {
  actor: 'work'
  source: ScheduleSourceKind
  target: WorkTarget
  pauseReason?: InvalidTargetReason
}

export type ScheduleItem = YueyueScheduleItem | WorkScheduleItem

export interface ProjectedScheduleItem {
  id: string
  version: number
  enabled: boolean
  title: string
  prompt: string
  delivery: 'session'
  actor: ScheduleActor
  target?: WorkTarget
  pauseReason?: InvalidTargetReason | null
  source: ScheduleSourceKind | null
  recurrence: Recurrence
  misfirePolicy: MisfirePolicy
  at: string
  timezone: string
  daysOfWeek: number[] | null
  nextFireAt: string | null
  lastFiredAt: string | null
  activeFireId: string | null
  backoffUntil: string | null
  backoffStep: number
  backoffOriginAt: string | null
  createdAt: string
  updatedAt: string
}

export interface FireRecord {
  fireId: string
  scheduleId: string
  attemptedAt: string
  scheduledAt?: string
  catchUp?: true
  outcome: FireOutcome
}

export interface ScheduleRun {
  id: string
  taskId: string
  title: string
  actor: ScheduleActor
  source: ScheduleSourceKind | null
  trigger: RunTrigger
  status: RunStatus
  reason: string | null
  delivery: RunDelivery | null
  scheduledAt: string
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  sessionId: string | null
  epoch: string | null
  messageId: string | null
  projectId?: string
  threadId?: string | null
  turnId?: string | null
}

export interface ScheduleDoc {
  schemaVersion: 1
  timezoneDefault: string
  items: ScheduleItem[]
  fires: FireRecord[]
  runs?: ScheduleRun[]
}

export interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
}

export interface CalendarPort {
  zonedParts(ms: number, timeZone: string): ZonedParts | null
  zonedTimeToUtc(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    timeZone: string,
    second?: number,
  ): number
  graceMs: number
}

export interface DueSlotResult {
  scheduledAt: string
  missed: boolean
}

export interface RecurrenceItem {
  recurrence: Recurrence
  at: string
  timezone: string
  daysOfWeek?: readonly number[]
}

export interface ScheduleRepository {
  load(): Promise<ScheduleDoc>
  update(mutator: (doc: ScheduleDoc) => ScheduleDoc | Promise<ScheduleDoc>): Promise<ScheduleDoc>
  isCorrupt?(): boolean
}

export interface ScheduleNoticeSource {
  kind: 'chonkyfish-schedule'
  form: 'notice'
  scheduleId: string
  fireId: string | null
  title: string
}

export type OwnerCheck = () => void
export type RunTargetGetter = (item: ScheduleItem, run?: ScheduleRun) => DispatchTarget | null | undefined

export interface ClaimedRun {
  run: ScheduleRun
  item: ScheduleItem | undefined
}

export interface ReceiptBinding {
  version?: number
  delivery?: RunDelivery
  threadId?: string
  turnId?: string
  startedAt?: string
  messageId?: string
}

export interface ReconcileInvalidEntry {
  id: string
  version: number
  reason: string
}

export interface ReconcileFinishedEntry {
  id: string
  projectId: string
  threadId?: string | null
  turnId?: string | null
  startedAt?: string
  endedAt?: string
  status: string
  reason: string | null
}

export interface ReconcileInput {
  invalid?: readonly ReconcileInvalidEntry[]
  finished?: readonly ReconcileFinishedEntry[]
}

export interface RunQueue {
  trial(id: string, version: number, check: (item: ScheduleItem) => DispatchTarget | null | undefined): Promise<ScheduleRun | undefined>
  claim(id: string, getTarget: RunTargetGetter): Promise<ClaimedRun | null>
  receipt(id: string, status: RunStatus, reason: string | null, binding?: ReceiptBinding): Promise<void>
  complete(id: string, status: RunStatus, reason: string | null): Promise<void>
  reconcile(input: ReconcileInput): Promise<void>
  recoverOffline(): Promise<ScheduleDoc>
}

export interface ScheduleCreateInput {
  title?: unknown
  prompt?: unknown
  recurrence?: unknown
  misfirePolicy?: unknown
  at?: unknown
  timezone?: unknown
  daysOfWeek?: unknown
  actor?: unknown
  target?: WorkTarget
  projectId?: unknown
  threadId?: unknown
}

export interface ScheduleUpdateInput {
  id?: unknown
  version?: unknown
  title?: unknown
  prompt?: unknown
  recurrence?: unknown
  misfirePolicy?: unknown
  at?: unknown
  timezone?: unknown
  daysOfWeek?: unknown
  target?: WorkTarget
}

export interface ScheduleListOptions {
  enabledOnly?: boolean
}

export interface ScheduleListResult {
  ok: true
  action: 'list'
  timezoneDefault: string
  items: ProjectedScheduleItem[]
}

export interface ScheduleItemResult {
  ok: true
  action: 'create' | 'update' | 'enable' | 'disable'
  item: ProjectedScheduleItem
}

export interface ScheduleDeleteResult {
  ok: true
  action: 'delete'
  id: string
}

export type ScheduleSuccessResult = ScheduleListResult | ScheduleItemResult | ScheduleDeleteResult
export type ScheduleErrorResult = { ok: false; error: PublicError }
export type ScheduleToolResult = ScheduleSuccessResult | ScheduleErrorResult

export interface ScheduleService {
  list(options?: ScheduleListOptions, managed?: boolean): Promise<ScheduleListResult>
  create(input: ScheduleCreateInput, checkOwner?: OwnerCheck, delegated?: boolean): Promise<ScheduleItemResult>
  update(input: ScheduleUpdateInput, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
  delete(id: unknown, version?: number, checkOwner?: OwnerCheck): Promise<ScheduleDeleteResult>
  enable(id: unknown, version: unknown, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
  disable(id: unknown, version: unknown, checkOwner?: OwnerCheck): Promise<ScheduleItemResult>
  runs: RunQueue | null
  prepareScan(): Promise<{ due: ScheduleItem[]; skipped: number }>
  missSkipBoot(): Promise<{ ok: true; skipped: number }>
  resetBootMissSkipForTests(): void
  ensureFireId(scheduleId: string, expectedVersion?: number, getTarget?: RunTargetGetter): Promise<ScheduleItem | null>
  releaseUnsent(previous: ScheduleItem, fireId: string): Promise<void>
  markDelivered(scheduleId: string, fireId: string): Promise<ScheduleItem | null>
  markUnknown(scheduleId: string, fireId: string): Promise<ScheduleItem | null>
  repairAdvanceIfDelivered(scheduleId: string, fireId: string): Promise<ScheduleItem | null>
  markTransientSkip(scheduleId: string, fireId: string, outcome: FireOutcome): Promise<ScheduleItem | null>
  alreadyDelivered(scheduleId: string, fireId: string): Promise<boolean>
  load(): Promise<ScheduleDoc>
  listDue(doc: ScheduleDoc, nowMs?: number): ScheduleItem[]
  nextWakeAt(doc: ScheduleDoc, nowMs?: number): number | null
  scheduleSource(item: Pick<ScheduleItem, 'id' | 'activeFireId' | 'title'>): ScheduleNoticeSource
  emptyScheduleDoc(timezoneDefault?: string): ScheduleDoc
  dropCurrentSlot<T extends ScheduleItem>(item: T, nowMs: number): T
}

export interface ScheduleToolRunner {
  run(args: unknown): Promise<ScheduleSuccessResult>
}
