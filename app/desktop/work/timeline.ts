import { randomUUID } from 'node:crypto'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { rejectModel } from '../providers/errors.ts'
import { runWorkApi, validateApiDraft } from '../providers/work-api.ts'
import type { RunWorkApiOptions } from '../providers/work-api.ts'
import { recordAgents } from './agent-threads.ts'
import type { AgentBridgeMemories } from './agent-bridge.ts'
import type { CheckoutPlan, CheckoutTask, ThreadRow as CheckoutThreadRow } from './checkouts.ts'
import { drivers, type DriverId } from './drivers.ts'
import type { AgentContextLike, CliRuntime, ProjectIdentity, TurnOptions, TurnResult } from './executor-types.ts'
import { validAnswers } from './algorithms/answers.ts'
import type { QuestionAnswer, QuestionField } from './algorithms/answers.ts'
import { measuredDuration } from './algorithms/call-monitor.ts'
import type { CallMonitorContextLengths } from './algorithms/call-monitor.ts'
import type { WorkTurnObservation } from './turn-observation.ts'
import { deriveContinuationDisposition, normalizeTurnSource } from './algorithms/companion-report.ts'
import { decodeDraft, draftSummary, isNativeCommand } from './algorithms/composer.ts'
import { defersHistory, finalReply, handoffBudget, handoffText, historyMessages } from './algorithms/handoff.ts'
import type { MergeableHistoryRow } from './algorithms/handoff.ts'
import { encodeStepBody } from './algorithms/step-codec.ts'
import { stepContent } from './algorithms/step.ts'
import type { StepContentInput } from './algorithms/step.ts'
import { backgroundGroup, backgroundQueue } from './background.ts'
import type {
  AgentThreadEvent, BackgroundClock, BackgroundEvent, BackgroundGroup, BackgroundLiveTask,
  BackgroundTaskIdentity, FollowUpReceiptEvent, FollowUpTask, MonitorEvent, MonitorLimits,
  ReportEventKind, SqlRow, TransactionFn, TurnSource, WorkDatabase,
} from './background-types.ts'
import type { DecodedDraft } from './composer-types.ts'
import { locked, now, reject, WorkError } from './database.ts'
import { followUps } from './follow-ups.ts'
import type { FollowUpAdvanceResult, FollowUpHeldRow } from './follow-ups.ts'
import { forkSource } from './forks.ts'
import { responseSource } from './response-source.ts'
import { spellDelivery } from './spell-delivery.ts'
import type { SpellDeliveryMatch } from './spell-delivery.ts'

const limits = DESKTOP.work
const terminal = new Set(['completed', 'cancelled', 'failed', 'unknown'])
export const titleOf = (draft: string): string =>
  Array.from(draftSummary(draft).split(/\r?\n/, 1)[0]).slice(0, limits.maxTitleChars).join('')

const asStr = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback
const asOptStr = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const asOptNum = (value: unknown): number | undefined => typeof value === 'number' ? value : undefined
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const isDriverId = (value: string): value is DriverId => Object.hasOwn(drivers, value)
const isSafeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
const isDecodedDraft = (value: unknown): value is DecodedDraft =>
  typeof value === 'object' && value !== null && 'text' in value && 'files' in value

interface MissedHistoryRow extends MergeableHistoryRow {
  readonly provider?: string
  readonly seq: number | bigint
}
function* missedHistoryRows(rows: IterableIterator<SqlRow>): Generator<MissedHistoryRow, void, undefined> {
  for (const row of rows) {
    const { provider, role, seq, status, turnId, bytes } = row
    if (typeof role !== 'string' || typeof turnId !== 'string' || typeof status !== 'string' ||
        (typeof seq !== 'number' && typeof seq !== 'bigint')) continue
    const byteCount = typeof bytes === 'number' ? bytes : typeof bytes === 'bigint' ? Number(bytes) : NaN
    if (!Number.isFinite(byteCount) || byteCount < 0) continue
    yield { provider: asOptStr(provider), role, seq, status, turnId, bytes: byteCount }
  }
}
interface ContextUsageSample { readonly used?: number; readonly size?: number | null }
interface TimelineWorkspaces {
  plan(thread: CheckoutThreadRow, expectedWorkspaceId?: string): CheckoutPlan
  prepare(task: CheckoutTask): Promise<unknown>
  readonly details?: {
    readonly command?: (ctx: { threadId: string; projectId: string; cwd: string; signal: AbortSignal }, cmd: string, args: Record<string, unknown>) => unknown
    readonly created?: (task: CheckoutTask) => Promise<unknown>
    readonly record?: (threadId: string, value: ContextUsageSample) => void
  } | null
  readonly generators?: {
    readonly title: (threadId: string, original: string, summary: string, opts: { provider: string; projectId: string; signal: AbortSignal }) => Promise<unknown>
  } | null
}
interface TimelineIssues { checkReference(id: number | string): void; readIssue(id: number | string, cursor?: string): unknown }
export interface MemoryTurnHandle {
  readonly command?: (name: string, args: Record<string, unknown>) => unknown
  readonly resident?: () => { readonly text?: string; readonly fingerprint?: string; readonly omittedCount?: number } | null | undefined
  input(item: { readonly id: string; readonly text: string; readonly source?: TurnSource }): void
  end(succeeded: boolean, replyIds?: readonly string[]): void
}
export interface TimelineMemories extends Partial<AgentBridgeMemories> {
  onTurnStart?(threadId: string): void; onTurnSettled?(threadId: string): void
  discardTurn?(turnId: string): void; onCompaction?(input: { readonly threadId: string }): void
  beginTurn?(input: { readonly threadId: string; readonly turnId: string; readonly signal: AbortSignal }): MemoryTurnHandle | undefined
}
interface ProviderInspectInfo {
  readonly available: boolean; readonly reason?: string; readonly generation?: unknown
  readonly removed?: readonly string[]; readonly contextWindow?: number; readonly models?: readonly { readonly id: string }[]
}
interface TurnOutcome {
  readonly status?: string; readonly error?: string; readonly sessionId?: string
  readonly retrySuggested?: boolean; readonly keepHostBackground?: boolean; readonly protocolTurnEnded?: boolean
}
interface TimelineEvent extends Omit<BackgroundEvent, 'message' | 'id'>, Omit<AgentThreadEvent, 'message'>, Omit<StepContentInput, 'kind' | 'title' | 'summary' | 'detail' | 'exitCode'> {
  readonly id?: string | number
  readonly message?: AgentThreadEvent['message'] | BackgroundEvent['message']
  readonly text?: string; readonly sessionId?: string; readonly replace?: boolean; readonly phase?: string
  readonly durationMs?: number | null; readonly applied?: boolean
}
interface ApprovalOptionInput { readonly id: string; readonly label: string }
interface ApprovalRequest { readonly title: string; readonly detail?: string; readonly options: readonly ApprovalOptionInput[] }
interface PendingQuestionEntry {
  readonly options?: Map<string, ApprovalOptionInput>
  readonly fields?: readonly QuestionField[]
  readonly resolve: (value: string | QuestionAnswer[] | undefined) => void
}
interface RunnerRunOptions {
  readonly background?: BackgroundGroup; readonly wake: boolean; readonly monitorWake: boolean
  readonly onBackgroundChange: () => void; readonly agentContext: unknown
  readonly provider: string; readonly instanceId: string; readonly project: ProjectIdentity
  readonly threadId: string; readonly turnId: string; readonly model: string; readonly effort: string
  readonly sessionId: string | null; readonly changeModel: boolean; readonly handoff: string
  readonly text: string; readonly signal: AbortSignal
  readonly onEvent: (event: TimelineEvent, hostAgentEvent?: boolean) => void
  readonly approve: (request: ApprovalRequest) => Promise<string | QuestionAnswer[] | undefined>
  readonly ask: (fields: readonly QuestionField[]) => Promise<string | QuestionAnswer[] | undefined>
  readonly memoryCommand?: (...args: readonly unknown[]) => unknown; readonly resident?: MemoryTurnHandle['resident']
  readonly onContext: (lengths: CallMonitorContextLengths) => void
  readonly panelCommand?: (command: unknown, args: unknown) => unknown
  readonly canApprove: () => boolean; readonly fork: SqlRow | null; readonly handoffError: string | undefined
  readonly onNativeFork: () => void; readonly readReply: (id: string) => ReturnType<typeof responseSource>
  readonly checkIssue: (id: number | string) => void; readonly readIssue: (id: number | string, cursor?: string) => unknown
  readonly onSessionCreated: (id: string) => void; readonly onNativeTurn: (nativeId: string) => void
  readonly onHandoff?: () => void; readonly onUsage: (value: ContextUsageSample) => void
  readonly onSteerReady: (steer: ((id: string, text: string) => void) | null) => void
  readonly canResume: () => boolean; readonly onRetry: (attempt: number, total: number) => void
  readonly onProcess: (pid: number) => void
}
export interface TimelineRunner {
  inspect(instanceId: string, projectId?: string): ProviderInspectInfo
  background?(): boolean; release?(threadId: string): void
  run?(options: TurnOptions): Promise<TurnResult>
  agentEnabled?(driver: string): boolean
  status?(providerId: string): { readonly quota?: unknown; readonly [key: string]: unknown } | undefined
  registerAgentStop?(providerId: string, stop: () => void): () => void
  runtime?(providerId: string): CliRuntime | undefined
}
interface ReportEventPayload {
  readonly eventKind: ReportEventKind; readonly threadId: string; readonly turnId: string
  readonly pendingId?: string; readonly followUpId?: string; readonly reason?: string
}
interface TimelineStartRequest {
  readonly threadId: string; readonly inputId: string; readonly draft: string
  readonly expectedDraft?: string; readonly expectedProvider?: string; readonly expectedProjectId?: string
  readonly expectedModel?: string; readonly expectedEffort?: string; readonly expectedWorkspaceId?: string
}
export interface TimelineStartResult { readonly threadId: string; readonly turnId: string; readonly afterCommit?: () => void }
export type TimelineControlRequest =
  | { readonly type: 'stopBackground'; readonly threadId: string; readonly turnId: string; readonly itemId?: string; readonly approvalId?: string; readonly optionId?: string }
  | { readonly type: 'cancel'; readonly threadId: string; readonly turnId: string; readonly approvalId?: string; readonly optionId?: string }
  | { readonly type: 'answerQuestions'; readonly threadId: string; readonly turnId: string; readonly approvalId?: string; readonly optionId?: string; readonly answers: readonly QuestionAnswer[] }
  | { readonly type: string; readonly threadId: string; readonly turnId: string; readonly approvalId?: string; readonly optionId?: string }
export interface TimelineTask extends Omit<BackgroundLiveTask, 'instanceId' | 'model' | 'effort' | 'background'>, FollowUpTask {
  background?: BackgroundGroup
  readonly provider: string; readonly generation: unknown; readonly sessionId: string | null
  readonly changeModel: boolean; readonly plan: CheckoutPlan; readonly project: ProjectIdentity
  readonly handoff: string; readonly fork: SqlRow | null; readonly text: string; readonly deliveryText: string
  deferHistory: boolean; readonly handoffError: string | undefined; readonly forkPoint: string | null
  readonly nameThread: boolean; readonly projectId: string; readonly controller: AbortController
  readonly questions: Map<string, PendingQuestionEntry>; source: TurnSource
  wake?: boolean; monitorWake?: boolean; scheduled?: boolean; startedAtMs?: number; done?: Promise<void>
}
interface ReplyState { readonly ids: string[]; size: number; tail: number; body: string; phase: string }
interface StepState {
  readonly id: string; readonly size: number
  readonly compaction: { readonly before: number | undefined; readonly revision: number } | undefined
  readonly startedAt: number | null
}
export interface TimelineDeps {
  readonly db: WorkDatabase; readonly transaction: TransactionFn
  readonly available: (project: ProjectIdentity) => boolean; readonly runner: TimelineRunner
  readonly resolveApi: RunWorkApiOptions['resolve']
  readonly translate: (key: string, values?: Readonly<Record<string, string | number | boolean | null | undefined>>) => string
  readonly inspect?: TimelineRunner['inspect']; readonly agentProviders?: (projectId: string) => readonly { readonly id: string }[]
  readonly agentRoles?: (payload: Record<string, unknown>) => unknown; readonly push: (fatal?: boolean) => void; readonly notice: (kind: string) => void
  readonly workspaces: TimelineWorkspaces; readonly issues?: TimelineIssues | null
  readonly memories?: TimelineMemories | null; readonly onReportEvent?: (event: ReportEventPayload) => void
  readonly clock?: BackgroundClock; readonly monitorLimits?: MonitorLimits; readonly onMonitorEvent?: (event: MonitorEvent) => void
  readonly bindContextObservation?: (scope: string, turnId: string) => (lengths: CallMonitorContextLengths) => void
  readonly onTurnObservation?: (event: WorkTurnObservation) => void
}

// Only the current, live driver can attach a callback to a persisted pending item.
// Replies and cancellation are dispatched after COMMIT, never while rolling back.
export function timeline({
  db, transaction, available, runner, resolveApi, translate,
  inspect = runner.inspect, agentProviders = () => [], agentRoles, push, notice,
  workspaces, issues, memories, onReportEvent = () => {}, clock, monitorLimits, onMonitorEvent, bindContextObservation, onTurnObservation,
}: TimelineDeps) {
  const live = new Map<string, TimelineTask>()
  const readTurnSource = db.prepare('SELECT source FROM turn WHERE id=?')
  const turnSource = (turnId: string): string => asStr(readTurnSource.get(turnId)?.source, 'unknown')
  const spells = spellDelivery(db)
  const message = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
  const saveStep = db.prepare(`INSERT INTO stepInfo(messageId,kind,summary,startedAt,exitCode,durationMs,viewedImagePath,appId,detailZstd)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(messageId) DO UPDATE SET kind=excluded.kind,summary=excluded.summary,
    exitCode=excluded.exitCode,durationMs=excluded.durationMs,viewedImagePath=excluded.viewedImagePath,appId=excluded.appId,detailZstd=excluded.detailZstd`)
  const clearStepText = db.prepare("UPDATE message SET text='' WHERE id=?")
  const setStepBlob = db.prepare('UPDATE stepInfo SET detailZstd=? WHERE messageId=?')
  const runningStepsAll = db.prepare(`SELECT m.id,m.text,s.kind FROM message m JOIN stepInfo s ON s.messageId=m.id
    WHERE m.turnId=? AND m.role='step' AND m.status='running' AND s.kind NOT IN ('compaction','agent')
      AND s.detailZstd IS NULL AND length(m.text)>?`)
  const runningStepsExcluded = db.prepare(`SELECT m.id,m.text,s.kind FROM message m JOIN stepInfo s ON s.messageId=m.id
    WHERE m.turnId=? AND m.role='step' AND m.status='running' AND s.kind NOT IN ('compaction','agent')
      AND s.detailZstd IS NULL AND length(m.text)>? AND m.id NOT IN (SELECT value FROM json_each(?))`)
  const setStatus = db.prepare('UPDATE turn SET status=?,error=?,updatedAt=? WHERE id=?')
  const pending = db.prepare('SELECT 1 FROM pending WHERE turnId=? LIMIT 1')
  const running = (turnId: string): 'waiting' | 'running' => pending.get(turnId) ? 'waiting' : 'running'
  // The system marker separates pre-v4, view-only history from local CLI work.
  const missed = db.prepare(`SELECT t.provider,m.role,m.seq,m.status,m.turnId,length(CAST(m.text AS BLOB)) bytes
    FROM visibleMessage m JOIN turn t ON t.id=m.turnId
    WHERE m.viewId=? AND m.seq>max(?,coalesce((SELECT max(seq) FROM visibleMessage WHERE viewId=? AND role='system'),0))
      AND coalesce(t.instanceId,t.provider)<>? AND t.status='completed' AND m.role IN ('user','assistant') AND m.text<>''
    ORDER BY m.seq`)
  const historyBody = db.prepare('SELECT text FROM message WHERE seq=?')
  const occupancy = db.prepare('SELECT used,size FROM contextUsage WHERE threadId=? AND provider=? AND model=?')
  const occupancyUsed = db.prepare('SELECT used FROM contextUsage WHERE threadId=?')
  const clearUsage = db.prepare('DELETE FROM contextUsage WHERE threadId=?')
  const saveUsage = db.prepare(`INSERT OR REPLACE INTO contextUsage(threadId,provider,model,used,size)
    SELECT id,coalesce(instanceId,provider),model,?,? FROM thread
    WHERE id=? AND coalesce(instanceId,provider)=? AND model=?`)
  const estimate = db.prepare(`SELECT coalesce(sum(length(CAST(m.text AS BLOB))),0) bytes
    FROM message m JOIN turn t ON t.id=m.turnId WHERE m.threadId=? AND m.seq<=?
      AND coalesce(t.instanceId,t.provider)=? AND m.role IN ('user','assistant')`)
  const readThread = db.prepare('SELECT * FROM thread WHERE id=?')
  const priorTurn = db.prepare(`SELECT turn.id,turn.threadId,message.text FROM turn JOIN message
    ON message.turnId=turn.id AND message.role='user' WHERE inputId=? ORDER BY message.seq LIMIT 1`)
  const priorInputId = db.prepare('SELECT 1 FROM followUp WHERE id=? UNION ALL SELECT 1 FROM message WHERE id=?')
  const threadReconfirm = db.prepare("SELECT 1 FROM modelReconfirm WHERE scope='thread' AND target=?")
  const readSession = db.prepare('SELECT sessionId,seenSeq,appliedModel FROM providerSession WHERE threadId=? AND provider=?')
  const insertTurn = db.prepare(`INSERT INTO turn(id,threadId,inputId,provider,instanceId,status,updatedAt,startedAt,selectedModel,selectedEffort,source,spellBody)
    VALUES(?,?,?,?,?,'starting',?,?,?,?,?,?)`)
  const updateThreadStart = db.prepare("UPDATE thread SET draft=?,turnId=?,updatedAt=?,settledAt=NULL,unread=0,title=CASE WHEN title='' THEN ? ELSE title END WHERE id=?")
  const failPendingMsgs = db.prepare("UPDATE message SET status='failed' WHERE id IN (SELECT id FROM pending WHERE turnId=?)")
  const deletePendingByTurn = db.prepare('DELETE FROM pending WHERE turnId=?')
  const readTurnControl = db.prepare('SELECT status,pid FROM turn WHERE id=? AND threadId=?')
  const deletePendingItem = db.prepare('DELETE FROM pending WHERE id=? AND turnId=?')
  const completePendingMsg = db.prepare("UPDATE message SET status='completed',text=? WHERE id=?")
  const hasLockedTurn = db.prepare(`SELECT 1 FROM turn WHERE threadId=? AND status IN ${locked}`)
  const setMessageSteeredAt = db.prepare('UPDATE message SET steeredAt=? WHERE id=?')
  const setTurnSourceWorkbench = db.prepare("UPDATE turn SET source='workbench' WHERE id=?")
  const upsertProviderSession = db.prepare(`INSERT INTO providerSession(threadId,provider,sessionId,appliedModel) VALUES(?,?,?,?)
    ON CONFLICT(threadId,provider) DO UPDATE SET sessionId=excluded.sessionId,appliedModel=excluded.appliedModel`)
  const createProviderSession = db.prepare(`INSERT INTO providerSession(threadId,provider,sessionId) VALUES(?,?,?)
    ON CONFLICT(threadId,provider) DO UPDATE SET sessionId=excluded.sessionId,appliedModel='',seenSeq=0`)
  const setTurnModel = db.prepare('UPDATE turn SET selectedModel=? WHERE id=?')
  const deleteMessageById = db.prepare('DELETE FROM message WHERE id=?')
  const clearMessageText = db.prepare("UPDATE message SET text='' WHERE id=?")
  const appendMessageText = db.prepare('UPDATE message SET text=text||? WHERE id=?')
  const setMessageText = db.prepare('UPDATE message SET text=? WHERE id=?')
  const setMessagePhase = db.prepare('UPDATE message SET phase=? WHERE id=?')
  const updateStepMessage = db.prepare('UPDATE message SET title=?,text=?,status=? WHERE id=?')
  const pendingBytesStmt = db.prepare('SELECT coalesce(sum(length(CAST(body AS BLOB))),0) n FROM pending')
  const insertPendingStmt = db.prepare('INSERT INTO pending VALUES(?,?,?)')
  const insertNativeTurn = db.prepare(`INSERT INTO nativeTurn(turnId,sessionId,nativeId,cwd)
    SELECT ?,sessionId,?,? FROM providerSession WHERE threadId=? AND provider=?`)
  const setForkHandoff = db.prepare('UPDATE turn SET forkHandoffFrom=? WHERE id=?')
  const setTurnPid = db.prepare('UPDATE turn SET pid=? WHERE id=?')
  const settleCompactionMsgs = db.prepare(`UPDATE message SET status=? WHERE turnId=? AND status='running'
    AND id IN (SELECT messageId FROM stepInfo WHERE kind='compaction')`)
  const settleAgentMsgs = db.prepare("UPDATE message SET status=? WHERE turnId=? AND role='agent' AND status='running'")
  const failOtherRunningMsgs = db.prepare("UPDATE message SET status='failed' WHERE turnId=? AND status='running' AND id NOT IN (SELECT value FROM json_each(?))")
  const failAllRunningMsgs = db.prepare("UPDATE message SET status='failed' WHERE turnId=? AND status='running'")
  const markRetrySuggested = db.prepare('UPDATE turn SET retrySuggested=1 WHERE id=?')
  const advanceSeenSeq = db.prepare(`UPDATE providerSession SET seenSeq=coalesce((SELECT max(seq) FROM message WHERE turnId=?),seenSeq)
    WHERE threadId=? AND provider=?`)
  const updateThreadSettled = db.prepare('UPDATE thread SET updatedAt=?,unread=? WHERE id=? AND turnId=?')

  function settleStepBodies(turnId: string, status: string, excludedIds: readonly string[] = []): void {
    if (status === 'running') return
    const rows = excludedIds.length
      ? runningStepsExcluded.all(turnId, limits.inlineStepChars, JSON.stringify(excludedIds))
      : runningStepsAll.all(turnId, limits.inlineStepChars)
    for (const row of rows) {
      const { detailZstd } = encodeStepBody(asStr(row.text), asOptStr(row.kind), status, limits)
      if (!detailZstd) continue
      clearStepText.run(row.id)
      setStepBlob.run(detailZstd, row.id)
    }
  }
  function checkIssue(id: number | string): void {
    if (!issues) reject('议题插件未启用，请移除引用或启用插件。')
    issues.checkReference(id)
  }
  function referencedIssue(draft: string, decoded: unknown = decodeDraft(draft)): number | undefined {
    const { issue, invalidIssue } = isDecodedDraft(decoded) ? decoded : decodeDraft(draft)
    if (invalidIssue) reject('议题引用无效，请重新选择。')
    if (issue) checkIssue(issue.id)
    return issue?.id
  }
  function inputBudget(
    threadId: string,
    draft: string,
    issueId: number | undefined,
    usage: SqlRow | { readonly size: number; readonly used: number } | null | undefined,
    nativeBytes = 0,
  ): number {
    const budget = handoffBudget(draft, (id: string) => responseSource(db, threadId, id), usage, nativeBytes)
    if (issueId && !budget) reject('剩余上下文不足以发送本次提问和议题引用，请精简输入。')
    return budget
  }
  function prepareFollowIssue(
    threadId: string,
    thread: SqlRow,
    draft: string,
    spellBody: string | null = null,
    matched: SpellDeliveryMatch | null = null,
  ): void {
    const id = referencedIssue(draft, matched?.decoded)
    if (id) {
      inputBudget(threadId, spells.encodeForDelivery(draft, spellBody, matched), id,
        occupancy.get(threadId, thread.provider, thread.model))
    }
  }

  const follow = followUps({
    db, transaction, live, push, prepareFollowIssue, referencedIssue, spells,
    onQueueUnblocked: () => background.schedule(),
  })
  const startForCommit = (
    input: TimelineStartRequest,
    preserveDraft: boolean,
    wake: BackgroundTaskIdentity | undefined,
    source: TurnSource,
    frozenSpell?: { readonly body: string | null },
  ) => {
    const res = start(input, preserveDraft, wake, source, frozenSpell)
    return { turnId: res.turnId, afterCommit: res.afterCommit ?? (() => {}) }
  }
  const background = backgroundQueue({
    db, transaction, live, runner, start: startForCommit, push, notice, setStatus, settleStepBodies,
    onReportEvent, turnSource, clock, monitorLimits, onMonitorEvent,
    onDiscard: turnId => memories?.discardTurn?.(turnId),
    onFinish(task) { memories?.onTurnSettled?.(task.threadId) },
  })

  // Only the original user message is retryable. A background wake has
  // no user input, and a later steering message is a separate action.
  const retryInput = db.prepare(`SELECT m.seq,t.spellBody FROM thread h JOIN turn t ON h.turnId=t.id
    JOIN message m ON m.turnId=t.id WHERE h.id=? AND t.id=? AND t.threadId=h.id
      AND (t.status='failed' OR (t.status='completed' AND t.retrySuggested=1))
    AND m.role='user' AND m.steeredAt IS NULL ORDER BY m.seq LIMIT 1`)
  const canRetry = ({ id, turnId }: { readonly id: string; readonly turnId?: string | null }): boolean =>
    !!retryInput.get(id, turnId ?? null)
  function retry(request: { readonly threadId: string; readonly turnId: string }): TimelineStartResult {
    const input = retryInput.get(request.threadId, request.turnId)
    if (!input) reject('这一轮已结束或已重试。')
    const draft = asStr(historyBody.get(input.seq)?.text)
    return start({ ...request, inputId: randomUUID(), draft }, true, undefined, 'workbench',
      { body: typeof input.spellBody === 'string' ? input.spellBody : null }, request.turnId)
  }

  function start(
    { threadId, inputId, draft, expectedDraft, expectedProvider, expectedProjectId, expectedModel, expectedEffort, expectedWorkspaceId }: TimelineStartRequest,
    preserveDraft = false,
    wake?: BackgroundTaskIdentity,
    source = 'workbench',
    frozenSpell?: { readonly body: string | null },
    retryOfTurnId?: string,
  ): TimelineStartResult {
    const acceptedSource = normalizeTurnSource(source)
    // The draft may change between the native snapshot and acceptance.
    const thread = readThread.get(threadId)
    const threadProvider = asStr(thread?.provider)
    const threadInstanceId = asOptStr(thread?.instanceId) ?? null
    const threadProjectId = asStr(thread?.projectId)
    if (!thread || (expectedProvider !== undefined && (threadInstanceId || threadProvider) !== expectedProvider) ||
        (expectedProjectId !== undefined && threadProjectId !== expectedProjectId)) {
      reject('项目或执行器已变化，请核对后重新发送。')
    }
    const prior = priorTurn.get(inputId)
    if (prior) {
      if (prior.threadId !== threadId || prior.text !== draft) reject('此发送标识已用于其他输入。')
      return { threadId, turnId: asStr(prior.id) }
    }
    if (priorInputId.get(inputId, inputId)) reject('此发送标识已用于其他输入。')
    const expected = expectedDraft === undefined ? draft : expectedDraft
    if (!draft.trim() || (!preserveDraft && (thread.draft !== expected || follow.editing(threadId)))) {
      if (expectedDraft !== undefined && thread.draft !== expectedDraft) {
        reject('草稿已变化，请核对后重新发送。', 'STALE_DRAFT')
      }
      reject('草稿已变化，请核对后重新发送。')
    }
    // A background completion belongs to its original CLI. A new picker
    // selection applies to the next user message, including queued input.
    const provider = wake ? asStr(wake.provider) : threadProvider
    const model = wake ? asStr(wake.model) : asStr(thread.model)
    const effort = wake ? asStr(wake.effort) : asStr(thread.effort)
    if (expectedModel !== undefined && model !== expectedModel) reject('模型已变化，请核对后重新发送。')
    if (expectedEffort !== undefined && effort !== expectedEffort) reject('思考强度已变化，请核对后重新发送。')
    const instanceId = wake?.instanceId ?? threadInstanceId ?? provider
    const info = inspect(instanceId, threadProjectId)
    if (!info.available) reject(info.reason || '执行器不可用。')
    if (!wake && info.removed?.includes(model)) rejectModel('removed')
    if (!wake && threadReconfirm.get(threadId)) reject('连接账号已更改，请重新选择模型。')
    if (provider === 'api') {
      validateApiDraft(draft, model, info)
      if (typeof info.generation !== 'string') reject('连接已更改或停用，未发送消息。')
      resolveApi(instanceId, model, info.generation)
    }
    const draftDecoded = wake ? null : decodeDraft(draft)
    const issueId = wake ? undefined : referencedIssue(draft, draftDecoded)
    if (typeof thread.id !== 'string' || typeof thread.projectId !== 'string' ||
        (typeof thread.turnId !== 'string' && thread.turnId !== null)) {
      reject('会话工作区记录无效。')
    }
    const plan = workspaces.plan({
      id: thread.id,
      projectId: thread.projectId,
      turnId: thread.turnId,
      ...(typeof thread.status === 'string' && { status: thread.status }),
    }, expectedWorkspaceId)
    if (provider === 'api' && (plan.row?.cleaned || (plan.row?.mode === 'worktree' && !plan.row.path))) {
      rejectModel('worktree')
    }
    const held = background.thread(threadId)
    if (held.some(t => t.background?.stopping || t.background?.lost)) reject('正在停止后台任务。')
    const sessionRow = readSession.get(threadId, instanceId)
    const sessionId = asStr(sessionRow?.sessionId) || null
    const seenSeq = asOptNum(sessionRow?.seenSeq) ?? 0
    const appliedModel = asOptStr(sessionRow?.appliedModel)
    const changeModel = !!sessionId && model !== appliedModel
    if (wake && (thread.settledAt || !sessionId || sessionId !== wake.sessionId || changeModel || info.generation !== wake.generation)) {
      reject(thread.settledAt ? '会话已收尾。' : '原会话已失效。')
    }
    // A fresh context has seen neither provider's completed turns. Keep this
    // true through failed first sends until a successful turn advances seenSeq.
    const newTree = Boolean(plan.row?.mode === 'worktree' || plan.row?.cleaned)
    const fork = !sessionId
      ? (forkSource(db, { id: threadId, provider: threadProvider, instanceId: threadInstanceId, turnId: asOptStr(thread.turnId) ?? null }, newTree ? null : plan.target.path) ?? null)
      : null
    const isWorkbenchSpell = !wake && acceptedSource === 'workbench' && !inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix)
    const matchedSpell: SpellDeliveryMatch | null = frozenSpell
      ? null
      : (isWorkbenchSpell ? spells.match(draft, draftDecoded ?? undefined) : null)
    const spellBody = frozenSpell ? frozenSpell.body : (matchedSpell?.body ?? null)
    const deliveryText = spells.encodeForDelivery(draft, spellBody, matchedSpell)
    const deferred = defersHistory(draft)
    const history = deferred ? [] : historyMessages(missedHistoryRows(missed.iterate(threadId, seenSeq, threadId, seenSeq ? instanceId : '')))
    let handoff = ''
    let handoffError: string | undefined
    if (history.length || issueId) {
      const usage = sessionId ? occupancy.get(threadId, instanceId, model) :
        provider === 'api' && info.contextWindow ? { size: info.contextWindow, used: 0 } : null
      const nativeBytes = !usage && seenSeq ? (asOptNum(estimate.get(threadId, seenSeq, instanceId)?.bytes) ?? 0) : 0
      const budget = inputBudget(threadId, deliveryText, issueId, usage, nativeBytes)
      handoff = handoffText(history, budget, row => asStr(historyBody.get(row.seq)?.text))
      if (history.length && !handoff) {
        handoffError = '剩余上下文不足，无法交接历史。本轮消息未截断，请缩短输入或使用更大上下文的模型。'
        // A verified native fork already has the history. Only the fallback needs space.
        if (!fork?.nativeId) reject(handoffError)
      }
    }
    const turnId = randomUUID()
    const time = now()
    insertTurn.run(turnId, threadId, inputId, provider, instanceId === provider ? null : instanceId, time, time, model || null, effort || null, acceptedSource, spellBody)
    if (matchedSpell) spells.recordUse(matchedSpell.id)
    updateThreadStart.run(preserveDraft ? thread.draft : '', turnId, time, titleOf(draft), threadId)
    if (!wake) message.run(randomUUID(), threadId, turnId, 'user', '', draft, '')
    const previousTurnId = asOptStr(thread.turnId) ?? null
    const previousTitle = asStr(thread.title)
    return {
      turnId, threadId,
      afterCommit() {
        const task: TimelineTask = {
          threadId, turnId, provider, instanceId, model, generation: info.generation, effort, sessionId, changeModel,
          plan, project: plan.target, handoff, fork: fork?.nativeId ? fork : null, text: draft, deliveryText,
          deferHistory: deferred, handoffError, issueIds: new Map(issueId ? [[inputId, issueId]] : []),
          forkPoint: fork && handoff ? previousTurnId : null,
          nameThread: !previousTurnId && !previousTitle && !isNativeCommand(draft),
          projectId: threadProjectId, controller: new AbortController(), questions: new Map(), source: acceptedSource,
        }
        if (provider !== 'api' && runner.background?.()) {
          task.background = backgroundGroup(background.schedule, { clock })
          background.attach(task)
        }
        task.wake = !!wake
        task.monitorWake = !!wake?.monitor
        task.scheduled = inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix)
        task.startedAtMs = (clock?.now ?? Date.now)()
        background.noteTurnStart(threadId, task.startedAtMs)
        memories?.onTurnStart?.(threadId)
        const userInput = !wake && acceptedSource === 'workbench' && !task.scheduled && !isNativeCommand(deliveryText)
        onTurnObservation?.({ kind: 'started', threadId, projectId: threadProjectId, turnId,
          ...(userInput && { inputId, sessionId, ...(retryOfTurnId && { retryOfTurnId }) }) })
        live.set(turnId, task)
        task.done = new Promise<void>(resolve => setImmediate(resolve)).then(() => execute(task))
      },
    }
  }

  function clearPending(turnId: string): void {
    failPendingMsgs.run(turnId)
    deletePendingByTurn.run(turnId)
  }

  function control(request: TimelineControlRequest): TimelineStartResult {
    const { type, turnId, threadId, approvalId, optionId } = request
    const row = readTurnControl.get(turnId, threadId)
    if (type === 'stopBackground') return background.stop(request)
    const task = live.get(turnId)
    if (!row || !task || task.threadId !== threadId || task.controller.signal.aborted) reject('本轮请求已失效。')
    if (type === 'cancel') {
      clearPending(turnId)
      setStatus.run('cancelling', '', now(), turnId)
      return { threadId, turnId, afterCommit: () => task.controller.abort() }
    }
    const item = approvalId ? task.questions.get(approvalId) : undefined
    let option: { id: string | QuestionAnswer[]; label: string } | undefined =
      optionId ? item?.options?.get(optionId) : undefined
    if (type === 'answerQuestions' && 'answers' in request && item?.fields &&
        (!request.answers.length || validAnswers(item.fields, request.answers, limits.maxDraftChars))) {
      // Only the outcome goes into history, never the contents of a private answer.
      option = { id: [...request.answers], label: request.answers.length ? '已回答' : '已取消' }
    }
    if (!approvalId || row.status !== 'waiting' || !option || !item ||
        !deletePendingItem.run(approvalId, turnId).changes) reject('审批已失效，请刷新核对。')
    completePendingMsg.run(option.label, approvalId)
    setStatus.run(running(turnId), '', now(), turnId)
    const resolvedId = option.id
    return {
      threadId, turnId,
      afterCommit() {
        task.questions.delete(approvalId)
        item.resolve(resolvedId)
        background.schedule()
      },
    }
  }

  function assertIdle(ids: readonly string[]): void {
    for (const id of ids) {
      if (hasLockedTurn.get(id)) reject('此会话仍有工作在进行。')
    }
  }

  async function execute(task: TimelineTask): Promise<void> {
    const { threadId, turnId, provider, model, effort, sessionId, text, questions, controller } = task
    const { signal } = controller
    let actualSessionId = sessionId
    let assistant: ReplyState | null = null, events = 0, chars = 0, fault = false, usageRevision = 0
    const contextCount = (): number | undefined => asOptNum(occupancyUsed.get(threadId)?.used)
    let memory: MemoryTurnHandle | undefined
    const steps = new Map<string | number | undefined, StepState>()
    const diffs = new Map<string | number, { readonly ids: string[]; readonly size: number }>()
    const replies = new Map<string | number, ReplyState>()
    const allReplies = new Set<ReplyState>()
    const recordAgent = recordAgents(db, message, threadId, turnId)

    function check(): void {
      signal.throwIfAborted()
      if (live.get(turnId) !== task && !background.has(turnId)) throw new Error()
    }
    function update<T>(action: () => T): T {
      check()
      let value: T
      try { value = transaction(action) } catch (error) {
        fault = true
        controller.abort()
        throw error
      }
      push()
      return value
    }
    function recordSteer(item: SqlRow | undefined): void {
      if (!item) return
      const itemId = asStr(item.id)
      const itemText = asStr(item.text)
      const itemSource = item.source === 'companion' ? 'companion' : 'workbench'
      assistant = null
      message.run(itemId, threadId, turnId, 'user', '', itemText, '')
      setMessageSteeredAt.run(now(), itemId)
      // Manual steering takes over the turn so it won't emit companion reports.
      if (item.source !== 'companion') {
        setTurnSourceWorkbench.run(turnId)
        task.source = 'workbench'
      }
      memory?.input({ id: itemId, text: itemText, source: itemSource })
    }
    function onEvent(event: TimelineEvent, hostAgentEvent = false): void {
      if (signal.aborted) return
      const bgEvent: BackgroundEvent = typeof event.id === 'number' ? { ...event, id: String(event.id) } : { ...event, id: event.id }
      if (task.background?.detached && !task.background.accepts(bgEvent)) return
      if (event.type === 'steerAccepted') {
        if (typeof event.id === 'string' && event.id) follow.accepted(task, event.id)
        return
      }
      if (task.background?.stopping && event.status && event.status !== 'running') {
        event = { ...event, status: 'cancelled' }
      }
      update(() => {
        const { type, text = '', status = '' } = event
        if (!hostAgentEvent && ++events > limits.maxTurnEvents) throw new Error()
        // Replacing a live tool or cumulative turn patch only costs its growth.
        function account(length: number, previous = 0): void {
          chars += length - previous
          if (chars > limits.maxTurnChars) throw new Error()
        }
        if (type === 'session') {
          if (!event.sessionId || (sessionId && sessionId !== event.sessionId)) throw new Error()
          // Record the dispatched choice only after the CLI accepted it. A
          // draft edited meanwhile belongs to the next turn.
          upsertProviderSession.run(threadId, task.instanceId, event.sessionId, model)
          actualSessionId = event.sessionId
          if (!model && event.model) setTurnModel.run(event.model, turnId)
          setStatus.run(running(turnId), '', now(), turnId)
        } else if (type === 'steered' || type === 'steerFailed') {
          const receiptEvent: FollowUpReceiptEvent | null = typeof event.id === 'string' && event.id ? { id: event.id, type } : null
          if (receiptEvent) recordSteer(follow.receipt(task, receiptEvent))
        } else if (type === 'visual') {
          // One immutable page, kept outside the text replay sent across providers.
          if (!text || Buffer.byteLength(text) > limits.visualMaxBytes) throw new Error()
          account(text.length)
          assistant = null
          message.run(randomUUID(), threadId, turnId, 'visual', '', text, '')
        } else if (type === 'delta') {
          // Keep native message ids local to this turn. Commentary and the
          // answer can be adjacent, and a late snapshot can correct either.
          const eventId = event.id
          const keyed = eventId != null
          let reply = keyed ? replies.get(eventId) : assistant
          if (!reply) {
            reply = { ids: [], size: 0, tail: 0, body: '', phase: '' }
            allReplies.add(reply)
          }
          if (keyed) replies.set(eventId, reply)
          else assistant = reply
          account(text.length, event.replace ? reply.size : 0)
          if (event.replace) {
            for (const id of reply.ids.splice(1)) deleteMessageById.run(id)
            if (reply.ids.length) clearMessageText.run(reply.ids[0])
            reply.size = reply.tail = 0
            reply.body = text
          } else reply.body += text
          for (const segment of segments(text)) {
            if (!reply.ids.length || reply.tail + segment.length > limits.maxMessageChars) {
              const id = randomUUID()
              message.run(id, threadId, turnId, 'assistant', '', '', reply.ids.length ? 'continuation' : 'start')
              reply.ids.push(id)
              reply.tail = 0
            }
            const tailId = reply.ids.at(-1)
            if (tailId) appendMessageText.run(segment, tailId)
            reply.tail += segment.length
            reply.size += segment.length
          }
          if (event.phase && reply.ids.length) {
            reply.phase = event.phase
            setMessagePhase.run(event.phase, reply.ids[0])
          }
        } else if (type === 'agent') {
          const msg = event.message
          const agentEvent: AgentThreadEvent = msg && typeof msg.role === 'string'
            ? { ...event, message: { ...msg, role: msg.role } }
            : { ...event, message: undefined }
          const child = recordAgent(agentEvent, hostAgentEvent ? () => {} : account)
          if (child && child.created) assistant = null
          if (child) {
            const observeEvent: BackgroundEvent = typeof event.id === 'number' ? { ...event, id: String(event.id) } : { ...event, id: event.id }
            task.background?.observe({ ...observeEvent, name: child.name || event.name, agentAvatar: child.agentAvatar || '' }, child.id, {})
          }
        } else if (type === 'step') {
          const prior = steps.get(event.id)
          let compaction: StepState['compaction']
          if (event.kind === 'compaction') {
            if (!prior?.compaction && !hostAgentEvent) {
              memories?.onCompaction?.({ threadId })
              onTurnObservation?.({ kind: 'compacted', threadId, projectId: task.projectId, turnId })
            }
            compaction = prior?.compaction ?? { before: contextCount(), revision: usageRevision }
            if (status === 'completed') {
              // Codex recomputes usage just before item/completed. Otherwise
              // discard the pre-compaction sample until a new one arrives.
              if (usageRevision === compaction.revision) clearUsage.run(threadId)
              else if (compaction.before != null) {
                const after = contextCount()
                if (after != null) event = { ...event, summary: compaction.before.toLocaleString() + ' → ' + after.toLocaleString() + ' tokens' }
              }
            }
          }
          const kind = event.kind || 'tool'
          const { title, summary, detail, exitCode, durationMs, viewedImagePath, appId } = stepContent(event, limits)
          const { text: storedText, detailZstd } = encodeStepBody(detail, kind, status, limits)
          const id = prior?.id ?? randomUUID()
          const size = title.length + summary.length + detail.length + (viewedImagePath?.length ?? 0) + (appId?.length ?? 0)
          account(size, prior?.size)
          if (prior) updateStepMessage.run(title, storedText, status, id)
          else {
            assistant = null
            message.run(id, threadId, turnId, 'step', title, storedText, status)
          }
          const timestamp = Date.now()
          const startedAt = prior ? prior.startedAt : status === 'running' ? timestamp : null
          const elapsed = measuredDuration(durationMs, startedAt, timestamp, status)
          saveStep.run(id, kind, summary, timestamp, exitCode, elapsed ?? null, viewedImagePath ?? null, appId ?? null, detailZstd)
          steps.set(event.id, { id, size, compaction, startedAt })
          const observeEvent: BackgroundEvent = typeof event.id === 'number' ? { ...event, id: String(event.id) } : { ...event, id: event.id }
          task.background?.observe(observeEvent, id, { title, summary, detail, exitCode })
        } else if (type === 'diff') {
          const prior = event.id ? diffs.get(event.id) : undefined
          account(text.length, prior?.size)
          const ids = prior?.ids ?? []
          let index = 0
          for (const segment of segments(text)) {
            if (ids[index]) setMessageText.run(segment, ids[index])
            else {
              assistant = null
              ids.push(randomUUID())
              message.run(ids[index], threadId, turnId, 'diff', event.applied ? '已写入项目' : '执行器报告的差异', segment, '')
            }
            index++
          }
          for (const id of ids.splice(index)) deleteMessageById.run(id)
          if (event.id) diffs.set(event.id, { ids, size: text.length })
        } else throw new Error()
      })
    }
    async function approve({ title, detail = '', options }: ApprovalRequest): Promise<string | undefined> {
      if (detail.length > limits.maxApprovalChars ||
          !Array.isArray(options) || !options.length || options.length > limits.maxApprovalOptions ||
          options.some(option => !option?.id || typeof option.label !== 'string' || !option.label.trim()) ||
          new Set(options.map(option => option.id)).size !== options.length) throw new Error()
      const mapping = new Map(options.map(option => [randomUUID(), option]))
      const answer = await waitForOwner({ title, detail, options: [...mapping].map(([id, option]) => ({ id, label: option.label })) }, { options: mapping })
      return typeof answer === 'string' ? answer : undefined
    }
    async function ask(fields: readonly QuestionField[]): Promise<readonly QuestionAnswer[] | undefined> {
      const answer = await waitForOwner({ title: '需要你回答', questions: fields, options: [] }, { fields })
      return Array.isArray(answer) ? answer : undefined
    }
    function waitForOwner(
      request: { readonly title: string; readonly detail?: string; readonly questions?: readonly QuestionField[]; readonly options: readonly ApprovalOptionInput[] },
      pendingData: Pick<PendingQuestionEntry, 'options' | 'fields'>,
    ): Promise<string | QuestionAnswer[] | undefined> {
      check()
      if (questions.size >= limits.maxPending) throw new Error()
      const id = randomUUID()
      const body = JSON.stringify({ id, ...request })
      const bytes = asOptNum(pendingBytesStmt.get()?.n) ?? 0
      if (bytes + Buffer.byteLength(body) > limits.maxApprovalBytes) throw new Error()
      const first = !questions.size
      const promise = Promise.withResolvers<string | QuestionAnswer[] | undefined>()
      update(() => {
        assistant = null
        insertPendingStmt.run(id, turnId, body)
        message.run(id, threadId, turnId, 'step', request.title, request.questions ? '等待回答' : '等待确认', 'running')
        setStatus.run('waiting', '', now(), turnId)
      })
      questions.set(id, { ...pendingData, resolve: promise.resolve })
      if (first) notice('needs_attention')
      if (turnSource(turnId) === 'companion') {
        onReportEvent({ eventKind: 'needs_attention', threadId, turnId, pendingId: id })
      }
      return promise.promise
    }
    const abandon = () => {
      for (const item of questions.values()) item.resolve(undefined)
      questions.clear()
    }
    signal.addEventListener('abort', abandon, { once: true })
    let result: TurnOutcome | undefined, launched = false
    try {
      if (task.plan.row || task.plan.base.scratch) {
        await workspaces.prepare(task)
        if (task.plan.row?.mode === 'worktree' && !task.plan.row.path) {
          try { await workspaces.details?.created?.(task) }
          catch (error) {
            signal.throwIfAborted()
            const warning = error instanceof WorkError ? error.message : '工作树初始化脚本未完成，请查看脚本输出。'
            update(() => message.run(randomUUID(), threadId, turnId, 'notice', '', warning, ''))
          }
        }
      }
      const { project } = task
      if (signal.aborted) result = { status: 'cancelled' }
      else if (!available(project)) result = { status: 'failed', error: '项目目录已变化，未启动执行器。' }
      else {
        for (const id of task.issueIds.values()) checkIssue(id)
        const current = inspect(task.instanceId, task.projectId)
        if (!current.available || current.generation !== task.generation) reject('连接已更改或停用，未发送消息。')
        const apiGeneration = provider === 'api'
          ? (typeof current.generation === 'string' ? current.generation : reject('连接已更改或停用，未发送消息。'))
          : undefined
        // Pi has no native session handshake. Mark the accepted turn as running
        // without inventing a session or advancing the CLI history cursor.
        if (provider === 'api') update(() => setStatus.run(running(turnId), '', now(), turnId))
        launched = true
        if (task.nameThread) {
          workspaces.generators?.title(threadId, titleOf(text), draftSummary(text), {
            provider: task.instanceId, projectId: task.projectId, signal,
          }).catch(() => {})
        }
        const deliveryText = task.deliveryText ?? text
        const native = isNativeCommand(deliveryText)
        // 自动输入和回复不能作为主人发言参与共享记忆提取。
        if (!native && !task.scheduled && !task.monitorWake && provider !== 'api') {
          memory = memories?.beginTurn?.({ threadId, turnId, signal })
        }
        const panelCommandFn = workspaces.details?.command
        const memoryCmd = memory?.command
        const observeContext = bindContextObservation?.(task.projectId, turnId)
        const agentContext: AgentContextLike = {
          db, runner, inspect, providerRoster: () => agentProviders(task.projectId),
          agentRoles,
          memories: typeof memories?.readRoleHandbook === 'function' && typeof memories?.rememberRolePreference === 'function'
            ? {
                readRoleHandbook: (roleId, projectId) => memories.readRoleHandbook!(roleId, projectId),
                rememberRolePreference: input => memories.rememberRolePreference!(input),
              }
            : undefined,
          roleSettingsAllowed: !task.wake && !native,
          backgroundGroups: () => [task.background, ...background.thread(threadId).map(item => item.background)].filter((g): g is BackgroundGroup => Boolean(g)),
          onAgentEvent: event => onEvent(event, true),
          projectId: task.projectId, threadId, cwd: project.path,
        }
        const sharedRunOptions = {
          background: task.background, wake: Boolean(task.wake), monitorWake: Boolean(task.monitorWake),
          onBackgroundChange: () => { push(); background.schedule() },
          agentContext,
          provider, instanceId: task.instanceId, project, threadId, turnId, model, effort, sessionId,
          changeModel: task.changeModel, handoff: task.handoff, text: deliveryText, signal, onEvent, approve, ask,
          memoryCommand: memoryCmd
            ? (name: unknown, args: unknown) => typeof name === 'string' && isRecord(args)
              ? memoryCmd.call(memory, name, args)
              : { ok: false, error: 'EPISODE_DISABLED' }
            : undefined,
          resident: memory?.resident,
          onContext(lengths: CallMonitorContextLengths) {
            if (native || signal.aborted || live.get(turnId) !== task) return
            try {
              observeContext?.(lengths)
            } catch { /* observations never affect execution */ }
          },
          ...(panelCommandFn && {
            panelCommand: (command: unknown, args: unknown) => {
              if (typeof command !== 'string' || !isRecord(args)) reject('会话详情命令无效。')
              return panelCommandFn({ threadId, projectId: task.projectId, cwd: project.path, signal }, command, args)
            },
          }),
          canApprove: () => !signal.aborted && inspect(task.instanceId, task.projectId).available,
          fork: task.fork, handoffError: task.handoffError,
          onNativeFork: () => { task.deferHistory = false },
          readReply: (id: string) => responseSource(db, threadId, id),
          checkIssue,
          readIssue(id: number | string, cursor?: string) {
            check()
            if (live.get(turnId) !== task || ![...task.issueIds.values()].includes(id)) reject('本轮没有引用该议题。')
            if (!issues) reject('议题插件未启用，请移除引用或启用插件。')
            return issues.readIssue(id, cursor)
          },
          onSessionCreated(id: string) {
            // Persist the resumable handle separately from acceptance of the selected model.
            update(() => {
              createProviderSession.run(threadId, task.instanceId, id)
              actualSessionId = id
            })
          },
          onNativeTurn(nativeId: string) {
            update(() => insertNativeTurn.run(turnId, nativeId, project.path, threadId, task.instanceId))
          },
          // Native forks keep their context. A portable fork transfers it
          // with the first prompt, including when both models match.
          onHandoff: task.forkPoint ? () => update(() => setForkHandoff.run(task.forkPoint, turnId)) : undefined,
          onUsage(value: ContextUsageSample) {
            if (signal.aborted || live.get(turnId) !== task) return
            workspaces.details?.record?.(threadId, value)
            const used = value.used
            if (!isSafeInt(used) || used < 0) return
            usageRevision++
            const size = isSafeInt(value.size) && value.size > 0 ? value.size : null
            update(() => saveUsage.run(used, size, threadId, task.instanceId, task.model))
          },
          onSteerReady: (steer: ((id: string, text: string) => void) | null) => follow.ready(task, steer),
          canResume() {
            const current = inspect(task.instanceId, task.projectId)
            return Boolean(current.available && current.generation === task.generation && available(project) && runner.background?.())
          },
          onRetry(attempt: number, total: number) {
            update(() => setStatus.run('starting', '执行器连接失败，正在重试（' + attempt + '/' + total + '）…', now(), turnId))
          },
          onProcess(pid: number) { update(() => setTurnPid.run(pid, turnId)) },
        }
        if (apiGeneration !== undefined) {
          result = await runWorkApi({ ...sharedRunOptions, resolve: resolveApi, generation: apiGeneration, translate })
        } else {
          if (typeof runner.run !== 'function') reject('未启用执行器。')
          if (!isDriverId(provider)) reject('提供方不存在。')
          const fork = task.fork && typeof task.fork.sessionId === 'string' && typeof task.fork.nativeId === 'string'
            ? { sessionId: task.fork.sessionId, nativeId: task.fork.nativeId }
            : undefined
          const rawResult = await runner.run({ ...sharedRunOptions, provider, fork })
          result = 'status' in rawResult ? rawResult : undefined
        }
      }
    } catch (error) {
      if (launched) fault = true
      else result = signal.aborted ? { status: 'cancelled' } :
        { status: 'failed', error: error instanceof WorkError ? error.message : '无法准备工作区，未启动执行器。' }
    }
    if (fault || questions.size || !result?.status || !terminal.has(result.status)) {
      result = { status: 'unknown', error: '本轮执行中断，结果未知。' }
    }
    const finalStatus = result.status ?? 'unknown'
    const keepBackground = !signal.aborted && finalStatus === 'failed' &&
      Boolean(result.keepHostBackground || (task.monitorWake && (!launched || result.protocolTurnEnded))) &&
      background.thread(threadId).length > 0
    if (finalStatus !== 'completed' || signal.aborted) {
      task.background?.close()
      if (!keepBackground) {
        background.discard(threadId)
        runner.release?.(threadId)
      }
    }
    live.delete(turnId)
    if (task.monitorWake) {
      background.onMonitorWakeOutcome(threadId, { turnId, succeeded: finalStatus === 'completed' && !signal.aborted, keepBackground })
    }
    abandon()
    const advance = finalStatus === 'completed' && !signal.aborted
    const retained = advance && background.retain(task, result)
    // Replacements and continuation rows belong to the same logical answer.
    const final = finalReply([...allReplies].filter(reply => reply.body.trim()))
    let continued: FollowUpAdvanceResult = { continued: false, source: null, held: [], heldReason: null }
    let heldRows: FollowUpHeldRow[] = []
    let waitStartedAt: string | undefined
    try {
      transaction(() => {
        heldRows = follow.settle(task, advance, recordSteer)
        memory?.end(advance && !result.retrySuggested, final?.ids)
        clearPending(turnId)
        settleCompactionMsgs.run(finalStatus === 'cancelled' ? 'cancelled' : finalStatus === 'completed' ? 'completed' : 'failed', turnId)
        if (!retained) settleAgentMsgs.run(finalStatus === 'completed' ? 'unknown' : finalStatus, turnId)
        if (retained) {
          const retainedIds = task.background?.snapshot().map(row => row.id) ?? []
          settleStepBodies(turnId, 'failed', retainedIds)
          failOtherRunningMsgs.run(turnId, JSON.stringify(retainedIds))
        } else {
          settleStepBodies(turnId, 'failed')
          failAllRunningMsgs.run(turnId)
        }
        if (result.retrySuggested) markRetrySuggested.run(turnId)
        const settledAt = now()
        setStatus.run(retained ? 'background' : finalStatus, result.error || '', settledAt, turnId)
        if (retained && task.background?.waiting) waitStartedAt = settledAt
        // A failed handshake or prompt must not consume the pending context.
        if (finalStatus === 'completed' && !task.deferHistory) advanceSeenSeq.run(turnId, threadId, task.instanceId)
        const backgroundPending = retained || (Boolean(task.monitorWake) && Boolean(background.snapshot(threadId).backgroundWaiting))
        updateThreadSettled.run(now(), Number(advance && !backgroundPending), threadId, turnId)
      })
      // Retaining a non-awaited command also frees the foreground for other threads.
      memories?.onTurnSettled?.(threadId)
      onTurnObservation?.({ kind: 'settled', threadId, projectId: task.projectId, turnId,
        sessionId: actualSessionId, status: finalStatus, ...(waitStartedAt ? { waitStartedAt } : {}) })
      if (advance) continued = follow.advance(turnId, startForCommit)
    } catch {
      runner.release?.(threadId)
      // Never publish a terminal state we could not persist. Recovery marks the unfinished turn unknown.
      push(true)
      return
    }
    push()
    background.noteTurnSettled(threadId, { continued: continued.continued })
    background.schedule()
    const noticeKind = finalStatus === 'completed' || finalStatus === 'failed' ? finalStatus : ''
    const backgroundWaiting = Boolean(background.snapshot(threadId).backgroundWaiting)
    if (!continued.continued && !backgroundWaiting && noticeKind) notice(noticeKind)
    const committedSource = turnSource(turnId)
    const reportKind = !keepBackground && committedSource === 'companion'
      ? deriveContinuationDisposition({ status: finalStatus, backgroundWaiting, continued: continued.continued, nextSource: continued.source })
      : null
    if (reportKind) {
      if (reportKind === 'completed') task.terminalReported = true
      onReportEvent({
        eventKind: reportKind, threadId, turnId,
        ...(reportKind === 'failed' ? { reason: 'turn_failed' } : reportKind === 'unknown' ? { reason: 'turn_unknown' } : {}),
      })
    }
    const baseHeldReason = finalStatus === 'cancelled'
      ? 'preceding_turn_cancelled'
      : finalStatus === 'unknown' ? 'preceding_turn_unknown' : 'preceding_turn_failed'
    for (const row of heldRows) {
      if (row.source === 'companion') {
        onReportEvent({ eventKind: 'held', threadId: row.threadId, turnId: row.turnId, followUpId: row.id, reason: baseHeldReason })
      }
    }
    for (const row of continued.held) {
      if (row.source === 'companion') {
        onReportEvent({ eventKind: 'held', threadId: row.threadId, turnId: row.turnId, followUpId: row.id, reason: continued.heldReason || 'advance_failed' })
      }
    }
  }

  async function shutdown(): Promise<void> {
    background.shutdown()
    for (const task of live.values()) task.controller.abort()
    await Promise.allSettled([...live.values()].map(task => task.done))
  }

  return {
    start, retry, canRetry, control,
    background: background.snapshot,
    followUpsAll: follow.snapshotAll,
    followUp: follow.request,
    followUpExternal: follow.enqueueExternal,
    canSteer: follow.canSteer,
    assertIdle,
    hasLive: (turnId: string): boolean => live.has(turnId) || background.has(turnId),
    shutdown,
  }
}

function* segments(value: string): Generator<string, void, undefined> {
  for (let i = 0; i < value.length;) {
    let next = i + limits.maxMessageChars
    if (next < value.length && (value.charCodeAt(next - 1) & 0xfc00) === 0xd800) next--
    yield value.slice(i, next)
    i = next
  }
}
