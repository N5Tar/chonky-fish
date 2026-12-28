import { createHmac } from 'node:crypto'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { isPlainObject, isSafeIdentifier, mergeVisibleMessages, selectTurnReplies } from './companion-handoff.js'

const REPORT_REF_RE = /^rr_[a-f0-9]{24}$/
const REPORT_KEY_RE = /^[a-z]{2}_[a-f0-9]{24}$/
const HELD_REASONS = new Set([
  'preceding_turn_failed',
  'preceding_turn_cancelled',
  'preceding_turn_unknown',
  'waiting_edit',
  'advance_failed',
])
const FAILED_REASONS = new Set([
  'turn_failed',
  'wake_failed',
  'background_disconnected',
  'turn_unknown',
])

export function isReportEligibleSource(source) {
  return source === 'companion'
}

export function normalizeTurnSource(source) {
  return source === 'companion' ? 'companion' : 'workbench'
}

export function deriveBackgroundWakeSource(resultTasks) {
  if (!Array.isArray(resultTasks) || !resultTasks.length) return 'workbench'
  return resultTasks.every(task => task && task.source === 'companion') ? 'companion' : 'workbench'
}

export function deriveContinuationDisposition({ status, backgroundWaiting = false, continued = false, nextSource = null }) {
  if (status === 'cancelled') return null
  if (status === 'completed') {
    if (backgroundWaiting) return null
    if (continued && nextSource === 'companion') return null
    return 'completed'
  }
  if (status === 'failed') return 'failed'
  if (status === 'unknown') return 'unknown'
  return null
}

export function deriveOpaqueReportKey(secret, prefix, id) {
  const digest = createHmac('sha256', secret)
    .update(JSON.stringify([prefix, String(id ?? '')]))
    .digest('hex')
    .slice(0, 24)
  return `${prefix}_${digest}`
}

export function isReportRef(value) {
  return typeof value === 'string' && REPORT_REF_RE.test(value)
}

export function isOpaqueReportKey(value, prefix) {
  return typeof value === 'string' && REPORT_KEY_RE.test(value) && value.startsWith(`${prefix}_`)
}

export function normalizeHeldReason(reason) {
  return HELD_REASONS.has(reason) ? reason : 'preceding_turn_failed'
}

export function normalizeFailedReason(reason) {
  return FAILED_REASONS.has(reason) ? reason : 'turn_failed'
}

export function validateReportReadEnvelope(frame, limits = DESKTOP.work.companion) {
  if (!isPlainObject(frame)) return { ok: false, code: 'INVALID_REQUEST', message: '汇报读取请求格式无效。' }
  const allowed = new Set(['type', 'requestId', 'reportRef'])
  if (Object.keys(frame).some(key => !allowed.has(key))) {
    return { ok: false, code: 'INVALID_REQUEST', message: '汇报读取请求包含未允许字段。' }
  }
  if (!isSafeIdentifier(frame.requestId, DESKTOP.work.maxRequestIdChars)) {
    return { ok: false, code: 'INVALID_REQUEST', message: '汇报读取请求标识无效。' }
  }
  if (!isReportRef(frame.reportRef)) {
    return { ok: false, code: 'INVALID_REF', message: '汇报引用无效。' }
  }
  if (Buffer.byteLength(JSON.stringify(frame)) > limits.maxReportEventBytes) {
    return { ok: false, code: 'FRAME_TOO_LARGE', message: '汇报读取请求过大。' }
  }
  return { ok: true, requestId: frame.requestId, reportRef: frame.reportRef }
}

export function buildReportEventFrame({ reportRef, sessionKey, turnKey, itemKey, eventKind, version }, limits = DESKTOP.work.companion) {
  if (!isReportRef(reportRef)) return null
  if (!isOpaqueReportKey(sessionKey, 'sk')) return null
  if (!isOpaqueReportKey(turnKey, 'tk')) return null
  if (!isOpaqueReportKey(itemKey, 'ik')) return null
  if (typeof eventKind !== 'string' || !limits.reportEventKinds.includes(eventKind)) return null
  if (!Number.isSafeInteger(version) || version < 1) return null
  const frame = {
    type: 'companionReportEvent',
    reportRef,
    sessionKey,
    turnKey,
    itemKey,
    eventKind,
    version,
  }
  if (Buffer.byteLength(JSON.stringify(frame)) > limits.maxReportEventBytes) return null
  return frame
}

export function extractReportReply({ assistantRows = [], redact, maxChars = DESKTOP.work.companion.maxReportReplyChars }) {
  const merged = mergeVisibleMessages(assistantRows)
  const chosen = selectTurnReplies(merged)
  if (!chosen.hasFinalReply) {
    return { hasFinalReply: false, replyText: '', replyTruncated: false }
  }
  const reply = chosen.selected.findLast(item => item.role === 'assistant')
  if (!reply || !reply.body?.trim()) {
    return { hasFinalReply: false, replyText: '', replyTruncated: false }
  }
  const cleaned = redact(reply.body, maxChars)
  if (!cleaned.text.trim()) {
    return { hasFinalReply: false, replyText: '', replyTruncated: false }
  }
  return {
    hasFinalReply: true,
    replyText: cleaned.text,
    replyTruncated: Boolean(cleaned.truncated),
  }
}
