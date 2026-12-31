import { randomBytes, randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { locked, now, reject, WorkError } from './database.ts'
import type {
  BackgroundQueueSnapshot,
  ReportEventKind,
  SqlRow,
  TransactionFn,
  WorkDatabase,
  WorkStatement,
} from './background-types.ts'
import { driverOf } from './algorithms/provider-settings.ts'
import { providers } from './manifest.ts'
import {
  decodeCursor,
  deriveHandoffInputId,
  deriveSessionStatus,
  encodeCursor,
  extractPendingSummary,
  isOpaqueRef,
  isPlainObject,
  matchesStatusFilter,
  mergeVisibleMessages,
  normalizeLimit,
  normalizePlainWorkText,
  normalizeQuery,
  normalizeStatusFilter,
  projectFingerprint,
  providerDisplayLabel,
  publicUserText,
  redactCompanionText,
  selectProjectProvider,
  selectTurnReplies,
  sessionFingerprint,
  validateCompanionEnvelope,
  type DerivedSessionStatus,
  type PriorThreadHint,
  type ProviderModelEntry,
  type ProviderSelectionResult,
  type RequiredMessageOrigin,
  type SessionStatusResult,
  type VisibleMessageRow,
} from './algorithms/companion-handoff.ts'
import {
  buildReportEventFrame,
  deriveOpaqueReportKey,
  extractReportReply,
  isReportEligibleSource,
  normalizeFailedReason,
  normalizeHeldReason,
  validateReportReadEnvelope,
  type ReportEventFrame,
} from './algorithms/companion-report.ts'
import {
  ALREADY_SETTLED_MSG,
  deriveSettleExecutionKey,
  deriveSettleRequestHash,
  evaluateSettleAdmission,
  isPreviewId,
  normalizeSessionRefs,
  normalizeSettleRule,
  SETTLE_LIMITATIONS,
  SETTLE_SIDE_EFFECTS_NOTE,
  settlePreviewItemFingerprint,
  summarizeSettledRetention,
  type SettleRule,
} from './algorithms/session-settle.ts'

export interface CompanionProjectRow {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly device: string
  readonly inode: string
  readonly scratch: number
  readonly pinned?: number
}

interface CompanionSessionRow {
  readonly id: string
  readonly projectId: string
  readonly provider: string
  readonly model: string
  readonly effort: string
  readonly title: string
  readonly updatedAt: string
  readonly settledAt: string | null
  readonly turnId: string | null
  readonly unread: number
  readonly turnRowId?: string | null
  readonly turnStatus: string
  readonly turnError?: string
  readonly turnStartedAt?: string | null
  readonly turnUpdatedAt?: string | null
  readonly projectName: string
  readonly projectPath: string
  readonly projectDevice: string
  readonly projectInode: string
  readonly projectScratch: number
  readonly checkoutId: string | null
  readonly checkoutMode: string | null
  readonly checkoutBranch: string | null
  readonly checkoutRemote: number | null
  readonly checkoutStartFromOrigin: number | null
  readonly checkoutPath: string | null
  readonly checkoutDevice: string | null
  readonly checkoutInode: string | null
  readonly checkoutCleaned: number | null
}

interface CompanionMessageRow extends VisibleMessageRow {
  readonly seq: number
  readonly turnId: string
  readonly role: string
  readonly text: string
  readonly status: string
  readonly phase?: string
}

interface ProviderSettingItem {
  readonly id: string
  readonly driver?: string
  readonly name?: string
  readonly enabled?: boolean
}

interface ProviderInspectInfo {
  readonly available?: boolean
  readonly name?: string
  readonly enabled?: boolean
  readonly models?: readonly ProviderModelEntry[]
}

export interface CompanionRunner {
  readonly agentEnabled?: (driver: string) => boolean
  readonly release?: (threadId: string) => void
}

export interface CompanionPanel {
  readonly settled?: (threadId: string) => void
}

export interface CompanionTurns {
  background(threadId: string): BackgroundQueueSnapshot
  start(
    input: { readonly threadId: string; readonly inputId: string; readonly draft: string },
    preserveDraft: boolean,
    wake: undefined,
    source: 'companion',
  ): { readonly turnId: string; readonly afterCommit?: () => void }
  followUpExternal(input: {
    readonly threadId: string
    readonly turnId: string | null
    readonly inputId: string
    readonly text: string
    readonly source: 'companion'
  }): { readonly outcome: string; readonly duplicate?: boolean; readonly turnId: string | null }
}

export interface CompanionHandoffOptions {
  readonly db: WorkDatabase
  readonly transaction: TransactionFn
  readonly available: (project: CompanionProjectRow) => boolean
  readonly settings?: { handle(req: { readonly action: 'read' }): readonly ProviderSettingItem[] } | null
  readonly inspect: (providerId: string, projectId: string) => ProviderInspectInfo | null | undefined
  readonly runner: CompanionRunner
  readonly turns: CompanionTurns
  readonly push: () => void
  readonly enabled?: () => boolean
  readonly reportEnabled?: () => boolean
  readonly emitReport?: (frame: ReportEventFrame) => void
  readonly isClosing?: () => boolean
  readonly hasRunningJobs?: (threadId: string) => boolean
  readonly panel?: CompanionPanel | null
}

export type ProjectSelectionState =
  | ProviderSelectionResult
  | { readonly ok: false; readonly code: 'PROJECT_UNAVAILABLE'; readonly status: 'unavailable'; readonly message: string }

export interface ProjectState {
  readonly project: CompanionProjectRow
  readonly isAvailable: boolean
  readonly selection: ProjectSelectionState
  readonly fingerprint: string
}

export interface CompanionErrorResult {
  readonly type: 'companionHandoffResult' | 'companionReportReadResult'
  readonly requestId: string
  readonly ok: false
  readonly status?: string
  readonly error: { readonly code: string; readonly message: string }
}

export interface CompanionOkResult<TData = object, TMeta = object> {
  readonly type: 'companionHandoffResult' | 'companionReportReadResult'
  readonly requestId: string
  readonly ok: true
  readonly data: TData
  readonly meta?: TMeta
}

export type CompanionResult = CompanionOkResult | CompanionErrorResult

export interface RecordReportEventInput {
  readonly eventKind: ReportEventKind
  readonly threadId: string
  readonly turnId: string
  readonly pendingId?: string | null
  readonly followUpId?: string | null
  readonly reason?: string | null
}

export interface CompanionHandoffTargets {
  scopedTarget(args: {
    readonly origin: RequiredMessageOrigin
    readonly projectRef: unknown
    readonly sessionRef?: unknown
  }): { readonly projectId: string; readonly threadId: string | null }
  insertThread(projectId: string, picked: ProjectSelectionState): string
  loadProjectState(projectRow: CompanionProjectRow): ProjectState
}

export interface CompanionHandoffService {
  handle(request: unknown): CompanionResult
  handleReportRead(request: unknown): CompanionResult
  recordReportEvent(event: RecordReportEventInput): boolean
  clearRefs(): void
  clearReports(): void
  readonly targets: CompanionHandoffTargets
}

interface ProjectRefEntry {
  readonly projectId: string
  readonly fingerprint: string
}

interface SessionRefEntry {
  readonly threadId: string
  readonly projectId: string
  readonly fingerprint: string
}

interface TurnRefEntry {
  readonly turnId: string
  readonly threadId: string
  readonly projectId: string
}

interface ReportEventEntry {
  readonly threadId: string
  readonly projectId: string
  readonly turnId: string
  readonly pendingId: string | null
  readonly followUpId: string | null
  readonly eventKind: ReportEventKind
  readonly version: number
  readonly sessionKey: string
  readonly turnKey: string
  readonly itemKey: string
  readonly reason: string | null
}

interface SessionStats extends SessionStatusResult {
  readonly pendingCount: number
  readonly backgroundCount: number
  readonly backgroundWaiting: boolean
  readonly backgroundStopping: boolean
  readonly queuedCount: number
  readonly heldCount: number
  readonly unconfirmedCount: number
}

interface SessionSettleStats extends SessionStats {
  readonly runningJobsCount: number
  readonly steeringCount: number
  readonly activeTurnStatuses: string[]
}

interface SettlePreviewItem {
  readonly sessionRef: string
  readonly threadId: string | null
  readonly projectId: string | null
  readonly projectRef: string | null
  readonly projectName: string | null
  readonly title: string | null
  readonly eligible: boolean
  readonly outcome: string
  readonly code: string
  readonly message: string
  readonly settledAt: string | null
  readonly fingerprint: string
  readonly status: DerivedSessionStatus
  readonly lastActivityAt: string | null
  readonly inactiveDays: number | null
}

interface SettlePreviewEntry {
  readonly scope: string
  readonly requestHash: string
  readonly sessionRefs: readonly string[]
  readonly rule: SettleRule
  readonly thresholdDays: number | null
  readonly retentionDays: number | null
  readonly createdAtMs: number
  readonly expiresAtMs: number
  readonly items: SettlePreviewItem[]
}

interface SettleCounts {
  readonly pending: number
  readonly background: number
  readonly backgroundWaiting: boolean
  readonly backgroundStopping: boolean
  readonly runningJobs: number
  readonly queued: number
  readonly steering: number
  readonly held: number
  readonly unconfirmed: number
}

interface ReadTurnMarker {
  readonly sessionKey: string
  readonly turnKey: string
  readonly eventKind: 'completed' | 'failed' | 'unknown' | 'needs_attention'
  readonly itemKeys?: string[]
}

interface ReadMessageItem {
  readonly role: string
  readonly turnRef: string | null
  readonly phase?: string
  readonly truncated?: true
  readonly text: string
}

const limits = DESKTOP.work.companion
const scheduledPrefix = DESKTOP.scheduledTasks.workInputPrefix + '%'
const NOT_SCHEDULED_SQL = 'AND NOT EXISTS(SELECT 1 FROM visibleTurn WHERE viewId=t.id AND inputId LIKE ?)'
const SETTLE_THREAD_SQL = 'UPDATE thread SET scheduleGeneration=scheduleGeneration+1,settledAt=?,updatedAt=?,unread=0 WHERE id=? AND settledAt IS NULL'
const UNSETTLE_THREAD_SQL = 'UPDATE thread SET settledAt=NULL,updatedAt=?,unread=0 WHERE id=? AND settledAt IS NOT NULL'
const SCHEDULED_SQL = 'SELECT 1 FROM visibleTurn WHERE viewId=? AND inputId LIKE ? LIMIT 1'
const PROJECT_BY_ID_SQL = 'SELECT id,name,path,device,inode,scratch FROM project WHERE id=?'
const PROJECT_LIST_SQL = 'SELECT id,name,path,device,inode,scratch,pinned FROM project ORDER BY pinned DESC,rowid ASC'
const PROJECT_SESSION_COUNTS_SQL = `SELECT t.projectId,count(*) count FROM thread t
  WHERE t.projectId IN (SELECT value FROM json_each(?)) AND t.turnId IS NOT NULL ${NOT_SCHEDULED_SQL} GROUP BY t.projectId`
const SESSION_SELECT_HEAD = `SELECT t.id,t.projectId,coalesce(t.instanceId,t.provider) provider,t.model,t.effort,
  t.title,t.updatedAt,t.settledAt,t.turnId,t.unread`
const SESSION_JOIN_TAIL = `p.name projectName,p.path projectPath,p.device projectDevice,p.inode projectInode,p.scratch projectScratch,
  c.id checkoutId,c.mode checkoutMode,c.branch checkoutBranch,c.isRemote checkoutRemote,
  c.startFromOrigin checkoutStartFromOrigin,c.path checkoutPath,c.device checkoutDevice,
  c.inode checkoutInode,c.cleaned checkoutCleaned
  FROM thread t
  JOIN project p ON p.id=t.projectId
  LEFT JOIN turn ON turn.id=t.turnId
  LEFT JOIN checkout c ON c.threadId=t.id`
const SESSION_ROW_SQL = `${SESSION_SELECT_HEAD},
  turn.id turnRowId,coalesce(turn.status,'idle') turnStatus,coalesce(turn.error,'') turnError,
  turn.startedAt turnStartedAt,turn.updatedAt turnUpdatedAt,
  ${SESSION_JOIN_TAIL}
  WHERE t.id=? AND t.projectId=?`
const SESSION_LIST_BASE_SQL = `${SESSION_SELECT_HEAD},coalesce(turn.status,'idle') turnStatus,
  ${SESSION_JOIN_TAIL}
  WHERE t.turnId IS NOT NULL
    AND (? IS NULL OR t.projectId=?)
    AND (? = 1 OR t.settledAt IS NULL)
    ${NOT_SCHEDULED_SQL}
  ORDER BY t.updatedAt DESC, t.rowid DESC`
const SESSION_LIST_PAGE_SQL = `${SESSION_LIST_BASE_SQL} LIMIT ? OFFSET ?`
const PRIOR_THREAD_SQL = `SELECT coalesce(instanceId,provider) provider,model,effort
  FROM thread WHERE projectId=? AND turnId IS NOT NULL
  ORDER BY updatedAt DESC,rowid DESC LIMIT 1`
const PENDING_COUNTS_BATCH_SQL = 'SELECT turnId,count(*) count FROM pending WHERE turnId IN (SELECT value FROM json_each(?)) GROUP BY turnId'
const FOLLOW_COUNTS_BATCH_SQL = `SELECT threadId,
  sum(CASE WHEN state='queued' THEN 1 ELSE 0 END) queued,
  sum(CASE WHEN state='held' THEN 1 ELSE 0 END) held,
  sum(CASE WHEN state='unconfirmed' THEN 1 ELSE 0 END) unconfirmed
  FROM followUp WHERE threadId IN (SELECT value FROM json_each(?)) GROUP BY threadId`
const SETTLE_PENDING_SQL = `SELECT count(*) count FROM pending
  WHERE turnId=? OR turnId IN (SELECT id FROM turn WHERE threadId=?)`
const SETTLE_FOLLOW_SQL = `SELECT
  sum(CASE WHEN state='queued' THEN 1 ELSE 0 END) queued,
  sum(CASE WHEN state='steering' THEN 1 ELSE 0 END) steering,
  sum(CASE WHEN state='held' THEN 1 ELSE 0 END) held,
  sum(CASE WHEN state='unconfirmed' THEN 1 ELSE 0 END) unconfirmed
  FROM followUp WHERE threadId=?`
const SETTLE_ACTIVE_TURNS_SQL = `SELECT DISTINCT status FROM turn WHERE threadId=? AND status IN ${locked}`
const PENDING_BODIES_SQL = 'SELECT body FROM pending WHERE turnId=? ORDER BY rowid'
const PENDING_IDS_SQL = 'SELECT id FROM pending WHERE turnId=?'
const TURN_MESSAGES_SQL = "SELECT m.seq,m.turnId,m.role,m.text,m.status,m.phase FROM visibleMessage m WHERE m.viewId=? AND m.turnId=? AND m.role IN ('user','assistant') ORDER BY m.seq ASC"
const OLDER_MESSAGES_SQL = `SELECT m.seq,m.turnId,m.role,m.text,m.status,m.phase
  FROM visibleMessage m
  WHERE m.viewId=? AND m.seq<? AND m.role IN ('user','assistant')
  ORDER BY m.seq DESC LIMIT ?`
const HAS_OLDER_MESSAGE_SQL = "SELECT 1 FROM visibleMessage WHERE viewId=? AND seq<? AND role IN ('user','assistant') LIMIT 1"
const ASSISTANT_TURN_SQL = "SELECT seq,turnId,role,text,status,phase FROM visibleMessage WHERE viewId=? AND turnId=? AND role='assistant' ORDER BY seq ASC"
const TURN_META_SQL = 'SELECT id,source,status FROM turn WHERE id=?'
const CREATE_DUP_FOLLOW_SQL = 'SELECT id FROM followUp WHERE id=?'
const CREATE_DUP_MSG_SQL = 'SELECT id FROM message WHERE id=?'
const CREATE_DUP_TURN_SQL = `SELECT t.id turnId,t.threadId,t.status turnStatus,t.source turnSource,h.projectId,h.title,h.provider,h.instanceId,
  p.name projectName,p.path projectPath,p.device projectDevice,p.inode projectInode,p.scratch projectScratch,
  (SELECT m.text FROM message m WHERE m.turnId=t.id AND m.role='user' ORDER BY m.seq LIMIT 1) userText,
  (SELECT count(*) FROM message m WHERE m.threadId=h.id AND m.role='user' AND m.turnId<>t.id) earlierUserCount
  FROM turn t JOIN thread h ON h.id=t.threadId JOIN project p ON p.id=h.projectId WHERE t.inputId=?`
const INSERT_THREAD_SQL = `INSERT INTO thread (id,projectId,provider,instanceId,model,effort,draft,updatedAt)
  VALUES (?,?,?,?,?,?,?,?)`
const SEND_DUP_FOLLOW_SQL = 'SELECT id,threadId,turnId,text,state,source FROM followUp WHERE id=?'
const SEND_DUP_TURN_SQL = `SELECT t.id turnId,t.threadId,t.status,t.source,
  (SELECT m.text FROM message m WHERE m.turnId=t.id AND m.role='user' ORDER BY m.seq LIMIT 1) userText
  FROM turn t WHERE t.inputId=?`
const SEND_DUP_MSG_SQL = 'SELECT m.threadId,m.turnId,m.text,m.role,t.source FROM message m LEFT JOIN turn t ON t.id=m.turnId WHERE m.id=?'
const RETENTION_DAYS_SQL = 'SELECT settledRetentionDays FROM settings'
const SETTLE_EXEC_BY_KEY_SQL = 'SELECT * FROM sessionSettleExecution WHERE executionKey=?'
const SETTLE_EXEC_BY_PREVIEW_SQL = 'SELECT executionKey FROM sessionSettleExecution WHERE previewId=?'
const INSERT_SETTLE_EXEC_SQL = `INSERT INTO sessionSettleExecution(
  executionKey,previewId,requestHash,actorKind,actorSessionId,actorEpoch,actorMessageId,actorItemId,
  rule,thresholdDays,retentionDays,executedAt,resultJson
) VALUES(?,?,?,'companion',?,?,?,?,?,?,?,?,?)`
const UPDATE_SETTLE_EXEC_JSON_SQL = 'UPDATE sessionSettleExecution SET resultJson=? WHERE executionKey=?'
const INSERT_SETTLE_AUDIT_SQL = `INSERT INTO sessionSettleAudit(
  id,executionKey,previewId,threadId,projectId,actorKind,actorSessionId,actorEpoch,actorMessageId,actorItemId,
  rule,thresholdDays,retentionDays,settledAt
) VALUES(?,?,?,?,?,'companion',?,?,?,?,?,?,?,?)`
const THREAD_SETTLED_AT_SQL = 'SELECT settledAt FROM thread WHERE id=?'
const REPORT_THREAD_BY_ID_SQL = 'SELECT id,projectId FROM thread WHERE id=?'
const REPORT_FOLLOW_CHECK_SQL = 'SELECT id,source,state FROM followUp WHERE id=? AND threadId=?'
const REPORT_TURN_CHECK_SQL = 'SELECT id,source,status FROM turn WHERE id=? AND threadId=?'
const REPORT_PENDING_CHECK_SQL = 'SELECT 1 FROM pending WHERE id=? AND turnId=?'
const SETTINGS_REVISION_SQL = 'SELECT revision FROM settings'
const REPORT_THREAD_READ_SQL = `SELECT t.id,t.projectId,t.title,t.turnId,coalesce(t.instanceId,t.provider) provider,
  p.name projectName,p.scratch projectScratch
  FROM thread t JOIN project p ON p.id=t.projectId
  WHERE t.id=? AND t.projectId=?`
const REPORT_FOLLOW_READ_SQL = 'SELECT id,text,state,source FROM followUp WHERE id=? AND threadId=?'
const REPORT_TURN_READ_SQL = 'SELECT id,status,error,source,coalesce(instanceId,provider) provider FROM turn WHERE id=? AND threadId=?'
const REPORT_PENDING_BODY_SQL = 'SELECT body FROM pending WHERE id=? AND turnId=?'
const REPORT_COMPLETED_FOLLOW_SQL = `SELECT
  sum(CASE WHEN state='queued' THEN 1 ELSE 0 END) queued,
  sum(CASE WHEN state='held' THEN 1 ELSE 0 END) held
  FROM followUp WHERE threadId=? AND source='companion'`
const REPORT_FAILED_HELD_SQL = "SELECT count(*) count FROM followUp WHERE threadId=? AND state='held' AND source='companion'"

const IDEMPOTENCY_CONFLICT_MSG = '此交办项已绑定其他会话或需求内容，请先查询核实，不要重复发送。'
const SCHEDULED_SESSION_MSG = '该会话请在工作台查看。'
const EMPTY_REPLY = Object.freeze({ hasFinalReply: false, replyText: '', replyTruncated: false })
const BUSY_FOLLOW_STATUSES: ReadonlySet<string> = new Set(['starting', 'running', 'waiting'])
const REPORT_EVENT_KINDS: ReadonlySet<string> = new Set(limits.reportEventKinds)
const DEFAULT_PROVIDER_IDS: readonly ProviderSettingItem[] = Object.freeze(
  Object.keys(providers).map(id => ({ id, driver: id, name: '', enabled: true })),
)

const str = (v: SQLOutputValue | undefined): string => typeof v === 'string' ? v : ''
const nullStr = (v: SQLOutputValue | undefined): string | null => typeof v === 'string' ? v : null
const num = (v: SQLOutputValue | undefined): number => Number(v ?? 0)
const nullNum = (v: SQLOutputValue | undefined): number | null => typeof v === 'number' ? v : null

function readProjectRow(row: SqlRow): CompanionProjectRow {
  return {
    id: str(row.id),
    name: str(row.name),
    path: str(row.path),
    device: str(row.device),
    inode: str(row.inode),
    scratch: num(row.scratch),
    ...(row.pinned !== undefined ? { pinned: num(row.pinned) } : {}),
  }
}

function readSessionRow(row: SqlRow): CompanionSessionRow {
  return {
    id: str(row.id),
    projectId: str(row.projectId),
    provider: str(row.provider),
    model: str(row.model),
    effort: str(row.effort),
    title: str(row.title),
    updatedAt: str(row.updatedAt),
    settledAt: nullStr(row.settledAt),
    turnId: nullStr(row.turnId),
    unread: num(row.unread),
    ...(row.turnRowId !== undefined ? { turnRowId: nullStr(row.turnRowId) } : {}),
    turnStatus: str(row.turnStatus),
    ...(row.turnError !== undefined ? { turnError: str(row.turnError) } : {}),
    ...(row.turnStartedAt !== undefined ? { turnStartedAt: nullStr(row.turnStartedAt) } : {}),
    ...(row.turnUpdatedAt !== undefined ? { turnUpdatedAt: nullStr(row.turnUpdatedAt) } : {}),
    projectName: str(row.projectName),
    projectPath: str(row.projectPath),
    projectDevice: str(row.projectDevice),
    projectInode: str(row.projectInode),
    projectScratch: num(row.projectScratch),
    checkoutId: nullStr(row.checkoutId),
    checkoutMode: nullStr(row.checkoutMode),
    checkoutBranch: nullStr(row.checkoutBranch),
    checkoutRemote: nullNum(row.checkoutRemote),
    checkoutStartFromOrigin: nullNum(row.checkoutStartFromOrigin),
    checkoutPath: nullStr(row.checkoutPath),
    checkoutDevice: nullStr(row.checkoutDevice),
    checkoutInode: nullStr(row.checkoutInode),
    checkoutCleaned: nullNum(row.checkoutCleaned),
  }
}

function readMessageRow(row: SqlRow): CompanionMessageRow {
  return {
    seq: num(row.seq),
    turnId: str(row.turnId),
    role: str(row.role),
    text: str(row.text),
    status: str(row.status),
    ...(typeof row.phase === 'string' ? { phase: row.phase } : {}),
  }
}

function errorCodeOf(error: unknown): string {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'REJECTED'
}

export function applyThreadSettle(db: WorkDatabase, threadId: string, settled: boolean, time: string = now()): boolean {
  return settled
    ? db.prepare(SETTLE_THREAD_SQL).run(time, time, threadId).changes === 1
    : db.prepare(UNSETTLE_THREAD_SQL).run(time, threadId).changes === 1
}

export function notifyThreadSettled(threadId: string, runner?: CompanionRunner | null, panel?: CompanionPanel | null): void {
  runner?.release?.(threadId)
  panel?.settled?.(threadId)
}

function fail(
  requestId: string,
  code: string,
  message: string,
  extra: { readonly type?: 'companionHandoffResult' | 'companionReportReadResult'; readonly status?: string } = {},
): CompanionErrorResult {
  return {
    type: extra.type || 'companionHandoffResult',
    requestId,
    ok: false,
    ...(extra.status ? { status: extra.status } : {}),
    error: { code, message },
  }
}

function ok<TData extends object, TMeta extends object>(
  requestId: string,
  data: TData,
  meta?: TMeta,
  type: 'companionHandoffResult' | 'companionReportReadResult' = 'companionHandoffResult',
): CompanionOkResult<TData, TMeta> {
  return {
    type,
    requestId,
    ok: true,
    data,
    ...(meta ? { meta } : {}),
  }
}

function rejectCode(code: string, message: string): never {
  reject(message, code)
}

function requireOk<T extends { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }>(
  result: T,
): Extract<T, { readonly ok: true }> {
  if (!result.ok) rejectCode(result.code, result.message)
  return result as Extract<T, { readonly ok: true }>
}

function projectOf(row: {
  readonly projectId: string
  readonly projectName: string
  readonly projectPath: string
  readonly projectDevice: string
  readonly projectInode: string
  readonly projectScratch: number
}): CompanionProjectRow {
  return {
    id: row.projectId,
    name: row.projectName,
    path: row.projectPath,
    device: row.projectDevice,
    inode: row.projectInode,
    scratch: row.projectScratch,
  }
}

function assertAllowedKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const keys = Object.keys(args)
  for (let i = 0; i < keys.length; i++) {
    if (!allowed.includes(keys[i]!)) rejectCode('INVALID_ARGUMENTS', '包含不支持的参数。')
  }
}

function scopeKey(origin: RequiredMessageOrigin): string {
  return origin.sessionId + ':' + origin.epoch + ':' + origin.messageId
}

/**
 * Restricted companion-only service backed directly by the single workbench store.
 * Never mounted on commands.js or WebView bridges.
 */
export function createCompanionHandoff({
  db, transaction, available, settings, inspect, runner, turns, push,
  enabled = () => false,
  reportEnabled = () => false,
  emitReport = () => {},
  isClosing = () => false,
  hasRunningJobs = () => false,
  panel = null,
}: CompanionHandoffOptions): CompanionHandoffService {
  // Opaque refs live only in memory, scoped to one owner message turn (session+epoch+messageId).
  let activeScope = ''
  const reportSecret = randomBytes(32)
  const reportEvents = new Map<string, ReportEventEntry>()
  const projectRefs = new Map<string, ProjectRefEntry>()
  const projectById = new Map<string, ProjectRefEntry & { readonly ref: string }>()
  const sessionRefs = new Map<string, SessionRefEntry>()
  const sessionById = new Map<string, SessionRefEntry & { readonly ref: string }>()
  const turnRefs = new Map<string, TurnRefEntry>()
  const turnById = new Map<string, TurnRefEntry & { readonly ref: string }>()
  const settlePreviews = new Map<string, SettlePreviewEntry>()
  // Statements are prepared lazily so callers with disabled handoff and stub db never fail.
  const stmtCache = new Map<string, WorkStatement>()

  function stmt(sql: string): WorkStatement {
    let cached = stmtCache.get(sql)
    if (!cached) {
      cached = db.prepare(sql)
      stmtCache.set(sql, cached)
    }
    return cached
  }

  const sessionKeyOf = (threadId: string) => deriveOpaqueReportKey(reportSecret, 'sk', threadId)
  const turnKeyOf = (turnId: string) => deriveOpaqueReportKey(reportSecret, 'tk', turnId)
  const itemKeyOf = (id: string) => deriveOpaqueReportKey(reportSecret, 'ik', id)

  function clearReports(): void {
    reportEvents.clear()
  }

  function clearRefs(): void {
    projectRefs.clear()
    projectById.clear()
    sessionRefs.clear()
    sessionById.clear()
    turnRefs.clear()
    turnById.clear()
    settlePreviews.clear()
  }

  function ensureScope(origin: RequiredMessageOrigin): void {
    const key = scopeKey(origin)
    if (key !== activeScope) {
      clearRefs()
      activeScope = key
    }
  }

  function trimMap<TEntry>(
    forward: Map<string, TEntry>,
    reverse: Map<string, TEntry & { readonly ref: string }>,
    reverseKey: (value: TEntry) => string,
  ): void {
    while (forward.size > limits.maxRefs) {
      const oldest = forward.keys().next().value
      if (oldest === undefined) break
      const value = forward.get(oldest)!
      forward.delete(oldest)
      const rev = reverseKey(value)
      if (reverse.get(rev)?.ref === oldest) reverse.delete(rev)
    }
  }

  function issueRef<TEntry>(
    forward: Map<string, TEntry>,
    reverse: Map<string, TEntry & { readonly ref: string }>,
    prefix: 'p_' | 's_' | 't_',
    keyOf: (entry: TEntry) => string,
    entry: TEntry,
    same: (existing: TEntry & { readonly ref: string }) => boolean,
  ): string {
    const key = keyOf(entry)
    const existing = reverse.get(key)
    if (existing && same(existing)) {
      forward.delete(existing.ref)
      forward.set(existing.ref, entry)
      return existing.ref
    }
    if (existing) forward.delete(existing.ref)
    const ref = prefix + randomBytes(8).toString('hex')
    forward.set(ref, entry)
    reverse.set(key, { ref, ...entry })
    trimMap(forward, reverse, keyOf)
    return ref
  }

  const issueProjectRef = (projectId: string, fingerprint: string) => issueRef(
    projectRefs, projectById, 'p_', entry => entry.projectId, { projectId, fingerprint },
    entry => entry.fingerprint === fingerprint,
  )
  const issueSessionRef = (threadId: string, projectId: string, fingerprint: string) => issueRef(
    sessionRefs, sessionById, 's_', entry => entry.threadId, { threadId, projectId, fingerprint },
    entry => entry.projectId === projectId && entry.fingerprint === fingerprint,
  )
  const issueTurnRef = (turnId: string | null, threadId: string, projectId: string): string | null => turnId ? issueRef(
    turnRefs, turnById, 't_', entry => entry.turnId, { turnId, threadId, projectId },
    entry => entry.threadId === threadId && entry.projectId === projectId,
  ) : null

  function resolveProjectRef(ref: unknown): ProjectRefEntry {
    if (!isOpaqueRef(ref, 'p_')) rejectCode('INVALID_REF', '项目引用无效，请先调用 work_project_list 获取。')
    const entry = projectRefs.get(ref)
    if (!entry) rejectCode('STALE_TARGET', '项目引用已失效（跨轮或已更新），请重新调用 work_project_list。')
    return entry
  }

  // 会话名也可能由定时输入自动生成。旧引用、分叉历史和迟到的汇报均需重查。
  const scheduled = (id: string): boolean => Boolean(stmt(SCHEDULED_SQL).get(id, scheduledPrefix))

  function resolveSessionRef(ref: unknown): SessionRefEntry {
    if (!isOpaqueRef(ref, 's_')) rejectCode('INVALID_REF', '会话引用无效，请先调用 work_session_list 获取。')
    const entry = sessionRefs.get(ref)
    if (entry && scheduled(entry.threadId)) rejectCode('STALE_TARGET', SCHEDULED_SESSION_MSG)
    if (!entry) rejectCode('STALE_TARGET', '会话引用已失效（跨轮或已更新），请重新调用 work_session_list。')
    return entry
  }

  function resolveTurnRef(ref: unknown, expectedThreadId: string, expectedProjectId: string): string {
    if (!isOpaqueRef(ref, 't_')) rejectCode('INVALID_REF', '轮次引用无效。')
    const entry = turnRefs.get(ref)
    if (!entry || entry.threadId !== expectedThreadId || entry.projectId !== expectedProjectId) {
      rejectCode('STALE_TARGET', '轮次引用已失效或不属于该会话。')
    }
    return entry.turnId
  }

  function readProviderSettings(): readonly ProviderSettingItem[] {
    return settings ? settings.handle({ action: 'read' }) : DEFAULT_PROVIDER_IDS
  }

  function listProjectCandidates(projectId: string, providerItems: readonly ProviderSettingItem[] = readProviderSettings()) {
    return providerItems.map(item => {
      const driver = item.driver || driverOf(item.id)
      const pluginEnabled = runner.agentEnabled ? Boolean(runner.agentEnabled(driver)) : true
      const info = pluginEnabled ? inspect(item.id, projectId) : { available: false }
      return {
        id: item.id,
        driver,
        name: info?.name || item.name || '',
        label: providerDisplayLabel(item.id, info?.name ? info : item),
        enabled: item.enabled !== false && info?.enabled !== false,
        pluginEnabled,
        available: Boolean(info?.available),
        models: info?.models,
      }
    })
  }

  function priorThreadForProject(projectId: string): PriorThreadHint | null {
    const row = stmt(PRIOR_THREAD_SQL).get(projectId)
    return row ? { provider: nullStr(row.provider), model: nullStr(row.model), effort: nullStr(row.effort) } : null
  }

  function loadProjectState(projectRow: CompanionProjectRow, providerItems?: readonly ProviderSettingItem[]): ProjectState {
    const isAvailable = available(projectRow)
    const selection: ProjectSelectionState = isAvailable
      ? selectProjectProvider({ candidates: listProjectCandidates(projectRow.id, providerItems), priorThread: priorThreadForProject(projectRow.id) })
      : { ok: false, code: 'PROJECT_UNAVAILABLE', status: 'unavailable', message: '目标项目不可用，未创建会话。' }
    return {
      project: projectRow,
      isAvailable,
      selection,
      fingerprint: projectFingerprint(projectRow, selection),
    }
  }

  function loadSessionRow(threadId: string, projectId: string): CompanionSessionRow | null {
    const row = stmt(SESSION_ROW_SQL).get(threadId, projectId)
    return row ? readSessionRow(row) : null
  }

  function projectNameOf(row: { readonly name: string; readonly scratch: number }): string {
    return row.scratch ? '无项目' : redactCompanionText(row.name, limits.maxTitleChars).text || '未命名项目'
  }

  function sessionTitleOf(row: { readonly title?: string }): string {
    return redactCompanionText(row.title || '新会话', limits.maxTitleChars).text || '新会话'
  }

  function projectList(args: Record<string, unknown>) {
    assertAllowedKeys(args, ['query', 'cursor', 'limit'])
    const q = requireOk(normalizeQuery(args.query, limits))
    const lim = requireOk(normalizeLimit(args.limit, limits.pageSize, limits.maxPageSize))
    const cur = requireOk(decodeCursor(args.cursor, limits.maxCursorChars))
    const offset = cur.cursor ? cur.cursor.offset : 0
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) rejectCode('INVALID_CURSOR', '分页游标无效。')

    const needle = q.query.toLowerCase()
    const allRows = stmt(PROJECT_LIST_SQL).all()
    const matched: { readonly row: CompanionProjectRow; readonly name: string }[] = []
    for (let i = 0; i < allRows.length; i++) {
      const row = readProjectRow(allRows[i]!)
      const name = projectNameOf(row)
      if (!needle || name.toLowerCase().includes(needle)) matched.push({ row, name })
    }

    const page = matched.slice(offset, offset + lim.limit)
    const nextOffset = offset + page.length
    const sessionCounts = new Map<string, number>()
    if (page.length) {
      const countRows = stmt(PROJECT_SESSION_COUNTS_SQL).all(JSON.stringify(page.map(item => item.row.id)), scheduledPrefix)
      for (let i = 0; i < countRows.length; i++) {
        sessionCounts.set(str(countRows[i]!.projectId), num(countRows[i]!.count))
      }
    }
    const providerItems = page.length ? readProviderSettings() : undefined
    const projects = page.map(({ row, name }) => {
      const state = loadProjectState(row, providerItems)
      return {
        projectRef: issueProjectRef(row.id, state.fingerprint),
        name,
        scratch: Boolean(row.scratch),
        pinned: Boolean(row.pinned),
        available: state.isAvailable,
        providerStatus: state.selection.status,
        sessionCount: sessionCounts.get(row.id) ?? 0,
      }
    })
    return {
      projects,
      nextCursor: nextOffset < matched.length ? encodeCursor({ v: limits.version, k: 'p', offset: nextOffset }) : null,
    }
  }

  function readBackground(threadId: string) {
    const bg = turns.background(threadId)
    return {
      backgroundCount: Array.isArray(bg.background) ? bg.background.length : 0,
      backgroundWaiting: bg.backgroundWaiting === true,
      backgroundStopping: bg.backgroundStopping === true,
    }
  }

  function sessionStatsBatch(rows: readonly CompanionSessionRow[]): SessionStats[] {
    if (!rows.length) return []
    const pendingCounts = new Map<string, number>()
    const followCounts = new Map<string, { readonly queued: number; readonly held: number; readonly unconfirmed: number }>()
    const turnIdSet = new Set<string>()
    const threadIdSet = new Set<string>()
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      if (row.turnId) turnIdSet.add(row.turnId)
      threadIdSet.add(row.id)
    }
    if (turnIdSet.size) {
      const pendingRows = stmt(PENDING_COUNTS_BATCH_SQL).all(JSON.stringify([...turnIdSet]))
      for (let i = 0; i < pendingRows.length; i++) {
        pendingCounts.set(str(pendingRows[i]!.turnId), num(pendingRows[i]!.count))
      }
    }
    if (threadIdSet.size) {
      const followRows = stmt(FOLLOW_COUNTS_BATCH_SQL).all(JSON.stringify([...threadIdSet]))
      for (let i = 0; i < followRows.length; i++) {
        const item = followRows[i]!
        followCounts.set(str(item.threadId), {
          queued: num(item.queued),
          held: num(item.held),
          unconfirmed: num(item.unconfirmed),
        })
      }
    }
    return rows.map(row => {
      const pendingCount = row.turnId ? (pendingCounts.get(row.turnId) ?? 0) : 0
      const follow = followCounts.get(row.id)
      const bg = readBackground(row.id)
      return {
        pendingCount,
        ...bg,
        queuedCount: follow?.queued ?? 0,
        heldCount: follow?.held ?? 0,
        unconfirmedCount: follow?.unconfirmed ?? 0,
        ...deriveSessionStatus({ turnStatus: row.turnStatus, pendingCount, ...bg }),
      }
    })
  }

  // Dedicated full-thread admission stats used exclusively by session settle preview/execute,
  // avoiding extra SQL and panel job probes on existing session_list / session_read paths.
  function sessionSettleStats(row: CompanionSessionRow): SessionSettleStats {
    const pendingCount = num(stmt(SETTLE_PENDING_SQL).get(row.turnId || '', row.id)?.count)
    const followCounts = stmt(SETTLE_FOLLOW_SQL).get(row.id)
    const activeTurnStatuses = stmt(SETTLE_ACTIVE_TURNS_SQL).all(row.id).map(item => str(item.status))
    const runningJobsCount = hasRunningJobs(row.id) ? 1 : 0
    const bg = readBackground(row.id)
    return {
      pendingCount,
      ...bg,
      runningJobsCount,
      queuedCount: num(followCounts?.queued),
      steeringCount: num(followCounts?.steering),
      heldCount: num(followCounts?.held),
      unconfirmedCount: num(followCounts?.unconfirmed),
      activeTurnStatuses,
      ...deriveSessionStatus({ turnStatus: row.turnStatus, pendingCount, ...bg }),
    }
  }

  function sessionList(args: Record<string, unknown>) {
    assertAllowedKeys(args, ['projectRef', 'query', 'status', 'includeSettled', 'cursor', 'limit'])
    const projectId = args.projectRef !== undefined ? resolveProjectRef(args.projectRef).projectId : null
    const q = requireOk(normalizeQuery(args.query, limits))
    const st = requireOk(normalizeStatusFilter(args.status))
    const lim = requireOk(normalizeLimit(args.limit, limits.pageSize, limits.maxPageSize))
    const cur = requireOk(decodeCursor(args.cursor, limits.maxCursorChars))
    if (args.includeSettled !== undefined && typeof args.includeSettled !== 'boolean') {
      rejectCode('INVALID_ARGUMENTS', 'includeSettled 必须是布尔值。')
    }
    const includeSettled = args.includeSettled !== false
    const offset = cur.cursor ? cur.cursor.offset : 0
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) rejectCode('INVALID_CURSOR', '分页游标无效。')

    const needle = q.query.toLowerCase()
    const sqlPage = st.status === 'all' && !needle
    const rawRows = sqlPage
      ? stmt(SESSION_LIST_PAGE_SQL).all(projectId, projectId, includeSettled ? 1 : 0, scheduledPrefix, lim.limit + 1, offset)
      : stmt(SESSION_LIST_BASE_SQL).all(projectId, projectId, includeSettled ? 1 : 0, scheduledPrefix)

    const matched: { readonly row: CompanionSessionRow; readonly projectName: string; readonly title: string }[] = []
    for (let i = 0; i < rawRows.length; i++) {
      const row = readSessionRow(rawRows[i]!)
      const projectName = projectNameOf({ name: row.projectName, scratch: row.projectScratch })
      const title = sessionTitleOf(row)
      if (needle && !title.toLowerCase().includes(needle) && !projectName.toLowerCase().includes(needle)) continue
      matched.push({ row, projectName, title })
    }
    let page: { readonly row: CompanionSessionRow; readonly projectName: string; readonly title: string; readonly stats?: SessionStats }[]
    let hasMore: boolean
    if (st.status !== 'all') {
      const allStats = sessionStatsBatch(matched.map(item => item.row))
      const filtered = matched.flatMap((item, i) =>
        matchesStatusFilter(allStats[i]!.status, st.status) ? [{ ...item, stats: allStats[i]! }] : [])
      page = filtered.slice(offset, offset + lim.limit)
      hasMore = offset + page.length < filtered.length
    } else {
      const start = sqlPage ? 0 : offset
      const sliced = matched.slice(start, start + lim.limit)
      hasMore = start + sliced.length < matched.length
      const stats = sessionStatsBatch(sliced.map(item => item.row))
      page = sliced.map((item, i) => ({ ...item, stats: stats[i]! }))
    }
    const nextOffset = offset + page.length
    const projectStates = new Map<string, string>()
    const inspectCache = new Map<string, ProviderInspectInfo | null | undefined>()
    const getProjectFp = (row: CompanionSessionRow): string => {
      let fp = projectStates.get(row.projectId)
      if (fp === undefined) {
        fp = loadProjectState(projectOf(row)).fingerprint
        projectStates.set(row.projectId, fp)
      }
      return fp
    }
    const getInspectInfo = (provider: string, projId: string): ProviderInspectInfo | null | undefined => {
      const key = provider + '\0' + projId
      if (!inspectCache.has(key)) inspectCache.set(key, inspect(provider, projId))
      return inspectCache.get(key)
    }
    const sessions = page.map(({ row, projectName, title, stats }) => {
      const s = stats!
      const info = getInspectInfo(row.provider, row.projectId)
      return {
        sessionRef: issueSessionRef(row.id, row.projectId, sessionFingerprint(row)),
        projectRef: issueProjectRef(row.projectId, getProjectFp(row)),
        projectName,
        title,
        status: s.status,
        updatedAt: row.updatedAt,
        settled: row.settledAt !== null,
        hasUnread: Boolean(row.unread),
        pendingCount: s.pendingCount,
        backgroundWaiting: s.backgroundWaiting,
        backgroundCount: s.backgroundCount,
        queuedCount: s.queuedCount,
        heldCount: s.heldCount,
        unconfirmedCount: s.unconfirmedCount,
        providerLabel: providerDisplayLabel(row.provider, info),
        isCurrentTurnActive: s.isActive,
      }
    })
    return {
      untrustedData: true,
      sessions,
      nextCursor: hasMore ? encodeCursor({ v: limits.version, k: 's', offset: nextOffset }) : null,
    }
  }

  function sessionRead(args: Record<string, unknown>) {
    assertAllowedKeys(args, ['sessionRef', 'turnRef', 'cursor', 'limit'])
    const ref = resolveSessionRef(args.sessionRef)
    const lim = requireOk(normalizeLimit(args.limit, limits.maxReadMessages, limits.maxReadLimit))
    const cur = requireOk(decodeCursor(args.cursor, limits.maxCursorChars))
    const beforeSeq = cur.cursor ? cur.cursor.beforeSeq : Number.MAX_SAFE_INTEGER
    if (typeof beforeSeq !== 'number' || !Number.isSafeInteger(beforeSeq) || beforeSeq < 1) {
      rejectCode('INVALID_CURSOR', '分页游标无效。')
    }

    const row = loadSessionRow(ref.threadId, ref.projectId)
    if (!row) rejectCode('STALE_TARGET', '会话已不存在或已变更，请重新查询。')
    const currentSessionFp = sessionFingerprint(row)
    if (currentSessionFp !== ref.fingerprint) {
      rejectCode('STALE_TARGET', '会话的项目、执行器配置或工作区已变更，请重新调用 work_session_list 核实。')
    }

    const targetTurnId = args.turnRef !== undefined ? resolveTurnRef(args.turnRef, row.id, row.projectId) : null
    const [stats] = sessionStatsBatch([row])
    const resolvedStats = stats!
    const pendingBodies = row.turnId
      ? stmt(PENDING_BODIES_SQL).all(row.turnId).map(item => str(item.body))
      : []
    const pending = extractPendingSummary(pendingBodies)

    // Always compute latestTurn metadata independently of historical turnRef or pagination cursor.
    const latestTurnRows = row.turnId ? stmt(TURN_MESSAGES_SQL).all(row.id, row.turnId).map(readMessageRow) : []
    const latestTurnSummary = selectTurnReplies(mergeVisibleMessages(latestTurnRows))

    // Read only public user/assistant rows. Never touch step/diff/visual/agent/system/draft/approvals.
    const fetchLimit = (lim.limit + 4) * 3
    const rawRows = targetTurnId
      ? stmt(TURN_MESSAGES_SQL).all(row.id, targetTurnId).map(readMessageRow)
      : stmt(OLDER_MESSAGES_SQL).all(row.id, beforeSeq, fetchLimit).map(readMessageRow).reverse()

    const hasOlderInDb = !targetTurnId && rawRows.length === fetchLimit && Boolean(
      stmt(HAS_OLDER_MESSAGE_SQL).get(row.id, rawRows[0]!.seq),
    )
    const merged = mergeVisibleMessages(rawRows)
    const chosen = targetTurnId
      ? selectTurnReplies(merged).selected
      : merged.filter(item => item.role === 'user' || item.body.trim())
    const pageRows = targetTurnId ? chosen : chosen.slice(-lim.limit)
    const hasOlderSelected = !targetTurnId && (chosen.length > pageRows.length || hasOlderInDb)

    let remaining = limits.maxReadTotalChars
    let truncated = false
    let budgetExhausted = false
    const messages: ReadMessageItem[] = []
    const returnedSeqs: number[] = []
    for (let i = pageRows.length - 1; i >= 0; i--) {
      const item = pageRows[i]!
      if (remaining <= 0) {
        truncated = true
        budgetExhausted = true
        break
      }
      const rawText = item.role === 'user' ? publicUserText(item.body) : item.body
      const budget = Math.min(limits.maxReadMessageChars, remaining)
      const cleaned = redactCompanionText(rawText, budget)
      if (!cleaned.text.trim()) continue
      remaining -= cleaned.text.length
      if (cleaned.truncated) truncated = true
      returnedSeqs.push(item.seq)
      messages.push({
        role: item.role,
        turnRef: issueTurnRef(item.turnId, row.id, row.projectId),
        ...(item.phase ? { phase: item.phase } : {}),
        ...(cleaned.truncated ? { truncated: true } : {}),
        text: cleaned.text,
      })
    }
    messages.reverse()

    // Track companion-sourced terminal/pending turns returned to the owner query
    // so the host can suppress duplicate proactive reports after a visible reply.
    const readTurns: ReadTurnMarker[] = []
    const seenReadTurnIds = new Set<string>()
    const returnedSeqSet = new Set(returnedSeqs)
    const recordReadTurn = (turnId: string): void => {
      if (!turnId || seenReadTurnIds.has(turnId)) return
      seenReadTurnIds.add(turnId)
      const turnRow = stmt(TURN_META_SQL).get(turnId)
      if (!turnRow || !isReportEligibleSource(turnRow.source)) return
      const turnStatus = str(turnRow.status)
      const sKey = sessionKeyOf(row.id)
      const tKey = turnKeyOf(turnId)
      if (turnStatus === 'completed' || (turnStatus === 'background' && !resolvedStats.backgroundWaiting)) {
        const mergedAssistants = mergeVisibleMessages(stmt(ASSISTANT_TURN_SQL).all(row.id, turnId).map(readMessageRow))
        const turnChosen = selectTurnReplies(mergedAssistants)
        const finalMsg = turnChosen.hasFinalReply ? turnChosen.selected.findLast(item => item.role === 'assistant') : undefined
        const included = finalMsg
          ? returnedSeqSet.has(finalMsg.seq) || messages.some(m => m.role === 'assistant' && m.phase === 'final_answer' && m.turnRef === turnById.get(turnId)?.ref)
          : targetTurnId === turnId
        if (included) readTurns.push({ sessionKey: sKey, turnKey: tKey, eventKind: 'completed' })
      } else if (turnStatus === 'failed' || turnStatus === 'unknown') {
        readTurns.push({ sessionKey: sKey, turnKey: tKey, eventKind: turnStatus })
      } else if (turnStatus === 'waiting' && turnId === row.turnId) {
        const pendingIds = stmt(PENDING_IDS_SQL).all(turnId).map(item => itemKeyOf(str(item.id)))
        if (pendingIds.length) readTurns.push({ sessionKey: sKey, turnKey: tKey, eventKind: 'needs_attention', itemKeys: pendingIds })
      }
    }
    if (row.turnId) recordReadTurn(row.turnId)
    for (let i = 0; i < pageRows.length; i++) {
      const item = pageRows[i]!
      if (returnedSeqSet.has(item.seq)) recordReadTurn(item.turnId)
    }

    const info = inspect(row.provider, row.projectId)
    const errorText = row.turnError ? redactCompanionText(row.turnError, limits.maxErrorChars).text : ''
    const oldestReturnedSeq = returnedSeqs.length ? returnedSeqs[returnedSeqs.length - 1]! : null
    const fallbackSeq = hasOlderSelected && pageRows.length ? pageRows[0]!.seq : null
    const cursorSeq = oldestReturnedSeq !== null ? oldestReturnedSeq : fallbackSeq
    const hasMore = !targetTurnId && (budgetExhausted || hasOlderSelected)
    const nextCursor = hasMore && cursorSeq !== null && Number.isSafeInteger(cursorSeq) && cursorSeq < beforeSeq
      ? encodeCursor({ v: limits.version, k: 'm', beforeSeq: cursorSeq })
      : null
    const currentProjectFp = loadProjectState(projectOf(row)).fingerprint

    const data = {
      untrustedData: true,
      sessionRef: issueSessionRef(row.id, row.projectId, currentSessionFp),
      projectRef: issueProjectRef(row.projectId, currentProjectFp),
      projectName: projectNameOf({ name: row.projectName, scratch: row.projectScratch }),
      title: sessionTitleOf(row),
      status: resolvedStats.status,
      settled: row.settledAt !== null,
      hasUnread: Boolean(row.unread),
      updatedAt: row.updatedAt,
      providerLabel: providerDisplayLabel(row.provider, info),
      latestTurn: row.turnId ? {
        turnRef: issueTurnRef(row.turnId, row.id, row.projectId),
        status: resolvedStats.status,
        startedAt: row.turnStartedAt || null,
        updatedAt: row.turnUpdatedAt || row.updatedAt,
        ...(errorText ? { error: errorText } : {}),
        hasFinalReply: latestTurnSummary.hasFinalReply,
      } : null,
      pending,
      background: {
        activeCount: resolvedStats.backgroundCount,
        waitingCount: resolvedStats.backgroundWaiting ? 1 : 0,
        stopping: resolvedStats.backgroundStopping,
      },
      followUps: {
        queuedCount: resolvedStats.queuedCount,
        heldCount: resolvedStats.heldCount,
        unconfirmedCount: resolvedStats.unconfirmedCount,
        ...(resolvedStats.heldCount > 0 ? { note: '有排队消息因前轮未完成而被挂起，未自动送达执行器。' } : {}),
      },
      messages,
      nextCursor,
      truncated,
    }
    return { data, meta: readTurns.length ? { readTurns } : undefined }
  }

  function handoffReceipt({
    outcome, duplicate, threadId, projectId, sessionFp, projectFp,
    projectName, title, turnId, status, extra,
  }: {
    readonly outcome: string
    readonly duplicate: boolean
    readonly threadId: string
    readonly projectId: string
    readonly sessionFp: string
    readonly projectFp: string
    readonly projectName: string
    readonly title: string
    readonly turnId: string | null
    readonly status: string
    readonly extra?: { readonly providerLabel?: string; readonly waitingForUser?: true; readonly note?: string }
  }) {
    return {
      outcome,
      duplicate,
      sessionRef: issueSessionRef(threadId, projectId, sessionFp),
      projectRef: issueProjectRef(projectId, projectFp),
      projectName,
      title,
      turnRef: issueTurnRef(turnId, threadId, projectId),
      status,
      ...extra,
    }
  }

  function lookupCreateDuplicate(inputId: string, projectId: string, text: string) {
    if (stmt(CREATE_DUP_FOLLOW_SQL).get(inputId)) {
      rejectCode('IDEMPOTENCY_CONFLICT', '此交办项已用于现有会话追加，不能改作新建。')
    }
    if (stmt(CREATE_DUP_MSG_SQL).get(inputId)) {
      rejectCode('IDEMPOTENCY_CONFLICT', '此交办项已用于现有会话追加，不能改作新建。')
    }
    const prior = stmt(CREATE_DUP_TURN_SQL).get(inputId)
    if (!prior) return null
    if (!isReportEligibleSource(prior.turnSource) || num(prior.earlierUserCount) > 0 ||
        str(prior.projectId) !== projectId || str(prior.userText) !== text) {
      rejectCode('IDEMPOTENCY_CONFLICT', '此交办项已绑定其他目标或需求内容，请先查询核实，不要重复发送。')
    }
    const priorThreadId = str(prior.threadId)
    const priorProjectId = str(prior.projectId)
    const provider = nullStr(prior.instanceId) || str(prior.provider)
    const info = inspect(provider, projectId)
    const sessionRow = loadSessionRow(priorThreadId, priorProjectId)
    const project: CompanionProjectRow = {
      id: priorProjectId,
      name: str(prior.projectName),
      path: str(prior.projectPath),
      device: str(prior.projectDevice),
      inode: str(prior.projectInode),
      scratch: num(prior.projectScratch),
    }
    return handoffReceipt({
      outcome: 'accepted',
      duplicate: true,
      threadId: priorThreadId,
      projectId: priorProjectId,
      sessionFp: sessionRow ? sessionFingerprint(sessionRow) : '',
      projectFp: loadProjectState(project).fingerprint,
      projectName: projectNameOf(project),
      title: sessionTitleOf({ title: str(prior.title) }),
      turnId: str(prior.turnId),
      status: deriveSessionStatus({ turnStatus: str(prior.turnStatus) }).status,
      extra: { providerLabel: providerDisplayLabel(provider, info) },
    })
  }

  function insertThread(projectId: string, picked: ProjectSelectionState): string {
    if (!picked.ok) rejectCode(picked.code, picked.message)
    const threadId = randomUUID()
    stmt(INSERT_THREAD_SQL).run(
      threadId, projectId, driverOf(picked.provider), picked.provider.includes('.') ? picked.provider : null,
      picked.model, picked.effort, '', now(),
    )
    return threadId
  }

  // 代建只在主人当前轮次内将临时引用解析为稳定 ID，不向聊天工具返回它们。
  function scopedTarget({
    origin,
    projectRef,
    sessionRef,
  }: {
    readonly origin: RequiredMessageOrigin
    readonly projectRef: unknown
    readonly sessionRef?: unknown
  }) {
    if (!enabled() || scopeKey(origin) !== activeScope) rejectCode('DISABLED', '当前轮次没有工作台授权')
    const ref = resolveProjectRef(projectRef)
    const projectRaw = stmt(PROJECT_BY_ID_SQL).get(ref.projectId)
    if (!projectRaw || loadProjectState(readProjectRow(projectRaw)).fingerprint !== ref.fingerprint) {
      rejectCode('INVALID_TARGET', '请重新核实项目')
    }
    const selected = sessionRef === undefined ? null : resolveSessionRef(sessionRef)
    if (selected) {
      const row = loadSessionRow(selected.threadId, ref.projectId)
      if (!row || selected.projectId !== ref.projectId || sessionFingerprint(row) !== selected.fingerprint) {
        rejectCode('INVALID_TARGET', '请重新核实会话')
      }
    }
    return { projectId: ref.projectId, threadId: selected?.threadId ?? null }
  }

  function sessionCreate(args: Record<string, unknown>, origin: RequiredMessageOrigin) {
    assertAllowedKeys(args, ['projectRef', 'text'])
    const ref = resolveProjectRef(args.projectRef)
    const text = requireOk(normalizePlainWorkText(args.text, limits)).text
    const inputId = deriveHandoffInputId({ origin })

    let afterCommit: (() => void) | undefined
    const result = transaction(() => {
      const duplicate = lookupCreateDuplicate(inputId, ref.projectId, text)
      if (duplicate) return duplicate
      const projectRaw = stmt(PROJECT_BY_ID_SQL).get(ref.projectId)
      if (!projectRaw) rejectCode('STALE_TARGET', '项目已不存在或已变更，请重新调用 work_project_list。')
      const project = readProjectRow(projectRaw)
      const state = loadProjectState(project)
      if (state.fingerprint !== ref.fingerprint) {
        rejectCode('STALE_TARGET', '项目目录或执行器配置已变更，请重新调用 work_project_list 核实。')
      }
      if (!state.isAvailable) rejectCode('PROJECT_UNAVAILABLE', '目标项目不可用，未创建会话。')
      const picked = state.selection
      if (!picked.ok) rejectCode(picked.code, picked.message)
      const threadId = insertThread(ref.projectId, picked)
      const started = turns.start({ threadId, inputId, draft: text }, true, undefined, 'companion')
      afterCommit = started.afterCommit
      const createdRow = loadSessionRow(threadId, ref.projectId)
      return handoffReceipt({
        outcome: 'accepted',
        duplicate: false,
        threadId,
        projectId: ref.projectId,
        sessionFp: createdRow ? sessionFingerprint(createdRow) : '',
        projectFp: loadProjectState(project).fingerprint,
        projectName: projectNameOf(project),
        title: sessionTitleOf(createdRow || { title: '' }),
        turnId: started.turnId,
        status: 'starting',
        extra: { providerLabel: picked.label },
      })
    })
    if (afterCommit) {
      afterCommit()
      push()
    }
    return result
  }

  function lookupSendDuplicate(inputId: string, threadId: string, text: string) {
    const queued = stmt(SEND_DUP_FOLLOW_SQL).get(inputId)
    if (queued) {
      if (!isReportEligibleSource(queued.source) || str(queued.threadId) !== threadId || str(queued.text) !== text) {
        rejectCode('IDEMPOTENCY_CONFLICT', IDEMPOTENCY_CONFLICT_MSG)
      }
      const state = str(queued.state)
      const outcome = state === 'held' ? 'held' : state === 'unconfirmed' ? 'unconfirmed' : 'queued'
      return { outcome, duplicate: true as const, turnId: nullStr(queued.turnId), turnStatus: undefined }
    }
    const turn = stmt(SEND_DUP_TURN_SQL).get(inputId)
    if (turn) {
      if (!isReportEligibleSource(turn.source) || str(turn.threadId) !== threadId || str(turn.userText) !== text) {
        rejectCode('IDEMPOTENCY_CONFLICT', IDEMPOTENCY_CONFLICT_MSG)
      }
      return { outcome: 'accepted', duplicate: true as const, turnId: str(turn.turnId), turnStatus: str(turn.status) }
    }
    const msg = stmt(SEND_DUP_MSG_SQL).get(inputId)
    if (msg) {
      if (str(msg.role) !== 'user' || !isReportEligibleSource(msg.source) || str(msg.threadId) !== threadId || str(msg.text) !== text) {
        rejectCode('IDEMPOTENCY_CONFLICT', IDEMPOTENCY_CONFLICT_MSG)
      }
      return { outcome: 'accepted', duplicate: true as const, turnId: str(msg.turnId), turnStatus: undefined }
    }
    return null
  }

  function sessionSend(args: Record<string, unknown>, origin: RequiredMessageOrigin) {
    assertAllowedKeys(args, ['sessionRef', 'text'])
    const ref = resolveSessionRef(args.sessionRef)
    const text = requireOk(normalizePlainWorkText(args.text, limits)).text
    const inputId = deriveHandoffInputId({ origin })

    let afterCommit: (() => void) | undefined
    const result = transaction(() => {
      const thread = loadSessionRow(ref.threadId, ref.projectId)
      if (!thread) rejectCode('STALE_TARGET', '会话已不存在或已变更，请重新查询。')

      const project = projectOf(thread)
      const duplicate = lookupSendDuplicate(inputId, thread.id, text)
      const projectName = projectNameOf(project)
      const title = sessionTitleOf(thread)
      const currentSessionFp = sessionFingerprint(thread)
      const currentProjectFp = loadProjectState(project).fingerprint
      const receipt = (
        outcome: string,
        isDuplicate: boolean,
        turnId: string | null,
        status: string,
        sessionFp: string = currentSessionFp,
        extra?: { readonly waitingForUser?: true; readonly note?: string },
      ) => handoffReceipt({
        outcome, duplicate: isDuplicate, threadId: thread.id, projectId: thread.projectId,
        sessionFp, projectFp: currentProjectFp, projectName, title, turnId, status, extra,
      })
      if (duplicate) {
        const dupStatus = duplicate.outcome === 'accepted' ? (duplicate.turnStatus || thread.turnStatus) : duplicate.outcome
        return receipt(duplicate.outcome, true, duplicate.turnId, dupStatus)
      }

      if (currentSessionFp !== ref.fingerprint) {
        rejectCode('STALE_TARGET', '会话的项目、执行器配置或工作区已变更，请重新调用 work_session_list 核实。')
      }
      if (!available(project)) rejectCode('PROJECT_UNAVAILABLE', '目标项目目录不可用，未发送需求。')

      if (thread.turnStatus === 'cancelling') {
        rejectCode('SESSION_BUSY', '该会话正在停止，请稍后再发送或回工作台确认。')
      }

      if (BUSY_FOLLOW_STATUSES.has(thread.turnStatus)) {
        const queued = turns.followUpExternal({ threadId: thread.id, turnId: thread.turnId, inputId, text, source: 'companion' })
        const waitingForUser = thread.turnStatus === 'waiting'
        return receipt(
          queued.outcome,
          Boolean(queued.duplicate),
          queued.turnId,
          waitingForUser ? 'waiting_user' : queued.outcome,
          currentSessionFp,
          waitingForUser ? { waitingForUser: true, note: '该会话正在等待你在工作台处理确认项，新需求已排队，不会替你批准。' } : undefined,
        )
      }

      const started = turns.start({ threadId: thread.id, inputId, draft: text }, true, undefined, 'companion')
      afterCommit = started.afterCommit
      const updatedThread = loadSessionRow(thread.id, thread.projectId)
      return receipt('accepted', false, started.turnId, 'starting', updatedThread ? sessionFingerprint(updatedThread) : currentSessionFp)
    })
    if (afterCommit) afterCommit()
    if (afterCommit || !result.duplicate) push()
    return result
  }

  function readRetentionDays(): number | null {
    return nullNum(stmt(RETENTION_DAYS_SQL).get()?.settledRetentionDays)
  }

  function parseSettleArgs(args: Record<string, unknown>) {
    return {
      refsCheck: requireOk(normalizeSessionRefs(args.sessionRefs, limits.settle)),
      ruleCheck: requireOk(normalizeSettleRule(args.rule, args.inactiveDays, limits.settle)),
    }
  }

  function lookupSettleExecution(executionKey: string, origin: RequiredMessageOrigin, requestHash: string): Record<string, unknown> | null {
    const existing = stmt(SETTLE_EXEC_BY_KEY_SQL).get(executionKey)
    if (!existing) return null
    const itemId = origin.itemId || '1'
    if (
      str(existing.actorKind) !== 'companion' ||
      str(existing.actorSessionId) !== origin.sessionId ||
      str(existing.actorEpoch) !== origin.epoch ||
      str(existing.actorMessageId) !== origin.messageId ||
      str(existing.actorItemId) !== itemId ||
      str(existing.requestHash) !== requestHash
    ) {
      rejectCode('IDEMPOTENCY_CONFLICT', '此收尾序号已绑定其他预览范围或规则，请先查询核实，不要重复执行。')
    }
    const parsed: unknown = JSON.parse(str(existing.resultJson))
    if (!isPlainObject(parsed)) rejectCode('WORK_ERROR', '已保存的收尾回执格式异常。')
    return { ...parsed, duplicate: true }
  }

  function sessionSettlePreview(args: Record<string, unknown>, origin: RequiredMessageOrigin) {
    assertAllowedKeys(args, ['sessionRefs', 'rule', 'inactiveDays'])
    const { refsCheck, ruleCheck } = parseSettleArgs(args)
    const singleRef = refsCheck.sessionRefs.length === 1
    const resolved = refsCheck.sessionRefs.map(ref => ({
      sessionRef: ref,
      target: singleRef ? resolveSessionRef(ref) : (sessionRefs.get(ref) || null),
    }))

    const nowMs = Date.now()
    const retentionDays = readRetentionDays()
    const settledRetention = summarizeSettledRetention(retentionDays, DESKTOP.work.settledRetention)
    const projectRefCache = new Map<string, string>()
    const cachedProjectRefOf = (row: CompanionSessionRow): string => {
      let ref = projectRefCache.get(row.projectId)
      if (ref === undefined) {
        ref = issueProjectRef(row.projectId, loadProjectState(projectOf(row)).fingerprint)
        projectRefCache.set(row.projectId, ref)
      }
      return ref
    }
    const previewItems: SettlePreviewItem[] = []
    const results: Record<string, unknown>[] = []
    let willSettle = 0
    let alreadySettled = 0
    let rejected = 0

    const recordPreviewItem = (sessionRef: string, fields: {
      readonly threadId?: string | null
      readonly projectId?: string | null
      readonly projectRef?: string | null
      readonly projectName?: string | null
      readonly title?: string | null
      readonly eligible?: boolean
      readonly alreadySettled?: boolean
      readonly outcome?: string
      readonly code: string
      readonly message: string
      readonly settledAt?: string | null
      readonly fingerprint?: string
      readonly status?: DerivedSessionStatus
      readonly hasUnread?: boolean
      readonly lastActivityAt?: string | null
      readonly inactiveDays?: number | null
      readonly counts?: SettleCounts | null
      readonly withProject?: boolean
      readonly withSettledAt?: boolean
    }): void => {
      const {
        threadId = null, projectId = null, projectRef = null, projectName = null, title = null,
        eligible = false, alreadySettled: isAlready = false, outcome = 'rejected', code, message,
        settledAt = null, fingerprint = '', status = 'unknown', hasUnread = false,
        lastActivityAt = null, inactiveDays = null, counts = null,
        withProject = false, withSettledAt = false,
      } = fields
      if (eligible) willSettle += 1
      else if (isAlready) alreadySettled += 1
      else rejected += 1
      previewItems.push({
        sessionRef, threadId, projectId, projectRef, projectName, title,
        eligible, outcome, code, message, settledAt, fingerprint, status, lastActivityAt, inactiveDays,
      })
      results.push({
        sessionRef,
        ...(withProject ? { projectRef, projectName, title } : {}),
        action: eligible ? 'settle' : isAlready ? 'noop' : 'reject',
        eligible, outcome, code, message, status,
        settled: settledAt !== null,
        ...(withSettledAt && settledAt ? { settledAt } : {}),
        hasUnread, lastActivityAt, inactiveDays, counts,
      })
    }

    for (let i = 0; i < resolved.length; i++) {
      const { sessionRef, target } = resolved[i]!
      if (!target) {
        recordPreviewItem(sessionRef, {
          code: 'STALE_TARGET',
          message: '会话引用已失效（跨轮或未找到），请重新调用 work_session_list 核实。',
        })
        continue
      }
      if (scheduled(target.threadId)) {
        recordPreviewItem(sessionRef, {
          code: 'STALE_TARGET',
          message: SCHEDULED_SESSION_MSG,
        })
        continue
      }
      const row = loadSessionRow(target.threadId, target.projectId)
      if (!row) {
        recordPreviewItem(sessionRef, {
          threadId: target.threadId,
          projectId: target.projectId,
          code: 'SESSION_NOT_FOUND',
          message: '会话不存在或已变更。',
        })
        continue
      }
      const projectName = projectNameOf({ name: row.projectName, scratch: row.projectScratch })
      const title = sessionTitleOf(row)
      const projectRef = cachedProjectRefOf(row)
      const stats = sessionSettleStats(row)
      const counts: SettleCounts = {
        pending: stats.pendingCount,
        background: stats.backgroundCount,
        backgroundWaiting: stats.backgroundWaiting,
        backgroundStopping: stats.backgroundStopping,
        runningJobs: stats.runningJobsCount,
        queued: stats.queuedCount,
        steering: stats.steeringCount,
        held: stats.heldCount,
        unconfirmed: stats.unconfirmedCount,
      }
      const itemMeta = {
        threadId: row.id,
        projectId: row.projectId,
        projectRef,
        projectName,
        title,
        settledAt: row.settledAt,
        hasUnread: Boolean(row.unread),
        counts,
        withProject: true,
      }
      if (sessionFingerprint(row) !== target.fingerprint) {
        recordPreviewItem(sessionRef, {
          ...itemMeta,
          code: 'STALE_TARGET',
          message: '会话状态、执行器配置或工作区已变更，请重新调用 work_session_list 核实。',
          status: stats.status,
        })
        continue
      }
      const admission = evaluateSettleAdmission({
        row, stats, rule: ruleCheck.rule, thresholdDays: ruleCheck.thresholdDays, nowMs,
      })
      recordPreviewItem(sessionRef, {
        ...itemMeta,
        eligible: admission.eligible,
        alreadySettled: admission.alreadySettled,
        outcome: admission.outcome,
        code: admission.code,
        message: admission.message,
        fingerprint: settlePreviewItemFingerprint(row, stats),
        status: admission.status,
        lastActivityAt: admission.lastActivityAt,
        inactiveDays: admission.inactiveDays,
        withSettledAt: true,
      })
    }

    const previewId = 'sp_' + randomBytes(12).toString('hex')
    const expiresAtMs = nowMs + limits.settle.previewTtlMs
    const requestHash = deriveSettleRequestHash({
      previewId,
      sessionRefs: refsCheck.sessionRefs,
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
    })
    settlePreviews.set(previewId, {
      scope: scopeKey(origin),
      requestHash,
      sessionRefs: refsCheck.sessionRefs,
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
      retentionDays,
      createdAtMs: nowMs,
      expiresAtMs,
      items: previewItems,
    })
    while (settlePreviews.size > limits.settle.maxPreviews) {
      const oldest = settlePreviews.keys().next().value
      if (oldest === undefined) break
      settlePreviews.delete(oldest)
    }

    return {
      untrustedData: true,
      dryRun: true,
      previewId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
      settledRetention,
      sideEffectsNote: SETTLE_SIDE_EFFECTS_NOTE,
      limitations: [...SETTLE_LIMITATIONS],
      summary: { total: results.length, willSettle, alreadySettled, rejected },
      results,
    }
  }

  function sessionSettle(args: Record<string, unknown>, origin: RequiredMessageOrigin) {
    assertAllowedKeys(args, ['previewId', 'sessionRefs', 'rule', 'inactiveDays'])
    if (!isPreviewId(args.previewId)) {
      rejectCode('INVALID_PREVIEW', 'previewId 无效，请先调用 work_session_settle_preview 获取。')
    }
    const previewId = args.previewId
    const { refsCheck, ruleCheck } = parseSettleArgs(args)

    const executionKey = deriveSettleExecutionKey({ origin })
    const requestHash = deriveSettleRequestHash({
      previewId,
      sessionRefs: refsCheck.sessionRefs,
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
    })
    const ensurePreviewUnused = (): void => {
      if (stmt(SETTLE_EXEC_BY_PREVIEW_SQL).get(previewId)) {
        rejectCode('PREVIEW_ALREADY_USED', '该预览已执行过，请重新调用 work_session_settle_preview 生成新预览。')
      }
    }
    // Fast read-only idempotency check before taking a write lock or bumping settings.revision.
    const cachedReplay = lookupSettleExecution(executionKey, origin, requestHash)
    if (cachedReplay) return cachedReplay
    ensurePreviewUnused()

    const preview = settlePreviews.get(previewId)
    if (!preview || preview.scope !== scopeKey(origin)) {
      rejectCode('STALE_PREVIEW', '预览引用已失效或不属于当前消息，请重新调用 work_session_settle_preview。')
    }
    const ensurePreviewFresh = (nowMs: number = Date.now()): number => {
      if (nowMs > preview.expiresAtMs) {
        settlePreviews.delete(previewId)
        rejectCode('STALE_PREVIEW', '预览已过期，请重新调用 work_session_settle_preview。')
      }
      return nowMs
    }
    ensurePreviewFresh()
    if (preview.requestHash !== requestHash) {
      rejectCode('PREVIEW_MISMATCH', '执行参数（会话列表、规则或阈值）与预览不一致，已拒绝执行。')
    }

    const changedIds: string[] = []
    const actorItemId = origin.itemId || '1'
    const response = transaction(() => {
      const replay = lookupSettleExecution(executionKey, origin, requestHash)
      if (replay) return replay
      ensurePreviewUnused()
      const retentionDays = readRetentionDays()
      if (retentionDays !== preview.retentionDays) {
        rejectCode('STALE_PREVIEW', '工作台「收尾会话清理」保留天数已变更，请重新预览并确认影响。')
      }
      const settledRetention = summarizeSettledRetention(retentionDays, DESKTOP.work.settledRetention)
      // Recheck preview expiry after acquiring the SQLite write lock so a lock wait
      // cannot commit a preview that expired before execution began.
      const nowMs = ensurePreviewFresh()
      const settledAtIso = new Date(nowMs).toISOString()
      const effectiveRetentionDays = retentionDays ?? DESKTOP.work.settledRetention.disabledValue
      // Insert the parent execution record first so child audit rows satisfy the
      // foreign key constraint under PRAGMA foreign_keys = ON.
      stmt(INSERT_SETTLE_EXEC_SQL).run(
        executionKey,
        previewId,
        requestHash,
        origin.sessionId,
        origin.epoch,
        origin.messageId,
        actorItemId,
        ruleCheck.rule,
        ruleCheck.thresholdDays,
        effectiveRetentionDays,
        settledAtIso,
        '{}',
      )
      const insertAudit = stmt(INSERT_SETTLE_AUDIT_SQL)
      const settleStmt = stmt(SETTLE_THREAD_SQL)
      const threadSettledStmt = stmt(THREAD_SETTLED_AT_SQL)

      let settledCount = 0
      let alreadySettledCount = 0
      let rejectedCount = 0
      const results: Record<string, unknown>[] = []
      const persistedResults: Record<string, unknown>[] = []

      interface OutcomeInput {
        readonly ok?: boolean
        readonly outcome?: 'settled' | 'already_settled' | 'rejected'
        readonly changed?: boolean
        readonly code: string
        readonly message: string
        readonly settledAt?: string | null
        readonly auditId?: string | null
        readonly audit?: {
          readonly auditId: string
          readonly actor: 'companion'
          readonly settledAt: string
          readonly rule: SettleRule
          readonly thresholdDays: number | null
          readonly retentionDays: number | null
        }
        readonly status?: DerivedSessionStatus
        readonly lastActivityAt?: string | null
        readonly inactiveDays?: number | null
      }
      const recordOutcome = (
        sessionRef: string,
        meta: { readonly projectRef?: string; readonly projectName?: string; readonly title?: string },
        fields: OutcomeInput,
      ): void => {
        const {
          ok: itemOk = false, outcome = 'rejected', changed = false, code, message,
          settledAt = null, auditId = null, audit, status = 'unknown', lastActivityAt = null, inactiveDays = null,
        } = fields
        if (outcome === 'settled') settledCount += 1
        else if (outcome === 'already_settled') alreadySettledCount += 1
        else rejectedCount += 1
        const base = {
          sessionRef, ok: itemOk, outcome, changed, code, message, settledAt, auditId,
          ...(audit ? { audit } : {}), status, lastActivityAt, inactiveDays,
        }
        results.push({ ...base, ...meta })
        persistedResults.push(base)
      }
      const rejectItem = (
        sessionRef: string,
        meta: { readonly projectRef?: string; readonly projectName?: string; readonly title?: string },
        code: string,
        message: string,
        extra?: {
          readonly settledAt?: string | null
          readonly status?: DerivedSessionStatus
          readonly lastActivityAt?: string | null
          readonly inactiveDays?: number | null
        },
      ) => recordOutcome(sessionRef, meta, { code, message, ...extra })
      const alreadySettledItem = (
        sessionRef: string,
        meta: { readonly projectRef?: string; readonly projectName?: string; readonly title?: string },
        settledAt: string | null,
        extra: {
          readonly status: DerivedSessionStatus
          readonly lastActivityAt: string | null
          readonly inactiveDays: number | null
        },
      ) => recordOutcome(sessionRef, meta, {
        ok: true, outcome: 'already_settled', code: 'ALREADY_SETTLED',
        message: ALREADY_SETTLED_MSG, settledAt, ...extra,
      })

      for (let i = 0; i < preview.items.length; i++) {
        const pItem = preview.items[i]!
        const previewDisplay = {
          ...(pItem.projectRef ? { projectRef: pItem.projectRef } : {}),
          ...(pItem.projectName ? { projectName: pItem.projectName } : {}),
          ...(pItem.title ? { title: pItem.title } : {}),
        }

        // Rejected items from preview (including stale/missing refs) never re-resolve
        // or trigger database reads/writes during execution.
        if (!pItem.eligible && pItem.outcome !== 'already_settled') {
          rejectItem(pItem.sessionRef, previewDisplay, pItem.code, pItem.message, {
            settledAt: pItem.settledAt,
            status: pItem.status,
            lastActivityAt: pItem.lastActivityAt,
            inactiveDays: pItem.inactiveDays,
          })
          continue
        }

        const row = pItem.threadId && pItem.projectId ? loadSessionRow(pItem.threadId, pItem.projectId) : null
        if (row && scheduled(row.id)) {
          rejectItem(pItem.sessionRef, previewDisplay, 'STALE_TARGET', SCHEDULED_SESSION_MSG)
          continue
        }
        // Reuse projectRef captured during preview so the write transaction never calls
        // external filesystem/provider checks (available/inspect via loadProjectState).
        const displayMeta = row
          ? {
              ...(pItem.projectRef ? { projectRef: pItem.projectRef } : {}),
              projectName: projectNameOf({ name: row.projectName, scratch: row.projectScratch }),
              title: sessionTitleOf(row),
            }
          : previewDisplay

        if (pItem.outcome === 'already_settled') {
          if (!row) {
            rejectItem(pItem.sessionRef, displayMeta, 'SESSION_NOT_FOUND', '会话已不存在。')
            continue
          }
          const stats = sessionSettleStats(row)
          const admission = evaluateSettleAdmission({ row, stats, rule: ruleCheck.rule, thresholdDays: ruleCheck.thresholdDays, nowMs })
          const timing = { lastActivityAt: admission.lastActivityAt, inactiveDays: admission.inactiveDays }
          if (!admission.alreadySettled && admission.outcome === 'rejected') {
            rejectItem(pItem.sessionRef, displayMeta, admission.code, admission.message, {
              settledAt: row.settledAt, status: admission.status, ...timing,
            })
            continue
          }
          if (row.settledAt === null || row.settledAt !== pItem.settledAt) {
            rejectItem(pItem.sessionRef, displayMeta, 'STALE_TARGET', '会话收尾状态在预览后已变化（例如已被恢复），未执行收尾，请重新预览。', {
              settledAt: row.settledAt, status: stats.status, ...timing,
            })
            continue
          }
          alreadySettledItem(pItem.sessionRef, displayMeta, row.settledAt, { status: stats.status, ...timing })
          continue
        }

        if (!row) {
          rejectItem(pItem.sessionRef, displayMeta, 'SESSION_NOT_FOUND', '会话在预览后已不存在。')
          continue
        }

        const stats = sessionSettleStats(row)
        const liveFp = settlePreviewItemFingerprint(row, stats)
        const admission = evaluateSettleAdmission({ row, stats, rule: ruleCheck.rule, thresholdDays: ruleCheck.thresholdDays, nowMs })
        const liveMeta = { status: admission.status, lastActivityAt: admission.lastActivityAt, inactiveDays: admission.inactiveDays }
        if (admission.outcome === 'already_settled') {
          alreadySettledItem(pItem.sessionRef, displayMeta, row.settledAt, liveMeta)
          continue
        }
        if (!admission.eligible) {
          rejectItem(pItem.sessionRef, displayMeta, admission.code, admission.message, { settledAt: row.settledAt, ...liveMeta })
          continue
        }
        if (liveFp !== pItem.fingerprint) {
          rejectItem(pItem.sessionRef, displayMeta, 'STALE_TARGET', '会话状态、轮次或配置在预览后已变化，已跳过收尾，请重新预览。', {
            settledAt: row.settledAt, ...liveMeta,
          })
          continue
        }

        if (settleStmt.run(settledAtIso, settledAtIso, row.id).changes !== 1) {
          const freshSettledAt = nullStr(threadSettledStmt.get(row.id)?.settledAt)
          if (freshSettledAt) {
            alreadySettledItem(pItem.sessionRef, displayMeta, freshSettledAt, liveMeta)
          } else {
            rejectItem(pItem.sessionRef, displayMeta, 'STALE_TARGET', '会话收尾状态并发变更，请重新预览。', liveMeta)
          }
          continue
        }

        const auditId = randomUUID()
        insertAudit.run(
          auditId,
          executionKey,
          previewId,
          row.id,
          row.projectId,
          origin.sessionId,
          origin.epoch,
          origin.messageId,
          actorItemId,
          ruleCheck.rule,
          ruleCheck.thresholdDays,
          effectiveRetentionDays,
          settledAtIso,
        )
        changedIds.push(row.id)
        recordOutcome(pItem.sessionRef, displayMeta, {
          ok: true,
          outcome: 'settled',
          changed: true,
          code: 'SETTLED',
          message: '已收尾（不删数据，到期清理前可在工作台侧栏「已收尾」→「恢复会话」恢复）。',
          settledAt: settledAtIso,
          auditId,
          audit: {
            auditId,
            actor: 'companion',
            settledAt: settledAtIso,
            rule: ruleCheck.rule,
            thresholdDays: ruleCheck.thresholdDays,
            retentionDays,
          },
          ...liveMeta,
        })
      }

      const summary = {
        total: results.length,
        settled: settledCount,
        alreadySettled: alreadySettledCount,
        rejected: rejectedCount,
      }
      const envelope = {
        untrustedData: true,
        dryRun: false,
        duplicate: false,
        previewId,
        rule: ruleCheck.rule,
        thresholdDays: ruleCheck.thresholdDays,
        executedAt: settledAtIso,
        settledRetention,
        sideEffectsNote: SETTLE_SIDE_EFFECTS_NOTE,
        limitations: [...SETTLE_LIMITATIONS],
        summary,
      }
      // Persist only non-sensitive outcome fields (no raw paths or session titles) so
      // replay stays safe even after settled-retention deletes the original thread.
      stmt(UPDATE_SETTLE_EXEC_JSON_SQL).run(JSON.stringify({ ...envelope, results: persistedResults }), executionKey)
      return { ...envelope, results }
    })

    if (response.duplicate !== true) settlePreviews.delete(previewId)
    for (let i = 0; i < changedIds.length; i++) {
      try { notifyThreadSettled(changedIds[i]!, runner, panel) } catch { /* post-commit hook must not mask committed settle */ }
    }
    if (changedIds.length > 0) push()
    return response
  }

  function recordReportEvent({
    eventKind,
    threadId,
    turnId,
    pendingId = null,
    followUpId = null,
    reason = null,
  }: RecordReportEventInput): boolean {
    if (scheduled(threadId)) return false
    if (isClosing() || !reportEnabled()) {
      clearReports()
      return false
    }
    if (!REPORT_EVENT_KINDS.has(eventKind) || !threadId || !turnId) return false
    const thread = stmt(REPORT_THREAD_BY_ID_SQL).get(threadId)
    if (!thread) return false
    let itemId = turnId
    if (eventKind === 'held') {
      if (!followUpId) return false
      const row = stmt(REPORT_FOLLOW_CHECK_SQL).get(followUpId, threadId)
      if (!row || !isReportEligibleSource(row.source) || str(row.state) !== 'held') return false
      itemId = followUpId
    } else {
      const turn = stmt(REPORT_TURN_CHECK_SQL).get(turnId, threadId)
      if (!turn || !isReportEligibleSource(turn.source)) return false
      if (eventKind === 'needs_attention') {
        if (!pendingId || str(turn.status) !== 'waiting') return false
        if (!stmt(REPORT_PENDING_CHECK_SQL).get(pendingId, turnId)) return false
        itemId = pendingId
      }
    }
    const rev = stmt(SETTINGS_REVISION_SQL).get()?.revision
    const version = typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 1 ? rev : 1
    const reportRef = 'rr_' + randomBytes(12).toString('hex')
    const sessionKey = sessionKeyOf(threadId)
    const turnKey = turnKeyOf(turnId)
    const itemKey = itemKeyOf(itemId)
    const frame = buildReportEventFrame({ reportRef, sessionKey, turnKey, itemKey, eventKind, version }, limits)
    if (!frame) return false
    reportEvents.set(reportRef, {
      threadId,
      projectId: str(thread.projectId),
      turnId,
      pendingId,
      followUpId,
      eventKind,
      version,
      sessionKey,
      turnKey,
      itemKey,
      reason: eventKind === 'held' ? normalizeHeldReason(reason) : (reason ? normalizeFailedReason(reason) : null),
    })
    while (reportEvents.size > limits.maxReportEvents) {
      const oldest = reportEvents.keys().next().value
      if (oldest === undefined) break
      reportEvents.delete(oldest)
    }
    try {
      emitReport(frame)
      return true
    } catch {
      return false
    }
  }

  function handleReportRead(request: unknown): CompanionResult {
    const requestId = isPlainObject(request) && typeof request.requestId === 'string' ? request.requestId : ''
    const failReport = (code: string, message: string) => fail(requestId, code, message, { type: 'companionReportReadResult' })
    if (isClosing()) return failReport('WORK_UNAVAILABLE', '工作台正在关闭或重连。')
    if (!reportEnabled()) {
      clearReports()
      return failReport('REPORT_DISABLED', '工作结果主动汇报未授权或已停用。')
    }
    const checked = validateReportReadEnvelope(request, limits)
    if (!checked.ok) return failReport(checked.code, checked.message)
    const okReport = <TData extends object>(data: TData) => ok(checked.requestId, data, undefined, 'companionReportReadResult')
    const skipReport = (reason: string) => {
      reportEvents.delete(checked.reportRef)
      return okReport({ deliver: false, reason })
    }
    const entry = reportEvents.get(checked.reportRef)
    if (entry && scheduled(entry.threadId)) return failReport('STALE_REPORT', '请在工作台核对。')
    if (!entry) return failReport('STALE_REPORT', '汇报引用已失效。')
    try {
      const thread = stmt(REPORT_THREAD_READ_SQL).get(entry.threadId, entry.projectId)
      if (!thread) return skipReport('target_missing')
      const threadId = str(thread.id)
      const base = {
        deliver: true,
        untrustedData: true,
        reportRef: checked.reportRef,
        sessionKey: entry.sessionKey,
        turnKey: entry.turnKey,
        itemKey: entry.itemKey,
        eventKind: entry.eventKind,
        version: entry.version,
        projectName: projectNameOf({ name: str(thread.projectName), scratch: num(thread.projectScratch) }),
        title: sessionTitleOf({ title: str(thread.title) }),
      }
      if (entry.eventKind === 'held') {
        const followRow = stmt(REPORT_FOLLOW_READ_SQL).get(entry.followUpId ?? '', threadId)
        if (!followRow || !isReportEligibleSource(followRow.source) || str(followRow.state) !== 'held') {
          return skipReport('superseded')
        }
        return okReport({
          ...base,
          status: 'held',
          reason: normalizeHeldReason(entry.reason),
          queuedRequestPreview: redactCompanionText(publicUserText(followRow.text), limits.maxReportPreviewChars).text,
          ...EMPTY_REPLY,
        })
      }
      const turn = stmt(REPORT_TURN_READ_SQL).get(entry.turnId, threadId)
      if (!turn || !isReportEligibleSource(turn.source)) return skipReport('source_changed')
      const turnStatus = str(turn.status)
      const turnError = str(turn.error)
      const providerLabel = providerDisplayLabel(turn.provider, inspect(str(turn.provider), str(thread.projectId)))
      const { backgroundWaiting } = readBackground(threadId)
      const readReply = () => extractReportReply({
        assistantRows: stmt(ASSISTANT_TURN_SQL).all(threadId, entry.turnId).map(readMessageRow),
        redact: redactCompanionText,
        maxChars: limits.maxReportReplyChars,
      })
      const errorField = () => (turnError ? { error: redactCompanionText(turnError, limits.maxErrorChars).text } : {})
      if (entry.eventKind === 'needs_attention') {
        const pendingRow = stmt(REPORT_PENDING_BODY_SQL).get(entry.pendingId ?? '', entry.turnId)
        if (!pendingRow || turnStatus !== 'waiting') return skipReport('resolved')
        const pending = extractPendingSummary([str(pendingRow.body)])
        return okReport({
          ...base,
          providerLabel,
          status: 'waiting_user',
          pendingCount: pending.count,
          pendingKinds: pending.kinds,
          ...EMPTY_REPLY,
        })
      }
      if (entry.eventKind === 'completed') {
        if (backgroundWaiting || (turnStatus !== 'completed' && turnStatus !== 'background')) {
          return skipReport('superseded')
        }
        const followCounts = stmt(REPORT_COMPLETED_FOLLOW_SQL).get(threadId)
        return okReport({
          ...base,
          providerLabel,
          status: 'completed',
          ...readReply(),
          queuedCount: num(followCounts?.queued),
          heldCount: num(followCounts?.held),
        })
      }
      if (entry.eventKind === 'failed') {
        if (turnStatus !== 'failed' && entry.reason !== 'wake_failed') return skipReport('superseded')
        const heldCount = num(stmt(REPORT_FAILED_HELD_SQL).get(threadId)?.count)
        return okReport({
          ...base,
          providerLabel,
          status: 'failed',
          reason: normalizeFailedReason(entry.reason),
          ...errorField(),
          ...readReply(),
          heldCount,
        })
      }
      if (entry.eventKind === 'unknown') {
        if (turnStatus !== 'unknown') return skipReport('superseded')
        return okReport({
          ...base,
          providerLabel,
          status: 'unknown',
          reason: 'turn_unknown',
          ...errorField(),
          ...EMPTY_REPLY,
        })
      }
      return failReport('INVALID_EVENT', '不支持的汇报事件类型。')
    } catch {
      return failReport('WORK_ERROR', '无法读取工作台汇报内容。')
    }
  }

  function handle(request: unknown): CompanionResult {
    const requestId = isPlainObject(request) && typeof request.requestId === 'string' ? request.requestId : ''
    if (isClosing()) return fail(requestId, 'WORK_UNAVAILABLE', '工作台正在关闭或重连。')
    if (!enabled()) {
      clearRefs()
      clearReports()
      return fail(requestId, 'HANDOFF_DISABLED', '桌宠访问工作台未授权或已停用。')
    }
    const checked = validateCompanionEnvelope(request, limits)
    if (!checked.ok) return fail(requestId, checked.code, checked.message)
    ensureScope(checked.origin)
    try {
      if (checked.op === 'project_list') return ok(checked.requestId, projectList(checked.args))
      if (checked.op === 'session_list') return ok(checked.requestId, sessionList(checked.args))
      if (checked.op === 'session_read') {
        const readResult = sessionRead(checked.args)
        return ok(checked.requestId, readResult.data, readResult.meta)
      }
      if (checked.op === 'session_create') return ok(checked.requestId, sessionCreate(checked.args, checked.origin))
      if (checked.op === 'session_send') return ok(checked.requestId, sessionSend(checked.args, checked.origin))
      if (checked.op === 'session_settle_preview') return ok(checked.requestId, sessionSettlePreview(checked.args, checked.origin))
      if (checked.op === 'session_settle') return ok(checked.requestId, sessionSettle(checked.args, checked.origin))
      return fail(checked.requestId, 'INVALID_OPERATION', '不支持的工作台操作。')
    } catch (error: unknown) {
      if (error instanceof WorkError) {
        return fail(checked.requestId, errorCodeOf(error), error.message)
      }
      return fail(checked.requestId, 'WORK_ERROR', '无法处理工作台请求，请稍后再试或回工作台核实。')
    }
  }

  return {
    handle,
    handleReportRead,
    recordReportEvent,
    clearRefs,
    clearReports,
    targets: { scopedTarget, insertThread, loadProjectState },
  }
}
