import { randomUUID } from 'node:crypto'
import { now, reject } from './database.ts'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { stepContent } from './algorithms/step.ts'
import { isFixedAgentAvatarId } from './algorithms/agent-avatars.ts'
import {
  holdsCompletion,
  continuation,
  classifyProgressUpdate,
  monitorRetryDelayMs,
  evaluateBackgroundMonitor,
  monitorPrompt,
} from './algorithms/background.ts'
import { deriveBackgroundWakeSource } from './algorithms/companion-report.ts'
import type {
  BackgroundClock,
  BackgroundEvent,
  BackgroundEventKey,
  BackgroundGroup,
  BackgroundGroupOptions,
  BackgroundItem,
  BackgroundLiveTask,
  BackgroundQueueSnapshot,
  BackgroundResultItem,
  BackgroundSnapshotItem,
  BackgroundStartInput,
  BackgroundStartResult,
  BackgroundStepFields,
  BackgroundTaskIdentity,
  MonitorEvent,
  MonitorLimits,
  SqlRow,
  TransactionFn,
  TurnSource,
  WorkDatabase,
  WorkStatement,
} from './background-types.ts'

const limits = DESKTOP.work.background
const MAX_TIMER_MS = 2_147_483_647
const preview = (text: string | undefined): string | undefined =>
  text === undefined ? undefined : text.replace(/\s+/gu, ' ').trim().slice(0, limits.previewChars).toWellFormed()
const keyOf = (event: BackgroundEventKey): string =>
  event.type === 'agent' ? 'agent:' + event.agentId : 'step:' + event.id
const resolveClock = (clock?: BackgroundClock) => ({
  now: clock?.now ?? Date.now,
  setTimeout: clock?.setTimeout ?? setTimeout,
  clearTimeout: clock?.clearTimeout ?? clearTimeout,
})

// A roster belongs to the original turn even when a new prompt uses the
// same transport. Native ids, process ids and stop callbacks stay off the wire.
export function backgroundGroup(changed: () => void, options: BackgroundGroupOptions = {}): BackgroundGroup {
  const nowMs = options.clock?.now ?? Date.now
  const items = new Map<string, BackgroundItem>()
  const results: BackgroundResultItem[] = []
  let detached = false
  let closed = false
  const group: BackgroundGroup = {
    items,
    results,
    get active(): boolean { return !closed && (items.size > 0 || results.length > 0) },
    get detached(): boolean { return detached },
    get waiting(): boolean {
      for (const item of items.values()) {
        if (holdsCompletion(item)) return true
      }
      return results.length > 0
    },
    accepts(event: BackgroundEventKey): boolean { return !closed && items.has(keyOf(event)) },
    snapshot(): BackgroundSnapshotItem[] {
      const out: BackgroundSnapshotItem[] = []
      for (const { id, kind, label, startedAt, progress, updatedAt, awaited, agentAvatar } of items.values()) {
        out.push({ id, kind, label, startedAt, progress, updatedAt, awaited, ...(agentAvatar && { agentAvatar }) })
      }
      return out
    },
    observe(event: BackgroundEvent, id: string, fields: BackgroundStepFields): void {
      if (closed) return
      const key = keyOf(event)
      const ts = nowMs()
      const avatar = event.type === 'agent' && isFixedAgentAvatarId(event.agentAvatar) ? event.agentAvatar : ''
      let item = items.get(key)
      let created = false
      if (!item) {
        if (detached || event.status !== 'running') return
        const kind = event.type === 'agent' ? 'subagent' : event.backgroundKind
        if (!kind) return
        // Saturating the background roster must not abort a foreground turn.
        if (items.size >= limits.maxTasks) return
        created = true
        item = {
          id, kind, startedAt: ts, updatedAt: ts, lastProgressAt: ts, progressSeq: 0,
          stallNotifiedSeq: -1, lastRealProgress: '', progressSignal: '', outputSeq: 0,
          awaited: !!event.awaited, processId: event.processId,
          native: !event.helper, nativeId: event.agentId ?? event.id,
          ...(event.type === 'agent' && {
            agentId: event.agentId,
            provider: event.instanceId,
            model: event.model,
            ...(avatar && { agentAvatar: avatar }),
          }),
        }
        items.set(key, item)
      }
      const prevOutput = item.output ?? ''
      const prevSignal = item.progressSignal ?? ''
      const prevOutputSeq = item.outputSeq ?? 0
      item.updatedAt = ts
      if (event.processId) item.processId = event.processId
      let progressEvent: BackgroundEvent = event
      if (item.kind === 'subagent') {
        item.agentId = event.agentId || item.agentId
        item.provider = event.instanceId || item.provider
        item.model = event.model || item.model
        if (!item.agentAvatar && avatar) item.agentAvatar = avatar
        const message = event.message
        if (event.truncated || message?.truncated) item.truncated = true
        item.label = preview(stepContent({ title: event.name || item.label || '子智能体' }, DESKTOP.work).title)
        if (message && message.role !== 'user') {
          const data = stepContent({ detail: message.text, summary: message.summary || message.title }, DESKTOP.work)
          item.progress = preview(message.role === 'step' ? data.summary : data.detail)
          if (message.role === 'assistant' && typeof event.output !== 'string') item.output = data.detail
          progressEvent = {
            ...event,
            message: {
              ...message,
              title: message.title ? stepContent({ title: message.title }, DESKTOP.work).title : '',
              summary: data.summary,
              text: data.detail,
            },
          }
        }
        if (typeof event.output === 'string') item.output = stepContent({ detail: event.output }, DESKTOP.work).detail
      } else {
        item.label = preview(fields.summary || fields.title)
        item.exitCode = fields.exitCode
        item.output = fields.detail
        if (typeof event.progress === 'string') item.progress = preview(event.progress)
      }
      const progressState = classifyProgressUpdate({
        kind: item.kind,
        event: progressEvent,
        output: item.output ?? '',
        prevOutput,
        prevSignal,
        prevOutputSeq,
      })
      if (created) {
        item.progressSignal = progressState.signal
        item.outputSeq = progressState.outputSeq
        if (progressState.progressed && progressState.summary) {
          item.lastRealProgress = preview(progressState.summary) ?? ''
        }
      } else if (progressState.progressed) {
        item.lastProgressAt = ts
        item.progressSeq += 1
        item.progressSignal = progressState.signal
        item.outputSeq = progressState.outputSeq
        if (progressState.summary) item.lastRealProgress = preview(progressState.summary) ?? ''
        if (detached || group.holding) group.onProgress?.()
      }
      if (event.status === 'running') return
      items.delete(key)
      // Foreground tool results already reached the model. The CLI wrapper,
      // however, only returned an acknowledgement, even for a fast command.
      if ((detached || !item.native) && !group.stopping && !item.released && !event.discard && event.status !== 'cancelled') {
        results.push({
          ...item,
          status: event.status ?? '',
          ...(item.output != null && item.output.length > limits.tailChars && { truncated: true }),
        })
        if (!detached) group.onResult?.()
      }
      if (detached) queueMicrotask(changed)
    },
    detach(): void { detached = true },
    stop(): void {
      if (closed || group.stopping) return
      group.stopping = true
      results.length = 0
      group.interrupt?.()
      for (const item of items.values()) item.stop?.()
      if (!items.size) queueMicrotask(changed)
    },
    close(lost = false): void {
      if (closed) return
      closed = true
      group.dispose?.()
      for (const item of items.values()) item.stop?.()
      if (lost && detached) {
        group.lost = !group.stopping
        changed()
      }
    },
  }
  return group
}

interface QueuedTask extends BackgroundLiveTask {
  background: BackgroundGroup
}

interface MonitorStallSnapshot {
  readonly item: BackgroundItem
  readonly seq: number
  readonly prev: number
}

interface MonitorInFlightAttempt {
  readonly turnId: string
  readonly prevReviewCount: number
  readonly stalled: MonitorStallSnapshot[]
}

interface MonitorState {
  originAt: number
  lastCheckAt: number
  reviewCount: number
  checkCount: number
  failureCount: number
  nextRetryAt: number | null
  inFlightAttempt: MonitorInFlightAttempt | null
}

interface MonitorEntry {
  readonly key: string
  readonly item: BackgroundItem
  readonly task: BackgroundLiveTask
  readonly group: BackgroundGroup
}

export interface BackgroundReportPayload {
  readonly eventKind: 'completed' | 'failed'
  readonly threadId: string
  readonly turnId: string
  readonly reason?: string
}

export interface BackgroundQueueOptions {
  readonly db: WorkDatabase
  readonly transaction: TransactionFn
  readonly live: Map<string, BackgroundLiveTask>
  readonly runner: {
    background?: () => boolean
    release?: (threadId: string) => void
  }
  readonly start: (
    input: BackgroundStartInput,
    background: boolean,
    identity: BackgroundTaskIdentity | undefined,
    source: TurnSource,
  ) => BackgroundStartResult | null | undefined
  readonly push: (force?: boolean) => void
  readonly notice: (level: string) => void
  readonly setStatus: Pick<WorkStatement, 'run'>
  readonly settleStepBodies?: (turnId: string, status: string) => void
  readonly onFinish?: (task: QueuedTask, status: string) => unknown
  readonly onDiscard?: (turnId: string) => void
  readonly onReportEvent?: (event: BackgroundReportPayload) => void
  readonly turnSource?: (turnId: string) => string
  readonly clock?: BackgroundClock
  readonly monitorLimits?: MonitorLimits
  readonly onMonitorEvent?: (event: MonitorEvent) => void
}

// Delivery is serialized with user prompts. A completion arriving while a
// different turn is active stays here until that turn has settled.
export function backgroundQueue({
  db,
  transaction,
  live,
  runner,
  start,
  push,
  notice,
  setStatus,
  settleStepBodies,
  onFinish,
  onDiscard,
  onReportEvent,
  turnSource,
  clock,
  monitorLimits,
  onMonitorEvent,
}: BackgroundQueueOptions) {
  const timerClock = resolveClock(clock)
  const nowMs = timerClock.now
  const monitorConfig = { ...limits.monitor, ...monitorLimits }
  const waiting = new Map<string, QueuedTask>()
  const finishedTurns = new Set<string>()
  const monitors = new Map<string, MonitorState>()
  let monitorTimer: ReturnType<typeof setTimeout> | null = null
  let inFlush = false
  function rememberFinished(turnId: string): boolean {
    if (finishedTurns.has(turnId)) return false
    finishedTurns.add(turnId)
    if (finishedTurns.size > limits.maxSettledTurns) {
      const oldest = finishedTurns.values().next()
      if (!oldest.done) finishedTurns.delete(oldest.value)
    }
    return true
  }
  const sourceOf = (task: BackgroundLiveTask): string | undefined => turnSource ? turnSource(task.turnId) : task.source
  let closed = false
  let scheduled: ReturnType<typeof setImmediate> | null | undefined
  const forThread = (id: string): QueuedTask[] => {
    const out: QueuedTask[] = []
    for (const task of waiting.values()) {
      if (task.threadId === id) out.push(task)
    }
    return out
  }
  const busy = (id: string): boolean => {
    for (const task of live.values()) {
      if (task.threadId === id) return true
    }
    return false
  }
  const heldForThread = (id: string): BackgroundLiveTask | null => {
    for (const task of live.values()) {
      if (task.threadId === id && task.background?.holding) return task
    }
    return null
  }
  const hasActiveGroups = (id: string): boolean => {
    for (const task of waiting.values()) {
      if (task.threadId === id && task.background.active) return true
    }
    return Boolean(heldForThread(id)?.background?.active)
  }
  const current = db.prepare('SELECT turnId, settledAt FROM thread WHERE id=?')
  const pendingApproval = db.prepare('SELECT 1 FROM pending p JOIN turn t ON t.id=p.turnId WHERE t.threadId=? LIMIT 1')
  const pendingFollowUp = db.prepare("SELECT 1 FROM followUp WHERE threadId=? AND (state IN ('queued','steering') OR savedDraft IS NOT NULL) LIMIT 1")
  const mark = db.prepare("UPDATE message SET status=? WHERE turnId=? AND status='running'")

  function ensureMonitorState(threadId: string, seedAt?: number): MonitorState {
    let state = monitors.get(threadId)
    if (!state) {
      const originAt = seedAt ?? nowMs()
      const currentNow = nowMs()
      const lastCheckAt = currentNow - originAt < monitorConfig.checkIntervalMs ? originAt : currentNow
      state = {
        originAt,
        lastCheckAt,
        reviewCount: 0,
        checkCount: 0,
        failureCount: 0,
        nextRetryAt: null,
        inFlightAttempt: null,
      }
      monitors.set(threadId, state)
    }
    return state
  }

  function collectThreadContext(threadId: string) {
    const tasks = forThread(threadId)
    const held = heldForThread(threadId)
    const groups: BackgroundGroup[] = [...tasks.map(task => task.background), ...(held?.background ? [held.background] : [])]
    const entries: MonitorEntry[] = []
    const seen = new Set<string>()
    tasks.forEach((task, taskIndex) => {
      for (const [itemKey, item] of task.background.items) {
        if (!holdsCompletion(item)) continue
        const key = `w:${taskIndex}:${itemKey}`
        if (seen.has(key)) continue
        seen.add(key)
        entries.push({ key, item, task, group: task.background })
      }
    })
    if (held?.background) {
      for (const [itemKey, item] of held.background.items) {
        if (!holdsCompletion(item)) continue
        const key = `h:${itemKey}`
        if (seen.has(key)) continue
        seen.add(key)
        entries.push({ key, item, task: held, group: held.background })
      }
    }
    const items = entries.map(({ key, item }) => ({ ...item, key }))
    return { tasks, held, groups, entries, items }
  }

  function monitoredThreadIds(): Set<string> {
    const ids = new Set<string>()
    for (const task of waiting.values()) ids.add(task.threadId)
    for (const task of live.values()) {
      if (task.background?.holding) ids.add(task.threadId)
    }
    return ids
  }

  function recordMonitorFailure(threadId: string, state: MonitorState, mode: 'holding' | 'queue', at: number, reason: string): void {
    state.failureCount += 1
    state.nextRetryAt = at + monitorRetryDelayMs(state.failureCount, monitorConfig)
    onMonitorEvent?.({
      type: 'backoff',
      mode,
      threadId,
      at,
      failureCount: state.failureCount,
      nextRetryAt: state.nextRetryAt,
      reason,
    })
  }

  function attach(task: BackgroundLiveTask): void {
    if (task.background) task.background.onProgress = () => { if (!inFlush) rescheduleMonitor() }
  }

  function noteTurnStart(threadId: string, startedAtMs = nowMs()): void {
    if (!monitors.has(threadId)) {
      monitors.set(threadId, {
        originAt: startedAtMs,
        lastCheckAt: startedAtMs,
        reviewCount: 0,
        checkCount: 0,
        failureCount: 0,
        nextRetryAt: null,
        inFlightAttempt: null,
      })
    }
  }

  function noteTurnSettled(threadId: string, { continued = false } = {}): void {
    if (!continued && !busy(threadId) && !hasActiveGroups(threadId)) {
      monitors.delete(threadId)
      rescheduleMonitor()
    }
  }

  function onMonitorWakeOutcome(
    threadId: string,
    { turnId, succeeded, keepBackground }: { readonly turnId: string; readonly succeeded: boolean; readonly keepBackground: boolean },
  ): void {
    const state = monitors.get(threadId)
    if (!state?.inFlightAttempt || state.inFlightAttempt.turnId !== turnId) return
    const attempt = state.inFlightAttempt
    state.inFlightAttempt = null
    if (succeeded) {
      state.failureCount = 0
      state.nextRetryAt = null
      return
    }
    if (keepBackground) {
      state.reviewCount = attempt.prevReviewCount
      for (const entry of attempt.stalled) {
        if (entry.item.progressSeq === entry.seq) entry.item.stallNotifiedSeq = entry.prev
      }
      const at = nowMs()
      state.failureCount += 1
      state.nextRetryAt = at + monitorRetryDelayMs(state.failureCount, monitorConfig)
      onMonitorEvent?.({
        type: 'backoff',
        mode: 'queue',
        threadId,
        turnId,
        at,
        failureCount: state.failureCount,
        nextRetryAt: state.nextRetryAt,
        reason: 'turn_failed',
      })
      rescheduleMonitor()
    }
  }

  function checkMonitors(): void {
    if (closed) return
    for (const threadId of monitoredThreadIds()) {
      let ctx = collectThreadContext(threadId)
      if (!ctx.items.length) continue
      if (ctx.groups.some(g => g.stopping || g.lost) || ctx.held?.controller?.signal?.aborted) continue
      if (ctx.tasks.some(t => t.background.results.length > 0)) continue
      const earliestStart = Math.min(...ctx.items.map(item => item.startedAt))
      const state = ensureMonitorState(threadId, earliestStart)
      const nowTs = nowMs()
      let evaluation = evaluateBackgroundMonitor({
        now: nowTs,
        originAt: state.originAt,
        lastCheckAt: state.lastCheckAt,
        reviewCount: state.reviewCount,
        nextRetryAt: state.nextRetryAt,
        items: ctx.items,
      }, monitorConfig)
      if (!evaluation.active) {
        if (!busy(threadId) && !hasActiveGroups(threadId)) monitors.delete(threadId)
        continue
      }
      if (!evaluation.localCheckDue && !evaluation.wakeDue) continue
      let synced = false
      for (const group of ctx.groups) {
        if (typeof group.syncLocal !== 'function') continue
        synced = true
        try { group.syncLocal() } catch { /* Local sync failure must not break monitoring. */ }
      }
      for (const entry of ctx.entries) {
        if (typeof entry.item.syncProgress !== 'function') continue
        synced = true
        try { entry.item.syncProgress() } catch { /* Local progress sync failure must not break monitoring. */ }
      }
      if (synced) {
        ctx = collectThreadContext(threadId)
        if (ctx.groups.some(g => g.stopping || g.lost) || ctx.held?.controller?.signal?.aborted) continue
        if (ctx.tasks.some(t => t.background.results.length > 0)) continue
        evaluation = evaluateBackgroundMonitor({
          now: nowTs,
          originAt: state.originAt,
          lastCheckAt: state.lastCheckAt,
          reviewCount: state.reviewCount,
          nextRetryAt: state.nextRetryAt,
          items: ctx.items,
        }, monitorConfig)
        if (!evaluation.active) {
          if (!busy(threadId) && !hasActiveGroups(threadId)) monitors.delete(threadId)
          continue
        }
      }
      if (evaluation.localCheckDue) {
        state.lastCheckAt = nowTs
        state.checkCount += 1
        onMonitorEvent?.({
          type: 'check',
          threadId,
          at: nowTs,
          checkCount: state.checkCount,
          items: evaluation.items,
          reasons: evaluation.reasons,
        })
      }
      if (!evaluation.wakeDue) continue
      const entryByKey = new Map(ctx.entries.map(entry => [entry.key, entry]))
      const stalledEntries = evaluation.stalledKeys
        .map(key => entryByKey.get(key))
        .filter((entry): entry is MonitorEntry => Boolean(entry))
      const prompt = monitorPrompt({
        reasons: evaluation.reasons,
        elapsedMs: evaluation.elapsedMs,
        reviewCount: evaluation.reasons.includes('review') ? evaluation.dueReviewCount : state.reviewCount,
        items: evaluation.items,
        limits: monitorConfig,
      })
      if (ctx.held?.background) {
        if (!ctx.held.background.canDeliverMonitor?.() || pendingApproval.get(threadId) || pendingFollowUp.get(threadId)) {
          continue
        }
        const outcome = ctx.held.background.deliverMonitor?.(prompt)
        if (outcome?.ok) {
          for (const entry of stalledEntries) entry.item.stallNotifiedSeq = entry.item.progressSeq
          if (evaluation.reasons.includes('review')) state.reviewCount = evaluation.dueReviewCount
          state.failureCount = 0
          state.nextRetryAt = null
          state.lastCheckAt = nowTs
          onMonitorEvent?.({
            type: 'wake',
            mode: 'holding',
            threadId,
            at: nowTs,
            reasons: evaluation.reasons,
            stalledKeys: evaluation.stalledKeys,
            reviewCount: state.reviewCount,
            elapsedMs: evaluation.elapsedMs,
            items: evaluation.items,
          })
        } else if (outcome?.reason === 'failed') {
          recordMonitorFailure(threadId, state, 'holding', nowTs, 'deliver_failed')
        }
        continue
      }
      if (busy(threadId)) continue
      const row = current.get(threadId)
      if (!row || row.settledAt != null) {
        if (!hasActiveGroups(threadId)) monitors.delete(threadId)
        continue
      }
      if (pendingApproval.get(threadId) || pendingFollowUp.get(threadId)) continue
      const activeTasks = [...new Set(ctx.entries.map(entry => entry.task))]
      const source = activeTasks.at(-1) ?? ctx.tasks[0]
      if (!source?.identity) continue
      const wakeSource = deriveBackgroundWakeSource(activeTasks.map(task => ({ source: sourceOf(task) })))
      try {
        if (!runner.background?.()) throw new Error('background_disabled')
        const next = transaction(() => {
          const fresh = current.get(threadId)
          if (!fresh || fresh.settledAt != null || pendingApproval.get(threadId) || pendingFollowUp.get(threadId)) {
            throw new Error('deferred')
          }
          const wake = start({
            threadId,
            expectedProjectId: source.projectId,
            expectedWorkspaceId: source.plan?.row?.id,
            inputId: randomUUID(),
            draft: prompt,
          }, true, { ...source.identity, monitor: true }, wakeSource)
          if (!wake?.turnId || typeof wake.afterCommit !== 'function') throw new Error('wake_failed')
          return wake
        })
        const prevReviewCount = state.reviewCount
        const stalledSnapshot: MonitorStallSnapshot[] = stalledEntries.map(entry => ({
          item: entry.item,
          seq: entry.item.progressSeq,
          prev: entry.item.stallNotifiedSeq,
        }))
        for (const entry of stalledEntries) entry.item.stallNotifiedSeq = entry.item.progressSeq
        if (evaluation.reasons.includes('review')) state.reviewCount = evaluation.dueReviewCount
        state.nextRetryAt = null
        state.lastCheckAt = nowTs
        state.inFlightAttempt = {
          turnId: next.turnId,
          prevReviewCount,
          stalled: stalledSnapshot,
        }
        next.afterCommit()
        push()
        onMonitorEvent?.({
          type: 'wake',
          mode: 'queue',
          threadId,
          turnId: next.turnId,
          at: nowTs,
          reasons: evaluation.reasons,
          stalledKeys: evaluation.stalledKeys,
          reviewCount: state.reviewCount,
          elapsedMs: evaluation.elapsedMs,
          items: evaluation.items,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (message === 'deferred') continue
        recordMonitorFailure(threadId, state, 'queue', nowTs, message || 'wake_failed')
      }
    }
  }

  function rescheduleMonitor(): void {
    if (monitorTimer != null) {
      timerClock.clearTimeout(monitorTimer)
      monitorTimer = null
    }
    if (closed) return
    const currentNow = nowMs()
    let earliest = Infinity
    for (const threadId of monitoredThreadIds()) {
      const ctx = collectThreadContext(threadId)
      if (!ctx.items.length) continue
      if (ctx.groups.some(g => g.stopping || g.lost) || ctx.held?.controller?.signal?.aborted) continue
      if (busy(threadId) && !ctx.held) continue
      const state = ensureMonitorState(threadId, Math.min(...ctx.items.map(item => item.startedAt)))
      const evaluation = evaluateBackgroundMonitor({
        now: currentNow,
        originAt: state.originAt,
        lastCheckAt: state.lastCheckAt,
        reviewCount: state.reviewCount,
        nextRetryAt: state.nextRetryAt,
        items: ctx.items,
      }, monitorConfig)
      if (!evaluation.active) continue
      const row = current.get(threadId)
      const blocked = ctx.held?.background
        ? (!ctx.held.background.canDeliverMonitor?.() || pendingApproval.get(threadId) || pendingFollowUp.get(threadId))
        : (!row || row.settledAt != null || pendingApproval.get(threadId) || pendingFollowUp.get(threadId))
      let candidate = evaluation.nextDeadlineAt
      if (evaluation.wakeDue) {
        if (blocked) {
          candidate = evaluation.localCheckDue ? currentNow : state.lastCheckAt + monitorConfig.checkIntervalMs
        } else {
          candidate = currentNow
        }
      } else if (evaluation.localCheckDue) {
        candidate = currentNow
      }
      if (candidate != null && candidate < earliest) earliest = candidate
    }
    if (!Number.isFinite(earliest)) return
    const waitMs = Math.max(0, Math.min(MAX_TIMER_MS, earliest - currentNow))
    monitorTimer = timerClock.setTimeout(() => {
      monitorTimer = null
      flush()
    }, waitMs)
    monitorTimer?.unref?.()
  }

  function finish(task: QueuedTask, status: string, error = '', notify = true, reportReason?: string): void {
    const { turnId, background } = task
    clearTimeout(task.stopTimer)
    waiting.delete(turnId)
    background.close()
    transaction(() => {
      const finalStatus = status === 'completed' ? 'unknown' : status
      settleStepBodies?.(turnId, finalStatus)
      mark.run(finalStatus, turnId)
      setStatus.run(status, error, now(), turnId)
      if (status !== 'completed') onDiscard?.(turnId)
      if (status === 'completed') db.prepare('UPDATE thread SET unread=1 WHERE id=? AND turnId=?').run(task.threadId, turnId)
    })
    if (notify && rememberFinished(turnId)) {
      Promise.resolve(onFinish?.(task, status)).then(level => { if (typeof level === 'string' && level) notice(level) }, () => {})
      if (onReportEvent && (status === 'completed' || status === 'failed') && !(status === 'completed' && task.terminalReported)) {
        if (sourceOf(task) === 'companion') {
          if (status === 'completed') task.terminalReported = true
          onReportEvent({ eventKind: status, threadId: task.threadId, turnId, ...(reportReason ? { reason: reportReason } : {}) })
        }
      }
    }
  }

  function flush(): void {
    scheduled = null
    if (closed) return
    inFlush = true
    try {
      const threadIds = new Set<string>()
      for (const task of waiting.values()) threadIds.add(task.threadId)
      for (const id of threadIds) {
        const tasks = forThread(id)
        const disconnected = tasks.some(t => t.background.lost)
        const stopped = tasks.some(t => t.background.stopping)
        if (stopped || disconnected) {
          if (!disconnected && tasks.some(t => t.background.active)) continue
          for (const task of tasks) {
            finish(
              task,
              stopped ? 'cancelled' : 'failed',
              stopped ? '' : '执行器已断开，后台任务未能继续。',
              true,
              disconnected ? 'background_disconnected' : undefined,
            )
          }
          monitors.delete(id)
          if (!stopped) notice('failed')
          push()
          continue
        }
        if (busy(id)) continue
        const resultTasks = tasks.filter(t => t.background.results.length > 0)
        const results = tasks.flatMap(t => t.background.results)
        const source = tasks[0]
        const wakeSource = deriveBackgroundWakeSource(resultTasks.map(task => ({ source: sourceOf(task) })))
        for (const task of tasks) task.background.results.length = 0
        if (results.length) {
          // The retained turn owns its original immutable ID. Close it before
          // the wake turn takes over the task slot.
          const completedSources = tasks.filter(task => !task.background.items.size)
          for (const task of completedSources) {
            // The next turn starts on a later tick. Reserve the original
            // session identity across that gap, even for the last result.
            task.background.wakePending = true
            finish(task, 'completed', '', false)
          }
          try {
            if (!runner.background?.()) throw new Error()
            const next = transaction(() => {
              const wake = start({
                threadId: id, expectedProjectId: source.projectId, expectedWorkspaceId: source.plan?.row?.id,
                inputId: randomUUID(), draft: continuation(results, limits),
              }, true, source.identity, wakeSource)
              if (!wake?.turnId || typeof wake.afterCommit !== 'function') throw new Error()
              return wake
            })
            for (const task of tasks) task.settlementTurnId = next.turnId
            next.afterCommit()
          } catch {
            // Never fall back to a fresh provider or replay the original user prompt.
            const currentTurnId: SqlRow | undefined = current.get(id)
            transaction(() => db.prepare('UPDATE turn SET error=? WHERE id=?')
              .run('后台任务已结束，无法在原会话自动续跑。请检查执行器和工作区。', currentTurnId?.turnId ?? null))
            for (const task of completedSources) if (rememberFinished(task.turnId)) {
              Promise.resolve(onFinish?.(task, 'completed')).then(level => { if (typeof level === 'string' && level) notice(level) }, () => {})
              if (onReportEvent && sourceOf(task) === 'companion') {
                onReportEvent({ eventKind: 'failed', threadId: task.threadId, turnId: task.turnId, reason: 'wake_failed' })
              }
            }
            for (const task of tasks) if (task.background.items.size === 0 && !completedSources.includes(task)) {
              const notify = !onReportEvent || sourceOf(task) !== 'companion'
              finish(task, 'completed', '', notify)
              if (!notify && rememberFinished(task.turnId)) {
                Promise.resolve(onFinish?.(task, 'completed')).then(level => { if (typeof level === 'string' && level) notice(level) }, () => {})
                onReportEvent?.({ eventKind: 'failed', threadId: task.threadId, turnId: task.turnId, reason: 'wake_failed' })
              }
            }
            notice('needs_attention')
          }
        } else {
          const currentTurnId = current.get(id)?.turnId
          for (const task of tasks) {
            if (!task.background.items.size) finish(task, 'completed', '', currentTurnId === task.turnId)
          }
          if (!forThread(id).length && !busy(id)) monitors.delete(id)
        }
        push()
      }
      checkMonitors()
      rescheduleMonitor()
    } catch { push(true) } finally { inFlush = false }
  }
  function schedule(): void {
    let hasHolding = false
    if (!waiting.size && !monitors.size) {
      for (const t of live.values()) {
        if (t.background?.holding) { hasHolding = true; break }
      }
    }
    if (!closed && !scheduled && (waiting.size || monitors.size || hasHolding)) {
      scheduled = setImmediate(flush)
    }
  }
  function retain(task: BackgroundLiveTask, result: { readonly sessionId?: string }): boolean {
    const group = task.background
    if (!group?.active) { group?.close(); return false }
    attach(task)
    group.detach()
    task.identity = {
      sessionId: result.sessionId, provider: task.provider, instanceId: task.instanceId,
      model: task.model, effort: task.effort, generation: task.generation,
    }
    task.settlementTurnId = task.turnId
    const queued: QueuedTask = Object.assign(task, { background: group })
    waiting.set(task.turnId, queued)
    let earliest = Infinity
    for (const item of group.items.values()) {
      if (holdsCompletion(item) && item.startedAt < earliest) earliest = item.startedAt
    }
    if (Number.isFinite(earliest)) ensureMonitorState(task.threadId, earliest)
    group.verify?.()
    rescheduleMonitor()
    return true
  }
  function stop({ threadId, turnId }: { readonly threadId: string; readonly turnId: string }) {
    const tasks = forThread(threadId)
    if (!tasks.length || busy(threadId) || current.get(threadId)?.turnId !== turnId ||
        tasks.some(t => t.background.stopping)) reject('后台任务已变化，请刷新核对。')
    return {
      threadId,
      turnId,
      afterCommit(): void {
        for (const task of tasks) {
          task.background.stop()
          // Older executors lack per-task interruption. Only retire this
          // conversation's parked process, and never kill a caller-supplied pid.
          task.stopTimer = setTimeout(() => {
            if (!waiting.has(task.turnId)) return
            runner.release?.(threadId)
            task.background.close(true)
          }, DESKTOP.work.cliStopTimeoutMs).unref()
        }
        schedule()
        push()
      },
    }
  }
  function snapshot(id: string): BackgroundQueueSnapshot {
    const groups = forThread(id).map(t => t.background)
    const held = heldForThread(id)
    if (held?.background) groups.push(held.background)
    if (!groups.length) return {}
    return {
      background: groups.flatMap(group => group.snapshot()),
      backgroundWaiting: groups.some(g => g.waiting),
      ...(held && { backgroundHolding: true as const }),
      backgroundStopping: groups.some(g => g.stopping),
    }
  }
  function discard(id: string): void {
    for (const task of forThread(id)) finish(task, 'cancelled')
    monitors.delete(id)
    rescheduleMonitor()
  }
  function shutdown(): void {
    closed = true
    if (scheduled) clearImmediate(scheduled)
    if (monitorTimer != null) {
      timerClock.clearTimeout(monitorTimer)
      monitorTimer = null
    }
    monitors.clear()
    for (const task of waiting.values()) {
      task.background.stop()
      finish(task, 'cancelled')
    }
  }
  return {
    retain, attach, noteTurnStart, noteTurnSettled, onMonitorWakeOutcome,
    schedule, stop, discard, snapshot, shutdown, has: (id: string): boolean => waiting.has(id),
    thread: forThread,
  }
}
