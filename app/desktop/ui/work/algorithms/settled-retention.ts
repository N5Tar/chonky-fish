import { isValidSettledRetentionDays, type SettledRetentionPolicy } from '../../../work/algorithms/settled-retention.ts'

export interface SettledRetentionUiPolicy extends SettledRetentionPolicy {
  readonly defaultDays: number
}

export type SettledRetentionParseResult =
  | { readonly ok: true; readonly days: number }
  | { readonly ok: false; readonly code: 'empty' | 'invalid' }
  | { readonly ok: false; readonly code: 'range'; readonly min: number; readonly max: number }

const DIGITS_RE = /^\d+$/

export function normalizeSettledRetentionDays(value: unknown, policy: SettledRetentionUiPolicy): number {
  return isValidSettledRetentionDays(value, policy) ? value : policy.defaultDays
}

export function parseSettledRetentionDaysInput(raw: unknown, policy: SettledRetentionPolicy): SettledRetentionParseResult {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return { ok: false, code: 'invalid' }
    return isValidSettledRetentionDays(raw, policy)
      ? { ok: true, days: raw }
      : { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays }
  }
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return { ok: false, code: 'empty' }
  if (!DIGITS_RE.test(text)) return { ok: false, code: 'invalid' }
  const days = Number(text)
  return Number.isSafeInteger(days) && isValidSettledRetentionDays(days, policy)
    ? { ok: true, days }
    : { ok: false, code: 'range', min: policy.minDays, max: policy.maxDays }
}
