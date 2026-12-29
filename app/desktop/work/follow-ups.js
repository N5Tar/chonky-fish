import { now, reject } from './database.js'
import { requiresNewTurn } from './algorithms/follow-up.js'

// The database owns unsent input. Only the live turn can deliver it, and only
// a receipt from that turn can move it into the conversation.
export function followUps({ db, transaction, live, push, prepareFollowIssue, referencedIssue, onQueueUnblocked }) {
  const get = db.prepare('SELECT * FROM followUp WHERE id=?')
  const remove = db.prepare('DELETE FROM followUp WHERE id=?')
  const state = db.prepare('UPDATE followUp SET state=? WHERE id=?')
  const editing = db.prepare('SELECT id FROM followUp WHERE threadId=? AND savedDraft IS NOT NULL')
  const blocking = db.prepare("SELECT 1 FROM followUp WHERE threadId=? AND (state IN ('queued','steering') OR savedDraft IS NOT NULL) LIMIT 1")
  const saveDraft = db.prepare('UPDATE thread SET draft=?,updatedAt=? WHERE id=?')
  const waiting = db.prepare("SELECT * FROM followUp WHERE turnId=? AND state='steering' ORDER BY seq")
  const stale = () => reject('本轮或待发消息已变化，请核对后再操作。')

  function canSteer(thread) {
    const task = live.get(thread.turnId)
    return !!task && task.steer !== null && task.instanceId === thread.provider &&
      task.model === thread.model && task.effort === thread.effort
  }

  function deliver(task, item) {
    if (task.steer === undefined || task.controller.signal.aborted || live.get(task.turnId) !== task) return
    let issueId
    try { issueId = referencedIssue(item.text) } catch {
      transaction(() => state.run('held', item.id))
      return push()
    }
    try {
      if (task.steer) {
        if (issueId) task.issueIds.set(item.id, issueId)
        return task.steer(item.id, item.text)
      }
      // A known unsupported driver can safely queue before any write.
      transaction(() => state.run('queued', item.id))
    } catch {
      task.issueIds.delete(item.id)
      transaction(() => state.run('unconfirmed', item.id))
    }
    push()
  }

  function ready(task, steer) {
    if (live.get(task.turnId) !== task || task.steer !== undefined) return
    task.steer = steer
    for (const item of waiting.all(task.turnId)) deliver(task, item)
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
          prepareFollowIssue(threadId, thread, text)
          // Manual edit/rewrite in Workbench takes over this follow-up so it will never trigger companion reporting.
          db.prepare("UPDATE followUp SET text=?,savedDraft=NULL,source='workbench' WHERE id=?").run(text, inputId)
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
        prepareFollowIssue(threadId, thread, prior.text)
        state.run('steering', inputId)
        return { threadId, turnId, afterCommit: () => deliver(task, prior) }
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
    prepareFollowIssue(threadId, thread, draft)
    db.prepare('INSERT INTO followUp(id,threadId,turnId,text,state,source) VALUES(?,?,?,?,?,?)')
      .run(inputId, threadId, turnId, draft, steer ? 'steering' : 'queued', 'workbench')
    db.prepare("UPDATE thread SET draft='',updatedAt=? WHERE id=?").run(now(), threadId)
    return { threadId, turnId, afterCommit: steer ? () => deliver(task, { id: inputId, text: draft }) : undefined }
  }

  function receipt(task, event) {
    const item = get.get(event.id)
    if (!item || item.turnId !== task.turnId || item.state !== 'steering') return
    if (event.type === 'steerFailed') {
      task.issueIds.delete(item.id)
      state.run('held', item.id)
    } else {
      remove.run(item.id)
      return item
    }
  }

  function settle(turnId, completed) {
    db.prepare("UPDATE followUp SET state='unconfirmed' WHERE turnId=? AND state='steering'").run(turnId)
    if (completed) return []
    const heldRows = db.prepare("SELECT id,threadId,turnId,source FROM followUp WHERE turnId=? AND state='queued' ORDER BY seq").all(turnId)
    if (heldRows.length) db.prepare("UPDATE followUp SET state='held' WHERE turnId=? AND state='queued'").run(turnId)
    return heldRows
  }

  function advance(turnId, start) {
    const next = db.prepare("SELECT * FROM followUp WHERE turnId=? AND state='queued' ORDER BY seq LIMIT 1").get(turnId)
    if (!next) return { continued: false, source: null, held: [], heldReason: null }
    if (next.savedDraft !== null) {
      const held = transaction(() => settle(turnId, false))
      return { continued: false, source: null, held, heldReason: 'waiting_edit' }
    }
    const nextSource = next.source === 'companion' ? 'companion' : 'workbench'
    let result
    try {
      result = transaction(() => {
        remove.run(next.id)
        const turn = start({ threadId: next.threadId, inputId: next.id, draft: next.text }, true, undefined, nextSource)
        db.prepare("UPDATE followUp SET turnId=? WHERE turnId=? AND state='queued'").run(turn.turnId, turnId)
        return turn
      })
    } catch {
      // A changed checkout, model or unavailable provider must never lose input.
      const held = transaction(() => settle(turnId, false))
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

  return { request, enqueueExternal, ready, receipt, settle, advance, canSteer, editing: id => !!editing.get(id) }
}
