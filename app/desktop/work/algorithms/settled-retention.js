export function isValidSettledRetentionDays(days, { disabledValue, minDays, maxDays }) {
  return Number.isInteger(days) && (days === disabledValue || (days >= minDays && days <= maxDays))
}

// The host writes UTC ISO timestamps. Reject malformed or normalized dates
// (e.g. February 30) before making an irreversible decision.
export function parseIsoTimestamp(value) {
  if (typeof value !== 'string') return null
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : null
}

export function expiredSettlement(settledAt, days, nowMs, policy) {
  if (days === policy.disabledValue || !isValidSettledRetentionDays(days, policy)) return false
  const time = parseIsoTimestamp(settledAt)
  return time !== null && nowMs - time >= days * 86_400_000
}
