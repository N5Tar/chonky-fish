import { clearFireFields, INVALID_TARGETS, ERROR_CODES, SCHEDULE_LIMITS, scheduleError } from './schema.js'

// 未收到回执时只能按原输入查询一次，不能重新调用 start。
const unconfirmed = run => run.actor === 'work' && run.status === 'unknown' &&
  ['interrupted', 'lost_receipt', 'invalid_receipt'].includes(run.reason)
export const needsWorkCheck = run => run.actor === 'work' && (run.status === 'running' || unconfirmed(run))
const live = run => run.status === 'running' || run.status === 'dispatching'
const queued = (doc, id) => doc.runs?.find(run => run.taskId === id && run.status === 'queued')
export const sameTarget = (run, target) => !!target && (run.projectId
  ? run.projectId === target.projectId && run.threadId === target.threadId
  : run.sessionId === target.sessionId && run.epoch === target.epoch)

function markAttempt(doc, run, outcome) {
  if (run.trigger === 'trial') return
  const fire = doc.fires.find(row => row.fireId === run.id && row.scheduleId === run.taskId && row.outcome === 'queued')
  if (fire) fire.outcome = outcome
}

function finish(doc, run, status, reason, at) {
  markAttempt(doc, run, status === 'skipped' ? 'skipped' : 'unknown')
  Object.assign(run, { status, reason, endedAt: at })
}

export function cancelQueued(doc, id, reason, at) {
  const run = queued(doc, id)
  if (run) finish(doc, run, 'skipped', reason, at)
}

// 与计划和投递痕迹同一次原子写入。只裁剪终态，已删除任务的记录仍能按原任务查询。
export function addRun(doc, item, id, trigger, at, target, status = 'queued', reason = null) {
  const runs = doc.runs ??= []
  if (runs.some(run => run.id === id)) throw scheduleError(ERROR_CODES.INTERNAL, '触发标识重复')
  if (status === 'queued') {
    if (!target || queued(doc, item.id)) {
      status = 'skipped'
      reason = target ? 'already_queued' : 'no_target'
    } else {
      reason = runs.some(run => run.taskId === item.id && live(run))
        ? 'task_busy' : target.busy ? 'session_busy' : 'waiting'
    }
  }
  const run = {
    id, taskId: item.id, title: item.title, actor: item.actor ?? 'yueyue', source: item.source ?? null,
    ...(item.actor === 'work' && { projectId: item.target.projectId, threadId: item.target.threadId, turnId: null }),
    trigger, status, reason, delivery: null,
    scheduledAt: trigger === 'trial' ? at : item.nextFireAt, createdAt: at,
    startedAt: null, endedAt: status === 'queued' ? null : at,
    sessionId: target?.sessionId ?? null, epoch: target?.epoch ?? null, messageId: null,
  }
  runs.push(run)
  while (runs.length > SCHEDULE_LIMITS.maxRunRecords) {
    const i = runs.findIndex(entry => entry.endedAt)
    if (i < 0) break
    runs.splice(i, 1)
  }
  return run
}

function consumeOnce(doc, item, at) {
  // 单次排期已到，较早排队的试跑也可能占用最后一个位置，不能把它一并取消。
  if (item?.enabled && item.recurrence === 'once' && item.nextFireAt === null && !queued(doc, item.id)) {
    item.enabled = false
    item.version++
    item.updatedAt = at
  }
}

export function recoverRuns(doc, at) {
  for (const run of doc.runs ?? []) {
    if (!live(run) || (run.actor === 'work' && run.status === 'running')) continue
    finish(doc, run, 'unknown', 'interrupted', at)
    consumeOnce(doc, doc.items.find(item => item.id === run.taskId), at)
  }
}

export function createRunQueue({ repository, stamp, idFactory }) {
  async function trial(id, version, check) {
    let selected
    const doc = await repository.update(doc => {
      const item = doc.items.find(item => item.id === id)
      if (!item) throw scheduleError(ERROR_CODES.NOT_FOUND, '任务不存在')
      if (item.version !== version) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, '任务已变更')
      if (!item.enabled) throw scheduleError(ERROR_CODES.DISABLED, '任务已暂停')
      const target = check(item)
      const pending = queued(doc, id) ?? doc.runs?.find(row =>
        row.taskId === id && row.actor === 'work' && row.status === 'dispatching')
      if (pending && !sameTarget(pending, target)) throw scheduleError(ERROR_CODES.DISABLED, '排队目标已变更')
      selected = (pending ?? addRun(doc, item, idFactory(), 'trial', stamp(), target)).id
      return doc
    })
    return doc.runs.find(run => run.id === selected)
  }

  // 只领取仍然有效的排队项。先持久化 dispatching，再由宿主调用外部执行方。
  async function claim(id, getTarget) {
    let claimed = false
    const doc = await repository.update(doc => {
      const run = doc.runs?.find(row => row.id === id)
      if (run?.status !== 'queued') return doc
      const item = doc.items.find(row => row.id === run.taskId)
      const target = item?.enabled && getTarget(item, run)
      if (!item?.enabled || !sameTarget(run, target)) {
        finish(doc, run, 'skipped', item?.enabled ? 'target_changed' : 'disabled', stamp())
        consumeOnce(doc, item, run.endedAt)
      } else if (doc.runs.some(row => row.taskId === run.taskId && (live(row) || unconfirmed(row)))) {
        run.reason = 'task_busy'
      } else if (target.busy) {
        run.reason = 'session_busy'
      } else {
        run.status = 'dispatching'
        run.reason = null
        claimed = true
      }
      return doc
    })
    if (!claimed) return null
    const run = doc.runs.find(row => row.id === id)
    return { run, item: doc.items.find(row => row.id === run.taskId) }
  }

  async function receipt(id, status, reason, binding) {
    await repository.update(doc => {
      const run = doc.runs?.find(row => row.id === id)
      if (run?.status !== 'dispatching') return doc
      const item = doc.items.find(row => row.id === run.taskId)
      const at = stamp()
      if (status === 'queued' && item?.enabled && item.version === (binding?.version ?? item.version) && !queued(doc, run.taskId)) {
        Object.assign(run, { status, reason })
        return doc
      }
      if (item && INVALID_TARGETS.includes(reason) && item.version === binding?.version) pause(doc, item, reason, at)
      if (status === 'running') {
        Object.assign(run, { status, reason: null, startedAt: at, ...binding })
        markAttempt(doc, run, run.delivery)
        if (item && run.trigger !== 'trial') item.lastFiredAt = at
      } else {
        finish(doc, run, status === 'queued' ? 'skipped' : status, reason, at)
      }
      consumeOnce(doc, item, at)
      return doc
    })
  }

  function pause(doc, item, reason, at) {
    if (!item.enabled) return
    cancelQueued(doc, item.id, reason, at)
    Object.assign(item, clearFireFields(item), {
      enabled: false, nextFireAt: null, pauseReason: reason, version: item.version + 1, updatedAt: at,
    })
    delete item.catchUp
  }

  // 工作宿主只返回关联标识和状态。过期的检查结果不能暂停已改选的目标。
  async function reconcile({ invalid = [], finished = [] }) {
    if (!invalid.length && !finished.length) return
    await repository.update(doc => {
      for (const { id, version, reason } of invalid) {
        const item = doc.items.find(row => row.id === id && row.actor === 'work' && row.version === version)
        if (item && INVALID_TARGETS.includes(reason)) pause(doc, item, reason, stamp())
      }
      for (const result of finished) {
        const run = doc.runs?.find(row => row.id === result.id && needsWorkCheck(row))
        if (!run || run.projectId !== result.projectId || (run.threadId && run.threadId !== result.threadId) ||
            (run.turnId && run.turnId !== result.turnId)) continue
        if (unconfirmed(run) && result.turnId && result.threadId && result.startedAt) {
          Object.assign(run, { status: 'running', reason: null, endedAt: null, delivery: 'accepted',
            threadId: result.threadId, turnId: result.turnId, startedAt: result.startedAt })
          const fire = doc.fires.find(row => row.fireId === run.id && row.scheduleId === run.taskId)
          if (fire) fire.outcome = 'accepted'
          const item = doc.items.find(row => row.id === run.taskId)
          if (item && run.trigger !== 'trial' && (!item.lastFiredAt || item.lastFiredAt < run.startedAt)) item.lastFiredAt = run.startedAt
        }
        if (['success', 'failed', 'unknown'].includes(result.status)) {
          finish(doc, run, result.status, result.reason, result.endedAt ?? stamp())
        }
      }
      return doc
    })
  }

  async function complete(id, status, reason) {
    await repository.update(doc => {
      const run = doc.runs?.find(row => row.id === id)
      if (run?.status === 'running') finish(doc, run, status, reason, stamp())
      return doc
    })
  }

  // 未装配执行方时也要结束上次进程遗留的在途状态，保留尚未到点的原计划。
  function recoverOffline() {
    return repository.update(doc => {
      const at = stamp()
      recoverRuns(doc, at)
      for (const run of doc.runs ?? []) {
        if (run.status !== 'queued') continue
        finish(doc, run, 'skipped', 'disabled', at)
        consumeOnce(doc, doc.items.find(item => item.id === run.taskId), at)
      }
      return doc
    })
  }

  return { trial, claim, receipt, complete, reconcile, recoverOffline }
}
