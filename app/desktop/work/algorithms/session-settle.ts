import { createHash } from 'node:crypto'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import {
  isOpaqueRef,
  sessionFingerprint,
  type DerivedSessionStatus,
  type RequiredMessageOrigin,
  type SessionFingerprintInput,
  type ValidationFailure,
} from './companion-handoff.ts'
import { isValidSettledRetentionDays, parseIsoTimestamp } from './settled-retention.ts'

export type SettleRule = (typeof DESKTOP.work.companion.settle.rules)[number]
export type SettleOutcome = 'eligible' | 'already_settled' | 'rejected'
export type SettleAdmissionCode =
  | 'SESSION_NOT_FOUND'
  | 'SESSION_EMPTY'
  | 'SESSION_WAITING_CONFIRMATION'
  | 'SESSION_RUNNING'
  | 'SESSION_BACKGROUND_ACTIVE'
  | 'SESSION_QUEUED_FOLLOWUPS'
  | 'SESSION_FOLLOWUP_UNCERTAIN'
  | 'SESSION_UNKNOWN_STATE'
  | 'SESSION_TOO_RECENT'
  | 'ALREADY_SETTLED'
  | 'ELIGIBLE'

export interface SettleSpecLimits {
  readonly defaultInactiveDays: number
  readonly minInactiveDays: number
  readonly maxInactiveDays: number
  readonly maxBatchSize: number
  readonly rules: readonly string[]
}

export interface RetentionPolicy {
  readonly defaultDays: number
  readonly disabledValue: number
  readonly minDays: number
  readonly maxDays: number
}

export type SettleRuleValidation =
  | { readonly ok: true; readonly rule: 'explicit_refs'; readonly thresholdDays: null }
  | { readonly ok: true; readonly rule: 'inactive_days'; readonly thresholdDays: number }
  | ValidationFailure<'INVALID_ARGUMENTS'>

export type SessionRefsValidation =
  | { readonly ok: true; readonly sessionRefs: string[] }
  | ValidationFailure<'INVALID_ARGUMENTS' | 'INVALID_REF'>

export interface ActivityTimestamps {
  readonly threadUpdatedAt?: string | null
  readonly turnUpdatedAt?: string | null
  readonly turnStartedAt?: string | null
}

export type InactivityResult =
  | {
      readonly ok: true
      readonly lastActivityAt: string
      readonly inactiveDays: number
      readonly reason: 'eligible'
    }
  | {
      readonly ok: false
      readonly lastActivityAt: string | null
      readonly inactiveDays: number | null
      readonly reason: 'unknown_activity_time'
    }
  | {
      readonly ok: false
      readonly lastActivityAt: string
      readonly inactiveDays: number
      readonly reason: 'too_recent'
    }

export interface SettledRetentionSummary {
  readonly enabled: boolean | null
  readonly days: number | null
  readonly disabledValue: number
  readonly deletesSessionAfterDays: number | null
  readonly warning: string
}

export interface SettleStatsInput {
  readonly status?: DerivedSessionStatus
  readonly pendingCount?: number
  readonly backgroundWaiting?: boolean
  readonly backgroundCount?: number
  readonly backgroundStopping?: boolean
  readonly runningJobsCount?: number
  readonly queuedCount?: number
  readonly steeringCount?: number
  readonly heldCount?: number
  readonly unconfirmedCount?: number
  readonly activeTurnStatuses?: readonly string[]
}

export interface SettleRowInput extends SessionFingerprintInput {
  readonly turnId?: string | null
  readonly turnRowId?: string | null
  readonly turnStatus: string
  readonly updatedAt?: string | null
  readonly turnUpdatedAt?: string | null
  readonly turnStartedAt?: string | null
}

export interface SettleAdmissionMeta {
  readonly status: DerivedSessionStatus
  readonly lastActivityAt: string | null
  readonly inactiveDays: number | null
}

export type SettleAdmissionResult =
  | (SettleAdmissionMeta & {
      readonly eligible: true
      readonly alreadySettled: false
      readonly outcome: 'eligible'
      readonly code: 'ELIGIBLE'
      readonly message: string
    })
  | (SettleAdmissionMeta & {
      readonly eligible: false
      readonly alreadySettled: true
      readonly outcome: 'already_settled'
      readonly code: 'ALREADY_SETTLED'
      readonly message: string
      readonly settledAt: string
    })
  | (SettleAdmissionMeta & {
      readonly eligible: false
      readonly alreadySettled: false
      readonly outcome: 'rejected'
      readonly code: Exclude<SettleAdmissionCode, 'ELIGIBLE' | 'ALREADY_SETTLED'>
      readonly message: string
    })

const DAY_MS = 86_400_000
const PREVIEW_ID_RE = /^sp_[a-f0-9]{24}$/
const TERMINAL_TURN_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed'])
const RUNNING_TURN_STATUSES: ReadonlySet<string> = new Set(['starting', 'running', 'cancelling'])
const SETTLE_SPEC = DESKTOP.work.companion.settle
const RETENTION_SPEC = DESKTOP.work.settledRetention

export const ALREADY_SETTLED_MSG = '会话已处于收尾状态，无需重复收尾（幂等无变更）。'
export const SETTLE_SIDE_EFFECTS_NOTE = `收尾沿用工作台 settled 机制：不删除数据，保留未发草稿；在到期物理清理前可在工作台侧栏「已收尾」→「恢复会话」恢复，但会清空未读、释放运行缓存，若关联工作树或脚本，会触发 stopOnSettle / runOnSettle。`

export const SETTLE_LIMITATIONS = Object.freeze([
  `仅处理本次显式传入的 sessionRefs（1~${SETTLE_SPEC.maxBatchSize} 个，不可重复），不会自动扫荡未列出的会话。`,
  '仅已结束（completed/cancelled/failed）且无待确认、无后台等待/任务/脚本、无排队的会话可收尾；运行、待确认、后台、排队、空会话及不明态均会拒绝。',
  `按最后活动超过 N 天规则（默认 ${SETTLE_SPEC.defaultInactiveDays} 天，范围 ${SETTLE_SPEC.minInactiveDays}~${SETTLE_SPEC.maxInactiveDays} 天）筛选的旧会话也必须满足全部安全准入。`,
  '必须先调用 work_session_settle_preview 只读预览，再在主人当次明确要求/确认后调用 work_session_settle 执行；上轮预览不可跨轮直接执行。',
  `收尾本身不删数据；但在工作台「收尾会话清理」到期前才可在侧栏「已收尾」→「恢复会话」恢复（默认满 ${RETENTION_SPEC.defaultDays} 天物理删除会话记录，填 ${RETENTION_SPEC.disabledValue} 关闭，请以当前实际设置为准）。`,
])

export function isPreviewId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 27 && PREVIEW_ID_RE.test(value)
}

function fail<C extends string>(code: C, message: string): ValidationFailure<C> {
  return { ok: false, code, message }
}

export function normalizeSettleRule(
  rawRule: unknown,
  rawInactiveDays: unknown,
  settleSpec: SettleSpecLimits = DESKTOP.work.companion.settle,
): SettleRuleValidation {
  if (rawRule === undefined && rawInactiveDays !== undefined) {
    return fail('INVALID_ARGUMENTS', '指定 inactiveDays 时请明确将 rule 设为 inactive_days。')
  }
  const rule = rawRule === undefined ? 'explicit_refs' : rawRule
  if (typeof rule !== 'string' || !settleSpec.rules.includes(rule)) {
    return fail('INVALID_ARGUMENTS', '不支持的收尾规则，仅支持 explicit_refs 或 inactive_days。')
  }
  if (rule === 'explicit_refs') {
    if (rawInactiveDays !== undefined) {
      return fail('INVALID_ARGUMENTS', 'rule 为 explicit_refs 时不能传入 inactiveDays。')
    }
    return { ok: true, rule, thresholdDays: null }
  }
  const thresholdDays = rawInactiveDays === undefined ? settleSpec.defaultInactiveDays : rawInactiveDays
  if (typeof thresholdDays !== 'number' || !Number.isInteger(thresholdDays) ||
      thresholdDays < settleSpec.minInactiveDays || thresholdDays > settleSpec.maxInactiveDays) {
    return fail('INVALID_ARGUMENTS', `inactiveDays 须为 ${settleSpec.minInactiveDays} 至 ${settleSpec.maxInactiveDays} 之间的整数。`)
  }
  return { ok: true, rule: 'inactive_days', thresholdDays }
}

export function normalizeSessionRefs(
  rawRefs: unknown,
  settleSpec: Pick<SettleSpecLimits, 'maxBatchSize'> = DESKTOP.work.companion.settle,
): SessionRefsValidation {
  if (!Array.isArray(rawRefs) || rawRefs.length < 1 || rawRefs.length > settleSpec.maxBatchSize) {
    return fail('INVALID_ARGUMENTS', `sessionRefs 须为 1 至 ${settleSpec.maxBatchSize} 个会话引用组成的数组。`)
  }
  const seen = new Set<string>()
  const refs = new Array<string>(rawRefs.length)
  for (let i = 0; i < rawRefs.length; i++) {
    const ref: unknown = rawRefs[i]
    if (!isOpaqueRef(ref, 's_')) {
      return fail('INVALID_REF', 'sessionRefs 包含无效会话引用，请先调用 work_session_list 获取。')
    }
    if (seen.has(ref)) {
      return fail('INVALID_ARGUMENTS', 'sessionRefs 不能包含重复的会话引用。')
    }
    seen.add(ref)
    refs[i] = ref
  }
  return { ok: true, sessionRefs: refs }
}

export function computeLastActivityMs({ threadUpdatedAt, turnUpdatedAt, turnStartedAt }: ActivityTimestamps): number | null {
  let latest: number | null = null
  let seen1: string | null | undefined
  let seen2: string | null | undefined
  for (const raw of [threadUpdatedAt, turnUpdatedAt, turnStartedAt]) {
    if (raw === null || raw === undefined || raw === seen1 || raw === seen2) continue
    const ms = parseIsoTimestamp(raw)
    if (ms === null) return null
    if (seen1 === undefined) seen1 = raw
    else seen2 = raw
    if (latest === null || ms > latest) latest = ms
  }
  return latest
}

export function evaluateInactivity({
  lastActivityMs,
  nowMs,
  thresholdDays,
}: {
  readonly lastActivityMs: number | null
  readonly nowMs: number
  readonly thresholdDays: number
}): InactivityResult {
  if (lastActivityMs === null || !Number.isFinite(nowMs) || lastActivityMs > nowMs) {
    return {
      ok: false,
      lastActivityAt: lastActivityMs !== null ? new Date(lastActivityMs).toISOString() : null,
      inactiveDays: null,
      reason: 'unknown_activity_time',
    }
  }
  const elapsedMs = nowMs - lastActivityMs
  const inactiveDays = Math.floor(elapsedMs / DAY_MS)
  const lastActivityAt = new Date(lastActivityMs).toISOString()
  return elapsedMs > thresholdDays * DAY_MS
    ? { ok: true, lastActivityAt, inactiveDays, reason: 'eligible' }
    : { ok: false, lastActivityAt, inactiveDays, reason: 'too_recent' }
}

export function summarizeSettledRetention(
  days: unknown,
  retentionPolicy: RetentionPolicy = DESKTOP.work.settledRetention,
): SettledRetentionSummary {
  const summary = (
    enabled: boolean | null,
    value: number | null,
    deletesSessionAfterDays: number | null,
    warning: string,
  ): SettledRetentionSummary => ({
    enabled,
    days: value,
    disabledValue: retentionPolicy.disabledValue,
    deletesSessionAfterDays,
    warning,
  })
  if (typeof days !== 'number' || !isValidSettledRetentionDays(days, retentionPolicy)) {
    return summary(null, null, null, '无法确认工作台「收尾会话清理」设置，收尾后请回工作台核对保留天数。')
  }
  if (days === retentionPolicy.disabledValue) {
    return summary(
      false,
      retentionPolicy.disabledValue,
      null,
      `当前已关闭「收尾会话清理」；收尾不删除会话记录，在未重新开启自动清理前可在工作台侧栏「已收尾」→「恢复会话」恢复（若日后重新开启且满保留天数，仍会物理删除）。`,
    )
  }
  return summary(
    true,
    days,
    days,
    `注意：工作台当前开启了「收尾会话清理」（${days} 天，默认 ${retentionPolicy.defaultDays} 天，填 ${retentionPolicy.disabledValue} 关闭）。收尾本身不删数据，在到期清理前可在工作台侧栏「已收尾」→「恢复会话」恢复；但从收尾时间（settledAt）起满 ${days} 天后，定时任务会永久物理删除会话记录（保留项目文件及 Git 工作树）。如需保留，请在清理前调整保留天数或填 ${retentionPolicy.disabledValue} 关闭。`,
  )
}

export function settlePreviewItemFingerprint(row: SettleRowInput, stats: SettleStatsInput): string {
  return JSON.stringify([
    sessionFingerprint(row),
    row.turnId || '',
    row.turnRowId || '',
    row.turnStatus || '',
    row.updatedAt || '',
    row.turnUpdatedAt || '',
    row.turnStartedAt || '',
    stats.pendingCount || 0,
    Boolean(stats.backgroundWaiting),
    stats.backgroundCount || 0,
    Boolean(stats.backgroundStopping),
    stats.runningJobsCount || 0,
    stats.queuedCount || 0,
    stats.steeringCount || 0,
    stats.heldCount || 0,
    stats.unconfirmedCount || 0,
    stats.activeTurnStatuses || [],
  ])
}

export function deriveSettleExecutionKey({ origin }: { readonly origin: RequiredMessageOrigin }): string {
  const item = origin.itemId || '1'
  const digest = createHash('sha256')
    .update(JSON.stringify(['companion-settle-v1', origin.sessionId, origin.epoch, origin.messageId, item]))
    .digest('hex')
    .slice(0, 32)
  return 'cfs-' + digest
}

export function deriveSettleRequestHash({
  previewId,
  sessionRefs,
  rule,
  thresholdDays,
}: {
  readonly previewId: string
  readonly sessionRefs: readonly string[]
  readonly rule: SettleRule
  readonly thresholdDays: number | null
}): string {
  return createHash('sha256')
    .update(JSON.stringify([previewId, sessionRefs, rule, thresholdDays ?? null]))
    .digest('hex')
}

export function evaluateSettleAdmission({
  row,
  stats,
  rule,
  thresholdDays = null,
  nowMs,
}: {
  readonly row: SettleRowInput | null | undefined
  readonly stats?: SettleStatsInput | null
  readonly rule: SettleRule
  readonly thresholdDays?: number | null
  readonly nowMs: number
}): SettleAdmissionResult {
  const rejectWith = (
    meta: SettleAdmissionMeta,
    code: Exclude<SettleAdmissionCode, 'ELIGIBLE' | 'ALREADY_SETTLED'>,
    message: string,
  ): SettleAdmissionResult => ({
    ...meta,
    eligible: false,
    alreadySettled: false,
    outcome: 'rejected',
    code,
    message,
  })
  if (!row) {
    return rejectWith(
      { status: 'unknown', lastActivityAt: null, inactiveDays: null },
      'SESSION_NOT_FOUND',
      '会话不存在或已变更。',
    )
  }
  const activeStatuses = Array.isArray(stats?.activeTurnStatuses) ? stats.activeTurnStatuses : []
  const lastActivityMs = computeLastActivityMs({
    threadUpdatedAt: row.updatedAt,
    turnUpdatedAt: row.turnUpdatedAt,
    turnStartedAt: row.turnStartedAt,
  })
  const lastActivityAt = lastActivityMs !== null ? new Date(lastActivityMs).toISOString() : null
  const inactiveDays = lastActivityMs !== null && Number.isFinite(nowMs) && lastActivityMs <= nowMs
    ? Math.floor((nowMs - lastActivityMs) / DAY_MS)
    : null
  const base: SettleAdmissionMeta = {
    status: stats?.status || 'unknown',
    lastActivityAt,
    inactiveDays,
  }
  const reject = (
    code: Exclude<SettleAdmissionCode, 'ELIGIBLE' | 'ALREADY_SETTLED'>,
    message: string,
    meta: SettleAdmissionMeta = base,
  ) => rejectWith(meta, code, message)

  if (!row.turnId || !row.turnRowId) {
    return reject('SESSION_EMPTY', '空会话或尚未形成有效轮次记录，保守拒绝收尾。')
  }
  if ((stats?.pendingCount || 0) > 0 || row.turnStatus === 'waiting' || activeStatuses.includes('waiting')) {
    return reject('SESSION_WAITING_CONFIRMATION', '会话有待主人处理的确认项或提问，拒绝收尾。')
  }
  if (RUNNING_TURN_STATUSES.has(row.turnStatus) || activeStatuses.some(st => RUNNING_TURN_STATUSES.has(st))) {
    return reject('SESSION_RUNNING', '会话仍在运行或正在停止，拒绝收尾。')
  }
  if (
    stats?.backgroundWaiting === true ||
    (stats?.backgroundCount || 0) > 0 ||
    stats?.backgroundStopping === true ||
    (stats?.runningJobsCount || 0) > 0 ||
    row.turnStatus === 'background' ||
    activeStatuses.includes('background')
  ) {
    return reject('SESSION_BACKGROUND_ACTIVE', '会话仍有后台任务、后台等待或运行中脚本，拒绝收尾。')
  }
  if ((stats?.queuedCount || 0) > 0 || (stats?.steeringCount || 0) > 0) {
    return reject('SESSION_QUEUED_FOLLOWUPS', '会话仍有排队或投递中的后续消息，拒绝收尾。')
  }
  if ((stats?.heldCount || 0) > 0 || (stats?.unconfirmedCount || 0) > 0) {
    return reject('SESSION_FOLLOWUP_UNCERTAIN', '会话有挂起或未确认送达的后续消息，保守拒绝收尾，请回工作台处理。')
  }
  if (!TERMINAL_TURN_STATUSES.has(row.turnStatus)) {
    return reject('SESSION_UNKNOWN_STATE', '会话当前状态未知或非已结束状态，保守拒绝收尾。')
  }
  if (row.settledAt !== null && row.settledAt !== undefined) {
    return {
      ...base,
      eligible: false,
      alreadySettled: true,
      outcome: 'already_settled',
      code: 'ALREADY_SETTLED',
      message: ALREADY_SETTLED_MSG,
      settledAt: row.settledAt,
    }
  }
  if (rule === 'inactive_days') {
    if (lastActivityMs === null || !Number.isFinite(nowMs) || lastActivityMs > nowMs) {
      return reject('SESSION_UNKNOWN_STATE', '无法核实会话最后活动时间或时间异常，保守拒绝收尾。')
    }
    const days = thresholdDays ?? 0
    if (nowMs - lastActivityMs <= days * DAY_MS) {
      return reject(
        'SESSION_TOO_RECENT',
        `会话最后活动未超过 ${thresholdDays} 天（当前约 ${inactiveDays} 天），拒绝收尾。`,
      )
    }
  }
  return {
    ...base,
    eligible: true,
    alreadySettled: false,
    outcome: 'eligible',
    code: 'ELIGIBLE',
    message: '符合收尾条件（已结束且无待确认、无后台任务、无排队消息）。',
  }
}
