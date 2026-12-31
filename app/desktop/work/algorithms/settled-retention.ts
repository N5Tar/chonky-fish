export interface SettledRetentionPolicy {
  readonly disabledValue: number
  readonly minDays: number
  readonly maxDays: number
}

const DAY_MS = 86_400_000
const MIN_ISO_LENGTH = 24

export function isValidSettledRetentionDays(days: unknown, { disabledValue, minDays, maxDays }: SettledRetentionPolicy): days is number {
  return typeof days === 'number' && Number.isInteger(days) && (days === disabledValue || (days >= minDays && days <= maxDays))
}

// The host writes UTC ISO timestamps. Reject malformed or normalized dates
// (e.g. February 30) before making an irreversible decision.
export function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value.length < MIN_ISO_LENGTH) return null
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : null
}

export function expiredSettlement(settledAt: unknown, days: unknown, nowMs: number, policy: SettledRetentionPolicy): boolean {
  if (days === policy.disabledValue || !isValidSettledRetentionDays(days, policy)) return false
  const time = parseIsoTimestamp(settledAt)
  return time !== null && nowMs - time >= days * DAY_MS
}
