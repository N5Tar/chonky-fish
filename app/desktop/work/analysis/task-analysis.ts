import type { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.ts'
import { decodeDraft } from '../algorithms/composer.ts'
import type { DecisionReply } from '../algorithms/jev-choice.ts'
import { TASK_DECISIONS, taskRelation, type TaskDecision, type TaskRelation } from '../algorithms/task-relation.ts'
import type { TaskAnalysisData } from '../call-monitor-types.ts'
import type { WorkTurnObservation } from '../turn-observation.ts'
import type { AnalysisScheduler } from './scheduler.ts'
import { createTaskProgress } from './task-progress.ts'

export interface TaskAnalysisQuick {
  status?: () => { readonly installed: boolean; readonly enabled: boolean; readonly phase: string; readonly running: boolean; readonly switching: boolean; readonly allowed: boolean }
  decideReady?: (state: string, question: string, choices: readonly string[], signal?: AbortSignal) => Promise<{ readonly index: number; readonly probabilities?: readonly number[] }>
  acquire?: () => Promise<{ readonly release: () => void; readonly signal?: AbortSignal } | undefined>
  onStateChange?: (() => void) | undefined
}

const idleDelayMs = DESKTOP.work.memories.idleDelayMs
const relationSet = new Set<TaskRelation>(['new', 'continue', 'refine', 'review', 'rework', 'unknown'])
const question = '判断当前工作台输入是否构成明确的可执行任务，并判断与上一任务的关系。可选：new 新任务、continue 继续同一任务、refine 细化目标、review 检查结果、rework 修正返工、ignore 非任务、unknown 无法确认。不得猜测。'

export function createTaskAnalysis({ db, transaction, scheduler, quick }: {
  readonly db: DatabaseSync
  readonly transaction: <T>(action: () => T) => T
  readonly scheduler: AnalysisScheduler
  readonly quick?: TaskAnalysisQuick | null
}) {
  let closed = false
  const progress = createTaskProgress(db)
  const inputExists = db.prepare(`SELECT m.seq FROM turn t JOIN message m ON m.turnId=t.id
    JOIN thread h ON h.id=t.threadId
    WHERE t.id=? AND t.inputId=? AND t.threadId=? AND h.projectId=? AND t.source='workbench'
      AND m.role='user' AND m.steeredAt IS NULL LIMIT 1`)
  const sourceText = db.prepare(`SELECT m.text FROM turn t JOIN message m ON m.turnId=t.id
    JOIN thread h ON h.id=t.threadId
    WHERE t.id=? AND t.inputId=? AND t.threadId=? AND h.projectId=? AND t.source='workbench'
      AND m.role='user' AND m.steeredAt IS NULL LIMIT 1`)
  const threadExists = db.prepare('SELECT 1 FROM thread WHERE id=? AND projectId=?')
  const analyzedInput = db.prepare('SELECT 1 FROM taskAnalysisInput WHERE inputId=?')
  const retryTask = db.prepare(`SELECT a.taskId,a.relation FROM taskAnalysisInput i JOIN taskAnalysis a ON a.taskId=i.taskId
    WHERE i.turnId=? AND a.threadId=? AND a.projectId=? ORDER BY a.updatedAt DESC LIMIT 1`)
  const latestTask = db.prepare(`SELECT a.taskId,a.relation FROM taskAnalysis a JOIN taskAnalysisInput i ON i.taskId=a.taskId
    JOIN message m ON m.turnId=i.turnId AND m.role='user' AND m.steeredAt IS NULL
    WHERE a.threadId=? AND a.projectId=? AND a.sessionId IS ? AND a.relation<>'unknown' ORDER BY m.seq DESC LIMIT 1`)
  const latestText = db.prepare(`SELECT m.text FROM taskAnalysisInput i JOIN message m ON m.turnId=i.turnId
    WHERE i.taskId=? AND m.role='user' AND m.steeredAt IS NULL ORDER BY m.seq DESC LIMIT 1`)
  const linkInput = db.prepare('INSERT OR IGNORE INTO taskAnalysisInput(inputId,taskId,turnId,isRetry,waitStartedAt) VALUES(?,?,?,?,?)')
  const createTask = db.prepare(`INSERT OR IGNORE INTO taskAnalysis(taskId,projectId,threadId,sessionId,turns,updatedAt,relation) VALUES(?,?,?,?,?,?,?)`)
  const updateTask = db.prepare('UPDATE taskAnalysis SET turns=turns+1,updatedAt=?,relation=? WHERE taskId=? AND threadId=? AND projectId=?')

  function ready(): boolean {
    try {
      const status = quick?.status?.()
      return Boolean(quick?.decideReady && status?.allowed && status.installed && status.enabled && status.phase === 'ready' && status.running && !status.switching)
    } catch { return false }
  }

  function authorized(): boolean {
    try {
      const status = quick?.status?.()
      return Boolean(quick?.decideReady && status?.allowed && status.installed && status.enabled)
    } catch { return false }
  }

  function scheduleRestored(): void {
    if (closed) return
    for (const item of progress.restore()) {
      if (item.dueThrough !== undefined) client.enqueue(item.threadId, 'task-analysis:' + item.threadId, item.dueThrough)
      if (item.delayMs !== undefined) client.schedule(item.threadId, 'task-analysis:' + item.threadId, item.delayMs)
    }
  }

  const client = scheduler.register({
    active: () => !closed,
    through: threadId => progress.through(threadId),
    async run(threadId, _key, through, signal) {
      if (through < 1 || !authorized()) return
      const batch = progress.batch(threadId, through)
      for (const input of batch) {
        signal.throwIfAborted()
        if (closed || !authorized()) return
        if (!threadExists.get(input.threadId, input.projectId)) {
          transaction(() => progress.finish(input))
          continue
        }
        const source = sourceText.get(input.turnId, input.inputId, input.threadId, input.projectId)?.text
        if (typeof source !== 'string' || analyzedInput.get(input.inputId)) {
          transaction(() => progress.finish(input))
          continue
        }
        const decoded = decodeDraft(source)
        const sourceBody = decoded.invalidIssue ? '' : decoded.text.replaceAll('\uFFFC', '')
        const text = redactSecrets(sourceBody).slice(0, DESKTOP.work.maxDraftChars).trim()
        if (!text || /^\s*\//u.test(text)) {
          transaction(() => progress.finish(input))
          continue
        }

        const directRetry = input.retryOfTurnId
          ? retryTask.get(input.retryOfTurnId, input.threadId, input.projectId)
          : undefined
        let decision: TaskDecision
        let inferred = false
        if (input.retryOfTurnId && !directRetry) {
          decision = 'unknown'
        } else if (directRetry && relationSet.has(directRetry.relation as TaskRelation)) {
          decision = directRetry.relation as TaskRelation
        } else {
          let lease: Awaited<ReturnType<NonNullable<TaskAnalysisQuick['acquire']>>> | undefined
          try {
            signal.throwIfAborted()
            if (!ready()) {
              const status = quick?.status?.()
              const transition = status?.phase === 'sleeping' || status?.switching || status?.phase === 'loading' || status?.phase === 'verifying'
              if (!transition || !quick?.acquire) return
              lease = await quick.acquire()
              signal.throwIfAborted()
              if (!lease || closed || !authorized() || !ready()) return
              const currentSource = sourceText.get(input.turnId, input.inputId, input.threadId, input.projectId)?.text
              if (typeof currentSource !== 'string' || analyzedInput.get(input.inputId)) {
                transaction(() => progress.finish(input))
                continue
              }
              if (currentSource !== source) return
            }
            if (closed || !authorized() || !ready()) return
            const prior = latestTask.get(input.threadId, input.projectId, input.sessionId)
            const priorText = prior ? String(latestText.get(prior.taskId)?.text ?? '') : ''
            const priorDecoded = decodeDraft(priorText)
            const state = JSON.stringify({
              priorTask: redactSecrets(priorDecoded.invalidIssue ? '' : priorDecoded.text.replaceAll('\uFFFC', '')).slice(0, DESKTOP.work.maxDraftChars),
              input: text,
            })
            const decisionSignal = lease?.signal ? AbortSignal.any([signal, lease.signal]) : signal
            const reply: DecisionReply = await quick!.decideReady!(state, question, TASK_DECISIONS, decisionSignal)
            signal.throwIfAborted()
            decision = taskRelation(reply)
            inferred = true
          } catch (error) {
            if (signal.aborted || closed) throw error
            return
          } finally { lease?.release() }
          if (decision === 'ignore') {
            let finished = false
            transaction(() => {
              if (!authorized() || !ready()) return
              progress.finish(input)
              finished = true
            })
            if (!finished) return
            continue
          }
        }

        const now = new Date().toISOString()
        let committed = false
        transaction(() => {
          if (!authorized() || (inferred && !ready()) || !threadExists.get(input.threadId, input.projectId) ||
              !inputExists.get(input.turnId, input.inputId, input.threadId, input.projectId) || analyzedInput.get(input.inputId)) return
          if (decision === 'unknown') {
            createTask.run(input.turnId, input.projectId, input.threadId, input.sessionId, 1, now, 'unknown')
            linkInput.run(input.inputId, input.turnId, input.turnId, Number(Boolean(input.retryOfTurnId)), input.waitStartedAt ?? null)
          } else if (directRetry) {
            updateTask.run(now, decision, directRetry.taskId, input.threadId, input.projectId)
            linkInput.run(input.inputId, directRetry.taskId, input.turnId, 1, input.waitStartedAt ?? null)
          } else {
            const prior = latestTask.get(input.threadId, input.projectId, input.sessionId)
            const relation: TaskRelation = prior && decision !== 'new' ? decision : 'new'
            const taskId = relation === 'new' || !prior ? input.turnId : String(prior.taskId)
            if (taskId === input.turnId) createTask.run(taskId, input.projectId, input.threadId, input.sessionId, 1, now, relation)
            else updateTask.run(now, relation, taskId, input.threadId, input.projectId)
            linkInput.run(input.inputId, taskId, input.turnId, 0, input.waitStartedAt ?? null)
          }
          progress.finish(input)
          committed = true
        })
        if (!committed) return
      }
      if (batch.length === DESKTOP.work.taskAnalysis.batchSize && !closed) {
        setImmediate(() => client.enqueue(threadId, 'task-analysis:' + threadId, through)).unref?.()
      }
    },
  })

  function deferSettled(threadId: string): void {
    const through = progress.through(threadId)
    if (through !== undefined) client.schedule(threadId, 'task-analysis:' + threadId, idleDelayMs)
  }

  function observe(event: WorkTurnObservation): void {
    if (closed) return
    if (event.kind === 'settled') {
      setImmediate(() => { if (!closed) client.resume() }).unref?.()
    }
    if (event.kind === 'started') {
      // Foreground work preempts the analysis lane while preserving settled inputs.
      client.interrupt(event.threadId)
      if (!authorized() || !event.inputId) return
      progress.start(event)
      return
    }
    if (event.kind === 'settled') {
      progress.settle(event)
      deferSettled(event.threadId)
      return
    }
    const through = progress.compact(event.threadId, event.turnId)
    if (!through) return
    setImmediate(() => { if (!closed) client.enqueue(event.threadId, 'task-analysis:' + event.threadId, through) }).unref?.()
  }

  scheduleRestored()
  return {
    observe,
    data(): TaskAnalysisData {
      let status: TaskAnalysisData['status']
      try {
        const state = quick?.status?.()
        status = !quick || !state?.allowed ? 'unavailable' : !state.installed ? 'not-installed'
          : state.enabled && state.phase === 'ready' && state.running && !state.switching ? 'ready' : 'stopped'
      } catch { status = 'unavailable' }
      const pendingCount = Number(db.prepare("SELECT count(*) n FROM taskAnalysis WHERE relation='unknown'").get()?.n ?? 0)
      const tasks = db.prepare(`SELECT taskId,projectId,turns,updatedAt,relation FROM taskAnalysis
        ORDER BY updatedAt DESC,rowid DESC LIMIT ?`).all(DESKTOP.work.taskAnalysis.maxTasks)
        .map(row => ({ taskId: String(row.taskId), projectId: String(row.projectId), turns: Number(row.turns), updatedAt: String(row.updatedAt), relation: row.relation as TaskRelation }))
      return { status, pending: pendingCount, tasks }
    },
    idle() { return client.idle() },
    stateChanged() {
      if (!authorized()) { client.clear(); return }
      if (ready()) { scheduleRestored(); client.resume() }
    },
    async close() { closed = true; client.dispose(); await client.idle() },
  }
}
