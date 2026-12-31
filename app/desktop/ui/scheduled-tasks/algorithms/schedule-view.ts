/**
 * Pure view, validation, formatting, filtering, and turn-matching helpers for Scheduled Tasks UI.
 * Bound to core/modules/schedule contracts (Sunday = 0, no `source` writes, strict field allowlist).
 */
import type {
  ErrorCode,
  InvalidTargetReason,
  MisfirePolicy,
  Recurrence,
  RunDelivery,
  RunStatus,
  RunTrigger,
  ScheduleActor,
  ScheduleSourceKind,
} from '../../../../../core/modules/schedule/types.ts'

export type TranslateFn = (key: string, params?: Record<string, unknown>) => string

export interface ActorCapabilities {
  readonly id: ScheduleActor
  readonly canCreate: boolean
  readonly canEdit: boolean
  readonly canTrial: boolean
}

export interface TaskLimits {
  readonly maxTitleChars?: number
  readonly maxPromptChars?: number
}

export interface ScheduleTargetView {
  readonly projectId?: string | null
  readonly threadId?: string | null
  readonly generation?: number | null
}

export interface ScheduleTaskView {
  readonly id?: string
  readonly version?: number
  readonly actor?: ScheduleActor | string | null
  readonly source?: ScheduleSourceKind | string | null
  readonly target?: ScheduleTargetView | null
  readonly pauseReason?: InvalidTargetReason | string | null
  readonly enabled?: boolean
  readonly title?: string
  readonly prompt?: string
  readonly recurrence?: Recurrence | string
  readonly at?: string
  readonly timezone?: string
  readonly daysOfWeek?: readonly number[] | null
  readonly misfirePolicy?: MisfirePolicy | string
  readonly nextFireAt?: string | null
  readonly lastFiredAt?: string | null
  readonly backoffUntil?: string | null
}

export interface ScheduleRunView {
  readonly id?: string
  readonly taskId?: string
  readonly title?: string
  readonly actor?: ScheduleActor | string | null
  readonly source?: ScheduleSourceKind | string | null
  readonly trigger?: RunTrigger | string | null
  readonly status?: RunStatus | string | null
  readonly reason?: string | null
  readonly delivery?: RunDelivery | string | null
  readonly scheduledAt?: string | null
  readonly startedAt?: string | null
  readonly endedAt?: string | null
  readonly sessionId?: string | null
  readonly epoch?: string | number | null
  readonly messageId?: string | null
  readonly projectId?: string | null
  readonly threadId?: string | null
  readonly turnId?: string | null
}

export interface TaskFormInput {
  readonly actor?: ScheduleActor | string | null
  readonly projectId?: string | null
  readonly targetMode?: string | null
  readonly threadId?: string | null
  readonly title?: string | null
  readonly prompt?: string | null
  readonly recurrence?: string | null
  readonly at?: string | null
  readonly timezone?: string | null
  readonly daysOfWeek?: readonly number[] | null
  readonly misfirePolicy?: string | null
}

export interface NormalizedTarget {
  readonly projectId: string
  readonly threadId?: string
}

export interface NormalizedTaskForm {
  readonly actor: ScheduleActor
  readonly target?: NormalizedTarget
  readonly title: string
  readonly prompt: string
  readonly recurrence: Recurrence
  readonly at: string
  readonly timezone: string
  readonly daysOfWeek: number[]
  readonly misfirePolicy: MisfirePolicy
}

export type ValidationErrors = Record<string, string>

export interface FormValidationResult {
  readonly ok: boolean
  readonly errors: ValidationErrors
  readonly normalized: NormalizedTaskForm
}

export interface CreateTaskPayload {
  readonly action: 'create'
  readonly actor: ScheduleActor
  readonly target?: NormalizedTarget
  readonly title: string
  readonly prompt: string
  readonly recurrence: Recurrence
  readonly at: string
  readonly timezone: string
  readonly misfirePolicy: MisfirePolicy
  readonly daysOfWeek?: number[]
}

export type CreatePayloadResult =
  | { readonly ok: true; readonly payload: CreateTaskPayload }
  | { readonly ok: false; readonly errors: ValidationErrors; readonly normalized: NormalizedTaskForm }

export interface UpdateTaskPayload {
  readonly action: 'update'
  readonly id: string
  readonly version: number
  readonly title?: string
  readonly prompt?: string
  readonly timezone?: string
  readonly misfirePolicy?: MisfirePolicy
  readonly recurrence?: Recurrence
  readonly at?: string
  readonly daysOfWeek?: number[]
  readonly target?: NormalizedTarget
}

export type UpdatePayloadResult =
  | { readonly ok: true; readonly changed: false; readonly payload: null }
  | { readonly ok: true; readonly changed: true; readonly payload: UpdateTaskPayload }
  | { readonly ok: false; readonly errors: ValidationErrors; readonly normalized?: NormalizedTaskForm }

export interface TaskFilterOptions {
  readonly actor?: string
  readonly query?: string
  readonly actorNames?: Record<string, string>
  readonly projectNames?: Record<string, string>
}

export interface RunFilterOptions {
  readonly actor?: string
  readonly status?: string
}

export interface ChatMessageSnapshot {
  readonly id?: string
  readonly turnMessageId?: string
}

export interface ChatSnapshotLike {
  readonly ok?: boolean
  readonly sessionId?: string
  readonly epoch?: string | number
  readonly messages?: readonly (ChatMessageSnapshot | null | undefined)[]
}

export type JumpUnavailableReason =
  | 'no_receipt'
  | 'work_disabled'
  | 'work_unavailable'
  | 'work_thread_missing'
  | 'not_started'
  | 'chat_disabled'
  | 'chat_unavailable'
  | 'session_changed'
  | 'reply_pending'
  | 'message_not_found'

export type RunJumpTarget =
  | { readonly available: false; readonly reason: JumpUnavailableReason }
  | {
    readonly available: true
    readonly kind: 'work'
    readonly projectId: string
    readonly threadId: string
    readonly turnId: string
  }
  | {
    readonly available: true
    readonly kind: 'yueyue'
    readonly targetMessageId: string | undefined
    readonly triggerMessageId: string
    readonly sessionId: string
    readonly epoch: string
  }

export interface ErrorLike {
  readonly code?: ErrorCode | 'CANCELLED' | 'UNKNOWN' | string
  readonly message?: string
}

export const DISPLAY_WEEKDAYS: readonly number[] = Object.freeze([1, 2, 3, 4, 5, 6, 0])

export const COMMON_TIMEZONES: readonly string[] = Object.freeze([
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
])

export const ACTOR_REGISTRY: Readonly<Record<ScheduleActor, ActorCapabilities>> = Object.freeze({
  yueyue: Object.freeze({
    id: 'yueyue',
    canCreate: true,
    canEdit: true,
    canTrial: true,
  }),
  work: Object.freeze({
    id: 'work',
    canCreate: true,
    canEdit: true,
    canTrial: true,
  }),
})

const WORK_DANGEROUS_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\x1e]/u
const WORK_NATIVE_SLASH = /^\s*\/(?:compact|help|review|clear|new|reset|status|exit|quit|model|effort|skills?)(?:\s|$)/i
const WORK_SLASH_START = /^\s*\//
const CLOCK_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const DATETIME_LOCAL_RE = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/
const UTC_ISO_FAST_MIN_MS = -30610224000000 // 1000-01-01T00:00:00.000Z
const UTC_ISO_FAST_MAX_MS = 253402300799999 // 9999-12-31T23:59:59.999Z
const MAX_TZ_CACHE = 256
const MAX_FORMATTER_CACHE = 64

const tzValidityCache = new Map<string, boolean>()
const inputFormatterCache = new Map<string, Intl.DateTimeFormat>()
const displayFormatterCache = new Map<string, Intl.DateTimeFormat>()

function setBounded<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): V {
  if (cache.size >= limit) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(key, value)
  return value
}

export function codePointCount(text: string): number {
  let count = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

function exceedsCodePoints(text: string, max: number): boolean {
  if (text.length <= max) return false
  return codePointCount(text) > max
}

export function actorOf(item: { readonly actor?: string | null } | null | undefined): ScheduleActor {
  return item?.actor === 'work' ? 'work' : 'yueyue'
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  const cached = tzValidityCache.get(trimmed)
  if (cached !== undefined) return cached
  let valid = false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    valid = true
  } catch {
    valid = false
  }
  return setBounded(tzValidityCache, trimmed, valid, MAX_TZ_CACHE)
}

function resolveValidZone(timeZone: unknown): string | undefined {
  if (typeof timeZone !== 'string') return undefined
  const trimmed = timeZone.trim()
  return trimmed && isValidTimeZone(trimmed) ? trimmed : undefined
}

export function isValidClock(value: unknown): value is string {
  return typeof value === 'string' && CLOCK_RE.test(value.trim())
}

export function isValidDateTimeLocal(value: unknown): value is string {
  return typeof value === 'string' && DATETIME_LOCAL_RE.test(value.trim())
}

function daysToMask(days: unknown): number {
  if (!Array.isArray(days)) return 0
  let mask = 0
  for (let i = 0; i < days.length; i += 1) {
    const day = days[i]
    if (typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6) {
      mask |= 1 << day
    }
  }
  return mask
}

function maskToDays(mask: number): number[] {
  const out: number[] = []
  for (let d = 0; d <= 6; d += 1) {
    if ((mask & (1 << d)) !== 0) out.push(d)
  }
  return out
}

export function normalizeDaysOfWeek(days: unknown): number[] {
  return maskToDays(daysToMask(days))
}

export function toggleWeekday(days: unknown, day: number): number[] {
  let mask = daysToMask(days)
  if (Number.isInteger(day) && day >= 0 && day <= 6) mask ^= 1 << day
  return maskToDays(mask)
}

function getInputFormatter(tz: string): Intl.DateTimeFormat {
  const cached = inputFormatterCache.get(tz)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  return setBounded(inputFormatterCache, tz, formatter, MAX_FORMATTER_CACHE)
}

function createDisplayFormatter(localeTag: 'en-US' | 'zh-CN', tz: string | undefined): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(localeTag, {
    ...(tz ? { timeZone: tz } : {}),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
}

function getDisplayFormatter(localeTag: 'en-US' | 'zh-CN', tz: string | undefined): Intl.DateTimeFormat {
  // Never cache implicit local timezone (undefined or invalid-zone fallback); follow live host TZ.
  if (!tz) return createDisplayFormatter(localeTag, undefined)
  const key = `${localeTag}\0${tz}`
  const cached = displayFormatterCache.get(key)
  if (cached) return cached
  return setBounded(displayFormatterCache, key, createDisplayFormatter(localeTag, tz), MAX_FORMATTER_CACHE)
}

export function formatDateTimeInputInZone(isoString: string | null | undefined, timeZone?: string): string {
  if (!isoString) return ''
  const ms = Date.parse(isoString)
  if (!Number.isFinite(ms)) return ''
  const tz = resolveValidZone(timeZone) ?? 'UTC'
  if (tz === 'UTC' && ms >= UTC_ISO_FAST_MIN_MS && ms <= UTC_ISO_FAST_MAX_MS) {
    return new Date(ms).toISOString().slice(0, 16)
  }
  const parts = getInputFormatter(tz).formatToParts(ms)
  let year = '00'
  let month = '00'
  let day = '00'
  let hour = '00'
  let minute = '00'
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    switch (part.type) {
      case 'year': year = part.value; break
      case 'month': month = part.value; break
      case 'day': day = part.value; break
      case 'hour': hour = part.value; break
      case 'minute': minute = part.value; break
    }
  }
  return `${year}-${month}-${day}T${hour}:${minute}`
}

export function defaultOnceAtInZone(timeZone?: string, nowMs: number = Date.now()): string {
  return formatDateTimeInputInZone(new Date(nowMs + 3600_000).toISOString(), timeZone)
}

export function formatDateTimeInZone(
  isoString: string | null | undefined,
  timeZone?: string,
  locale: string = 'zh-CN',
): string {
  if (!isoString) return ''
  const ms = Date.parse(isoString)
  if (!Number.isFinite(ms)) return ''
  const tz = resolveValidZone(timeZone)
  try {
    return getDisplayFormatter(locale === 'en' ? 'en-US' : 'zh-CN', tz).format(ms)
  } catch {
    return isoString
  }
}

export function formatDuration(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
  t: TranslateFn,
): string {
  if (!startedAt || !endedAt) return ''
  const startMs = Date.parse(startedAt)
  const endMs = Date.parse(endedAt)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return ''
  const delta = endMs - startMs
  if (delta < 1000) return t('scheduledTasks.durationMs', { value: delta })
  const totalSeconds = Math.round(delta / 1000)
  if (totalSeconds < 60) return t('scheduledTasks.durationSeconds', { value: totalSeconds })
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return t('scheduledTasks.durationMinutes', { minutes, seconds })
}

export function formatScheduleSummary(item: ScheduleTaskView | null | undefined, t: TranslateFn): string {
  if (!item) return ''
  const tz = item.timezone || 'Asia/Shanghai'
  if (item.recurrence === 'once') {
    return `${t('scheduledTasks.recurrenceOnce')} · ${formatDateTimeInputInZone(item.at, tz).replace('T', ' ') || item.at}`
  }
  if (item.recurrence === 'daily') {
    return `${t('scheduledTasks.recurrenceDaily')} · ${item.at}`
  }
  const mask = daysToMask(item.daysOfWeek)
  const sep = t('composer.listSeparator')
  let dayText = ''
  for (let i = 0; i < DISPLAY_WEEKDAYS.length; i += 1) {
    const day = DISPLAY_WEEKDAYS[i]
    if ((mask & (1 << day)) !== 0) {
      dayText = dayText ? `${dayText}${sep}${t(`scheduledTasks.weekday${day}`)}` : t(`scheduledTasks.weekday${day}`)
    }
  }
  return `${t('scheduledTasks.recurrenceWeekly')} · ${item.at}${dayText ? ` · ${dayText}` : ''}`
}

function isRecurrenceValue(value: unknown): value is Recurrence {
  return value === 'once' || value === 'daily' || value === 'weekly'
}

export function validateTaskForm(form: TaskFormInput | null | undefined, limits: TaskLimits = {}): FormValidationResult {
  const maxTitle = Number.isSafeInteger(limits.maxTitleChars) ? limits.maxTitleChars! : 80
  const maxPrompt = Number.isSafeInteger(limits.maxPromptChars) ? limits.maxPromptChars! : 2000
  const errors: ValidationErrors = {}
  const actor = actorOf(form)
  if (!ACTOR_REGISTRY[actor].canCreate) {
    errors.actor = 'scheduledTasks.errorValidation'
  }
  const title = typeof form?.title === 'string' ? form.title.trim() : ''
  if (!title) errors.title = 'scheduledTasks.validationTitleRequired'
  else if (exceedsCodePoints(title, maxTitle)) errors.title = 'scheduledTasks.validationTitleTooLong'

  const rawPrompt = typeof form?.prompt === 'string' ? form.prompt : ''
  const prompt = rawPrompt.trim()
  if (!prompt) errors.prompt = 'scheduledTasks.validationPromptRequired'
  else if (exceedsCodePoints(prompt, maxPrompt)) errors.prompt = 'scheduledTasks.validationPromptTooLong'
  else if (actor === 'work' && (WORK_DANGEROUS_CHARS.test(rawPrompt) || WORK_NATIVE_SLASH.test(prompt) || WORK_SLASH_START.test(prompt))) {
    errors.prompt = 'scheduledTasks.validationWorkPromptCommand'
  }

  let target: NormalizedTarget | null = null
  const projectId = typeof form?.projectId === 'string' ? form.projectId.trim() : ''
  const targetMode = form?.targetMode === 'session' ? 'session' : 'new'
  const threadId = typeof form?.threadId === 'string' ? form.threadId.trim() : ''
  if (actor === 'work') {
    if (!projectId) errors.projectId = 'scheduledTasks.validationProjectRequired'
    if (targetMode === 'session' && !threadId) errors.threadId = 'scheduledTasks.validationSessionRequired'
    if (projectId && (targetMode === 'new' || threadId)) {
      target = {
        projectId,
        ...(targetMode === 'session' && threadId ? { threadId } : {}),
      }
    }
  }

  const rawRecurrence = form?.recurrence
  if (!isRecurrenceValue(rawRecurrence)) {
    errors.recurrence = 'scheduledTasks.errorValidation'
  }
  const recurrence: Recurrence = isRecurrenceValue(rawRecurrence) ? rawRecurrence : 'daily'
  const at = typeof form?.at === 'string' ? form.at.trim() : ''
  if (rawRecurrence === 'once') {
    if (!isValidDateTimeLocal(at)) errors.at = 'scheduledTasks.validationOnceRequired'
  } else if (!isValidClock(at)) {
    errors.at = 'scheduledTasks.validationTimeRequired'
  }
  const daysOfWeek = normalizeDaysOfWeek(form?.daysOfWeek)
  if (rawRecurrence === 'weekly' && daysOfWeek.length === 0) {
    errors.daysOfWeek = 'scheduledTasks.validationWeekdaysRequired'
  }
  const timezone = typeof form?.timezone === 'string' ? form.timezone.trim() : ''
  if (!isValidTimeZone(timezone)) {
    errors.timezone = 'scheduledTasks.validationTimezoneInvalid'
  }
  const misfirePolicy: MisfirePolicy = form?.misfirePolicy === 'catchup_latest' ? 'catchup_latest' : 'skip'

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    normalized: {
      actor,
      ...(actor === 'work' && target ? { target } : {}),
      title,
      prompt,
      recurrence,
      at,
      timezone,
      daysOfWeek,
      misfirePolicy,
    },
  }
}

export function buildCreatePayload(form: TaskFormInput | null | undefined, limits: TaskLimits = {}): CreatePayloadResult {
  const checked = validateTaskForm(form, limits)
  if (!checked.ok) return { ok: false, errors: checked.errors, normalized: checked.normalized }
  const { actor, target, title, prompt, recurrence, at, timezone, daysOfWeek, misfirePolicy } = checked.normalized
  const payload: CreateTaskPayload = {
    action: 'create',
    actor,
    ...(actor === 'work' && target ? { target } : {}),
    title,
    prompt,
    recurrence,
    at,
    timezone,
    misfirePolicy,
    ...(recurrence === 'weekly' ? { daysOfWeek } : {}),
  }
  return { ok: true, payload }
}

function sameArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function buildUpdatePayload(
  original: ScheduleTaskView | null | undefined,
  form: TaskFormInput | null | undefined,
  limits: TaskLimits = {},
  { reselectTarget = false }: { readonly reselectTarget?: boolean } = {},
): UpdatePayloadResult {
  if (!original || !original.id || typeof original.version !== 'number' || !Number.isSafeInteger(original.version)) {
    return { ok: false, errors: { form: 'scheduledTasks.errorValidation' } }
  }
  const lockedActor = actorOf(original)
  const checked = validateTaskForm({ ...form, actor: lockedActor }, limits)
  if (!checked.ok) return { ok: false, errors: checked.errors, normalized: checked.normalized }
  const next = checked.normalized
  let changed = false
  let title: string | undefined
  let prompt: string | undefined
  let timezone: string | undefined
  let misfirePolicy: MisfirePolicy | undefined
  let recurrence: Recurrence | undefined
  let at: string | undefined
  let daysOfWeek: number[] | undefined
  let target: NormalizedTarget | undefined

  if (next.title !== original.title) { title = next.title; changed = true }
  if (next.prompt !== original.prompt) { prompt = next.prompt; changed = true }

  const origTimezone = original.timezone || 'Asia/Shanghai'
  if (next.timezone !== origTimezone) { timezone = next.timezone; changed = true }

  const origPolicy: MisfirePolicy = original.misfirePolicy === 'catchup_latest' ? 'catchup_latest' : 'skip'
  if (next.misfirePolicy !== origPolicy) { misfirePolicy = next.misfirePolicy; changed = true }

  const recurrenceChanged = next.recurrence !== original.recurrence
  if (recurrenceChanged) { recurrence = next.recurrence; changed = true }

  const origAtFormatted = original.recurrence === 'once'
    ? formatDateTimeInputInZone(original.at, origTimezone)
    : original.at
  if (recurrenceChanged || next.at !== origAtFormatted || (next.recurrence === 'once' && next.timezone !== origTimezone)) {
    at = next.at
    changed = true
  }

  if (next.recurrence === 'weekly') {
    const origDays = normalizeDaysOfWeek(original.daysOfWeek)
    if (recurrenceChanged || !sameArray(next.daysOfWeek, origDays)) {
      daysOfWeek = next.daysOfWeek
      changed = true
    }
  }

  if (lockedActor === 'work' && next.target) {
    const origProjectId = original.target?.projectId || ''
    const origThreadId = original.target?.threadId ?? null
    const nextThreadId = next.target.threadId ?? null
    const targetChanged = next.target.projectId !== origProjectId || nextThreadId !== origThreadId
    if (reselectTarget || targetChanged) {
      target = {
        projectId: next.target.projectId,
        ...(nextThreadId ? { threadId: nextThreadId } : {}),
      }
      changed = true
    }
  }

  if (!changed) {
    return { ok: true, changed: false, payload: null }
  }
  return {
    ok: true,
    changed: true,
    payload: {
      action: 'update',
      id: original.id,
      version: original.version,
      ...(title !== undefined ? { title } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      ...(misfirePolicy !== undefined ? { misfirePolicy } : {}),
      ...(recurrence !== undefined ? { recurrence } : {}),
      ...(at !== undefined ? { at } : {}),
      ...(daysOfWeek !== undefined ? { daysOfWeek } : {}),
      ...(target !== undefined ? { target } : {}),
    },
  }
}

export function filterTasks<T extends ScheduleTaskView>(
  items: readonly T[] | null | undefined,
  { actor = 'all', query = '', actorNames = {}, projectNames = {} }: TaskFilterOptions = {},
): T[] {
  if (!Array.isArray(items)) return []
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  return items.filter((item: T) => {
    const role = actorOf(item)
    if (actor !== 'all' && role !== actor) return false
    if (!q) return true
    const title = String(item.title || '')
    const prompt = String(item.prompt || '')
    // A literal hit on already lower-cased text needs no folding or label lookup.
    if (title.includes(q) || prompt.includes(q)) return true
    const actorLabel = Object.hasOwn(actorNames, role) ? actorNames[role] || role : role
    const id = role === 'work' && item.target?.projectId
    const projectLabel = id && Object.hasOwn(projectNames, id) ? projectNames[id] || '' : ''
    return `${title}\n${prompt}\n${actorLabel}\n${projectLabel}`.toLowerCase().includes(q)
  })
}

export function filterRuns<T extends ScheduleRunView>(
  runs: readonly T[] | null | undefined,
  { actor = 'all', status = 'all' }: RunFilterOptions = {},
): T[] {
  const list = Array.isArray(runs) ? runs : []
  const out: T[] = []
  for (let i = 0; i < list.length; i += 1) {
    const run = list[i]
    const role = actorOf(run)
    if (actor !== 'all' && role !== actor) continue
    if (status === 'all') { out.push(run); continue }
    if (status === 'running') {
      if (run.status === 'running' || run.status === 'dispatching') out.push(run)
      continue
    }
    if (run.status === status) out.push(run)
  }
  return out
}

export function hasActiveRuns(runs: readonly (ScheduleRunView | null | undefined)[] | null | undefined): boolean {
  if (!Array.isArray(runs)) return false
  for (let i = 0; i < runs.length; i += 1) {
    const status = runs[i]?.status
    if (status === 'queued' || status === 'dispatching' || status === 'running') return true
  }
  return false
}

export function resolveRunJumpTarget(
  run: ScheduleRunView | null | undefined,
  chatSnapshot: ChatSnapshotLike | null | undefined,
  { chatActive = true, workActive = true }: { readonly chatActive?: boolean; readonly workActive?: boolean } = {},
): RunJumpTarget {
  if (!run) return { available: false, reason: 'no_receipt' }
  if (actorOf(run) === 'work') {
    if (!workActive) return { available: false, reason: 'work_disabled' }
    if (!run.projectId || !run.threadId || !run.turnId) {
      return {
        available: false,
        reason: (run.status === 'queued' || run.status === 'dispatching') ? 'not_started' : 'no_receipt',
      }
    }
    return {
      available: true,
      kind: 'work',
      projectId: run.projectId,
      threadId: run.threadId,
      turnId: run.turnId,
    }
  }
  if (!chatActive) return { available: false, reason: 'chat_disabled' }
  if (!run.sessionId || !run.epoch || !run.messageId) {
    return { available: false, reason: run.status === 'queued' ? 'not_started' : 'no_receipt' }
  }
  if (!chatSnapshot?.ok || !Array.isArray(chatSnapshot.messages)) {
    return { available: false, reason: 'chat_unavailable' }
  }
  if (chatSnapshot.sessionId !== run.sessionId || String(chatSnapshot.epoch) !== String(run.epoch)) {
    return { available: false, reason: 'session_changed' }
  }
  const match = chatSnapshot.messages.find(msg =>
    msg && (msg.turnMessageId === run.messageId || msg.id === run.messageId))
  if (match) {
    return {
      available: true,
      kind: 'yueyue',
      targetMessageId: match.id,
      triggerMessageId: run.messageId,
      sessionId: run.sessionId,
      epoch: String(run.epoch),
    }
  }
  if (run.status === 'running' || run.status === 'dispatching') {
    return { available: false, reason: 'reply_pending' }
  }
  return { available: false, reason: 'message_not_found' }
}

export function describeSource(
  source: string | null | undefined,
  companionName: string,
  t: TranslateFn,
  actor: ScheduleActor | string = 'yueyue',
): string {
  if (source === 'owner') return t('scheduledTasks.sourceOwner')
  if (source === 'yueyue' && actor === 'work') return t('scheduledTasks.sourceDelegated', { name: companionName })
  if (source === 'yueyue') return t('scheduledTasks.sourceYueyue', { name: companionName })
  return t('scheduledTasks.sourceUnknown')
}

export function describePauseReason(pauseReason: string | null | undefined, t: TranslateFn): string {
  if (!pauseReason) return ''
  const key = `scheduledTasks.pauseReason.${pauseReason}`
  const text = t(key)
  return text === key ? pauseReason : text
}

export function describeRunStatus(status: string | null | undefined, t: TranslateFn): { readonly label: string; readonly tone: string } {
  switch (status) {
    case 'queued': return { label: t('scheduledTasks.runsStatusQueued'), tone: 'is-info' }
    case 'dispatching': return { label: t('scheduledTasks.runsStatusDispatching'), tone: 'is-info' }
    case 'running': return { label: t('scheduledTasks.runsStatusRunning'), tone: 'is-info' }
    case 'success': return { label: t('scheduledTasks.runsStatusSuccess'), tone: 'is-ok' }
    case 'failed': return { label: t('scheduledTasks.runsStatusFailed'), tone: 'is-danger' }
    case 'skipped': return { label: t('scheduledTasks.runsStatusSkipped'), tone: 'is-warn' }
    default: return { label: t('scheduledTasks.runsStatusUnknown'), tone: 'is-warn' }
  }
}

export function describeRunTrigger(trigger: string | null | undefined, t: TranslateFn): string {
  if (trigger === 'trial') return t('scheduledTasks.triggerTrial')
  if (trigger === 'catchup_latest') return t('scheduledTasks.triggerCatchup')
  return t('scheduledTasks.triggerScheduled')
}

export function describeDeliveryReceipt(delivery: string | null | undefined, t: TranslateFn): string {
  if (delivery === 'accepted') return t('scheduledTasks.deliveryAccepted')
  if (delivery === 'delivered') return t('scheduledTasks.deliveryDelivered')
  return t('scheduledTasks.deliveryNone')
}

export function describeRunReason(reason: string | null | undefined, t: TranslateFn): string {
  if (!reason) return ''
  const key = `scheduledTasks.reason.${reason}`
  const text = t(key)
  return text === key ? reason : text
}

export function mapErrorMessage(error: ErrorLike | string | null | undefined, t: TranslateFn): string {
  const code = typeof error === 'string' ? error : (error?.code || '')
  switch (code) {
    case 'ONCE_IN_PAST': return t('scheduledTasks.errorOnceInPast')
    case 'LIMIT_REACHED': return t('scheduledTasks.errorLimitReached')
    case 'VERSION_CONFLICT': return t('scheduledTasks.errorConflict')
    case 'DISABLED': return t('scheduledTasks.errorDisabled')
    case 'CANCELLED': return t('scheduledTasks.errorCancelled')
    case 'VALIDATION': return t('scheduledTasks.errorValidation')
    case 'INVALID_TARGET': return t('scheduledTasks.errorInvalidTarget')
    case 'WORK_UNAVAILABLE': return t('scheduledTasks.errorWorkUnavailable')
    case 'NOT_FOUND': return t('scheduledTasks.errorNotFound')
    default:
      return (typeof error === 'object' && error !== null && typeof error.message === 'string' && error.message.trim())
        || t('scheduledTasks.errorUnknown')
  }
}

export function jumpReasonMessage(reason: string | null | undefined, t: TranslateFn): string {
  switch (reason) {
    case 'chat_disabled': return t('scheduledTasks.jumpReasonChatDisabled')
    case 'work_disabled': return t('scheduledTasks.jumpReasonWorkDisabled')
    case 'work_unavailable': return t('scheduledTasks.jumpReasonWorkUnavailable')
    case 'work_thread_missing': return t('scheduledTasks.jumpReasonWorkThreadMissing')
    case 'not_started': return t('scheduledTasks.jumpReasonNotStarted')
    case 'no_receipt': return t('scheduledTasks.jumpReasonNoReceipt')
    case 'chat_unavailable': return t('scheduledTasks.jumpReasonChatUnavailable')
    case 'session_changed': return t('scheduledTasks.jumpReasonSessionChanged')
    case 'reply_pending': return t('scheduledTasks.jumpReasonReplyPending')
    default: return t('scheduledTasks.jumpReasonMessageNotFound')
  }
}
