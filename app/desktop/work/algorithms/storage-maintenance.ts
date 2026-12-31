/**
 * Pure compaction eligibility calculation for offline workbench SQLite maintenance.
 * Policy thresholds are injected from `core/contracts/spec.ts` (`DESKTOP.work.maintenance`).
 */

export type CompactionReason =
  | 'eligible'
  | 'no_free_pages'
  | 'below_min_freelist_bytes'
  | 'below_min_freelist_ratio'
  | 'insufficient_disk_space'

export interface CompactionPolicy {
  readonly minFreelistBytes: number
  readonly minFreelistRatio: number
  readonly diskHeadroomMultiplier: number
  readonly diskReserveBytes: number
  readonly busyTimeoutMs: number
}

export interface CompactionPlanInput {
  readonly fileBytes: number
  readonly pageSize: number
  readonly pageCount: number
  readonly freelistCount: number
  readonly freeDiskBytes: number | null
  readonly policy: CompactionPolicy
}

export interface CompactionPlan {
  readonly shouldCompact: boolean
  readonly reason: CompactionReason
  readonly fileBytes: number
  readonly pageSize: number
  readonly pageCount: number
  readonly freelistCount: number
  readonly freelistBytes: number
  readonly usedBytes: number
  readonly freelistRatio: number
  readonly freeDiskBytes: number | null
  readonly requiredDiskBytes: number | null
}

function assertSafeNonNegativeInt(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} 必须是非负安全整数。`)
  }
}

export function evaluateCompactionPlan({ fileBytes, pageSize, pageCount, freelistCount, freeDiskBytes, policy }: CompactionPlanInput): CompactionPlan {
  if (!policy || typeof policy !== 'object') throw new TypeError('维护策略必须是对象。')
  assertSafeNonNegativeInt(policy.minFreelistBytes, 'minFreelistBytes')
  assertSafeNonNegativeInt(policy.diskReserveBytes, 'diskReserveBytes')
  assertSafeNonNegativeInt(policy.busyTimeoutMs, 'busyTimeoutMs')
  if (typeof policy.minFreelistRatio !== 'number' || !Number.isFinite(policy.minFreelistRatio) ||
      policy.minFreelistRatio < 0 || policy.minFreelistRatio > 1) {
    throw new RangeError('minFreelistRatio 必须是 0 到 1 之间的有限数值。')
  }
  if (typeof policy.diskHeadroomMultiplier !== 'number' || !Number.isFinite(policy.diskHeadroomMultiplier) ||
      policy.diskHeadroomMultiplier < 1) {
    throw new RangeError('diskHeadroomMultiplier 必须是大于等于 1 的有限数值。')
  }
  assertSafeNonNegativeInt(fileBytes, 'fileBytes')
  assertSafeNonNegativeInt(pageSize, 'pageSize')
  assertSafeNonNegativeInt(pageCount, 'pageCount')
  assertSafeNonNegativeInt(freelistCount, 'freelistCount')
  if (pageSize <= 0) throw new RangeError('pageSize 必须大于 0。')
  if (freelistCount > pageCount) throw new RangeError('freelistCount 不能大于 pageCount。')
  if (freeDiskBytes !== null && (!Number.isSafeInteger(freeDiskBytes) || freeDiskBytes < 0)) {
    throw new RangeError('freeDiskBytes 必须是非负安全整数或 null。')
  }

  const freelistBytes = freelistCount * pageSize
  const usedBytes = (pageCount - freelistCount) * pageSize
  if (!Number.isSafeInteger(freelistBytes) || !Number.isSafeInteger(usedBytes)) {
    throw new RangeError('数据库页字节数超出安全整数范围。')
  }
  const freelistRatio = pageCount > 0 ? freelistCount / pageCount : 0
  const rawRequired = Math.ceil(fileBytes * policy.diskHeadroomMultiplier + policy.diskReserveBytes)
  const requiredDiskBytes = Number.isSafeInteger(rawRequired) ? rawRequired : null
  const hasEnoughDisk = freeDiskBytes !== null && requiredDiskBytes !== null && freeDiskBytes >= requiredDiskBytes

  let reason: CompactionReason = 'eligible'
  if (pageCount === 0 || freelistCount === 0) reason = 'no_free_pages'
  else if (freelistBytes < policy.minFreelistBytes) reason = 'below_min_freelist_bytes'
  else if (freelistRatio < policy.minFreelistRatio) reason = 'below_min_freelist_ratio'
  else if (!hasEnoughDisk) reason = 'insufficient_disk_space'

  return {
    shouldCompact: reason === 'eligible',
    reason,
    fileBytes,
    pageSize,
    pageCount,
    freelistCount,
    freelistBytes,
    usedBytes,
    freelistRatio,
    freeDiskBytes,
    requiredDiskBytes,
  }
}
