/**
 * Pure view, validation, formatting, filtering, and turn-matching helpers for Scheduled Tasks UI.
 * Bound to core/modules/schedule contracts (Sunday = 0, no `source` writes, strict field allowlist).
 */

export const DISPLAY_WEEKDAYS = Object.freeze([1, 2, 3, 4, 5, 6, 0])

export const COMMON_TIMEZONES = Object.freeze([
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

export const ACTOR_REGISTRY = Object.freeze({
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

export function actorOf(item) {
  return item?.actor === 'work' ? 'work' : 'yueyue'
}

export function isValidTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false
  try {
    Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).format(new Date())
    return true
  } catch {
    return false
  }
}

export function isValidClock(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.trim())
}

export function isValidDateTimeLocal(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.trim())
}

export function normalizeDaysOfWeek(days) {
  if (!Array.isArray(days)) return []
  const unique = new Set()
  for (const day of days) {
    if (Number.isInteger(day) && day >= 0 && day <= 6) unique.add(day)
  }
  return [...unique].sort((a, b) => a - b)
}

export function toggleWeekday(days, day) {
  if (!Number.isInteger(day) || day < 0 || day > 6) return normalizeDaysOfWeek(days)
  const set = new Set(normalizeDaysOfWeek(days))
  if (set.has(day)) set.delete(day)
  else set.add(day)
  return [...set].sort((a, b) => a - b)
}

export function formatDateTimeInputInZone(isoString, timeZone) {
  if (!isoString) return ''
  const ms = Date.parse(isoString)
  if (!Number.isFinite(ms)) return ''
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC'
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const pick = type => parts.find(p => p.type === type)?.value || '00'
  return `${pick('year')}-${pick('month')}-${pick('day')}T${pick('hour')}:${pick('minute')}`
}

export function defaultOnceAtInZone(timeZone, nowMs = Date.now()) {
  return formatDateTimeInputInZone(new Date(nowMs + 3600_000).toISOString(), timeZone)
}

export function formatDateTimeInZone(isoString, timeZone, locale = 'zh-CN') {
  if (!isoString) return ''
  const ms = Date.parse(isoString)
  if (!Number.isFinite(ms)) return ''
  const tz = isValidTimeZone(timeZone) ? timeZone : undefined
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      ...(tz ? { timeZone: tz } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms))
  } catch {
    return isoString
  }
}

export function formatDuration(startedAt, endedAt, t) {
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

export function formatScheduleSummary(item, t) {
  if (!item) return ''
  const tz = item.timezone || 'Asia/Shanghai'
  if (item.recurrence === 'once') {
    return `${t('scheduledTasks.recurrenceOnce')} · ${formatDateTimeInputInZone(item.at, tz).replace('T', ' ') || item.at}`
  }
  if (item.recurrence === 'daily') {
    return `${t('scheduledTasks.recurrenceDaily')} · ${item.at}`
  }
  const days = normalizeDaysOfWeek(item.daysOfWeek)
  const ordered = DISPLAY_WEEKDAYS.filter(day => days.includes(day))
  const sep = t('composer.listSeparator')
  const dayText = ordered.map(day => t(`scheduledTasks.weekday${day}`)).join(sep)
  return `${t('scheduledTasks.recurrenceWeekly')} · ${item.at}${dayText ? ` · ${dayText}` : ''}`
}

export function validateTaskForm(form, limits = {}) {
  const maxTitle = Number.isSafeInteger(limits.maxTitleChars) ? limits.maxTitleChars : 80
  const maxPrompt = Number.isSafeInteger(limits.maxPromptChars) ? limits.maxPromptChars : 2000
  const errors = {}
  const actor = form?.actor === 'work' ? 'work' : 'yueyue'
  if (!ACTOR_REGISTRY[actor]?.canCreate) {
    errors.actor = 'scheduledTasks.errorValidation'
  }
  const title = typeof form?.title === 'string' ? form.title.trim() : ''
  if (!title) errors.title = 'scheduledTasks.validationTitleRequired'
  else if (Array.from(title).length > maxTitle) errors.title = 'scheduledTasks.validationTitleTooLong'

  const rawPrompt = typeof form?.prompt === 'string' ? form.prompt : ''
  const prompt = rawPrompt.trim()
  if (!prompt) errors.prompt = 'scheduledTasks.validationPromptRequired'
  else if (Array.from(prompt).length > maxPrompt) errors.prompt = 'scheduledTasks.validationPromptTooLong'
  else if (actor === 'work' && (WORK_DANGEROUS_CHARS.test(rawPrompt) || WORK_NATIVE_SLASH.test(prompt) || WORK_SLASH_START.test(prompt))) {
    errors.prompt = 'scheduledTasks.validationWorkPromptCommand'
  }

  let target = null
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

  const recurrence = form?.recurrence
  if (!['once', 'daily', 'weekly'].includes(recurrence)) {
    errors.recurrence = 'scheduledTasks.errorValidation'
  }
  const at = typeof form?.at === 'string' ? form.at.trim() : ''
  if (recurrence === 'once') {
    if (!isValidDateTimeLocal(at)) errors.at = 'scheduledTasks.validationOnceRequired'
  } else if (!isValidClock(at)) {
    errors.at = 'scheduledTasks.validationTimeRequired'
  }
  const daysOfWeek = normalizeDaysOfWeek(form?.daysOfWeek)
  if (recurrence === 'weekly' && daysOfWeek.length === 0) {
    errors.daysOfWeek = 'scheduledTasks.validationWeekdaysRequired'
  }
  const timezone = typeof form?.timezone === 'string' ? form.timezone.trim() : ''
  if (!isValidTimeZone(timezone)) {
    errors.timezone = 'scheduledTasks.validationTimezoneInvalid'
  }
  const misfirePolicy = form?.misfirePolicy === 'catchup_latest' ? 'catchup_latest' : 'skip'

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

export function buildCreatePayload(form, limits = {}) {
  const checked = validateTaskForm(form, limits)
  if (!checked.ok) return checked
  const { actor, target, title, prompt, recurrence, at, timezone, daysOfWeek, misfirePolicy } = checked.normalized
  const payload = {
    action: 'create',
    actor,
    ...(actor === 'work' ? { target } : {}),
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

function sameArray(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function buildUpdatePayload(original, form, limits = {}, { reselectTarget = false } = {}) {
  if (!original || !original.id || !Number.isSafeInteger(original.version)) {
    return { ok: false, errors: { form: 'scheduledTasks.errorValidation' } }
  }
  const lockedActor = actorOf(original)
  const checked = validateTaskForm({ ...form, actor: lockedActor }, limits)
  if (!checked.ok) return checked
  const next = checked.normalized
  const changes = {}

  if (next.title !== original.title) changes.title = next.title
  if (next.prompt !== original.prompt) changes.prompt = next.prompt

  const origTimezone = original.timezone || 'Asia/Shanghai'
  if (next.timezone !== origTimezone) changes.timezone = next.timezone

  const origPolicy = original.misfirePolicy === 'catchup_latest' ? 'catchup_latest' : 'skip'
  if (next.misfirePolicy !== origPolicy) changes.misfirePolicy = next.misfirePolicy

  const recurrenceChanged = next.recurrence !== original.recurrence
  if (recurrenceChanged) changes.recurrence = next.recurrence

  const origAtFormatted = original.recurrence === 'once'
    ? formatDateTimeInputInZone(original.at, origTimezone)
    : original.at
  if (recurrenceChanged || next.at !== origAtFormatted || (next.recurrence === 'once' && next.timezone !== origTimezone)) {
    changes.at = next.at
  }

  if (next.recurrence === 'weekly') {
    const origDays = normalizeDaysOfWeek(original.daysOfWeek)
    if (recurrenceChanged || !sameArray(next.daysOfWeek, origDays)) {
      changes.daysOfWeek = next.daysOfWeek
    }
  }

  if (lockedActor === 'work' && next.target) {
    const origProjectId = original.target?.projectId || ''
    const origThreadId = original.target?.threadId ?? null
    const nextThreadId = next.target.threadId ?? null
    const targetChanged = next.target.projectId !== origProjectId || nextThreadId !== origThreadId
    if (reselectTarget || targetChanged) {
      changes.target = {
        projectId: next.target.projectId,
        ...(nextThreadId ? { threadId: nextThreadId } : {}),
      }
    }
  }

  if (Object.keys(changes).length === 0) {
    return { ok: true, changed: false, payload: null }
  }
  return {
    ok: true,
    changed: true,
    payload: {
      action: 'update',
      id: original.id,
      version: original.version,
      ...changes,
    },
  }
}

export function filterTasks(items, { actor = 'all', query = '', actorNames = {}, projectNames = {} } = {}) {
  const list = Array.isArray(items) ? items : []
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  return list.filter(item => {
    const role = actorOf(item)
    if (actor !== 'all' && role !== actor) return false
    if (!q) return true
    const actorLabel = String(actorNames[role] || role).toLowerCase()
    const projectLabel = role === 'work' && item.target?.projectId
      ? String(projectNames[item.target.projectId] || '').toLowerCase()
      : ''
    const hay = `${item.title || ''}\n${item.prompt || ''}\n${actorLabel}\n${projectLabel}`.toLowerCase()
    return hay.includes(q)
  })
}

export function filterRuns(runs, { actor = 'all', status = 'all' } = {}) {
  const list = Array.isArray(runs) ? runs : []
  return list.filter(run => {
    const role = actorOf(run)
    if (actor !== 'all' && role !== actor) return false
    if (status === 'all') return true
    if (status === 'running') return run.status === 'running' || run.status === 'dispatching'
    return run.status === status
  })
}

export function hasActiveRuns(runs) {
  return Array.isArray(runs) && runs.some(run =>
    run && (run.status === 'queued' || run.status === 'dispatching' || run.status === 'running'))
}

export function resolveRunJumpTarget(run, chatSnapshot, { chatActive = true, workActive = true } = {}) {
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

export function describeSource(source, companionName, t, actor = 'yueyue') {
  if (source === 'owner') return t('scheduledTasks.sourceOwner')
  if (source === 'yueyue' && actor === 'work') return t('scheduledTasks.sourceDelegated', { name: companionName })
  if (source === 'yueyue') return t('scheduledTasks.sourceYueyue', { name: companionName })
  return t('scheduledTasks.sourceUnknown')
}

export function describePauseReason(pauseReason, t) {
  if (!pauseReason) return ''
  const key = `scheduledTasks.pauseReason.${pauseReason}`
  const text = t(key)
  return text === key ? pauseReason : text
}

export function describeRunStatus(status, t) {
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

export function describeRunTrigger(trigger, t) {
  if (trigger === 'trial') return t('scheduledTasks.triggerTrial')
  if (trigger === 'catchup_latest') return t('scheduledTasks.triggerCatchup')
  return t('scheduledTasks.triggerScheduled')
}

export function describeDeliveryReceipt(delivery, t) {
  if (delivery === 'accepted') return t('scheduledTasks.deliveryAccepted')
  if (delivery === 'delivered') return t('scheduledTasks.deliveryDelivered')
  return t('scheduledTasks.deliveryNone')
}

export function describeRunReason(reason, t) {
  if (!reason) return ''
  const key = `scheduledTasks.reason.${reason}`
  const text = t(key)
  return text === key ? reason : text
}

export function mapErrorMessage(error, t) {
  const code = error?.code || (typeof error === 'string' ? error : '')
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
      return (typeof error?.message === 'string' && error.message.trim()) || t('scheduledTasks.errorUnknown')
  }
}

export function jumpReasonMessage(reason, t) {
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
