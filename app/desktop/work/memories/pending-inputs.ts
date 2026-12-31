import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { EpisodeSourceRole } from '../../../../core/modules/memory/types.ts'
import { decodeDraft } from '../algorithms/composer.ts'
import { citationParts } from '../algorithms/citations.ts'
import type { PreviousMessageMatch } from '../../modules/episode-memory.ts'

export interface PendingInputMessage {
  readonly id: string
  readonly role: EpisodeSourceRole
  text: string
  readonly at: string
  readonly ids?: string[]
}

export interface PendingInputs {
  previous(
    threadId: string,
    stream: string,
    turnId: string,
    id: string,
    handled: Set<string>,
    quote: string,
    role?: EpisodeSourceRole,
  ): PreviousMessageMatch | undefined
  add(stream: string, ids: readonly string[]): void
  ensureStream(threadId: string): string
  enqueue(stream: string, turnId: string, handled: ReadonlySet<string>, replyIds: readonly string[]): void
  discardTurn(turnId: string): void
  pendingCount(): number
  has(stream: string): boolean
  last(stream: string, exclude?: string): number | null
  read(stream: string, through: number): PendingInputMessage[]
  commit(stream: string, batch: readonly { readonly id: string; readonly ids?: readonly string[] }[]): void
}

// Attachments, quoted answers, CLI hand-offs and tool output are not owner text.
export const ownerText = (draft: string): string => citationParts(decodeDraft(draft)).map(part =>
  typeof part === 'string' ? part : part.comment || '').join('').trim()

// A stream has one ordered queue and one durable cursor. A later input must
// never advance that cursor past a partially processed message.
export function pendingInputs(db: DatabaseSync): PendingInputs {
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
  function previous(
    threadId: string,
    stream: string,
    turnId: string,
    id: string,
    handled: Set<string>,
    quote: string,
    role?: EpisodeSourceRole,
  ): PreviousMessageMatch | undefined {
    // Match the immediately preceding reply first when both speakers used the
    // same words. Explicit attribution must match that speaker's actual text.
    if (role !== 'user') {
      const parts = answer.all(stream, threadId, id)
      const text = parts.map(row => String(row.text)).join('')
      if (text && text.includes(quote)) return { text, sourceRole: 'assistant', markHandled() {
        for (const part of parts) drop.run(String(part.id), stream)
      } }
      if (role === 'assistant') return
    }
    const prior = preceding.get(threadId, id)
    if (prior && typeof prior.id === 'string' && typeof prior.text === 'string' &&
      (prior.turnId === turnId ? !handled.has(prior.id) : prior.stream === stream && prior.status === 'completed')) {
      const text = ownerText(prior.text)
      const priorId = prior.id
      const sameTurn = prior.turnId === turnId
      if (text.includes(quote)) return { text, sourceRole: 'user', markHandled() {
        if (sameTurn) handled.add(priorId)
        else drop.run(priorId, stream)
      } }
    }
  }
  function add(stream: string, ids: readonly string[]): void {
    if (ids.length) clearStaleFailure.run(stream, stream)
    for (const id of ids) insert.run(id, stream)
  }
  return {
    previous, add,
    ensureStream(threadId) {
      const row = db.prepare('SELECT id FROM episodeStream WHERE threadId=?').get(threadId)
      if (row && typeof row.id === 'string') return row.id
      const stream = randomUUID().replaceAll('-', '')
      db.prepare('INSERT INTO episodeStream(id,threadId) VALUES(?,?)').run(stream, threadId)
      return stream
    },
    enqueue(stream, turnId, handled, replyIds) {
      const pending: string[] = []
      for (const row of users.iterate(turnId)) {
        const id = String(row.id)
        if (!handled.has(id) && ownerText(String(row.text))) pending.push(id)
      }
      add(stream, pending)
      // Acknowledgements to a memory-only exchange can repeat excluded text.
      // Other user messages in the same turn still need their final answer.
      if (!handled.size || pending.length) add(stream, replyIds)
    },
    discardTurn(turnId) {
      db.prepare('DELETE FROM episodeInput WHERE messageId IN (SELECT id FROM message WHERE turnId=?)').run(turnId)
    },
    pendingCount: () => Number(db.prepare(`SELECT count(*) n FROM episodeInput i JOIN episodeStream s ON s.id=i.stream
      JOIN message m ON m.id=i.messageId WHERE s.threadId IS NOT NULL AND m.status!='continuation'`).get()?.n ?? 0),
    has: stream => !!remaining.get(stream),
    last: (stream, exclude = '') => {
      const seq = last.get(stream, exclude)?.seq
      return typeof seq === 'number' ? seq : null
    },
    read(stream, through) {
      const rows: PendingInputMessage[] = []
      const replies = new Map<string, { id: string; role: 'assistant'; text: string; at: string; ids: string[] }>()
      for (const row of messages.iterate(stream, through)) {
        if (row.status !== 'completed') break
        const id = String(row.id)
        const text = String(row.text)
        const at = String(row.at)
        const turnId = String(row.turnId)
        if (row.role === 'user') rows.push({ id, role: 'user', text: ownerText(text), at })
        else {
          let reply = replies.get(turnId)
          if (!reply) {
            reply = { id, role: 'assistant', text: '', at, ids: [] }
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
