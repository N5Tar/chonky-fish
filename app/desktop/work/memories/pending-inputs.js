import { randomUUID } from 'node:crypto'
import { decodeDraft } from '../algorithms/composer.js'
import { citationParts } from '../algorithms/citations.js'

// Attachments, quoted answers, CLI hand-offs and tool output are not owner text.
export const ownerText = draft => citationParts(decodeDraft(draft)).map(part =>
  typeof part === 'string' ? part : part.comment || '').join('').trim()

// A stream has one ordered queue and one durable cursor. A later input must
// never advance that cursor past a partially processed message.
export function pendingInputs(db) {
  const last = db.prepare(`SELECT max(m.seq) AS seq FROM episodeInput i JOIN message m ON m.id=i.messageId
    WHERE i.stream=? AND m.turnId<>?`)
  const messages = db.prepare(`SELECT m.id,m.turnId,m.role,m.text,t.status,
      CASE WHEN m.role='assistant' THEN t.updatedAt ELSE coalesce(m.steeredAt,t.startedAt,t.updatedAt) END AS at
    FROM episodeInput i JOIN episodeStream s ON s.id=i.stream
    JOIN message m ON m.id=i.messageId AND m.threadId=s.threadId
    JOIN turn t ON t.id=m.turnId AND t.threadId=s.threadId
    WHERE i.stream=? AND m.role IN ('user','assistant') AND m.seq<=? ORDER BY m.seq`)
  // A deleted or reset stream is detached before its reply snapshot, but cleanup deletes the inputs later.
  const remaining = db.prepare(`SELECT 1 FROM episodeInput i JOIN episodeStream s ON s.id=i.stream
    WHERE i.stream=? AND s.threadId IS NOT NULL LIMIT 1`)
  const drop = db.prepare('DELETE FROM episodeInput WHERE messageId=? AND stream=?')
  const insert = db.prepare('INSERT INTO episodeInput(messageId,stream) VALUES(?,?)')
  const clearStaleFailure = db.prepare(`UPDATE episodeStream SET failureReason=NULL
    WHERE id=? AND failureReason IS NOT NULL AND NOT EXISTS (SELECT 1 FROM episodeInput WHERE stream=?)`)
  const users = db.prepare("SELECT id,text FROM message WHERE turnId=? AND role='user'")
  const preceding = db.prepare(`SELECT m.id,m.turnId,m.text,i.stream,t.status FROM message m
    JOIN turn t ON t.id=m.turnId AND t.threadId=m.threadId LEFT JOIN episodeInput i ON i.messageId=m.id
    WHERE m.threadId=? AND m.role='user' AND m.seq < (SELECT seq FROM message WHERE id=?)
    ORDER BY m.seq DESC LIMIT 1`)

  const answer = db.prepare(`SELECT m.id,m.text FROM message m JOIN episodeInput i ON i.messageId=m.id
    JOIN turn t ON t.id=m.turnId WHERE i.stream=? AND m.role='assistant' AND t.status='completed'
    AND m.turnId=(SELECT turnId FROM message WHERE threadId=? AND role IN ('user','assistant')
      AND seq < (SELECT seq FROM message WHERE id=?) ORDER BY seq DESC LIMIT 1) ORDER BY m.seq`)
  function previous(threadId, stream, turnId, id, handled, quote, role) {
    // Match the immediately preceding reply first when both speakers used the
    // same words. Explicit attribution must match that speaker's actual text.
    if (role !== 'user') {
      const parts = answer.all(stream, threadId, id)
      const text = parts.map(row => row.text).join('')
      if (text && text.includes(quote)) return { text, sourceRole: 'assistant', markHandled() {
        for (const part of parts) drop.run(part.id, stream)
      } }
      if (role === 'assistant') return
    }
    const prior = preceding.get(threadId, id)
    if (prior && (prior.turnId === turnId ? !handled.has(prior.id) : prior.stream === stream && prior.status === 'completed')) {
      const text = ownerText(prior.text)
      if (text.includes(quote)) return { text, sourceRole: 'user', markHandled() {
        if (prior.turnId === turnId) handled.add(prior.id)
        else drop.run(prior.id, stream)
      } }
    }
  }
  function add(stream, ids) {
    if (ids.length) clearStaleFailure.run(stream, stream)
    for (const id of ids) insert.run(id, stream)
  }
  return {
    previous, add,
    ensureStream(threadId) {
      const row = db.prepare('SELECT id FROM episodeStream WHERE threadId=?').get(threadId)
      if (row) return row.id
      const stream = randomUUID().replaceAll('-', '')
      db.prepare('INSERT INTO episodeStream(id,threadId) VALUES(?,?)').run(stream, threadId)
      return stream
    },
    enqueue(stream, turnId, handled, replyIds) {
      const pending = []
      for (const { id, text } of users.iterate(turnId)) {
        if (!handled.has(id) && ownerText(text)) pending.push(id)
      }
      add(stream, pending)
      // Acknowledgements to a memory-only exchange can repeat excluded text.
      // Other user messages in the same turn still need their final answer.
      if (!handled.size || pending.length) add(stream, replyIds)
    },
    discardTurn(turnId) {
      db.prepare('DELETE FROM episodeInput WHERE messageId IN (SELECT id FROM message WHERE turnId=?)').run(turnId)
    },
    pendingCount: () => db.prepare(`SELECT count(*) n FROM episodeInput i JOIN episodeStream s ON s.id=i.stream
      JOIN message m ON m.id=i.messageId WHERE s.threadId IS NOT NULL AND m.status!='continuation'`).get().n,
    has: stream => !!remaining.get(stream),
    last: (stream, exclude = '') => last.get(stream, exclude).seq,
    read(stream, through) {
      const rows = [], replies = new Map()
      for (const { id, text, at, status, turnId, role } of messages.iterate(stream, through)) {
        if (status !== 'completed') break
        if (role === 'user') rows.push({ id, role, text: ownerText(text), at })
        else {
          let reply = replies.get(turnId)
          if (!reply) {
            reply = { id, role, text: '', at, ids: [] }
            replies.set(turnId, reply)
            rows.push(reply)
          }
          reply.text += text
          reply.ids.push(id)
        }
      }
      return rows
    },
    commit(stream, batch) {
      for (const item of batch) for (const id of item.ids ?? [item.id]) drop.run(id, stream)
    },
  }
}
