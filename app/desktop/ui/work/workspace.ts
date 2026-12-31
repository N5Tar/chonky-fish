import { conversationId as providerId, apiId } from '../../providers/algorithms/catalog.ts'
import { unpackCatalogs } from '../../providers/algorithms/catalog-wire.ts'
import { driverOf, effective } from '../../work/algorithms/provider-settings.ts'
import { copyableDraftText, decodeDraft, isBloodlustCommand } from '../../work/algorithms/composer.ts'
import { isValidSettledRetentionDays, type SettledRetentionPolicy } from '../../work/algorithms/settled-retention.ts'
import { t } from '../i18n.ts'
import type { CompletedTurn, IssueSummary, ResolvedAgent, TimelineMessage } from './timeline-types.ts'
import type { QuestionField } from '../../work/algorithms/answers.ts'
import { type CachedWorktreeEntry, cachedWorktreeMatches, isReusableWorktreeThread, resolveThreadWorktreeTarget } from './algorithms/worktree-session.ts'
import { isPendingFollowUpVisible, pendingUserBubble } from './algorithms/send-start-render.ts'
import type { PendingStartTask } from './algorithms/send-start-render.ts'
import type { MonitorQuery } from '../../work/call-monitor-types.ts'

type RecordLike = Record<string, unknown>

// esbuild replaces these exact globalThis properties in the desktop bundle.
declare const globalThis: {
  readonly __WORK_MAX_REQUEST_BYTES__?: number
  readonly __WORK_MAX_REQUEST_ID_CHARS__?: number
}

export interface ProviderModelEntry {
  readonly id: string
  readonly hidden?: boolean
}

export interface ProviderInfo {
  readonly available?: boolean
  readonly checking?: boolean
  readonly disabled?: boolean
  readonly name?: string
  readonly displayName?: string
  readonly reason?: string
  readonly generation?: string | number
  readonly removed?: readonly string[]
  readonly models?: readonly ProviderModelEntry[]
  readonly [key: string]: unknown
}

export interface ApprovalOption {
  readonly id: string
  readonly label?: string
}

export interface ApprovalItem {
  readonly id: string
  readonly title?: string
  readonly detail?: string
  readonly questions?: readonly QuestionField[]
  readonly options: readonly ApprovalOption[]
}

export interface FollowUpEntry {
  readonly id: string
  readonly text: string
  readonly state: string
  readonly receipt?: string
  readonly savedDraft?: string | null
}

export interface BackgroundEntry {
  readonly id: string
  readonly kind: string
  readonly label?: string
  readonly startedAt?: number
  readonly progress?: string
  readonly updatedAt: number
  readonly awaited?: boolean
  readonly agentAvatar?: string
}

export interface WorkspaceProject {
  readonly id: string
  readonly name?: string
  readonly path?: string
  readonly scratch?: boolean
  readonly unavailable?: boolean
  readonly pinned?: boolean
}

export interface WorkspaceThread {
  id: string
  projectId: string
  provider: string
  lastProvider?: string
  usedProviders?: readonly string[]
  model?: string
  effort?: string
  modelGeneration?: string | number
  reconfirm?: boolean
  workspaceId?: string
  isDraft?: boolean
  title?: string
  draft?: string
  status: string
  turnId?: string
  startedAt?: string
  updatedAt?: string
  settledAt?: string | null
  error?: string
  retrySuggested?: boolean
  envMode?: string
  startFromOrigin?: boolean
  worktreePath?: string
  worktreeUnavailable?: boolean
  worktreeCleaned?: boolean
  preparingWorktree?: boolean
  branch?: string
  unread?: boolean
  background?: readonly BackgroundEntry[]
  backgroundWaiting?: boolean
  backgroundHolding?: boolean
  backgroundStopping?: boolean
  canSteer?: boolean
  canRetry?: boolean
  historyTruncated?: boolean
  followUps?: readonly FollowUpEntry[]
  messages: TimelineMessage[]
  approvals?: readonly ApprovalItem[]
  completedTurns?: Record<string, CompletedTurn>
  forkedFrom?: { readonly threadId: string; readonly turnId: string } | null
}

export interface WorkspaceIssueSummary extends IssueSummary {
  readonly count: number
}

export interface WorkspaceState {
  readonly revision?: number
  readonly deviceName?: string
  readonly projects: readonly WorkspaceProject[]
  readonly threads: readonly WorkspaceThread[]
  readonly providers?: Record<string, ProviderInfo>
  readonly providerSettings?: unknown
  readonly supportsWorktrees?: boolean
  readonly supportsSettlement?: boolean
  readonly followUpMode?: string
  readonly noticeEnabled?: boolean
  readonly noticeLevel?: string
  readonly issues?: readonly WorkspaceIssueSummary[]
  readonly details?: boolean
  readonly settledRetentionDays?: number
  readonly resolvedLocale?: string
  readonly locale?: string
  readonly [key: string]: unknown
}

export interface GitRefEntry {
  readonly name: string
  readonly isRemote?: boolean
  readonly isDefault?: boolean
  readonly current?: boolean
  readonly worktreePath?: string
}

export interface GitRepoInfo {
  readonly isRepo?: boolean
  readonly currentBranch?: string | null
  readonly defaultBranch?: string | null
  readonly error?: string
  readonly loading?: boolean
  readonly requestId?: string
  readonly refs?: readonly GitRefEntry[]
  readonly worktrees?: readonly CachedWorktreeEntry[]
  readonly [key: string]: unknown
}

export interface ModelChoice {
  readonly provider: string
  readonly model: string
  readonly effort: string
  readonly modelGeneration?: string | number
  readonly chooseModel?: boolean
}

export interface InitialSelection {
  readonly projectId: string | null
  readonly threadId: string | null
}

export interface PendingSettlement {
  readonly settled: boolean
  readonly startedAt: string
}

export interface ListedDraft {
  readonly id: string
  readonly projectId: string
  readonly title: string
}

export interface BloodlustEvent {
  readonly threadId: string
  readonly inputId: string
  readonly type: 'startTurn' | 'followUp'
}

export interface WorkspaceOptions {
  readonly post: (message: RecordLike) => void
  readonly changed: (reason?: string) => void
  readonly prefix: string
  readonly maxDraftChars: number
  readonly maxTitleChars: number
  readonly maxRequestBytes?: number
  readonly maxRequestIdChars?: number
  readonly settledRetention?: SettledRetentionPolicy
  readonly initialSelection?: InitialSelection | null
  readonly onBloodlust?: (event: BloodlustEvent) => void
}

interface QueueTask {
  type: string
  body: RecordLike & {
    threadId?: string
    projectId?: string
    turnId?: string
    inputId?: string
    draft?: string
    expectedDraft?: string
    before?: string
    previousThreadId?: string
    action?: string
    mode?: string
    settled?: boolean
    provider?: string
    model?: string
    effort?: string
    modelGeneration?: string | number
    messageId?: string
    approvalId?: string
    optionId?: string
    answers?: unknown
  }
  kind?: 'metadata' | 'followUp'
  choice?: ModelChoice
  draftOverride?: string
  followUpDraft?: string
  selection: number
  worktreeSession?: boolean
  activateOnSuccess?: boolean
  targetWorktreePath?: string
  movingDraftId?: string | null
  projectId?: string | null
  workspaceId?: string
  provider?: string
  model?: string
  effort?: string
  retrievedDraft?: string
  composerVersion?: number | null
  pendingStart?: PendingStartTask
  startedAt?: string
  moveOnChoose?: boolean
}

type ReadEntry =
  | {
      readonly kind: 'reply'
      readonly resolve: (reply: RecordLike | null) => void
      readonly readTurn?: string
    }
  | {
      readonly kind: 'step'
      readonly threadId: string
      readonly messageId: string
      readonly resolve: (value: string | null) => void
    }
  | {
      readonly kind: 'agent'
      readonly threadId: string
      readonly messageId: string
      readonly resolve: (value: ResolvedAgent[] | null) => void
    }

interface IssueNote {
  id?: unknown
  text: string
}

interface HistoryPageReply {
  readonly ok?: boolean
  readonly error?: string
  readonly messages?: TimelineMessage[]
  readonly completedTurns?: Record<string, CompletedTurn>
  readonly historyTruncated?: boolean
  readonly [key: string]: unknown
}

const utf8Encoder = new TextEncoder()
const EMPTY_SETTLEMENTS = new Map<string, { readonly settled: boolean; readonly startedAt: string }>()
const RUNNING_STATUSES = new Set(['starting', 'running', 'waiting', 'cancelling'])
const AVAILABLE_STATUSES = new Set(['idle', 'completed', 'failed', 'cancelled', 'unknown', 'background'])
const NON_BLOCKING_TYPES = new Set(['loadModels', 'refreshModels', 'renameThread', 'pinProject'])

/** 同一会话的设置和发送按顺序处理，其他会话独立接收回执；Composer 输入仅保留在当前会话内存中。 */
const running = (thread: WorkspaceThread | null | undefined): boolean => Boolean(thread && RUNNING_STATUSES.has(thread.status))
const active = (item: WorkspaceThread | null | undefined): boolean => Boolean(item?.turnId && running(item) && item.status !== 'cancelling')
const startsTurn = (task: QueueTask | null | undefined): boolean => task?.type === 'startTurn' || task?.type === 'retryTurn'
const submitting = (task: QueueTask | null | undefined): boolean => startsTurn(task) || task?.type === 'followUp'
const locked = (thread: WorkspaceThread | null | undefined): boolean => Boolean(thread?.background || running(thread))
const isPlainRecord = (value: unknown): value is RecordLike =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const validState = (value: unknown): value is WorkspaceState =>
  isPlainRecord(value) && Array.isArray(value.projects) && Array.isArray(value.threads)
const TEXT_MESSAGE_ROLES = new Set(['user', 'assistant', 'visual', 'diff', 'system', 'notice'])

function isTimelineMessage(value: unknown): value is TimelineMessage {
  if (!isPlainRecord(value) || typeof value.id !== 'string' || typeof value.role !== 'string') return false
  if (value.role === 'step') return value.text === undefined || value.text === null || typeof value.text === 'string'
  if (value.role === 'agent') return true
  return TEXT_MESSAGE_ROLES.has(value.role) && typeof value.text === 'string'
}

function isTimelineMessages(value: unknown): value is TimelineMessage[] {
  return Array.isArray(value) && value.every(isTimelineMessage)
}

function isCompletedTurn(value: unknown): value is CompletedTurn {
  return isPlainRecord(value) &&
    (value.startedAt === undefined || value.startedAt === null || typeof value.startedAt === 'string') &&
    (value.completedAt === undefined || value.completedAt === null || typeof value.completedAt === 'string')
}

function isCompletedTurnMap(value: unknown): value is Record<string, CompletedTurn> {
  if (!isPlainRecord(value)) return false
  for (const key of Object.keys(value)) {
    if (!isCompletedTurn(value[key])) return false
  }
  return true
}

function isResolvedAgent(value: unknown): value is ResolvedAgent {
  return isPlainRecord(value) &&
    (value.id === undefined || typeof value.id === 'string') &&
    (value.name === undefined || typeof value.name === 'string') &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.status === undefined || typeof value.status === 'string') &&
    (value.truncated === undefined || typeof value.truncated === 'boolean') &&
    (value.messages === undefined || isTimelineMessages(value.messages))
}

function isResolvedAgents(value: unknown): value is ResolvedAgent[] {
  return Array.isArray(value) && value.every(isResolvedAgent)
}

function isGitRefEntry(value: unknown): value is GitRefEntry {
  return isPlainRecord(value) && typeof value.name === 'string' &&
    (value.isRemote === undefined || typeof value.isRemote === 'boolean') &&
    (value.isDefault === undefined || typeof value.isDefault === 'boolean') &&
    (value.current === undefined || typeof value.current === 'boolean') &&
    (value.worktreePath === undefined || typeof value.worktreePath === 'string')
}

function isCachedWorktreeEntry(value: unknown): value is CachedWorktreeEntry {
  return isPlainRecord(value) &&
    (value.path === undefined || typeof value.path === 'string') &&
    (value.branch === undefined || value.branch === null || typeof value.branch === 'string')
}

function isGitRepoInfo(value: unknown): value is GitRepoInfo {
  return isPlainRecord(value) &&
    (value.isRepo === undefined || typeof value.isRepo === 'boolean') &&
    (value.currentBranch === undefined || value.currentBranch === null || typeof value.currentBranch === 'string') &&
    (value.defaultBranch === undefined || value.defaultBranch === null || typeof value.defaultBranch === 'string') &&
    (value.error === undefined || typeof value.error === 'string') &&
    (value.loading === undefined || typeof value.loading === 'boolean') &&
    (value.requestId === undefined || typeof value.requestId === 'string') &&
    (value.refs === undefined || (Array.isArray(value.refs) && value.refs.every(isGitRefEntry))) &&
    (value.worktrees === undefined || (Array.isArray(value.worktrees) && value.worktrees.every(isCachedWorktreeEntry)))
}

function isIssueNote(value: unknown): value is IssueNote {
  return isPlainRecord(value) && typeof value.text === 'string'
}

function isIssueNotes(value: unknown): value is IssueNote[] {
  return Array.isArray(value) && value.every(isIssueNote)
}

function parseHistoryPage(reply: RecordLike | null): HistoryPageReply | null {
  if (!reply) return null
  return {
    ...reply,
    ok: typeof reply.ok === 'boolean' ? reply.ok : undefined,
    error: asString(reply.error),
    messages: isTimelineMessages(reply.messages) ? reply.messages : undefined,
    completedTurns: isCompletedTurnMap(reply.completedTurns) ? reply.completedTurns : undefined,
    historyTruncated: typeof reply.historyTruncated === 'boolean' ? reply.historyTruncated : undefined,
  }
}
const editingFollowUp = (item: WorkspaceThread | null | undefined): FollowUpEntry | undefined =>
  item?.followUps?.find(entry => entry.savedDraft != null)

function scopedState(state: WorkspaceState, projectId: string | null): WorkspaceState {
  if (!state.providerSettings || !state.providers) return state
  const providers = Object.fromEntries(Object.entries(state.providers).map(([id, info]) =>
    [id, effective(info, projectId) ? info : { ...info, available: false, disabled: true, reason: '已停用此提供方，请切换模型或前往设置启用。' }]))
  return { ...state, providers }
}

const savingDraft = (task: QueueTask | null | undefined): boolean => task?.type === 'saveDraft' || task?.type === 'saveSessionDraft'
const changingCheckout = (task: QueueTask | null | undefined): boolean => task?.type === 'setWorkspace' || task?.type === 'switchBranch'
const blocking = (task: QueueTask | null | undefined): boolean => Boolean(task && !savingDraft(task) && !NON_BLOCKING_TYPES.has(task.type))
const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const isRecord = (value: unknown): value is RecordLike => value !== null && typeof value === 'object'

export function createWorkspace({
  post,
  changed,
  prefix,
  maxDraftChars,
  maxTitleChars,
  maxRequestBytes = globalThis.__WORK_MAX_REQUEST_BYTES__,
  maxRequestIdChars = globalThis.__WORK_MAX_REQUEST_ID_CHARS__,
  settledRetention,
  initialSelection,
  onBloodlust,
}: WorkspaceOptions) {
  let state: WorkspaceState = { projects: [], threads: [] }
  let projectId: string | null = null
  let threadId: string | null = null
  let selection = 0
  let preferred: ModelChoice | null = null
  let pendingInitial = initialSelection ?? null
  const pending = new Map<string, QueueTask>()
  let serial = 0
  let error = ''
  let ready = false
  let disconnected = false
  let cachedScoped: { state: WorkspaceState | null; projectId: string | null; value: WorkspaceState | null } = {
    state: null, projectId: null, value: null,
  }
  const queue: QueueTask[] = []
  const reads = new Map<string, ReadEntry>()
  const repositories = new Map<string, GitRepoInfo>()
  // 当前会话的未发送输入仅驻留内存，切换会话或重开后不落盘、不回填。
  let composerVersion = 0
  let composer: { threadId: string | null; draft: string | null; version: number } = {
    threadId: null, draft: null, version: 0,
  }
  // 编辑排队消息时暂存同一会话的内存输入，更新/取消后恢复，切换会话即丢弃。
  let stashed: { threadId: string; inputId: string | undefined; draft: string } | null = null
  const setComposer = (nextThread: string | null, draft: string | null): void => {
    composer = { threadId: nextThread, draft, version: ++composerVersion }
  }
  // 模型/强度/权限选择独立于输入框文本，避免切换设置时保存正文。
  const choices = new Map<string, ModelChoice>()
  const errors = new Map<string, string>()
  // 空白会话只在窗口中预留 ID。需要落库（首发/工作区/议题）时仅写入空白元数据行。
  const local = new Map<string, WorkspaceThread>()

  const project = (): WorkspaceProject | undefined => state.projects.find(item => item.id === projectId)
  const stored = (id: string | null | undefined): WorkspaceThread | undefined =>
    id == null ? undefined : state.threads.find(item => item.id === id)
  const findThread = (id: string | null | undefined): WorkspaceThread | undefined =>
    id == null ? undefined : (stored(id) || local.get(id))
  const draftOfActive = (item: WorkspaceThread | undefined): string =>
    composer.threadId === item?.id && composer.draft !== null
      ? composer.draft
      : (editingFollowUp(item) ? item?.draft ?? '' : '')
  const textOf = (item: WorkspaceThread | undefined): string => item?.id === threadId ? draftOfActive(item) : ''

  function findTask(match: (task: QueueTask) => boolean): QueueTask | undefined {
    for (const task of pending.values()) if (match(task)) return task
    for (let i = 0; i < queue.length; i++) if (match(queue[i]!)) return queue[i]
    return undefined
  }
  const someTask = (match: (task: QueueTask) => boolean): boolean => findTask(match) !== undefined
  const busy = (): boolean => someTask(task => blocking(task) && (task.body.threadId ?? task.movingDraftId ?? null) === threadId)
  const hasCheckoutTask = (id: string | null): boolean => someTask(task => changingCheckout(task) && task.body.threadId === id)
  const waitingSend = (id: string | null): QueueTask | undefined => findTask(item => submitting(item) && item.body.threadId === id)

  function getScopedState(): WorkspaceState {
    if (cachedScoped.state === state && cachedScoped.projectId === projectId && cachedScoped.value) return cachedScoped.value
    const value = scopedState(state, projectId)
    cachedScoped = { state, projectId, value }
    return value
  }

  function pendingSettlements() {
    if (!pending.size && !queue.length) return EMPTY_SETTLEMENTS
    let map: Map<string, { readonly settled: boolean; readonly startedAt: string }> | null = null
    const visit = (task: QueueTask): void => {
      if (task.type !== 'setSettled' || typeof task.body.threadId !== 'string' || typeof task.body.settled !== 'boolean') return
      if (!map) map = new Map()
      map.set(task.body.threadId, { settled: task.body.settled, startedAt: task.startedAt ?? '' })
    }
    for (const task of pending.values()) visit(task)
    for (let i = 0; i < queue.length; i++) visit(queue[i]!)
    return map || EMPTY_SETTLEMENTS
  }

  function thread(): WorkspaceThread | undefined {
    const item = findThread(threadId)
    const choice = threadId ? choices.get(threadId) : undefined
    if (!item || !choice) return item
    const next: WorkspaceThread = {
      ...item,
      ...(choice.chooseModel && { reconfirm: false, modelGeneration: choice.modelGeneration }),
      provider: choice.provider ?? item.provider,
      model: choice.model ?? item.model,
      effort: choice.effort ?? item.effort,
    }
    if (active(item) && (next.provider !== item.provider || next.model !== item.model || next.effort !== item.effort)) {
      next.canSteer = false
    }
    return next
  }

  function available(item: WorkspaceThread | undefined): boolean {
    if (!item) return false
    const info = state.providers?.[item.provider]
    if (info?.removed?.includes(item.model ?? '')) return false
    if (item.reconfirm || (item.modelGeneration !== undefined && item.modelGeneration !== (info?.generation || ''))) return false
    if (apiId(item.provider) && !info?.models?.some(m => m.id === item.model)) return false
    return !item.worktreeUnavailable && Boolean(providerId(item.provider)) && Boolean(effective(info, item.projectId)) &&
      info?.available === true && state.projects.some(p => p.id === item.projectId && !p.unavailable) &&
      !item.backgroundStopping && AVAILABLE_STATUSES.has(item.status)
  }

  const canFollow = (item: WorkspaceThread | undefined): boolean => Boolean(state.followUpMode && active(item))

  function validControl(type: string, body: QueueTask['body']): boolean {
    const current = stored(body.threadId)
    if (type === 'stopBackground') return Boolean(current?.turnId === body.turnId && current?.background?.length &&
      !current.backgroundStopping && !running(current))
    if (type === 'retryTurn') return available(current) && Boolean(current?.canRetry) && current?.turnId === body.turnId
    if (type === 'startTurn') return available(current) && current?.draft === (body.expectedDraft ?? body.draft)
    if (type === 'followUp') return canFollow(current) && current?.turnId === body.turnId && current?.draft === (body.expectedDraft ?? body.draft)
    if (type === 'manageFollowUp') return Boolean(current?.turnId === body.turnId &&
      current?.followUps?.some(item => item.id === body.inputId && item.state !== 'steering') &&
      (body.action !== 'promote' || canFollow(current)))
    if (type === 'moveSessionDraft') return Boolean(current?.isDraft && current.projectId === body.projectId)
    if (type === 'setWorkspace' || type === 'switchBranch') {
      if (!current || locked(current) || current.projectId !== body.projectId) return false
      if (type === 'setWorkspace' && body.previousThreadId) {
        const source = stored(body.previousThreadId)
        if (!source || source.projectId !== body.projectId || !isReusableWorktreeThread(source)) return false
      }
      return true
    }
    if (type === 'removeProject') return !state.threads.some(row => row.projectId === body.projectId && locked(row))
    if (type === 'forkThread') return Boolean(current?.messages.some(row => row.id === body.messageId && row.role === 'assistant'))
    if (type === 'correctMessage') return Boolean(current?.messages.some(row => row.id === body.messageId && row.role === 'user'))
    if (type === 'deleteThread') return Boolean(current && !locked(current))
    if (type === 'renameThread') return Boolean(current && !current.isDraft)
    if (type === 'setSettled') return Boolean(state.supportsSettlement && current && !current.isDraft && !locked(current))
    if (type === 'answer' || type === 'answerQuestions' || type === 'cancel') {
      if (!body.turnId || current?.turnId !== body.turnId) return false
      if (type === 'cancel') return running(current) && current.status !== 'cancelling'
      return current.status === 'waiting' && Boolean(current.approvals?.some(a =>
        a.id === body.approvalId && (type === 'answerQuestions'
          ? Boolean(a.questions?.length && Array.isArray(body.answers))
          : a.options.some(option => option.id === body.optionId))))
    }
    return true
  }

  function sendRequest(payload: RecordLike): Promise<RecordLike | null> {
    const requestId = prefix + '-' + ++serial
    return new Promise(resolve => {
      reads.set(requestId, { kind: 'reply', resolve })
      try { post({ ...payload, requestId }) }
      catch { reads.delete(requestId); resolve(null) }
    })
  }

  function send(task: QueueTask): void {
    const requestId = prefix + '-' + ++serial
    pending.set(requestId, task)
    try {
      post({ requestId, type: task.type, ...task.body })
    } catch {
      receive({ type: 'disconnected' })
    }
  }

  function fail(body: { readonly threadId?: string }, reason: string): void {
    if (body.threadId) errors.set(body.threadId, reason)
    else error = reason
  }

  function pump(): void {
    if (!queue.length) return
    const occupied = new Set<string | undefined>()
    for (const task of pending.values()) occupied.add(task.body.threadId)
    while (queue.length) {
      const index = queue.findIndex(task => !occupied.has(task.body.threadId))
      if (index < 0) break
      const [task] = queue.splice(index, 1)
      if (!task) break
      const item = findThread(task.body.threadId)
      if (savingDraft(task)) {
        if (!item) continue
        if (task.kind === 'followUp') {
          task.type = 'saveDraft'
          task.body = { threadId: item.id, draft: task.followUpDraft }
        } else {
          const saved = stored(item.id)
          const draft = task.draftOverride !== undefined
            ? task.draftOverride
            : (item.isDraft && !saved ? '' : (saved?.draft ?? ''))
          const choice = task.choice
          const targetProvider = choice?.provider ?? item.provider
          task.type = item.isDraft ? 'saveSessionDraft' : 'saveDraft'
          task.body = { threadId: item.id, draft }
          if (item.isDraft) {
            task.body.projectId = item.projectId
            task.body.provider = targetProvider
          }
          if (item.isDraft || choice?.chooseModel) {
            const previous = saved?.provider === targetProvider ? saved : null
            const switching = !item.isDraft && Boolean(saved) && saved?.provider !== targetProvider
            const nextModel = choice?.model ?? (item.isDraft ? item.model : previous?.model) ?? ''
            const nextEffort = choice?.effort ?? (item.isDraft ? item.effort : previous?.effort) ?? ''
            if (switching) task.body.provider = targetProvider
            if (switching || nextModel !== (previous?.model || '') || (choice?.chooseModel && previous?.reconfirm)) task.body.model = nextModel
            if (task.body.model !== undefined && apiId(targetProvider)) task.body.provider = targetProvider
            const generation = choice?.modelGeneration ?? (!saved ? item.modelGeneration : undefined)
            if (generation !== undefined) task.body.modelGeneration = generation
            if (nextEffort !== (previous?.effort || '') || (task.body.model && nextEffort)) {
              task.body.effort = nextEffort
            }
          }
        }
      }
      const staleSource = Boolean(task.targetWorktreePath && stored(task.body.previousThreadId)?.worktreePath !== task.targetWorktreePath)
      if (staleSource || !validControl(task.type, task.body) ||
          (startsTurn(task) && (!item || item.provider !== task.provider || item.projectId !== task.projectId ||
            item.workspaceId !== task.workspaceId || (item.model || '') !== task.model || (item.effort || '') !== task.effort))) {
        fail(task.activateOnSuccess ? {} : task.body, task.activateOnSuccess ? t('sidebar.worktreeChanged') : '工作状态已变化，请核对当前会话后再操作。')
        continue
      }
      occupied.add(task.body.threadId)
      send(task)
    }
  }

  function queueMetadata(id: string, draftOverride?: string): QueueTask {
    const choice = choices.get(id)
    const task: QueueTask = { type: 'saveDraft', kind: 'metadata', body: { threadId: id }, choice, draftOverride, selection }
    queue.push(task)
    return task
  }

  // Only creates the SQLite thread row for a local blank session (e.g. before linking an issue).
  // Never writes the composer's unsent text.
  async function persistNewThread(id: string): Promise<void> {
    const selected = selection
    const item = local.get(id)
    if (!ready || threadId !== id || !item) {
      throw new Error('会话已变更，请核对后重试。')
    }
    const choice = choices.get(id)
    const provider = choice?.provider ?? item.provider
    const body: RecordLike = { threadId: id, projectId: item.projectId, provider, draft: '' }
    const nextModel = choice?.model ?? item.model ?? ''
    const nextEffort = choice?.effort ?? item.effort ?? ''
    if (nextModel) body.model = nextModel
    const generation = choice?.modelGeneration ?? item.modelGeneration
    if (generation !== undefined) body.modelGeneration = generation
    if (nextEffort) body.effort = nextEffort
    const reply = await sendRequest({ type: 'saveSessionDraft', ...body })
    if (reply?.ok && validState(reply.state)) {
      apply(reply.state)
      if (choices.get(id) === choice) choices.delete(id)
      changed()
    }
    if (!ready || selected !== selection || threadId !== id || !stored(id)) {
      throw new Error(asString(reply?.error) || '会话已变更或未能创建会话，请核对后重试。')
    }
  }

  function activate(nextProject: string | null, nextThread: string | null): void {
    const switchedThread = nextThread !== threadId
    selection++
    projectId = nextProject
    threadId = nextThread
    if (switchedThread) {
      setComposer(nextThread, null)
      stashed = null
    }
    error = ''
  }

  function isReusableBlank(item: WorkspaceThread | undefined, nextProject: string, expectedWorktreePath = ''): item is WorkspaceThread {
    if (!item || item.projectId !== nextProject || !item.isDraft || item.envMode === 'worktree' || item.preparingWorktree) return false
    if (expectedWorktreePath) {
      if (item.worktreePath !== expectedWorktreePath || item.worktreeUnavailable || item.worktreeCleaned) return false
    } else if (item.worktreePath) return false
    return !errors.has(item.id) && !hasCheckoutTask(item.id) && !waitingSend(item.id) && !item.draft &&
      !(item.id === threadId && composer.threadId === item.id && composer.draft) &&
      !state.issues?.some(issue => issue.threadIds.includes(item.id))
  }

  function isCleanCandidate(item: Pick<WorkspaceThread, 'provider' | 'model' | 'reconfirm' | 'modelGeneration'> | ModelChoice | null | undefined, nextProject: string): boolean {
    if (!item || !providerId(item.provider)) return false
    const info = state.providers?.[item.provider]
    if (!effective(info, nextProject) || ('reconfirm' in item && item.reconfirm)) return false
    if (item.modelGeneration !== undefined && item.modelGeneration !== (info?.generation || '')) return false
    const model = item.model || ''
    if (info?.removed?.includes(model)) return false
    if (apiId(item.provider) && model && !info?.models?.some(m => m.id === model && !m.hidden)) return false
    return true
  }

  function createLocalDraft(nextProject: string, { preferCleanModel = false, fallbackPrior = null }: { preferCleanModel?: boolean; fallbackPrior?: WorkspaceThread | null } = {}): string {
    const current = thread()
    const prior = preferCleanModel
      ? [preferred, current, fallbackPrior, state.threads.find(item => item.projectId === nextProject)]
          .find(candidate => isCleanCandidate(candidate, nextProject))
      : (preferred || current || state.threads.find(item => item.projectId === nextProject))
    const last = prior?.provider
    const providers = Object.keys(state.providers ?? {}).filter(id => providerId(id) && effective(state.providers?.[id], nextProject))
    const installed = (name: string): boolean => providers.includes(name) && Boolean(state.providers?.[name]?.available || state.providers?.[name]?.checking)
    const provider = last || providers.find(installed) || providers[0] || 'codex'
    const id = crypto.randomUUID()
    const model = provider === last ? prior?.model || '' : ''
    const effort = model ? prior?.effort || '' : ''
    const modelGeneration = preferCleanModel
      ? (provider === last ? (prior?.modelGeneration ?? state.providers?.[provider]?.generation) : state.providers?.[provider]?.generation)
      : (prior?.modelGeneration ?? state.providers?.[provider]?.generation)
    local.set(id, {
      id, projectId: nextProject, provider, model, effort,
      ...(!preferCleanModel && prior && 'reconfirm' in prior && prior.reconfirm && { reconfirm: true }),
      modelGeneration, isDraft: true, title: '新会话', draft: '',
      status: 'idle', messages: [], approvals: [],
    })
    return id
  }

  function blank(nextProject: string): void {
    const target = state.projects.find(p => p.id === nextProject)
    if (!target || target.unavailable) return
    const current = thread()
    const previous = isReusableBlank(current, nextProject)
      ? current
      : [...local.values(), ...state.threads].find(item => isReusableBlank(item, nextProject))
    if (previous) {
      activate(nextProject, previous.id)
      return
    }
    activate(nextProject, createLocalDraft(nextProject))
  }

  function newWorktreeSession(value: { readonly fromThreadId?: string; readonly expectedWorktreePath?: string }): void {
    const source = stored(value.fromThreadId)
    const targetProject = source && state.projects.find(p => p.id === source.projectId)
    const target = resolveThreadWorktreeTarget(state, source, targetProject)
    const changedPath = value.expectedWorktreePath !== undefined && (!target.ok || target.worktreePath !== value.expectedWorktreePath)
    if (!target.ok || changedPath) {
      error = changedPath ? t('sidebar.worktreeChanged') : t('sidebar.worktreeUnavailable')
      changed()
      return
    }
    if (target.kind === 'local') { select(target.projectId); return }
    const current = thread()
    const reusable = isReusableBlank(current, target.projectId, target.worktreePath)
      ? current
      : state.threads.find(item => isReusableBlank(item, target.projectId, target.worktreePath))
    if (reusable) {
      activate(target.projectId, reusable.id)
      if (repositories.has(target.projectId) && !cachedWorktreeMatches(repositories.get(target.projectId), reusable.worktreePath, reusable.branch)) {
        loadRefs(true)
      }
      changed('focus')
      return
    }
    const inflight = findTask(task =>
      task.type === 'setWorkspace' && Boolean(task.activateOnSuccess) &&
      task.body.projectId === target.projectId &&
      task.targetWorktreePath === target.worktreePath)
    if (inflight) {
      inflight.selection = selection
      return
    }
    const id = createLocalDraft(target.projectId, { preferCleanModel: true, fallbackPrior: source })
    error = ''
    const meta = queueMetadata(id, '')
    meta.worktreeSession = true
    queue.push({
      type: 'setWorkspace',
      body: {
        threadId: id,
        projectId: target.projectId,
        envMode: 'local',
        branch: '',
        isRemote: false,
        previousThreadId: target.previousThreadId,
        startFromOrigin: false,
      },
      selection,
      activateOnSuccess: true,
      targetWorktreePath: target.worktreePath,
    })
    pump()
    changed()
  }

  function openProject(id: string): void {
    const recent = state.threads.find(item => item.projectId === id && !item.isDraft)
    if (recent) activate(id, recent.id)
    else blank(id)
  }

  function select(nextProject: string, nextThread: string | null = null): void {
    if (nextThread && findThread(nextThread)?.projectId !== nextProject) return
    if (!state.projects.some(item => item.id === nextProject)) return
    if (nextThread) activate(nextProject, nextThread)
    else blank(nextProject)
    changed('focus')
  }

  function fitsRequest(type: string, body: RecordLike): boolean {
    if (typeof maxRequestBytes !== 'number' || !Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0 ||
        typeof maxRequestIdChars !== 'number' || !Number.isSafeInteger(maxRequestIdChars) || maxRequestIdChars <= 0) {
      return false
    }
    const maxId = 'x'.repeat(maxRequestIdChars)
    const frame = {
      requestId: maxId,
      type,
      ...body,
      ...(type === 'startTurn' && {
        expectedProvider: maxId,
        expectedProjectId: maxId,
        expectedModel: maxId,
        expectedEffort: maxId,
        expectedWorkspaceId: maxId,
      }),
    }
    return utf8Encoder.encode(JSON.stringify(frame)).length + 1 <= maxRequestBytes
  }

  function editDraft(draft: string): void {
    const current = thread()
    if (!current || draft.length > maxDraftChars) return
    setComposer(threadId, draft)
    changed('status')
  }

  function moveDraft(targetProjectId: string): void {
    const current = thread()
    if (!current?.isDraft || current.projectId === targetProjectId ||
        !state.projects.some(item => item.id === targetProjectId && !item.unavailable) || !threadId) return
    const localThread = local.get(threadId)
    if (localThread) {
      // 在标题里切换项目时保留这份空白新会话的身份、执行器和当前内存输入。
      for (const [id, item] of local) {
        if (item.projectId === targetProjectId && id !== threadId) local.delete(id)
      }
      localThread.projectId = targetProjectId
      activate(targetProjectId, threadId)
      changed('focus')
      return
    }
    if (choices.has(threadId)) queueMetadata(threadId)
    queue.push({ type: 'moveSessionDraft', body: { threadId, projectId: projectId ?? undefined, targetProjectId }, selection })
    pump()
    changed()
  }

  // Git discovery is independent of the send queue. Late results
  // belong to the project which requested them, never the current selection.
  function loadRefs(force = false): void {
    const currentProject = project()
    if (!ready || !state.supportsWorktrees || !currentProject || currentProject.scratch || currentProject.unavailable || !projectId) return
    const id = projectId
    const cached = repositories.get(id)
    if (cached?.loading || (cached && !force)) return
    const requestId = prefix + '-' + ++serial
    repositories.set(id, { ...cached, loading: true, requestId, error: '' })
    reads.set(requestId, {
      kind: 'reply',
      resolve(reply) {
        if (repositories.get(id)?.requestId !== requestId) return
        repositories.set(id, reply?.ok && isGitRepoInfo(reply.git)
          ? reply.git
          : { ...cached, error: asString(reply?.error) || '无法读取 Git 分支。', loading: false })
        if (projectId === id) changed()
      },
    })
    try { post({ type: 'loadRefs', requestId, projectId: id }) }
    catch { reads.delete(requestId); repositories.delete(id) }
  }

  // Settings has no selected thread. Keep a scan off the send queue.
  async function manageWorktrees(type: string, body: RecordLike = {}): Promise<RecordLike> {
    const offline = { ok: false, error: '请重新连接工作台后刷新工作树。' }
    if (!ready || !state.supportsWorktrees) return offline
    const reply = await sendRequest({ type, ...body })
    if (!reply || !ready) return offline
    if (type === 'cleanWorktrees' && reply.ok) {
      if (!validState(reply.state)) return offline
      if (reply.removed) repositories.clear()
      apply(reply.state)
      if (reply.removed) loadRefs()
      changed()
    }
    return reply
  }

  function changeCheckout(type: 'setWorkspace' | 'switchBranch', value: RecordLike | undefined, current: WorkspaceThread | undefined): void {
    const git = projectId ? repositories.get(projectId) : undefined
    if (!current || locked(current) || !git?.isRepo || !value || !threadId || !projectId) return
    const body: QueueTask['body'] = { threadId, projectId }
    if (type === 'setWorkspace') {
      const worktreePath = asString(value.worktreePath)
      const previous = worktreePath && state.threads.find(item =>
        item.projectId === projectId && item.worktreePath === worktreePath && isReusableWorktreeThread(item))
      if (worktreePath && !previous) return
      const base = value.envMode === 'worktree'
      const branch = asString(value.branch)
      const ref = base ? (branch
        ? git.refs?.find(r => r.name === branch && (value.isRemote === undefined || r.isRemote === value.isRemote))
        : git.refs?.find(r => r.isDefault) ?? git.refs?.find(r => r.current)) : undefined
      if (base && !ref) {
        fail(body, '没有可用的起始分支，请先在仓库中创建提交。')
        changed()
        return
      }
      Object.assign(body, {
        envMode: value.envMode,
        branch: ref?.name || '',
        isRemote: Boolean(ref?.isRemote),
        previousThreadId: previous ? previous.id : '',
        startFromOrigin: value.startFromOrigin !== false,
      })
    } else {
      Object.assign(body, { branch: value.branch, create: Boolean(value.create), isRemote: Boolean(value.isRemote) })
    }
    if (local.has(threadId)) queueMetadata(threadId, '')
    errors.delete(threadId)
    queue.push({ type, body, selection })
    pump()
    changed()
  }

  function action(type: string, value?: unknown): void {
    if (type === 'openCompanion' || type === 'openScheduledTasks') {
      // 原生页面切换没有回执，不进入工作请求队列。
      try { post({ requestId: prefix + '-' + ++serial, type }) }
      catch {
        error = type === 'openCompanion' ? '无法切换到宠物陪伴。' : '无法切换到定时任务。'
        changed()
      }
      return
    }
    if (ready && type === 'newSession') {
      if (isRecord(value)) { newWorktreeSession(value); return }
      const target = typeof value === 'string' ? value : projectId
      if (target) select(target)
      return
    }
    if (ready && type === 'openScratch') {
      const existing = state.projects.find(item => item.scratch)
      if (existing?.unavailable) {
        error = '无项目会话目录不可用。请恢复原目录后重试。'
        changed()
        return
      }
      if (existing) {
        if (value === 'move') moveDraft(existing.id)
        else select(existing.id)
        return
      }
      if (someTask(task => task.type === type)) return
      const movingDraftId = value === 'move' && thread()?.isDraft ? threadId : null
      queue.push({ type, body: {}, selection, movingDraftId })
      pump()
      changed()
      return
    }
    if (ready && type === 'pinProject') {
      if (!isRecord(value) || typeof value.projectId !== 'string' ||
          !state.projects.some(p => p.id === value.projectId) || typeof value.pinned !== 'boolean') return
      queue.push({ type, body: { projectId: value.projectId, pinned: value.pinned }, selection })
      pump()
      return
    }
    if (type === 'renameThread') {
      if (!ready || !isRecord(value) || typeof value.threadId !== 'string' || typeof value.title !== 'string') return
      if (!validControl(type, { threadId: value.threadId })) return
      const title = value.title.trim()
      error = !title ? '会话标题不能为空。' : Array.from(title).length > maxTitleChars
        ? '会话标题最多 ' + maxTitleChars + ' 个字符。' : ''
      if (!error) {
        queue.push({ type, body: { threadId: value.threadId, title }, selection })
        pump()
      }
      changed()
      return
    }
    if (busy() || (!ready && type !== 'snapshot')) return
    const body: QueueTask['body'] = {}
    const current = thread()
    if (type === 'setWorkspace' || type === 'switchBranch') {
      changeCheckout(type, isRecord(value) ? value : undefined, current)
      return
    }
    if (type === 'moveSessionDraft') {
      if (typeof value === 'string') moveDraft(value)
      return
    }
    if (type === 'refreshModels' || type === 'loadModels') {
      if (someTask(item => item.type === type)) return
      queue.push({ type, body, selection })
      pump()
      return
    }
    if (type === 'setModel') {
      const record = isRecord(value) ? value : {}
      const provider = asString(record.provider)
      const model = record.model
      const effort = record.effort === undefined ? '' : record.effort
      if (!current || !provider || !providerId(provider) || !effective(state.providers?.[provider], projectId) ||
          (state.providerSettings && !state.providers?.[provider]) || typeof model !== 'string' || typeof effort !== 'string' ||
          project()?.unavailable || !threadId || (effort && (!model || driverOf(provider) !== 'codex'))) return
      preferred = { provider, model, effort, modelGeneration: state.providers?.[provider]?.generation }
      if (current.reconfirm || current.modelGeneration !== preferred.modelGeneration || current.provider !== provider || (current.model || '') !== model || (current.effort || '') !== effort) {
        const previous = choices.get(threadId)
        choices.set(threadId, { ...previous, ...preferred, chooseModel: true })
      }
      changed('model')
      return
    }
    let retrievedDraft: string | undefined
    let followUpEditDraft: string | undefined
    let composerVersionAtSend: number | null = null
    let pendingStart: PendingStartTask | null = null
    let startedAt = ''
    if (type === 'setSettled') {
      if (!isRecord(value) || typeof value.threadId !== 'string' || typeof value.settled !== 'boolean' ||
          someTask(task => task.type === 'setSettled' && task.body.threadId === value.threadId)) return
      Object.assign(body, { threadId: value.threadId, settled: value.settled })
      startedAt = new Date().toISOString()
    } else if ((type === 'forkThread' || type === 'correctMessage') && current && threadId) {
      Object.assign(body, { threadId, messageId: value })
    } else if (type === 'deleteThread' && current && threadId) body.threadId = threadId
    else if (type === 'removeProject' && project()) body.projectId = typeof value === 'string' ? value : (projectId ?? undefined)
    else if (type === 'history') {
      if (!current?.historyTruncated || !threadId) return
      const before = current.messages[0]?.id || 'latest'
      Object.assign(body, { threadId, before })
    } else if (type === 'startTurn' || type === 'followUp') {
      const draft = textOf(current)
      if (!draft.trim() || !threadId || !current) return
      if (type === 'followUp') {
        if (!canFollow(current) || (value !== 'steer' && value !== 'queue')) return
        Object.assign(body, { turnId: current.turnId, mode: value })
      } else if (!available(current)) return
      Object.assign(body, { threadId, draft, inputId: crypto.randomUUID() })
      composerVersionAtSend = composer.threadId === threadId ? composer.version : null
    } else if (type === 'manageFollowUp') {
      const record = isRecord(value) ? value : undefined
      const subAction = asString(record?.action)
      if (!current || !threadId || !subAction || !['promote', 'edit', 'remove', 'update', 'discard'].includes(subAction)) return
      Object.assign(body, { threadId, turnId: current.turnId, inputId: record?.id, action: subAction })
      if (subAction === 'edit') {
        const target = current.followUps?.find(item => item.id === record?.id)
        if (target && target.state !== 'queued' && target.state !== 'steering') {
          if (editingFollowUp(current) || textOf(current)) {
            fail(body, editingFollowUp(current) ? '请先完成或取消当前排队消息编辑。' : '请先处理输入框中的内容。')
            changed()
            return
          }
          retrievedDraft = target.text
          body.action = 'remove'
        }
      } else if (subAction === 'update') {
        if (!editingFollowUp(current)) return
        followUpEditDraft = textOf(current)
      }
    } else if (type === 'setFollowUpMode') {
      if (!state.followUpMode || (value !== 'steer' && value !== 'queue')) return
      body.mode = value
    } else if (type === 'cancel' || type === 'answer' || type === 'answerQuestions' || type === 'stopBackground' || type === 'retryTurn') {
      const record = isRecord(value) ? value : undefined
      if (!current || !threadId || record?.threadId !== threadId) return
      Object.assign(body, { threadId, turnId: record.turnId })
      if (type === 'answer') Object.assign(body, { approvalId: record.approvalId, optionId: record.optionId })
      if (type === 'answerQuestions') Object.assign(body, { approvalId: record.approvalId, answers: record.answers })
    } else if (type === 'setNotice') {
      if (!state.noticeEnabled || (value !== 'off' && value !== 'attention' && value !== 'all')) return
      body.level = value
    } else if (type === 'setLocale') {
      if (value !== 'system' && value !== 'zh-CN' && value !== 'en') return
      body.locale = value
    } else if (type === 'setSettledRetentionDays') {
      const days = typeof value === 'number' ? value : (isRecord(value) ? value.days : undefined)
      if (!settledRetention || !isValidSettledRetentionDays(days, settledRetention)) return
      body.days = days
    } else if (type !== 'snapshot' && type !== 'chooseProject') return
    if (type !== 'startTurn' && type !== 'followUp' && !validControl(type, body)) return
    if ((type === 'startTurn' || type === 'followUp') && threadId) {
      const saved = stored(threadId)
      const choice = choices.get(threadId)
      const needsMetadata = !saved || Boolean(choice)
      const hasTask = someTask(task => task.body.threadId === threadId)
      if (!needsMetadata && saved && !hasTask && typeof saved.draft === 'string' &&
          !editingFollowUp(saved) && (type !== 'followUp' || saved.turnId === current?.turnId) &&
          fitsRequest(type, { ...body, expectedDraft: saved.draft })) {
        body.expectedDraft = saved.draft
      } else {
        const savedDraft = typeof saved?.draft === 'string' ? saved.draft : ''
        const expected = (savedDraft && fitsRequest(type, { ...body, expectedDraft: savedDraft })) ? savedDraft : ''
        queueMetadata(threadId, expected)
        body.expectedDraft = expected
      }
      if (type === 'startTurn' && typeof body.inputId === 'string' && typeof body.draft === 'string') {
        pendingStart = {
          inputId: body.inputId,
          row: { id: 'pending/' + body.inputId, role: 'user', text: body.draft, pending: true },
        }
      }
    } else if (type === 'manageFollowUp' && isRecord(value) && value.action === 'update' && threadId) {
      queue.push({ type: 'saveDraft', kind: 'followUp', body: { threadId }, followUpDraft: followUpEditDraft, selection })
    } else if (type === 'retryTurn' && threadId && choices.has(threadId)) {
      queueMetadata(threadId)
    }
    if (!ready && type !== 'snapshot') return
    error = ''
    if (threadId) errors.delete(threadId)
    queue.push({
      type, body, selection, projectId, workspaceId: current?.workspaceId, provider: current?.provider,
      model: current?.model || '', effort: current?.effort || '',
      retrievedDraft, composerVersion: composerVersionAtSend,
      ...(pendingStart && { pendingStart }),
      ...(startedAt && { startedAt }),
      moveOnChoose: type === 'chooseProject' && value === 'move' && Boolean(current?.isDraft),
    })
    pump()
    changed()
  }

  function apply(next: WorkspaceState): void {
    if (ready && state.revision !== undefined && next.revision !== undefined && next.revision < state.revision) return
    const known = new Map(state.threads.map(row => [row.id, row]))
    for (const id of repositories.keys()) if (!next.projects.some(p => p.id === id)) repositories.delete(id)
    let refresh = false
    for (const item of next.threads) {
      const prior = known.get(item.id)
      if (!prior) continue
      const treeChanged = prior.worktreePath !== item.worktreePath &&
        (!item.worktreePath || !cachedWorktreeMatches(repositories.get(item.projectId), item.worktreePath, item.branch))
      const stale = treeChanged || prior.worktreeCleaned !== item.worktreeCleaned || (running(prior) && !running(item))
      if (!stale) continue
      if (item.projectId === projectId) refresh = true
      else repositories.delete(item.projectId)
    }
    state = {
      ...next,
      threads: next.threads.map(item => {
        local.delete(item.id)
        const previous = known.get(item.id)
        if (!item.historyTruncated || !previous) return item
        if (!item.messages.length) {
          if (previous.messages.length && item.turnId === previous.turnId && item.updatedAt === previous.updatedAt) {
            return {
              ...item, historyTruncated: previous.historyTruncated, messages: previous.messages,
              completedTurns: previous.completedTurns,
            }
          }
          return item
        }
        const offset = previous.messages.findIndex(message => message.id === item.messages[0]?.id)
        if (offset < 1) return item
        return {
          ...item, historyTruncated: previous.historyTruncated,
          messages: [...previous.messages.slice(0, offset), ...item.messages],
          completedTurns: { ...previous.completedTurns, ...item.completedTurns },
        }
      }),
    }
    for (const [id, item] of local) if (!state.projects.some(p => p.id === item.projectId)) local.delete(id)
    // A missing instance remains the selected, unavailable target until
    // the user explicitly chooses another account.
    ready = true
    disconnected = false
    // 只在首次有效快照恢复定位，断线重连和手动刷新沿用当前选择。
    if (pendingInitial) {
      const saved = pendingInitial
      pendingInitial = null
      if (saved.projectId && state.projects.some(p => p.id === saved.projectId)) {
        projectId = saved.projectId
        if (saved.threadId === null) blank(projectId)
        else if (stored(saved.threadId)?.projectId === projectId) activate(projectId, saved.threadId)
      }
    }
    if (!project() || !findThread(threadId)) {
      // 定位失效时优先回到同一项目的最近正式会话，不自动打开旧草稿。
      const recent = state.threads.find(item => (!project() || item.projectId === projectId) && !item.isDraft)
      projectId = recent?.projectId ?? project()?.id ?? state.projects[0]?.id ?? null
      threadId = recent?.id ?? null
      setComposer(threadId, null)
      stashed = null
      if (!recent && projectId) blank(projectId)
    } else if (thread()?.projectId !== projectId) projectId = thread()?.projectId ?? null
    if (stashed && !findThread(stashed.threadId)) stashed = null
    for (const id of errors.keys()) if (!findThread(id)) errors.delete(id)
    if (refresh && projectId && repositories.get(projectId)?.isRepo) loadRefs(true)
  }

  function readPage(type: string, before: string): Promise<HistoryPageReply | null> {
    if (!ready || !threadId) return Promise.resolve(null)
    const requestId = prefix + '-' + ++serial
    return new Promise(resolve => {
      reads.set(requestId, { kind: 'reply', resolve: reply => resolve(parseHistoryPage(reply)) })
      try { post({ requestId, type, threadId, before }) }
      catch { reads.delete(requestId); resolve(null) }
    })
  }

  // Use the history cursor without blocking the composer or redrawing every
  // intermediate page. A later navigation invalidates an outstanding jump.
  async function loadHistoryUntil(
    matches: (messages: readonly TimelineMessage[]) => boolean,
    signal: AbortSignal,
    onFail?: (page: HistoryPageReply | null) => void,
  ): Promise<boolean> {
    const selected = selection
    const pages: HistoryPageReply[] = []
    let before = stored(threadId)?.messages[0]?.id ?? 'latest'
    const start = before
    for (;;) {
      const page = await readPage('history', before)
      if (signal.aborted || selected !== selection || !ready) return false
      const item = stored(threadId)
      if (!item || (item.messages[0]?.id ?? 'latest') !== start) return false
      if (!page?.ok || !page.messages?.length || page.messages[0]?.id === before) {
        onFail?.(page)
        return false
      }
      pages.push(page)
      const hit = matches(page.messages)
      if (hit || !page.historyTruncated) {
        for (const part of pages) Object.assign(item.completedTurns ??= {}, part.completedTurns)
        item.messages = pages.reverse().flatMap(part => part.messages ?? []).concat(item.messages)
        item.historyTruncated = page.historyTruncated === true
        changed()
        return onFail ? true : hit
      }
      before = page.messages[0]!.id
    }
  }

  const loadThrough = (messageId: string, signal: AbortSignal): Promise<boolean> =>
    loadHistoryUntil(
      messages => messages.some(row => row.id === messageId),
      signal,
      page => { fail({ threadId: threadId ?? undefined }, page?.error || '无法定位原消息。'); changed() },
    )

  const loadThroughTurn = (turnId: string, signal: AbortSignal): Promise<boolean> =>
    loadHistoryUntil(messages => messages.some(row => row.turnId === turnId), signal)

  function canReadDetail(kind: 'step' | 'agent', messageId: string): string | null {
    if (!ready || !threadId) return null
    const current = stored(threadId)
    if (!current) return null
    const task = current.background?.find(entry => entry.id === messageId)
    if (task && (task.kind === 'subagent') === (kind === 'agent')) return threadId
    const message = current.messages.find(m => m.id === messageId)
    if (!message) return null
    if (kind === 'agent' ? message.role !== 'agent' : (message.role !== 'step' || message.text !== null)) return null
    return threadId
  }

  function readStep(messageId: string): Promise<string | null> {
    const targetThreadId = canReadDetail('step', messageId)
    if (!targetThreadId) return Promise.resolve(null)
    return new Promise(resolve => {
      const requestId = prefix + '-' + ++serial
      reads.set(requestId, { kind: 'step', threadId: targetThreadId, messageId, resolve })
      try { post({ requestId, type: 'stepOutput', threadId: targetThreadId, messageId }) }
      catch { reads.delete(requestId); resolve(null) }
    })
  }

  function readAgent(messageId: string): Promise<ResolvedAgent[] | null> {
    const targetThreadId = canReadDetail('agent', messageId)
    if (!targetThreadId) return Promise.resolve(null)
    return new Promise(resolve => {
      const requestId = prefix + '-' + ++serial
      reads.set(requestId, { kind: 'agent', threadId: targetThreadId, messageId, resolve })
      try { post({ requestId, type: 'agentThread', threadId: targetThreadId, messageId }) }
      catch { reads.delete(requestId); resolve(null) }
    })
  }

  async function requestWithState(
    payload: RecordLike,
    fallbackError: string,
    { allowCancelled = false, applyIfPresent = true }: { readonly allowCancelled?: boolean; readonly applyIfPresent?: boolean } = {},
  ): Promise<{ readonly ok: true; readonly data: unknown; readonly state?: WorkspaceState } | { readonly ok: false; readonly cancelled: true }> {
    const reply = await sendRequest(payload)
    if (!reply?.ok) {
      if (allowCancelled && reply?.cancelled) return { ok: false, cancelled: true }
      throw new Error(asString(reply?.error) || fallbackError)
    }
    let appliedState: WorkspaceState | undefined
    if (applyIfPresent && validState(reply.state)) {
      appliedState = reply.state
      apply(reply.state)
      changed()
    }
    return { ok: true, data: reply.data, state: appliedState }
  }

  function receive(rawReply: unknown): void {
    const unpacked: unknown = unpackCatalogs(rawReply)
    const reply = isRecord(unpacked) ? unpacked : null
    if (reply?.type === 'disconnected') {
      ready = false
      disconnected = true
      repositories.clear()
      for (const read of reads.values()) read.resolve(null)
      reads.clear()
      // 取回请求可能已经移除了队列项，但回执尚未到达。只在原会话保留可核对的内容。
      const retrieval = [...pending.values()].find(task => task.body.threadId === threadId && task.retrievedDraft !== undefined)
      if (retrieval?.retrievedDraft !== undefined && !textOf(thread()) && !editingFollowUp(thread())) {
        setComposer(threadId, retrieval.retrievedDraft)
      }
      pending.clear()
      queue.length = 0
      for (const id of [...local.keys()]) if (id !== threadId) local.delete(id)
      error = '与工作进程的连接已断开。请重新连接并核对执行结果，未确认的操作不会重发。'
      if (retrieval?.retrievedDraft !== undefined && composer.draft !== retrieval.retrievedDraft) {
        error += '取回结果未确认，原消息：' + copyableDraftText(retrieval.retrievedDraft)
      }
      changed()
      return
    }
    if (reply?.type === 'update' && !reply.requestId) {
      if (!ready || !validState(reply.state)) return
      const rev = reply.state.revision
      if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < (state.revision ?? 0)) return
      apply(reply.state)
      changed()
      return
    }
    const replyId = asString(reply?.requestId)
    const read = replyId ? reads.get(replyId) : undefined
    if (read && replyId && reply) {
      reads.delete(replyId)
      if (read.kind === 'reply') { read.resolve(reply); return }
      const threadRow = stored(read.threadId)
      const exists = Boolean(threadRow?.background?.some(entry => entry.id === read.messageId) ||
        threadRow?.messages.some(m => m.id === read.messageId && m.role === read.kind))
      if (!exists || reply.ok !== true) { read.resolve(null); return }
      if (read.kind === 'step') {
        read.resolve(typeof reply.text === 'string' ? reply.text : null)
      } else {
        read.resolve(isResolvedAgents(reply.agents) ? reply.agents : null)
      }
      return
    }
    const task = replyId ? pending.get(replyId) : undefined
    if (!task || !replyId || !reply) return
    pending.delete(replyId)
    const { type, body } = task
    const nextState = reply.ok === true && validState(reply.state) ? reply.state : undefined
    const ok = nextState !== undefined
    const reason = asString(reply.error) || '未能读取本机工作记录。'
    if (type === 'history') {
      const item = stored(body.threadId)
      const messages = reply.ok === true && isTimelineMessages(reply.messages) ? reply.messages : null
      if (item && messages && (item.messages[0]?.id || 'latest') === body.before) {
        const seen = new Set(item.messages.map(message => message.id))
        const earlier = messages.filter(message => !seen.has(message.id))
        item.messages = [...earlier, ...item.messages]
        const completed = isCompletedTurnMap(reply.completedTurns) ? reply.completedTurns : undefined
        item.completedTurns = { ...completed, ...item.completedTurns }
        item.historyTruncated = reply.historyTruncated === true
      } else fail(body, reason)
      pump()
      changed()
      return
    }
    const inPlace = task.selection === selection
    let focus = false
    let bloodlust: BloodlustEvent | null = null
    if (ok && nextState) {
      const initial = !ready
      const hadTargetCache = type === 'setWorkspace' && Boolean(task.activateOnSuccess) && Boolean(body.projectId && repositories.has(body.projectId))
      apply(nextState)
      if (type === 'switchBranch' || type === 'deleteThread' || (type === 'snapshot' && !initial)) loadRefs(true)
      const warning = asString(reply.warning)
      if (warning) error = warning
      if (type === 'deleteThread' || type === 'removeProject') {
        for (const id of choices.keys()) if (!findThread(id)) choices.delete(id)
      }
      if (inPlace) {
        if (type === 'forkThread' || type === 'correctMessage') {
          const fork = stored(asString(reply.threadId))
          if (fork && fork.projectId === task.projectId && fork.id !== body.threadId) {
            activate(fork.projectId, fork.id)
            if (type === 'correctMessage' && fork.draft) setComposer(fork.id, fork.draft)
            focus = true
          } else fail(body, type === 'correctMessage' ? '已创建纠错会话，请刷新后从侧栏打开。' : '已创建分叉，请刷新后从侧栏打开。')
        } else if (type === 'setWorkspace' && task.activateOnSuccess) {
          const created = stored(body.threadId)
          if (created && created.projectId === body.projectId &&
              created.worktreePath === task.targetWorktreePath &&
              !created.worktreeUnavailable && !created.worktreeCleaned) {
            activate(created.projectId, created.id)
            if (hadTargetCache && !cachedWorktreeMatches(repositories.get(created.projectId), created.worktreePath, created.branch)) {
              loadRefs(true)
            }
            focus = true
          } else {
            error = t('sidebar.worktreeUnavailable')
          }
        } else if (type === 'chooseProject' || type === 'openScratch') {
          const targetProjectId = asString(reply.projectId)
          if (targetProjectId) {
            if (task.movingDraftId) {
              if (thread()?.isDraft && threadId === task.movingDraftId) moveDraft(targetProjectId)
            } else if (task.moveOnChoose) moveDraft(targetProjectId)
            else if (type === 'openScratch') blank(targetProjectId)
            else openProject(targetProjectId)
          }
          focus = true
        } else if (type === 'moveSessionDraft' || submitting(task) || type === 'manageFollowUp' || (initial && thread()?.isDraft)) {
          focus = true
        }
      }
    }
    if (savingDraft(task)) {
      const saved = nextState?.threads.find(item => item.id === body.threadId)
      const confirmed = Boolean(saved && saved.draft === body.draft &&
        (body.provider === undefined || saved.provider === body.provider) &&
        (body.effort === undefined || (saved.effort || '') === body.effort) &&
        (body.model === undefined || (saved.model || '') === body.model) && (type !== 'saveSessionDraft' ||
        (saved.isDraft && saved.projectId === body.projectId)))
      if (confirmed && body.threadId && task.kind !== 'followUp' && choices.get(body.threadId) === task.choice) {
        choices.delete(body.threadId)
      }
      if (!confirmed) {
        const index = queue.findIndex(item => item.body.threadId === body.threadId &&
          (changingCheckout(item) || ['setSettled', 'moveSessionDraft', 'manageFollowUp', 'forkThread', 'correctMessage', 'retryTurn'].includes(item.type) || submitting(item)))
        if (index !== -1) queue.splice(index, 1)
        const message = ok ? (task.kind === 'followUp' ? '未能确认待发消息修改。' : '未能确认会话设置已保存。') : reason
        if (task.worktreeSession && body.threadId) {
          local.delete(body.threadId)
          error = message
        } else fail(body, message)
      }
    } else if (task.type === 'startTurn' || task.type === 'followUp') {
      if (ok) {
        if (composer.threadId === body.threadId && composer.version === task.composerVersion) {
          setComposer(threadId, null)
        }
        if (inPlace && threadId === body.threadId && typeof body.threadId === 'string' &&
            typeof body.inputId === 'string' && typeof body.draft === 'string' &&
            isBloodlustCommand(decodeDraft(body.draft).text)) {
          bloodlust = { threadId: body.threadId, inputId: body.inputId, type: task.type }
        }
      } else {
        const lost = composer.threadId === body.threadId && composer.draft !== null && composer.draft !== body.draft
        if (lost && typeof body.draft === 'string') {
          const noticePrefix = reply.cancelled ? '已取消发送。' : reason + ' '
          fail(body, noticePrefix + '未发出的上一条内容（当前输入已保留）：' + copyableDraftText(body.draft))
        } else if (!reply.cancelled) fail(body, reason)
      }
    } else if (type === 'manageFollowUp' && ok) {
      if (task.retrievedDraft !== undefined) {
        if (threadId !== body.threadId) {
          fail(body, '已取回消息，但会话已切换：' + copyableDraftText(task.retrievedDraft))
        } else if (editingFollowUp(stored(body.threadId)) || (composer.threadId === body.threadId && Boolean(composer.draft))) {
          fail(body, '已取回消息，但当前输入已保留：' + copyableDraftText(task.retrievedDraft))
        } else {
          setComposer(threadId, task.retrievedDraft)
        }
      } else if (body.action === 'edit' && threadId === body.threadId && editingFollowUp(stored(body.threadId))) {
        stashed = composer.threadId === body.threadId && composer.draft !== null && typeof body.threadId === 'string'
          ? { threadId: body.threadId, inputId: body.inputId, draft: composer.draft }
          : null
        setComposer(threadId, null)
      } else if (body.action === 'update' || body.action === 'discard') {
        if (threadId === body.threadId) {
          const restore = stashed && stashed.threadId === body.threadId && stashed.inputId === body.inputId ? stashed.draft : null
          setComposer(threadId, restore)
          if (stashed?.threadId === body.threadId) stashed = null
        } else if (stashed?.threadId === body.threadId) {
          stashed = null
        }
      }
    } else if (!ok && !reply.cancelled) {
      if (type === 'renameThread' || task.activateOnSuccess) error = reason
      else fail(body, reason)
    }
    pump()
    changed(focus ? 'focus' : undefined)
    if (bloodlust && typeof onBloodlust === 'function' && threadId === bloodlust.threadId) {
      onBloodlust(bloodlust)
    }
  }

  function listedDrafts(): { readonly id: string; readonly projectId: string; readonly title: string }[] {
    const drafts: { readonly id: string; readonly projectId: string; readonly title: string }[] = []
    for (const item of [...local.values(), ...state.threads]) {
      if (!item.isDraft) continue
      if (state.issues?.some(issue => issue.threadIds.includes(item.id))) {
        drafts.push({ id: item.id, projectId: item.projectId, title: '新会话' })
      }
    }
    return drafts
  }

  async function requestIssue(input: RecordLike, sourceId?: string): Promise<unknown> {
    const reply = await sendRequest({ type: 'issues', input, ...(sourceId && { threadId: sourceId }) })
    if (!reply?.ok || !ready || !state.issues) throw new Error(asString(reply?.error) || '议题不可用，请重新连接工作台。')
    if (validState(reply.state)) {
      apply(reply.state)
      changed()
    }
    return reply.data
  }

  async function actionRequest(type: string, input: RecordLike, { allowCancelled = false } = {}): Promise<unknown> {
    if (!ready || !input || typeof input.action !== 'string') throw new Error('请重新连接工作台。')
    const result = await requestWithState({ type, input }, '工作台连接已断开。', { allowCancelled })
    if (!result.ok) return { cancelled: true }
    return result.data
  }

  return {
    select,
    action,
    editDraft,
    receive,
    loadRefs,
    retryInitialSnapshot(): void {
      if (ready || disconnected) return
      // A user-requested retry supersedes only the unanswered startup read.
      // A late response must not overwrite the new selection.
      for (const [id, task] of pending) {
        if (task.type !== 'snapshot') continue
        pending.delete(id)
        action('snapshot')
        return
      }
    },
    markRead(): void {
      const item = stored(threadId)
      if (!ready || !item?.unread || item.status !== 'completed' || item.backgroundWaiting || !item.turnId || !threadId) return
      const { turnId } = item
      for (const read of reads.values()) if (read.kind === 'reply' && read.readTurn === turnId) return
      // This receipt must not block the composer or change the current selection.
      const requestId = prefix + '-' + ++serial
      reads.set(requestId, {
        kind: 'reply',
        readTurn: turnId,
        resolve(reply) {
          if (reply?.ok && validState(reply.state)) {
            apply(reply.state)
            changed()
          }
        },
      })
      try { post({ type: 'markRead', requestId, threadId, turnId }) }
      catch { reads.delete(requestId) }
    },
    openRelatedThread(id: string): void {
      const source = stored(id)
      if (source) { select(source.projectId, source.id); return }
      error = '原对话已不可用。'
      changed()
    },
    openScheduledRun({ projectId: targetProjectId, threadId: targetThreadId }: { readonly projectId?: string; readonly threadId?: string } = {}) {
      const target = stored(targetThreadId)
      if (!target || target.isDraft || target.projectId !== targetProjectId) {
        return { ok: false as const, reason: 'work_thread_missing' as const }
      }
      select(target.projectId, target.id)
      return { ok: true as const, thread: target }
    },
    async providers(input: RecordLike): Promise<unknown> {
      if (!ready || !state.providerSettings) throw new Error('请重新连接工作台。')
      const result = await requestWithState({ type: 'providerSettings', input }, '工作台连接已断开。')
      return result.ok ? result.data : undefined
    },
    memories: (input: RecordLike): Promise<unknown> => actionRequest('memories', input, { allowCancelled: true }),
    agentRoles: (input: RecordLike): Promise<unknown> => actionRequest('agentRoles', input),
    spells: (input: RecordLike): Promise<unknown> => actionRequest('spells', input),
    async callMonitor(input?: MonitorQuery): Promise<unknown> {
      if (!ready) throw new Error('Disconnected')
      const result = await requestWithState({ type: 'callMonitor', ...(input !== undefined ? { input } : {}) }, 'Monitor unavailable', { applyIfPresent: false })
      return result.ok ? result.data : undefined
    },
    async storage(input: RecordLike): Promise<unknown> {
      if (!ready || !input || typeof input.action !== 'string') throw new Error('请重新连接工作台。')
      const result = await requestWithState({ type: 'storage', input }, '工作台连接已断开。', { applyIfPresent: false })
      return result.ok ? result.data : undefined
    },
    async setSettledRetentionDays(days: unknown): Promise<number> {
      if (!ready) throw new Error('请重新连接工作台。')
      if (!settledRetention) throw new Error('收尾会话清理配置不可用。')
      if (!isValidSettledRetentionDays(days, settledRetention)) {
        const { disabledValue, minDays, maxDays } = settledRetention
        throw new Error(`保留天数须为 ${disabledValue}（关闭）或 ${minDays} 至 ${maxDays} 之间的整数。`)
      }
      const result = await requestWithState({ type: 'setSettledRetentionDays', days }, '保存收尾会话清理设置失败，请重试。')
      if (result.ok && !result.state) action('snapshot')
      return (result.ok ? result.state?.settledRetentionDays : undefined) ?? (typeof days === 'number' ? days : NaN)
    },
    async issues(input: RecordLike, sourceId?: string): Promise<unknown> {
      if (!ready || !state.issues) throw new Error('议题插件不可用。')
      if (sourceId) {
        if (threadId !== sourceId) throw new Error('当前会话已变更。')
        if (local.has(sourceId)) await persistNewThread(sourceId)
        if (!state.issues || !stored(sourceId)) {
          throw new Error('会话已变更或未能创建会话，请核对后重试。')
        }
      }
      const data = await requestIssue(input, sourceId)
      if (input.action !== 'read' || !isPlainRecord(data) || !isIssueNotes(data.notes)) return data
      const notes = data.notes
      let next = asString(data.next)
      // Join transport fragments before parsing Markdown. A table, code fence
      // or inline document may cross a page boundary.
      while (next) {
        const rawPage = await requestIssue({ ...input, cursor: next })
        if (!isPlainRecord(rawPage) || !isIssueNotes(rawPage.notes)) break
        const nextNotes = rawPage.notes
        const last = notes.at(-1)
        if (last && nextNotes[0]?.id === last.id) last.text += nextNotes.shift()!.text
        notes.push(...nextNotes)
        next = asString(rawPage.next)
      }
      data.next = next
      return data
    },
    async details(input: RecordLike): Promise<unknown> {
      const current = thread()
      if (!ready || !state.details || !current) throw new Error('请重新连接工作台。')
      const result = await requestWithState(
        { type: 'threadDetails', projectId, threadId, workspaceId: current.workspaceId || '', input },
        '工作台连接已断开。',
        { applyIfPresent: false },
      )
      return result.ok ? result.data : undefined
    },
    listWorktrees: () => manageWorktrees('listWorktrees'),
    cleanWorktrees: (worktreeIds: readonly string[]) => manageWorktrees('cleanWorktrees', { worktreeIds }),
    history: { index: (before: string) => readPage('historyIndex', before), loadThrough, loadThroughTurn },
    readStep,
    readAgent,
    view() {
      const current = thread()
      const sending = waitingSend(threadId)
      const editing = editingFollowUp(current)
      const draft = (composer.threadId === threadId && composer.draft !== null)
        ? composer.draft
        : (sending?.body.draft ?? (editing ? current?.draft ?? '' : ''))
      // Keep the original draft for recovery, but let the user type the next message immediately.
      const editorDraft = sending?.body.draft != null && (composer.draft === null || sending.composerVersion === composer.version) ? '' : draft
      const pendingMessage = sending?.type === 'startTurn' ? pendingUserBubble(sending.pendingStart, current) : null
      const pendingFollowUp = sending && typeof sending.body.inputId === 'string' && typeof sending.body.draft === 'string' &&
        isPendingFollowUpVisible({ type: sending.type, body: { inputId: sending.body.inputId } }, current)
        ? { id: sending.body.inputId, text: sending.body.draft, mode: sending.body.mode } : null
      return {
        state: getScopedState(),
        project: project(),
        thread: current,
        ready,
        busy: busy(),
        disconnected,
        forking: findTask(task => (task.type === 'forkThread' || task.type === 'correctMessage') && task.body.threadId === threadId)?.body.messageId,
        git: { ...(projectId ? repositories.get(projectId) : undefined), busy: hasCheckoutTask(threadId) },
        localDrafts: [...local.values()],
        drafts: listedDrafts(),
        persisted: Boolean(stored(threadId)),
        error: error || (threadId ? errors.get(threadId) : undefined) || '',
        draft,
        editorDraft,
        sending: Boolean(sending),
        pendingMessage,
        pendingFollowUp,
        pendingSettlements: pendingSettlements(),
        canChooseModel: ready && !busy() && Boolean(current) && !project()?.unavailable,
        running: running(current),
        editing,
        canRetry: ready && !busy() && Boolean(current?.canRetry) && available(current),
        canSend: ready && !busy() && Boolean((editing || available(current) || canFollow(current)) && draft.trim()),
        canRemove: ready && !busy() && (current ? !locked(current) : !state.threads.some(row => row.projectId === projectId && locked(row))),
      }
    },
  }
}

export type WorkspaceController = ReturnType<typeof createWorkspace>
export type WorkspaceView = ReturnType<WorkspaceController['view']>
