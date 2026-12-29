/**
 * 日程服务：CRUD、missSkip、mark*、fires 幂等。
 */

import { randomUUID } from 'node:crypto'

import {
  DELIVERY_SESSION,
  DEFAULT_TIMEZONE,
  ERROR_CODES,
  MISFIRE_POLICIES,
  SCHEDULE_LIMITS,
  alreadyDelivered,
  appendFireRecord,
  clearFireFields,
  emptyScheduleDoc,
  isValidClock,
  isValidTimeZone,
  normalizeDaysOfWeek,
  scheduleError,
  scheduleSource,
} from './schema.js'
import { computeNextFireAt, dueSlot, parseOnceAt } from './next-fire.js'
import { applyTransientSkip, dropCurrentSlot, logicalSlotEndMs } from './backoff.js'
import { retryExpired, nextScanTime } from './algorithms/recurrence.js'
import { addRun, cancelQueued, createRunQueue, needsWorkCheck, recoverRuns } from './runs.js'

function misfirePolicy(value = 'skip') {
  if (!MISFIRE_POLICIES.includes(value)) throw scheduleError(ERROR_CODES.VALIDATION, 'misfirePolicy 无效')
  return value
}

function requireWriter(item, checkOwner) {
  checkOwner?.()
  if (item?.actor === 'work' && !checkOwner) throw scheduleError(ERROR_CODES.NOT_FOUND, '日程不存在')
  if (item?.source === 'owner' && !checkOwner) throw scheduleError(ERROR_CODES.DISABLED, '主人创建的任务仅限主人管理')
}

/**
 * @param {{
 *   repository: { load: Function, update: Function, isCorrupt?: Function },
 *   now?: () => number,
 *   idFactory?: () => string,
 *   trackRuns?: boolean,
 * }} options
 */
export function createScheduleService({
  repository,
  now = () => Date.now(),
  idFactory = () => randomUUID(),
  trackRuns = false,
  warn = () => {},
} = {}) {
  if (!repository) throw new Error('schedule repository required')
  let bootMissSkipDone = false
  const runs = trackRuns ? createRunQueue({ repository, stamp, idFactory }) : null

  function noteFireOverflow(overflow) {
    if (overflow) {
      try {
        warn('[chonkyfish/schedule] fires log exceeded maxFireRecords; protected active fireIds retained')
      } catch {
        /* ignore */
      }
    }
  }

  function stamp() {
    return new Date(now()).toISOString()
  }

  async function loadDoc() {
    if (repository.isCorrupt?.()) {
      throw scheduleError(ERROR_CODES.INTERNAL, 'schedule store corrupt')
    }
    try {
      return await repository.load()
    } catch (error) {
      if (error && error.code === ERROR_CODES.CORRUPT) {
        throw scheduleError(ERROR_CODES.INTERNAL, 'schedule store corrupt')
      }
      throw error
    }
  }

  function projectItem(item) {
    // daysOfWeek 仅 weekly 有值；once/daily 必须是 null，不能是 undefined
    // （工具输出要求 lossless JSON，undefined 会触发 invalid output）
    return {
      id: item.id,
      version: item.version,
      enabled: item.enabled,
      title: item.title,
      prompt: item.prompt,
      delivery: item.delivery,
      actor: item.actor ?? 'yueyue',
      ...(item.actor === 'work' && { target: item.target, pauseReason: item.pauseReason ?? null }),
      source: item.source ?? null,
      recurrence: item.recurrence,
      misfirePolicy: item.misfirePolicy ?? 'skip',
      at: item.at,
      timezone: item.timezone,
      daysOfWeek: Array.isArray(item.daysOfWeek) ? item.daysOfWeek : null,
      nextFireAt: item.nextFireAt ?? null,
      lastFiredAt: item.lastFiredAt ?? null,
      activeFireId: item.activeFireId ?? null,
      backoffUntil: item.backoffUntil ?? null,
      backoffStep: item.backoffStep ?? 0,
      backoffOriginAt: item.backoffOriginAt ?? null,
      createdAt: item.createdAt ?? '',
      updatedAt: item.updatedAt ?? '',
    }
  }

  async function list({ enabledOnly = false } = {}, managed = false) {
    const doc = await loadDoc()
    const items = doc.items.filter(item => (managed || item.actor !== 'work') && (!enabledOnly || item.enabled))
    return { ok: true, action: 'list', timezoneDefault: doc.timezoneDefault, items: items.map(projectItem) }
  }

  async function create(input, checkOwner, delegated = false) {
    if (!checkOwner && (input?.actor === 'work' || input?.target || input?.projectId || input?.threadId)) {
      throw scheduleError(ERROR_CODES.VALIDATION, '日程工具不能操作工作台任务')
    }
    const docPreview = await loadDoc()
    if (docPreview.items.length >= SCHEDULE_LIMITS.maxItems) {
      throw scheduleError(ERROR_CODES.LIMIT_REACHED, '日程数量已达上限')
    }
    const built = buildNewItem(input, docPreview.timezoneDefault, now())
    built.source = checkOwner && !delegated ? 'owner' : 'yueyue'
    if (input.actor === 'work') Object.assign(built, { actor: 'work', target: input.target })
    const saved = await repository.update((doc) => {
      checkOwner?.()
      if (doc.items.length >= SCHEDULE_LIMITS.maxItems) {
        throw scheduleError(ERROR_CODES.LIMIT_REACHED, '日程数量已达上限')
      }
      doc.items.push(built)
      return doc
    })
    const item = saved.items.find((row) => row.id === built.id)
    return { ok: true, action: 'create', item: projectItem(item) }
  }

  function buildNewItem(input, timezoneDefault, nowMs) {
    if (!input || typeof input !== 'object') throw scheduleError(ERROR_CODES.VALIDATION, '无效参数')
    const title = String(input.title || '').trim()
    const prompt = String(input.prompt || '').trim()
    if (!title || title.length > SCHEDULE_LIMITS.maxTitleChars) {
      throw scheduleError(ERROR_CODES.VALIDATION, 'title 无效')
    }
    if (!prompt || prompt.length > SCHEDULE_LIMITS.maxPromptChars) {
      throw scheduleError(ERROR_CODES.VALIDATION, 'prompt 无效')
    }
    const recurrence = input.recurrence
    if (recurrence !== 'once' && recurrence !== 'daily' && recurrence !== 'weekly') {
      throw scheduleError(ERROR_CODES.VALIDATION, 'recurrence 无效')
    }
    const timezone = input.timezone ? String(input.timezone) : timezoneDefault || DEFAULT_TIMEZONE
    if (!isValidTimeZone(timezone)) throw scheduleError(ERROR_CODES.VALIDATION, 'timezone 无效')

    let at
    let daysOfWeek
    if (recurrence === 'once') {
      at = parseOnceAt(input.at, timezone)
      if (!at) throw scheduleError(ERROR_CODES.VALIDATION, 'once.at 无效')
      if (!(Date.parse(at) > nowMs)) throw scheduleError(ERROR_CODES.ONCE_IN_PAST, 'once 时刻必须晚于现在')
    } else {
      at = String(input.at || '').trim()
      if (!isValidClock(at)) throw scheduleError(ERROR_CODES.VALIDATION, 'at 须为 HH:mm')
      if (recurrence === 'weekly') {
        daysOfWeek = normalizeDaysOfWeek(input.daysOfWeek)
        if (!daysOfWeek) throw scheduleError(ERROR_CODES.VALIDATION, 'weekly 需要有效 daysOfWeek')
      }
    }

    const base = {
      id: idFactory(),
      version: 1,
      enabled: true,
      title,
      prompt,
      delivery: DELIVERY_SESSION,
      misfirePolicy: misfirePolicy(input.misfirePolicy),
      recurrence,
      at,
      timezone,
      ...(daysOfWeek ? { daysOfWeek } : {}),
      nextFireAt: null,
      lastFiredAt: null,
      activeFireId: null,
      backoffUntil: null,
      backoffStep: 0,
      backoffOriginAt: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    }
    base.nextFireAt = computeNextFireAt(base, nowMs)
    if (!base.nextFireAt && recurrence === 'once') {
      throw scheduleError(ERROR_CODES.ONCE_IN_PAST, 'once 时刻必须晚于现在')
    }
    return base
  }

  async function update(input, checkOwner) {
    const id = String(input?.id || '')
    const expected = input?.version
    if (!id || !Number.isInteger(expected)) throw scheduleError(ERROR_CODES.VALIDATION, '需要 id 与 version')
    const saved = await repository.update((doc) => {
      const index = doc.items.findIndex((item) => item.id === id)
      if (index < 0) throw scheduleError(ERROR_CODES.NOT_FOUND, '日程不存在')
      const current = doc.items[index]
      requireWriter(current, checkOwner)
      if (current.version !== expected) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, 'version 冲突')
      cancelQueued(doc, id, 'edited', stamp())
      let next = { ...current }
      const patch = input || {}
      if (patch.misfirePolicy !== undefined) next.misfirePolicy = misfirePolicy(patch.misfirePolicy)
      let scheduleChanged = false
      if (patch.target !== undefined) {
        if (!checkOwner || current.actor !== 'work') throw scheduleError(ERROR_CODES.VALIDATION, '不能改派执行方')
        next.target = patch.target
        if (current.pauseReason) {
          delete next.pauseReason
          next.enabled = true
          scheduleChanged = true
        }
      }
      if (patch.title !== undefined) {
        const title = String(patch.title).trim()
        if (!title || title.length > SCHEDULE_LIMITS.maxTitleChars) throw scheduleError(ERROR_CODES.VALIDATION, 'title 无效')
        next.title = title
      }
      if (patch.prompt !== undefined) {
        const prompt = String(patch.prompt).trim()
        if (!prompt || prompt.length > SCHEDULE_LIMITS.maxPromptChars) throw scheduleError(ERROR_CODES.VALIDATION, 'prompt 无效')
        next.prompt = prompt
      }
      if (patch.timezone !== undefined) {
        if (!isValidTimeZone(patch.timezone)) throw scheduleError(ERROR_CODES.VALIDATION, 'timezone 无效')
        next.timezone = patch.timezone
        scheduleChanged = true
      }
      if (patch.recurrence !== undefined) {
        if (patch.recurrence !== 'once' && patch.recurrence !== 'daily' && patch.recurrence !== 'weekly') {
          throw scheduleError(ERROR_CODES.VALIDATION, 'recurrence 无效')
        }
        next.recurrence = patch.recurrence
        scheduleChanged = true
      }
      if (patch.at !== undefined || scheduleChanged) {
        if (next.recurrence === 'once') {
          const at = parseOnceAt(patch.at !== undefined ? patch.at : next.at, next.timezone)
          if (!at) throw scheduleError(ERROR_CODES.VALIDATION, 'once.at 无效')
          next.at = at
        } else if (patch.at !== undefined) {
          const at = String(patch.at).trim()
          if (!isValidClock(at)) throw scheduleError(ERROR_CODES.VALIDATION, 'at 须为 HH:mm')
          next.at = at
        }
        scheduleChanged = true
      }
      if (next.recurrence === 'weekly') {
        const days = patch.daysOfWeek !== undefined ? normalizeDaysOfWeek(patch.daysOfWeek) : next.daysOfWeek
        const normalized = normalizeDaysOfWeek(days)
        if (!normalized) throw scheduleError(ERROR_CODES.VALIDATION, 'weekly 需要有效 daysOfWeek')
        next.daysOfWeek = normalized
        if (patch.daysOfWeek !== undefined) scheduleChanged = true
      } else {
        if (checkOwner && patch.daysOfWeek !== undefined) throw scheduleError(ERROR_CODES.VALIDATION, '仅每周任务可指定星期')
        delete next.daysOfWeek
      }
      if (next.recurrence !== 'once' && !isValidClock(next.at)) throw scheduleError(ERROR_CODES.VALIDATION, 'at 须为 HH:mm')
      if (scheduleChanged) {
        next = clearFireFields(next)
        next.nextFireAt = next.enabled ? computeNextFireAt(next, now()) : null
        if (next.enabled && !next.nextFireAt) throw scheduleError(ERROR_CODES.ONCE_IN_PAST, 'once 时刻必须晚于现在')
      } else if (next.recurrence === 'once' && !next.nextFireAt) {
        next.enabled = false
      }
      next.version = current.version + 1
      next.updatedAt = stamp()
      doc.items[index] = next
      return doc
    })
    return { ok: true, action: 'update', item: projectItem(saved.items.find((item) => item.id === id)) }
  }

  async function remove(id, version, checkOwner) {
    const target = String(id || '')
    if (!target) throw scheduleError(ERROR_CODES.VALIDATION, '需要 id')
    await repository.update((doc) => {
      const current = doc.items.find(item => item.id === target)
      requireWriter(current, checkOwner)
      if (current && version !== undefined && current.version !== version) {
        throw scheduleError(ERROR_CODES.VERSION_CONFLICT, '任务已变更')
      }
      cancelQueued(doc, target, 'deleted', stamp())
      const next = doc.items.filter((item) => item.id !== target)
      if (next.length === doc.items.length) throw scheduleError(ERROR_CODES.NOT_FOUND, '日程不存在')
      doc.items = next
      return doc
    })
    return { ok: true, action: 'delete', id: target }
  }

  async function setEnabled(id, version, enabled, checkOwner) {
    const target = String(id || '')
    if (!target || !Number.isInteger(version)) throw scheduleError(ERROR_CODES.VALIDATION, '需要 id 与 version')
    const saved = await repository.update((doc) => {
      const index = doc.items.findIndex((item) => item.id === target)
      if (index < 0) throw scheduleError(ERROR_CODES.NOT_FOUND, '日程不存在')
      const current = doc.items[index]
      requireWriter(current, checkOwner)
      if (current.version !== version) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, 'version 冲突')
      let next = { ...current, version: current.version + 1, updatedAt: stamp() }
      if (!enabled) {
        cancelQueued(doc, target, 'paused', stamp())
        delete next.pauseReason
        next = { ...clearFireFields(next), enabled: false, nextFireAt: null }
      } else {
        if (current.pauseReason) throw scheduleError(ERROR_CODES.INVALID_TARGET, '请重新选择工作目标')
        if (current.recurrence === 'once') {
          const atMs = Date.parse(current.at)
          if (!(atMs > now())) throw scheduleError(ERROR_CODES.ONCE_IN_PAST, 'once 已过期，无法启用')
        }
        next.enabled = true
        next = clearFireFields(next)
        next.nextFireAt = computeNextFireAt(next, now())
      }
      doc.items[index] = next
      return doc
    })
    return {
      ok: true,
      action: enabled ? 'enable' : 'disable',
      item: projectItem(saved.items.find((item) => item.id === target)),
    }
  }

  function recordFire(doc, item, outcome, attemptedAt, fireId = item.activeFireId) {
    const appended = appendFireRecord(doc, {
      scheduleId: item.id, fireId, attemptedAt, outcome, scheduledAt: item.nextFireAt,
      ...(item.catchUp && { catchUp: true }),
    })
    noteFireOverflow(appended.overflow)
    doc.fires = appended.fires
    if (runs && (outcome === 'unknown' || outcome.startsWith('skipped_missed') || outcome === 'dropped_crossed_slot')) {
      addRun(doc, item, fireId, item.catchUp ? 'catchup_latest' : 'scheduled', attemptedAt, null,
        outcome === 'unknown' ? 'unknown' : 'skipped', outcome)
    }
  }

  // activeFireId 在外部调用前持久化。只有明确未接收的忙碌/无会话回执允许重试。
  // 崩溃可能发生在外部已接收、回执尚未写回之间，不能换一个 fireId 再投。
  function recoverAttempt(doc, item, nowMs, nowIso) {
    const matches = fire => fire.scheduleId === item.id && fire.fireId === item.activeFireId
    const delivered = doc.fires.find(fire => matches(fire) && fire.outcome === 'delivered')
    if (delivered) return { ...dropCurrentSlot(item, nowMs), lastFiredAt: delivered.attemptedAt }
    // 旧版本会在 flush_failed 后重试。后来的 busy 不能证明之前的请求没有送达。
    const uncertain = doc.fires.find(fire => matches(fire) && (fire.outcome === 'unknown' || fire.outcome === 'flush_failed'))
    const last = doc.fires.findLast(matches)
    if (!uncertain && item.backoffUntil && (!last || last.outcome === 'skipped_busy' || last.outcome === 'skipped_no_session')) {
      if (Date.parse(item.backoffUntil) > nowMs) return item
      if (last) {
        if (!retryExpired(item, nowMs, logicalSlotEndMs(item, nowMs), SCHEDULE_LIMITS.maxBackoffAccumMs)) return item
        recordFire(doc, item, 'dropped_crossed_slot', nowIso)
        return dropCurrentSlot(item, nowMs)
      }
    }
    if (uncertain?.outcome !== 'unknown') recordFire(doc, item, 'unknown', nowIso)
    return dropCurrentSlot(item, nowMs)
  }

  // 由同一宿主串行调用，启动与每次唤醒共用一次快照和一次墙钟读数。
  async function prepareScan() {
    const nowMs = now()
    const nowIso = new Date(nowMs).toISOString()
    let skipped = 0
    const doc = await repository.update(doc => {
      if (runs && !bootMissSkipDone) recoverRuns(doc, nowIso)
      for (const [index, original] of doc.items.entries()) {
        if (!original.enabled || !original.nextFireAt || Date.parse(original.nextFireAt) > nowMs) continue
        let item = original
        if (item.activeFireId) {
          item = recoverAttempt(doc, item, nowMs, nowIso)
          if (item === original) continue
          skipped++
        }
        if (item.enabled && item.nextFireAt && Date.parse(item.nextFireAt) <= nowMs) {
          const { scheduledAt, missed } = dueSlot(item, nowMs)
          // 回拨时钟后重新启用或编辑，已有终态的同一计划时刻也不能用新标识重发。
          const prior = doc.fires.find(fire => fire.scheduleId === item.id && fire.scheduledAt === scheduledAt &&
            ['delivered', 'accepted', 'unknown', 'queued', 'skipped'].includes(fire.outcome))
          if (prior) {
            item = dropCurrentSlot({ ...item, nextFireAt: scheduledAt }, nowMs)
            skipped++
          } else if (missed && item.misfirePolicy !== 'catchup_latest') {
            recordFire(doc, { ...item, nextFireAt: scheduledAt },
              bootMissSkipDone ? 'skipped_missed' : 'skipped_missed_on_boot', nowIso, idFactory())
            item = dropCurrentSlot({ ...item, nextFireAt: scheduledAt }, nowMs)
            skipped++
          } else if (scheduledAt !== item.nextFireAt || missed !== Boolean(item.catchUp)) {
            item = { ...clearFireFields(item), nextFireAt: scheduledAt, ...(missed && { catchUp: true }) }
          }
        }
        if (item !== original) {
          doc.items[index] = { ...item, version: original.version + 1, updatedAt: nowIso }
        }
      }
      return doc
    })
    bootMissSkipDone = true
    return { due: listDue(doc, nowMs), skipped }
  }

  async function missSkipBoot() {
    if (bootMissSkipDone) return { ok: true, skipped: 0 }
    const { skipped } = await prepareScan()
    return { ok: true, skipped }
  }

  function resetBootMissSkipForTests() {
    bootMissSkipDone = false
  }

  async function ensureFireId(scheduleId, expectedVersion, getTarget) {
    const nowMs = now()
    let claimed = false
    const saved = await repository.update(doc => {
      const item = doc.items.find(row => row.id === scheduleId)
      if (!item?.enabled || !item.nextFireAt || Date.parse(item.nextFireAt) > nowMs) return doc
      if (expectedVersion !== undefined && item.version !== expectedVersion) return doc
      if (item.activeFireId && !item.backoffUntil) return doc
      if (item.backoffUntil && Date.parse(item.backoffUntil) > nowMs) return doc
      if (!item.activeFireId && expectedVersion !== undefined) {
        // 扫描中途也可能休眠。让下一轮按新墙钟重新选取，不发送已经过期的快照。
        const slot = dueSlot(item, nowMs)
        if (slot.scheduledAt !== item.nextFireAt || slot.missed !== Boolean(item.catchUp)) return doc
      }
      if (!item.activeFireId) {
        const fireId = idFactory()
        if (doc.fires.some(fire => fire.scheduleId === scheduleId && fire.fireId === fireId)) {
          throw scheduleError(ERROR_CODES.INTERNAL, '触发标识重复')
        }
        item.activeFireId = fireId
      }
      item.backoffUntil = null // 重试也先落下“处理中”，不能沿用上一次安全退避的许可。
      item.version++
      item.updatedAt = stamp()
      if (runs && getTarget) {
        const run = addRun(doc, item, item.activeFireId, item.catchUp ? 'catchup_latest' : 'scheduled',
          item.updatedAt, getTarget(item))
        recordFire(doc, item, run.status, item.updatedAt)
        // 排队与推进计划一次提交。单次任务仍允许在等待期间暂停或删除。
        Object.assign(item, dropCurrentSlot(item, nowMs))
        delete item.catchUp
        if (item.recurrence === 'once' && doc.runs.some(row => row.taskId === item.id && row.status === 'queued')) {
          item.enabled = true
        }
      }
      claimed = true
      return doc
    })
    return claimed ? saved.items.find(item => item.id === scheduleId) : null
  }

  // 只供本轮扫描在调用执行方之前撤回领取。进程中断后没有这个证明，必须走未知处理。
  async function releaseUnsent(previous, fireId) {
    await repository.update(doc => {
      const item = doc.items.find(row => row.id === previous.id)
      if (item?.activeFireId === fireId && item.nextFireAt === previous.nextFireAt) {
        item.activeFireId = previous.activeFireId
        item.backoffUntil = previous.backoffUntil
        item.version++
        item.updatedAt = stamp()
      }
      return doc
    })
  }

  async function finishAttempt(scheduleId, fireId, outcome) {
    const nowMs = now()
    const nowIso = new Date(nowMs).toISOString()
    const saved = await repository.update(doc => {
      const index = doc.items.findIndex(item => item.id === scheduleId)
      const item = doc.items[index]
      if (!item || !fireId || item.activeFireId !== fireId) return doc
      const prior = doc.fires.find(fire =>
        fire.scheduleId === scheduleId && fire.fireId === fireId && fire.outcome === 'delivered')
      if (!prior) recordFire(doc, item, outcome, nowIso)
      const next = dropCurrentSlot(item, nowMs)
      if (prior || outcome === 'delivered') next.lastFiredAt = prior?.attemptedAt ?? nowIso
      doc.items[index] = { ...next, version: item.version + 1, updatedAt: nowIso }
      return doc
    })
    return saved.items.find(item => item.id === scheduleId) || null
  }

  function markDelivered(scheduleId, fireId) {
    return finishAttempt(scheduleId, fireId, 'delivered')
  }

  async function repairAdvanceIfDelivered(scheduleId, fireId) {
    const doc = await loadDoc()
    if (!alreadyDelivered(doc, scheduleId, fireId)) return null
    return markDelivered(scheduleId, fireId)
  }

  async function markTransientSkip(scheduleId, fireId, outcome) {
    const nowMs = now()
    const nowIso = new Date(nowMs).toISOString()
    const saved = await repository.update((doc) => {
      const index = doc.items.findIndex((item) => item.id === scheduleId)
      if (index < 0) return doc
      const item = doc.items[index]
      if (item.activeFireId !== fireId) return doc
      const result = applyTransientSkip(item, nowMs, outcome)
      recordFire(doc, item, outcome, nowIso)
      if (result.dropped) recordFire(doc, item, 'dropped_crossed_slot', nowIso)
      doc.items[index] = {
        ...result.item,
        version: item.version + 1,
        updatedAt: nowIso,
      }
      return doc
    })
    return saved.items.find((item) => item.id === scheduleId) || null
  }

  function nextWakeAt(doc, nowMs = now()) {
    const waiting = runs && (doc.runs?.some(run => run.status === 'queued' || needsWorkCheck(run)) ||
      doc.items.some(item => item.actor === 'work' && item.enabled))
    return nextScanTime(doc.items, nowMs, waiting, SCHEDULE_LIMITS.scanContinueMs)
  }

  function listDue(doc, nowMs = now()) {
    return doc.items
      .filter((item) => {
        if (!item.enabled || !item.nextFireAt) return false
        if (!(Date.parse(item.nextFireAt) <= nowMs)) return false
        if (item.backoffUntil && Date.parse(item.backoffUntil) > nowMs) return false
        return true
      })
      .sort((a, b) => Date.parse(a.nextFireAt) - Date.parse(b.nextFireAt))
  }

  return {
    list,
    create,
    update,
    delete: remove,
    enable: (id, version, check) => setEnabled(id, version, true, check),
    disable: (id, version, check) => setEnabled(id, version, false, check),
    runs,
    prepareScan,
    missSkipBoot,
    resetBootMissSkipForTests,
    ensureFireId,
    releaseUnsent,
    markDelivered,
    markUnknown: (id, fireId) => finishAttempt(id, fireId, 'unknown'),
    repairAdvanceIfDelivered,
    markTransientSkip,
    alreadyDelivered: async (scheduleId, fireId) => alreadyDelivered(await loadDoc(), scheduleId, fireId),
    load: loadDoc,
    listDue,
    nextWakeAt,
    scheduleSource,
    emptyScheduleDoc,
    dropCurrentSlot,
  }
}
