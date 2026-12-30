import { rejectModel } from '../providers/errors.js'
import { runWorkApi, validateApiDraft } from '../providers/work-api.js'
import { measuredDuration } from './algorithms/call-monitor.js'
import { decodeDraft, draftSummary, isNativeCommand } from './algorithms/composer.js'
import { validAnswers } from './algorithms/answers.js'
import { randomUUID } from 'node:crypto'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { locked, now, reject, WorkError } from './database.js'
import { forkSource } from './forks.js'
import { responseSource } from './response-source.js'
import { defersHistory, finalReply, handoffBudget, handoffText, historyMessages } from './algorithms/handoff.js'
import { stepContent } from './algorithms/step.js'
import { encodeStepBody } from './algorithms/step-codec.js'
import { followUps } from './follow-ups.js'
import { spellDelivery } from './spell-delivery.js'
import { backgroundGroup, backgroundQueue } from './background.js'
import { recordAgents } from './agent-threads.js'
import { deriveContinuationDisposition, normalizeTurnSource } from './algorithms/companion-report.js'

const limits = DESKTOP.work
const terminal = new Set(['completed', 'cancelled', 'failed', 'unknown'])
export const titleOf = draft => Array.from(draftSummary(draft).split(/\r?\n/, 1)[0]).slice(0, limits.maxTitleChars).join('')

// Only the current, live driver can attach a callback to a persisted pending item.
// Replies and cancellation are dispatched after COMMIT, never while rolling back.
export function timeline({ db, transaction, available, runner, resolveApi, translate, inspect = runner.inspect, agentProviders = () => [], agentRoles, push, notice, workspaces, issues, memories, onReportEvent = () => {}, clock, monitorLimits, onMonitorEvent }) {
  const live = new Map()
  const turnSource = turnId => db.prepare('SELECT source FROM turn WHERE id=?').get(turnId)?.source || 'unknown'
  const spells = spellDelivery(db)
  const follow = followUps({ db, transaction, live, push, prepareFollowIssue, referencedIssue, spells, onQueueUnblocked: () => background.schedule() })
  const message = db.prepare('INSERT INTO message(id,threadId,turnId,role,title,text,status) VALUES(?,?,?,?,?,?,?)')
  const saveStep = db.prepare(`INSERT INTO stepInfo(messageId,kind,summary,startedAt,exitCode,durationMs,viewedImagePath,appId,detailZstd)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(messageId) DO UPDATE SET kind=excluded.kind,summary=excluded.summary,
    exitCode=excluded.exitCode,durationMs=excluded.durationMs,viewedImagePath=excluded.viewedImagePath,appId=excluded.appId,detailZstd=excluded.detailZstd`)
  const clearStepText = db.prepare("UPDATE message SET text='' WHERE id=?")
  const setStepBlob = db.prepare('UPDATE stepInfo SET detailZstd=? WHERE messageId=?')
  const runningSteps = db.prepare(`SELECT m.id,m.text,s.kind FROM message m JOIN stepInfo s ON s.messageId=m.id
    WHERE m.turnId=? AND m.role='step' AND m.status='running' AND s.kind NOT IN ('compaction','agent')
      AND s.detailZstd IS NULL AND length(m.text)>? AND m.id NOT IN (SELECT value FROM json_each(?))`)
  function settleStepBodies(turnId, status, excludedIds = []) {
    if (status === 'running') return
    const excluded = excludedIds.length ? JSON.stringify(excludedIds) : '[]'
    for (const row of runningSteps.all(turnId, limits.inlineStepChars, excluded)) {
      const { detailZstd } = encodeStepBody(row.text, row.kind, status, limits)
      if (!detailZstd) continue
      clearStepText.run(row.id)
      setStepBlob.run(detailZstd, row.id)
    }
  }
  const setStatus = db.prepare('UPDATE turn SET status=?,error=?,updatedAt=? WHERE id=?')
  const background = backgroundQueue({ db, transaction, live, runner, start, push, notice, setStatus, settleStepBodies,
    onReportEvent, turnSource, clock, monitorLimits, onMonitorEvent,
    onDiscard: turnId => memories?.discardTurn(turnId),
    onFinish(task) {
      memories?.onTurnSettled(task.threadId)
    } })
  const pending = db.prepare('SELECT 1 FROM pending WHERE turnId=? LIMIT 1')
  const running = turnId => pending.get(turnId) ? 'waiting' : 'running'
  // The system marker separates pre-v4, view-only history from local CLI work.
  const missed = db.prepare(`SELECT t.provider,m.role,m.seq,m.status,m.turnId,length(CAST(m.text AS BLOB)) bytes
    FROM visibleMessage m JOIN turn t ON t.id=m.turnId
    WHERE m.viewId=? AND m.seq>max(?,coalesce((SELECT max(seq) FROM visibleMessage WHERE viewId=? AND role='system'),0))
      AND coalesce(t.instanceId,t.provider)<>? AND t.status='completed' AND m.role IN ('user','assistant') AND m.text<>''
    ORDER BY m.seq`)
  const historyBody = db.prepare('SELECT text FROM message WHERE seq=?')
  const occupancy = db.prepare('SELECT used,size FROM contextUsage WHERE threadId=? AND provider=? AND model=?')
  const estimate = db.prepare(`SELECT coalesce(sum(length(CAST(m.text AS BLOB))),0) bytes
    FROM message m JOIN turn t ON t.id=m.turnId WHERE m.threadId=? AND m.seq<=?
      AND coalesce(t.instanceId,t.provider)=? AND m.role IN ('user','assistant')`)

  function checkIssue(id) {
    if (!issues) reject('议题插件未启用，请移除引用或启用插件。')
    issues.checkReference(id)
  }

  function referencedIssue(draft, decoded = decodeDraft(draft)) {
    const { issue, invalidIssue } = decoded
    if (invalidIssue) reject('议题引用无效，请重新选择。')
    if (issue) checkIssue(issue.id)
    return issue?.id
  }

  function inputBudget(threadId, draft, issueId, usage, nativeBytes) {
    const budget = handoffBudget(draft, id => responseSource(db, threadId, id), usage, nativeBytes)
    if (issueId && !budget) reject('剩余上下文不足以发送本次提问和议题引用，请精简输入。')
    return budget
  }

  function prepareFollowIssue(threadId, thread, draft, spellBody = null, matched = null) {
    const id = referencedIssue(draft, matched?.decoded)
    if (id) inputBudget(threadId, spells.encodeForDelivery(draft, spellBody, matched), id, occupancy.get(threadId, thread.provider, thread.model))
  }

  // Only the original user message is retryable. A background wake has
  // no user input, and a later steering message is a separate action.
  const retryInput = db.prepare(`SELECT m.seq,t.spellBody FROM thread h JOIN turn t ON h.turnId=t.id
    JOIN message m ON m.turnId=t.id WHERE h.id=? AND t.id=? AND t.threadId=h.id
      AND (t.status='failed' OR (t.status='completed' AND t.retrySuggested=1))
    AND m.role='user' AND m.steeredAt IS NULL ORDER BY m.seq LIMIT 1`)
  const canRetry = ({ id, turnId }) => !!retryInput.get(id, turnId)
  function retry(request) {
    const input = retryInput.get(request.threadId, request.turnId)
    if (!input) reject('这一轮已结束或已重试。')
    return start({ ...request, inputId: randomUUID(), draft: historyBody.get(input.seq).text }, true, undefined, 'workbench', { body: input.spellBody ?? null })
  }

  function start({ threadId, inputId, draft, expectedDraft, expectedProvider, expectedProjectId, expectedModel, expectedEffort, expectedWorkspaceId }, preserveDraft = false, wake, source = 'workbench', frozenSpell) {
    const acceptedSource = normalizeTurnSource(source)
    // The draft may change between the native snapshot and acceptance.
    const thread = db.prepare('SELECT * FROM thread WHERE id=?').get(threadId)
    if (!thread || (expectedProvider !== undefined && (thread.instanceId || thread.provider) !== expectedProvider) ||
        (expectedProjectId !== undefined && thread.projectId !== expectedProjectId)) {
      reject('项目或执行器已变化，请核对后重新发送。')
    }
    const prior = db.prepare(`SELECT turn.id,turn.threadId,message.text FROM turn JOIN message
      ON message.turnId=turn.id AND message.role='user' WHERE inputId=? ORDER BY message.seq LIMIT 1`).get(inputId)
    if (prior) {
      if (prior.threadId !== threadId || prior.text !== draft) reject('此发送标识已用于其他输入。')
      return { threadId, turnId: prior.id }
    }
    if (db.prepare('SELECT 1 FROM followUp WHERE id=? UNION ALL SELECT 1 FROM message WHERE id=?').get(inputId, inputId)) {
      reject('此发送标识已用于其他输入。')
    }
    const expected = expectedDraft === undefined ? draft : expectedDraft
    if (!draft.trim() || (!preserveDraft && (thread.draft !== expected || follow.editing(threadId)))) {
      if (expectedDraft !== undefined && thread.draft !== expectedDraft) {
        reject('草稿已变化，请核对后重新发送。', 'STALE_DRAFT')
      }
      reject('草稿已变化，请核对后重新发送。')
    }
    // A background completion belongs to its original CLI. A new picker
    // selection applies to the next user message, including queued input.
    const { provider, model, effort } = wake ?? thread
    if (expectedModel !== undefined && model !== expectedModel) reject('模型已变化，请核对后重新发送。')
    if (expectedEffort !== undefined && effort !== expectedEffort) reject('思考强度已变化，请核对后重新发送。')
    const instanceId = wake?.instanceId ?? thread.instanceId ?? provider
    const info = inspect(instanceId, thread.projectId)
    if (!info.available) reject(info.reason)
    if (!wake && info.removed?.includes(model)) rejectModel('removed')
    if (!wake && db.prepare("SELECT 1 FROM modelReconfirm WHERE scope='thread' AND target=?").get(threadId)) {
      reject('连接账号已更改，请重新选择模型。')
    }
    if (provider === 'api') {
      validateApiDraft(draft, model, info)
      resolveApi(instanceId, model, info.generation)
    }
    const draftDecoded = wake ? null : decodeDraft(draft)
    const issueId = wake ? null : referencedIssue(draft, draftDecoded)
    const plan = workspaces.plan(thread, expectedWorkspaceId)
    if (provider === 'api' && (plan.row?.cleaned || (plan.row?.mode === 'worktree' && !plan.row.path))) {
      rejectModel('worktree')
    }
    const held = background.thread(threadId)
    if (held.some(t => t.background.stopping || t.background.lost)) reject('正在停止后台任务。')
    const { sessionId: storedId, seenSeq = 0, appliedModel } = db.prepare(
      'SELECT sessionId,seenSeq,appliedModel FROM providerSession WHERE threadId=? AND provider=?'
    ).get(threadId, instanceId) ?? {}
    const sessionId = storedId || null
    const changeModel = !!sessionId && model !== appliedModel
    if (wake && (thread.settledAt || !sessionId || sessionId !== wake.sessionId || changeModel || info.generation !== wake.generation)) {
      reject(thread.settledAt ? '会话已收尾。' : '原会话已失效。')
    }
    // A fresh context has seen neither provider's completed turns. Keep this
    // true through failed first sends until a successful turn advances seenSeq.
    const newTree = plan.row?.mode === 'worktree' || plan.row?.cleaned
    const fork = !sessionId && forkSource(db, thread, newTree ? null : plan.target.path)
    const isWorkbenchSpell = !wake && acceptedSource === 'workbench' && !inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix)
    const matchedSpell = frozenSpell
      ? (frozenSpell.body == null ? null : { id: null, body: frozenSpell.body })
      : (isWorkbenchSpell ? spells.match(draft, draftDecoded) : null)
    const spellBody = matchedSpell?.body ?? null
    const deliveryText = spells.encodeForDelivery(draft, spellBody, matchedSpell)
    const deferred = defersHistory(draft)
    const history = deferred ? [] : historyMessages(missed.iterate(threadId, seenSeq, threadId, seenSeq ? instanceId : ''))
    let handoff = '', handoffError
    if (history.length || issueId) {
      const usage = sessionId ? occupancy.get(threadId, instanceId, model) :
        provider === 'api' && info.contextWindow ? { size: info.contextWindow, used: 0 } : null
      const nativeBytes = !usage && seenSeq ? estimate.get(threadId, seenSeq, instanceId).bytes : 0
      const budget = inputBudget(threadId, deliveryText, issueId, usage, nativeBytes)
      handoff = handoffText(history, budget, row => historyBody.get(row.seq).text)
      if (history.length && !handoff) {
        handoffError = '剩余上下文不足，无法交接历史。本轮消息未截断，请缩短输入或使用更大上下文的模型。'
        // A verified native fork already has the history. Only the fallback needs space.
        if (!fork?.nativeId) reject(handoffError)
      }
    }
    const turnId = randomUUID(), time = now()
    db.prepare(`INSERT INTO turn(id,threadId,inputId,provider,instanceId,status,updatedAt,startedAt,selectedModel,selectedEffort,source,spellBody)
      VALUES(?,?,?,?,?,'starting',?,?,?,?,?,?)`)
      .run(turnId, threadId, inputId, provider, instanceId === provider ? null : instanceId, time, time, model || null, effort || null, acceptedSource, spellBody)
    if (matchedSpell?.id != null) spells.recordUse(matchedSpell.id)
    db.prepare("UPDATE thread SET draft=?,turnId=?,updatedAt=?,settledAt=NULL,unread=0,title=CASE WHEN title='' THEN ? ELSE title END WHERE id=?")
      .run(preserveDraft ? thread.draft : '', turnId, time, titleOf(draft), threadId)
    if (!wake) message.run(randomUUID(), threadId, turnId, 'user', '', draft, '')
    return { turnId, threadId, afterCommit() {
      const task = { threadId, turnId, provider, instanceId, model, generation: info.generation, effort, sessionId, changeModel, plan, project: plan.target, handoff, fork: fork?.nativeId ? fork : null, text: draft, deliveryText,
        deferHistory: deferred, handoffError, issueIds: new Map(issueId ? [[inputId, issueId]] : []),
        forkPoint: fork && handoff ? thread.turnId : null,
        nameThread: !thread.turnId && !thread.title && !isNativeCommand(draft), projectId: thread.projectId,
        controller: new AbortController(), questions: new Map(), source: acceptedSource }
      if (provider !== 'api' && runner.background?.()) {
        task.background = backgroundGroup(background.schedule, { clock })
        background.attach(task)
      }
      task.wake = !!wake
      task.monitorWake = !!wake?.monitor
      task.scheduled = inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix)
      task.startedAtMs = (clock?.now ?? Date.now)()
      background.noteTurnStart(threadId, task.startedAtMs)
      memories?.onTurnStart(threadId)
      live.set(turnId, task)
      task.done = new Promise(resolve => setImmediate(resolve)).then(() => execute(task))
    } }
  }

  function clearPending(turnId) {
    db.prepare("UPDATE message SET status='failed' WHERE id IN (SELECT id FROM pending WHERE turnId=?)").run(turnId)
    db.prepare('DELETE FROM pending WHERE turnId=?').run(turnId)
  }

  function control(request) {
    const { type, turnId, threadId, approvalId, optionId } = request
    const row = db.prepare('SELECT status,pid FROM turn WHERE id=? AND threadId=?').get(turnId, threadId)
    if (type === 'stopBackground') return background.stop(request)
    const task = live.get(turnId)
    if (!row || !task || task.threadId !== threadId || task.controller.signal.aborted) reject('本轮请求已失效。')
    if (type === 'cancel') {
      clearPending(turnId)
      setStatus.run('cancelling', '', now(), turnId)
      return { threadId, turnId, afterCommit: () => task.controller.abort() }
    }
    const item = task.questions.get(approvalId)
    let option = item?.options?.get(optionId)
    if (type === 'answerQuestions' && item?.fields &&
        (!request.answers.length || validAnswers(item.fields, request.answers, limits.maxDraftChars))) {
      // Only the outcome goes into history, never the contents of a private answer.
      option = { id: request.answers, label: request.answers.length ? '已回答' : '已取消' }
    }
    if (row.status !== 'waiting' || !option ||
        !db.prepare('DELETE FROM pending WHERE id=? AND turnId=?').run(approvalId, turnId).changes) reject('审批已失效，请刷新核对。')
    db.prepare("UPDATE message SET status='completed',text=? WHERE id=?").run(option.label, approvalId)
    setStatus.run(running(turnId), '', now(), turnId)
    return { threadId, turnId, afterCommit() {
      task.questions.delete(approvalId)
      item.resolve(option.id)
      background.schedule()
    } }
  }

  function assertIdle(ids) {
    for (const id of ids) if (db.prepare(`SELECT 1 FROM turn WHERE threadId=? AND status IN ${locked}`).get(id)) {
      reject('此会话仍有工作在进行。')
    }
  }

  async function execute(task) {
    const { threadId, turnId, provider, model, effort, sessionId, text, questions, controller } = task
    const { signal } = controller
    let assistant, events = 0, chars = 0, fault = false, usageRevision = 0
    const contextCount = () => db.prepare('SELECT used FROM contextUsage WHERE threadId=?').get(threadId)?.used
    let memory
    const steps = new Map(), diffs = new Map(), replies = new Map(), allReplies = new Set()
    const recordAgent = recordAgents(db, message, threadId, turnId)
    function check() {
      signal.throwIfAborted()
      if (live.get(turnId) !== task && !background.has(turnId)) throw new Error()
    }
    function update(action) {
      check()
      try { transaction(action) } catch (error) {
        fault = true
        controller.abort()
        throw error
      }
      push()
    }
    function recordSteer(item) {
      if (!item) return
      assistant = null
      message.run(item.id, threadId, turnId, 'user', '', item.text, '')
      db.prepare('UPDATE message SET steeredAt=? WHERE id=?').run(now(), item.id)
      // Manual steering takes over the turn so it won't emit companion reports.
      if (item.source !== 'companion') {
        db.prepare("UPDATE turn SET source='workbench' WHERE id=?").run(turnId)
        task.source = 'workbench'
      }
      memory?.input(item)
    }
    function onEvent(event, hostAgentEvent = false) {
      if (signal.aborted) return
      if (task.background?.detached && !task.background.accepts(event)) return
      if (event.type === 'steerAccepted') return follow.accepted(task, event.id)
      if (task.background?.stopping && event.status && event.status !== 'running') {
        event = { ...event, status: 'cancelled' }
      }
      update(() => {
        const { type, text = '', status = '' } = event
        if (!hostAgentEvent && ++events > limits.maxTurnEvents) throw new Error()
        // Replacing a live tool or cumulative turn patch only costs its growth.
        function account(length, previous = 0) {
          chars += length - previous
          if (chars > limits.maxTurnChars) throw new Error()
        }
        if (type === 'session') {
          if (!event.sessionId || sessionId && sessionId !== event.sessionId) throw new Error()
          // Record the dispatched choice only after the CLI accepted it. A
          // draft edited meanwhile belongs to the next turn.
          db.prepare(`INSERT INTO providerSession(threadId,provider,sessionId,appliedModel) VALUES(?,?,?,?)
            ON CONFLICT(threadId,provider) DO UPDATE SET sessionId=excluded.sessionId,appliedModel=excluded.appliedModel`)
            .run(threadId, task.instanceId, event.sessionId, model)
          if (!model && event.model) db.prepare('UPDATE turn SET selectedModel=? WHERE id=?').run(event.model, turnId)
          setStatus.run(running(turnId), '', now(), turnId)
        } else if (type === 'steered' || type === 'steerFailed') {
          recordSteer(follow.receipt(task, event))
        } else if (type === 'visual') {
          // One immutable page, kept outside the text replay sent across providers.
          if (!text || Buffer.byteLength(text) > limits.visualMaxBytes) throw new Error()
          account(text.length)
          assistant = null
          message.run(randomUUID(), threadId, turnId, 'visual', '', text, '')
        } else if (type === 'delta') {
          // Keep native message ids local to this turn. Commentary and the
          // answer can be adjacent, and a late snapshot can correct either.
          const keyed = event.id != null
          let reply = keyed ? replies.get(event.id) : assistant
          if (!reply) {
            reply = { ids: [], size: 0, tail: 0, body: '', phase:'' }
            allReplies.add(reply)
          }
          if (keyed) replies.set(event.id, reply)
          else assistant = reply
          account(text.length, event.replace ? reply.size : 0)
          if (event.replace) {
            for (const id of reply.ids.splice(1)) db.prepare('DELETE FROM message WHERE id=?').run(id)
            if (reply.ids.length) db.prepare("UPDATE message SET text='' WHERE id=?").run(reply.ids[0])
            reply.size = reply.tail = 0
            reply.body = text
          } else reply.body += text
          for (const segment of segments(text)) {
            if (!reply.ids.length || reply.tail + segment.length > limits.maxMessageChars) {
              const id = randomUUID()
              message.run(id, threadId, turnId, 'assistant', '', '', reply.ids.length ? 'continuation' : 'start')
              reply.ids.push(id)
              reply.tail = 0
            }
            db.prepare('UPDATE message SET text=text||? WHERE id=?').run(segment, reply.ids.at(-1))
            reply.tail += segment.length
            reply.size += segment.length
          }
          if (event.phase && reply.ids.length) {
            reply.phase = event.phase
            db.prepare('UPDATE message SET phase=? WHERE id=?').run(event.phase, reply.ids[0])
          }
        } else if (type === 'agent') {
          const child = recordAgent(event, hostAgentEvent ? () => {} : account)
          if (child?.created) assistant = null
          if (child) task.background?.observe({ ...event, name: child.name || event.name,
            agentAvatar: child.agentAvatar || '' }, child.id)
        } else if (type === 'step') {
          const prior = steps.get(event.id)
          let compaction
          if (event.kind === 'compaction') {
            if (!prior?.compaction && !hostAgentEvent) {
              memories?.onCompaction({ threadId })
            }
            compaction = prior?.compaction ?? { before: contextCount(), revision: usageRevision }
            if (status === 'completed') {
              // Codex recomputes usage just before item/completed. Otherwise
              // discard the pre-compaction sample until a new one arrives.
              if (usageRevision === compaction.revision) db.prepare('DELETE FROM contextUsage WHERE threadId=?').run(threadId)
              else if (compaction.before != null) {
                const after = contextCount()
                if (after != null) event = { ...event, summary: compaction.before.toLocaleString() + ' → ' + after.toLocaleString() + ' tokens' }
              }
            }
          }
          const kind = event.kind || 'tool'
          const { title, summary, detail, exitCode, durationMs, viewedImagePath, appId } = stepContent(event, limits)
          const { text: storedText, detailZstd } = encodeStepBody(detail, kind, status, limits)
          const id = prior?.id ?? randomUUID()
          const size = title.length + summary.length + detail.length + (viewedImagePath?.length ?? 0) + (appId?.length ?? 0)
          account(size, prior?.size)
          if (prior) {
            db.prepare('UPDATE message SET title=?,text=?,status=? WHERE id=?')
              .run(title, storedText, status, id)
          } else {
            assistant = null
            message.run(id, threadId, turnId, 'step', title, storedText, status)
          }
          const now = Date.now()
          const startedAt = prior ? prior.startedAt : status === 'running' ? now : null
          const elapsed = measuredDuration(durationMs, startedAt, now, status)
          saveStep.run(id, kind, summary, now, exitCode, elapsed, viewedImagePath ?? null, appId ?? null, detailZstd)
          steps.set(event.id, { id, size, compaction, startedAt })
          task.background?.observe(event, id, { title, summary, detail, exitCode })
        } else if (type === 'diff') {
          const prior = event.id && diffs.get(event.id)
          account(text.length, prior?.size)
          const ids = prior?.ids ?? []
          let index = 0
          for (const segment of segments(text)) {
            if (ids[index]) db.prepare('UPDATE message SET text=? WHERE id=?').run(segment, ids[index])
            else {
              assistant = null
              ids.push(randomUUID())
              message.run(ids[index], threadId, turnId, 'diff', event.applied ? '已写入项目' : '执行器报告的差异', segment, '')
            }
            index++
          }
          for (const id of ids.splice(index)) db.prepare('DELETE FROM message WHERE id=?').run(id)
          if (event.id) diffs.set(event.id, { ids, size: text.length })
        } else throw new Error()
      })
    }
    async function approve({ title, detail = '', options }) {
      if (detail.length > limits.maxApprovalChars ||
          !Array.isArray(options) || !options.length || options.length > limits.maxApprovalOptions ||
          options.some(option => !option?.id || typeof option.label !== 'string' || !option.label.trim()) ||
          new Set(options.map(option => option.id)).size !== options.length) throw new Error()
      const mapping = new Map(options.map(option => [randomUUID(), option]))
      return waitForOwner({ title, detail, options: [...mapping].map(([id, option]) => ({ id, label: option.label })) }, { options: mapping })
    }
    function ask(fields) {
      return waitForOwner({ title: '需要你回答', questions: fields, options: [] }, { fields })
    }
    function waitForOwner(request, pending) {
      check()
      if (questions.size >= limits.maxPending) throw new Error()
      const id = randomUUID()
      const body = JSON.stringify({ id, ...request })
      const bytes = db.prepare('SELECT coalesce(sum(length(CAST(body AS BLOB))),0) n FROM pending').get().n
      if (bytes + Buffer.byteLength(body) > limits.maxApprovalBytes) throw new Error()
      const first = !questions.size
      const promise = Promise.withResolvers()
      update(() => {
        assistant = null
        db.prepare('INSERT INTO pending VALUES(?,?,?)').run(id, turnId, body)
        message.run(id, threadId, turnId, 'step', request.title, request.questions ? '等待回答' : '等待确认', 'running')
        setStatus.run('waiting', '', now(), turnId)
      })
      questions.set(id, { ...pending, resolve: promise.resolve })
      if (first) notice('needs_attention')
      if (turnSource(turnId) === 'companion') {
        onReportEvent({ eventKind: 'needs_attention', threadId, turnId, pendingId: id })
      }
      return promise.promise
    }
    const abandon = () => {
      for (const item of questions.values()) item.resolve(undefined)
      questions.clear()
    }
    signal.addEventListener('abort', abandon, { once: true })
    let result, launched = false
    try {
      if (task.plan.row || task.plan.base.scratch) {
        await workspaces.prepare(task)
        if (task.plan.row?.mode === 'worktree' && !task.plan.row.path) {
          try { await workspaces.details?.created(task) }
          catch (error) {
            signal.throwIfAborted()
            const warning = error instanceof WorkError ? error.message : '工作树初始化脚本未完成，请查看脚本输出。'
            update(() => message.run(randomUUID(), threadId, turnId, 'notice', '', warning, ''))
          }
        }
      }
      const { project } = task
      if (signal.aborted) result = { status: 'cancelled' }
      else if (!available(project)) result = { status: 'failed', error: '项目目录已变化，未启动执行器。' }
      else {
        for (const id of task.issueIds.values()) checkIssue(id)
        const current = inspect(task.instanceId, task.projectId)
        if (!current.available || current.generation !== task.generation) reject('连接已更改或停用，未发送消息。')
        // Pi has no native session handshake. Mark the accepted turn as running
        // without inventing a session or advancing the CLI history cursor.
        if (provider === 'api') update(() => setStatus.run(running(turnId), '', now(), turnId))
        launched = true
        if (task.nameThread) {
          workspaces.generators?.title(threadId, titleOf(text), draftSummary(text), {
            provider: task.instanceId, projectId: task.projectId, signal,
          }).catch(() => {})
        }
        const deliveryText = task.deliveryText ?? text
        const native = isNativeCommand(deliveryText)
        // 自动输入和回复不能作为主人发言参与共享记忆提取。
        if (!native && !task.scheduled && !task.monitorWake && provider !== 'api') memory = memories?.beginTurn({ threadId, turnId, signal })
        const run = provider === 'api'
          ? options => runWorkApi({ ...options, resolve: resolveApi, generation: task.generation, translate })
          : options => runner.run(options)
        result = await run({
          background: task.background, wake: task.wake, monitorWake: task.monitorWake,
          onBackgroundChange: () => { push(); background.schedule() },
          agentContext: { db, transaction, runner, inspect, providerRoster: () => agentProviders(task.projectId),
            agentRoles, memories, roleSettingsAllowed: !task.wake && !native,
            backgroundGroups: () => [task.background, ...background.thread(threadId).map(item => item.background)].filter(Boolean),
            onAgentEvent: event => onEvent(event, true),
            projectId: task.projectId, threadId, cwd: project.path },
          provider, instanceId: task.instanceId, project, threadId, turnId, model, effort, sessionId, changeModel: task.changeModel, handoff: task.handoff, text: deliveryText, signal, onEvent, approve, ask,
          memoryCommand: memory?.command, resident: memory?.resident,
          onContext({ residentChars, memoryToolChars, workbenchChars, otherChars }) {
            if (native || signal.aborted || live.get(turnId) !== task) return
            update(() => db.prepare(`INSERT INTO turnContext(turnId,projectId,residentChars,memoryToolChars,workbenchChars,otherChars)
              VALUES(?,?,?,?,?,?) ON CONFLICT(turnId) DO UPDATE SET
              residentChars=residentChars+excluded.residentChars, memoryToolChars=memoryToolChars+excluded.memoryToolChars,
              workbenchChars=workbenchChars+excluded.workbenchChars, otherChars=otherChars+excluded.otherChars`)
              .run(turnId, task.projectId, residentChars, memoryToolChars, workbenchChars, otherChars))
          },
          ...(workspaces.details?.command && { panelCommand: (command, args) =>
            workspaces.details.command({ threadId, projectId: task.projectId, cwd: project.path, signal }, command, args) }),
          canApprove: () => !signal.aborted && inspect(task.instanceId, task.projectId).available,
          fork: task.fork, handoffError: task.handoffError,
          onNativeFork: () => { task.deferHistory = false },
          readReply: id => responseSource(db, threadId, id),
          checkIssue,
          readIssue(id, cursor) {
            check()
            if (live.get(turnId) !== task || ![...task.issueIds.values()].includes(id)) reject('本轮没有引用该议题。')
            return issues.readIssue(id, cursor)
          },
          onSessionCreated(id) {
            // Persist the resumable handle separately from acceptance of the selected model.
            update(() => db.prepare(`INSERT INTO providerSession(threadId,provider,sessionId) VALUES(?,?,?)
              ON CONFLICT(threadId,provider) DO UPDATE SET sessionId=excluded.sessionId,appliedModel='',seenSeq=0`)
              .run(threadId, task.instanceId, id))
          },
          onNativeTurn(nativeId) {
            update(() => db.prepare(`INSERT INTO nativeTurn(turnId,sessionId,nativeId,cwd)
              SELECT ?,sessionId,?,? FROM providerSession WHERE threadId=? AND provider=?`)
              .run(turnId, nativeId, project.path, threadId, task.instanceId))
          },
          // Native forks keep their context. A portable fork transfers it
          // with the first prompt, including when both models match.
          onHandoff: task.forkPoint ? () => update(() => db.prepare('UPDATE turn SET forkHandoffFrom=? WHERE id=?')
            .run(task.forkPoint, turnId)) : undefined,
          onUsage(value) {
            if (signal.aborted || live.get(turnId) !== task) return
            workspaces.details?.record(threadId, value)
            if (!Number.isSafeInteger(value.used) || value.used < 0) return
            usageRevision++
            const size = Number.isSafeInteger(value.size) && value.size > 0 ? value.size : null
            update(() => db.prepare(`INSERT OR REPLACE INTO contextUsage(threadId,provider,model,used,size)
              SELECT id,coalesce(instanceId,provider),model,?,? FROM thread
              WHERE id=? AND coalesce(instanceId,provider)=? AND model=?`)
              .run(value.used, size, threadId, task.instanceId, task.model))
          },
          onSteerReady: steer => follow.ready(task, steer),
          canResume() {
            const current = inspect(task.instanceId, task.projectId)
            return current.available && current.generation === task.generation && available(project) && runner.background?.()
          },
          onRetry(attempt, total) {
            update(() => setStatus.run('starting', '执行器连接失败，正在重试（' + attempt + '/' + total + '）…', now(), turnId))
          },
          onProcess(pid) { update(() => db.prepare('UPDATE turn SET pid=? WHERE id=?').run(pid, turnId)) },
        })
      }
    } catch (error) {
      if (launched) fault = true
      else result = signal.aborted ? { status: 'cancelled' } :
        { status: 'failed', error: error instanceof WorkError ? error.message : '无法准备工作区，未启动执行器。' }
    }
    if (fault || questions.size || !terminal.has(result?.status)) result = { status: 'unknown', error: '本轮执行中断，结果未知。' }
    const keepBackground = !signal.aborted && result.status === 'failed' &&
      (result.keepHostBackground || (task.monitorWake && (!launched || result.protocolTurnEnded))) &&
      background.thread(threadId).length > 0
    if (result.status !== 'completed' || signal.aborted) {
      task.background?.close()
      if (!keepBackground) {
        background.discard(threadId)
        runner.release?.(threadId)
      }
    }
    live.delete(turnId)
    if (task.monitorWake) {
      background.onMonitorWakeOutcome(threadId, {
        turnId,
        succeeded: result.status === 'completed' && !signal.aborted,
        keepBackground,
      })
    }
    abandon()
    const advance = result.status === 'completed' && !signal.aborted
    const retained = advance && background.retain(task, result)
    // Replacements and continuation rows belong to the same logical answer.
    const final = finalReply([...allReplies].filter(reply => reply.body.trim()))
    let continued = { continued: false, source: null, held: [], heldReason: null }
    let heldRows = []
    try {
      transaction(() => {
        heldRows = follow.settle(task, advance, recordSteer)
        memory?.end(advance && !result.retrySuggested, final?.ids)
        clearPending(turnId)
        db.prepare(`UPDATE message SET status=? WHERE turnId=? AND status='running'
          AND id IN (SELECT messageId FROM stepInfo WHERE kind='compaction')`)
          .run(result.status === 'cancelled' ? 'cancelled' : result.status === 'completed' ? 'completed' : 'failed', turnId)
        if (!retained) db.prepare("UPDATE message SET status=? WHERE turnId=? AND role='agent' AND status='running'")
          .run(result.status === 'completed' ? 'unknown' : result.status, turnId)
        if (retained) {
          const retainedIds = task.background.snapshot().map(row => row.id)
          const ids = JSON.stringify(retainedIds)
          settleStepBodies(turnId, 'failed', retainedIds)
          db.prepare("UPDATE message SET status='failed' WHERE turnId=? AND status='running' AND id NOT IN (SELECT value FROM json_each(?))").run(turnId, ids)
        } else {
          settleStepBodies(turnId, 'failed')
          db.prepare("UPDATE message SET status='failed' WHERE turnId=? AND status='running'").run(turnId)
        }
        if (result.retrySuggested) db.prepare('UPDATE turn SET retrySuggested=1 WHERE id=?').run(turnId)
        setStatus.run(retained ? 'background' : result.status, result.error || '', now(), turnId)
        // A failed handshake or prompt must not consume the pending context.
        if (result.status === 'completed' && !task.deferHistory) {
          db.prepare(`UPDATE providerSession SET seenSeq=coalesce((SELECT max(seq) FROM message WHERE turnId=?),seenSeq)
            WHERE threadId=? AND provider=?`).run(turnId, threadId, task.instanceId)
        }
        const backgroundPending = retained || (task.monitorWake && background.snapshot(threadId).backgroundWaiting)
        db.prepare('UPDATE thread SET updatedAt=?,unread=? WHERE id=? AND turnId=?')
          .run(now(), Number(advance && !backgroundPending), threadId, turnId)
      })
      // Retaining a non-awaited command also frees the foreground for other threads.
      memories?.onTurnSettled(threadId)
      if (advance) continued = follow.advance(turnId, start)
    } catch {
      runner.release?.(threadId)
      // Never publish a terminal state we could not persist. Recovery marks the unfinished turn unknown.
      push(true)
      return
    }
    push()
    background.noteTurnSettled(threadId, { continued: continued.continued })
    background.schedule()
    const noticeKind = result.status === 'completed' || result.status === 'failed' ? result.status : ''
    const backgroundWaiting = background.snapshot(threadId).backgroundWaiting
    if (!continued.continued && !backgroundWaiting && noticeKind) notice(noticeKind)
    const committedSource = turnSource(turnId)
    const reportKind = !keepBackground && committedSource === 'companion'
      ? deriveContinuationDisposition({
          status: result.status,
          backgroundWaiting,
          continued: continued.continued,
          nextSource: continued.source,
        })
      : null
    if (reportKind) {
      if (reportKind === 'completed') task.terminalReported = true
      onReportEvent({
        eventKind: reportKind,
        threadId,
        turnId,
        ...(reportKind === 'failed' ? { reason: 'turn_failed' } : reportKind === 'unknown' ? { reason: 'turn_unknown' } : {}),
      })
    }
    const baseHeldReason = result.status === 'cancelled'
      ? 'preceding_turn_cancelled'
      : result.status === 'unknown'
        ? 'preceding_turn_unknown'
        : 'preceding_turn_failed'
    for (const row of heldRows) {
      if (row.source === 'companion') {
        onReportEvent({ eventKind: 'held', threadId: row.threadId, turnId: row.turnId, followUpId: row.id, reason: baseHeldReason })
      }
    }
    for (const row of continued.held) {
      if (row.source === 'companion') {
        onReportEvent({ eventKind: 'held', threadId: row.threadId, turnId: row.turnId, followUpId: row.id, reason: continued.heldReason || 'advance_failed' })
      }
    }
  }

  async function shutdown() {
    background.shutdown()
    for (const task of live.values()) task.controller.abort()
    await Promise.allSettled([...live.values()].map(task => task.done))
  }
  return { start, retry, canRetry, control, background: background.snapshot, followUpsAll: follow.snapshotAll, followUp: follow.request, followUpExternal: follow.enqueueExternal, canSteer: follow.canSteer, assertIdle, hasLive: turnId => live.has(turnId) || background.has(turnId), shutdown }
}

function* segments(value) {
  for (let i = 0; i < value.length;) {
    let next = i + limits.maxMessageChars
    if (next < value.length && /[\ud800-\udbff]/.test(value[next - 1])) next--
    yield value.slice(i, next)
    i = next
  }
}
