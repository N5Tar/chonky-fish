import { DESKTOP, LIMITS } from '../../../core/contracts/spec.js'
import { normalizePlainWorkText, validateOrigin, isPlainObject } from './algorithms/companion-handoff.js'
import { WorkError, reject } from './database.js'

const policy = DESKTOP.scheduledTasks
const id = value => typeof value === 'string' && value.length <= policy.requestIdChars && /^[\w.:-]+$/.test(value)
const only = (value, keys) => isPlainObject(value) && Object.keys(value).every(key => keys.includes(key))
const fail = code => reject('定时工作请求无效', code)
const check = valid => { if (!valid) fail('VALIDATION') }

// 仅工作进程的私有管道可达。队列留在公共调度器，绝不复制到手动 followUp 或插话。
export function scheduledWork({ db, transaction, available, turns, push, enabled, closing, targets }) {
  const project = db.prepare('SELECT id,name,path,device,inode,scratch FROM project WHERE id=? AND scratch=0')
  const thread = db.prepare(`SELECT t.projectId,t.settledAt,t.scheduleGeneration,t.turnId,r.status
    FROM thread t LEFT JOIN turn r ON r.id=t.turnId WHERE t.id=?`)
  const lookup = db.prepare(`SELECT r.id turnId, r.threadId, t.projectId, r.status, r.startedAt, r.updatedAt
    FROM turn r JOIN thread t ON t.id=r.threadId WHERE r.inputId=?`)
  const pending = db.prepare("SELECT 1 FROM followUp WHERE threadId=? AND state='queued'")
  const key = inputId => policy.workInputPrefix + inputId

  function resolve(value) {
    check(only(value, ['projectId', 'threadId', 'generation']) && id(value.projectId) &&
      (value.threadId === null || id(value.threadId)) &&
      (value.generation === undefined || (Number.isSafeInteger(value.generation) && value.generation >= 0)))
    const { projectId, threadId } = value
    const row = project.get(projectId)
    if (!row) return { reason: 'project_missing' }
    const session = threadId && thread.get(threadId)
    if (threadId && !session?.turnId) return { reason: 'thread_missing' }
    if (session && session.projectId !== projectId) return { reason: 'project_changed' }
    const generation = session?.scheduleGeneration ?? 0
    if (session?.settledAt || (value.generation !== undefined && generation !== value.generation)) return { reason: 'thread_settled' }
    return { target: { projectId, threadId, generation }, row, session }
  }

  function inspect({ items, runs }) {
    check(Array.isArray(items) && items.length <= LIMITS.schedule.maxItems &&
      Array.isArray(runs) && runs.length <= LIMITS.schedule.maxRunRecords)
    const invalid = [], finished = []
    for (const item of items) {
      check(only(item, ['id', 'version', 'target']) && id(item.id) && Number.isSafeInteger(item.version))
      const { reason } = resolve(item.target)
      if (reason) invalid.push({ id: item.id, version: item.version, reason })
    }
    for (const run of runs) {
      check(only(run, ['id', 'projectId', 'threadId', 'turnId']) && id(run.id) && id(run.projectId) &&
        (run.threadId === null || id(run.threadId)) && (run.turnId === null || id(run.turnId)))
      const current = lookup.get(key(run.id))
      if (!current || current.projectId !== run.projectId || (run.threadId && current.threadId !== run.threadId) ||
          (run.turnId && current.turnId !== run.turnId)) {
        finished.push({ ...run, status: 'unknown', reason: 'missing_turn' })
        continue
      }
      const binding = { id: run.id, threadId: current.threadId, projectId: current.projectId,
        turnId: current.turnId, startedAt: current.startedAt }
      if (['starting', 'running', 'waiting', 'cancelling', 'background'].includes(current.status)) {
        if (!run.turnId) finished.push({ ...binding, status: 'running' })
        continue
      }
      const status = current.status === 'completed' ? 'success'
        : ['failed', 'cancelled'].includes(current.status) ? 'failed' : 'unknown'
      const reason = status === 'success' ? null : current.status === 'cancelled' ? 'turn_cancelled'
        : status === 'failed' ? 'turn_failed' : 'turn_unknown'
      finished.push({ ...binding, status, reason, endedAt: current.updatedAt })
    }
    return { invalid, finished }
  }

  function start({ target, inputId, prompt }) {
    check(id(inputId) && Number.isSafeInteger(target?.generation) && typeof prompt === 'string' && prompt.length <= LIMITS.schedule.maxPromptChars)
    const text = normalizePlainWorkText(prompt)
    check(text.ok)
    let afterCommit
    const result = transaction(() => {
      if (!enabled() || closing()) return { status: 'skipped', reason: 'disabled' }
      const { reason, row, session } = resolve(target)
      if (reason) return { status: 'skipped', reason }
      const prior = lookup.get(key(inputId))
      if (prior) {
        if (prior.projectId !== target.projectId || (target.threadId && prior.threadId !== target.threadId)) fail('INVALID_TARGET')
        // 与普通输入共享幂等校验，重复的触发标识必须对应原会话中的同一份正文。
        turns.start({ threadId: prior.threadId, inputId: key(inputId), draft: text.text, expectedProjectId: row.id }, true)
        return accepted(prior)
      }
      if (!available(row)) return { status: 'failed', reason: 'project_unavailable' }
      if (session && (['starting', 'running', 'waiting', 'cancelling', 'background'].includes(session.status) ||
          pending.get(target.threadId) || turns.background(target.threadId).backgroundWaiting)) {
        return { status: 'queued', reason: session.status === 'waiting' ? 'approval_pending' : 'session_busy' }
      }
      const threadId = target.threadId ?? targets.insertThread(row.id, targets.loadProjectState(row).selection)
      const launched = turns.start({ threadId, inputId: key(inputId), draft: text.text, expectedProjectId: row.id }, true)
      afterCommit = launched.afterCommit
      return accepted(lookup.get(key(inputId)))
    })
    if (afterCommit) { afterCommit(); push() }
    return result

    function accepted({ threadId, turnId, startedAt, projectId }) {
      return { status: 'accepted', inputId, projectId, threadId, turnId, startedAt }
    }
  }

  function execute(op, args) {
    if (op === 'projects' || op === 'sessions') {
      const sessions = op === 'sessions'
      check(only(args, sessions ? ['offset', 'projectId'] : ['offset']))
      const offset = args.offset ?? 0
      check(Number.isSafeInteger(offset) && offset >= 0)
      if (sessions && (!id(args.projectId) || !project.get(args.projectId))) fail('INVALID_TARGET')
      const n = policy.workPageSize
      const rows = sessions
        ? db.prepare(`SELECT id threadId,title FROM thread WHERE projectId=? AND turnId IS NOT NULL AND settledAt IS NULL
          ORDER BY updatedAt DESC,rowid DESC LIMIT ? OFFSET ?`).all(args.projectId, n + 1, offset)
        : db.prepare('SELECT id projectId,name FROM project WHERE scratch=0 ORDER BY pinned DESC,rowid LIMIT ? OFFSET ?').all(n + 1, offset)
      return { [op]: rows.slice(0, n), nextOffset: rows.length > n ? offset + n : null }
    }
    if (op === 'inspect') {
      check(only(args, ['items', 'runs']))
      return inspect(args)
    }
    if (op === 'start') {
      check(only(args, ['target', 'inputId', 'prompt']))
      return start(args)
    }
    const delegated = op === 'delegate'
    if (delegated) check(only(args, ['origin', 'projectRef', 'sessionRef']) && validateOrigin(args.origin))
    else check(op === 'resolve' && only(args, ['target']))
    const { target, reason, row } = resolve(delegated ? targets.scopedTarget(args) : args.target)
    if (reason) return { reason }
    if (!available(row)) fail('WORK_UNAVAILABLE')
    return { target }
  }

  return frame => {
    const { requestId, op, args } = frame
    const reply = { type: 'scheduledWorkResult', requestId }
    try {
      if (closing() || !enabled()) fail('DISABLED')
      check(only(frame, ['type', 'requestId', 'op', 'args']) && frame.type === 'scheduledWork' &&
        id(requestId) && policy.workOps.includes(op) && Buffer.byteLength(JSON.stringify(frame)) <= policy.requestBytes)
      return { ...reply, ok: true, data: execute(op, args) }
    } catch (error) {
      if (op === 'start' && error instanceof WorkError) {
        return { ...reply, ok: true, data: { status: 'failed', reason: 'work_rejected' } }
      }
      const code = ['DISABLED', 'INVALID_TARGET', 'VALIDATION'].includes(error.code) ? error.code : 'WORK_UNAVAILABLE'
      return { ...reply, ok: false, code }
    }
  }
}
