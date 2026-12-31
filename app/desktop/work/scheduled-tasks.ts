import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP, LIMITS } from '../../../core/contracts/spec.ts'
import { normalizePlainWorkText, validateOrigin, isPlainObject } from './algorithms/companion-handoff.ts'
import { WorkError, reject } from './database.ts'
import type { InvalidTargetReason, WorkTarget } from '../../../core/modules/schedule/types.ts'

const policy = DESKTOP.scheduledTasks
const ID_RE = /^[\w.:-]+$/
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['starting', 'running', 'waiting', 'cancelling', 'background'])
const ERROR_CODES_PASS: ReadonlySet<string> = new Set(['DISABLED', 'INVALID_TARGET', 'VALIDATION'])
const isId = (value: unknown): value is string => typeof value === 'string' && value.length <= policy.requestIdChars && ID_RE.test(value)
const only = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && isPlainObject(value) && Object.keys(value).every(key => keys.includes(key))
const fail: (code: string) => never = code => reject('定时工作请求无效', code)
const check: (valid: unknown) => asserts valid = valid => { if (!valid) fail('VALIDATION') }

interface ProjectRow {
  id: string
  name: string
  path: string
  device: string
  inode: string
  scratch: number
}

interface ThreadRow {
  projectId: string
  settledAt: string | null
  scheduleGeneration: number
  turnId: string | null
  status: string | null
}

interface LookupRow {
  turnId: string
  threadId: string
  projectId: string
  status: string
  startedAt: string
  updatedAt: string
}

interface ResolvedWork {
  reason?: InvalidTargetReason
  target?: WorkTarget
  row?: ProjectRow
  session?: ThreadRow | null
}

export interface ScheduledWorkOptions {
  db: DatabaseSync
  transaction<T>(fn: () => T): T
  available(row: ProjectRow): boolean
  turns: {
    start(input: { threadId: string; inputId: string; draft: string; expectedProjectId: string }, scheduled: boolean): { afterCommit?: () => void }
    background(threadId: string): { backgroundWaiting?: boolean }
  }
  push(): void
  enabled(): boolean
  closing(): boolean
  targets: {
    insertThread(projectId: string, selection: unknown): string
    loadProjectState(row: ProjectRow): { selection: unknown }
    scopedTarget(args: Record<string, unknown>): unknown
  }
}

function errorCode(error: unknown): string {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : ''
}

function readLookupRow(row: Record<string, unknown> | undefined): LookupRow | undefined {
  if (!row || typeof row.turnId !== 'string' || typeof row.threadId !== 'string' || typeof row.projectId !== 'string' ||
      typeof row.status !== 'string' || typeof row.startedAt !== 'string' || typeof row.updatedAt !== 'string') return undefined
  return { turnId: row.turnId, threadId: row.threadId, projectId: row.projectId, status: row.status, startedAt: row.startedAt, updatedAt: row.updatedAt }
}

// 仅工作进程的私有管道可达。队列留在公共调度器，绝不复制到手动 followUp 或插话。
export function scheduledWork({ db, transaction, available, turns, push, enabled, closing, targets }: ScheduledWorkOptions) {
  const project = db.prepare('SELECT id,name,path,device,inode,scratch FROM project WHERE id=? AND scratch=0')
  const thread = db.prepare(`SELECT t.projectId,t.settledAt,t.scheduleGeneration,t.turnId,r.status
    FROM thread t LEFT JOIN turn r ON r.id=t.turnId WHERE t.id=?`)
  const lookup = db.prepare(`SELECT r.id turnId, r.threadId, t.projectId, r.status, r.startedAt, r.updatedAt
    FROM turn r JOIN thread t ON t.id=r.threadId WHERE r.inputId=?`)
  const pending = db.prepare("SELECT 1 FROM followUp WHERE threadId=? AND state='queued'")
  const listSessions = db.prepare(`SELECT id threadId,title FROM thread WHERE projectId=? AND turnId IS NOT NULL AND settledAt IS NULL
    ORDER BY updatedAt DESC,rowid DESC LIMIT ? OFFSET ?`)
  const listProjects = db.prepare('SELECT id projectId,name FROM project WHERE scratch=0 ORDER BY pinned DESC,rowid LIMIT ? OFFSET ?')
  const key = (inputId: string) => policy.workInputPrefix + inputId

  function resolve(value: unknown): ResolvedWork {
    check(
      only(value, ['projectId', 'threadId', 'generation']) && isId(value.projectId) &&
      (value.threadId === null || isId(value.threadId)) &&
      (value.generation === undefined || (typeof value.generation === 'number' && Number.isSafeInteger(value.generation) && value.generation >= 0)),
    )
    const { projectId, threadId } = value
    const row = project.get(projectId) as ProjectRow | undefined
    if (!row) return { reason: 'project_missing' }
    const session = threadId ? (thread.get(threadId) as ThreadRow | undefined) ?? null : null
    if (threadId && !session?.turnId) return { reason: 'thread_missing' }
    if (session && session.projectId !== projectId) return { reason: 'project_changed' }
    const generation = session?.scheduleGeneration ?? 0
    if (session?.settledAt || (value.generation !== undefined && generation !== value.generation)) return { reason: 'thread_settled' }
    return { target: { projectId, threadId, generation }, row, session }
  }

  function inspect(args: Record<string, unknown>) {
    const { items, runs } = args
    check(
      Array.isArray(items) && items.length <= LIMITS.schedule.maxItems &&
      Array.isArray(runs) && runs.length <= LIMITS.schedule.maxRunRecords,
    )
    const invalid: { id: string; version: number; reason: InvalidTargetReason }[] = []
    const finished: Record<string, unknown>[] = []
    for (const item of items) {
      check(only(item, ['id', 'version', 'target']) && isId(item.id) && typeof item.version === 'number' && Number.isSafeInteger(item.version))
      const { reason } = resolve(item.target)
      if (reason) invalid.push({ id: item.id, version: item.version, reason })
    }
    for (const run of runs) {
      check(
        only(run, ['id', 'projectId', 'threadId', 'turnId']) && isId(run.id) && isId(run.projectId) &&
        (run.threadId === null || isId(run.threadId)) && (run.turnId === null || isId(run.turnId)),
      )
      const current = lookup.get(key(run.id)) as LookupRow | undefined
      if (
        !current || current.projectId !== run.projectId ||
        (run.threadId && current.threadId !== run.threadId) ||
        (run.turnId && current.turnId !== run.turnId)
      ) {
        finished.push({ ...run, status: 'unknown', reason: 'missing_turn' })
        continue
      }
      const binding = {
        id: run.id, threadId: current.threadId, projectId: current.projectId,
        turnId: current.turnId, startedAt: current.startedAt,
      }
      if (ACTIVE_STATUSES.has(current.status)) {
        if (!run.turnId) finished.push({ ...binding, status: 'running' })
        continue
      }
      const status = current.status === 'completed' ? 'success'
        : (current.status === 'failed' || current.status === 'cancelled') ? 'failed' : 'unknown'
      const reason = status === 'success' ? null
        : current.status === 'cancelled' ? 'turn_cancelled'
          : status === 'failed' ? 'turn_failed' : 'turn_unknown'
      finished.push({ ...binding, status, reason, endedAt: current.updatedAt })
    }
    return { invalid, finished }
  }

  function start(args: Record<string, unknown>) {
    const { target, inputId, prompt } = args
    const targetGen = target !== null && typeof target === 'object' ? (target as { generation?: unknown }).generation : undefined
    check(isId(inputId) && typeof targetGen === 'number' && Number.isSafeInteger(targetGen) && typeof prompt === 'string' && prompt.length <= LIMITS.schedule.maxPromptChars)
    const text = normalizePlainWorkText(prompt)
    check(text.ok && typeof text.text === 'string')
    const draft = text.text
    const accepted = ({ threadId, turnId, startedAt, projectId }: LookupRow) =>
      ({ status: 'accepted', inputId, projectId, threadId, turnId, startedAt })
    let afterCommit: (() => void) | undefined
    const result = transaction(() => {
      if (!enabled() || closing()) return { status: 'skipped', reason: 'disabled' }
      const resolved = resolve(target)
      if (resolved.reason || !resolved.row || !resolved.target) return { status: 'skipped', reason: resolved.reason }
      const { row, session, target: cleanTarget } = resolved
      const prior = lookup.get(key(inputId)) as LookupRow | undefined
      if (prior) {
        if (prior.projectId !== cleanTarget.projectId || (cleanTarget.threadId && prior.threadId !== cleanTarget.threadId)) fail('INVALID_TARGET')
        // 与普通输入共享幂等校验，重复的触发标识必须对应原会话中的同一份正文。
        turns.start({ threadId: prior.threadId, inputId: key(inputId), draft, expectedProjectId: row.id }, true)
        return accepted(prior)
      }
      if (!available(row)) return { status: 'failed', reason: 'project_unavailable' }
      if (
        session && cleanTarget.threadId && (
          (session.status !== null && ACTIVE_STATUSES.has(session.status)) ||
          pending.get(cleanTarget.threadId) ||
          turns.background(cleanTarget.threadId).backgroundWaiting
        )
      ) {
        return { status: 'queued', reason: session.status === 'waiting' ? 'approval_pending' : 'session_busy' }
      }
      const threadId = cleanTarget.threadId ?? targets.insertThread(row.id, targets.loadProjectState(row).selection)
      const launched = turns.start({ threadId, inputId: key(inputId), draft, expectedProjectId: row.id }, true)
      afterCommit = launched.afterCommit
      const created = readLookupRow(lookup.get(key(inputId)))
      if (!created) fail('WORK_UNAVAILABLE')
      return accepted(created)
    })
    if (afterCommit) { afterCommit(); push() }
    return result
  }

  function execute(op: string, args: unknown) {
    if (op === 'projects' || op === 'sessions') {
      const sessions = op === 'sessions'
      check(only(args, sessions ? ['offset', 'projectId'] : ['offset']))
      const offset = args.offset ?? 0
      check(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0)
      if (sessions && (!isId(args.projectId) || !project.get(args.projectId))) fail('INVALID_TARGET')
      const n = policy.workPageSize
      const rows = sessions
        ? listSessions.all(args.projectId as string, n + 1, offset)
        : listProjects.all(n + 1, offset)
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
    check(only(args, delegated ? ['origin', 'projectRef', 'sessionRef'] : ['target']))
    if (delegated) check(validateOrigin(args.origin))
    const { target, reason, row } = resolve(delegated ? targets.scopedTarget(args) : args.target)
    if (reason || !row || !target) return { reason }
    if (!available(row)) fail('WORK_UNAVAILABLE')
    return { target }
  }

  return (frame: unknown) => {
    const raw = frame !== null && typeof frame === 'object' ? (frame as { requestId?: unknown; op?: unknown; args?: unknown }) : undefined
    const requestId = raw?.requestId
    const op = raw?.op
    const reply = { type: 'scheduledWorkResult', requestId }
    try {
      if (closing() || !enabled()) fail('DISABLED')
      check(
        only(frame, ['type', 'requestId', 'op', 'args']) && frame.type === 'scheduledWork' &&
        isId(requestId) && typeof op === 'string' && (policy.workOps as readonly string[]).includes(op) &&
        Buffer.byteLength(JSON.stringify(frame)) <= policy.requestBytes,
      )
      return { ...reply, ok: true, data: execute(op, raw?.args) }
    } catch (error: unknown) {
      if (op === 'start' && error instanceof WorkError) {
        return { ...reply, ok: true, data: { status: 'failed', reason: 'work_rejected' } }
      }
      const rawCode = errorCode(error)
      const code = ERROR_CODES_PASS.has(rawCode) ? rawCode : 'WORK_UNAVAILABLE'
      return { ...reply, ok: false, code }
    }
  }
}
