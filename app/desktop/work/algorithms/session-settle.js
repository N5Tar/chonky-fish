import { createHash } from 'node:crypto'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { isOpaqueRef, sessionFingerprint } from './companion-handoff.js'
import { isValidSettledRetentionDays, parseIsoTimestamp } from './settled-retention.js'

const DAY_MS = 86_400_000
const PREVIEW_ID_RE = /^sp_[a-f0-9]{24}$/
const TERMINAL_TURN_STATUSES = new Set(['completed', 'cancelled', 'failed'])
const RUNNING_TURN_STATUSES = new Set(['starting', 'running', 'cancelling'])
const SETTLE_SPEC = DESKTOP.work.companion.settle
const RETENTION_SPEC = DESKTOP.work.settledRetention

export const SETTLE_SIDE_EFFECTS_NOTE = `收尾沿用工作台 settled 机制：不删除数据，保留未发草稿；在到期物理清理前可在工作台侧栏「已收尾」→「恢复会话」恢复，但会清空未读、释放运行缓存，若关联工作树或脚本，会触发 stopOnSettle / runOnSettle。`

export const SETTLE_LIMITATIONS = Object.freeze([
  `仅处理本次显式传入的 sessionRefs（1~${SETTLE_SPEC.maxBatchSize} 个，不可重复），不会自动扫荡未列出的会话。`,
  '仅已结束（completed/cancelled/failed）且无待确认、无后台等待/任务/脚本、无排队的会话可收尾；运行、待确认、后台、排队、空会话及不明态均会拒绝。',
  `按最后活动超过 N 天规则（默认 ${SETTLE_SPEC.defaultInactiveDays} 天，范围 ${SETTLE_SPEC.minInactiveDays}~${SETTLE_SPEC.maxInactiveDays} 天）筛选的旧会话也必须满足全部安全准入。`,
  '必须先调用 work_session_settle_preview 只读预览，再在主人当次明确要求/确认后调用 work_session_settle 执行；上轮预览不可跨轮直接执行。',
  `收尾本身不删数据；但在工作台「收尾会话清理」到期前才可在侧栏「已收尾」→「恢复会话」恢复（默认满 ${RETENTION_SPEC.defaultDays} 天物理删除会话记录，填 ${RETENTION_SPEC.disabledValue} 关闭，请以当前实际设置为准）。`,
])

export function isPreviewId(value) {
  return typeof value === 'string' && PREVIEW_ID_RE.test(value)
}

export function normalizeSettleRule(rawRule, rawInactiveDays, settleSpec = DESKTOP.work.companion.settle) {
  if (rawRule === undefined && rawInactiveDays !== undefined) {
    return { ok: false, code: 'INVALID_ARGUMENTS', message: '指定 inactiveDays 时请明确将 rule 设为 inactive_days。' }
  }
  const rule = rawRule === undefined ? 'explicit_refs' : rawRule
  if (typeof rule !== 'string' || !settleSpec.rules.includes(rule)) {
    return { ok: false, code: 'INVALID_ARGUMENTS', message: '不支持的收尾规则，仅支持 explicit_refs 或 inactive_days。' }
  }
  if (rule === 'explicit_refs') {
    if (rawInactiveDays !== undefined) {
      return { ok: false, code: 'INVALID_ARGUMENTS', message: 'rule 为 explicit_refs 时不能传入 inactiveDays。' }
    }
    return { ok: true, rule, thresholdDays: null }
  }
  const thresholdDays = rawInactiveDays === undefined ? settleSpec.defaultInactiveDays : rawInactiveDays
  if (!Number.isInteger(thresholdDays) || thresholdDays < settleSpec.minInactiveDays || thresholdDays > settleSpec.maxInactiveDays) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      message: `inactiveDays 须为 ${settleSpec.minInactiveDays} 至 ${settleSpec.maxInactiveDays} 之间的整数。`,
    }
  }
  return { ok: true, rule, thresholdDays }
}

export function normalizeSessionRefs(rawRefs, settleSpec = DESKTOP.work.companion.settle) {
  if (!Array.isArray(rawRefs) || rawRefs.length < 1 || rawRefs.length > settleSpec.maxBatchSize) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      message: `sessionRefs 须为 1 至 ${settleSpec.maxBatchSize} 个会话引用组成的数组。`,
    }
  }
  const seen = new Set()
  for (const ref of rawRefs) {
    if (!isOpaqueRef(ref, 's_')) {
      return { ok: false, code: 'INVALID_REF', message: 'sessionRefs 包含无效会话引用，请先调用 work_session_list 获取。' }
    }
    if (seen.has(ref)) {
      return { ok: false, code: 'INVALID_ARGUMENTS', message: 'sessionRefs 不能包含重复的会话引用。' }
    }
    seen.add(ref)
  }
  return { ok: true, sessionRefs: [...rawRefs] }
}

export function computeLastActivityMs({ threadUpdatedAt, turnUpdatedAt, turnStartedAt }) {
  const candidates = [threadUpdatedAt, turnUpdatedAt, turnStartedAt]
  let latest = null
  for (const raw of candidates) {
    if (raw === null || raw === undefined) continue
    const ms = parseIsoTimestamp(raw)
    if (ms === null) return null
    if (latest === null || ms > latest) latest = ms
  }
  return latest
}

export function evaluateInactivity({ lastActivityMs, nowMs, thresholdDays }) {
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
  return {
    ok: elapsedMs > thresholdDays * DAY_MS,
    lastActivityAt: new Date(lastActivityMs).toISOString(),
    inactiveDays,
    reason: elapsedMs > thresholdDays * DAY_MS ? 'eligible' : 'too_recent',
  }
}

export function summarizeSettledRetention(days, retentionPolicy = DESKTOP.work.settledRetention) {
  if (!isValidSettledRetentionDays(days, retentionPolicy)) {
    return {
      enabled: null,
      days: null,
      disabledValue: retentionPolicy.disabledValue,
      deletesSessionAfterDays: null,
      warning: '无法确认工作台「收尾会话清理」设置，收尾后请回工作台核对保留天数。',
    }
  }
  if (days === retentionPolicy.disabledValue) {
    return {
      enabled: false,
      days: retentionPolicy.disabledValue,
      disabledValue: retentionPolicy.disabledValue,
      deletesSessionAfterDays: null,
      warning: `当前已关闭「收尾会话清理」；收尾不删除会话记录，在未重新开启自动清理前可在工作台侧栏「已收尾」→「恢复会话」恢复（若日后重新开启且满保留天数，仍会物理删除）。`,
    }
  }
  return {
    enabled: true,
    days,
    disabledValue: retentionPolicy.disabledValue,
    deletesSessionAfterDays: days,
    warning: `注意：工作台当前开启了「收尾会话清理」（${days} 天，默认 ${retentionPolicy.defaultDays} 天，填 ${retentionPolicy.disabledValue} 关闭）。收尾本身不删数据，在到期清理前可在工作台侧栏「已收尾」→「恢复会话」恢复；但从收尾时间（settledAt）起满 ${days} 天后，定时任务会永久物理删除会话记录（保留项目文件及 Git 工作树）。如需保留，请在清理前调整保留天数或填 ${retentionPolicy.disabledValue} 关闭。`,
  }
}

export function settlePreviewItemFingerprint(row, stats) {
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

export function deriveSettleExecutionKey({ origin }) {
  const item = origin.itemId || '1'
  const digest = createHash('sha256')
    .update(JSON.stringify(['companion-settle-v1', origin.sessionId, origin.epoch, origin.messageId, item]))
    .digest('hex')
    .slice(0, 32)
  return 'cfs-' + digest
}

export function deriveSettleRequestHash({ previewId, sessionRefs, rule, thresholdDays }) {
  return createHash('sha256')
    .update(JSON.stringify([previewId, sessionRefs, rule, thresholdDays ?? null]))
    .digest('hex')
}

export function evaluateSettleAdmission({ row, stats, rule, thresholdDays = null, nowMs }) {
  if (!row) {
    return {
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_NOT_FOUND',
      message: '会话不存在或已变更。',
      status: 'unknown',
      lastActivityAt: null,
      inactiveDays: null,
    }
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
  const base = {
    status: stats?.status || 'unknown',
    lastActivityAt,
    inactiveDays,
  }

  if (!row.turnId || !row.turnRowId) {
    return {
      ...base,
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_EMPTY',
      message: '空会话或尚未形成有效轮次记录，保守拒绝收尾。',
    }
  }
  if ((stats?.pendingCount || 0) > 0 || row.turnStatus === 'waiting' || activeStatuses.includes('waiting')) {
    return {
      ...base,
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_WAITING_CONFIRMATION',
      message: '会话有待主人处理的确认项或提问，拒绝收尾。',
    }
  }
  if (RUNNING_TURN_STATUSES.has(row.turnStatus) || activeStatuses.some(st => RUNNING_TURN_STATUSES.has(st))) {
    return {
      ...base,
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_RUNNING',
      message: '会话仍在运行或正在停止，拒绝收尾。',
    }
  }
  if (
    stats?.backgroundWaiting === true ||
    (stats?.backgroundCount || 0) > 0 ||
    stats?.backgroundStopping === true ||
    (stats?.runningJobsCount || 0) > 0 ||
    row.turnStatus === 'background' ||
    activeStatuses.includes('background')
  ) {
    return {
      ...base,
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_BACKGROUND_ACTIVE',
      message: '会话仍有后台任务、后台等待或运行中脚本，拒绝收尾。',
    }
  }
  if ((stats?.queuedCount || 0) > 0 || (stats?.steeringCount || 0) > 0) {
    return {
      ...base,
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_QUEUED_FOLLOWUPS',
      message: '会话仍有排队或投递中的后续消息，拒绝收尾。',
    }
  }
  if ((stats?.heldCount || 0) > 0 || (stats?.unconfirmedCount || 0) > 0) {
    return {
      ...base,
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_FOLLOWUP_UNCERTAIN',
      message: '会话有挂起或未确认送达的后续消息，保守拒绝收尾，请回工作台处理。',
    }
  }
  if (!TERMINAL_TURN_STATUSES.has(row.turnStatus)) {
    return {
      ...base,
      eligible: false,
      alreadySettled: false,
      outcome: 'rejected',
      code: 'SESSION_UNKNOWN_STATE',
      message: '会话当前状态未知或非已结束状态，保守拒绝收尾。',
    }
  }
  if (row.settledAt !== null) {
    return {
      ...base,
      eligible: false,
      alreadySettled: true,
      outcome: 'already_settled',
      code: 'ALREADY_SETTLED',
      message: '会话已处于收尾状态，无需重复收尾（幂等无变更）。',
      settledAt: row.settledAt,
    }
  }
  if (rule === 'inactive_days') {
    const check = evaluateInactivity({ lastActivityMs, nowMs, thresholdDays })
    if (!check.ok) {
      if (check.reason === 'unknown_activity_time') {
        return {
          ...base,
          eligible: false,
          alreadySettled: false,
          outcome: 'rejected',
          code: 'SESSION_UNKNOWN_STATE',
          message: '无法核实会话最后活动时间或时间异常，保守拒绝收尾。',
        }
      }
      return {
        ...base,
        lastActivityAt: check.lastActivityAt,
        inactiveDays: check.inactiveDays,
        eligible: false,
        alreadySettled: false,
        outcome: 'rejected',
        code: 'SESSION_TOO_RECENT',
        message: `会话最后活动未超过 ${thresholdDays} 天（当前约 ${check.inactiveDays} 天），拒绝收尾。`,
      }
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
