import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import type { WorkTurnObservation } from '../turn-observation.ts'

const idleDelayMs = DESKTOP.work.memories.idleDelayMs
const terminalStatuses = new Set(['completed', 'failed', 'cancelled'])

export interface PendingInput {
  readonly seq: number
  readonly inputId: string
  readonly projectId: string
  readonly threadId: string
  readonly sessionId: string | null
  readonly turnId: string
  readonly retryOfTurnId?: string
  readonly waitStartedAt?: string
}

export interface TaskProgress {
  start(event: WorkTurnObservation): void
  settle(event: WorkTurnObservation): void
  compact(threadId: string, turnId: string): number | undefined
  through(threadId: string): number | undefined
  restore(): { threadId: string; dueThrough?: number; delayMs?: number }[]
  batch(threadId: string, through: number): PendingInput[]
  finish(input: PendingInput): void
}

export function createTaskProgress(db: DatabaseSync): TaskProgress {
  let restoredOnce = false
  const inputExists = db.prepare(`SELECT m.seq FROM turn t JOIN message m ON m.turnId=t.id
    JOIN thread h ON h.id=t.threadId
    WHERE t.id=? AND t.inputId=? AND t.threadId=? AND h.projectId=? AND t.source='workbench'
      AND m.role='user' AND m.steeredAt IS NULL LIMIT 1`)
  const analyzed = db.prepare('SELECT 1 FROM taskAnalysisInput WHERE inputId=?')
  const addProgress = db.prepare('INSERT OR IGNORE INTO taskAnalysisProgress(threadId,baselineSeq) VALUES(?,0)')
  const addInput = db.prepare(`INSERT OR IGNORE INTO taskAnalysisPending
    (inputId,projectId,threadId,turnId,seq,sessionId,retryOfTurnId,waitStartedAt)
    VALUES(?,?,?,?,?,?,?,?)`)
  const settleInput = db.prepare(`UPDATE taskAnalysisPending SET
    sessionId=coalesce(?,sessionId), waitStartedAt=coalesce(?,waitStartedAt), settledAt=?
    WHERE threadId=? AND turnId=? AND settledAt IS NULL`)
  const removeTurn = db.prepare('DELETE FROM taskAnalysisPending WHERE threadId=? AND turnId=? AND settledAt IS NULL')
  const pendingTurn = db.prepare('SELECT seq FROM taskAnalysisPending WHERE threadId=? AND turnId=? LIMIT 1')
  const markDue = db.prepare(`UPDATE taskAnalysisPending SET due=1 WHERE threadId=? AND settledAt IS NOT NULL
    AND processed=0 AND (? IS NULL OR seq<?)`)
  const dueMax = db.prepare('SELECT max(seq) AS seq FROM taskAnalysisPending WHERE threadId=? AND due=1 AND settledAt IS NOT NULL AND processed=0')
  const settledMax = db.prepare('SELECT max(seq) AS seq FROM taskAnalysisPending WHERE threadId=? AND settledAt IS NOT NULL AND processed=0')
  const restoredThreads = db.prepare(`SELECT threadId,
      max(CASE WHEN due=1 THEN seq END) AS dueSeq,
      max(CASE WHEN due=0 THEN settledAt END) AS ordinarySettledAt
    FROM taskAnalysisPending WHERE settledAt IS NOT NULL AND processed=0
    GROUP BY threadId ORDER BY threadId`)
  const pendingRows = db.prepare(`SELECT seq,inputId,projectId,threadId,sessionId,turnId,retryOfTurnId,waitStartedAt
    FROM taskAnalysisPending WHERE threadId=? AND settledAt IS NOT NULL AND processed=0 AND seq<=? ORDER BY seq LIMIT ?`)
  const reconcileRows = db.prepare(`SELECT p.threadId,p.turnId,t.status,t.updatedAt FROM taskAnalysisPending p JOIN turn t ON t.id=p.turnId
    WHERE p.settledAt IS NULL`)
  const baselineRead = db.prepare('SELECT baselineSeq FROM taskAnalysisProgress WHERE threadId=?')
  const finishInput = db.prepare(`UPDATE taskAnalysisPending SET processed=1 WHERE inputId=? AND threadId=? AND seq=?
    AND settledAt IS NOT NULL`)
  const advanceBaseline = db.prepare(`UPDATE taskAnalysisProgress SET baselineSeq=max(baselineSeq,coalesce((
    SELECT max(p.seq) FROM taskAnalysisPending p WHERE p.threadId=? AND p.processed=1 AND NOT EXISTS (
      SELECT 1 FROM taskAnalysisPending earlier WHERE earlier.threadId=p.threadId AND earlier.seq<=p.seq AND earlier.processed=0
    )),baselineSeq)) WHERE threadId=?`)
  const clearProcessed = db.prepare(`DELETE FROM taskAnalysisPending WHERE threadId=? AND processed=1
    AND seq<=(SELECT baselineSeq FROM taskAnalysisProgress WHERE threadId=?)`)
  const clearUnknown = db.prepare(`DELETE FROM taskAnalysisPending WHERE settledAt IS NULL AND EXISTS (
    SELECT 1 FROM turn t WHERE t.id=taskAnalysisPending.turnId AND t.status='unknown'
  )`)
  const advanceRecovered = db.prepare(`UPDATE taskAnalysisProgress SET baselineSeq=max(baselineSeq,coalesce((
    SELECT max(p.seq) FROM taskAnalysisPending p WHERE p.threadId=taskAnalysisProgress.threadId AND p.processed=1 AND NOT EXISTS (
      SELECT 1 FROM taskAnalysisPending earlier WHERE earlier.threadId=p.threadId AND earlier.seq<=p.seq AND earlier.processed=0
    )),baselineSeq)) WHERE EXISTS (
      SELECT 1 FROM taskAnalysisPending p WHERE p.threadId=taskAnalysisProgress.threadId AND p.processed=1
    )`)
  const clearRecovered = db.prepare(`DELETE FROM taskAnalysisPending WHERE processed=1 AND seq<=
    (SELECT baselineSeq FROM taskAnalysisProgress WHERE threadId=taskAnalysisPending.threadId)`)

  function safeSeq(row: { seq?: unknown } | undefined): number | undefined {
    return typeof row?.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq > 0 ? row.seq : undefined
  }

  function settleRecovered(): void {
    clearUnknown.run()
    advanceRecovered.run()
    clearRecovered.run()
    for (const row of reconcileRows.all()) {
      if (typeof row.threadId !== 'string' || typeof row.turnId !== 'string' || !terminalStatuses.has(String(row.status))) continue
      const updatedAt = typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : Number.NaN
      settleInput.run(null, null, Number.isFinite(updatedAt) ? updatedAt : Date.now(), row.threadId, row.turnId)
    }
  }

  return {
    start(event) {
      if (event.kind !== 'started' || !event.inputId || !event.threadId || !event.projectId || !event.turnId) return
      const source = inputExists.get(event.turnId, event.inputId, event.threadId, event.projectId)
      if (typeof source?.seq !== 'number' || !Number.isSafeInteger(source.seq) || source.seq < 1 || analyzed.get(event.inputId)) return
      const baseline = baselineRead.get(event.threadId)?.baselineSeq
      if (typeof baseline === 'number' && source.seq <= baseline) return
      addProgress.run(event.threadId)
      addInput.run(event.inputId, event.projectId, event.threadId, event.turnId, source.seq,
        typeof event.sessionId === 'string' && event.sessionId ? event.sessionId : null,
        event.retryOfTurnId ?? null,
        typeof event.waitStartedAt === 'string' && event.waitStartedAt ? event.waitStartedAt : null)
    },
    settle(event) {
      if (event.kind !== 'settled' || !event.threadId || !event.turnId) return
      if (!terminalStatuses.has(String(event.status))) {
        removeTurn.run(event.threadId, event.turnId)
        return
      }
      settleInput.run(
        typeof event.sessionId === 'string' && event.sessionId ? event.sessionId : null,
        typeof event.waitStartedAt === 'string' && event.waitStartedAt ? event.waitStartedAt : null,
        Date.now(), event.threadId, event.turnId,
      )
    },
    compact(threadId, turnId) {
      if (!threadId || !turnId) return undefined
      const current = pendingTurn.get(threadId, turnId)
      const currentSeq = typeof current?.seq === 'number' ? current.seq : null
      markDue.run(threadId, currentSeq, currentSeq)
      return safeSeq(dueMax.get(threadId))
    },
    through(threadId) {
      return safeSeq(settledMax.get(threadId))
    },
    restore() {
      if (!restoredOnce) {
        settleRecovered()
        restoredOnce = true
      }
      const now = Date.now()
      const result: { threadId: string; dueThrough?: number; delayMs?: number }[] = []
      for (const row of restoredThreads.iterate()) {
        if (typeof row.threadId !== 'string') continue
        const threadId = row.threadId
        const dueThrough = safeSeq({ seq: row.dueSeq })
        const ordinary = row.ordinarySettledAt
        const delayMs = typeof ordinary === 'number' ? Math.max(0, ordinary + idleDelayMs - now) : undefined
        if (dueThrough !== undefined || delayMs !== undefined) {
          result.push({ threadId, ...(dueThrough === undefined ? {} : { dueThrough }), ...(delayMs === undefined ? {} : { delayMs }) })
        }
      }
      return result
    },
    batch(threadId, through) {
      if (!Number.isSafeInteger(through) || through < 1) return []
      return pendingRows.all(threadId, through, DESKTOP.work.taskAnalysis.batchSize).map(row => ({
        seq: Number(row.seq), inputId: String(row.inputId), projectId: String(row.projectId), threadId: String(row.threadId),
        sessionId: typeof row.sessionId === 'string' ? row.sessionId : null, turnId: String(row.turnId),
        ...(typeof row.retryOfTurnId === 'string' ? { retryOfTurnId: row.retryOfTurnId } : {}),
        ...(typeof row.waitStartedAt === 'string' ? { waitStartedAt: row.waitStartedAt } : {}),
      }))
    },
    finish(input) {
      finishInput.run(input.inputId, input.threadId, input.seq)
      advanceBaseline.run(input.threadId, input.threadId)
      clearProcessed.run(input.threadId, input.threadId)
    },
  }
}
