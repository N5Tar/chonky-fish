import { DESKTOP } from '../../../core/contracts/spec.js'
import { now, reject } from './database.js'
import { requiresNewTurn } from './algorithms/follow-up.js'

// The database owns unsent input. Only the live turn can deliver it, and only
// a receipt from that turn can move it into the conversation.
export function followUps({ db, transaction, live, push, prepareFollowIssue, referencedIssue, spells, onQueueUnblocked }) {
  const get = db.prepare('SELECT * FROM followUp WHERE id=?')
  const listAll = db.prepare('SELECT threadId,id,text,state,savedDraft FROM followUp ORDER BY seq')
  const consume = db.prepare("DELETE FROM followUp WHERE id=? AND turnId=? AND state='steering' RETURNING id,text,source")
  const remove = db.prepare('DELETE FROM followUp WHERE id=?')
  const state = db.prepare('UPDATE followUp SET state=? WHERE id=?')
  const editing = db.prepare('SELECT id FROM followUp WHERE threadId=? AND savedDraft IS NOT NULL')
  const blocking = db.prepare("SELECT 1 FROM followUp WHERE threadId=? AND (state IN ('queued','steering') OR savedDraft IS NOT NULL) LIMIT 1")
  const saveDraft = db.prepare('UPDATE thread SET draft=?,updatedAt=? WHERE id=?')
  const stale = () => reject('本轮或待发消息已变化，请核对后再操作。')

  function canSteer(thread) {
    const task = live.get(thread.turnId)
    return !!task && task.steer !== null && task.instanceId === thread.provider &&
      task.model === thread.model && task.effort === thread.effort
  }

  // Receipt hints belong to the live writer. Keep the row locked as steering
  // until the ordered display event, including after the soft timeout.
  function attachReceipts(items, turnId) {
    const receipts = live.get(turnId)?.steerReceipts
    if (!receipts?.size) return items
    for (const item of items) {
      const status = receipts.get(item.id)?.status
      if (status) item.receipt = status
    }
    return items
  }
  function snapshotAll(threads) {
    const grouped = new Map()
    for (const { threadId, ...item } of listAll.iterate()) {
      let items = grouped.get(threadId)
      if (!items) grouped.set(threadId, items = [])
      items.push(item)
    }
    for (const row of threads) {
      const items = grouped.get(row.id)
      if (items) attachReceipts(items, row.turnId)
    }
    return grouped
  }

  function accepted(task, id) {
    const entry = task.steerReceipts?.get(id)
    if (!entry || entry.pendingText !== null || entry.status === 'accepted' || live.get(task.turnId) !== task) return
    clearTimeout(entry.timer)
    entry.status = 'accepted'
    push()
  }

  function submit(task, { id, text, spellBody = null, matched = null }) {
    // Start the clock at submission, including the handshake. Keep the draft
    // reference only until the writer is ready, in submission order.
    const entries = task.steerReceipts ??= new Map()
    const entry = { pendingText: text, spellBody: spellBody ?? null, matched }
    entries.set(id, entry)
    entry.timer = setTimeout(() => {
      entry.status = 'delayed'
      push()
    }, DESKTOP.work.steerReceiptMs).unref()
    if (task.steer !== undefined) deliver(task, id, entry)
  }

  function deliver(task, id, entry) {
    if (entry.pendingText === null || task.controller.signal.aborted || live.get(task.turnId) !== task) return
    const text = entry.pendingText
    const { spellBody, matched } = entry
    entry.pendingText = null
    entry.matched = null
    function stop(status) {
      if (entry.status === 'accepted' || !task.steerReceipts.delete(id)) return
      clearTimeout(entry.timer)
      task.issueIds.delete(id)
      transaction(() => state.run(status, id))
      push()
    }
    let issueId, wireText
    try {
      issueId = referencedIssue(text, matched?.decoded)
      wireText = spells ? spells.encodeForDelivery(text, spellBody, matched) : text
    } catch { return stop('held') }
    // Only fall back to Queue before a write and before a timeout warning.
    if (!task.steer) return stop(entry.status === 'delayed' ? 'held' : 'queued')
    if (issueId) task.issueIds.set(id, issueId)
    try { task.steer(id, wireText) } catch { stop('unconfirmed') }
  }

  function ready(task, steer) {
    if (live.get(task.turnId) !== task || task.steer !== undefined) return
    task.steer = steer
    if (!task.steerReceipts) return
    for (const [id, entry] of task.steerReceipts) deliver(task, id, entry)
  }

  function request({ type, mode, threadId, turnId, inputId, draft, expectedDraft, action }) {
    const thread = db.prepare('SELECT draft,turnId,coalesce(instanceId,provider) provider,model,effort FROM thread WHERE id=?').get(threadId)
    if (!thread || thread.turnId !== turnId) stale()
    const prior = get.get(inputId)
    const task = live.get(turnId)
    const active = task?.threadId === threadId && !task.controller.signal.aborted
    if (type === 'manageFollowUp') {
      if (!prior || prior.threadId !== threadId || prior.state === 'steering') stale()
      if (prior.savedDraft !== null) {
        if (!['update', 'discard'].includes(action)) stale()
        const text = action === 'update' ? thread.draft : prior.text
        if (!text.trim()) reject('待发消息不能为空。')
        if (action === 'update') {
          const matchedSpell = spells ? spells.match(text) : null
          const spellBody = matchedSpell?.body ?? null
          prepareFollowIssue(threadId, thread, text, spellBody, matchedSpell)
          // Manual edit/rewrite in Workbench takes over this follow-up so it will never trigger companion reporting.
          db.prepare("UPDATE followUp SET text=?,savedDraft=NULL,source='workbench',spellBody=? WHERE id=?").run(text, spellBody, inputId)
        } else {
          db.prepare('UPDATE followUp SET text=?,savedDraft=NULL WHERE id=?').run(text, inputId)
        }
        saveDraft.run(prior.savedDraft, now(), threadId)
        if (!blocking.get(threadId) && onQueueUnblocked) {
          return { threadId, turnId, afterCommit: () => onQueueUnblocked(threadId) }
        }
        return { threadId, turnId }
      }
      if (action === 'promote') {
        if (!active || prior.turnId !== turnId || prior.state !== 'queued' || requiresNewTurn(prior.text) || !canSteer(thread)) stale()
        prepareFollowIssue(threadId, thread, prior.text, prior.spellBody ?? null)
        state.run('steering', inputId)
        return { threadId, turnId, afterCommit: () => submit(task, prior) }
      }
      if (action === 'edit') {
        if (editing.get(threadId)) stale()
        if (prior.state === 'queued') {
          // Swap the queue item into the ordinary persistent editor. Its
          // original contents remain available to cancel across a restart.
          db.prepare('UPDATE followUp SET savedDraft=? WHERE id=?').run(thread.draft, inputId)
          saveDraft.run(prior.text, now(), threadId)
          return { threadId, turnId }
        }
        if (thread.draft) reject('输入框里还有草稿，请先处理草稿。')
        saveDraft.run(prior.text, now(), threadId)
      } else if (action !== 'remove') stale()
      const wasBlocking = prior.state === 'queued' || prior.savedDraft !== null
      remove.run(inputId)
      if (wasBlocking && !blocking.get(threadId) && onQueueUnblocked) {
        return { threadId, turnId, afterCommit: () => onQueueUnblocked(threadId) }
      }
      return { threadId, turnId }
    }

    const sent = db.prepare('SELECT turnId,threadId,text,role FROM message WHERE id=?').get(inputId)
    if (sent && sent.role !== 'user') stale()
    const duplicate = prior || sent
    if (duplicate) {
      if (duplicate.turnId !== turnId || duplicate.threadId !== threadId || duplicate.text !== draft) stale()
      return { threadId, turnId }
    }
    const expected = expectedDraft === undefined ? draft : expectedDraft
    if (!active || editing.get(threadId) || !draft.trim() || expected !== thread.draft || db.prepare('SELECT 1 FROM turn WHERE inputId=?').get(inputId)) {
      if (active && !editing.get(threadId) && draft.trim() && expectedDraft !== undefined && thread.draft !== expectedDraft) {
        reject('本轮或待发消息已变化，请核对后再操作。', 'STALE_DRAFT')
      }
      stale()
    }
    const steer = mode === 'steer' && canSteer(thread) && !requiresNewTurn(draft)
    const allowSpell = spells && !inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix)
    const matchedSpell = allowSpell ? spells.match(draft) : null
    const spellBody = matchedSpell?.body ?? null
    prepareFollowIssue(threadId, thread, draft, spellBody, matchedSpell)
    db.prepare('INSERT INTO followUp(id,threadId,turnId,text,state,source,spellBody) VALUES(?,?,?,?,?,?,?)')
      .run(inputId, threadId, turnId, draft, steer ? 'steering' : 'queued', 'workbench', spellBody)
    if (matchedSpell) spells.recordUse(matchedSpell.id)
    db.prepare("UPDATE thread SET draft='',updatedAt=? WHERE id=?").run(now(), threadId)
    return { threadId, turnId, afterCommit: steer ? () => submit(task, { id: inputId, text: draft, spellBody, matched: matchedSpell }) : undefined }
  }

  function receipt(task, event) {
    const entry = task.steerReceipts?.get(event.id)
    if (!entry || entry.pendingText !== null || (entry.status === 'accepted' && event.type === 'steerFailed')) return
    clearTimeout(entry.timer)
    task.steerReceipts.delete(event.id)
    if (event.type === 'steerFailed') {
      task.issueIds.delete(event.id)
      state.run('held', event.id)
    } else return consume.get(event.id, task.turnId)
  }

  function settle(task, completed, record) {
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

  function holdQueue(turnId) {
    const heldRows = db.prepare("SELECT id,threadId,turnId,source FROM followUp WHERE turnId=? AND state='queued' ORDER BY seq").all(turnId)
    if (heldRows.length) db.prepare("UPDATE followUp SET state='held' WHERE turnId=? AND state='queued'").run(turnId)
    return heldRows
  }

  function advance(turnId, start) {
    const next = db.prepare("SELECT * FROM followUp WHERE turnId=? AND state='queued' ORDER BY seq LIMIT 1").get(turnId)
    if (!next) return { continued: false, source: null, held: [], heldReason: null }
    if (next.savedDraft !== null) {
      const held = transaction(() => holdQueue(turnId))
      return { continued: false, source: null, held, heldReason: 'waiting_edit' }
    }
    const nextSource = next.source === 'companion' ? 'companion' : 'workbench'
    let result
    try {
      result = transaction(() => {
        remove.run(next.id)
        const turn = start({ threadId: next.threadId, inputId: next.id, draft: next.text }, true, undefined, nextSource, { body: next.spellBody ?? null })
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
  function enqueueExternal({ threadId, turnId, inputId, text, source = 'workbench' }) {
    const acceptedSource = source === 'companion' ? 'companion' : 'workbench'
    const prior = get.get(inputId)
    if (prior) {
      if (prior.threadId !== threadId || prior.text !== text || (acceptedSource === 'companion' && prior.source !== 'companion')) {
        reject('此发送标识已用于其他输入。', 'IDEMPOTENCY_CONFLICT')
      }
      const outcome = prior.state === 'held' ? 'held' : prior.state === 'unconfirmed' ? 'unconfirmed' : 'queued'
      return { threadId, turnId: prior.turnId, outcome, duplicate: true }
    }
    const sent = db.prepare('SELECT m.turnId,m.threadId,m.text,m.role,t.source FROM message m LEFT JOIN turn t ON t.id=m.turnId WHERE m.id=?').get(inputId)
    if (sent) {
      if (sent.role !== 'user' || sent.threadId !== threadId || sent.text !== text || (acceptedSource === 'companion' && sent.source !== 'companion')) {
        reject('此发送标识已用于其他输入。', 'IDEMPOTENCY_CONFLICT')
      }
      return { threadId, turnId: sent.turnId, outcome: 'accepted', duplicate: true }
    }
    const priorTurn = db.prepare(`SELECT t.id,t.threadId,t.source,
      (SELECT m.text FROM message m WHERE m.turnId=t.id AND m.role='user' ORDER BY m.seq LIMIT 1) userText
      FROM turn t WHERE t.inputId=?`).get(inputId)
    if (priorTurn) {
      if (priorTurn.threadId !== threadId || priorTurn.userText !== text || (acceptedSource === 'companion' && priorTurn.source !== 'companion')) {
        reject('此发送标识已用于其他输入。', 'IDEMPOTENCY_CONFLICT')
      }
      return { threadId, turnId: priorTurn.id, outcome: 'accepted', duplicate: true }
    }
    const thread = db.prepare('SELECT turnId,coalesce(instanceId,provider) provider,model,effort FROM thread WHERE id=?').get(threadId)
    if (!thread || !turnId || thread.turnId !== turnId) reject('该会话状态已变化，请重新查询后再发送。', 'STALE_TARGET')
    const task = live.get(turnId)
    if (!task || task.threadId !== threadId || task.controller.signal.aborted) {
      reject('该会话当前状态尚未确认，请回工作台核对后再发送。', 'SESSION_STATE_UNCERTAIN')
    }
    if (!text.trim()) reject('待发消息不能为空。', 'EMPTY_TEXT')
    prepareFollowIssue(threadId, thread, text)
    db.prepare('INSERT INTO followUp(id,threadId,turnId,text,state,source) VALUES(?,?,?,?,?,?)')
      .run(inputId, threadId, turnId, text, 'queued', acceptedSource)
    return { threadId, turnId, outcome: 'queued', duplicate: false }
  }

  return { request, enqueueExternal, ready, accepted, receipt, settle, advance, snapshotAll, canSteer, editing: id => !!editing.get(id) }
}
