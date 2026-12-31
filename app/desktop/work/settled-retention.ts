import { DESKTOP } from '../../../core/contracts/spec.ts'
import { expiredSettlement } from './algorithms/settled-retention.ts'
import type { TransactionFn, WorkDatabase, WorkStatement } from './background-types.ts'
import { reject } from './database.ts'

const policy = DESKTOP.work.settledRetention

export interface SettledRetentionDeps {
  readonly db: WorkDatabase
  readonly transaction: TransactionFn
  readonly active: () => boolean
  readonly remove: (threadId: string, projectId: string) => void
  readonly onRemoved: (threadIds: string[]) => void
}

export interface SettledRetentionHandle {
  readonly configure: (days: unknown) => void
  readonly close: () => void
}

function getErrcode(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'errcode' in error && typeof error.errcode === 'number'
    ? error.errcode
    : undefined
}

export function startSettledRetention({ db, transaction, active, remove, onRemoved }: SettledRetentionDeps): SettledRetentionHandle {
  let timer: ReturnType<typeof setInterval> | undefined
  let readDays: WorkStatement | undefined
  let listCandidates: WorkStatement | undefined
  let currentStmt: WorkStatement | undefined

  function sweep(): void {
    if (!active()) return
    const removed: string[] = []
    let days: unknown
    try {
      readDays ??= db.prepare('SELECT settledRetentionDays FROM settings')
      const settingsRow = readDays.get()
      days = settingsRow?.settledRetentionDays
      if (settingsRow === undefined) throw new Error('missing settings row')
      if (days === policy.disabledValue) return
      const now = Date.now()
      listCandidates ??= db.prepare('SELECT id,settledAt FROM thread WHERE settledAt IS NOT NULL AND turnId IS NOT NULL')
      const candidates = listCandidates.all()
      // Recheck under the write lock. A restored or re-settled thread or changed
      // preference must invalidate the original candidate.
      currentStmt ??= db.prepare(`SELECT projectId FROM thread
        WHERE id=? AND settledAt=? AND turnId IS NOT NULL
        AND (SELECT settledRetentionDays FROM settings)=?`)
      const current = currentStmt
      for (const candidate of candidates) {
        const id = candidate.id
        const settledAt = candidate.settledAt
        if (typeof id !== 'string' || typeof settledAt !== 'string' || typeof days !== 'number') continue
        const retentionDays = days
        if (!expiredSettlement(settledAt, retentionDays, now, policy)) continue
        try {
          transaction(() => {
            const row = current.get(id, settledAt, retentionDays)
            if (!row || typeof row.projectId !== 'string') reject('会话已变化。')
            remove(id, row.projectId)
          })
          removed.push(id)
        } catch (error) {
          // A database-wide lock would incur the busy timeout for every row.
          if (getErrcode(error) === 5) break
          // Leave this thread for the next sweep without blocking its peers.
        }
      }
    } catch { /* Retry a failed scan on the next tick. */ }
    finally { configure(days) }
    if (removed.length) onRemoved(removed)
  }

  function configure(days: unknown): void {
    if (days === policy.disabledValue) {
      clearInterval(timer)
      timer = undefined
    } else if (!timer) {
      timer = setInterval(sweep, policy.intervalMs)
      timer.unref?.()
    }
  }

  sweep()
  return { configure, close: () => clearInterval(timer) }
}
