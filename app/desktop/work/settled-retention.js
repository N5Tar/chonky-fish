import { DESKTOP } from '../../../core/contracts/spec.js'
import { expiredSettlement } from './algorithms/settled-retention.js'
import { reject } from './database.js'

const policy = DESKTOP.work.settledRetention

export function startSettledRetention({ db, transaction, active, remove, onRemoved }) {
  let timer
  function sweep() {
    if (!active()) return
    const removed = []
    let days
    try {
      days = db.prepare('SELECT settledRetentionDays FROM settings').get().settledRetentionDays
      if (days === policy.disabledValue) return
      const now = Date.now()
      const candidates = db.prepare('SELECT id,settledAt FROM thread WHERE settledAt IS NOT NULL AND turnId IS NOT NULL').all()
      // Recheck under the write lock. A restored or re-settled thread, changed
      // preference or task binding must invalidate the original candidate.
      const current = db.prepare(`SELECT projectId FROM thread
        WHERE id=? AND settledAt=? AND turnId IS NOT NULL
        AND (SELECT settledRetentionDays FROM settings)=?
        AND NOT EXISTS(SELECT 1 FROM workTask WHERE threadId=thread.id)`)
      for (const { id, settledAt } of candidates) {
        if (!expiredSettlement(settledAt, days, now, policy)) continue
        try {
          transaction(() => {
            const row = current.get(id, settledAt, days)
            if (!row) reject('会话已变化或绑定任务。')
            remove(id, row.projectId)
          })
          removed.push(id)
        } catch (error) {
          // A database-wide lock would incur the busy timeout for every row.
          if (error?.errcode === 5) break
          // Leave this thread for the next sweep without blocking its peers.
        }
      }
    } catch { /* Retry a failed scan on the next tick. */ }
    finally { configure(days) }
    if (removed.length) onRemoved(removed)
  }
  function configure(days) {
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
