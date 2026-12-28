import { isValidSettledRetentionDays } from '../../../work/algorithms/settled-retention.js'

export function normalizeSettledRetentionDays(value, policy) {
  return isValidSettledRetentionDays(value, policy) ? value : policy.defaultDays
}

export function parseSettledRetentionDaysInput(raw, policy) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return { ok: false, code: 'invalid' }
    if (isValidSettledRetentionDays(raw, policy)) return { ok: true, days: raw }
    return { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays }
  }
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return { ok: false, code: 'empty' }
  if (!/^\d+$/.test(text)) return { ok: false, code: 'invalid' }
  const days = Number(text)
  if (!Number.isSafeInteger(days)) return { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays }
  if (isValidSettledRetentionDays(days, policy)) return { ok: true, days }
  return { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays }
}
