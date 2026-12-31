/**
 * 大肥鱼内部日程 · 常量、错误码、文档校验。
 */

import { LIMITS } from '../../contracts/spec.ts'
import type {
  ErrorCode,
  FireOutcome,
  FireRecord,
  InvalidTargetReason,
  MisfirePolicy,
  PublicError,
  Recurrence,
  RunDelivery,
  RunStatus,
  RunTrigger,
  ScheduleActor,
  ScheduleDoc,
  ScheduleError,
  ScheduleItem,
  ScheduleNoticeSource,
  ScheduleRun,
  ScheduleSourceKind,
  WorkTarget,
} from './types.ts'

export const SCHEDULE_SCHEMA_VERSION = 1 as const
export const DEFAULT_TIMEZONE = 'Asia/Shanghai' as const
export const DELIVERY_SESSION = 'session' as const

export const SCHEDULE_LIMITS = Object.freeze({
  ...LIMITS.schedule,
  backoffStepsMs: Object.freeze([60e3, 120e3, 300e3, 600e3, 900e3] as const),
})

export const INVALID_TARGETS: readonly InvalidTargetReason[] = Object.freeze([
  'project_missing',
  'thread_missing',
  'thread_settled',
  'project_changed',
] as const)

export const MISFIRE_POLICIES: readonly MisfirePolicy[] = Object.freeze(['skip', 'catchup_latest'] as const)

export const FIRE_OUTCOMES: readonly FireOutcome[] = Object.freeze([
  'delivered',
  'accepted',
  'queued',
  'skipped',
  'skipped_busy',
  'skipped_no_session',
  'flush_failed',
  'skipped_missed_on_boot',
  'skipped_missed',
  'unknown',
  'dropped_crossed_slot',
] as const)

export const ERROR_CODES = Object.freeze({
  VALIDATION: 'VALIDATION',
  NOT_FOUND: 'NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  ONCE_IN_PAST: 'ONCE_IN_PAST',
  INVALID_TARGET: 'INVALID_TARGET',
  WORK_UNAVAILABLE: 'WORK_UNAVAILABLE',
  LIMIT_REACHED: 'LIMIT_REACHED',
  DISABLED: 'DISABLED',
  INTERNAL: 'INTERNAL',
  CORRUPT: 'CORRUPT',
} as const)

const INVALID_TARGET_SET: ReadonlySet<string> = new Set(INVALID_TARGETS)
const MISFIRE_POLICY_SET: ReadonlySet<string> = new Set(MISFIRE_POLICIES)
const FIRE_OUTCOME_SET: ReadonlySet<string> = new Set(FIRE_OUTCOMES)
const ERROR_CODE_SET: ReadonlySet<string> = new Set(Object.values(ERROR_CODES))
const SOURCE_SET: ReadonlySet<string> = new Set<ScheduleSourceKind>(['owner', 'yueyue'])
const RUN_ACTOR_SET: ReadonlySet<string> = new Set<ScheduleActor>(['work', 'yueyue'])
const RUN_TRIGGER_SET: ReadonlySet<string> = new Set<RunTrigger>(['scheduled', 'catchup_latest', 'trial'])
const RUN_STATUS_SET: ReadonlySet<string> = new Set<RunStatus>([
  'queued',
  'dispatching',
  'running',
  'success',
  'failed',
  'skipped',
  'unknown',
])
const RUN_DELIVERY_SET: ReadonlySet<string> = new Set<RunDelivery>(['accepted', 'delivered'])
const WORK_TARGET_FIELDS: ReadonlySet<string> = new Set(['projectId', 'threadId', 'generation'])
const ITEM_TIME_FIELDS = ['nextFireAt', 'lastFiredAt', 'backoffUntil', 'backoffOriginAt', 'createdAt', 'updatedAt'] as const
const RUN_FIELDS: ReadonlySet<string> = new Set([
  'id', 'taskId', 'title', 'actor', 'source', 'trigger', 'status', 'reason', 'delivery',
  'scheduledAt', 'createdAt', 'startedAt', 'endedAt', 'sessionId', 'epoch', 'messageId',
  'projectId', 'threadId', 'turnId',
])

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/
const MAX_CACHED_TIMEZONES = 256
const validTimeZones = new Set<string>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isNullableNonEmptyString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value)
}

function isNullableIso(value: unknown): value is string | null {
  return value === null || isValidIsoInstant(value)
}

export function isInvalidTargetReason(value: unknown): value is InvalidTargetReason {
  return typeof value === 'string' && INVALID_TARGET_SET.has(value)
}

export function isMisfirePolicy(value: unknown): value is MisfirePolicy {
  return typeof value === 'string' && MISFIRE_POLICY_SET.has(value)
}

export function isRecurrence(value: unknown): value is Recurrence {
  return value === 'once' || value === 'daily' || value === 'weekly'
}

export function scheduleError(code: ErrorCode, message?: string, extra?: Record<string, unknown>): ScheduleError {
  const error = new Error(message || code) as ScheduleError
  error.code = code
  if (extra && typeof extra === 'object') Object.assign(error, extra)
  return error
}

export function emptyScheduleDoc(timezoneDefault: string = DEFAULT_TIMEZONE): ScheduleDoc {
  return {
    schemaVersion: SCHEDULE_SCHEMA_VERSION,
    timezoneDefault: timezoneDefault || DEFAULT_TIMEZONE,
    items: [],
    fires: [],
  }
}

export function isValidClock(value: unknown): value is string {
  return typeof value === 'string' && CLOCK.test(value)
}

export function isValidIsoInstant(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  if (validTimeZones.has(value)) return true
  try {
    // 构造 Intl.DateTimeFormat 已校验 IANA 时区，无需额外格式化当前时间。
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    if (validTimeZones.size < MAX_CACHED_TIMEZONES) validTimeZones.add(value)
    return true
  } catch {
    return false
  }
}

export function normalizeDaysOfWeek(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const set = new Set<number>()
  for (const day of value) {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) return null
    set.add(day)
  }
  return [...set].sort((a, b) => a - b)
}

export function validateScheduleDoc(raw: unknown): ScheduleDoc {
  if (!isRecord(raw) || Array.isArray(raw)) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'schedule.json root must be an object')
  }
  if (raw.schemaVersion !== SCHEDULE_SCHEMA_VERSION) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'unsupported schedule schemaVersion')
  }
  if (!isValidTimeZone(raw.timezoneDefault)) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'invalid timezoneDefault')
  }
  if (!Array.isArray(raw.items) || !Array.isArray(raw.fires)) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'items/fires must be arrays')
  }
  if (raw.items.length > SCHEDULE_LIMITS.maxItems) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'too many schedule items')
  }
  const seenIds = new Set<string>()
  const items = raw.items.map((item, index) => {
    const validated = validateItem(item, index, raw.timezoneDefault as string)
    if (seenIds.has(validated.id)) throw scheduleError(ERROR_CODES.CORRUPT, 'duplicate schedule id')
    seenIds.add(validated.id)
    return validated
  })
  const fires = raw.fires.map((fire, index) => validateFire(fire, index))
  const runs = raw.runs !== undefined ? validateRuns(raw.runs) : undefined
  return {
    schemaVersion: SCHEDULE_SCHEMA_VERSION,
    timezoneDefault: raw.timezoneDefault,
    items,
    fires,
    ...(runs && { runs }),
  }
}

function validateWorkTarget(raw: unknown): WorkTarget | null {
  if (!isRecord(raw)) return null
  if (!isNonEmptyString(raw.projectId)) return null
  if (!isNullableNonEmptyString(raw.threadId)) return null
  if (typeof raw.generation !== 'number' || !Number.isSafeInteger(raw.generation) || raw.generation < 0) return null
  for (const key of Object.keys(raw)) {
    if (!WORK_TARGET_FIELDS.has(key)) return null
  }
  return { projectId: raw.projectId, threadId: raw.threadId, generation: raw.generation }
}

function validateItem(item: unknown, index: number, timezoneDefault: string): ScheduleItem {
  if (!isRecord(item)) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] invalid`)
  const id = item.id
  if (!isNonEmptyString(id)) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] missing id`)
  if (typeof item.version !== 'number' || !Number.isInteger(item.version) || item.version < 1) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] bad version`)
  }
  if (typeof item.enabled !== 'boolean') throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] enabled`)
  if (!isNonEmptyString(item.title) || item.title.length > SCHEDULE_LIMITS.maxTitleChars) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] title`)
  }
  if (!isNonEmptyString(item.prompt) || item.prompt.length > SCHEDULE_LIMITS.maxPromptChars) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] prompt`)
  }
  if (item.delivery !== DELIVERY_SESSION) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] delivery`)
  if (item.source !== undefined && (typeof item.source !== 'string' || !SOURCE_SET.has(item.source))) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] source`)
  }
  const source = item.source as ScheduleSourceKind | undefined
  let workTarget: WorkTarget | undefined
  let pauseReason: InvalidTargetReason | undefined
  if (item.actor === 'work') {
    const target = validateWorkTarget(item.target)
    if (!source || !target || (item.pauseReason !== undefined && (item.enabled || !isInvalidTargetReason(item.pauseReason)))) {
      throw scheduleError(ERROR_CODES.CORRUPT, 'invalid work target')
    }
    workTarget = target
    pauseReason = item.pauseReason
  } else if ((item.actor !== undefined && item.actor !== 'yueyue') || item.target !== undefined || item.pauseReason !== undefined) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'invalid schedule actor')
  }
  if (item.misfirePolicy !== undefined && !isMisfirePolicy(item.misfirePolicy)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] misfirePolicy`)
  }
  if (item.catchUp !== undefined && typeof item.catchUp !== 'boolean') {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] catchUp`)
  }
  for (const key of ITEM_TIME_FIELDS) {
    if (item[key] != null && !isValidIsoInstant(item[key])) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] ${key}`)
  }
  if (item.activeFireId != null && !isNonEmptyString(item.activeFireId)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] activeFireId`)
  }
  if (item.backoffStep != null && (typeof item.backoffStep !== 'number' || !Number.isInteger(item.backoffStep) || item.backoffStep < 0)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] backoffStep`)
  }
  const recurrence = item.recurrence
  if (!isRecurrence(recurrence)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] recurrence`)
  }
  const timezone = item.timezone ?? timezoneDefault
  if (!isValidTimeZone(timezone)) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] timezone`)
  if (recurrence === 'once') {
    if (!isValidIsoInstant(item.at)) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] once at`)
  } else if (!isValidClock(item.at)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] clock at`)
  }
  let daysOfWeek: number[] | undefined
  if (recurrence === 'weekly') {
    const normalized = normalizeDaysOfWeek(item.daysOfWeek)
    if (!normalized) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] daysOfWeek`)
    daysOfWeek = normalized
  }
  const shared = {
    id,
    version: item.version,
    enabled: item.enabled,
    title: item.title,
    prompt: item.prompt,
    delivery: DELIVERY_SESSION,
    ...(item.misfirePolicy !== undefined && { misfirePolicy: item.misfirePolicy as MisfirePolicy }),
    ...(item.catchUp === true && { catchUp: true as const }),
    recurrence,
    at: item.at,
    timezone,
    ...(daysOfWeek ? { daysOfWeek } : {}),
    nextFireAt: item.nextFireAt == null ? null : String(item.nextFireAt),
    lastFiredAt: item.lastFiredAt == null ? null : String(item.lastFiredAt),
    activeFireId: item.activeFireId == null ? null : String(item.activeFireId),
    backoffUntil: item.backoffUntil == null ? null : String(item.backoffUntil),
    backoffStep: typeof item.backoffStep === 'number' && Number.isInteger(item.backoffStep) ? item.backoffStep : 0,
    backoffOriginAt: item.backoffOriginAt == null ? null : String(item.backoffOriginAt),
    ...(typeof item.createdAt === 'string' && { createdAt: item.createdAt }),
    ...(typeof item.updatedAt === 'string' && { updatedAt: item.updatedAt }),
  }
  if (item.actor === 'work' && source && workTarget) {
    return {
      ...shared,
      source,
      actor: 'work',
      target: workTarget,
      ...(pauseReason && { pauseReason }),
    }
  }
  return {
    ...shared,
    ...(source && { source }),
  }
}

function assertValidRun(run: unknown, ids: Set<string>, waiting: Set<string>): asserts run is ScheduleRun {
  const invalid = (): never => {
    throw scheduleError(ERROR_CODES.CORRUPT, 'invalid schedule runs')
  }
  if (!isRecord(run)) return invalid()
  if (
    !isNonEmptyString(run.id) ||
    !isNonEmptyString(run.taskId) ||
    !isNonEmptyString(run.title) ||
    ids.has(run.id) ||
    typeof run.actor !== 'string' || !RUN_ACTOR_SET.has(run.actor) ||
    (run.source !== null && (typeof run.source !== 'string' || !SOURCE_SET.has(run.source))) ||
    typeof run.trigger !== 'string' || !RUN_TRIGGER_SET.has(run.trigger) ||
    typeof run.status !== 'string' || !RUN_STATUS_SET.has(run.status) ||
    (run.delivery !== null && (typeof run.delivery !== 'string' || !RUN_DELIVERY_SET.has(run.delivery))) ||
    !isValidIsoInstant(run.scheduledAt) ||
    !isValidIsoInstant(run.createdAt) ||
    !isNullableIso(run.startedAt) ||
    !isNullableIso(run.endedAt) ||
    !isNullableNonEmptyString(run.epoch) ||
    !isNullableNonEmptyString(run.sessionId) ||
    !isNullableNonEmptyString(run.messageId) ||
    !isNullableNonEmptyString(run.reason)
  ) return invalid()
  if (run.title.length > SCHEDULE_LIMITS.maxTitleChars) return invalid()
  for (const key of Object.keys(run)) {
    if (!RUN_FIELDS.has(key)) return invalid()
  }
  const pending = run.status === 'queued' || run.status === 'dispatching'
  if ((pending || run.status === 'running') !== (run.endedAt === null)) return invalid()
  const work = run.actor === 'work'
  if (
    work && (
      !isNonEmptyString(run.projectId) ||
      run.sessionId ||
      run.epoch ||
      run.messageId ||
      !isNullableNonEmptyString(run.threadId) ||
      !isNullableNonEmptyString(run.turnId)
    )
  ) return invalid()
  if (!work && (run.projectId || run.threadId || run.turnId)) return invalid()
  if (pending && ((!work && (!run.epoch || !run.sessionId)) || run.delivery || run.messageId || run.turnId || run.startedAt)) {
    return invalid()
  }
  if (run.status === 'running' || run.status === 'success' || (run.status === 'failed' && run.delivery)) {
    if (!run.startedAt || !run.delivery || (work ? !run.threadId || !run.turnId : !run.epoch || !run.sessionId || !run.messageId)) {
      return invalid()
    }
  }
  ids.add(run.id)
  if (run.status === 'queued') {
    if (waiting.has(run.taskId)) return invalid()
    waiting.add(run.taskId)
  }
}

function validateRuns(runs: unknown): ScheduleRun[] {
  if (!Array.isArray(runs)) throw scheduleError(ERROR_CODES.CORRUPT, 'invalid schedule runs')
  const ids = new Set<string>()
  const waiting = new Set<string>()
  const result: ScheduleRun[] = []
  for (const run of runs) {
    assertValidRun(run, ids, waiting)
    result.push(run)
  }
  return result
}

function validateFire(fire: unknown, index: number): FireRecord {
  if (!isRecord(fire)) throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}]`)
  if (!isNonEmptyString(fire.fireId) || !isNonEmptyString(fire.scheduleId)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}] ids`)
  }
  if (typeof fire.outcome !== 'string' || !FIRE_OUTCOME_SET.has(fire.outcome)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}] outcome`)
  }
  if (!isValidIsoInstant(fire.attemptedAt) || (fire.scheduledAt != null && !isValidIsoInstant(fire.scheduledAt))) {
    throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}] time`)
  }
  return {
    fireId: fire.fireId,
    scheduleId: fire.scheduleId,
    attemptedAt: fire.attemptedAt,
    ...(typeof fire.scheduledAt === 'string' && fire.scheduledAt && { scheduledAt: fire.scheduledAt }),
    ...(fire.catchUp === true && { catchUp: true as const }),
    outcome: fire.outcome as FireOutcome,
  }
}

export function appendFireRecord(
  doc: Pick<ScheduleDoc, 'items' | 'fires'>,
  record: FireRecord,
): { fires: FireRecord[]; overflow: boolean } {
  const fires = [...doc.fires, record]
  let excess = fires.length - SCHEDULE_LIMITS.maxFireRecords
  if (excess <= 0) return { fires, overflow: false }

  const active = new Set<string>()
  for (const item of doc.items) {
    if (item.activeFireId) active.add(`${item.id}\0${item.activeFireId}`)
  }
  const removable = (fire: FireRecord) => !active.has(`${fire.scheduleId}\0${fire.fireId}`)
  // 正常追加至多超出一条。旧库若已超限，按相同的先后顺序一次过滤。
  if (excess === 1) {
    const index = fires.findIndex(removable)
    if (index >= 0) fires.splice(index, 1)
    return { fires, overflow: index < 0 }
  }
  const kept = fires.filter(fire => {
    if (!excess || !removable(fire)) return true
    excess--
    return false
  })
  return { fires: kept, overflow: excess > 0 }
}

export function alreadyDelivered(doc: Pick<ScheduleDoc, 'fires'>, scheduleId: string, fireId: string): boolean {
  return doc.fires.some(
    (fire) => fire.scheduleId === scheduleId && fire.fireId === fireId && fire.outcome === 'delivered',
  )
}

export function clearFireFields<T extends ScheduleItem>(item: T): T {
  const next = {
    ...item,
    activeFireId: null,
    backoffUntil: null,
    backoffStep: 0,
    backoffOriginAt: null,
  }
  delete next.catchUp
  return next
}

export function toPublicError(error: unknown): PublicError {
  const rawCode = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  const code: ErrorCode = ERROR_CODE_SET.has(rawCode) ? (rawCode as ErrorCode) : ERROR_CODES.INTERNAL
  const rawMessage = isRecord(error) ? error.message : ''
  const message = code === ERROR_CODES.INTERNAL ? '日程操作失败' : String(rawMessage || code)
  return { code, message }
}

export function scheduleSource(item: Pick<ScheduleItem, 'id' | 'activeFireId' | 'title'>): ScheduleNoticeSource {
  return {
    kind: 'chonkyfish-schedule',
    form: 'notice',
    scheduleId: item.id,
    fireId: item.activeFireId,
    title: item.title,
  }
}
