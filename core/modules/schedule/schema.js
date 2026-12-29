/**
 * 大肥鱼内部日程 · 常量、错误码、文档校验。
 */

import { LIMITS } from '../../contracts/spec.js'

export const SCHEDULE_SCHEMA_VERSION = 1
export const DEFAULT_TIMEZONE = 'Asia/Shanghai'
export const DELIVERY_SESSION = 'session'

export const SCHEDULE_LIMITS = Object.freeze({
  ...LIMITS.schedule,
  backoffStepsMs: Object.freeze([60e3, 120e3, 300e3, 600e3, 900e3]),
})

export const INVALID_TARGETS = Object.freeze(['project_missing', 'thread_missing', 'thread_settled', 'project_changed'])
export const MISFIRE_POLICIES = Object.freeze(['skip', 'catchup_latest'])

export const FIRE_OUTCOMES = Object.freeze([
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
])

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
})

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/

export function scheduleError(code, message, extra) {
  const error = new Error(message || code)
  error.code = code
  if (extra && typeof extra === 'object') Object.assign(error, extra)
  return error
}

export function emptyScheduleDoc(timezoneDefault = DEFAULT_TIMEZONE) {
  return {
    schemaVersion: SCHEDULE_SCHEMA_VERSION,
    timezoneDefault: timezoneDefault || DEFAULT_TIMEZONE,
    items: [],
    fires: [],
  }
}

export function isValidClock(value) {
  return typeof value === 'string' && CLOCK.test(value)
}

export function isValidIsoInstant(value) {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms)
}

export function isValidTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false
  try {
    Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date())
    return true
  } catch {
    return false
  }
}

export function normalizeDaysOfWeek(value) {
  if (!Array.isArray(value) || value.length === 0) return null
  const set = new Set()
  for (const day of value) {
    if (!Number.isInteger(day) || day < 0 || day > 6) return null
    set.add(day)
  }
  return [...set].sort((a, b) => a - b)
}

export function validateScheduleDoc(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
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
  const items = raw.items.map((item, index) => validateItem(item, index, raw.timezoneDefault))
  if (new Set(items.map(item => item.id)).size !== items.length) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'duplicate schedule id')
  }
  const fires = raw.fires.map((fire, index) => validateFire(fire, index))
  if (raw.runs !== undefined) validateRuns(raw.runs)
  return {
    schemaVersion: SCHEDULE_SCHEMA_VERSION,
    timezoneDefault: raw.timezoneDefault,
    items,
    fires,
    ...(raw.runs && { runs: raw.runs }),
  }
}

function validateItem(item, index, timezoneDefault) {
  if (!item || typeof item !== 'object') throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] invalid`)
  const id = item.id
  if (typeof id !== 'string' || !id) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] missing id`)
  if (!Number.isInteger(item.version) || item.version < 1) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] bad version`)
  }
  if (typeof item.enabled !== 'boolean') throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] enabled`)
  if (typeof item.title !== 'string' || item.title.length === 0 || item.title.length > SCHEDULE_LIMITS.maxTitleChars) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] title`)
  }
  if (typeof item.prompt !== 'string' || item.prompt.length === 0 || item.prompt.length > SCHEDULE_LIMITS.maxPromptChars) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] prompt`)
  }
  if (item.delivery !== DELIVERY_SESSION) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] delivery`)
  if (item.actor === 'work') {
    const target = item.target
    if (!item.source || !target || typeof target.projectId !== 'string' || !target.projectId ||
        !(target.threadId === null || (typeof target.threadId === 'string' && target.threadId)) ||
        !Number.isSafeInteger(target.generation) || target.generation < 0 ||
        Object.keys(target).some(key => !['projectId', 'threadId', 'generation'].includes(key)) ||
        (item.pauseReason !== undefined && (item.enabled || !INVALID_TARGETS.includes(item.pauseReason)))) {
      throw scheduleError(ERROR_CODES.CORRUPT, 'invalid work target')
    }
  } else if ((item.actor !== undefined && item.actor !== 'yueyue') || item.target !== undefined || item.pauseReason !== undefined) {
    throw scheduleError(ERROR_CODES.CORRUPT, 'invalid schedule actor')
  }
  if (item.source !== undefined && !['owner', 'yueyue'].includes(item.source)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] source`)
  }
  if (item.misfirePolicy !== undefined && !MISFIRE_POLICIES.includes(item.misfirePolicy)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] misfirePolicy`)
  }
  if (item.catchUp !== undefined && typeof item.catchUp !== 'boolean') {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] catchUp`)
  }
  for (const key of ['nextFireAt', 'lastFiredAt', 'backoffUntil', 'backoffOriginAt', 'createdAt', 'updatedAt']) {
    if (item[key] != null && !isValidIsoInstant(item[key])) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] ${key}`)
  }
  if (item.activeFireId != null && (typeof item.activeFireId !== 'string' || !item.activeFireId)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] activeFireId`)
  }
  if (item.backoffStep != null && (!Number.isInteger(item.backoffStep) || item.backoffStep < 0)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] backoffStep`)
  }
  const recurrence = item.recurrence
  if (recurrence !== 'once' && recurrence !== 'daily' && recurrence !== 'weekly') {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] recurrence`)
  }
  const timezone = item.timezone ?? timezoneDefault
  if (!isValidTimeZone(timezone)) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] timezone`)
  if (recurrence === 'once') {
    if (!isValidIsoInstant(item.at)) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] once at`)
  } else if (!isValidClock(item.at)) {
    throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] clock at`)
  }
  let daysOfWeek
  if (recurrence === 'weekly') {
    daysOfWeek = normalizeDaysOfWeek(item.daysOfWeek)
    if (!daysOfWeek) throw scheduleError(ERROR_CODES.CORRUPT, `item[${index}] daysOfWeek`)
  }
  return {
    id,
    version: item.version,
    enabled: item.enabled,
    title: item.title,
    prompt: item.prompt,
    delivery: DELIVERY_SESSION,
    ...(item.source && { source: item.source }),
    ...(item.actor === 'work' && { actor: 'work', target: item.target }),
    ...(item.pauseReason && { pauseReason: item.pauseReason }),
    ...(item.misfirePolicy !== undefined && { misfirePolicy: item.misfirePolicy }),
    ...(item.catchUp === true && { catchUp: true }),
    recurrence,
    at: item.at,
    timezone,
    ...(daysOfWeek ? { daysOfWeek } : {}),
    nextFireAt: item.nextFireAt == null ? null : String(item.nextFireAt),
    lastFiredAt: item.lastFiredAt == null ? null : String(item.lastFiredAt),
    activeFireId: item.activeFireId == null ? null : String(item.activeFireId),
    backoffUntil: item.backoffUntil == null ? null : String(item.backoffUntil),
    backoffStep: Number.isInteger(item.backoffStep) ? item.backoffStep : 0,
    backoffOriginAt: item.backoffOriginAt == null ? null : String(item.backoffOriginAt),
    ...(item.createdAt != null && { createdAt: item.createdAt }),
    ...(item.updatedAt != null && { updatedAt: item.updatedAt }),
  }
}

function validateRuns(runs) {
  const ids = new Set(), waiting = new Set()
  const fields = ['id', 'taskId', 'title', 'actor', 'source', 'trigger', 'status', 'reason', 'delivery',
    'scheduledAt', 'createdAt', 'startedAt', 'endedAt', 'sessionId', 'epoch', 'messageId', 'projectId', 'threadId', 'turnId']
  const invalid = () => { throw scheduleError(ERROR_CODES.CORRUPT, 'invalid schedule runs') }
  if (!Array.isArray(runs)) invalid()
  for (const run of runs) {
    if (!run || typeof run !== 'object' || !['id', 'taskId', 'title'].every(k => typeof run[k] === 'string' && run[k]) ||
        ids.has(run.id) || !['work', 'yueyue'].includes(run.actor) || ![null, 'owner', 'yueyue'].includes(run.source) ||
        !['scheduled', 'catchup_latest', 'trial'].includes(run.trigger) ||
        !['queued', 'dispatching', 'running', 'success', 'failed', 'skipped', 'unknown'].includes(run.status) ||
        ![null, 'accepted', 'delivered'].includes(run.delivery) ||
        !isValidIsoInstant(run.scheduledAt) || !isValidIsoInstant(run.createdAt) ||
        [run.startedAt, run.endedAt].some(at => at !== null && !isValidIsoInstant(at)) ||
        [run.epoch, run.sessionId, run.messageId, run.reason].some(v => v !== null && (typeof v !== 'string' || !v))) invalid()
    if (Object.keys(run).some(key => !fields.includes(key)) || run.title.length > SCHEDULE_LIMITS.maxTitleChars) invalid()
    const pending = ['queued', 'dispatching'].includes(run.status)
    if ((pending || run.status === 'running') !== (run.endedAt === null)) invalid()
    const work = run.actor === 'work'
    if (work && (typeof run.projectId !== 'string' || !run.projectId || run.sessionId || run.epoch || run.messageId ||
        [run.threadId, run.turnId].some(id => id !== null && (typeof id !== 'string' || !id)))) invalid()
    if (!work && (run.projectId || run.threadId || run.turnId)) invalid()
    if (pending && ((!work && (!run.epoch || !run.sessionId)) || run.delivery || run.messageId || run.turnId || run.startedAt)) invalid()
    if (['running', 'success'].includes(run.status) || (run.status === 'failed' && run.delivery)) {
      if (!run.startedAt || !run.delivery || (work ? !run.threadId || !run.turnId : !run.epoch || !run.sessionId || !run.messageId)) invalid()
    }
    ids.add(run.id)
    if (run.status === 'queued') {
      if (waiting.has(run.taskId)) invalid()
      waiting.add(run.taskId)
    }
  }
}

function validateFire(fire, index) {
  if (!fire || typeof fire !== 'object') throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}]`)
  if (typeof fire.fireId !== 'string' || !fire.fireId || typeof fire.scheduleId !== 'string' || !fire.scheduleId) {
    throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}] ids`)
  }
  if (!FIRE_OUTCOMES.includes(fire.outcome)) throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}] outcome`)
  if (!isValidIsoInstant(fire.attemptedAt) || (fire.scheduledAt != null && !isValidIsoInstant(fire.scheduledAt))) {
    throw scheduleError(ERROR_CODES.CORRUPT, `fire[${index}] time`)
  }
  return {
    fireId: fire.fireId,
    scheduleId: fire.scheduleId,
    attemptedAt: fire.attemptedAt,
    ...(fire.scheduledAt && { scheduledAt: fire.scheduledAt }),
    ...(fire.catchUp === true && { catchUp: true }),
    outcome: fire.outcome,
  }
}

/**
 * @returns {{ fires: object[], overflow: boolean }}
 */
export function appendFireRecord(doc, record) {
  const fires = [...doc.fires, record]
  const protectedKeys = new Set()
  for (const item of doc.items) {
    if (item.activeFireId) protectedKeys.add(`${item.id}\0${item.activeFireId}`)
  }
  let overflow = false
  while (fires.length > SCHEDULE_LIMITS.maxFireRecords) {
    const idx = fires.findIndex((fire) => !protectedKeys.has(`${fire.scheduleId}\0${fire.fireId}`))
    if (idx < 0) {
      overflow = true
      break
    }
    fires.splice(idx, 1)
  }
  return { fires, overflow }
}

export function alreadyDelivered(doc, scheduleId, fireId) {
  return doc.fires.some(
    (fire) => fire.scheduleId === scheduleId && fire.fireId === fireId && fire.outcome === 'delivered',
  )
}

export function clearFireFields(item) {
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

export function toPublicError(error) {
  const code = error && typeof error.code === 'string' && Object.values(ERROR_CODES).includes(error.code)
    ? error.code
    : ERROR_CODES.INTERNAL
  const message =
    code === ERROR_CODES.INTERNAL
      ? '日程操作失败'
      : String((error && error.message) || code)
  return { code, message }
}

export function scheduleSource(item) {
  return {
    kind: 'chonkyfish-schedule',
    form: 'notice',
    scheduleId: item.id,
    fireId: item.activeFireId,
    title: item.title,
  }
}
