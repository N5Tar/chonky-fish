import { randomUUID } from 'node:crypto'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { rebindDraft } from './algorithms/composer.ts'
import type { SqlRow, WorkDatabase } from './background-types.ts'
import { now, reject } from './database.ts'

export interface ForkWorkspaceGuard {
  assertReady(projectId: string, threadId: string): void
}

export interface ForkTargetRequest {
  readonly threadId: string
  readonly messageId: string
}

export interface ForkResult {
  readonly threadId: string
  readonly projectId: string
}

export interface ForkSourceThread {
  readonly id: string
  readonly provider: string
  readonly instanceId?: string | null
  readonly turnId?: string | null
}

const FORK_SUFFIX = ' fork'
const forkTitle = (title: unknown): string =>
  Array.from((typeof title === 'string' && title) ? title : '新会话')
    .slice(0, DESKTOP.work.maxTitleChars - FORK_SUFFIX.length)
    .join('') + FORK_SUFFIX

function copyForkHistory(
  db: WorkDatabase,
  id: string,
  sourceThreadId: string,
  rootThreadId: string,
  boundaryId: string,
  boundaryOrdinal: number | bigint,
): void {
  db.prepare('INSERT INTO threadFork(threadId,sourceThreadId,rootThreadId,turnId) VALUES(?,?,?,?)')
    .run(id, sourceThreadId, rootThreadId, boundaryId)
  db.prepare(`INSERT INTO forkHistory(threadId,turnId)
    SELECT ?,id FROM visibleTurn WHERE viewId=? AND ordinal<=? AND status IN ('completed','failed','cancelled')`)
    .run(id, sourceThreadId, boundaryOrdinal)
}

function cloneCheckout(db: WorkDatabase, targetId: string, sourceId: string): void {
  db.prepare(`INSERT INTO checkout(threadId,id,mode,branch,isRemote,startFromOrigin,path,device,inode,cleaned)
    SELECT ?,?,mode,branch,isRemote,startFromOrigin,path,device,inode,cleaned FROM checkout WHERE threadId=?`)
    .run(targetId, randomUUID(), sourceId)
}

export function installHistoryViews(db: { exec(sql: string): void }): void {
  // A fork shares immutable rows, including step output and child transcripts.
  // Keep the physical owner separate from the thread currently reading a row.
  db.exec(`
    CREATE TEMP VIEW visibleMessage AS
      SELECT m.threadId viewId,m.* FROM message m
      UNION ALL SELECT h.threadId,m.* FROM forkHistory h JOIN message m ON m.turnId=h.turnId;
    CREATE TEMP VIEW visibleTurn AS
      SELECT t.threadId viewId,t.rowid ordinal,t.* FROM turn t
      UNION ALL SELECT h.threadId,t.rowid,t.* FROM forkHistory h JOIN turn t ON t.id=h.turnId;
  `)
}

// Like T3's ThreadForkService, fork the run, not an arbitrary text offset.
// A new CLI session is only acquired if the owner sends a message in the fork.
export function forkThread(db: WorkDatabase, workspaces: ForkWorkspaceGuard, { threadId, messageId }: ForkTargetRequest): ForkResult {
  const source = db.prepare(`SELECT h.*,t.id boundary,t.ordinal,f.rootThreadId
    FROM thread h JOIN visibleTurn t ON t.viewId=h.id JOIN message m ON m.turnId=t.id
    LEFT JOIN threadFork f ON f.threadId=h.id
    WHERE h.id=? AND m.id=? AND m.role='assistant' AND trim(m.text)<>''
      AND m.status!='continuation' AND t.status='completed'`).get(threadId, messageId)
  if (!source || typeof source.projectId !== 'string' || typeof source.boundary !== 'string' ||
      (typeof source.ordinal !== 'number' && typeof source.ordinal !== 'bigint')) {
    reject('这条回复尚未完成或已不可用，无法分叉。')
  }
  workspaces.assertReady(source.projectId, threadId)
  const id = randomUUID()
  const rootThreadId = typeof source.rootThreadId === 'string' && source.rootThreadId ? source.rootThreadId : threadId
  db.prepare(`INSERT INTO thread(id,projectId,provider,instanceId,model,effort,turnId,title,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(id, source.projectId, source.provider, source.instanceId, source.model,
      source.effort, source.boundary, forkTitle(source.title), now())
  copyForkHistory(db, id, threadId, rootThreadId, source.boundary, source.ordinal)
  cloneCheckout(db, id, threadId)
  return { threadId: id, projectId: source.projectId }
}

// Fork from the completed turn immediately before a user message (or create a
// fresh draft if none exists) and prefill that message so the user can edit
// and resend without mutating the original thread.
export function correctMessage(db: WorkDatabase, workspaces: ForkWorkspaceGuard, { threadId, messageId }: ForkTargetRequest): ForkResult {
  const source = db.prepare(`SELECT h.*,p.scratch,t.ordinal,f.rootThreadId,m.text draftText
    FROM thread h JOIN project p ON p.id=h.projectId
    JOIN visibleTurn t ON t.viewId=h.id JOIN message m ON m.turnId=t.id
    LEFT JOIN threadFork f ON f.threadId=h.id
    WHERE h.id=? AND m.id=? AND m.role='user' AND trim(m.text)<>''`).get(threadId, messageId)
  if (!source || typeof source.projectId !== 'string' || typeof source.draftText !== 'string' ||
      (typeof source.ordinal !== 'number' && typeof source.ordinal !== 'bigint')) {
    reject('这条消息已不可用，无法纠错。')
  }
  workspaces.assertReady(source.projectId, threadId)
  const boundary = db.prepare(`SELECT id,ordinal FROM visibleTurn
    WHERE viewId=? AND ordinal<? AND status='completed' ORDER BY ordinal DESC LIMIT 1`)
    .get(threadId, source.ordinal)
  const boundaryId = boundary && typeof boundary.id === 'string' ? boundary.id : null
  const boundaryOrdinal = boundary && (typeof boundary.ordinal === 'number' || typeof boundary.ordinal === 'bigint')
    ? boundary.ordinal
    : null
  const id = randomUUID()
  const title = boundaryId ? forkTitle(source.title) : ''
  db.prepare(`INSERT INTO thread(id,projectId,provider,instanceId,model,effort,turnId,title,draft,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, source.projectId, source.provider, source.instanceId, source.model,
      source.effort, boundaryId, title, '', now())
  if (boundaryId !== null && boundaryOrdinal !== null) {
    const rootThreadId = typeof source.rootThreadId === 'string' && source.rootThreadId ? source.rootThreadId : threadId
    copyForkHistory(db, id, threadId, rootThreadId, boundaryId, boundaryOrdinal)
  }
  if (boundaryId !== null || !source.scratch) {
    cloneCheckout(db, id, threadId)
  }
  const replyCheck = boundaryId !== null
    ? db.prepare(`SELECT 1 FROM visibleMessage m JOIN turn t ON t.id=m.turnId
        WHERE m.viewId=? AND m.id=? AND m.role='assistant' AND m.status!='continuation'
          AND t.status IN ('completed','failed','cancelled','background')`)
    : null
  const citationCheck = boundaryId !== null
    ? db.prepare("SELECT 1 FROM visibleMessage WHERE viewId=? AND id=? AND role='assistant'")
    : null
  const draft = rebindDraft(source.draftText, id, {
    hasReply: assistantId => !!replyCheck?.get(id, assistantId),
    hasCitation: assistantId => !!citationCheck?.get(id, assistantId),
  }, DESKTOP.work.maxDraftChars)
  db.prepare('UPDATE thread SET draft=? WHERE id=?').run(draft, id)
  return { threadId: id, projectId: source.projectId }
}

// Private native refs are never part of a work-window snapshot. The selected
// instance and working directory must still match at the time of the first send.
export function forkSource(db: WorkDatabase, thread: ForkSourceThread, cwd: string | null): SqlRow | undefined {
  return db.prepare(`SELECT n.sessionId,n.nativeId FROM threadFork f
    JOIN turn t ON t.id=f.turnId LEFT JOIN nativeTurn n ON n.turnId=t.id AND n.cwd=?
      AND coalesce(t.instanceId,t.provider)=? AND t.provider='codex'
    WHERE f.threadId=? AND f.turnId=?`).get(cwd, thread.instanceId || thread.provider, thread.id, thread.turnId ?? null)
}
