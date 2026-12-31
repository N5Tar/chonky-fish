import type { DatabaseSync } from 'node:sqlite'
import { isNativeCommand } from '../algorithms/composer.ts'
import { finalReply, historyMessages } from '../algorithms/handoff.ts'
import { ownerText } from './pending-inputs.ts'
import type { PendingInputs } from './pending-inputs.ts'

export interface HistoryImportRequest {
  readonly threadId: string
  readonly stream: string
  readonly through: number
}

interface HistoryMessageRow {
  readonly id: string
  readonly turnId: string
  readonly role: string
  readonly status: string
  readonly phase: string | null
  readonly draft: string | null
  readonly bytes: number
}

// Explicit one-time import. Keep only references, never copies of old replies.
// Read each thread's own rows, not the inherited history visible in its forks.
export function importHistory(db: DatabaseSync, inputs: Pick<PendingInputs, 'ensureStream' | 'add'>): HistoryImportRequest[] {
  const threads = db.prepare(`SELECT id, memoryHistoryThrough FROM thread
    WHERE memoryHistoryThrough IS NOT NULL ORDER BY updatedAt DESC`).all()
  const messages = db.prepare(`SELECT m.id,m.turnId,m.role,m.status,m.phase,
      CASE WHEN m.role='user' THEN m.text END AS draft, length(trim(m.text)) AS bytes
    FROM message m JOIN turn t ON t.id=m.turnId AND t.threadId=m.threadId
    WHERE m.threadId=? AND m.seq<=? AND m.role IN ('user','assistant')
      AND t.status='completed' AND t.retrySuggested=0 ORDER BY m.seq`)
  const finish = db.prepare('UPDATE thread SET memoryHistoryThrough=NULL WHERE id=?')
  const queued: HistoryImportRequest[] = []
  for (const thread of threads) {
    const id = String(thread.id)
    const memoryHistoryThrough = Number(thread.memoryHistoryThrough)
    const turns = new Map<string, HistoryMessageRow[]>()
    for (const raw of messages.iterate(id, memoryHistoryThrough)) {
      const row: HistoryMessageRow = {
        id: String(raw.id),
        turnId: String(raw.turnId),
        role: String(raw.role),
        status: String(raw.status),
        phase: typeof raw.phase === 'string' ? raw.phase : null,
        draft: typeof raw.draft === 'string' ? raw.draft : null,
        bytes: Number(raw.bytes ?? 0),
      }
      const list = turns.get(row.turnId)
      if (list) list.push(row)
      else turns.set(row.turnId, [row])
    }
    const ids: string[] = []
    for (const rows of turns.values()) {
      const users = rows.filter(row => row.role === 'user')
      if (users.length && isNativeCommand(users[0].draft ?? '')) continue
      for (const row of users) if (ownerText(row.draft ?? '')) ids.push(row.id)
      const replies = historyMessages(rows.filter(row => row.role === 'assistant'))
      const final = finalReply(replies.filter((row: HistoryMessageRow) => row.bytes))
      if (final) {
        ids.push(final.id)
        for (const part of final.parts ?? []) ids.push(part.id)
      }
    }
    if (ids.length) {
      const stream = inputs.ensureStream(id)
      inputs.add(stream, ids)
      queued.push({ threadId: id, stream, through: memoryHistoryThrough })
    }
    finish.run(id)
  }
  return queued
}
