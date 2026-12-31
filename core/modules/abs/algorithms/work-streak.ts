/**
 * Rest reminder appetite. A verified fresh work streak becomes ready; the score rises from
 * the base toward 1 as the streak runs past one hour. The registry binds this function.
 */
const MINUTE = 60_000
const MIN_WORK_MINUTES = 60

export const WORK_STREAK_POLICY = Object.freeze({
  workStreakMinimumMs: MIN_WORK_MINUTES * MINUTE,
  workSampleFreshnessMs: 20_000,
  restBaseScore: 0.7,
  restRampMs: 30 * MINUTE,
})

export interface WorkStreakRecord {
  id: string
  startedAt: string
  observedThrough: string
  workMinutes: number
}

export interface WorkStreakSignalInput {
  now: number
  workStreak?: WorkStreakRecord | null
  remindedWorkStreakIds?: readonly string[] | null
}

export interface WorkStreakSignalResult {
  ready: boolean
  score: number | null
  blockedReason?: 'work_streak_missing_or_unverified' | 'work_streak_already_reminded'
  extra?: { workStreakId: string; workMinutes: number }
}

const MISSING: Readonly<WorkStreakSignalResult> = Object.freeze({ ready: false, score: null, blockedReason: 'work_streak_missing_or_unverified' })
const ALREADY_REMINDED: Readonly<WorkStreakSignalResult> = Object.freeze({ ready: false, score: null, blockedReason: 'work_streak_already_reminded' })

function finiteTime(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function workStreakSignal({ input }: { input: WorkStreakSignalInput }): WorkStreakSignalResult {
  const streak = input.workStreak
  if (!streak || typeof streak.id !== 'string' || streak.id.length === 0) return MISSING
  const streakMinutes = typeof streak.workMinutes === 'number' && Number.isFinite(streak.workMinutes) ? streak.workMinutes : 0
  if (streakMinutes < WORK_STREAK_POLICY.workStreakMinimumMs / MINUTE) return MISSING
  const started = finiteTime(streak.startedAt)
  const observedThrough = finiteTime(streak.observedThrough)
  if (started == null || observedThrough == null || started > observedThrough) return MISSING
  const fresh = observedThrough <= input.now && input.now - observedThrough <= WORK_STREAK_POLICY.workSampleFreshnessMs
  if (!fresh || observedThrough - started < WORK_STREAK_POLICY.workStreakMinimumMs) return MISSING
  if (input.remindedWorkStreakIds && input.remindedWorkStreakIds.includes(streak.id)) return ALREADY_REMINDED
  const ramp = Math.min((streakMinutes - MIN_WORK_MINUTES) / (WORK_STREAK_POLICY.restRampMs / MINUTE), 1)
  return {
    ready: true,
    score: WORK_STREAK_POLICY.restBaseScore + (1 - WORK_STREAK_POLICY.restBaseScore) * ramp,
    extra: { workStreakId: streak.id, workMinutes: streakMinutes },
  }
}
