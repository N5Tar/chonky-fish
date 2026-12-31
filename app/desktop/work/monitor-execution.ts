import type { DatabaseSync } from 'node:sqlite'
import type { MonitorStatus, MonitorTaskDetail } from './call-monitor-types.ts'
import { mergeMonitorWaitIntervals, type MonitorWaitInterval } from './algorithms/monitor-execution.ts'

type MonitorExecutionEvent = MonitorTaskDetail['events'][number]

interface ChildRow {
  readonly observedAt: string | null
}

interface WaitRow {
  readonly waitStartedAt: string
  readonly status: string
  readonly error: string
  readonly updatedAt: string
}

function timestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function terminalStatus(value: string, error: string): value is Extract<MonitorStatus, 'completed' | 'failed' | 'cancelled'> {
  return (value === 'completed' || value === 'failed' || value === 'cancelled') &&
    !(value === 'cancelled' && error === '执行器已断开，后台任务未恢复。')
}

export function readMonitorExecution(
  db: DatabaseSync,
  turnIds: readonly string[],
): { readonly children: number | null; readonly waitMs: number | null; readonly events: MonitorTaskDetail['events'] } {
  const selected = [...new Set(turnIds.filter(turnId => turnId.length > 0))]
  if (!selected.length) return { children: null, waitMs: null, events: [] }
  const ids = JSON.stringify(selected)
  const childRows = db.prepare(`SELECT a.observedAt
    FROM json_each(?) selected
    JOIN message m ON m.turnId=selected.value AND m.role='agent'
    JOIN agentThread a ON a.messageId=m.id`).all(ids).map(row => ({
      observedAt: typeof row.observedAt === 'string' ? row.observedAt : null,
    } satisfies ChildRow))
  const events: MonitorExecutionEvent[] = []
  for (const child of childRows) {
    if (child.observedAt && timestamp(child.observedAt) !== null) events.push({ at: child.observedAt, kind: 'child' })
  }

  const waitRows = db.prepare(`SELECT DISTINCT i.waitStartedAt,t.status,t.error,t.updatedAt
    FROM json_each(?) selected
    JOIN taskAnalysisInput i ON i.turnId=selected.value
    JOIN turn t ON t.id=i.turnId
    WHERE i.waitStartedAt IS NOT NULL`).all(ids).map(row => ({
      waitStartedAt: typeof row.waitStartedAt === 'string' ? row.waitStartedAt : '',
      status: typeof row.status === 'string' ? row.status : '',
      error: typeof row.error === 'string' ? row.error : '',
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    } satisfies WaitRow))
  const intervals: MonitorWaitInterval[] = []
  let unknownWait = false
  for (const row of waitRows) {
    const start = timestamp(row.waitStartedAt)
    if (start === null) {
      unknownWait = true
      continue
    }
    events.push({ at: row.waitStartedAt, kind: 'wait' })
    const end = timestamp(row.updatedAt)
    if (!terminalStatus(row.status, row.error) || end === null || end < start) {
      unknownWait = true
      continue
    }
    intervals.push({ start, end })
    events.push({ at: row.updatedAt, kind: 'finish', status: row.status })
  }
  events.sort((left, right) => (timestamp(left.at) ?? 0) - (timestamp(right.at) ?? 0) || left.kind.localeCompare(right.kind))
  return {
    children: childRows.length,
    waitMs: unknownWait ? null : mergeMonitorWaitIntervals(intervals),
    events,
  }
}
