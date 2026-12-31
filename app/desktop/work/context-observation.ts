import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ObservationGapRange, ScopedObservation } from '../observability/pipeline.ts'
import type { CallMonitorContextLengths } from './algorithms/call-monitor.ts'
import type { TransactionFn } from './background-types.ts'

export interface ContextObservation extends ScopedObservation, CallMonitorContextLengths {
  readonly type: 'context.injected'
  readonly eventVersion: 1
  readonly turnId: string
}

export interface ContextObservationStore {
  readonly streamId: string
  persist(events: readonly ContextObservation[]): void
  recordGaps(ranges: readonly ObservationGapRange[], reason: 'overflow' | 'write-failed' | 'close-timeout'): void
  closeStream(): void
}

/** SQLite adapter. The work host owns the database lock before this is created. */
export function createContextObservationStore(
  db: DatabaseSync,
  transaction: TransactionFn,
  now: () => string = () => new Date().toISOString(),
): ContextObservationStore {
  const streamId = randomUUID()
  const findStreams = db.prepare("SELECT streamId FROM contextObservationStream WHERE status='open'")
  const findScopes = db.prepare(`SELECT scope FROM contextObservation WHERE streamId=?
    UNION SELECT scope FROM observabilityGap WHERE streamId=? AND scope IS NOT NULL
    ORDER BY scope`)
  const insertUnknown = db.prepare(`INSERT OR IGNORE INTO contextObservationUnknownGap(id,streamId,scope,detectedAt)
    VALUES(?,?,?,?)`)
  const markUnknown = db.prepare("UPDATE contextObservationStream SET status='unknown' WHERE streamId=? AND status='open'")
  const insertStream = db.prepare("INSERT INTO contextObservationStream(streamId,status,openedAt) VALUES(?,'open',?)")
  transaction(() => {
    const detectedAt = now()
    for (const row of findStreams.all()) {
      const staleStreamId = String(row.streamId)
      const scopes = findScopes.all(staleStreamId, staleStreamId).map(item => String(item.scope))
      if (scopes.length === 0) insertUnknown.run(`${staleStreamId}:*`, staleStreamId, null, detectedAt)
      else for (const scope of scopes) insertUnknown.run(`${staleStreamId}:${scope}`, staleStreamId, scope, detectedAt)
      markUnknown.run(staleStreamId)
    }
    insertStream.run(streamId, detectedAt)
  })

  const readIdentity = db.prepare(`SELECT scope,turnId,type,eventVersion,residentChars,memoryToolChars,workbenchChars,otherChars
    FROM contextObservation WHERE eventId=?`)
  const readSequence = db.prepare('SELECT eventId,scope FROM contextObservation WHERE streamId=? AND seq=?')
  const knownStream = db.prepare('SELECT 1 FROM contextObservationStream WHERE streamId=?')
  const validTurn = db.prepare('SELECT 1 FROM turn t JOIN thread h ON h.id=t.threadId WHERE t.id=? AND h.projectId=?')
  const insert = db.prepare(`INSERT INTO contextObservation(
    eventId,scope,streamId,seq,occurredAt,type,eventVersion,turnId,residentChars,memoryToolChars,workbenchChars,otherChars
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
  const sum = db.prepare(`INSERT INTO turnContext(turnId,projectId,residentChars,memoryToolChars,workbenchChars,otherChars)
    VALUES(?,?,?,?,?,?) ON CONFLICT(turnId) DO UPDATE SET
    residentChars=residentChars+excluded.residentChars, memoryToolChars=memoryToolChars+excluded.memoryToolChars,
    workbenchChars=workbenchChars+excluded.workbenchChars, otherChars=otherChars+excluded.otherChars`)
  const conflict = db.prepare(`INSERT OR IGNORE INTO contextObservationConflict(id,eventId,scope,reason,detectedAt)
    VALUES(?,?,?,?,?)`)
  const advanceStream = db.prepare('UPDATE contextObservationStream SET lastSeq=max(lastSeq,?) WHERE streamId=?')
  const close = db.prepare("UPDATE contextObservationStream SET status='closed',closedAt=? WHERE streamId=? AND status='open'")
  const insertGap = db.prepare(`INSERT OR IGNORE INTO observabilityGap(
    id,scope,streamId,firstSeq,lastSeq,eventCount,discontinuous,reason,recordedAt,turnId
  ) VALUES(?,?,?,?,?,?,?,?,?,?)`)
  const existingProject = db.prepare('SELECT 1 FROM project WHERE id=?')

  function persist(events: readonly ContextObservation[]): void {
    transaction(() => {
      for (const event of events) {
        if (!knownStream.get(event.streamId) || !validTurn.get(event.turnId, event.scope)) continue
        const prior = readIdentity.get(event.eventId)
        if (prior) {
          const same = prior.scope === event.scope && prior.turnId === event.turnId && prior.type === event.type &&
            Number(prior.eventVersion) === event.eventVersion && Number(prior.residentChars) === event.residentChars &&
            Number(prior.memoryToolChars) === event.memoryToolChars && Number(prior.workbenchChars) === event.workbenchChars &&
            Number(prior.otherChars) === event.otherChars
          if (!same) conflict.run(`${event.eventId}:payload`, event.eventId, prior.scope, 'payload-conflict', now())
          continue
        }
        const collision = readSequence.get(event.streamId, event.seq)
        if (collision) {
          conflict.run(`${event.eventId}:sequence`, event.eventId, collision.scope, 'sequence-conflict', now())
          continue
        }
        insert.run(event.eventId, event.scope, event.streamId, event.seq, event.occurredAt, event.type,
          event.eventVersion, event.turnId, event.residentChars, event.memoryToolChars, event.workbenchChars, event.otherChars)
        sum.run(event.turnId, event.scope, event.residentChars, event.memoryToolChars, event.workbenchChars, event.otherChars)
        advanceStream.run(event.seq, event.streamId)
      }
    })
  }

  return {
    streamId,
    persist,
    recordGaps(ranges, reason) {
      transaction(() => {
        const recordedAt = now()
        for (const range of ranges) {
          // A scope can disappear after overflow was observed but before its
          // batched gap is flushed. Keep that loss visible globally and let
          // other live scopes in the same transaction commit normally.
          const persistedScope = range.scope !== null && existingProject.get(range.scope) ? range.scope : null
          const turnId = persistedScope && range.subject && validTurn.get(range.subject, persistedScope) ? range.subject : null
          insertGap.run(`${range.streamId}:${range.scope ?? '*'}:${reason}:${range.firstSeq}`, persistedScope,
            range.streamId, range.firstSeq, range.lastSeq, range.eventCount, Number(range.discontinuous), reason, recordedAt, turnId)
        }
      })
    },
    closeStream() { transaction(() => close.run(now(), streamId)) },
  }
}

export function contextObservationLengths(value: unknown): CallMonitorContextLengths | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  const row = value as Record<string, unknown>
  const residentChars = row.residentChars
  const memoryToolChars = row.memoryToolChars
  const workbenchChars = row.workbenchChars
  const otherChars = row.otherChars
  if (![residentChars, memoryToolChars, workbenchChars, otherChars].every(item =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)) return
  return { residentChars: residentChars as number, memoryToolChars: memoryToolChars as number,
    workbenchChars: workbenchChars as number, otherChars: otherChars as number }
}
