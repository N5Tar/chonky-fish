import { ABS_DEFAULTS as DEFAULT_CONFIG, type AbsDriveConfig, type AbsMode } from './config.ts'
import type { ClockSnapshot } from './clock.ts'

export { DEFAULT_CONFIG }

// All public time arguments accept an ISO timestamp or epoch milliseconds.
// Mutators edit the supplied state; math and scheduling queries are pure.
const HOUR = 3_600_000
const MINUTE = 60_000
const MAX_IDS = 10_000

export type AbsDriveId = 'social'

export interface AbsDriveState {
  id: AbsDriveId
  satisfaction: number
  setpoint: number
  decayPerHour: number
  updatedAt: string
  demand: number
  lastFeedbackAt?: string
  lastFeedbackRealAt?: string
}

export interface AbsOwnerMessage {
  at: string
  realAt: string
  sessionId: string
  seq: number
  sourceKind: 'user'
}

export interface AbsLastExploration {
  resultKind: string
  at: string
  realAt: string
  sources: number
  activity?: string
}

export interface AbsLastReview {
  reviewId: string
  at: string
  realAt: string
  status: 'delivered' | 'reconcile' | 'failed'
  sessionId: string | null
  messageId: string | null
  reason: string | null
  demand: { social: number | null }
  actionSelectionId: string
  intent: string
}

export interface AbsObservationEntry {
  id: string
  kind: string
  resultKind: string | null
  at: string
  realAt: string
  sources: number
  activity?: string
  feedbackDelta: number
  feedbackReason: string
}

export interface AbsChangeLedgerEntry {
  realAt: string
  reason: string
  driveId: AbsDriveId
  before: number
  after: number
  delta: number
  timeScale?: number
  activity?: string
  observationId?: string
}

export interface AbsState {
  schemaVersion: 1
  revision: number
  mode: AbsMode
  createdAt: string
  updatedAt: string
  drives: Record<AbsDriveId, AbsDriveState>
  feedbackKeys: string[]
  observations: AbsObservationEntry[]
  lastReview: AbsLastReview | null
  lastOwnerMessage: AbsOwnerMessage | null
  lastExploration: AbsLastExploration | null
  nextWakeAt: string | null
  clock?: ClockSnapshot
  changeLedger?: AbsChangeLedgerEntry[]
  lastNonOffMode?: AbsMode
  activationAllowedAt?: string
  [key: string]: unknown
}

export interface CreateStateConfig {
  mode?: AbsMode
  drives?: { social?: Partial<AbsDriveConfig> }
}

export interface ApplyFeedbackInput {
  driveId: string
  delta: number
  key: string
  at: number | string
  config?: { reviewIntervalMinutes?: number }
}

export interface ApplyFeedbackResult {
  driveId: string
  delta: number
  effectKey: string
}

const clamp = (value: number, min = 0, max = 1): number => Math.min(max, Math.max(min, value))

export const demand = (drive: { setpoint: number; satisfaction: number }): number =>
  clamp((drive.setpoint - drive.satisfaction) / drive.setpoint)

function time(value: unknown): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(numeric)) throw new TypeError('ABS requires a valid ISO time or epoch milliseconds')
  return numeric
}

const iso = (numeric: number): string => new Date(numeric).toISOString()

export function createState(now: number | string, config: CreateStateConfig = {}): AbsState {
  const at = iso(time(now))
  const source: AbsDriveConfig = { ...DEFAULT_CONFIG.drives.social, ...config.drives?.social }
  if (!(source.setpoint > 0 && source.setpoint <= 1) || !(source.decayPerHour >= 0)
      || !Number.isFinite(source.decayPerHour) || !(source.initialSatisfaction >= 0 && source.initialSatisfaction <= 1)) {
    throw new TypeError('Invalid drive configuration')
  }
  const social: AbsDriveState = {
    id: 'social',
    satisfaction: source.initialSatisfaction,
    setpoint: source.setpoint,
    decayPerHour: source.decayPerHour,
    updatedAt: at,
    demand: 0,
  }
  social.demand = demand(social)
  return {
    schemaVersion: 1,
    revision: 0,
    mode: config.mode ?? DEFAULT_CONFIG.mode,
    createdAt: at,
    updatedAt: at,
    drives: { social },
    feedbackKeys: [],
    observations: [],
    lastReview: null,
    lastOwnerMessage: null,
    lastExploration: null,
    nextWakeAt: null,
  }
}

export function updateState(state: AbsState, now: number | string, _config: unknown = {}): AbsState {
  const stateUpdatedMs = time(state.updatedAt)
  const at = Math.max(time(now), stateUpdatedMs)
  const atIso = iso(at)
  const drives = Object.values(state.drives)
  for (let i = 0; i < drives.length; i++) {
    const drive = drives[i]
    const driveUpdatedMs = drive.updatedAt === state.updatedAt ? stateUpdatedMs : time(drive.updatedAt)
    drive.satisfaction = clamp(drive.satisfaction - drive.decayPerHour * Math.max(0, at - driveUpdatedMs) / HOUR)
    drive.updatedAt = atIso
    drive.demand = demand(drive)
  }
  state.updatedAt = atIso
  state.revision += 1
  return state
}

/** Next review deadline in ABS time. Interval is bounded to 10–120 ABS minutes. */
export function nextReviewAt(_state: AbsState | null | undefined, now: number | string, config: { reviewIntervalMinutes?: number } = {}): string {
  const at = time(now)
  const minutes = clamp(Number(config.reviewIntervalMinutes ?? DEFAULT_CONFIG.reviewIntervalMinutes), 10, 120)
  return iso(at + minutes * MINUTE)
}

/**
 * Apply objective feedback once per dedupe key.
 */
export function applyFeedback(state: AbsState, { driveId, delta, key, at, config = {} }: ApplyFeedbackInput): ApplyFeedbackResult | null {
  if (!state?.drives || !Object.hasOwn(state.drives, driveId)) return null
  if (typeof key !== 'string' || key === '' || state.feedbackKeys.includes(key)) return null
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta <= 0) return null
  if (state.feedbackKeys.length >= MAX_IDS) return null
  updateState(state, at, config)
  const drive = state.drives.social
  const applied = Math.min(0.5, delta)
  drive.satisfaction = clamp(drive.satisfaction + applied)
  drive.demand = demand(drive)
  drive.lastFeedbackAt = state.updatedAt
  state.feedbackKeys.push(key)
  return { driveId, delta: applied, effectKey: key }
}

export const CORE_LIMITS = Object.freeze({ maxDedupeIds: MAX_IDS, maxObservations: 200 })
