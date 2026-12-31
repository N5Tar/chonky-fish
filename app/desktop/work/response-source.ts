import { DESKTOP } from '../../../core/contracts/spec.ts'
import type { WorkDatabase, WorkStatement } from './background-types.ts'
import type { ResponseAgentRef } from './composer-types.ts'
import { reject } from './database.ts'

export type { ResponseAgentRef }

export interface ResponseSourceResult {
  readonly text: string
  readonly agents: ResponseAgentRef[]
}

interface ResponseSourceStatements {
  readonly opening: WorkStatement
  readonly tail: WorkStatement
  readonly agents: WorkStatement
}

const statementCache = new WeakMap<WorkDatabase, ResponseSourceStatements>()

function statementsFor(db: WorkDatabase): ResponseSourceStatements {
  const cached = statementCache.get(db)
  if (cached) return cached
  const created: ResponseSourceStatements = {
    opening: db.prepare(`SELECT m.seq,m.turnId,m.status,m.text FROM visibleMessage m
      WHERE m.viewId=? AND m.id=? AND m.role='assistant' AND m.status!='continuation'`),
    tail: db.prepare('SELECT role,status,text FROM message WHERE turnId=? AND seq>? ORDER BY seq'),
    agents: db.prepare(`SELECT m.title,a.childId FROM message m JOIN agentThread a ON a.messageId=m.id
      WHERE m.turnId=? AND m.seq<? AND m.seq>coalesce((
        SELECT max(seq) FROM message WHERE turnId=m.turnId AND role='user' AND seq<?),0)
      ORDER BY m.seq LIMIT ?`),
  }
  statementCache.set(db, created)
  return created
}

// Resolve the reference in the sending conversation. Never read an arbitrary
// thread, CLI transcript, tool result or private reasoning for a reply.
export function responseSource(db: WorkDatabase, threadId: string, id: string): ResponseSourceResult {
  const stmts = statementsFor(db)
  const opening = stmts.opening.get(threadId, id)
  if (!opening || typeof opening.turnId !== 'string' || typeof opening.text !== 'string' ||
      typeof opening.status !== 'string' || (typeof opening.seq !== 'number' && typeof opening.seq !== 'bigint')) {
    reject('找不到引用的回答。')
  }
  let text = opening.text
  for (const row of stmts.tail.iterate(opening.turnId, opening.seq)) {
    // Match activityRows, including the fragments in pre-status transcripts.
    if (row.role !== 'assistant' || !(row.status === 'continuation' || (row.status === '' && opening.status === ''))) break
    if (typeof row.text === 'string') text += row.text
  }
  const agents: ResponseAgentRef[] = []
  for (const row of stmts.agents.all(opening.turnId, opening.seq, opening.seq, DESKTOP.work.composer.replyAgents)) {
    if (typeof row.title === 'string' && typeof row.childId === 'string') {
      agents.push({ title: row.title, childId: row.childId })
    }
  }
  return { text, agents }
}
