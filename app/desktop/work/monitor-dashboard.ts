import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { mergeMonitorCalls, monitorCalls, monitorContext, toolName, type CallMonitorContextRow, type CallMonitorDraftRow, type CallMonitorStepRow } from './algorithms/call-monitor.ts'
import type { CallMonitorCallsData } from './call-monitor-types.ts'
import { readMonitorExecution } from './monitor-execution.ts'
import { combine } from './usage/algorithms/monitor-requests.ts'
import { monitorDashboard } from './algorithms/monitor-dashboard.ts'
import { monitorTaskTitle } from './algorithms/monitor-task-title.ts'
import type { ResolvedLocale } from '../../shared/i18n/storage.ts'
import type { MonitorDashboard, MonitorQuery, MonitorStatus, MonitorTask, MonitorUsage, CallMonitorProjectContextMetrics, TaskAnalysisData } from './call-monitor-types.ts'
import type { MonitorTokens } from './call-monitor-types.ts'

interface TaskTurn {
  readonly id: string
  readonly status: MonitorStatus
  readonly startedAt: string | null
  readonly updatedAt: string
  readonly isRetry: boolean | null
}

interface ConfirmedTask {
  readonly taskId: string
  readonly projectId: string
  readonly relation: MonitorTask['relation']
  readonly turns: TaskTurn[]
}

const statusOf = (value: unknown): MonitorStatus =>
  value === 'completed' || value === 'failed' || value === 'cancelled' ? value :
    ['running', 'starting', 'waiting', 'background', 'cancelling'].includes(String(value)) ? 'running' : 'unknown'
const relationOf = (value: unknown): MonitorTask['relation'] =>
  value === 'new' || value === 'continue' || value === 'refine' || value === 'review' || value === 'rework' ? value : 'unknown'

type MonitorAggregate = { readonly version: 1; readonly calls: CallMonitorCallsData }
type MonitorTimeAggregate = MonitorAggregate
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const safeAggregateName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
  value !== '.' && value !== '..' && value.length <= DESKTOP.work.monitor.maxAggregateNameChars && !/[\\/:\u0000-\u001f\u007f]/u.test(value)

function parseMonitorAggregate(value: unknown): MonitorAggregate | null {
  if (typeof value !== 'string' || value.length > DESKTOP.work.monitor.maxAggregateBytes) return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.calls) ||
        !Array.isArray(parsed.calls.tools) || !Array.isArray(parsed.calls.skills)) return null
    const names = new Set<string>()
    const tools: CallMonitorCallsData['tools'][number][] = []
    for (const row of parsed.calls.tools) {
      if (!isRecord(row) || !safeAggregateName(row.name)) return null
      const { name, count, failed, timed, total, average } = row
      if (names.has('tool:' + name) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 ||
          typeof failed !== 'number' || !Number.isSafeInteger(failed) || failed < 0 || failed > count ||
          typeof timed !== 'number' || !Number.isSafeInteger(timed) || timed < 0 || timed > count) return null
      const totalValue = total === null ? null : typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : undefined
      const averageValue = average === null ? null : typeof average === 'number' && Number.isFinite(average) && average >= 0 ? average : undefined
      if (totalValue === undefined || averageValue === undefined ||
          (timed === 0 ? totalValue !== null || averageValue !== null : totalValue === null || averageValue === null || Math.abs(averageValue - totalValue / timed) > 1e-8)) return null
      names.add('tool:' + name)
      tools.push({ name, count, failed, timed, total: totalValue, average: averageValue })
    }
    const skills: CallMonitorCallsData['skills'][number][] = []
    for (const row of parsed.calls.skills) {
      if (!isRecord(row) || !safeAggregateName(row.name)) return null
      const { name, count } = row
      if (names.has('skill:' + name) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return null
      names.add('skill:' + name)
      skills.push({ name, count })
    }
    return { version: 1, calls: { tools, skills } }
  } catch { return null }
}

function encodeMonitorAggregate(calls: CallMonitorCallsData): string | null {
  const data = JSON.stringify({ version: 1, calls } satisfies MonitorAggregate)
  if (data.length > DESKTOP.work.monitor.maxAggregateBytes || calls.tools.some(row => !safeAggregateName(row.name)) ||
      calls.skills.some(row => !safeAggregateName(row.name))) return null
  return data
}

const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
function localBucket(value: unknown): { readonly hourStart: number; readonly dayKey: string } | null {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(at)) return null
  const hour = new Date(at)
  hour.setMinutes(0, 0, 0)
  return { hourStart: hour.getTime(), dayKey: `${hour.getFullYear()}-${String(hour.getMonth() + 1).padStart(2, '0')}-${String(hour.getDate()).padStart(2, '0')}` }
}

function encodeTimeAggregate(calls: CallMonitorCallsData): string | null {
  return encodeMonitorAggregate(calls)
}

function invalidateTimeAggregates(db: DatabaseSync, projectId: string): void {
  db.prepare('DELETE FROM monitorTimeAggregate WHERE projectId=?').run(projectId)
  db.prepare('DELETE FROM monitorTimeAggregateTurn WHERE projectId=?').run(projectId)
  db.prepare('DELETE FROM monitorTimeAggregateProject WHERE projectId=?').run(projectId)
}

function addTurnToTimeAggregate(db: DatabaseSync, projectId: string, turnId: string, zone: string,
  bucket: { readonly hourStart: number; readonly dayKey: string } | null, calls: CallMonitorCallsData): boolean {
  const data = encodeMonitorAggregate(calls)
  const hasAggregate = data !== null
  if (hasAggregate && bucket) {
    const current = db.prepare('SELECT data,turns,skillTurns FROM monitorTimeAggregate WHERE projectId=? AND zone=? AND hourStart=?')
      .get(projectId, zone, bucket.hourStart)
    let nextData: string | null
    if (!current) nextData = encodeTimeAggregate(calls)
    else if (current.data === null) nextData = null
    else {
      const prior = parseMonitorAggregate(current.data)
      nextData = prior ? encodeTimeAggregate(mergeMonitorCalls([prior.calls, calls])) : null
    }
    if (nextData && nextData.length > DESKTOP.work.monitor.maxAggregateBytes) nextData = null
    db.prepare(`INSERT INTO monitorTimeAggregate(projectId,zone,hourStart,dayKey,data,turns,skillTurns) VALUES(?,?,?,?,?,1,?)
      ON CONFLICT(projectId,zone,hourStart) DO UPDATE SET data=excluded.data,
        dayKey=excluded.dayKey,turns=monitorTimeAggregate.turns+1,skillTurns=monitorTimeAggregate.skillTurns+excluded.skillTurns`)
      .run(projectId, zone, bucket.hourStart, bucket.dayKey, nextData, Number(calls.skills.length > 0))
  }
  db.prepare(`INSERT INTO monitorTimeAggregateTurn(turnId,projectId,zone,hourStart,hasAggregate) VALUES(?,?,?,?,?)
    ON CONFLICT(turnId) DO UPDATE SET projectId=excluded.projectId,zone=excluded.zone,hourStart=excluded.hourStart,hasAggregate=excluded.hasAggregate`)
    .run(turnId, projectId, zone, bucket?.hourStart ?? null, Number(hasAggregate))
  return hasAggregate
}

function aggregateTurns(db: DatabaseSync, turnIds: readonly string[], persist: boolean): Map<string, CallMonitorCallsData> {
  const callsByTurn = new Map<string, CallMonitorCallsData>()
  if (!turnIds.length) return callsByTurn
  const encoded = JSON.stringify(turnIds)
  const steps = db.prepare(`SELECT m.turnId,m.title,m.status,s.kind,s.startedAt,s.durationMs,
      CASE WHEN s.kind IN ('tool','mcp','read','command') THEN s.summary END AS summary
    FROM stepInfo s JOIN message m ON m.id=s.messageId
    WHERE m.turnId IN (SELECT value FROM json_each(?)) AND m.status IN ('completed','failed','cancelled','unknown')`).all(encoded)
    .map(row => ({ turnId: String(row.turnId), kind: String(row.kind), title: String(row.title), status: String(row.status),
      startedAt: typeof row.startedAt === 'number' ? row.startedAt : null, durationMs: typeof row.durationMs === 'number' ? row.durationMs : null,
      summary: typeof row.summary === 'string' ? row.summary : null }))
  const drafts = db.prepare(`SELECT turnId,text FROM message WHERE turnId IN (SELECT value FROM json_each(?))
    AND role='user' AND instr(text,?)>0`).all(encoded, '"skill"')
    .map(row => ({ turnId: String(row.turnId), text: String(row.text) }))
  const stepsByTurn = new Map<string, CallMonitorStepRow[]>(), draftsByTurn = new Map<string, CallMonitorDraftRow[]>()
  for (const step of steps) { const group = stepsByTurn.get(step.turnId); if (group) group.push(step); else stepsByTurn.set(step.turnId, [step]) }
  for (const draft of drafts) { const group = draftsByTurn.get(draft.turnId); if (group) group.push(draft); else draftsByTurn.set(draft.turnId, [draft]) }
  const insert = persist ? db.prepare('INSERT INTO monitorTurnAggregate(turnId,data) VALUES(?,?) ON CONFLICT(turnId) DO NOTHING') : null
  for (const turnId of turnIds) {
    const calls = monitorCalls(stepsByTurn.get(turnId) ?? [], draftsByTurn.get(turnId) ?? [])
    callsByTurn.set(turnId, calls)
    const data = encodeMonitorAggregate(calls)
    if (data) insert?.run(turnId, data)
  }
  return callsByTurn
}

/** Cursor advances over unsaveable turn aggregates too, so an overlarge row cannot spin the worker. */
export function prebuildMonitorAggregateBatch(db: DatabaseSync, cursor = 0): { readonly scanned: number; readonly cursor: number; readonly done: boolean } {
  const zone = localZone()
  const batchSize = DESKTOP.work.monitor.aggregateBatchTurns
  db.exec('BEGIN IMMEDIATE')
  try {
    const state = db.prepare('SELECT zone FROM monitorTimeAggregateState WHERE id=1').get()
    if (state && state.zone !== zone) {
      db.exec('DELETE FROM monitorTimeAggregate; DELETE FROM monitorTimeAggregateTurn; DELETE FROM monitorTimeAggregateProject;')
      db.prepare('UPDATE monitorTimeAggregateState SET zone=? WHERE id=1').run(zone)
    } else if (!state) {
      // Do not merge persisted buckets from an unknown older timezone layout.
      db.exec('DELETE FROM monitorTimeAggregate; DELETE FROM monitorTimeAggregateTurn; DELETE FROM monitorTimeAggregateProject;')
      db.prepare('INSERT INTO monitorTimeAggregateState(id,zone) VALUES(1,?)').run(zone)
    }
    const rows = db.prepare(`SELECT t.rowid AS rowid,t.id,t.startedAt,h.projectId,a.data,
        m.turnId AS mappedTurn,m.hasAggregate
      FROM turn t JOIN thread h ON h.id=t.threadId
      LEFT JOIN monitorTurnAggregate a ON a.turnId=t.id
      LEFT JOIN monitorTimeAggregateTurn m ON m.turnId=t.id AND m.zone=?
      WHERE t.rowid>? AND (m.turnId IS NULL OR m.projectId<>h.projectId OR (m.hasAggregate=1 AND a.turnId IS NULL))
      ORDER BY t.rowid LIMIT ?`).all(zone, cursor, batchSize)
    if (!rows.length) {
      db.prepare(`INSERT OR IGNORE INTO monitorTimeAggregateProject(projectId,zone)
        SELECT p.id,? FROM project p WHERE NOT EXISTS (
          SELECT 1 FROM thread h JOIN turn t ON t.threadId=h.id
          LEFT JOIN monitorTimeAggregateTurn m ON m.turnId=t.id AND m.zone=?
          WHERE h.projectId=p.id AND m.turnId IS NULL
        )`).run(zone, zone)
      db.exec('COMMIT')
      return { scanned: 0, cursor: 0, done: true }
    }
    const invalid = rows.filter(row => !parseMonitorAggregate(row.data)).map(row => String(row.id))
    if (invalid.length) db.prepare(`DELETE FROM monitorTurnAggregate WHERE turnId IN (SELECT value FROM json_each(?))`).run(JSON.stringify(invalid))
    const rebuilt = aggregateTurns(db, invalid, true)
    const rebuiltSet = new Set(rebuilt.keys())
    for (const row of rows) {
      const turnId = String(row.id)
      const cached = parseMonitorAggregate(row.data)
      const calls = cached?.calls ?? rebuilt.get(turnId) ?? { tools: [], skills: [] }
      const projectId = String(row.projectId)
      if (row.mappedTurn && row.hasAggregate === 1 && !cached) invalidateTimeAggregates(db, projectId)
      addTurnToTimeAggregate(db, projectId, turnId, zone, localBucket(row.startedAt), calls)
      // A result that exceeds the row limit is recorded as a known live-fallback member.
      if (!cached && !rebuiltSet.has(turnId)) throw new Error('monitor turn aggregate rebuild was interrupted')
    }
    db.exec('COMMIT')
    return { scanned: rows.length, cursor: Number(rows.at(-1)?.rowid ?? cursor), done: rows.length < batchSize }
  } catch (error) {
    if (db.isTransaction) { try { db.exec('ROLLBACK') } catch {} }
    throw error
  }
}

export function createMonitorDashboardPrebuilder(db: DatabaseSync): { start(): void; close(): void } {
  let closed = false, scheduled = false, cursor = 0, timer: ReturnType<typeof setTimeout> | undefined
  const schedule = () => {
    if (closed || scheduled) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      if (closed) return
      try {
        const batch = prebuildMonitorAggregateBatch(db, cursor)
        cursor = batch.cursor
        if (batch.scanned > 0) { schedule(); return }
        cursor = 0
      } catch { /* The next idle pass retries; monitor reads retain their live fallback. */ }
      timer = setTimeout(schedule, DESKTOP.work.monitor.aggregateRefreshMs)
      timer.unref?.()
    })
  }
  return {
    start: schedule,
    close() { closed = true; if (timer) clearTimeout(timer) },
  }
}

type MonitorTimeReadResult = {
  readonly calls: CallMonitorCallsData
  readonly skillTurns: number
  readonly fallbackTurns: readonly string[]
  readonly bucketedTaskTurns: ReadonlySet<string>
}

function localDateKey(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function readMonitorTimeAggregates(db: DatabaseSync, query: MonitorQuery, bounds: { since: string; until: string } | null,
  turnClauses: readonly string[], turnParams: readonly (string | number)[], taskTurnIds: readonly string[]): MonitorTimeReadResult {
  const empty: CallMonitorCallsData = { tools: [], skills: [] }
  const hasBuckets = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitorTimeAggregate'").get()
  const hasProjects = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitorTimeAggregateProject'").get()
  const hasMembers = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitorTimeAggregateTurn'").get()
  if (!hasBuckets || !hasProjects || !hasMembers) {
    const fallbackTurns = db.prepare(`SELECT t.id FROM turn t JOIN thread h ON h.id=t.threadId WHERE ${turnClauses.join(' AND ')}`)
      .all(...turnParams).map(row => String(row.id))
    return { calls: empty, skillTurns: 0, fallbackTurns, bucketedTaskTurns: new Set() }
  }
  const zone = localZone()
  const rangeComplete = !bounds || [bounds.since, bounds.until].every(value => {
    const date = new Date(value)
    return date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0 && date.getMilliseconds() === 0
  })
  const bucketClauses = ['b.zone=?', 'p.zone=?', 'b.projectId=p.projectId', 'b.data IS NOT NULL']
  const bucketParams: (string | number)[] = [zone, zone]
  if (query.projectId) { bucketClauses.push('b.projectId=?'); bucketParams.push(query.projectId) }
  if (bounds && rangeComplete) {
    bucketClauses.push('b.dayKey>=?', 'b.dayKey<?')
    bucketParams.push(localDateKey(Date.parse(bounds.since)), localDateKey(Date.parse(bounds.until)))
  }
  const buckets: { projectId: string; hourStart: number; calls: CallMonitorCallsData; skillTurns: number }[] = []
  const bucketRows = rangeComplete ? db.prepare(`SELECT b.projectId,b.zone,b.hourStart,b.data,b.skillTurns FROM monitorTimeAggregate b
      JOIN monitorTimeAggregateProject p ON p.projectId=b.projectId AND p.zone=b.zone
      WHERE ${bucketClauses.join(' AND ')}`).all(...bucketParams) : []
  for (const row of bucketRows) {
    const hourStart = Number(row.hourStart)
    const aggregate = parseMonitorAggregate(row.data)
    if (!aggregate) {
      db.prepare('DELETE FROM monitorTimeAggregate WHERE projectId=? AND zone=? AND hourStart=?').run(String(row.projectId), zone, hourStart)
      db.prepare('DELETE FROM monitorTimeAggregateTurn WHERE projectId=? AND zone=? AND hourStart=?').run(String(row.projectId), zone, hourStart)
      continue
    }
    buckets.push({ projectId: String(row.projectId), hourStart, calls: aggregate.calls,
      skillTurns: typeof row.skillTurns === 'number' ? row.skillTurns : Number(row.skillTurns ?? 0) })
  }
  const fallbackJoins = `FROM turn t JOIN thread h ON h.id=t.threadId
      LEFT JOIN monitorTimeAggregateProject p ON p.projectId=h.projectId AND p.zone=?
      LEFT JOIN monitorTimeAggregateTurn m ON m.turnId=t.id AND m.projectId=h.projectId AND m.zone=?
      LEFT JOIN monitorTimeAggregate b ON b.projectId=h.projectId AND b.zone=m.zone AND b.hourStart=m.hourStart AND b.data IS NOT NULL
        ${bounds && rangeComplete ? 'AND b.dayKey>=? AND b.dayKey<?' : ''}`
  const fallbackJoinParams: (string | number)[] = [zone, zone,
    ...(bounds && rangeComplete ? [localDateKey(Date.parse(bounds.since)), localDateKey(Date.parse(bounds.until))] : [])]
  const hasTurnCache = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitorTurnAggregate'").get())
  const turnCacheJoin = hasTurnCache ? 'LEFT JOIN monitorTurnAggregate a ON a.turnId=t.id' : ''
  const invalidTurnCache = hasTurnCache
    ? `OR (m.hasAggregate=1 AND (a.turnId IS NULL OR
        coalesce(CASE WHEN json_valid(a.data) THEN json_extract(a.data,'$.version') END,0)<>1 OR
        coalesce(CASE WHEN json_valid(a.data) THEN json_type(a.data,'$.calls.tools') END,'')<>'array' OR
        coalesce(CASE WHEN json_valid(a.data) THEN json_type(a.data,'$.calls.skills') END,'')<>'array'))`
    : ''
  const fallbackTurns = db.prepare(`SELECT t.id ${fallbackJoins} ${turnCacheJoin} WHERE ${turnClauses.join(' AND ')}
      AND (${rangeComplete ? `p.projectId IS NULL OR m.turnId IS NULL OR m.hasAggregate=0 OR m.hourStart IS NULL OR b.projectId IS NULL
        ${invalidTurnCache}` : '1=1'})`)
    .all(...fallbackJoinParams, ...turnParams).map(row => String(row.id))
  const bucketedTaskTurns = new Set<string>()
  if (rangeComplete && taskTurnIds.length) {
    const memberQuery = db.prepare(`SELECT m.turnId,m.projectId,m.hourStart FROM turn t JOIN thread h ON h.id=t.threadId
        JOIN monitorTimeAggregateTurn m ON m.turnId=t.id AND m.projectId=h.projectId AND m.zone=? AND m.hasAggregate=1
        JOIN monitorTimeAggregateProject p ON p.projectId=h.projectId AND p.zone=m.zone
        JOIN monitorTimeAggregate b ON b.projectId=h.projectId AND b.zone=m.zone AND b.hourStart=m.hourStart AND b.data IS NOT NULL
          ${bounds ? 'AND b.dayKey>=? AND b.dayKey<?' : ''}
        WHERE t.id IN (SELECT value FROM json_each(?))`)
    for (let offset = 0; offset < taskTurnIds.length; offset += DESKTOP.work.monitor.aggregateBatchTurns) {
      const members = memberQuery.all(zone,
        ...(bounds ? [localDateKey(Date.parse(bounds.since)), localDateKey(Date.parse(bounds.until))] : []),
        JSON.stringify(taskTurnIds.slice(offset, offset + DESKTOP.work.monitor.aggregateBatchTurns)))
      for (const member of members) if (member.hourStart !== null) bucketedTaskTurns.add(String(member.turnId))
    }
  }
  return {
    calls: mergeMonitorCalls(buckets.map(row => row.calls)),
    skillTurns: buckets.reduce((sum, row) => sum + row.skillTurns, 0),
    fallbackTurns,
    bucketedTaskTurns,
  }
}

type MonitorAggregateIdsResult = { readonly callsByTurn: ReadonlyMap<string, CallMonitorCallsData>; readonly invalidated: boolean }

function readMonitorAggregateIds(db: DatabaseSync, turnIds: readonly string[], persistent: boolean): MonitorAggregateIdsResult {
  const callsByTurn = new Map<string, CallMonitorCallsData>()
  if (!turnIds.length) return { callsByTurn, invalidated: false }
  let missing: string[] = []
  let invalidated = false
  const uniqueIds = [...new Set(turnIds)]
  const batchSize = DESKTOP.work.monitor.aggregateBatchTurns
  for (let offset = 0; offset < uniqueIds.length; offset += batchSize) {
    const batch = uniqueIds.slice(offset, offset + batchSize)
    const rows = persistent
      ? db.prepare(`SELECT t.id,a.data FROM turn t LEFT JOIN monitorTurnAggregate a ON a.turnId=t.id
          WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(batch))
      : db.prepare(`SELECT t.id,NULL AS data FROM turn t WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(batch))
    missing = []
    for (const row of rows) {
      const turnId = String(row.id)
      const cached = parseMonitorAggregate(row.data)
      if (cached) callsByTurn.set(turnId, cached.calls)
      else {
        if (persistent && row.data !== null) { db.prepare('DELETE FROM monitorTurnAggregate WHERE turnId=?').run(turnId); invalidated = true }
        missing.push(turnId)
      }
    }
    for (const [turnId, calls] of aggregateTurns(db, missing, persistent)) callsByTurn.set(turnId, calls)
  }
  return { callsByTurn, invalidated }
}

function readMonitorAggregates(db: DatabaseSync, query: MonitorQuery, bounds: { since: string; until: string } | null,
  turnClauses: readonly string[], turnParams: readonly (string | number)[], taskTurnIds: readonly string[], persistent: boolean): {
    readonly turns: number; readonly callsByTurn: ReadonlyMap<string, CallMonitorCallsData>; readonly time: MonitorTimeReadResult
  } {
  const read = () => {
    const turnCount = Number(db.prepare(`SELECT count(*) AS turns FROM turn t JOIN thread h ON h.id=t.threadId
      WHERE ${turnClauses.join(' AND ')}`).get(...turnParams)?.turns ?? 0)
    let time = readMonitorTimeAggregates(db, query, bounds, turnClauses, turnParams, taskTurnIds)
    let needed = [...new Set([...time.fallbackTurns, ...taskTurnIds])]
    let aggregateRows = readMonitorAggregateIds(db, needed, persistent)
    // A malformed cached turn can invalidate a bucket through its delete trigger.
    // Re-read coverage in the same transaction so the current result never mixes stale bucket data.
    if (aggregateRows.invalidated) {
      time = readMonitorTimeAggregates(db, query, bounds, turnClauses, turnParams, taskTurnIds)
      needed = [...new Set([...time.fallbackTurns, ...taskTurnIds])]
      aggregateRows = readMonitorAggregateIds(db, needed, persistent)
    }
    return { turns: turnCount, callsByTurn: aggregateRows.callsByTurn, time }
  }
  if (db.isTransaction) return read()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = read()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) { try { db.exec('ROLLBACK') } catch {} }
    throw error
  }
}

export function parseMonitorQuery(value: unknown): MonitorQuery | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const input: Record<string, unknown> = Object.fromEntries(Object.entries(value))
  const allowed = new Set(['days', 'projectId', 'taskId', 'search', 'status', 'sort', 'direction', 'page', 'refresh', 'waitForUsage'])
  if (Object.keys(input).some(key => !allowed.has(key))) return null
  if (input.days !== 0 && input.days !== 7 && input.days !== 14 && input.days !== 30) return null
  for (const id of [input.projectId, input.taskId]) {
    if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 128 || /[\u0000-\u001f\u007f]/u.test(id))) return null
  }
  if (input.search !== undefined && (typeof input.search !== 'string' || input.search.length > DESKTOP.work.monitor.maxSearch)) return null
  if (input.status !== undefined && input.status !== 'completed' && input.status !== 'failed' && input.status !== 'running' && input.status !== 'cancelled' && input.status !== 'unknown') return null
  if (input.sort !== undefined && input.sort !== 'time' && input.sort !== 'duration' && input.sort !== 'tools' && input.sort !== 'tokens') return null
  if (input.direction !== undefined && input.direction !== 1 && input.direction !== -1) return null
  if (input.page !== undefined && (typeof input.page !== 'number' || !Number.isSafeInteger(input.page) || input.page < 0 || input.page > 100000)) return null
  if (input.refresh !== undefined && typeof input.refresh !== 'boolean') return null
  if (input.waitForUsage !== undefined && typeof input.waitForUsage !== 'boolean') return null
  return {
    days: input.days,
    ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}),
    ...(typeof input.taskId === 'string' ? { taskId: input.taskId } : {}),
    ...(typeof input.search === 'string' ? { search: input.search } : {}),
    ...(input.status === 'completed' || input.status === 'failed' || input.status === 'running' || input.status === 'cancelled' || input.status === 'unknown' ? { status: input.status } : {}),
    ...(input.sort === 'time' || input.sort === 'duration' || input.sort === 'tools' || input.sort === 'tokens' ? { sort: input.sort } : {}),
    ...(input.direction === 1 || input.direction === -1 ? { direction: input.direction } : {}),
    ...(typeof input.page === 'number' ? { page: input.page } : {}),
    ...(typeof input.refresh === 'boolean' ? { refresh: input.refresh } : {}),
    ...(typeof input.waitForUsage === 'boolean' ? { waitForUsage: input.waitForUsage } : {}),
  }
}

export function monitorDateBounds(days: MonitorQuery['days'], now: number): { since: string; until: string } | null {
  if (days === 0) return null
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - days + 1)
  const end = new Date(now)
  end.setHours(0, 0, 0, 0)
  end.setDate(end.getDate() + 1)
  return { since: start.toISOString(), until: end.toISOString() }
}

export function readMonitorTaskTitles(
  db: DatabaseSync,
  taskIds: readonly string[],
  locale: ResolvedLocale['resolvedLocale'],
  cache: Map<string, string>,
  startedAtByTask: ReadonlyMap<string, string> = new Map(),
): void {
  const missing = [...new Set(taskIds)].filter(taskId => !cache.has(taskId))
  if (!missing.length) return
  const read = db.prepare(`SELECT requested.value AS taskId,h.title AS threadTitle,taskTurn.startedAt,i.inputId AS linkedInputId,
      CASE WHEN i.inputId IS NOT NULL THEN (SELECT m.text FROM message m WHERE m.threadId=h.id AND m.turnId=taskTurn.id
        AND m.role='user' AND m.steeredAt IS NULL ORDER BY m.seq LIMIT 1) END AS taskDraft,
      (SELECT m.turnId FROM message m WHERE m.threadId=h.id AND m.role='user' AND m.steeredAt IS NULL
        ORDER BY m.seq LIMIT 1) AS firstTurnId
    FROM json_each(?) requested
    LEFT JOIN taskAnalysis a ON a.taskId=requested.value
    LEFT JOIN thread h ON h.id=a.threadId AND h.projectId=a.projectId
    LEFT JOIN turn taskTurn ON taskTurn.id=a.taskId AND taskTurn.threadId=a.threadId
    LEFT JOIN taskAnalysisInput i ON i.taskId=a.taskId AND i.turnId=taskTurn.id AND
      i.inputId=taskTurn.inputId AND taskTurn.source='workbench'`)
  const batchSize = DESKTOP.work.monitor.aggregateBatchTurns
  for (let offset = 0; offset < missing.length; offset += batchSize) {
    const rows = read.all(JSON.stringify(missing.slice(offset, offset + batchSize)))
    for (const row of rows) {
      const taskId = String(row.taskId)
      const taskDraft = typeof row.taskDraft === 'string' ? row.taskDraft : null
      const linked = row.linkedInputId != null
      const firstInThread = linked && row.firstTurnId === taskId && taskDraft !== null
      const linkedDraft = linked ? taskDraft : null
      const title = monitorTaskTitle({ threadTitle: linked && typeof row.threadTitle === 'string' ? row.threadTitle : null,
        firstDraft: firstInThread ? linkedDraft : null,
        taskDraft: linkedDraft,
        firstInThread,
        startedAt: typeof row.startedAt === 'string' ? row.startedAt : startedAtByTask.get(taskId) ?? '', locale })
      cache.set(taskId, title)
    }
  }
}

export function readMonitorTaskAnalysis(db: DatabaseSync, base: TaskAnalysisData, query: MonitorQuery, now: number,
  locale: ResolvedLocale['resolvedLocale'] = 'zh-CN', titleCache: Map<string, string> = new Map()): TaskAnalysisData {
  const bounds = monitorDateBounds(query.days, now)
  const filters = ['1=1']
  const params: string[] = []
  if (query.projectId) { filters.push('projectId=?'); params.push(query.projectId) }
  if (bounds) { filters.push('updatedAt>=?', 'updatedAt<?'); params.push(bounds.since, bounds.until) }
  const where = filters.join(' AND ')
  const pending = Number(db.prepare(`SELECT count(*) AS count FROM taskAnalysis WHERE relation='unknown' AND ${where}`).get(...params)?.count ?? 0)
  const tasks = db.prepare(`SELECT taskId,projectId,turns,updatedAt,relation FROM taskAnalysis WHERE ${where}
    ORDER BY updatedAt DESC,rowid DESC LIMIT ?`).all(...params, DESKTOP.work.taskAnalysis.maxTasks)
    .map(row => ({ taskId: String(row.taskId), projectId: String(row.projectId), turns: Number(row.turns),
      updatedAt: String(row.updatedAt), relation: relationOf(row.relation) }))
  readMonitorTaskTitles(db, tasks.map(task => task.taskId), locale, titleCache,
    new Map(tasks.map(task => [task.taskId, task.updatedAt])))
  const titledTasks = tasks.map(task => ({ ...task, ...(titleCache.has(task.taskId) ? { title: titleCache.get(task.taskId)! } : {}) }))
  return { status: base.status, pending, tasks: titledTasks }
}

function taskDate(task: ConfirmedTask): string | null {
  const times = task.turns.map(turn => turn.startedAt).filter((value): value is string => value !== null).map(Date.parse).filter(Number.isFinite)
  return times.length ? new Date(Math.min(...times)).toISOString() : null
}

function taskStatus(task: ConfirmedTask): MonitorStatus {
  const latest = [...task.turns].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]
  return latest?.status ?? 'unknown'
}

function taskDuration(task: ConfirmedTask): number | null {
  if (!['completed', 'failed', 'cancelled'].includes(taskStatus(task))) return null
  const starts = task.turns.map(turn => turn.startedAt).filter((value): value is string => value !== null).map(Date.parse).filter(Number.isFinite)
  const ends = task.turns.map(turn => Date.parse(turn.updatedAt)).filter(Number.isFinite)
  if (!starts.length || !ends.length) return null
  const value = Math.max(...ends) - Math.min(...starts)
  return value >= 0 ? value : null
}

function tokensFor(turnIds: readonly string[], byTurn: ReadonlyMap<string, MonitorTokens>): number | null {
  const values = turnIds.map(id => {
    const tokens = byTurn.get(id)
    return tokens?.input == null ? tokens?.output : tokens.input + (tokens.output ?? 0)
  }).filter((value): value is number => value !== null && value !== undefined)
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null
}

function missingTokenReason(turnIds: readonly string[], byTurn: ReadonlyMap<string, MonitorTokens>, hasUnlinkedRequests: boolean): 'no-data' | 'unlinked' | 'unreported' {
  const linkedRequests = turnIds.reduce((sum, id) => sum + (byTurn.get(id)?.requests ?? 0), 0)
  if (linkedRequests > 0) return 'unreported'
  return hasUnlinkedRequests ? 'unlinked' : 'no-data'
}

export interface MonitorDashboardReadInput {
  readonly db: DatabaseSync
  readonly query: MonitorQuery
  readonly now: number
  readonly projectMetrics: readonly CallMonitorProjectContextMetrics[]
  readonly usage: MonitorUsage | null
  readonly byTurn: ReadonlyMap<string, MonitorTokens>
  readonly hitByDate: ReadonlyMap<string, number>
  readonly eventsByTurn: ReadonlyMap<string, readonly { readonly at: string; readonly tokens: number }[]>
  readonly health: import('./call-monitor-types.ts').MonitorHealth
  readonly usagePending?: boolean
  readonly locale?: ResolvedLocale['resolvedLocale']
  readonly titleCache?: Map<string, string>
}

export function readMonitorDashboard(input: MonitorDashboardReadInput): { readonly dashboard: MonitorDashboard; readonly calls: ReturnType<typeof monitorCalls>; readonly context: ReturnType<typeof monitorContext> } {
  const { db, query, now } = input
  const bounds = monitorDateBounds(query.days, now)
  const clauses = ["a.relation <> 'unknown'", 'a.threadId=t.threadId', 'a.projectId=h.projectId']
  const params: (string | number)[] = []
  if (query.projectId) { clauses.push('a.projectId=?'); params.push(query.projectId) }
  if (bounds) { clauses.push('t.startedAt>=?', 't.startedAt<?'); params.push(bounds.since, bounds.until) }
  const rows = db.prepare(`SELECT a.taskId,a.projectId,a.relation,t.id turnId,t.status,t.startedAt,t.updatedAt,i.isRetry
    FROM taskAnalysis a JOIN taskAnalysisInput i ON i.taskId=a.taskId
    JOIN turn t ON t.id=i.turnId JOIN thread h ON h.id=t.threadId
    WHERE ${clauses.join(' AND ')} ORDER BY a.updatedAt,t.startedAt,t.rowid`).all(...params)
  const tasksById = new Map<string, ConfirmedTask>(), linked = new Set<string>()
  for (const row of rows) {
    const taskId = String(row.taskId), projectId = String(row.projectId), turnId = String(row.turnId)
    let task = tasksById.get(taskId)
    if (!task) { task = { taskId, projectId, relation: relationOf(row.relation), turns: [] }; tasksById.set(taskId, task) }
    task.turns.push({ id: turnId, status: statusOf(row.status), startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
      updatedAt: String(row.updatedAt), isRetry: row.isRetry === 1 ? true : row.isRetry === 0 ? false : null })
    linked.add(turnId)
  }
  const gapTasks = new Set(input.health.gaps.flatMap(gap => gap.taskId ? [gap.taskId] : []))
  const hasUnlinkedRequests = (input.usage?.unassigned ?? 0) > 0 ||
    [...input.byTurn].some(([turnId, usage]) => !linked.has(turnId) && usage.requests > 0)
  const tasks = [...tasksById.values()].flatMap((task): MonitorTask[] => {
    const startedAt = taskDate(task)
    if (!startedAt) return []
    const tokens = tokensFor(task.turns.map(turn => turn.id), input.byTurn)
    return [{
      taskId: task.taskId, projectId: task.projectId, turns: task.turns.length,
      updatedAt: task.turns.map(turn => turn.updatedAt).sort().at(-1) ?? startedAt,
      relation: task.relation,
      title: '', status: taskStatus(task), startedAt,
      durationMs: taskDuration(task), tools: 0, tokens,
      ...(tokens === null ? { tokenMissingReason: missingTokenReason(task.turns.map(turn => turn.id), input.byTurn, hasUnlinkedRequests) } : {}),
      retries: task.turns.some(turn => turn.isRetry === null) ? null : task.turns.filter(turn => turn.isRetry).length,
      verified: null, gap: gapTasks.has(task.taskId),
    }]
  })
  const turnClauses = ['1=1']
  const turnParams: (string | number)[] = []
  if (query.projectId) { turnClauses.push('h.projectId=?'); turnParams.push(query.projectId) }
  if (bounds) { turnClauses.push('t.startedAt>=?', 't.startedAt<?'); turnParams.push(bounds.since, bounds.until) }
  const persistentCache = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitorTurnAggregate'").get() !== undefined
  const taskTurnIds = [...tasksById.values()].flatMap(task => task.turns.map(turn => turn.id))
  const aggregateRead = readMonitorAggregates(db, query, bounds, turnClauses, turnParams, taskTurnIds, persistentCache)
  const { turns, callsByTurn } = aggregateRead
  const fallbackCalls = [...callsByTurn].filter(([turnId]) => !aggregateRead.time.bucketedTaskTurns.has(turnId)).map(([, calls]) => calls)
  const calls = mergeMonitorCalls([aggregateRead.time.calls, ...fallbackCalls])
  const skillTurns = aggregateRead.time.skillTurns + fallbackCalls.reduce((sum, item) => sum + Number(item.skills.length > 0), 0)
  const toolCounts = new Map([...callsByTurn].map(([turnId, item]) => [turnId, item.tools.reduce((sum, row) => sum + row.count, 0)]))
  const contexts: CallMonitorContextRow[] = db.prepare(`SELECT c.projectId,c.residentChars,c.memoryToolChars,c.workbenchChars,c.otherChars
    FROM turnContext c JOIN turn t ON t.id=c.turnId JOIN thread h ON h.id=t.threadId WHERE ${turnClauses.join(' AND ')}`).all(...turnParams).map(row => ({
      projectId: String(row.projectId), residentChars: Number(row.residentChars), memoryToolChars: Number(row.memoryToolChars),
      workbenchChars: Number(row.workbenchChars), otherChars: Number(row.otherChars),
    }))
  const context = monitorContext(contexts, input.projectMetrics)
  const taskRowsWithTools = tasks.map(task => {
    const source = tasksById.get(task.taskId)
    return source ? { ...task, tools: source.turns.reduce((sum, turn) => sum + (toolCounts.get(turn.id) ?? 0), 0) } : task
  })
  // Exact native-turn identity alone does not establish a JEV task assignment.
  const usage = input.usage && { ...input.usage }
  if (usage) {
    for (const [turnId, tokens] of input.byTurn) {
      if (!linked.has(turnId)) usage.unassigned += tokens.requests
    }
  }
  const titleCache = input.titleCache ?? new Map<string, string>()
  const startTimes = new Map(tasks.map(task => [task.taskId, task.startedAt]))
  const locale = input.locale ?? 'zh-CN'
  const hasTitleSearch = Boolean(query.search?.trim())
  if (hasTitleSearch) {
    readMonitorTaskTitles(db, [...taskRowsWithTools.map(task => task.taskId),
      ...input.health.gaps.flatMap(gap => gap.taskId ? [gap.taskId] : [])], locale, titleCache, startTimes)
  }
  const rawDashboard = monitorDashboard(query, { tasks: taskRowsWithTools.map(task => ({ ...task,
    title: titleCache.get(task.taskId) ?? '' })), skillTurns, turns,
    usage, usagePending: input.usagePending, hitByDate: input.hitByDate, health: input.health, now })
  if (!hasTitleSearch) {
    readMonitorTaskTitles(db, [...rawDashboard.tasks, ...rawDashboard.recent].map(task => task.taskId)
      .concat(query.taskId && tasksById.has(query.taskId) ? [query.taskId] : [])
      .concat(input.health.gaps.flatMap(gap => gap.taskId ? [gap.taskId] : [])), locale, titleCache, startTimes)
  }
  const withTitle = <T extends { readonly taskId: string; readonly startedAt?: string }>(task: T) => ({
    ...task,
    title: titleCache.get(task.taskId) ?? monitorTaskTitle({ threadTitle: null, firstDraft: null, taskDraft: null,
      firstInThread: false, startedAt: task.startedAt ?? startTimes.get(task.taskId) ?? '', locale }),
  })
  const dashboard = { ...rawDashboard, tasks: rawDashboard.tasks.map(withTitle), recent: rawDashboard.recent.map(withTitle),
    health: { ...rawDashboard.health, gaps: rawDashboard.health.gaps.map(gap => ({ ...gap,
      ...(gap.taskId ? { title: withTitle({ taskId: gap.taskId, startedAt: startTimes.get(gap.taskId) }).title } : {}) })) } }
  let detail: MonitorDashboard['detail']
  if (query.taskId) {
    const source = tasksById.get(query.taskId)
    const task = taskRowsWithTools.find(item => item.taskId === query.taskId)
    if (source && task) {
      const ids = new Set(source.turns.map(turn => turn.id))
      const execution = readMonitorExecution(db, [...ids])
      // Only the turn contributes a finish. Waiting ends at the same transition.
      const events = execution.events.filter(event => event.kind !== 'finish')
      for (const turn of source.turns) {
        if (turn.startedAt) events.push({ at: turn.startedAt, kind: 'start' })
        if (turn.isRetry && turn.startedAt) events.push({ at: turn.startedAt, kind: 'retry' })
        for (const item of input.eventsByTurn.get(turn.id) ?? []) events.push({ at: item.at, kind: 'request', tokens: item.tokens })
        if (['completed', 'failed', 'cancelled'].includes(turn.status)) events.push({ at: turn.updatedAt, kind: 'finish', status: turn.status })
      }
      const detailSteps = db.prepare(`SELECT m.turnId,m.title,m.status,s.kind,s.startedAt,s.durationMs,
          CASE WHEN s.kind IN ('tool','mcp','read','command') THEN s.summary END AS summary
        FROM stepInfo s JOIN message m ON m.id=s.messageId
        WHERE m.turnId IN (SELECT value FROM json_each(?)) AND m.status IN ('completed','failed','cancelled','unknown')`)
        .all(JSON.stringify([...ids]))
      for (const row of detailSteps) {
        const step: CallMonitorStepRow = { turnId: String(row.turnId), title: String(row.title), status: String(row.status),
          kind: String(row.kind), startedAt: typeof row.startedAt === 'number' ? row.startedAt : null,
          durationMs: typeof row.durationMs === 'number' ? row.durationMs : null,
          summary: typeof row.summary === 'string' ? row.summary : null }
        const label = toolName(step)
        if (!label || step.startedAt == null || !Number.isFinite(new Date(step.startedAt).getTime())) continue
        events.push({ at: new Date(step.startedAt).toISOString(), kind: 'tool', label, status: statusOf(step.status),
          ...(step.durationMs == null ? {} : { durationMs: step.durationMs }) })
      }
      const contexts = db.prepare(`SELECT o.occurredAt,o.residentChars,o.memoryToolChars,o.workbenchChars,o.otherChars
        FROM contextObservation o WHERE o.scope=? AND o.turnId IN (SELECT value FROM json_each(?))
        ORDER BY o.occurredAt,o.eventId`).all(source.projectId, JSON.stringify([...ids]))
      for (const row of contexts) {
        const chars = Number(row.residentChars) + Number(row.memoryToolChars) + Number(row.workbenchChars) + Number(row.otherChars)
        events.push({ at: String(row.occurredAt), kind: 'context', chars })
      }
      events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      const usage = source.turns.reduce<MonitorTokens | null>((sum, turn) => {
        const value = input.byTurn.get(turn.id)
        return value && sum ? combine(sum, value) : value ?? sum
      }, null)
      detail = {
        task: withTitle(task), waitMs: execution.waitMs, children: execution.children, events: events.slice(0, DESKTOP.work.monitor.maxEvents),
        calls: mergeMonitorCalls([...ids].flatMap(turnId => callsByTurn.has(turnId) ? [callsByTurn.get(turnId)!] : [])),
        usage,
        truncated: events.length > DESKTOP.work.monitor.maxEvents,
      }
    }
  }
  return { dashboard: detail ? { ...dashboard, detail } : dashboard, calls, context }
}
