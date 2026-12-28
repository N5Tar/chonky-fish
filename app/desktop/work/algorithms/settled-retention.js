export function isValidSettledRetentionDays(days, { disabledValue, minDays, maxDays }) {
  return Number.isInteger(days) && (days === disabledValue || (days >= minDays && days <= maxDays))
}

// The host writes UTC ISO timestamps. Reject malformed or normalized dates
// (e.g. February 30) before making an irreversible decision.
export function expiredSettlement(settledAt, days, nowMs, policy) {
  if (days === policy.disabledValue || !isValidSettledRetentionDays(days, policy) || typeof settledAt !== 'string') return false
  const time = Date.parse(settledAt)
  return Number.isFinite(time) && new Date(time).toISOString() === settledAt &&
    nowMs - time >= days * 86_400_000
}
