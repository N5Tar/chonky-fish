import { DESKTOP } from '../../../core/contracts/spec.ts'
import { now, reject } from './database.ts'
import { requiresNewTurn } from './algorithms/follow-up.ts'
import type {
  FollowUpReceiptEntry,
  FollowUpReceiptEvent,
  FollowUpSnapshotItem,
  FollowUpTask,
  SqlRow,
  TransactionFn,
  TurnSource,
  WorkDatabase,
} from './background-types.ts'
import type { DecodedDraft } from './composer-types.ts'
import type { SpellDelivery, SpellDeliveryMatch } from './spell-delivery.ts'

export type FollowUpSpells = SpellDelivery

export interface FollowUpThreadInfo {
  readonly turnId: string | null
  readonly provider: string
  readonly model: string
  readonly effort: string
  readonly draft?: string
}

export interface FollowUpDeps {
  readonly db: WorkDatabase
  readonly transaction: TransactionFn
  readonly live: Map<string, FollowUpTask>
  readonly push: () => void
  readonly prepareFollowIssue: (
    threadId: string,
    thread: SqlRow,
    text: string,
    spellBody?: string | null,
    matchedSpell?: SpellDeliveryMatch | null,
  ) => void
  readonly referencedIssue: (text: string, decoded?: DecodedDraft) => number | string | null | undefined
  readonly spells?: FollowUpSpells | null
  readonly onQueueUnblocked?: (threadId: string) => void
}

export interface FollowUpRequestInput {
  readonly type: string
  readonly mode?: string
  readonly threadId: string
  readonly turnId: string
  readonly inputId: string
  readonly draft?: string
  readonly expectedDraft?: string
  readonly action?: string
}

export interface FollowUpRequestResult {
  readonly threadId: string
  readonly turnId: string
  readonly afterCommit?: () => void
}

export interface FollowUpExternalInput {
  readonly threadId: string
  readonly turnId: string
  readonly inputId: string
  readonly text: string
  readonly source?: string
}

export interface FollowUpExternalResult {
  readonly threadId: string
  readonly turnId: string
  readonly outcome: 'queued' | 'held' | 'unconfirmed' | 'accepted'
  readonly duplicate: boolean
}

export interface FollowUpHeldRow {
  readonly id: string
  readonly threadId: string
  readonly turnId: string
  readonly source: string
}

export interface FollowUpStartTurnResult {
  readonly turnId: string
  readonly afterCommit: () => void
}

export type FollowUpStartFn = (
  input: { readonly threadId: string; readonly inputId: string; readonly draft: string },
  queued: boolean,
  identity: undefined,
  source: TurnSource,
  spell: { readonly body: string | null },
) => FollowUpStartTurnResult

export interface FollowUpAdvanceResult {
  readonly continued: boolean
  readonly source: TurnSource | null
  readonly held: FollowUpHeldRow[]
  readonly heldReason: 'waiting_edit' | 'advance_failed' | null
}

const asStr = (value: unknown): string => typeof value === 'string' ? value : ''
const asNullStr = (value: unknown): string | null => typeof value === 'string' ? value : null

// The database owns unsent input. Only the live turn can deliver it, and only
// a receipt from that turn can move it into the conversation.
export function followUps({
  db,
  transaction,
  live,
  push,
  prepareFollowIssue,
  referencedIssue,
  spells,
  onQueueUnblocked,
}: FollowUpDeps) {
  const get = db.prepare('SELECT * FROM followUp WHERE id=?')
  const listAll = db.prepare('SELECT threadId,id,text,state,savedDraft FROM followUp ORDER BY seq')
  const consume = db.prepare("DELETE FROM followUp WHERE id=? AND turnId=? AND state='steering' RETURNING id,text,source")
  const remove = db.prepare('DELETE FROM followUp WHERE id=?')
  const state = db.prepare('UPDATE followUp SET state=? WHERE id=?')
  const editing = db.prepare('SELECT id FROM followUp WHERE threadId=? AND savedDraft IS NOT NULL')
  const blocking = db.prepare("SELECT 1 FROM followUp WHERE threadId=? AND (state IN ('queued','steering') OR savedDraft IS NOT NULL) LIMIT 1")
  const saveDraft = db.prepare('UPDATE thread SET draft=?,updatedAt=? WHERE id=?')
  function stale(): never {
    reject('本轮或待发消息已变化，请核对后再操作。')
  }

  function canSteer(thread: FollowUpThreadInfo): boolean {
    const task = thread.turnId ? live.get(thread.turnId) : undefined
    return !!task && task.steer !== null && task.instanceId === thread.provider &&
      task.model === thread.model && task.effort === thread.effort
  }

  // Receipt hints belong to the live writer. Keep the row locked as steering
  // until the ordered display event, including after the soft timeout.
  function attachReceipts(items: FollowUpSnapshotItem[], turnId: string | null): FollowUpSnapshotItem[] {
    const receipts = turnId ? live.get(turnId)?.steerReceipts : undefined
    if (!receipts?.size) return items
    for (const item of items) {
      const status = receipts.get(item.id)?.status
      if (status) item.receipt = status
    }
    return items
  }
  function snapshotAll(threads: readonly { readonly id: string; readonly turnId?: string | null }[]): Map<string, FollowUpSnapshotItem[]> {
    const grouped = new Map<string, FollowUpSnapshotItem[]>()
    for (const row of listAll.iterate()) {
      const threadId = asStr(row.threadId)
      const item: FollowUpSnapshotItem = {
        id: asStr(row.id),
        text: asStr(row.text),
        state: asStr(row.state),
        savedDraft: asNullStr(row.savedDraft),
      }
      let items = grouped.get(threadId)
      if (!items) grouped.set(threadId, items = [])
      items.push(item)
    }
    for (const row of threads) {
      const items = grouped.get(row.id)
      if (items) attachReceipts(items, row.turnId ?? null)
    }
    return grouped
  }

  function accepted(task: FollowUpTask, id: string): void {
    const entry = task.steerReceipts?.get(id)
    if (!entry || entry.pendingText !== null || entry.status === 'accepted' || live.get(task.turnId) !== task) return
    clearTimeout(entry.timer)
    entry.status = 'accepted'
    push()
  }

  function submit(
    task: FollowUpTask,
    { id, text, spellBody = null, matched = null }: {
      readonly id: string
      readonly text: string
      readonly spellBody?: string | null
      readonly matched?: SpellDeliveryMatch | null
    },
  ): void {
    // Start the clock at submission, including the handshake. Keep the draft
    // reference only until the writer is ready, in submission order.
    const entries = task.steerReceipts ??= new Map()
    const entry: FollowUpReceiptEntry = { pendingText: text, spellBody: spellBody ?? null, matched }
    entries.set(id, entry)
    entry.timer = setTimeout(() => {
      entry.status = 'delayed'
      push()
    }, DESKTOP.work.steerReceiptMs).unref()
    if (task.steer !== undefined) deliver(task, id, entry)
  }

  function deliver(task: FollowUpTask, id: string, entry: FollowUpReceiptEntry): void {
    if (entry.pendingText === null || task.controller.signal.aborted || live.get(task.turnId) !== task) return
    const text = entry.pendingText
    const { spellBody, matched } = entry
    entry.pendingText = null
    entry.matched = null
    function stop(status: 'held' | 'queued' | 'unconfirmed'): void {
      if (entry.status === 'accepted' || !task.steerReceipts?.delete(id)) return
      clearTimeout(entry.timer)
      task.issueIds.delete(id)
      transaction(() => state.run(status, id))
      push()
    }
    let issueId: number | string | null | undefined
    let wireText: string
    try {
      issueId = referencedIssue(text, matched?.decoded)
      wireText = spells ? spells.encodeForDelivery(text, spellBody, matched) : text
    } catch { return stop('held') }
    // Only fall back to Queue before a write and before a timeout warning.
    if (!task.steer) return stop(entry.status === 'delayed' ? 'held' : 'queued')
    if (issueId) task.issueIds.set(id, issueId)
    try { task.steer(id, wireText) } catch { stop('unconfirmed') }
  }

  function ready(task: FollowUpTask, steer: ((id: string, text: string) => void) | null): void {
    if (live.get(task.turnId) !== task || task.steer !== undefined) return
    task.steer = steer
    if (!task.steerReceipts) return
    for (const [id, entry] of task.steerReceipts) deliver(task, id, entry)
  }

  function request({ type, mode, threadId, turnId, inputId, draft = '', expectedDraft, action }: FollowUpRequestInput): FollowUpRequestResult {
    const thread = db.prepare('SELECT draft,turnId,coalesce(instanceId,provider) provider,model,effort FROM thread WHERE id=?').get(threadId)
    if (!thread || thread.turnId !== turnId) return stale()
    const threadRow = thread
    const threadInfo: FollowUpThreadInfo = {
      draft: asStr(threadRow.draft),
      turnId: asNullStr(threadRow.turnId),
      provider: asStr(threadRow.provider),
      model: asStr(threadRow.model),
      effort: asStr(threadRow.effort),
    }
    const prior = get.get(inputId)
    const task = live.get(turnId)
    const active = task?.threadId === threadId && !task.controller.signal.aborted
    if (type === 'manageFollowUp') {
      if (!prior || prior.threadId !== threadId || prior.state === 'steering') return stale()
      const priorRow = prior
      const priorText = asStr(priorRow.text)
      const priorSavedDraft = asNullStr(priorRow.savedDraft)
      if (priorSavedDraft !== null) {
        if (action !== 'update' && action !== 'discard') return stale()
        const text = action === 'update' ? asStr(threadRow.draft) : priorText
        if (!text.trim()) reject('待发消息不能为空。')
        if (action === 'update') {
          const matchedSpell = spells ? spells.match(text) : null
          const spellBody = matchedSpell?.body ?? null
          prepareFollowIssue(threadId, threadRow, text, spellBody, matchedSpell)
          // Manual edit/rewrite in Workbench takes over this follow-up so it will never trigger companion reporting.
          db.prepare("UPDATE followUp SET text=?,savedDraft=NULL,source='workbench',spellBody=? WHERE id=?").run(text, spellBody, inputId)
        } else {
          db.prepare('UPDATE followUp SET text=?,savedDraft=NULL WHERE id=?').run(text, inputId)
        }
        saveDraft.run(priorSavedDraft, now(), threadId)
        if (!blocking.get(threadId) && onQueueUnblocked) {
          return { threadId, turnId, afterCommit: () => onQueueUnblocked(threadId) }
        }
        return { threadId, turnId }
      }
      if (action === 'promote') {
        if (!active || !task || priorRow.turnId !== turnId || priorRow.state !== 'queued' || requiresNewTurn(priorText) || !canSteer(threadInfo)) return stale()
        const liveTask = task
        const spellBody = asNullStr(priorRow.spellBody)
        prepareFollowIssue(threadId, threadRow, priorText, spellBody)
        state.run('steering', inputId)
        return { threadId, turnId, afterCommit: () => submit(liveTask, { id: inputId, text: priorText, spellBody }) }
      }
      if (action === 'edit') {
        if (editing.get(threadId)) return stale()
        if (priorRow.state === 'queued') {
          // Swap the queue item into the ordinary persistent editor. Its
          // original contents remain available to cancel across a restart.
          db.prepare('UPDATE followUp SET savedDraft=? WHERE id=?').run(asStr(threadRow.draft), inputId)
          saveDraft.run(priorText, now(), threadId)
          return { threadId, turnId }
        }
        if (threadRow.draft) reject('输入框里还有草稿，请先处理草稿。')
        saveDraft.run(priorText, now(), threadId)
      } else if (action !== 'remove') return stale()
      const wasBlocking = priorRow.state === 'queued' || priorSavedDraft !== null
      remove.run(inputId)
      if (wasBlocking && !blocking.get(threadId) && onQueueUnblocked) {
        return { threadId, turnId, afterCommit: () => onQueueUnblocked(threadId) }
      }
      return { threadId, turnId }
    }

    const sent = db.prepare('SELECT turnId,threadId,text,role FROM message WHERE id=?').get(inputId)
    if (sent && sent.role !== 'user') return stale()
    const duplicate = prior || sent
    if (duplicate) {
      if (duplicate.turnId !== turnId || duplicate.threadId !== threadId || duplicate.text !== draft) return stale()
      return { threadId, turnId }
    }
    const expected = expectedDraft === undefined ? draft : expectedDraft
    if (!active || !task || editing.get(threadId) || !draft.trim() || expected !== threadRow.draft || db.prepare('SELECT 1 FROM turn WHERE inputId=?').get(inputId)) {
      if (active && !editing.get(threadId) && draft.trim() && expectedDraft !== undefined && threadRow.draft !== expectedDraft) {
        reject('本轮或待发消息已变化，请核对后再操作。', 'STALE_DRAFT')
      }
      return stale()
    }
    const liveTask = task
    const steer = mode === 'steer' && canSteer(threadInfo) && !requiresNewTurn(draft)
    const allowSpell = spells && !inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix)
    const matchedSpell = allowSpell ? spells.match(draft) : null
    const spellBody = matchedSpell?.body ?? null
    prepareFollowIssue(threadId, threadRow, draft, spellBody, matchedSpell)
    db.prepare('INSERT INTO followUp(id,threadId,turnId,text,state,source,spellBody) VALUES(?,?,?,?,?,?,?)')
      .run(inputId, threadId, turnId, draft, steer ? 'steering' : 'queued', 'workbench', spellBody)
    if (matchedSpell && spells) spells.recordUse(matchedSpell.id)
    db.prepare("UPDATE thread SET draft='',updatedAt=? WHERE id=?").run(now(), threadId)
    return { threadId, turnId, afterCommit: steer ? () => submit(liveTask, { id: inputId, text: draft, spellBody, matched: matchedSpell }) : undefined }
  }

  function receipt(task: FollowUpTask, event: FollowUpReceiptEvent): SqlRow | undefined {
    const entry = task.steerReceipts?.get(event.id)
    if (!entry || entry.pendingText !== null || (entry.status === 'accepted' && event.type === 'steerFailed')) return
    clearTimeout(entry.timer)
    task.steerReceipts?.delete(event.id)
    if (event.type === 'steerFailed') {
      task.issueIds.delete(event.id)
      state.run('held', event.id)
    } else return consume.get(event.id, task.turnId)
  }

  function settle(task: FollowUpTask, completed: boolean, record: (row: SqlRow | undefined) => void): FollowUpHeldRow[] {
    const { turnId, steerReceipts } = task
    // Cancellation or transport loss may bypass the last display boundary.
    // Map insertion order is the actual send order, even for promoted items.
    if (steerReceipts) {
      for (const [id, entry] of steerReceipts) {
        clearTimeout(entry.timer)
        if (entry.status === 'accepted') record(consume.get(id, turnId))
      }
      steerReceipts.clear()
    }
    db.prepare("UPDATE followUp SET state='unconfirmed' WHERE turnId=? AND state='steering'").run(turnId)
    return completed ? [] : holdQueue(turnId)
  }

  function holdQueue(turnId: string): FollowUpHeldRow[] {
    const heldRows = db.prepare("SELECT id,threadId,turnId,source FROM followUp WHERE turnId=? AND state='queued' ORDER BY seq").all(turnId)
      .map(row => ({ id: asStr(row.id), threadId: asStr(row.threadId), turnId: asStr(row.turnId), source: asStr(row.source) }))
    if (heldRows.length) db.prepare("UPDATE followUp SET state='held' WHERE turnId=? AND state='queued'").run(turnId)
    return heldRows
  }

  function advance(turnId: string, start: FollowUpStartFn): FollowUpAdvanceResult {
    const next = db.prepare("SELECT * FROM followUp WHERE turnId=? AND state='queued' ORDER BY seq LIMIT 1").get(turnId)
    if (!next) return { continued: false, source: null, held: [], heldReason: null }
    if (next.savedDraft !== null) {
      const held = transaction(() => holdQueue(turnId))
      return { continued: false, source: null, held, heldReason: 'waiting_edit' }
    }
    const nextSource: TurnSource = next.source === 'companion' ? 'companion' : 'workbench'
    let result: FollowUpStartTurnResult
    try {
      result = transaction(() => {
        remove.run(asStr(next.id))
        const turn = start(
          { threadId: asStr(next.threadId), inputId: asStr(next.id), draft: asStr(next.text) },
          true,
          undefined,
          nextSource,
          { body: asNullStr(next.spellBody) },
        )
        db.prepare("UPDATE followUp SET turnId=? WHERE turnId=? AND state='queued'").run(turn.turnId, turnId)
        return turn
      })
    } catch {
      // A changed checkout, model or unavailable provider must never lose input.
      const held = transaction(() => holdQueue(turnId))
      return { continued: false, source: null, held, heldReason: 'advance_failed' }
    }
    result.afterCommit()
    return { continued: true, source: nextSource, held: [], heldReason: null }
  }

  function enqueueExternal({ threadId, turnId, inputId, text, source = 'workbench' }: FollowUpExternalInput): FollowUpExternalResult {
    const acceptedSource: TurnSource = source === 'companion' ? 'companion' : 'workbench'
    const prior = get.get(inputId)
    if (prior) {
      if (prior.threadId !== threadId || prior.text !== text || (acceptedSource === 'companion' && prior.source !== 'companion')) {
        reject('此发送标识已用于其他输入。', 'IDEMPOTENCY_CONFLICT')
      }
      const outcome = prior.state === 'held' ? 'held' : prior.state === 'unconfirmed' ? 'unconfirmed' : 'queued'
      return { threadId, turnId: asStr(prior.turnId), outcome, duplicate: true }
    }
    const sent = db.prepare('SELECT m.turnId,m.threadId,m.text,m.role,t.source FROM message m LEFT JOIN turn t ON t.id=m.turnId WHERE m.id=?').get(inputId)
    if (sent) {
      if (sent.role !== 'user' || sent.threadId !== threadId || sent.text !== text || (acceptedSource === 'companion' && sent.source !== 'companion')) {
        reject('此发送标识已用于其他输入。', 'IDEMPOTENCY_CONFLICT')
      }
      return { threadId, turnId: asStr(sent.turnId), outcome: 'accepted', duplicate: true }
    }
    const priorTurn = db.prepare(`SELECT t.id,t.threadId,t.source,
      (SELECT m.text FROM message m WHERE m.turnId=t.id AND m.role='user' ORDER BY m.seq LIMIT 1) userText
      FROM turn t WHERE t.inputId=?`).get(inputId)
    if (priorTurn) {
      if (priorTurn.threadId !== threadId || priorTurn.userText !== text || (acceptedSource === 'companion' && priorTurn.source !== 'companion')) {
        reject('此发送标识已用于其他输入。', 'IDEMPOTENCY_CONFLICT')
      }
      return { threadId, turnId: asStr(priorTurn.id), outcome: 'accepted', duplicate: true }
    }
    const thread = db.prepare('SELECT turnId,coalesce(instanceId,provider) provider,model,effort FROM thread WHERE id=?').get(threadId)
    if (!thread || !turnId || thread.turnId !== turnId) { reject('该会话状态已变化，请重新查询后再发送。', 'STALE_TARGET'); return stale() }
    const threadRow = thread
    const task = live.get(turnId)
    if (!task || task.threadId !== threadId || task.controller.signal.aborted) {
      reject('该会话当前状态尚未确认，请回工作台核对后再发送。', 'SESSION_STATE_UNCERTAIN')
    }
    if (!text.trim()) reject('待发消息不能为空。', 'EMPTY_TEXT')
    prepareFollowIssue(threadId, threadRow, text)
    db.prepare('INSERT INTO followUp(id,threadId,turnId,text,state,source) VALUES(?,?,?,?,?,?)')
      .run(inputId, threadId, turnId, text, 'queued', acceptedSource)
    return { threadId, turnId, outcome: 'queued', duplicate: false }
  }

  return { request, enqueueExternal, ready, accepted, receipt, settle, advance, snapshotAll, canSteer, editing: (id: string): boolean => !!editing.get(id) }
}
