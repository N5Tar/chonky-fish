import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { locked } from '../database.ts'
import { remainingIdleMs } from './algorithms/idle.ts'

export interface IdleExtractionOptions {
  readonly db: DatabaseSync
  readonly active: () => boolean
  readonly enqueue: (threadId: string, stream: string) => void
  readonly onError: (stream: string, error: unknown) => void
}

export interface IdleExtractionScheduler {
  schedule(threadId: string, stream: string, ms?: number): void
  restore(): void
  cancel(stream: string | undefined): void
  clear(): void
}

// Only pending conversation messages arm a timer. Keep text out of timers and
// read it through the same guarded extraction path as a context compaction.
export function idleExtraction({ db, active, enqueue, onError }: IdleExtractionOptions): IdleExtractionScheduler {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const delay = DESKTOP.work.memories.idleDelayMs
  const busy = db.prepare(`SELECT 1 FROM turn WHERE threadId=? AND status IN ${locked} LIMIT 1`)

  function cancel(stream: string | undefined): void {
    if (!stream) return
    clearTimeout(timers.get(stream))
    timers.delete(stream)
  }
  function clear(): void {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
  function schedule(threadId: string, stream: string, ms = delay): void {
    cancel(stream)
    const timer = setTimeout(() => {
      timers.delete(stream)
      try {
        if (active() && !busy.get(threadId)) enqueue(threadId, stream)
      } catch (error) { onError(stream, error) }
    }, ms)
    timer.unref()
    timers.set(stream, timer)
  }
  function restore(): void {
    if (!active()) return
    const rows = db.prepare(`SELECT s.id,s.threadId, (SELECT max(updatedAt) FROM turn WHERE threadId=s.threadId) updatedAt
      FROM episodeStream s
      WHERE s.threadId IS NOT NULL AND EXISTS(SELECT 1 FROM episodeInput WHERE stream=s.id)`).all()
    for (const row of rows) {
      schedule(String(row.threadId), String(row.id), remainingIdleMs(String(row.updatedAt ?? ''), Date.now(), delay))
    }
  }
  return { schedule, restore, cancel, clear }
}
