import { DESKTOP } from '../../../../core/contracts/spec.js'
import { locked } from '../database.js'
import { remainingIdleMs } from './algorithms/idle.js'

// Only pending conversation messages arm a timer. Keep text out of timers and
// read it through the same guarded extraction path as a context compaction.
export function idleExtraction({ db, active, enqueue, onError }) {
  const timers = new Map()
  const delay = DESKTOP.work.memories.idleDelayMs
  const busy = db.prepare(`SELECT 1 FROM turn WHERE threadId=? AND status IN ${locked} LIMIT 1`)

  function cancel(stream) {
    clearTimeout(timers.get(stream))
    timers.delete(stream)
  }
  function clear() {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
  function schedule(threadId, stream, ms = delay) {
    cancel(stream)
    const timer = setTimeout(() => {
      timers.delete(stream)
      try {
        if (active() && !busy.get(threadId)) enqueue(threadId, stream)
      } catch { onError(stream) }
    }, ms)
    timer.unref()
    timers.set(stream, timer)
  }
  function restore() {
    if (!active()) return
    const rows = db.prepare(`SELECT s.id,s.threadId, (SELECT max(updatedAt) FROM turn WHERE threadId=s.threadId) updatedAt
      FROM episodeStream s JOIN thread h ON h.id=s.threadId
      WHERE h.memoryMode='enabled' AND EXISTS(SELECT 1 FROM episodeInput WHERE stream=s.id)`).all()
    for (const row of rows) schedule(row.threadId, row.id, remainingIdleMs(row.updatedAt, Date.now(), delay))
  }
  return { schedule, restore, cancel, clear }
}
