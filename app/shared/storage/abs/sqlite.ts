import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite'
import { ABS_ACTION_INTENTS } from '../../../../core/modules/abs/actions.ts'
import type { AbsActivityStore, AbsTurnRecordInput } from '../../../../core/modules/abs/service.ts'

export type AbsActivityDatabaseConstructor = new (
  path: string,
  options?: { readOnly?: boolean },
) => DatabaseSync

export interface CreateAbsActivityRepositoryOptions {
  dbPath: string
  DatabaseSync: AbsActivityDatabaseConstructor
  readOnly?: boolean
}

export interface AbsActionSelectionInput {
  selectionId: string
  episodeId: string
  reviewId?: string | null
  sessionId?: string | null
  messageId?: string | null
  intent?: string | null
  reason: string
  score?: number | null
  mode?: string
  workStreakId?: string | null
  at: string | number | Date
}

export interface AbsActionSelectionRecord {
  [key: string]: unknown
  selectionId: string
  episodeId: string
  reviewId: string | null
  sessionId: string | null
  messageId: string | null
  intent: string | null
  reason: string
  score: number | null
  dispatchStatus: string
  workStreakId: string | null
  selectedAt: string
  visibleAt: string | null
  resolvedAt?: string | null
  resolutionReason?: string | null
}

export interface AbsWakeInput {
  episodeId: string
  wakeAt: string | number | Date
  cause: string
  mode: string
  gateReason: string
  reviewId?: string | null
  reviewStatus: string
  sessionId?: string | null
  messageId?: string | null
  turnStatus?: string
  claimedStatus?: string
  inputStatus?: string
  attribution?: string
  stateAtWake?: { social?: number | null }
}

export interface AbsEvidenceInput {
  evidenceId: string
  sessionId: string
  callSeq: number
  resultSeq: number | null
  callId: string
  status: string
  at: string | number | Date
  attribution: string
  sources?: number
}

export interface AbsAttemptInput {
  evidenceId: string
  reviewId?: string | null
  sessionId: string
  turn: number | null
  seq: number
  callId: string
  activity: string
  at: string | number | Date
  attribution: string
}

export interface AbsTurnDiagnostic {
  phase: string
  code: string
}

export interface AbsTurnInput {
  reviewId: string
  sessionId: string
  turn: number
  status: string
  attribution: string
  claimStatus?: string
  inputStatus?: string
  diagnostic?: AbsTurnDiagnostic | null
}

export interface AbsQueryOptions {
  from?: string | number | Date
  to?: string | number | Date
  limit?: number
  now?: number
  snapshotAt?: string | number | Date
  snapshotSeq?: number
  beforeWakeAt?: string | null
  beforeEpisodeId?: string | null
  outcome?: string | null
}

type SqlRow = Record<string, SQLOutputValue>

const LABELS = new Set(['interesting', 'repetitive', 'follow_up_worthy'])
const STATUSES = new Set(['pending', 'verified', 'failed', 'unverified'])
const RESULTS = new Set(['verified', 'failed', 'no_action', 'unknown', 'not_started'])
const REVIEW_STATUSES = new Set(['not_due', 'skipped', 'pending', 'accepted', 'failed', 'reconcile'])
const TURN_STATUSES = new Set(['pending', 'completed', 'failed', 'unknown'])
const CLAIM_STATUSES = new Set(['pending', 'claimed', 'not_claimed', 'unknown'])
const INPUT_STATUSES = new Set(['pending', 'appended', 'mixed', 'not_appended', 'unknown'])
const ATTRIBUTIONS = new Set(['self_review', 'mixed', 'unlinked'])
const RESOLUTIONS = new Set(['enqueued', 'unknown', 'released'])
const TURN_DIAGNOSTIC_PHASES = new Set(['before_tools', 'during_tools', 'after_tools', 'not_executed'])
const TURN_DIAGNOSTIC_CODES = new Set([
  'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT', 'AUTH', 'INVALID_REQUEST', 'QUOTA',
  'MODEL_ERROR', 'ABORTED', 'INTERRUPTED', 'BLOCKED', 'TURN_ERROR', 'NOT_EXECUTED',
])
// Writes accept only registered actions (core/modules/abs/actions.ts). The column has no CHECK, so adding an
// action needs no schema change; retired intents such as continue_interest stay readable as history.
const ACTION_INTENTS: ReadonlySet<string> = new Set(ABS_ACTION_INTENTS)
const RETIRED_EPISODE_COLUMNS = ['choice_kind', 'choice_summary', 'choice_reason', 'choice_at'] as const
const ACTION_STATUSES = new Set(['preview', 'reserved', 'enqueued', 'unknown', 'released', 'suppressed'])
const ACTION_SELECTION_COLUMNS = 'selection_id,episode_id,review_id,session_id,message_id,intent,reason,score,dispatch_status,work_streak_id,selected_at,visible_at,visible_turn,resolved_at,resolution_reason'

const actionSelectionsSql = (table: string): string => `CREATE TABLE IF NOT EXISTS ${table} (
  selection_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL UNIQUE REFERENCES activity_episodes(episode_id) ON DELETE CASCADE,
  review_id TEXT UNIQUE,
  session_id TEXT,
  message_id TEXT UNIQUE,
  intent TEXT,
  reason TEXT NOT NULL,
  score REAL CHECK (score IS NULL OR (score>=0 AND score<=1)),
  dispatch_status TEXT NOT NULL CHECK (dispatch_status IN ('preview','reserved','enqueued','unknown','released','suppressed')),
  work_streak_id TEXT,
  selected_at TEXT NOT NULL,
  visible_at TEXT,
  visible_turn INTEGER,
  resolved_at TEXT,
  resolution_reason TEXT
);`

const ACTION_SELECTIONS_SQL = actionSelectionsSql('activity_action_selections')
// Schema v3/v4 carried an intent CHECK. SQLite cannot alter a CHECK, so rebuild the table without it (rows are kept).
const ACTION_SELECTIONS_REBUILD_SQL = `BEGIN IMMEDIATE;
  ${actionSelectionsSql('activity_action_selections_next')}
  INSERT INTO activity_action_selections_next (${ACTION_SELECTION_COLUMNS}) SELECT ${ACTION_SELECTION_COLUMNS} FROM activity_action_selections;
  DROP TABLE activity_action_selections;
  ALTER TABLE activity_action_selections_next RENAME TO activity_action_selections;
  COMMIT;`

const RESULT_SQL = `CASE
  WHEN e.review_status IN ('not_due','skipped','failed') THEN 'not_started'
  WHEN e.attribution='self_review' AND EXISTS (SELECT 1 FROM activity_evidence a WHERE a.episode_id=e.episode_id AND a.attribution='self_review' AND a.result_status='verified') THEN 'verified'
  WHEN e.attribution='self_review' AND EXISTS (SELECT 1 FROM activity_evidence a WHERE a.episode_id=e.episode_id AND a.attribution='self_review' AND a.result_status='failed') THEN 'failed'
  WHEN e.attribution='self_review' AND e.turn_status='failed' AND e.turn_diagnostic_code IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM activity_evidence a WHERE a.episode_id=e.episode_id) THEN 'failed'
  WHEN e.review_status IN ('accepted','reconcile') AND e.review_id IS NOT NULL AND e.session_id IS NOT NULL AND e.turn_number IS NOT NULL
    AND e.claimed_status='claimed' AND e.input_status='appended' AND e.attribution='self_review' AND e.turn_status='completed'
    AND e.turn_diagnostic_code IS NULL
    AND NOT EXISTS (SELECT 1 FROM activity_evidence a WHERE a.episode_id=e.episode_id) THEN 'no_action'
  WHEN e.review_status IN ('pending','accepted','reconcile') THEN 'unknown'
  ELSE 'not_started' END`

const optStr = (value: SQLOutputValue | undefined): string | null =>
  typeof value === 'string' ? value : null

const optNum = (value: SQLOutputValue | undefined): number | null =>
  typeof value === 'number' ? value : null

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const asTimestamp = (value: unknown): string | number | Date | undefined =>
  typeof value === 'string' || typeof value === 'number' || value instanceof Date ? value : undefined

const asOptStr = (value: unknown): string | null =>
  typeof value === 'string' ? value : null

const asOptNum = (value: unknown): number | null =>
  typeof value === 'number' ? value : null

const iso = (value: unknown): string => {
  const ts = asTimestamp(value)
  if (ts === undefined) throw new TypeError('Invalid activity timestamp')
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid activity timestamp')
  return date.toISOString()
}

function text(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value.trim()
}

function optText(value: unknown, max: number, label: string): string | null {
  if (value == null) return null
  return text(value, max, label)
}

function decodeActionSelection(row: SqlRow | undefined): AbsActionSelectionRecord | null {
  if (!row) return null
  return {
    selectionId: String(row.selection_id),
    episodeId: String(row.episode_id),
    reviewId: optStr(row.review_id),
    sessionId: optStr(row.session_id),
    messageId: optStr(row.message_id),
    intent: optStr(row.intent),
    reason: String(row.reason),
    score: optNum(row.score),
    dispatchStatus: String(row.dispatch_status),
    workStreakId: optStr(row.work_streak_id),
    selectedAt: String(row.selected_at),
    visibleAt: optStr(row.visible_at),
    resolvedAt: optStr(row.resolved_at),
    resolutionReason: optStr(row.resolution_reason),
  }
}

function placeholders(count: number): string {
  if (count <= 0) return ''
  return count === 1 ? '?' : '?,' .repeat(count - 1) + '?'
}

/** Normalized, bounded storage for ABS activity observations and user labels. */
export interface AbsFoundSelectionRecord extends AbsActionSelectionRecord {
  selectionId: string
  sessionId: string
  messageId: string
}

function isValidIntentList(items: readonly unknown[]): boolean {
  return items.length > 0 && items.every((intent) => typeof intent === 'string' && ACTION_INTENTS.has(intent))
}

export function createAbsActivityRepository({
  dbPath,
  DatabaseSync: SqliteDatabaseSync,
  readOnly = false,
}: CreateAbsActivityRepositoryOptions): AbsActivityStore & {
  recordActionSelection(input: Record<string, unknown>): AbsActionSelectionRecord & { created: boolean }
  resolveActionSelection(input: { selectionId: string; dispatchStatus: string; at: string | number | Date; reason?: string | null }): AbsActionSelectionRecord | null
  findActionSelection(input: { selectionId: string; sessionId: string; messageId: string }): AbsFoundSelectionRecord | null
  actionContext(): { remindedWorkStreakIds: string[] }
  lastEnqueued(intent: string): { at: string | null; score: number | null }
  lastIntentAmong(intents: readonly string[]): string | null
  startRuntime(input: { runtimeId?: string; at: string | number | Date }): string
  touchRuntime(input: { runtimeId: string | null | undefined; at: string | number | Date }): boolean
  closeRuntime(input: { runtimeId: string; at: string | number | Date }): boolean
  recoverOpen(): number
  prune(input: { before: string | number | Date }): number | bigint
  close(): void
} {
  if (typeof SqliteDatabaseSync !== 'function') throw new TypeError('SQLite DatabaseSync adapter required')
  const db = readOnly ? new SqliteDatabaseSync(dbPath, { readOnly: true }) : new SqliteDatabaseSync(dbPath)
  let closed = false
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version > 6) throw new Error('Unsupported ABS activity database schema')
    if (!readOnly) {
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS activity_episodes (
          activity_order INTEGER PRIMARY KEY AUTOINCREMENT, episode_id TEXT NOT NULL UNIQUE, wake_at TEXT NOT NULL, cause TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('off','shadow','active')),
          gate_reason TEXT NOT NULL,
          review_id TEXT UNIQUE, review_status TEXT NOT NULL CHECK (review_status IN ('not_due','skipped','pending','accepted','failed','reconcile')),
          session_id TEXT, message_id TEXT, turn_number INTEGER,
          claimed_status TEXT NOT NULL DEFAULT 'not_claimed' CHECK (claimed_status IN ('pending','claimed','not_claimed','unknown')),
          input_status TEXT NOT NULL DEFAULT 'not_appended' CHECK (input_status IN ('pending','appended','mixed','not_appended','unknown')),
          turn_status TEXT NOT NULL DEFAULT 'unknown' CHECK (turn_status IN ('pending','completed','failed','unknown')),
          turn_diagnostic_phase TEXT, turn_diagnostic_code TEXT,
          attribution TEXT NOT NULL DEFAULT 'unlinked' CHECK (attribution IN ('self_review','mixed','unlinked')),
          social_satisfaction REAL CHECK (social_satisfaction IS NULL OR (social_satisfaction>=0 AND social_satisfaction<=1))
        );
        CREATE INDEX IF NOT EXISTS abs_activity_episodes_wake ON activity_episodes(wake_at DESC);
        CREATE TABLE IF NOT EXISTS activity_evidence (
          evidence_id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES activity_episodes(episode_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL, turn_number INTEGER, source_seq INTEGER NOT NULL,
          source_call_id TEXT, activity_kind TEXT NOT NULL,
          result_status TEXT NOT NULL CHECK (result_status IN ('pending','verified','failed','unverified')),
          result_seq INTEGER,
          observed_at TEXT NOT NULL, attribution TEXT NOT NULL CHECK (attribution IN ('self_review','mixed','unlinked')),
          source_count INTEGER NOT NULL DEFAULT 0 CHECK (source_count >= 0),
          UNIQUE(session_id, source_seq)
        );
        CREATE INDEX IF NOT EXISTS abs_activity_evidence_episode ON activity_evidence(episode_id, observed_at);
        CREATE TABLE IF NOT EXISTS activity_annotations (
          episode_id TEXT NOT NULL REFERENCES activity_episodes(episode_id) ON DELETE CASCADE,
          label TEXT NOT NULL CHECK (label IN ('interesting','repetitive','follow_up_worthy')),
          created_at TEXT NOT NULL, PRIMARY KEY(episode_id, label)
        );
        CREATE TABLE IF NOT EXISTS activity_runtime_windows (
          runtime_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('shutdown','recovered'))
        );
        CREATE INDEX IF NOT EXISTS abs_runtime_start ON activity_runtime_windows(started_at);`)
      if (version === 1) {
        db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE activity_episodes ADD COLUMN turn_diagnostic_phase TEXT;
          ALTER TABLE activity_episodes ADD COLUMN turn_diagnostic_code TEXT;
          ${ACTION_SELECTIONS_SQL}
          PRAGMA user_version=4;
          COMMIT;`)
      } else if (version === 0 || version === 2) {
        db.exec(`BEGIN IMMEDIATE; ${ACTION_SELECTIONS_SQL} PRAGMA user_version=4; COMMIT;`)
      } else if (version === 3 || version === 4) {
        db.exec(ACTION_SELECTIONS_REBUILD_SQL)
      }
      // The steps above stop at user_version<=4. v5 also drops what nothing writes any more:
      // model-reported choices and interest lines (both came from the retired abs_report_activity tool).
      if (version < 5) {
        const columns = new Set(db.prepare('PRAGMA table_info(activity_episodes)').all().map((row) => String(row.name)))
        db.exec('BEGIN IMMEDIATE; DROP TABLE IF EXISTS interest_updates; DROP TABLE IF EXISTS interest_lines;')
        for (const column of RETIRED_EPISODE_COLUMNS) {
          if (columns.has(column)) db.exec(`ALTER TABLE activity_episodes DROP COLUMN ${column};`)
        }
        db.exec('PRAGMA user_version=5; COMMIT;')
      }
      if (version < 6) {
        const episodeColumns = new Set(db.prepare('PRAGMA table_info(activity_episodes)').all().map((row) => String(row.name)))
        if (episodeColumns.has('curiosity_satisfaction')) {
          db.exec('ALTER TABLE activity_episodes DROP COLUMN curiosity_satisfaction')
        }
        db.exec('PRAGMA user_version=6')
      }
    }
  } catch (error) {
    db.close()
    throw error
  }

  const stmt = {
    selectionByEpisode: db.prepare('SELECT * FROM activity_action_selections WHERE episode_id=?'),
    selectionById: db.prepare('SELECT * FROM activity_action_selections WHERE selection_id=?'),
    selectionByTriple: db.prepare('SELECT * FROM activity_action_selections WHERE selection_id=? AND session_id=? AND message_id=?'),
    insertSelection: db.prepare(`INSERT INTO activity_action_selections
      (selection_id,episode_id,review_id,session_id,message_id,intent,reason,score,dispatch_status,work_streak_id,selected_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`),
    resolveSelection: db.prepare(`UPDATE activity_action_selections SET dispatch_status=?,resolved_at=?,resolution_reason=? WHERE selection_id=? AND dispatch_status='reserved'`),
    markVisible: db.prepare(`UPDATE activity_action_selections SET visible_at=COALESCE(visible_at,?),visible_turn=COALESCE(visible_turn,?)
      WHERE selection_id=? AND review_id=? AND session_id=? AND dispatch_status IN ('reserved','enqueued','unknown')`),
    remindedStreaks: db.prepare(`SELECT DISTINCT work_streak_id FROM activity_action_selections
      WHERE intent='remind_rest' AND work_streak_id IS NOT NULL
        AND dispatch_status IN ('reserved','enqueued','unknown')`),
    lastEnqueued: db.prepare(`SELECT COALESCE(resolved_at, selected_at) AS at, score FROM activity_action_selections
      WHERE intent=? AND dispatch_status='enqueued'
      ORDER BY COALESCE(resolved_at, selected_at) DESC, rowid DESC LIMIT 1`),
    upsertWake: db.prepare(`INSERT INTO activity_episodes
      (episode_id,wake_at,cause,mode,gate_reason,review_id,review_status,session_id,message_id,turn_status,claimed_status,input_status,attribution,social_satisfaction)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(episode_id) DO UPDATE SET
        gate_reason=excluded.gate_reason,review_status=excluded.review_status,session_id=excluded.session_id,message_id=excluded.message_id,
        turn_status=CASE WHEN activity_episodes.turn_status IN ('unknown','pending') THEN excluded.turn_status ELSE activity_episodes.turn_status END,
        claimed_status=CASE WHEN activity_episodes.claimed_status IN ('unknown','pending','not_claimed') THEN excluded.claimed_status ELSE activity_episodes.claimed_status END,
        input_status=CASE WHEN activity_episodes.input_status IN ('unknown','pending','not_appended') THEN excluded.input_status ELSE activity_episodes.input_status END,
        attribution=CASE WHEN activity_episodes.attribution='mixed' OR excluded.attribution='mixed' THEN 'mixed'
          WHEN excluded.attribution='unlinked' THEN activity_episodes.attribution ELSE excluded.attribution END,
        social_satisfaction=excluded.social_satisfaction`),
    findEvidence: db.prepare(`SELECT a.evidence_id,a.episode_id,p.attribution FROM activity_evidence a JOIN activity_episodes p ON p.episode_id=a.episode_id
      WHERE a.session_id=? AND a.source_seq=? AND a.source_call_id=?`),
    updateEvidence: db.prepare(`UPDATE activity_evidence SET result_status=?,result_seq=?,observed_at=?,attribution=?,source_count=? WHERE evidence_id=? AND result_status='pending'`),
    findEpisodeForAttempt: db.prepare('SELECT episode_id,attribution FROM activity_episodes WHERE review_id=? AND session_id=?'),
    insertAttempt: db.prepare(`INSERT INTO activity_evidence
      (evidence_id,episode_id,session_id,turn_number,source_seq,source_call_id,activity_kind,result_status,result_seq,observed_at,attribution,source_count)
      VALUES(?,?,?,?,?,?,?,'pending',NULL,?,?,0) ON CONFLICT(session_id,source_seq) DO NOTHING`),
    updateTurn: db.prepare(`UPDATE activity_episodes SET turn_number=?,turn_status=?,attribution=CASE WHEN attribution='mixed' OR ?='mixed' THEN 'mixed' ELSE ? END,claimed_status=?,input_status=?,
        turn_diagnostic_phase=COALESCE(?,turn_diagnostic_phase),turn_diagnostic_code=COALESCE(?,turn_diagnostic_code)
      WHERE review_id=? AND session_id=? AND (turn_number IS NULL OR turn_number=?)`),
    findEpisodeIdByReview: db.prepare('SELECT episode_id FROM activity_episodes WHERE review_id=? AND session_id=?'),
    markEvidenceMixed: db.prepare("UPDATE activity_evidence SET attribution='mixed' WHERE episode_id=? AND turn_number=?"),
    episodeExists: db.prepare('SELECT 1 AS found FROM activity_episodes WHERE episode_id=?'),
    insertAnnotation: db.prepare('INSERT INTO activity_annotations(episode_id,label,created_at) VALUES(?,?,?) ON CONFLICT(episode_id,label) DO NOTHING'),
    deleteAnnotation: db.prepare('DELETE FROM activity_annotations WHERE episode_id=? AND label=?'),
    highWater: db.prepare('SELECT COALESCE(MAX(activity_order),0) AS value FROM activity_episodes'),
    queryEpisodes: db.prepare(`SELECT e.*,s.intent AS action_intent,s.reason AS action_reason,s.score AS action_score,
        s.dispatch_status AS action_dispatch_status,s.selected_at AS action_selected_at,s.visible_at AS action_visible_at,
        s.visible_turn AS action_visible_turn,s.resolved_at AS action_resolved_at,s.resolution_reason AS action_resolution_reason,${RESULT_SQL} AS result FROM activity_episodes e
      LEFT JOIN activity_action_selections s ON s.episode_id=e.episode_id
      WHERE e.wake_at>=? AND e.wake_at<? AND e.activity_order<=? AND (? IS NULL OR (${RESULT_SQL})=?)
        AND (? IS NULL OR e.wake_at<? OR (e.wake_at=? AND e.episode_id<?))
      ORDER BY e.wake_at DESC,e.episode_id DESC LIMIT ?`),
    dayTotal: db.prepare('SELECT COUNT(*) AS count FROM activity_episodes WHERE wake_at>=? AND wake_at<?'),
    pageTotal: db.prepare(`SELECT COUNT(*) AS count FROM activity_episodes e WHERE e.wake_at>=? AND e.wake_at<? AND e.activity_order<=? AND (? IS NULL OR (${RESULT_SQL})=?)`),
    resultCounts: db.prepare(`SELECT result,COUNT(*) AS count FROM (SELECT ${RESULT_SQL} AS result FROM activity_episodes e WHERE e.wake_at>=? AND e.wake_at<?) GROUP BY result`),
    actionCounts: db.prepare(`SELECT COALESCE(intent,'none') AS intent,dispatch_status,COUNT(*) AS count FROM activity_action_selections
      WHERE selected_at>=? AND selected_at<? GROUP BY intent,dispatch_status`),
    runtimeWindows: db.prepare(`SELECT started_at,last_seen_at,ended_at,end_reason FROM activity_runtime_windows WHERE started_at<? AND (ended_at IS NULL OR ended_at>?) ORDER BY started_at`),
    recoverRuntimes: db.prepare(`UPDATE activity_runtime_windows SET ended_at=last_seen_at,end_reason='recovered' WHERE ended_at IS NULL`),
    insertRuntime: db.prepare('INSERT INTO activity_runtime_windows(runtime_id,started_at,last_seen_at) VALUES(?,?,?)'),
    touchRuntime: db.prepare('UPDATE activity_runtime_windows SET last_seen_at=? WHERE runtime_id=? AND ended_at IS NULL'),
    closeRuntime: db.prepare(`UPDATE activity_runtime_windows SET ended_at=?,last_seen_at=?,end_reason='shutdown' WHERE runtime_id=? AND ended_at IS NULL`),
    recoverOpen: db.prepare(`UPDATE activity_episodes SET turn_status='unknown',claimed_status=CASE WHEN claimed_status='pending' THEN 'unknown' ELSE claimed_status END,
      input_status=CASE WHEN input_status='pending' THEN 'unknown' ELSE input_status END
      WHERE review_status IN ('pending','accepted','reconcile') AND turn_status IN ('pending','unknown')`),
    pruneEpisodes: db.prepare('DELETE FROM activity_episodes WHERE wake_at<?'),
    pruneRuntimes: db.prepare('DELETE FROM activity_runtime_windows WHERE COALESCE(ended_at,last_seen_at)<?'),
  }
  const intentAmongStmts = new Map<number, StatementSync>()
  const evidenceBatchStmts = new Map<number, StatementSync>()
  const annotationBatchStmts = new Map<number, StatementSync>()

  const getIntentAmongStmt = (count: number): StatementSync => {
    let cached = intentAmongStmts.get(count)
    if (!cached) {
      cached = db.prepare(`SELECT intent FROM activity_action_selections
        WHERE intent IN (${placeholders(count)}) ORDER BY selected_at DESC, rowid DESC LIMIT 1`)
      intentAmongStmts.set(count, cached)
    }
    return cached
  }

  const getEvidenceBatchStmt = (count: number): StatementSync => {
    let cached = evidenceBatchStmts.get(count)
    if (!cached) {
      cached = db.prepare(`SELECT * FROM activity_evidence WHERE episode_id IN (${placeholders(count)}) ORDER BY observed_at,source_seq`)
      evidenceBatchStmts.set(count, cached)
    }
    return cached
  }

  const getAnnotationBatchStmt = (count: number): StatementSync => {
    let cached = annotationBatchStmts.get(count)
    if (!cached) {
      cached = db.prepare(`SELECT episode_id,label,created_at FROM activity_annotations WHERE episode_id IN (${placeholders(count)}) ORDER BY label`)
      annotationBatchStmts.set(count, cached)
    }
    return cached
  }

  const assertOpen = (): void => {
    if (closed) throw new Error('ABS activity repository is closed')
  }

  const transaction = <T>(fn: () => T): T => {
    assertOpen()
    if (readOnly) throw new Error('ABS_ACTIVITY_READ_ONLY')
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  return {
    recordActionSelection(input: Record<string, unknown>) {
      assertOpen()
      const at = iso(input.at)
      const intent = input.intent == null ? null : String(input.intent)
      if (intent !== null && !ACTION_INTENTS.has(intent)) throw new TypeError('Invalid ABS action intent')
      const reason = text(input.reason, 64, 'action selection reason')
      const rawScore = input.score
      if (rawScore != null && (typeof rawScore !== 'number' || !Number.isFinite(rawScore) || rawScore < 0 || rawScore > 1)) {
        throw new TypeError('Invalid ABS action score')
      }
      return transaction(() => {
        const episodeId = text(input.episodeId, 128, 'episode id')
        const prior = decodeActionSelection(stmt.selectionByEpisode.get(episodeId))
        if (prior) return { ...prior, created: false }
        let status: string
        let finalReason = reason
        if (intent == null) status = 'suppressed'
        else if (input.mode === 'shadow') status = 'preview'
        else if (input.mode !== 'active') {
          status = 'suppressed'
          finalReason = 'mode_off'
        } else status = 'reserved'
        if (!ACTION_STATUSES.has(status)) throw new Error('Invalid ABS action dispatch status')
        const selectionId = text(input.selectionId, 128, 'action selection id')
        const reviewId = optText(input.reviewId, 128, 'review id')
        const sessionId = optText(input.sessionId, 256, 'session id')
        const messageId = optText(input.messageId, 128, 'action message id')
        const score = typeof rawScore === 'number' ? rawScore : null
        const workStreakId = asOptStr(input.workStreakId)
        stmt.insertSelection.run(
          selectionId, episodeId, reviewId, sessionId, messageId, intent, finalReason,
          score, status, workStreakId, at,
        )
        return {
          selectionId, episodeId, reviewId, sessionId, messageId, intent,
          reason: finalReason, score, dispatchStatus: status, workStreakId,
          selectedAt: at, visibleAt: null, created: true,
        }
      })
    },
    resolveActionSelection({
      selectionId,
      dispatchStatus,
      at,
      reason = null,
    }: { selectionId: string; dispatchStatus: string; at: string | number | Date; reason?: string | null }) {
      assertOpen()
      if (!RESOLUTIONS.has(dispatchStatus)) throw new TypeError('Invalid ABS action resolution')
      const when = iso(at)
      const why = optText(reason, 64, 'action resolution reason')
      return transaction(() => {
        const row = stmt.selectionById.get(text(selectionId, 128, 'action selection id'))
        if (!row) return null
        if (row.dispatch_status !== 'reserved') return decodeActionSelection(row)
        stmt.resolveSelection.run(dispatchStatus, when, why, row.selection_id)
        return decodeActionSelection(stmt.selectionById.get(row.selection_id))
      })
    },
    findActionSelection({
      selectionId,
      sessionId,
      messageId,
    }: { selectionId: string; sessionId: string; messageId: string }): AbsFoundSelectionRecord | null {
      assertOpen()
      const sid = text(selectionId, 128, 'action selection id')
      const sess = text(sessionId, 256, 'session id')
      const mid = text(messageId, 128, 'action message id')
      const decoded = decodeActionSelection(stmt.selectionByTriple.get(sid, sess, mid))
      if (!decoded) return null
      return {
        ...decoded,
        selectionId: sid,
        sessionId: sess,
        messageId: mid,
      }
    },
    markActionVisible({
      selectionId,
      reviewId,
      sessionId,
      turn,
      at,
    }: { selectionId: unknown; reviewId: unknown; sessionId: unknown; turn: unknown; at: unknown }): boolean {
      assertOpen()
      if (typeof turn !== 'number' || !Number.isSafeInteger(turn)) return false
      return Number(stmt.markVisible.run(
        iso(at),
        turn,
        text(selectionId, 128, 'action selection id'),
        text(reviewId, 128, 'review id'),
        text(sessionId, 256, 'session id'),
      ).changes) > 0
    },
    actionContext(): { remindedWorkStreakIds: string[] } {
      assertOpen()
      const ids: string[] = []
      // Perception's run-scoped streak id is globally unique within its
      // producer. A Fish session rebinding must not permit a second reminder
      // for the same observed streak.
      for (const row of stmt.remindedStreaks.all()) {
        if (typeof row.work_streak_id === 'string') ids.push(row.work_streak_id)
      }
      return { remindedWorkStreakIds: ids }
    },
    /** Latest enqueued selection of `intent`: its real time and the score recorded then. */
    lastEnqueued(intent: string): { at: string | null; score: number | null } {
      assertOpen()
      if (!ACTION_INTENTS.has(intent)) throw new TypeError('Invalid ABS action intent')
      const row = stmt.lastEnqueued.get(intent)
      return { at: optStr(row?.at), score: optNum(row?.score) }
    },
    /** The latest selected intent (any status) among `intents`; null when none. */
    lastIntentAmong(intents: readonly string[]): string | null {
      assertOpen()
      if (!Array.isArray(intents) || !isValidIntentList(intents)) {
        throw new TypeError('Invalid ABS action intents')
      }
      return optStr(getIntentAmongStmt(intents.length).get(...intents)?.intent)
    },
    recordWake(episode: Record<string, unknown>): boolean {
      assertOpen()
      const wakeAt = iso(episode.wakeAt)
      const episodeId = text(episode.episodeId, 128, 'episode id')
      if (typeof episode.reviewStatus !== 'string' || !REVIEW_STATUSES.has(episode.reviewStatus)) {
        throw new TypeError('Invalid review status')
      }
      const state = isRecord(episode.stateAtWake) ? episode.stateAtWake : {}
      const mode = typeof episode.mode === 'string' ? episode.mode : null
      return Number(stmt.upsertWake.run(
        episodeId,
        wakeAt,
        text(episode.cause, 64, 'wake cause'),
        mode,
        text(episode.gateReason, 64, 'gate reason'),
        asOptStr(episode.reviewId),
        episode.reviewStatus,
        asOptStr(episode.sessionId),
        asOptStr(episode.messageId),
        typeof episode.turnStatus === 'string' ? episode.turnStatus : 'unknown',
        typeof episode.claimedStatus === 'string' ? episode.claimedStatus : 'not_claimed',
        typeof episode.inputStatus === 'string' ? episode.inputStatus : 'not_appended',
        typeof episode.attribution === 'string' ? episode.attribution : 'unlinked',
        asOptNum(state.social),
      ).changes) > 0
    },
    recordEvidence(evidence: Record<string, unknown>): boolean {
      assertOpen()
      text(evidence.evidenceId, 256, 'evidence id')
      if (
        typeof evidence.status !== 'string' ||
        !STATUSES.has(evidence.status) ||
        typeof evidence.attribution !== 'string' ||
        !ATTRIBUTIONS.has(evidence.attribution)
      ) {
        throw new TypeError('Invalid activity evidence')
      }
      const sessionId = text(evidence.sessionId, 256, 'session id')
      const callId = text(evidence.callId, 256, 'tool call id')
      const callSeq = typeof evidence.callSeq === 'number' ? evidence.callSeq : null
      const resultSeq = asOptNum(evidence.resultSeq)
      const row = stmt.findEvidence.get(sessionId, callSeq, callId)
      if (!row) return false
      const attribution = row.attribution === 'mixed' ? 'mixed' : evidence.attribution
      return Number(stmt.updateEvidence.run(
        evidence.status,
        resultSeq,
        iso(evidence.at),
        attribution,
        Math.max(0, Number(evidence.sources) || 0),
        row.evidence_id,
      ).changes) > 0
    },
    recordAttempt(attempt: Record<string, unknown>): boolean {
      assertOpen()
      if (typeof attempt.attribution !== 'string' || !ATTRIBUTIONS.has(attempt.attribution)) {
        throw new TypeError('Invalid activity attribution')
      }
      const sessionId = text(attempt.sessionId, 256, 'session id')
      const callId = text(attempt.callId, 256, 'tool call id')
      const reviewId = asOptStr(attempt.reviewId)
      const episode = reviewId ? stmt.findEpisodeForAttempt.get(reviewId, sessionId) : null
      if (!episode) return false
      const attribution = episode.attribution === 'mixed' ? 'mixed' : attempt.attribution
      return Number(stmt.insertAttempt.run(
        text(attempt.evidenceId, 256, 'evidence id'),
        episode.episode_id,
        sessionId,
        asOptNum(attempt.turn),
        asOptNum(attempt.seq),
        callId,
        text(attempt.activity, 64, 'activity kind'),
        iso(attempt.at),
        attribution,
      ).changes) > 0
    },
    recordTurn({
      reviewId,
      sessionId,
      turn,
      status,
      attribution,
      claimStatus = 'claimed',
      inputStatus = 'pending',
      diagnostic = null,
    }: AbsTurnRecordInput): boolean {
      assertOpen()
      if (typeof status !== 'string' || !TURN_STATUSES.has(status) || typeof attribution !== 'string' || !ATTRIBUTIONS.has(attribution)) {
        throw new TypeError('Invalid activity turn')
      }
      if (!CLAIM_STATUSES.has(claimStatus) || !INPUT_STATUSES.has(inputStatus)) {
        throw new TypeError('Invalid activity input state')
      }
      let diagPhase: string | null = null
      let diagCode: string | null = null
      if (diagnostic != null) {
        if (
          !isRecord(diagnostic) ||
          typeof diagnostic.phase !== 'string' ||
          typeof diagnostic.code !== 'string' ||
          !TURN_DIAGNOSTIC_PHASES.has(diagnostic.phase) ||
          !TURN_DIAGNOSTIC_CODES.has(diagnostic.code)
        ) {
          throw new TypeError('Invalid activity turn diagnostic')
        }
        diagPhase = diagnostic.phase
        diagCode = diagnostic.code
      }
      const turnParam = typeof turn === 'number' && Number.isSafeInteger(turn) ? turn : null
      const turnMatch = typeof turn === 'number' ? turn : null
      const rev = asOptStr(reviewId)
      const sess = asOptStr(sessionId)
      const changed = Number(stmt.updateTurn.run(
        turnParam,
        status,
        attribution,
        attribution,
        claimStatus,
        inputStatus,
        diagPhase,
        diagCode,
        rev,
        sess,
        turnMatch,
      ).changes) > 0
      if (changed && attribution === 'mixed') {
        const episode = stmt.findEpisodeIdByReview.get(rev, sess)
        if (episode) stmt.markEvidenceMixed.run(episode.episode_id, turnMatch)
      }
      return changed
    },
    setAnnotation({
      episodeId,
      label,
      active,
      at,
    }: { episodeId: unknown; label: unknown; active: unknown; at: string }) {
      assertOpen()
      if (typeof episodeId !== 'string' || typeof label !== 'string' || !LABELS.has(label) || typeof active !== 'boolean') {
        throw new TypeError('Invalid activity annotation')
      }
      const when = iso(at)
      return transaction(() => {
        if (!stmt.episodeExists.get(episodeId)) throw new Error('ABS_ACTIVITY_NOT_FOUND')
        if (active) stmt.insertAnnotation.run(episodeId, label, when)
        else stmt.deleteAnnotation.run(episodeId, label)
        return { activityId: episodeId, label, active, at: when }
      })
    },
    query({
      from,
      to,
      limit = 100,
      now = Date.now(),
      snapshotAt = now,
      snapshotSeq,
      beforeWakeAt,
      beforeEpisodeId,
      outcome,
    }: Record<string, unknown> = {}) {
      assertOpen()
      const start = iso(from)
      const end = iso(to)
      const snapshot = iso(snapshotAt)
      if (Date.parse(end) <= Date.parse(start)) throw new TypeError('Invalid activity window')
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new TypeError('Invalid activity limit')
      }
      if ((beforeWakeAt == null) !== (beforeEpisodeId == null)) throw new TypeError('Invalid activity cursor')
      const cursorWakeAt = beforeWakeAt == null ? null : iso(beforeWakeAt)
      const cursorEpisodeId = beforeEpisodeId == null ? null : beforeEpisodeId
      if (beforeWakeAt != null) {
        if (typeof cursorEpisodeId !== 'string' || !cursorEpisodeId || cursorEpisodeId.length > 160) {
          throw new TypeError('Invalid activity cursor')
        }
        if (snapshotSeq == null) throw new TypeError('Activity cursor requires snapshot sequence')
      }
      const outcomeParam = outcome == null ? null : String(outcome)
      if (outcomeParam !== null && !RESULTS.has(outcomeParam)) throw new TypeError('Invalid activity outcome')
      const highWater = Number(stmt.highWater.get()?.value ?? 0)
      const pageSnapshot = snapshotSeq == null ? highWater : snapshotSeq
      if (typeof pageSnapshot !== 'number' || !Number.isSafeInteger(pageSnapshot) || pageSnapshot < 0 || pageSnapshot > highWater) {
        throw new TypeError('Invalid activity snapshot sequence')
      }
      const rowsWithLookahead = stmt.queryEpisodes.all(
        start, end, pageSnapshot, outcomeParam, outcomeParam,
        cursorWakeAt, cursorWakeAt, cursorWakeAt, asOptStr(cursorEpisodeId),
        limit + 1,
      )
      const hasMore = rowsWithLookahead.length > limit
      const rows = hasMore ? rowsWithLookahead.slice(0, limit) : rowsWithLookahead

      const evidenceByEpisode = new Map<string, Array<{
        id: string
        kind: string
        status: string
        at: string
        sessionId: string
        turn: number | null
        seq: number
        resultSeq: number | null
        callId: string | null
        source: 'host_observed'
        attribution: string
        sources: number
      }>>()
      const annotationsByEpisode = new Map<string, Array<{ label: string; at: string }>>()

      if (rows.length > 0) {
        const episodeIds = rows.map((row) => String(row.episode_id))
        const evidenceRows = getEvidenceBatchStmt(episodeIds.length).all(...episodeIds)
        for (const item of evidenceRows) {
          const epId = String(item.episode_id)
          let list = evidenceByEpisode.get(epId)
          if (!list) { list = []; evidenceByEpisode.set(epId, list) }
          list.push({
            id: String(item.evidence_id),
            kind: String(item.activity_kind),
            status: String(item.result_status),
            at: String(item.observed_at),
            sessionId: String(item.session_id),
            turn: optNum(item.turn_number),
            seq: Number(item.source_seq),
            resultSeq: optNum(item.result_seq),
            callId: optStr(item.source_call_id),
            source: 'host_observed',
            attribution: String(item.attribution),
            sources: Number(item.source_count),
          })
        }
        const annotationRows = getAnnotationBatchStmt(episodeIds.length).all(...episodeIds)
        for (const item of annotationRows) {
          const epId = String(item.episode_id)
          let list = annotationsByEpisode.get(epId)
          if (!list) { list = []; annotationsByEpisode.set(epId, list) }
          list.push({ label: String(item.label), at: String(item.created_at) })
        }
      }

      const episodes = rows.map((row) => {
        const epId = String(row.episode_id)
        const turnNumber = optNum(row.turn_number)
        const turnDiagnosticCode = optStr(row.turn_diagnostic_code)
        const actionDispatchStatus = optStr(row.action_dispatch_status)
        const result = String(row.result)
        return {
          id: epId,
          wakeAt: String(row.wake_at),
          cause: String(row.cause),
          mode: String(row.mode),
          gateReason: String(row.gate_reason),
          reviewId: optStr(row.review_id),
          messageId: optStr(row.message_id),
          sessionId: optStr(row.session_id),
          turn: turnNumber,
          reviewStatus: String(row.review_status),
          claimedStatus: String(row.claimed_status),
          inputStatus: String(row.input_status),
          turnStatus: String(row.turn_status),
          turnDiagnostic: turnDiagnosticCode
            ? { phase: optStr(row.turn_diagnostic_phase), code: turnDiagnosticCode }
            : null,
          attribution: String(row.attribution),
          stateAtWake: { socialSatisfaction: optNum(row.social_satisfaction) },
          actionSelection: actionDispatchStatus
            ? {
                intent: optStr(row.action_intent),
                reason: String(row.action_reason),
                score: optNum(row.action_score),
                dispatchStatus: actionDispatchStatus,
                selectedAt: String(row.action_selected_at),
                visibleAt: row.attribution === 'self_review' && optNum(row.action_visible_turn) === turnNumber
                  ? optStr(row.action_visible_at)
                  : null,
                resolvedAt: optStr(row.action_resolved_at),
                resolutionReason: optStr(row.action_resolution_reason),
              }
            : null,
          result,
          outcome: result,
          outcomeSummary: null,
          evidence: evidenceByEpisode.get(epId) ?? [],
          annotations: annotationsByEpisode.get(epId) ?? [],
        }
      })

      const dayTotal = Number(stmt.dayTotal.get(start, end)?.count ?? 0)
      const pageTotal = outcomeParam === null && pageSnapshot === highWater
        ? dayTotal
        : Number(stmt.pageTotal.get(start, end, pageSnapshot, outcomeParam, outcomeParam)?.count ?? 0)
      const countRows = stmt.resultCounts.all(start, end)
      const actionRows = stmt.actionCounts.all(start, end)
      const byIntent: Record<string, number> = {}
      const byStatus: Record<string, number> = {}
      let actionTotal = 0
      for (const row of actionRows) {
        const count = Number(row.count)
        const intent = String(row.intent)
        const status = String(row.dispatch_status)
        actionTotal += count
        byIntent[intent] = (byIntent[intent] ?? 0) + count
        byStatus[status] = (byStatus[status] ?? 0) + count
      }
      const actionSelections = { total: actionTotal, byIntent, byStatus }
      const countByResult: Record<string, number> = {}
      for (const row of countRows) countByResult[String(row.result)] = Number(row.count)
      const verifiedCount = countByResult.verified ?? 0
      const failedCount = countByResult.failed ?? 0
      const noActionCount = countByResult.no_action ?? 0
      const knownUnknown = countByResult.unknown ?? 0
      const notStarted = countByResult.not_started ?? 0
      const opportunities = verifiedCount + failedCount + noActionCount + knownUnknown

      const windows = stmt.runtimeWindows.all(end, start)
      const nowValue = asTimestamp(now) ?? Date.now()
      const nowAt = new Date(nowValue).toISOString()
      const endBound = Date.parse(end)
      const fromBound = Date.parse(start)
      const coverageBound = Math.max(fromBound, Math.min(endBound, Date.parse(nowAt)))
      const gaps: Array<{ from: string; to: string }> = []
      let cursor = fromBound
      const runtimeWindows: Array<{ from: string; to: string; endReason: string | null }> = []
      for (const win of windows) {
        const winStart = Date.parse(String(win.started_at))
        const winEndedAt = optStr(win.ended_at)
        const winEnd = winEndedAt ? Date.parse(winEndedAt) : coverageBound
        const left = Math.max(fromBound, winStart)
        const right = Math.min(coverageBound, winEnd)
        if (right > left) {
          if (left > cursor) gaps.push({ from: new Date(cursor).toISOString(), to: new Date(left).toISOString() })
          cursor = Math.max(cursor, right)
        }
        if (right >= left) {
          runtimeWindows.push({
            from: new Date(left).toISOString(),
            to: new Date(right).toISOString(),
            endReason: optStr(win.end_reason),
          })
        }
      }
      if (cursor < coverageBound) {
        gaps.push({ from: new Date(cursor).toISOString(), to: new Date(coverageBound).toISOString() })
      }
      let gapMs = 0
      for (const gap of gaps) {
        const gapTo = Date.parse(gap.to)
        if (gapTo <= coverageBound) gapMs += gapTo - Date.parse(gap.from)
      }
      const coveredMs = Math.max(0, coverageBound - fromBound - gapMs)
      const tail = rows.at(-1)
      return {
        window: {
          from: start,
          to: new Date(coverageBound).toISOString(),
          requestedTo: end,
          timeZone: 'Asia/Shanghai',
          coverageStart: runtimeWindows[0]?.from ?? null,
          coverageEnd: runtimeWindows.at(-1)?.to ?? null,
          observedThrough: new Date(coverageBound).toISOString(),
          runtimeWindows,
          coveredMs,
          gaps,
          complete: gaps.length === 0,
        },
        summary: {
          episodes: opportunities,
          opportunities,
          totalWakes: dayTotal,
          notStarted,
          verified: verifiedCount,
          failed: failedCount,
          noAction: noActionCount,
          unknown: knownUnknown,
          actionSelections,
        },
        episodes,
        page: {
          limit,
          total: pageTotal,
          hasMore,
          snapshotAt: snapshot,
          snapshotSeq: pageSnapshot,
          outcome: outcomeParam,
          nextCursor: hasMore && tail ? { wakeAt: String(tail.wake_at), episodeId: String(tail.episode_id) } : null,
        },
      }
    },
    startRuntime({ runtimeId = randomUUID(), at }: { runtimeId?: string; at: string | number | Date }): string {
      assertOpen()
      const when = iso(at)
      transaction(() => {
        stmt.recoverRuntimes.run()
        stmt.insertRuntime.run(runtimeId, when, when)
      })
      return runtimeId
    },
    touchRuntime({ runtimeId, at }: { runtimeId: string | null | undefined; at: string | number | Date }): boolean {
      assertOpen()
      if (typeof runtimeId !== 'string') return false
      return Number(stmt.touchRuntime.run(iso(at), runtimeId).changes) > 0
    },
    closeRuntime({ runtimeId, at }: { runtimeId: string; at: string | number | Date }): boolean {
      assertOpen()
      const when = iso(at)
      return Number(stmt.closeRuntime.run(when, when, runtimeId).changes) > 0
    },
    recoverOpen(): number {
      assertOpen()
      return Number(stmt.recoverOpen.run().changes)
    },
    prune({ before }: { before: string | number | Date }): number | bigint {
      assertOpen()
      const cutoff = iso(before)
      return transaction(() => {
        const removed = stmt.pruneEpisodes.run(cutoff).changes
        stmt.pruneRuntimes.run(cutoff)
        return removed
      })
    },
    close(): void {
      if (closed) return
      try {
        if (!readOnly) db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {
        closed = true
        db.close()
      }
    },
  }
}
