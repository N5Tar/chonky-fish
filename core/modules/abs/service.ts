import { randomUUID } from 'node:crypto'

import { createState, updateState, nextReviewAt, applyFeedback, CORE_LIMITS, type AbsDriveId, type AbsState, type ApplyFeedbackResult } from './core.ts'
import { sanitizeAbsConfig, type AbsConfig } from './config.ts'
import { createAbsClock, type ClockSnapshot } from './clock.ts'
import { restWindow, nextAwakeTime, type RestWindow } from './rest.ts'
import { driveDemand } from './review.ts'
import { ABS_HISTORY_INTENTS, actionSignals as describeActionSignals, renderActionPrompt, type AbsActionSignalView, type WorkStreakRecord } from './actions.ts'
import { selectAbsAction } from './selector.ts'
import type { AbsStore } from './store.ts'
import type { LastEnqueuedRecord } from './algorithms/immunity-curve.ts'

const clone = <T>(value: T): T => structuredClone(value)
const MINUTE = 60_000
const DAY_MS = 86_400_000
const MAX_DATE_MS = 8.64e15
const id = (): string => randomUUID()
const iso = (value: number): string => new Date(value).toISOString()

const RETIRED_STATE_KEYS = [
  'motivations', 'executions', 'history', 'proposalIds', 'budget',
  'activeInitialized', 'evaluationOnlyPending', 'lastInternalProposalAt',
] as const

const REQUIRED_ACTIVITY_METHODS = [
  'recordWake', 'recordEvidence', 'recordTurn', 'query', 'startRuntime', 'touchRuntime',
  'closeRuntime', 'recoverOpen', 'prune', 'setAnnotation', 'recordActionSelection',
  'resolveActionSelection', 'actionContext', 'lastEnqueued', 'lastIntentAmong',
  'markActionVisible', 'close',
] as const

interface AbsAuditRecord {
  type?: string
  at?: string
  realAt?: string
  observation?: { kind?: string; sessionId?: string; seq?: number }
  [key: string]: unknown
}

export type AbsEventPayload = { readonly kind: string } & Readonly<Record<string, unknown>>
export type AbsObservationEvent = AbsEventPayload
export type AbsActivityEvent = AbsEventPayload

export interface AbsActionSelectionRow {
  selectionId: string
  dispatchStatus: string
  reason?: string | null
  intent?: string | null
  score?: number | null
  [key: string]: unknown
}

export interface AbsTurnRecordInput {
  reviewId: unknown
  sessionId: unknown
  turn: unknown
  status: unknown
  claimStatus?: string
  inputStatus?: string
  attribution: unknown
  diagnostic?: unknown
}

export interface AbsSelectionLookupKey {
  selectionId: string
  sessionId: string
  messageId: string
}

export interface AbsSelectionRecordView {
  readonly selectionId?: string
  readonly sessionId?: string
  readonly messageId?: string
  readonly intent?: string | null
  readonly reviewId?: string | null
  readonly dispatchStatus?: string
}

export interface AbsActivityStore {
  recordWake(row: Record<string, unknown>): unknown
  recordEvidence(row: Record<string, unknown>): unknown
  recordAttempt?(row: Record<string, unknown>): unknown
  recordTurn(row: AbsTurnRecordInput): unknown
  query(params: Record<string, unknown>): unknown
  startRuntime(params: { at: string }): string | null | undefined
  touchRuntime(params: { runtimeId: string | null | undefined; at: string }): unknown
  closeRuntime(params: { runtimeId: string; at: string }): unknown
  recoverOpen(): unknown
  prune(params: { before: string }): unknown
  setAnnotation(input: { episodeId: unknown; label: unknown; active: unknown; at: string }): unknown
  recordActionSelection(row: Record<string, unknown>): AbsActionSelectionRow | Promise<AbsActionSelectionRow>
  resolveActionSelection(row: { selectionId: string; dispatchStatus: string; at: string; reason?: string | null }): AbsActionSelectionRow | null | undefined | Promise<AbsActionSelectionRow | null | undefined>
  findActionSelection?(key: AbsSelectionLookupKey): AbsSelectionRecordView | null | undefined
  actionContext(): { remindedWorkStreakIds: readonly string[] }
  lastEnqueued(intent: string): LastEnqueuedRecord | null
  lastIntentAmong(intents: readonly string[]): unknown
  markActionVisible(row: { selectionId: unknown; reviewId: unknown; sessionId: unknown; turn: unknown; at: unknown }): unknown
  close(): unknown
}

export interface AbsSurfaceAcceptance {
  accepted?: boolean
  definitive?: boolean
  status?: string
  reason?: string | null
}

export interface AbsHostContract {
  subscribeActivity(listener: (activity: AbsActivityEvent) => void): (() => void) | undefined
  subscribeObservation(listener: (observation: AbsObservationEvent) => void): (() => void) | undefined
  boundSessionId(): string | null
  surfaceAction(payload: {
    text: string
    intent: string
    selectionId: string
    reviewId: string
    messageId: string
    expectedSessionId: string
    canDeliver: () => string | null
  }): AbsSurfaceAcceptance | Promise<AbsSurfaceAcceptance>
  setActionSelectionLookup(lookup: { find: (key: AbsSelectionLookupKey) => AbsSelectionRecordView | null | undefined }): void
  environment(): unknown
  close?(): unknown
}

export interface AbsTimerHandle {
  unref?(): unknown
}

export interface AbsTimers {
  setTimeout(callback: () => void, delayMs: number): AbsTimerHandle | ReturnType<typeof setTimeout> | number | undefined
  clearTimeout(handle: AbsTimerHandle | ReturnType<typeof setTimeout> | number | null | undefined): void
}

export interface AbsServiceOptions {
  store: AbsStore
  activityStore: AbsActivityStore
  host: AbsHostContract
  getConfig: () => unknown
  readWorkStreak?: () => WorkStreakRecord | null
  now?: () => number
  logger?: { warn?: (...args: unknown[]) => void }
  timers?: AbsTimers
}

export interface AbsClockView {
  timeScale: number
  realNow: string
  virtualNow: string
  paused: boolean
  rest: RestWindow
  realWaitMs: number | null
  nextWakeRealAt: string | null
}

export interface AbsInspectResult extends AbsState {
  clock: ClockSnapshot
  clockView: AbsClockView
  actionSignals: AbsActionSignalView[]
  storageUncertain: boolean
  running: boolean
  config: AbsConfig
}

export interface AbsWakeResult {
  wakeId: string
  mode?: string
  reviewId?: string
  delivered?: boolean
  reason: string | null
  actionSelection?: AbsActionSelectionRow
}

export interface AbsService {
  inspect(): AbsInspectResult
  activities(params?: Record<string, unknown>): unknown
  annotateActivity(input: { episodeId?: unknown; label?: unknown; active?: unknown }): unknown
  environment(): unknown
  syncClock(): Promise<AbsClockView>
  records(limit?: number): Promise<unknown[]>
  wake(cause?: string): Promise<AbsWakeResult>
  start(): void
  flush(): Promise<void>
  close(): Promise<void>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function hasMethods(target: unknown, names: readonly string[]): boolean {
  if (!isObject(target)) return false
  for (let i = 0; i < names.length; i++) {
    if (typeof target[names[i]] !== 'function') return false
  }
  return true
}

function unrefTimer(handle: unknown): void {
  if (isObject(handle) && typeof handle.unref === 'function') handle.unref()
}

/**
 * Single serialized state owner.
 *
 * A wake updates the internal drives, lets the selector pick at most one action
 * (chat_owner, remind_rest, review_pending, study, browse), renders that action's
 * first-person prompt and, in active mode, hands it to the fish's existing
 * conversation. The fish decides what to do; feedback comes only from observed facts.
 */
export async function createAbsService({
  store,
  activityStore,
  host,
  getConfig,
  readWorkStreak = () => null,
  now = Date.now,
  logger = console,
  timers,
}: AbsServiceOptions): Promise<AbsService> {
  if (!hasMethods(activityStore, REQUIRED_ACTIVITY_METHODS)) {
    throw new TypeError('ABS activity repository is required')
  }
  if (typeof host.subscribeActivity !== 'function' || typeof host.subscribeObservation !== 'function'
      || typeof host.boundSessionId !== 'function' || typeof host.surfaceAction !== 'function'
      || typeof host.setActionSelectionLookup !== 'function') {
    throw new TypeError('ABS host action contract is required')
  }
  const restored = store.read()
  const initialReal = now()
  const config = (): AbsConfig => sanitizeAbsConfig(getConfig())
  const initialCfg = config()
  const state: AbsState = restored ?? createState(iso(initialReal), { ...initialCfg, mode: 'shadow' })
  let queue: Promise<void> = Promise.resolve()
  let closed = false
  let nativeTimer: ReturnType<typeof setTimeout> | undefined
  let customTimer: AbsTimerHandle | ReturnType<typeof setTimeout> | number | null | undefined = null
  const clearScheduledTimer = (): void => {
    if (timers) {
      timers.clearTimeout(customTimer)
      customTimer = null
    } else if (nativeTimer !== undefined) {
      clearTimeout(nativeTimer)
      nativeTimer = undefined
    }
  }
  const scheduleTimer = (callback: () => void, delayMs: number): void => {
    if (timers) {
      customTimer = timers.setTimeout(callback, delayMs)
      unrefTimer(customTimer)
    } else {
      nativeTimer = setTimeout(callback, delayMs)
      nativeTimer.unref?.()
    }
  }
  let poisoned = false
  let started = false
  const clock = createAbsClock({
    realNow: now,
    snapshot: state.clock ?? null,
    initialVirtualMs: Math.max(initialReal, Date.parse(state.updatedAt)),
    scale: initialCfg.timeScale,
  })

  const startupRecords: AbsAuditRecord[] = []
  if (clock.timeScale !== initialCfg.timeScale) {
    const previous = clock.timeScale
    clock.setScale(initialCfg.timeScale)
    startupRecords.push({
      type: 'ClockScaleChanged',
      previous,
      timeScale: clock.timeScale,
      at: iso(clock.now()),
      realAt: iso(clock.realNow()),
      cause: 'startup-config',
    })
  }
  // Fields written by retired ABS versions are never read; drop them so the saved state converges.
  for (let i = 0; i < RETIRED_STATE_KEYS.length; i++) delete state[RETIRED_STATE_KEYS[i]]
  state.mode ??= initialCfg.mode
  state.observations ??= []
  state.feedbackKeys ??= []
  state.changeLedger ??= []
  state.nextWakeAt ??= null
  state.clock = clock.snapshot()
  // Mirror state.feedbackKeys (owned exclusively by this service) for O(1) duplicate suppression.
  const feedbackKeySet = new Set<string>(state.feedbackKeys)

  const boundOwnerSession = host.boundSessionId()
  if (boundOwnerSession) {
    try {
      const records = await store.records({ limit: 2000 })
      let latest: AbsAuditRecord | undefined
      let latestMs = -Infinity
      for (let i = 0; i < records.length; i++) {
        const raw = records[i]
        if (!isObject(raw) || raw.type !== 'Observation' || !isObject(raw.observation)) continue
        if (raw.observation.kind !== 'owner_message' || raw.observation.sessionId !== boundOwnerSession) continue
        if (typeof raw.realAt !== 'string') continue
        const ms = Date.parse(raw.realAt)
        if (!Number.isFinite(ms)) continue
        if (latest === undefined || ms >= latestMs) {
          latest = raw
          latestMs = ms
        }
      }
      const existingAtMs = state.lastOwnerMessage ? Date.parse(state.lastOwnerMessage.realAt ?? '') : NaN
      if (latest && typeof latest.at === 'string' && typeof latest.realAt === 'string'
          && (!state.lastOwnerMessage || state.lastOwnerMessage.sessionId !== boundOwnerSession || latestMs > existingAtMs)) {
        const seq = isObject(latest.observation) && typeof latest.observation.seq === 'number' ? latest.observation.seq : 0
        state.lastOwnerMessage = { at: latest.at, realAt: latest.realAt, sessionId: boundOwnerSession, seq, sourceKind: 'user' }
      }
    } catch (error) {
      logger.warn?.('[abs] could not hydrate bound-session owner interaction from audit metadata', error)
    }
  }
  startupRecords.push({ type: 'Recovery', at: iso(clock.now()), realAt: iso(clock.realNow()), mode: state.mode })
  await store.commit(state, startupRecords)
  activityStore.recoverOpen()
  host.setActionSelectionLookup({ find: key => activityStore.findActionSelection?.(key) })
  const activityRuntimeId = activityStore.startRuntime({ at: iso(initialReal) })
  activityStore.prune({ before: iso(initialReal - 180 * DAY_MS) })
  let lastActivityPruneDay = iso(initialReal).slice(0, 10)
  const activityHeartbeat = setInterval(() => {
    if (closed) return
    try {
      const realAt = clock.realNow()
      activityStore.touchRuntime({ runtimeId: activityRuntimeId, at: iso(realAt) })
      const day = iso(realAt).slice(0, 10)
      if (day !== lastActivityPruneDay) {
        activityStore.prune({ before: iso(realAt - 180 * DAY_MS) })
        lastActivityPruneDay = day
      }
    } catch (error) {
      logger.warn?.('[abs] activity coverage heartbeat failed', error)
    }
  }, MINUTE)
  activityHeartbeat.unref?.()

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = queue.then(() => {
      if (closed) throw new Error('ABS_CLOSED')
      if (poisoned) throw new Error('ABS_STORAGE_UNCERTAIN')
      return fn()
    })
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  async function save(records: AbsAuditRecord[] = []): Promise<void> {
    if (poisoned) throw new Error('ABS_STORAGE_UNCERTAIN')
    state.clock = clock.snapshot()
    state.revision = (state.revision ?? 0) + 1
    const realAt = iso(clock.realNow())
    try {
      await store.commit(state, records.map((record) => ({ realAt, ...record })))
    } catch (error) {
      poisoned = true
      clearScheduledTimer()
      throw error
    }
  }

  function ledger(row: Omit<NonNullable<AbsState['changeLedger']>[number], 'realAt'> & { realAt?: string }): void {
    const entries = state.changeLedger ?? (state.changeLedger = [])
    entries.push({ realAt: iso(clock.realNow()), ...row })
    if (entries.length > 200) state.changeLedger = entries.slice(-200)
  }

  function updateWithLedger(at: string, cfg: AbsConfig): void {
    const beforeSocial = state.drives.social.satisfaction
    updateState(state, at, cfg)
    const afterSocial = state.drives.social.satisfaction
    if (afterSocial !== beforeSocial) {
      ledger({
        reason: 'natural_decay',
        driveId: 'social',
        before: beforeSocial,
        after: afterSocial,
        delta: afterSocial - beforeSocial,
        timeScale: clock.timeScale,
      })
    }
  }

  async function synchronizeClock(): Promise<boolean> {
    const cfg = config()
    const timeScale = cfg.timeScale
    if (clock.timeScale === timeScale) return false
    const previous = clock.timeScale
    clock.setScale(timeScale)
    updateWithLedger(iso(clock.now()), cfg)
    await save([{ type: 'ClockScaleChanged', previous, timeScale, at: iso(clock.now()), realAt: iso(clock.realNow()) }])
    return true
  }

  function clockView(): AbsClockView {
    const cfg = config()
    const virtualNow = clock.now()
    const realNow = clock.realNow()
    const wait = state.mode === 'off' || !state.nextWakeAt ? null : clock.delayUntil(Date.parse(state.nextWakeAt))
    const target = wait === null || !Number.isFinite(wait) || realNow + wait > MAX_DATE_MS
      ? null
      : nextAwakeTime(realNow + Math.ceil(wait), cfg.restHours)
    const realWaitMs = target === null ? null : target - realNow
    return {
      timeScale: clock.timeScale,
      realNow: iso(realNow),
      virtualNow: iso(virtualNow),
      paused: clock.timeScale === 0,
      rest: restWindow(realNow, cfg.restHours),
      realWaitMs,
      nextWakeRealAt: target === null ? null : iso(target),
    }
  }

  const paused = (): boolean => clock.timeScale === 0 || config().timeScale === 0

  async function syncMode(at: string, cfg: AbsConfig): Promise<boolean> {
    if (state.mode === cfg.mode) return false
    const previous = state.mode
    state.lastNonOffMode = cfg.mode === 'off' ? previous : cfg.mode
    state.mode = cfg.mode
    if (cfg.mode === 'active') {
      state.activationAllowedAt = iso(Date.parse(at) + cfg.activationCooldownMinutes * MINUTE)
      state.nextWakeAt = state.activationAllowedAt
    }
    await save([{ type: 'ModeChanged', at, previous, mode: cfg.mode, activationAllowedAt: state.activationAllowedAt ?? null }])
    return true
  }

  const reviewDemand = (): { social: number | null } => ({ social: driveDemand(state.drives.social) })

  function computeNextWake(at: string, cfg: AbsConfig): string {
    const atMs = Date.parse(at)
    let next = Date.parse(nextReviewAt(state, at, cfg))
    if (cfg.mode === 'active' && state.activationAllowedAt) {
      const allowed = Date.parse(state.activationAllowedAt)
      if (allowed > atMs) next = Math.max(next, allowed)
    }
    const lastReal = state.lastReview?.status === 'delivered' ? Date.parse(state.lastReview.realAt) : null
    if (cfg.mode === 'active' && lastReal !== null && cfg.reviewMinRealGapMinutes > 0) {
      const remaining = cfg.reviewMinRealGapMinutes * MINUTE - (clock.realNow() - lastReal)
      if (remaining > 0) next = Math.max(next, clock.now() + remaining * (clock.timeScale || 0))
    }
    return iso(next)
  }

  function reviewGate(at: string, cfg: AbsConfig, manual: boolean): { due: boolean; previewDue?: boolean; reason: string } {
    if (restWindow(clock.realNow(), cfg.restHours).resting) return { due: false, reason: 'REST_HOURS' }
    if (cfg.mode === 'off') return { due: false, reason: 'ABS_OFF' }
    if (!manual && state.nextWakeAt && Date.parse(state.nextWakeAt) > Date.parse(at)) return { due: false, reason: 'NOT_DUE' }
    if (cfg.mode === 'shadow') return { due: false, previewDue: true, reason: 'SHADOW_PREVIEW_ONLY' }
    if (state.activationAllowedAt && Date.parse(state.activationAllowedAt) > Date.parse(at)) return { due: false, reason: 'ACTIVATION_COOLDOWN' }
    return { due: true, reason: 'DUE' }
  }

  function arm(): void {
    clearScheduledTimer()
    if (!started || closed || poisoned) return
    const cfg = config()
    const realNow = clock.realNow()
    const rest = restWindow(realNow, cfg.restHours)
    const untilDue = clock.timeScale === 0 || cfg.mode === 'off'
      ? null
      : rest.resting && rest.resumeAt !== null
        ? Date.parse(rest.resumeAt) - realNow
        : state.nextWakeAt ? clock.delayUntil(Date.parse(state.nextWakeAt)) : 0
    // Convert the ABS deadline back to a real delay; never queue a burst of missed reviews.
    const delay = cfg.timeScale !== clock.timeScale || cfg.mode !== state.mode ? 250 : Math.max(250, Math.min(30_000, untilDue ?? 30_000))
    scheduleTimer(() => {
      if (closed) return
      const latest = config()
      const due = !state.nextWakeAt || Date.parse(state.nextWakeAt) <= clock.now()
      if (state.mode !== latest.mode || (latest.mode !== 'off' && latest.timeScale > 0 && due && !restWindow(clock.realNow(), latest.restHours).resting)) {
        void service.wake('timer').catch((error) => logger.warn?.('[abs] wake failed', error)).finally(arm)
      } else if (latest.timeScale !== clock.timeScale) {
        void service.syncClock().catch((error) => logger.warn?.('[abs] clock update failed', error)).finally(arm)
      } else {
        arm()
      }
    }, delay)
  }

  function lastEnqueued(): Record<string, LastEnqueuedRecord | null> {
    const out: Record<string, LastEnqueuedRecord | null> = {}
    for (let i = 0; i < ABS_HISTORY_INTENTS.length; i++) {
      const intent = ABS_HISTORY_INTENTS[i]
      out[intent] = activityStore.lastEnqueued(intent)
    }
    return out
  }

  function selectAction({ mode = config().mode, realAt = clock.realNow(), sessionId = host.boundSessionId() }: { mode?: string; realAt?: number; sessionId?: string | null } = {}) {
    const context = sessionId ? activityStore.actionContext() : { remindedWorkStreakIds: [] }
    let workStreak: WorkStreakRecord | null = null
    try {
      workStreak = readWorkStreak()
    } catch (error) {
      logger.warn?.('[abs] work streak unavailable', error)
    }
    return selectAbsAction({
      now: realAt,
      mode,
      currentSessionId: sessionId,
      ownerInteraction: state.lastOwnerMessage?.sourceKind === 'user' ? state.lastOwnerMessage : null,
      socialGap: reviewDemand().social,
      workStreak,
      remindedWorkStreakIds: context.remindedWorkStreakIds,
      lastEnqueued: lastEnqueued(),
      policy: config().actionPolicy,
    })
  }

  /** Read-only view of the signals the lab shows; never selects or records anything. */
  function actionSignals(): AbsActionSignalView[] {
    try {
      return describeActionSignals({ now: clock.realNow(), lastEnqueued: lastEnqueued() }, config().actionPolicy)
    } catch (error) {
      logger.warn?.('[abs] action signals unavailable', error)
      return []
    }
  }

  function ingestObservation(observation: AbsObservationEvent): Promise<boolean> {
    return serial(async () => {
      await synchronizeClock()
      const cfg = config()
      const at = iso(clock.now())
      const realAt = typeof observation.at === 'string' ? observation.at : ''
      const sessionId = typeof observation.sessionId === 'string' ? observation.sessionId : String(observation.sessionId ?? '')
      const seq = typeof observation.seq === 'number' ? observation.seq : Number(observation.seq)
      const resultKind = typeof observation.result === 'string' ? observation.result : undefined
      const sources = typeof observation.sources === 'number' ? observation.sources : 0
      const activity = typeof observation.activity === 'string' ? observation.activity : undefined
      const key = `obs:${observation.kind}:${observation.sessionId}:${observation.seq}`
      if (feedbackKeySet.has(key)) return false
      const records: AbsAuditRecord[] = [{ type: 'Observation', at, realAt, observation: clone(observation) }]
      updateWithLedger(at, cfg)
      const driveId: AbsDriveId | null = observation.kind === 'owner_message' ? 'social' : null
      const before = driveId ? state.drives[driveId].satisfaction : 0
      let feedback: ApplyFeedbackResult | null = null
      let reason = resultKind ?? observation.kind
      if (observation.kind === 'owner_message') {
        state.lastOwnerMessage = { at, realAt, sessionId, seq, sourceKind: 'user' }
        feedback = applyFeedback(state, { driveId: 'social', delta: cfg.feedback.ownerMessageGain, key, at, config: cfg })
        if (feedback) feedbackKeySet.add(key)
      } else if (observation.kind === 'exploration' && resultKind !== 'unverified_activity') {
        state.lastExploration = { resultKind: resultKind ?? '', at, realAt, sources, activity }
      }
      if (!feedback && state.feedbackKeys.length < CORE_LIMITS.maxDedupeIds) {
        state.feedbackKeys.push(key)
        feedbackKeySet.add(key)
      }
      if (feedback) state.drives.social.lastFeedbackRealAt = realAt
      const after = driveId ? state.drives[driveId].satisfaction : before
      if (!feedback && state.feedbackKeys.length >= CORE_LIMITS.maxDedupeIds) reason = 'feedback_capacity'
      if (driveId) {
        ledger({ realAt, reason, driveId, before, after, delta: after - before, activity, observationId: key })
      }
      state.observations.push({
        id: key,
        kind: observation.kind,
        resultKind: resultKind ?? null,
        at,
        realAt,
        sources,
        activity,
        feedbackDelta: driveId ? after - before : 0,
        feedbackReason: reason,
      })
      if (state.observations.length > CORE_LIMITS.maxObservations) {
        state.observations = state.observations.slice(-CORE_LIMITS.maxObservations)
      }
      if (feedback) {
        records.push({
          type: 'FeedbackApplied',
          at,
          driveId: feedback.driveId,
          delta: after - before,
          requestedDelta: feedback.delta,
          effectKey: feedback.effectKey,
          source: observation.kind,
        })
      }
      await save(records)
      return true
    }).finally(arm)
  }

  function ingestActivity(activity: AbsActivityEvent): Promise<void> {
    return serial(async () => {
      if (activity.kind === 'activity_visible' && activity.reviewId && activity.sessionId && activity.selectionId) {
        await activityStore.markActionVisible({
          selectionId: activity.selectionId, reviewId: activity.reviewId, sessionId: activity.sessionId,
          turn: activity.turn, at: activity.at,
        })
      }
      if (activity.kind === 'activity_turn' && activity.reviewId && activity.sessionId) {
        await activityStore.recordTurn({
          reviewId: activity.reviewId, sessionId: activity.sessionId, turn: activity.turn,
          status: activity.turnStatus ?? 'pending', claimStatus: typeof activity.claimStatus === 'string' ? activity.claimStatus : 'unknown',
          inputStatus: typeof activity.inputStatus === 'string' ? activity.inputStatus : 'unknown', attribution: activity.attribution ?? 'unlinked',
          diagnostic: activity.turnDiagnostic ?? null,
        })
      }
      if (activity.kind === 'activity_attempt' && activity.reviewId && activity.attribution && activity.sessionId) {
        await activityStore.recordAttempt?.({
          evidenceId: `${activity.sessionId}:${activity.seq}`, reviewId: activity.reviewId,
          sessionId: activity.sessionId, turn: activity.turn, seq: activity.seq, callId: activity.callId,
          activity: activity.activity, at: activity.at, attribution: activity.attribution,
        })
      }
      if (activity.kind === 'exploration' && activity.reviewId && activity.attribution && activity.sessionId) {
        const status = activity.result === 'failed'
          ? 'failed'
          : (activity.result === 'unverified_activity' || activity.result === 'explore_no_usable_content') ? 'unverified' : 'verified'
        await activityStore.recordEvidence({
          evidenceId: `${activity.sessionId}:${activity.callSeq}`, reviewId: activity.reviewId,
          sessionId: activity.sessionId, turn: activity.turn, seq: activity.callSeq, callSeq: activity.callSeq,
          resultSeq: activity.resultSeq, callId: activity.callId, activity: activity.activity ?? 'tool',
          status, at: activity.at, attribution: activity.attribution, sources: typeof activity.sources === 'number' ? activity.sources : 0,
        })
      }
    })
  }

  const unsubscribeObservation = host.subscribeObservation((observation) => {
    void ingestObservation(observation).catch((error) => logger.warn?.('[abs] observation failed', error))
  })
  const unsubscribeActivity = host.subscribeActivity((activity) => {
    void ingestActivity(activity).catch((error) => logger.warn?.('[abs] activity record failed', error))
  })

  const service: AbsService = {
    inspect: () => ({
      ...clone(state),
      clock: clock.snapshot(),
      clockView: clockView(),
      actionSignals: actionSignals(),
      storageUncertain: poisoned,
      running: !closed,
      config: config(),
    }),
    activities: ({ from, to, limit = 100, offset = 0, snapshotAt, snapshotSeq, outcome }: Record<string, unknown> = {}) =>
      activityStore.query({ from, to, limit, offset, snapshotAt, snapshotSeq, outcome, now: clock.realNow() }),
    annotateActivity: (input) => activityStore.setAnnotation({ episodeId: input.episodeId, label: input.label, active: input.active, at: iso(clock.realNow()) }),
    environment: () => host.environment(),
    syncClock() { return serial(async () => { await synchronizeClock(); return clockView() }).finally(arm) },
    async records(limit = 200) { return store.records({ limit: Math.min(1000, Math.max(1, Number(limit) || 200)) }) },
    wake(cause = 'manual') {
      return serial(async (): Promise<AbsWakeResult> => {
        await synchronizeClock()
        let at = iso(clock.now())
        let realAt = iso(clock.realNow())
        const cfg = config()
        const wakeId = id()
        await syncMode(at, cfg)
        if (cfg.mode === 'off') {
          await activityStore.recordWake({
            episodeId: wakeId, wakeAt: realAt, cause, mode: 'off', gateReason: 'ABS_OFF', reviewStatus: 'not_due',
            stateAtWake: { social: state.drives.social.satisfaction },
          })
          return { wakeId, mode: 'off', reason: 'ABS_OFF' }
        }
        if (paused()) {
          await activityStore.recordWake({
            episodeId: wakeId, wakeAt: realAt, cause, mode: cfg.mode, gateReason: 'TIME_PAUSED', reviewStatus: 'skipped',
            stateAtWake: { social: state.drives.social.satisfaction },
          })
          return { wakeId, mode: cfg.mode, reason: 'TIME_PAUSED' }
        }
        updateWithLedger(at, cfg)
        at = iso(clock.now())
        realAt = iso(clock.realNow())
        const manual = cause === 'manual'
        const gate = reviewGate(at, config(), manual)
        const records: AbsAuditRecord[] = [{ type: 'WakeRecord', wakeId, cause, at, mode: cfg.mode, gate: gate.reason }]
        let result: AbsWakeResult = { wakeId, mode: cfg.mode, delivered: false, reason: gate.reason }
        let activityEpisode: Record<string, unknown> = {
          episodeId: wakeId, wakeAt: realAt, cause, mode: cfg.mode, gateReason: gate.reason,
          reviewStatus: gate.due ? 'pending' : 'not_due', turnStatus: 'unknown',
          claimedStatus: gate.due ? 'pending' : 'not_claimed',
          inputStatus: gate.due ? 'pending' : 'not_appended', attribution: 'unlinked',
          stateAtWake: { social: state.drives.social.satisfaction },
        }
        if (gate.due || gate.previewDue) {
          const selectionId = id()
          const sessionId = host.boundSessionId()
          const selection = selectAction({ mode: cfg.mode, realAt: clock.realNow(), sessionId })
          const reviewId = gate.due && selection.intent ? id() : null
          const messageId = gate.due && selection.intent ? id() : null
          activityEpisode = {
            ...activityEpisode, reviewId, sessionId, messageId,
            reviewStatus: gate.due && selection.intent ? 'pending' : 'not_due',
            claimedStatus: gate.due && selection.intent ? 'pending' : 'not_claimed',
            inputStatus: gate.due && selection.intent ? 'pending' : 'not_appended',
          }
          await activityStore.recordWake(activityEpisode)
          const persistedSelection = await activityStore.recordActionSelection({
            selectionId, episodeId: wakeId, reviewId, sessionId, messageId,
            intent: selection.intent, reason: selection.reason, score: selection.score, workStreakId: selection.workStreakId,
            mode: cfg.mode, at: realAt,
          })
          const selectedIntent = selection.intent
          if (!gate.due || cfg.mode !== 'active' || selectedIntent === null
              || reviewId === null || messageId === null || persistedSelection.dispatchStatus !== 'reserved') {
            const reason = persistedSelection.dispatchStatus === 'suppressed' ? (persistedSelection.reason ?? null)
              : gate.due ? selection.reason : gate.reason
            const gateReason = String(reason || gate.reason).toUpperCase().slice(0, 64)
            activityEpisode = { ...activityEpisode, gateReason, reviewStatus: 'skipped', claimedStatus: 'not_claimed', inputStatus: 'not_appended' }
            records.push({
              type: 'ActionSelectionRecorded', at, realAt, wakeId, selectionId, intent: selection.intent, reason,
              score: selection.score, dispatchStatus: persistedSelection.dispatchStatus,
            })
            result = { wakeId, delivered: false, reason, actionSelection: persistedSelection }
          } else {
            // Re-check all ABS gates after asynchronous session resolution and immediately before followup.
            const canDeliver = (): string | null => paused() ? 'TIME_PAUSED'
              : config().mode !== 'active' ? 'MODE_NOT_ACTIVE'
                : restWindow(clock.realNow(), config().restHours).resting ? 'REST_HOURS'
                  : host.boundSessionId() !== sessionId ? 'SESSION_BINDING_CHANGED' : null
            let acceptance: AbsSurfaceAcceptance
            const blocked = canDeliver()
            try {
              acceptance = blocked
                ? { accepted: false, definitive: true, status: 'rejected', reason: blocked }
                : await host.surfaceAction({
                  text: renderActionPrompt({
                    intent: selectedIntent,
                    currentSessionId: sessionId,
                    socialGap: reviewDemand().social,
                    previousSocialGap: state.lastReview?.demand?.social,
                    ownerInteraction: state.lastOwnerMessage,
                    workMinutes: selection.workMinutes,
                    now: clock.realNow(),
                    lastExploration: state.lastExploration,
                  }),
                  intent: selectedIntent,
                  selectionId,
                  reviewId,
                  messageId,
                  expectedSessionId: sessionId ?? '',
                  canDeliver,
                })
            } catch (error) {
              acceptance = { accepted: false, definitive: false, status: 'unknown', reason: 'enqueue-outcome-unknown' }
              logger.warn?.('[abs] action enqueue outcome is ambiguous', error)
            }
            await synchronizeClock()
            at = iso(clock.now())
            realAt = iso(clock.realNow())
            const dispatchStatus = acceptance.definitive === true && acceptance.accepted !== true ? 'released'
              : acceptance.status === 'accepted' ? 'enqueued' : 'unknown'
            const resolvedSelection = await activityStore.resolveActionSelection({
              selectionId, dispatchStatus, at: realAt, reason: acceptance.reason ?? null,
            })
            activityEpisode = {
              ...activityEpisode, sessionId, messageId,
              reviewStatus: dispatchStatus === 'enqueued' ? 'accepted' : dispatchStatus === 'unknown' ? 'reconcile' : 'failed',
              gateReason: dispatchStatus === 'released' ? String(acceptance.reason ?? 'ENQUEUE_REJECTED').toUpperCase().slice(0, 64) : 'DUE',
              claimedStatus: 'pending', inputStatus: 'pending',
            }
            state.lastReview = {
              reviewId, at, realAt,
              status: dispatchStatus === 'enqueued' ? 'delivered' : dispatchStatus === 'unknown' ? 'reconcile' : 'failed',
              sessionId, messageId, reason: acceptance.reason ?? null, demand: reviewDemand(),
              actionSelectionId: selectionId, intent: selectedIntent,
            }
            records.push({
              type: 'ActionDispatch', at, realAt, reviewId, selectionId, intent: selectedIntent,
              dispatchStatus, reason: acceptance.reason ?? null,
            })
            result = {
              wakeId, reviewId, delivered: dispatchStatus === 'enqueued',
              reason: acceptance.reason ?? dispatchStatus,
              actionSelection: resolvedSelection ?? persistedSelection,
            }
          }
        }
        state.nextWakeAt = gate.reason === 'REST_HOURS' ? state.nextWakeAt ?? at : computeNextWake(at, config())
        records[0].nextWakeAt = state.nextWakeAt
        records[0].nextWakeRealAt = clockView().nextWakeRealAt
        await save(records)
        await activityStore.recordWake(activityEpisode)
        return result
      }).finally(arm)
    },
    start() { started = true; arm() },
    // A host that has stopped accepting turns can finish already queued observations before closing.
    flush: () => queue,
    async close() {
      clearScheduledTimer()
      clearInterval(activityHeartbeat)
      started = false
      closed = true
      unsubscribeObservation?.()
      unsubscribeActivity?.()
      await queue
      if (activityRuntimeId) activityStore.closeRuntime({ runtimeId: activityRuntimeId, at: iso(clock.realNow()) })
      await host.close?.()
      await activityStore.close()
      await store.close()
    },
  }
  return service
}
