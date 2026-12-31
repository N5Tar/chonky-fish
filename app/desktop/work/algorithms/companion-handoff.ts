import { createHash } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.ts'
import { providerNames } from '../drivers.ts'
import { decodeDraft, isNativeCommand } from './composer.ts'
import { plainDraftText } from './citations.ts'
import { requiresNewTurn } from './follow-up.ts'
import { finalReply, isAssistantContinuation } from './handoff.ts'

export type CompanionOperation = (typeof DESKTOP.work.companion.operations)[number]
export type OpaqueRefPrefix = 'p_' | 's_' | 't_'
export type StatusFilter = 'all' | 'active' | 'waiting' | 'completed' | 'failed' | 'idle'
export type DerivedSessionStatus =
  | 'waiting_user'
  | 'cancelling'
  | 'running'
  | 'completed'
  | 'idle'
  | 'failed'
  | 'cancelled'
  | 'unknown'
export type ProviderStatus = 'ready' | 'unavailable' | 'needs_selection'

export interface CompanionOrigin {
  readonly sessionId: string
  readonly epoch: string
  readonly messageId?: string
  readonly itemId?: string
}

export interface RequiredMessageOrigin extends CompanionOrigin {
  readonly messageId: string
}

export interface CompanionOriginLimits {
  readonly maxOriginFieldChars: number
}

export interface CompanionEnvelopeLimits extends CompanionOriginLimits {
  readonly operations: readonly string[]
  readonly maxFrameBytes: number
}

export interface CompanionTextLimits {
  readonly maxMessageChars: number
}

export interface CompanionQueryLimits {
  readonly maxQueryChars: number
}

export interface ValidationFailure<C extends string = string> {
  readonly ok: false
  readonly code: C
  readonly message: string
}

export type EnvelopeValidation =
  | {
      readonly ok: true
      readonly requestId: string
      readonly op: CompanionOperation
      readonly args: Record<string, unknown>
      readonly origin: RequiredMessageOrigin
    }
  | ValidationFailure<'INVALID_REQUEST' | 'INVALID_OPERATION' | 'INVALID_ARGUMENTS' | 'FRAME_TOO_LARGE' | 'INVALID_ORIGIN'>

export type PlainTextValidation =
  | { readonly ok: true; readonly text: string }
  | ValidationFailure<'INVALID_TEXT' | 'EMPTY_TEXT' | 'TEXT_TOO_LONG' | 'COMMAND_NOT_ALLOWED'>

export type QueryValidation =
  | { readonly ok: true; readonly query: string }
  | ValidationFailure<'INVALID_ARGUMENTS'>

export type LimitValidation =
  | { readonly ok: true; readonly limit: number }
  | ValidationFailure<'INVALID_ARGUMENTS'>

export type StatusFilterValidation =
  | { readonly ok: true; readonly status: StatusFilter }
  | ValidationFailure<'INVALID_ARGUMENTS'>

export type CursorValidation =
  | { readonly ok: true; readonly cursor: Record<string, unknown> | null }
  | ValidationFailure<'INVALID_CURSOR'>

export interface RedactedTextResult {
  readonly text: string
  readonly truncated: boolean
}

export interface ProjectFingerprintInput {
  readonly id: string
  readonly path?: string | null
  readonly device?: string | null
  readonly inode?: string | null
  readonly scratch?: number | boolean | null
}

export interface SessionFingerprintInput {
  readonly id: string
  readonly projectId: string
  readonly projectPath?: string | null
  readonly projectDevice?: string | null
  readonly projectInode?: string | null
  readonly projectScratch?: number | boolean | null
  readonly provider?: string | null
  readonly model?: string | null
  readonly effort?: string | null
  readonly settledAt?: string | null
  readonly checkoutId?: string | null
  readonly checkoutMode?: string | null
  readonly checkoutBranch?: string | null
  readonly checkoutRemote?: number | boolean | null
  readonly checkoutStartFromOrigin?: number | boolean | null
  readonly checkoutPath?: string | null
  readonly checkoutDevice?: string | null
  readonly checkoutInode?: string | null
  readonly checkoutCleaned?: number | boolean | null
}

export interface ProviderSelectionSummary {
  readonly ok?: boolean
  readonly status?: ProviderStatus
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
}

export interface SessionStatusInput {
  readonly turnStatus: string
  readonly pendingCount?: number
  readonly backgroundWaiting?: boolean
  readonly backgroundCount?: number
}

export interface SessionStatusResult {
  readonly status: DerivedSessionStatus
  readonly isActive: boolean
  readonly backgroundActive: boolean
}

export interface ProviderModelEntry {
  readonly id: string
  readonly hidden?: boolean
}

export interface ProviderCandidate {
  readonly id: string
  readonly driver?: string
  readonly name?: string
  readonly label?: string
  readonly enabled?: boolean
  readonly pluginEnabled?: boolean
  readonly available?: boolean
  readonly models?: readonly ProviderModelEntry[]
}

export interface PriorThreadHint {
  readonly provider?: string | null
  readonly model?: string | null
  readonly effort?: string | null
}

export type ProviderSelectionResult =
  | {
      readonly ok: true
      readonly status: 'ready'
      readonly provider: string
      readonly label: string
      readonly model: string
      readonly effort: string
    }
  | {
      readonly ok: false
      readonly code: 'NO_PROVIDER'
      readonly status: 'unavailable'
      readonly message: string
    }
  | {
      readonly ok: false
      readonly code: 'AMBIGUOUS_PROVIDER'
      readonly status: 'needs_selection'
      readonly message: string
    }

export interface VisibleMessageRow {
  readonly role?: string
  readonly turnId?: string
  readonly status?: string
  readonly phase?: string | null
  readonly text?: string
}

export type MergedVisibleMessage<T extends VisibleMessageRow = VisibleMessageRow> = Omit<T, 'phase'> & {
  phase?: string | null
  readonly body: string
}

export interface PendingSummary {
  readonly count: number
  readonly kinds: ('question' | 'approval')[]
  readonly note?: string
}

export interface TurnRepliesResult<T extends MergedVisibleMessage> {
  readonly hasFinalReply: boolean
  readonly selected: T[]
}

const CONTROL_CHARS_SOURCE = '[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f\\u202a-\\u202e\\u2066-\\u2069]'
const CONTROL_CHARS = new RegExp(CONTROL_CHARS_SOURCE, 'gu')
const DANGEROUS_TEXT_CHARS = new RegExp(CONTROL_CHARS_SOURCE, 'u')
const NATIVE_SLASH_COMMAND = /^\s*\/(?:compact|help|review)(?:\s|$)/i
const IDENTIFIER_RE = /^[A-Za-z0-9_.:-]+$/
const REF_RE = /^[pst]_[a-f0-9]{16}$/
const CURSOR_RE = /^[A-Za-z0-9_-]+$/
const POSIX_PATH_RE = /(?<![A-Za-z0-9:\/_.-])\/(?:Users|home|private|var|tmp|etc|opt|Library|Volumes|Applications|System|root|srv|mnt|media)(?:\/[^\s"'`<>|;,)\]]*)+/g
const WIN_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:\\(?:[^\s"'`<>|;,)\]]+\\?)+|(?<![A-Za-z0-9_])[A-Za-z]:\/(?:[^\s"'`<>|;,)\]]+\/?)+/g
const UNC_PATH_RE = /(?<![A-Za-z0-9_])\\\\[^\s\\"'`<>|;,)\]]+\\[^\s"'`<>|;,)\]]+/g
const STATUS_FILTER_MAP = new Map<string, StatusFilter>([
  ['all', 'all'],
  ['active', 'active'],
  ['waiting', 'waiting'],
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['idle', 'idle'],
])
const ALLOWED_FRAME_KEYS: ReadonlySet<string> = new Set(['type', 'requestId', 'op', 'args', 'origin'])
const DEFAULT_OPS = new Map<string, CompanionOperation>(
  DESKTOP.work.companion.operations.map(op => [op, op]),
)
const KNOWN_OPERATIONS: ReadonlyMap<string, CompanionOperation> = DEFAULT_OPS
const TERMINAL_OR_IDLE_STATUSES = new Map<string, DerivedSessionStatus>([
  ['idle', 'idle'],
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['cancelled', 'cancelled'],
  ['unknown', 'unknown'],
])
const PROVIDER_NAME_MAP = new Map<string, string>(Object.entries(providerNames))

function fail<C extends string>(code: C, message: string): ValidationFailure<C> {
  return { ok: false, code, message }
}

function stripControls(raw: string): string {
  // Node's stripVTControlCharacters only begins sequences with ESC (0x1b) or CSI (0x9b),
  // both of which lie inside DANGEROUS_TEXT_CHARS.
  if (!DANGEROUS_TEXT_CHARS.test(raw)) return raw
  const stripped = raw.includes('\x1b') || raw.includes('\x9b') ? stripVTControlCharacters(raw) : raw
  return stripped.replace(CONTROL_CHARS, '')
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function isSafeIdentifier(value: unknown, maxChars: number = DESKTOP.work.companion.maxOriginFieldChars): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars && IDENTIFIER_RE.test(value)
}

export function isOpaqueRef(value: unknown, prefix: OpaqueRefPrefix): value is string {
  return typeof value === 'string' && value.length === 18 && value.startsWith(prefix) && REF_RE.test(value)
}

export function validateOrigin(
  origin: unknown,
  limits?: CompanionOriginLimits,
  options?: { readonly requireMessage?: true },
): RequiredMessageOrigin | null
export function validateOrigin(
  origin: unknown,
  limits: CompanionOriginLimits | undefined,
  options: { readonly requireMessage: false },
): CompanionOrigin | null
export function validateOrigin(
  origin: unknown,
  limits: CompanionOriginLimits = DESKTOP.work.companion,
  { requireMessage = true }: { readonly requireMessage?: boolean } = {},
): CompanionOrigin | null {
  if (!isPlainObject(origin)) return null
  const keys = Object.keys(origin)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (key !== 'sessionId' && key !== 'epoch' && key !== 'messageId' && key !== 'itemId') return null
  }
  const { maxOriginFieldChars } = limits
  if (!isSafeIdentifier(origin.sessionId, maxOriginFieldChars)) return null
  if (!isSafeIdentifier(origin.epoch, maxOriginFieldChars)) return null
  if (origin.messageId !== undefined && !isSafeIdentifier(origin.messageId, maxOriginFieldChars)) return null
  if (origin.itemId !== undefined && !isSafeIdentifier(origin.itemId, maxOriginFieldChars)) return null
  if (requireMessage && !origin.messageId) return null
  return {
    sessionId: origin.sessionId,
    epoch: origin.epoch,
    ...(typeof origin.messageId === 'string' && origin.messageId ? { messageId: origin.messageId } : {}),
    ...(typeof origin.itemId === 'string' && origin.itemId ? { itemId: origin.itemId } : {}),
  }
}

export function validateCompanionEnvelope(
  frame: unknown,
  limits: CompanionEnvelopeLimits = DESKTOP.work.companion,
): EnvelopeValidation {
  if (!isPlainObject(frame)) return fail('INVALID_REQUEST', '工作台请求格式无效。')
  const keys = Object.keys(frame)
  for (let i = 0; i < keys.length; i++) {
    if (!ALLOWED_FRAME_KEYS.has(keys[i]!)) return fail('INVALID_REQUEST', '工作台请求包含未允许字段。')
  }
  if (!isSafeIdentifier(frame.requestId, DESKTOP.work.maxRequestIdChars)) {
    return fail('INVALID_REQUEST', '工作台请求标识无效。')
  }
  const op = typeof frame.op === 'string' && (
    limits.operations === DESKTOP.work.companion.operations || limits.operations.includes(frame.op)
  ) ? KNOWN_OPERATIONS.get(frame.op) : undefined
  if (!op) return fail('INVALID_OPERATION', '不支持的工作台操作。')
  if (!isPlainObject(frame.args)) return fail('INVALID_ARGUMENTS', '工作台操作参数无效。')
  if (Buffer.byteLength(JSON.stringify(frame)) > limits.maxFrameBytes) {
    return fail('FRAME_TOO_LARGE', '工作台请求过大。')
  }
  const origin = validateOrigin(frame.origin, limits, { requireMessage: true })
  if (!origin) return fail('INVALID_ORIGIN', '缺少有效的陪伴消息来源，已拒绝操作。')
  return { ok: true, requestId: frame.requestId, op, args: frame.args, origin }
}

export function normalizePlainWorkText(
  raw: unknown,
  limits: CompanionTextLimits = DESKTOP.work.companion,
): PlainTextValidation {
  if (typeof raw !== 'string' || !raw.isWellFormed()) {
    return fail('INVALID_TEXT', '需求必须是有效文本。')
  }
  if (DANGEROUS_TEXT_CHARS.test(raw) || raw.includes('\x1e')) {
    return fail('INVALID_TEXT', '只能转发普通纯文本，不支持附件引用或控制字符。')
  }
  const normalized = (raw.includes('\r') ? raw.replace(/\r\n?/g, '\n') : raw).trim()
  if (!normalized) return fail('EMPTY_TEXT', '需求内容不能为空。')
  if (normalized.length > limits.maxMessageChars) {
    return fail('TEXT_TOO_LONG', `需求文本不能超过 ${limits.maxMessageChars} 字。`)
  }
  if (isNativeCommand(normalized) || requiresNewTurn(normalized) || NATIVE_SLASH_COMMAND.test(normalized)) {
    return fail('COMMAND_NOT_ALLOWED', '不能转发工作台内部命令。')
  }
  return { ok: true, text: normalized }
}

export function normalizeQuery(
  raw: unknown,
  limits: CompanionQueryLimits = DESKTOP.work.companion,
): QueryValidation {
  if (raw === undefined || raw === null || raw === '') return { ok: true, query: '' }
  if (typeof raw !== 'string' || !raw.isWellFormed()) {
    return fail('INVALID_ARGUMENTS', '关键词格式无效。')
  }
  const query = stripControls(raw).replace(/\s+/g, ' ').trim()
  if (query.length > limits.maxQueryChars) {
    return fail('INVALID_ARGUMENTS', `关键词不能超过 ${limits.maxQueryChars} 字。`)
  }
  return { ok: true, query }
}

export function normalizeLimit(raw: unknown, fallback: number, max: number): LimitValidation {
  if (raw === undefined) return { ok: true, limit: fallback }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    return fail('INVALID_ARGUMENTS', `分页大小须在 1 到 ${max} 之间。`)
  }
  return { ok: true, limit: raw }
}

export function normalizeStatusFilter(raw: unknown): StatusFilterValidation {
  if (raw === undefined || raw === '') return { ok: true, status: 'all' }
  const status = typeof raw === 'string' ? STATUS_FILTER_MAP.get(raw) : undefined
  if (!status) {
    return fail('INVALID_ARGUMENTS', '不支持的状态筛选条件。')
  }
  return { ok: true, status }
}

export function redactCompanionText(raw: unknown, maxChars?: number): RedactedTextResult {
  const input = typeof raw === 'string' ? raw : ''
  if (!input) return { text: '', truncated: false }
  let clean = stripControls(input)
  if (clean.includes('\r')) clean = clean.replace(/\r\n?/g, '\n')
  if (!clean.isWellFormed()) clean = clean.toWellFormed()
  clean = redactSecrets(clean)
  if (clean.includes('\\\\')) clean = clean.replace(UNC_PATH_RE, '[路径已省略]')
  if (clean.includes(':')) clean = clean.replace(WIN_PATH_RE, '[路径已省略]')
  if (clean.includes('/')) clean = clean.replace(POSIX_PATH_RE, '[路径已省略]')
  if (!clean.isWellFormed()) clean = clean.toWellFormed()
  if (maxChars && clean.length > maxChars) {
    return { text: clean.slice(0, Math.max(1, maxChars - 1)).toWellFormed() + '…', truncated: true }
  }
  return { text: clean, truncated: false }
}

export function publicUserText(raw: unknown): string {
  const decoded = decodeDraft(typeof raw === 'string' ? raw : '')
  return plainDraftText(decoded).trim() || (decoded.replyTo?.text ? `[引用回复] ${decoded.replyTo.text}` : '')
}

export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeCursor(
  raw: unknown,
  maxChars: number = DESKTOP.work.companion.maxCursorChars,
): CursorValidation {
  if (raw === undefined || raw === null || raw === '') return { ok: true, cursor: null }
  if (typeof raw !== 'string' || raw.length > maxChars || !CURSOR_RE.test(raw)) {
    return fail('INVALID_CURSOR', '分页游标无效。')
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!isPlainObject(parsed)) return fail('INVALID_CURSOR', '分页游标无效。')
    return { ok: true, cursor: parsed }
  } catch {
    return fail('INVALID_CURSOR', '分页游标无效。')
  }
}

export const HANDOFF_INPUT_PREFIX = 'cfh-'

export function deriveHandoffInputId({ origin }: { readonly origin: RequiredMessageOrigin }): string {
  const item = origin.itemId || '1'
  const digest = createHash('sha256')
    .update(JSON.stringify(['companion-handoff-v1', origin.sessionId, origin.epoch, origin.messageId, item]))
    .digest('hex')
    .slice(0, 32)
  return HANDOFF_INPUT_PREFIX + digest
}

export function projectFingerprint(project: ProjectFingerprintInput, selection?: ProviderSelectionSummary | null): string {
  return JSON.stringify([
    project.id,
    project.path || '',
    project.device || '',
    project.inode || '',
    Number(Boolean(project.scratch)),
    selection?.ok === true ? 'ready' : (selection?.status || 'unavailable'),
    selection?.provider || '',
    selection?.model || '',
    selection?.effort || '',
  ])
}

export function sessionFingerprint(row: SessionFingerprintInput): string {
  return JSON.stringify([
    row.id,
    row.projectId,
    row.projectPath || '',
    row.projectDevice || '',
    row.projectInode || '',
    Number(Boolean(row.projectScratch)),
    row.provider || '',
    row.model || '',
    row.effort || '',
    row.settledAt || '',
    row.checkoutId || '',
    row.checkoutMode || 'local',
    row.checkoutBranch || '',
    Number(Boolean(row.checkoutRemote)),
    Number(Boolean(row.checkoutStartFromOrigin)),
    row.checkoutPath || '',
    row.checkoutDevice || '',
    row.checkoutInode || '',
    Number(Boolean(row.checkoutCleaned)),
  ])
}

export function deriveSessionStatus({
  turnStatus,
  pendingCount = 0,
  backgroundWaiting = false,
  backgroundCount = 0,
}: SessionStatusInput): SessionStatusResult {
  const backgroundActive = backgroundCount > 0
  if (pendingCount > 0 || turnStatus === 'waiting') {
    return { status: 'waiting_user', isActive: true, backgroundActive }
  }
  if (turnStatus === 'cancelling') {
    return { status: 'cancelling', isActive: true, backgroundActive }
  }
  if (turnStatus === 'starting' || turnStatus === 'running') {
    return { status: 'running', isActive: true, backgroundActive }
  }
  if (turnStatus === 'background') {
    return {
      status: backgroundWaiting ? 'running' : 'completed',
      isActive: backgroundWaiting,
      backgroundActive,
    }
  }
  return {
    status: TERMINAL_OR_IDLE_STATUSES.get(turnStatus) ?? 'unknown',
    isActive: false,
    backgroundActive,
  }
}

export function matchesStatusFilter(derivedStatus: string, filter: string): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return derivedStatus === 'running' || derivedStatus === 'cancelling' || derivedStatus === 'waiting_user'
  if (filter === 'waiting') return derivedStatus === 'waiting_user'
  return derivedStatus === filter
}

export function selectProjectProvider({
  candidates = [],
  priorThread = null,
}: {
  readonly candidates?: readonly (ProviderCandidate | null | undefined)[]
  readonly priorThread?: PriorThreadHint | null
}): ProviderSelectionResult {
  const available: ProviderCandidate[] = []
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i]
    if (item && item.available && item.enabled !== false && item.pluginEnabled !== false) available.push(item)
  }
  if (!available.length) {
    return { ok: false, code: 'NO_PROVIDER', status: 'unavailable', message: '该项目当前没有可用执行器，请回工作台检查或启用执行器。' }
  }
  if (priorThread?.provider) {
    const matched = available.find(item => item.id === priorThread.provider)
    if (matched) {
      const priorModel = typeof priorThread.model === 'string' ? priorThread.model : ''
      const modelKnown = !priorModel || !Array.isArray(matched.models) || !matched.models.length ||
        matched.models.some(model => model.id === priorModel && !model.hidden)
      const model = modelKnown ? priorModel : ''
      const effort = model && typeof priorThread.effort === 'string' ? priorThread.effort : ''
      return {
        ok: true,
        status: 'ready',
        provider: matched.id,
        label: matched.label || matched.name || matched.driver || matched.id,
        model,
        effort,
      }
    }
  }
  if (available.length === 1) {
    const only = available[0]!
    return {
      ok: true,
      status: 'ready',
      provider: only.id,
      label: only.label || only.name || only.driver || only.id,
      model: '',
      effort: '',
    }
  }
  return {
    ok: false,
    code: 'AMBIGUOUS_PROVIDER',
    status: 'needs_selection',
    message: '该项目还没有可沿用的历史执行器，且有多个可用执行器，请回工作台创建并选择执行器。',
  }
}

export function providerDisplayLabel(providerId: unknown, info?: { readonly name?: string } | null): string {
  if (info?.name) return info.name
  const driver = String(providerId || '').split('.')[0] ?? ''
  return PROVIDER_NAME_MAP.get(driver) || driver || '未知执行器'
}

export function mergeVisibleMessages<T extends VisibleMessageRow>(rows: readonly T[]): MergedVisibleMessage<T>[] {
  const merged: { readonly row: T; phase: string | null | undefined; readonly parts: (string | undefined)[] }[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (row.role === 'user') {
      merged.push({ row, phase: row.phase, parts: [row.text] })
      continue
    }
    if (row.role !== 'assistant') continue
    const previous = merged.at(-1)
    if (previous && isAssistantContinuation(previous.row, row)) {
      previous.parts.push(row.text)
      if (!previous.phase && row.phase) previous.phase = row.phase
      continue
    }
    if (row.status === 'continuation') continue
    merged.push({ row, phase: row.phase, parts: [row.text] })
  }
  const result = new Array<MergedVisibleMessage<T>>(merged.length)
  for (let i = 0; i < merged.length; i++) {
    const entry = merged[i]!
    result[i] = { ...entry.row, phase: entry.phase, body: entry.parts.join('') }
  }
  return result
}

export function extractPendingSummary(bodies: readonly string[]): PendingSummary {
  const kinds = new Set<'question' | 'approval'>()
  let count = 0
  for (let i = 0; i < bodies.length; i++) {
    count += 1
    try {
      const parsed: unknown = JSON.parse(bodies[i]!)
      if (isPlainObject(parsed) && Array.isArray(parsed.questions) && parsed.questions.length) kinds.add('question')
      else kinds.add('approval')
    } catch {
      kinds.add('approval')
    }
  }
  return {
    count,
    kinds: [...kinds],
    ...(count > 0 ? { note: '有待用户在工作台处理的确认项，桌宠无法代为批准或回答。' } : {}),
  }
}

export function selectTurnReplies<T extends MergedVisibleMessage>(messages: readonly T[]): TurnRepliesResult<T> {
  const assistants = messages.filter(item => item.role === 'assistant' && item.body.trim())
  const chosen = finalReply(assistants)
  return {
    hasFinalReply: Boolean(chosen),
    selected: chosen
      ? messages.filter(item => item.role === 'user' || item === chosen)
      : messages.filter(item => item.role === 'user' || item.body.trim()),
  }
}
