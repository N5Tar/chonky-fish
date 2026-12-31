/**
 * Appetite after an action. The registry supplies the immunity length and the ceiling.
 * This file does not know which intent it serves, and it does not read storage or the clock.
 *
 * `lastEnqueued.at` is the real time of the latest enqueued selection. `lastEnqueued.score`
 * is the gap recorded at that moment. A missing score means the strongest immunity (gap 1).
 * A score of 0 is a real gap. No enqueued row means the appetite is already saturated.
 */
const HOUR = 3_600_000
const SATURATION_HOURS = 24
const GAP_EXPONENT = 3
const SLACK_MS = 60_000

export type ImmunityCeiling = 'elapsed' | 'social'

export interface LastEnqueuedRecord {
  at?: string | null
  score?: number | null
}

export interface ImmunityCurveInput {
  now: number
  lastEnqueued?: LastEnqueuedRecord | null
  socialGap?: number | null
}

export interface ImmunityCurveParameters {
  immunityMs: number
  ceiling: ImmunityCeiling
  minimumGap?: number
}

export interface ImmunityCurveResult {
  ready: boolean
  score: number | null
  value: number | null
  min: number | null
  blockedReason: 'gap_below_threshold'
}

function finiteTime(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value))
const blocked = (value: number | null, min: number | null = null): ImmunityCurveResult => ({
  ready: false, score: null, value, min, blockedReason: 'gap_below_threshold',
})

function triggerGap(score: number | null | undefined): number {
  if (score == null || !Number.isFinite(score)) return 1
  return clamp01(score)
}

function curveValue(elapsedMs: number, immunityMs: number, gap: number): number {
  const immunityHours = immunityMs / HOUR
  const elapsedHours = Math.max(0, elapsedMs) / HOUR
  const exponent = 1 + GAP_EXPONENT * gap
  const progressPower = exponent + 1
  const hours = elapsedHours < immunityHours
    ? immunityHours * (elapsedHours / immunityHours) ** progressPower / progressPower
    : immunityHours / progressPower + (elapsedHours - immunityHours)
  return Math.min(1, hours / SATURATION_HOURS)
}

function socialGap(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? clamp01(value) : null
}

export function immunityCurve(input: ImmunityCurveInput, parameters: ImmunityCurveParameters): ImmunityCurveResult {
  const immunityMs = parameters?.immunityMs
  if (typeof immunityMs !== 'number' || !Number.isFinite(immunityMs) || immunityMs <= 0) {
    throw new TypeError('immunityMs must be a positive finite number')
  }
  if (parameters.ceiling !== 'elapsed' && parameters.ceiling !== 'social') {
    throw new TypeError('Invalid immunity ceiling')
  }
  const record = input?.lastEnqueued
  const enqueuedAt = finiteTime(record?.at)
  if (parameters.ceiling === 'social') {
    const gap = socialGap(input?.socialGap)
    const minimumGap = typeof parameters.minimumGap === 'number' && Number.isFinite(parameters.minimumGap) ? parameters.minimumGap : 0.65
    if (gap == null) return blocked(null, minimumGap)
    if (enqueuedAt == null) {
      const ready = gap >= minimumGap
      return { ready, score: ready ? gap : null, value: gap, min: minimumGap, blockedReason: 'gap_below_threshold' }
    }
    const elapsedMs = Math.max(0, input.now - enqueuedAt)
    if (elapsedMs + SLACK_MS < immunityMs) {
      const progress = Math.min(1, elapsedMs / immunityMs) ** (2 + GAP_EXPONENT * triggerGap(record?.score))
      return blocked(gap * progress, minimumGap)
    }
    const ready = gap >= minimumGap
    return { ready, score: ready ? gap : null, value: gap, min: minimumGap, blockedReason: 'gap_below_threshold' }
  }
  if (enqueuedAt == null) return { ready: true, score: 1, value: 1, min: null, blockedReason: 'gap_below_threshold' }
  const elapsedMs = Math.max(0, input.now - enqueuedAt)
  const value = curveValue(elapsedMs, immunityMs, triggerGap(record?.score))
  const ready = elapsedMs + SLACK_MS >= immunityMs
  return { ready, score: ready ? value : null, value, min: null, blockedReason: 'gap_below_threshold' }
}
