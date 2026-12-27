import { isNativeCommand } from '../algorithms/composer.js'
import { finalReply, historyMessages } from '../algorithms/handoff.js'
import { ownerText } from './pending-inputs.js'

// Explicit one-time import. Keep only references, never copies of old replies.
// Read each thread's own rows, not the inherited history visible in its forks.
export function importHistory(db, inputs) {
  const threads = db.prepare(`SELECT id, memoryHistoryThrough FROM thread
    WHERE memoryMode='enabled' AND memoryHistoryThrough IS NOT NULL ORDER BY updatedAt DESC`).all()
  const messages = db.prepare(`SELECT m.id,m.turnId,m.role,m.status,m.phase,
      CASE WHEN m.role='user' THEN m.text END AS draft, length(trim(m.text)) AS bytes
    FROM message m JOIN turn t ON t.id=m.turnId AND t.threadId=m.threadId
    WHERE m.threadId=? AND m.seq<=? AND m.role IN ('user','assistant')
      AND t.status='completed' AND t.retrySuggested=0 ORDER BY m.seq`)
  const finish = db.prepare('UPDATE thread SET memoryHistoryThrough=NULL WHERE id=?')
  const queued = []
  for (const { id, memoryHistoryThrough } of threads) {
    const turns = Map.groupBy(messages.iterate(id, memoryHistoryThrough), row => row.turnId)
    const ids = []
    for (const rows of turns.values()) {
      const users = rows.filter(row => row.role === 'user')
      if (users.length && isNativeCommand(users[0].draft)) continue
      for (const row of users) if (ownerText(row.draft)) ids.push(row.id)
      const replies = historyMessages(rows.filter(row => row.role === 'assistant'))
      const final = finalReply(replies.filter(row => row.bytes))
      if (final) ids.push(final.id, ...(final.parts ?? []).map(row => row.id))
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
