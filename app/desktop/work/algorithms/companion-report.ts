import { createHmac } from 'node:crypto'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { isPlainObject, isSafeIdentifier, mergeVisibleMessages, selectTurnReplies } from './companion-handoff.ts'
import type { TurnSource } from '../background-types.ts'

const REPORT_REF_RE = /^rr_[a-f0-9]{24}$/
const REPORT_KEY_RE = /^[a-z]{2}_[a-f0-9]{24}$/
const REPORT_READ_FIELDS = new Set(['type', 'requestId', 'reportRef'])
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

export type HeldReason =
  | 'preceding_turn_failed'
  | 'preceding_turn_cancelled'
  | 'preceding_turn_unknown'
  | 'waiting_edit'
  | 'advance_failed'

export type FailedReason =
  | 'turn_failed'
  | 'wake_failed'
  | 'background_disconnected'
  | 'turn_unknown'

export interface ReportLimits {
  readonly maxReportEventBytes: number
  readonly reportEventKinds: readonly string[]
}

export interface ReportEventFrame {
  readonly type: 'companionReportEvent'
  readonly reportRef: string
  readonly sessionKey: string
  readonly turnKey: string
  readonly itemKey: string
  readonly eventKind: string
  readonly version: number
}

export type ReportReadValidation =
  | { readonly ok: true; readonly requestId: string; readonly reportRef: string }
  | { readonly ok: false; readonly code: 'INVALID_REQUEST' | 'INVALID_REF' | 'FRAME_TOO_LARGE'; readonly message: string }

export interface ContinuationDispositionInput {
  readonly status?: string
  readonly backgroundWaiting?: boolean
  readonly continued?: boolean
  readonly nextSource?: string | null
}

export interface BuildReportEventInput {
  readonly reportRef: string
  readonly sessionKey: string
  readonly turnKey: string
  readonly itemKey: string
  readonly eventKind: string
  readonly version: number
}

export interface ReportAssistantRow {
  readonly role?: string
  readonly turnId?: string
  readonly status?: string
  readonly phase?: string
  readonly text?: string
}

export interface ExtractReportReplyInput {
  readonly assistantRows?: readonly ReportAssistantRow[]
  readonly redact: (text: string, maxChars: number) => { readonly text: string; readonly truncated?: boolean }
  readonly maxChars?: number
}

export interface ReportReplyResult {
  readonly hasFinalReply: boolean
  readonly replyText: string
  readonly replyTruncated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value)
}

export function isReportEligibleSource(source: unknown): source is 'companion' {
  return source === 'companion'
}

export function normalizeTurnSource(source: unknown): TurnSource {
  return source === 'companion' ? 'companion' : 'workbench'
}

export function deriveBackgroundWakeSource(resultTasks: unknown): TurnSource {
  if (!Array.isArray(resultTasks) || !resultTasks.length) return 'workbench'
  return resultTasks.every(task => task && typeof task === 'object' && (task as { source?: unknown }).source === 'companion')
    ? 'companion'
    : 'workbench'
}

export function deriveContinuationDisposition({
  status,
  backgroundWaiting = false,
  continued = false,
  nextSource = null,
}: ContinuationDispositionInput): 'completed' | 'failed' | 'unknown' | null {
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

export function deriveOpaqueReportKey(secret: string | NodeJS.ArrayBufferView, prefix: string, id: unknown): string {
  const digest = createHmac('sha256', secret)
    .update(JSON.stringify([prefix, String(id ?? '')]))
    .digest('hex')
    .slice(0, 24)
  return `${prefix}_${digest}`
}

export function isReportRef(value: unknown): value is string {
  return typeof value === 'string' && REPORT_REF_RE.test(value)
}

export function isOpaqueReportKey(value: unknown, prefix: string): value is string {
  return typeof value === 'string' && REPORT_KEY_RE.test(value) && value.startsWith(`${prefix}_`)
}

export function normalizeHeldReason(reason: unknown): HeldReason {
  return typeof reason === 'string' && HELD_REASONS.has(reason) ? (reason as HeldReason) : 'preceding_turn_failed'
}

export function normalizeFailedReason(reason: unknown): FailedReason {
  return typeof reason === 'string' && FAILED_REASONS.has(reason) ? (reason as FailedReason) : 'turn_failed'
}

export function validateReportReadEnvelope(
  frame: unknown,
  limits: Pick<ReportLimits, 'maxReportEventBytes'> = DESKTOP.work.companion,
): ReportReadValidation {
  if (!isRecord(frame)) return { ok: false, code: 'INVALID_REQUEST', message: '汇报读取请求格式无效。' }
  if (Object.keys(frame).some(key => !REPORT_READ_FIELDS.has(key))) {
    return { ok: false, code: 'INVALID_REQUEST', message: '汇报读取请求包含未允许字段。' }
  }
  if (!isSafeIdentifier(frame.requestId, DESKTOP.work.maxRequestIdChars) || typeof frame.requestId !== 'string') {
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

export function buildReportEventFrame(
  { reportRef, sessionKey, turnKey, itemKey, eventKind, version }: BuildReportEventInput,
  limits: ReportLimits = DESKTOP.work.companion,
): ReportEventFrame | null {
  if (!isReportRef(reportRef)) return null
  if (!isOpaqueReportKey(sessionKey, 'sk')) return null
  if (!isOpaqueReportKey(turnKey, 'tk')) return null
  if (!isOpaqueReportKey(itemKey, 'ik')) return null
  if (typeof eventKind !== 'string' || !limits.reportEventKinds.includes(eventKind)) return null
  if (!Number.isSafeInteger(version) || version < 1) return null
  const frame: ReportEventFrame = {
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

export function extractReportReply({
  assistantRows = [],
  redact,
  maxChars = DESKTOP.work.companion.maxReportReplyChars,
}: ExtractReportReplyInput): ReportReplyResult {
  const merged = mergeVisibleMessages(assistantRows)
  const chosen = selectTurnReplies(merged)
  if (!chosen.hasFinalReply) {
    return { hasFinalReply: false, replyText: '', replyTruncated: false }
  }
  const reply = chosen.selected.findLast((item: { role?: string; body?: string }) => item.role === 'assistant')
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
