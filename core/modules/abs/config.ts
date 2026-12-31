// ABS self-review defaults. Numerical policy changes must receive a new policy version.
import { MAX_TIME_SCALE } from './clock.ts'
import { REST_DEFAULTS, sanitizeRestHours, type RestHoursConfig } from './rest.ts'

export type AbsMode = 'off' | 'shadow' | 'active'

export interface AbsFeedbackConfig {
  ownerMessageGain: number
}

export interface AbsActionPolicyConfig {
  minimumGap: number
}

export interface AbsDriveConfig {
  initialSatisfaction: number
  setpoint: number
  decayPerHour: number
}

export interface AbsConfig {
  mode: AbsMode
  timeScale: number
  restHours: RestHoursConfig
  reviewIntervalMinutes: number
  reviewMinRealGapMinutes: number
  activationCooldownMinutes: number
  policyVersion: string
  feedback: AbsFeedbackConfig
  actionPolicy: AbsActionPolicyConfig
  drives: { social: AbsDriveConfig }
}

export const ABS_DEFAULTS: Readonly<AbsConfig> = Object.freeze({
  mode: 'shadow',
  timeScale: 1,
  restHours: REST_DEFAULTS,
  reviewIntervalMinutes: 120,
  reviewMinRealGapMinutes: 10,
  activationCooldownMinutes: 60,
  policyVersion: 'abs-self-review-v1',
  feedback: Object.freeze({ ownerMessageGain: 0.05 }),
  /** Action-selection thresholds; overridable for experiments without code edits. */
  actionPolicy: Object.freeze({
    minimumGap: 0.65,
  }),
  drives: Object.freeze({
    social: Object.freeze({ initialSatisfaction: 0.55, setpoint: 0.75, decayPerHour: 0.008 }),
  }),
})

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const asObject = (value: unknown): Record<string, unknown> => isPlainObject(value) ? value : {}
const clampNumber = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback

export function sanitizeAbsConfig(raw?: unknown): AbsConfig {
  const source = asObject(raw)
  const defaults = ABS_DEFAULTS
  const rawMode = source.mode
  const mode: AbsMode = rawMode === 'off' || rawMode === 'shadow' || rawMode === 'active' ? rawMode : defaults.mode
  const feedback = asObject(source.feedback)
  const actionPolicy = asObject(source.actionPolicy)
  const drives = asObject(source.drives)
  const social = asObject(drives.social)
  const baseSocial = defaults.drives.social
  return {
    mode,
    timeScale: clampNumber(source.timeScale, defaults.timeScale, 0, MAX_TIME_SCALE),
    restHours: sanitizeRestHours(source.restHours),
    reviewIntervalMinutes: Math.round(clampNumber(source.reviewIntervalMinutes, defaults.reviewIntervalMinutes, 10, 120)),
    reviewMinRealGapMinutes: clampNumber(source.reviewMinRealGapMinutes, defaults.reviewMinRealGapMinutes, 0, 1440),
    activationCooldownMinutes: clampNumber(source.activationCooldownMinutes, defaults.activationCooldownMinutes, 0, 1440),
    policyVersion: defaults.policyVersion,
    feedback: {
      ownerMessageGain: clampNumber(feedback.ownerMessageGain, defaults.feedback.ownerMessageGain, 0, 0.3),
    },
    actionPolicy: {
      minimumGap: clampNumber(actionPolicy.minimumGap, defaults.actionPolicy.minimumGap, 0, 1),
    },
    drives: {
      social: {
        initialSatisfaction: clampNumber(social.initialSatisfaction, baseSocial.initialSatisfaction, 0, 1),
        setpoint: clampNumber(social.setpoint, baseSocial.setpoint, 0.01, 1),
        decayPerHour: clampNumber(social.decayPerHour, baseSocial.decayPerHour, 0, 1),
      },
    },
  }
}

export function mergeAbsConfig(current?: unknown, patch?: unknown): AbsConfig {
  const source = asObject(patch)
  const before = sanitizeAbsConfig(current)
  const drives = asObject(source.drives)
  const feedback = asObject(source.feedback)
  const actionPolicy = asObject(source.actionPolicy)
  return sanitizeAbsConfig({
    ...before,
    ...source,
    drives: {
      social: { ...before.drives.social, ...asObject(drives.social) },
    },
    feedback: { ...before.feedback, ...feedback },
    actionPolicy: { ...before.actionPolicy, ...actionPolicy },
    restHours: { ...before.restHours, ...asObject(source.restHours) },
  })
}
