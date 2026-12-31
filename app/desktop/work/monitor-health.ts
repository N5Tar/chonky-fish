import { DESKTOP } from '../../../core/contracts/spec.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { MonitorHealth, MonitorQuery } from './call-monitor-types.ts'

export function readMonitorHealth(db: DatabaseSync, query: MonitorQuery, now: number, queued: number): MonitorHealth {
  const today = new Date(now)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - query.days + 1)
  const until = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1)
  // A gap may span successfully delivered events. Only its captured turn can prove attribution.
  const rows = db.prepare(`
    WITH gaps AS (
      SELECT id,recordedAt AS at,scope,reason,eventCount,turnId FROM observabilityGap
      UNION ALL
      SELECT id,detectedAt,scope,'unknown',NULL,NULL FROM contextObservationUnknownGap
    ), scoped AS (
      SELECT g.id,g.at,g.scope,g.reason,g.eventCount,
        (SELECT CASE WHEN count(DISTINCT a.taskId)=1 THEN min(a.taskId) END
         FROM taskAnalysisInput i JOIN taskAnalysis a ON a.taskId=i.taskId
         WHERE i.turnId=g.turnId AND a.projectId=g.scope AND a.relation<>'unknown') AS taskId
      FROM gaps g WHERE ($project IS NULL OR g.scope=$project)
        AND ($since IS NULL OR (g.at>=$since AND g.at<$until))
    )
    SELECT *, (SELECT count(*) FROM scoped) AS gapCount,
      (SELECT count(DISTINCT taskId) FROM scoped) AS affectedTasks
    FROM scoped ORDER BY at DESC,id LIMIT $limit
  `).all({ $project: query.projectId ?? null, $since: query.days ? start.toISOString() : null,
    $until: until.toISOString(), $limit: DESKTOP.work.monitor.maxGaps })
  const { maxQueue: capacity, batchSize, flushIntervalMs } = DESKTOP.work.observability
  return {
    queued, capacity, batchSize, flushIntervalMs,
    affectedTasks: Number(rows[0]?.affectedTasks ?? 0),
    gapCount: Number(rows[0]?.gapCount ?? 0),
    gaps: rows.map(row => ({
      at: String(row.at),
      reason: row.reason === 'overflow' || row.reason === 'write-failed' || row.reason === 'close-timeout'
        ? row.reason : 'unknown',
      count: row.eventCount === null ? null : Number(row.eventCount),
      ...(typeof row.scope === 'string' ? { projectId: row.scope } : {}),
      ...(typeof row.taskId === 'string' ? { taskId: row.taskId } : {}),
    })),
  }
}
