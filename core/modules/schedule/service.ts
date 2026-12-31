/**
 * 日程服务：CRUD、missSkip、mark*、fires 幂等。
 */

import {
  DELIVERY_SESSION,
  DEFAULT_TIMEZONE,
  ERROR_CODES,
  SCHEDULE_LIMITS,
  alreadyDelivered,
  appendFireRecord,
  clearFireFields,
  emptyScheduleDoc,
  isMisfirePolicy,
  isRecurrence,
  isValidClock,
  isValidTimeZone,
  normalizeDaysOfWeek,
  scheduleError,
  scheduleSource,
} from './schema.ts'
import { computeNextFireAt, dueSlot, parseOnceAt } from './next-fire.ts'
import { applyTransientSkip, dropCurrentSlot, logicalSlotEndMs } from './backoff.ts'
import { retryExpired, nextScanTime } from './algorithms/recurrence.ts'
import { addRun, cancelQueued, createRunQueue, needsWorkCheck, recoverRuns } from './runs.ts'
import type {
  FireOutcome,
  MisfirePolicy,
  OwnerCheck,
  ProjectedScheduleItem,
  Recurrence,
  RunTargetGetter,
  ScheduleCreateInput,
  ScheduleDeleteResult,
  ScheduleDoc,
  ScheduleItem,
  ScheduleItemResult,
  ScheduleListOptions,
  ScheduleListResult,
  ScheduleRepository,
  ScheduleService,
  ScheduleSourceKind,
  ScheduleUpdateInput,
  WorkScheduleItem,
  YueyueScheduleItem,
} from './types.ts'

const PRIOR_TERMINAL_OUTCOMES: ReadonlySet<FireOutcome> = new Set([
  'delivered',
  'accepted',
  'unknown',
  'queued',
  'skipped',
])

function parseMisfirePolicy(value: unknown = 'skip'): MisfirePolicy {
  if (!isMisfirePolicy(value)) throw scheduleError(ERROR_CODES.VALIDATION, 'misfirePolicy 无效')
  return value
}

function parseRecurrence(value: unknown): Recurrence {
  if (!isRecurrence(value)) throw scheduleError(ERROR_CODES.VALIDATION, 'recurrence 无效')
  return value
}

function parseTextField(value: unknown, maxChars: number, label: string): string {
  const text = String(value ?? '').trim()
  if (!text || text.length > maxChars) throw scheduleError(ERROR_CODES.VALIDATION, `${label} 无效`)
  return text
}

function requireWriter(item: ScheduleItem | undefined, checkOwner?: OwnerCheck): void {
  checkOwner?.()
  if (item?.actor === 'work' && !checkOwner) throw scheduleError(ERROR_CODES.NOT_FOUND, '日程不存在')
  if (item?.source === 'owner' && !checkOwner) throw scheduleError(ERROR_CODES.DISABLED, '主人创建的任务仅限主人管理')
}

function errorCodeOf(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export interface ScheduleServiceOptions {
  repository: ScheduleRepository
  now?: () => number
  idFactory?: () => string
  trackRuns?: boolean
  warn?: (message: string) => void
}

export function createScheduleService({
  repository,
  now = () => Date.now(),
  idFactory = () => globalThis.crypto.randomUUID(),
  trackRuns = false,
  warn = () => {},
}: ScheduleServiceOptions): ScheduleService {
  if (!repository) throw new Error('schedule repository required')
  let bootMissSkipDone = false
  const runs = trackRuns ? createRunQueue({ repository, stamp, idFactory }) : null

  function noteFireOverflow(overflow: boolean): void {
    if (!overflow) return
    try {
      warn('[chonkyfish/schedule] fires log exceeded maxFireRecords; protected active fireIds retained')
    } catch {
      /* ignore */
    }
  }

  function stamp(): string {
    return new Date(now()).toISOString()
  }

  async function loadDoc(): Promise<ScheduleDoc> {
    if (repository.isCorrupt?.()) {
      throw scheduleError(ERROR_CODES.INTERNAL, 'schedule store corrupt')
    }
    try {
      return await repository.load()
    } catch (error) {
      if (errorCodeOf(error) === ERROR_CODES.CORRUPT) {
        throw scheduleError(ERROR_CODES.INTERNAL, 'schedule store corrupt')
      }
      throw error
    }
  }

  function projectItem(item: ScheduleItem): ProjectedScheduleItem {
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

  function requireItem(doc: ScheduleDoc, id: string): ProjectedScheduleItem {
    const item = doc.items.find(row => row.id === id)
    if (!item) throw scheduleError(ERROR_CODES.INTERNAL, '日程写入缺失')
    return projectItem(item)
  }

  async function list({ enabledOnly = false }: ScheduleListOptions = {}, managed: boolean = false): Promise<ScheduleListResult> {
    const doc = await loadDoc()
    const items = doc.items.filter(item => (managed || item.actor !== 'work') && (!enabledOnly || item.enabled))
    return { ok: true, action: 'list', timezoneDefault: doc.timezoneDefault, items: items.map(projectItem) }
  }

  async function create(
    input: ScheduleCreateInput,
    checkOwner?: OwnerCheck,
    delegated: boolean = false,
  ): Promise<ScheduleItemResult> {
    if (!checkOwner && (input?.actor === 'work' || input?.target || input?.projectId || input?.threadId)) {
      throw scheduleError(ERROR_CODES.VALIDATION, '日程工具不能操作工作台任务')
    }
    const docPreview = await loadDoc()
    if (docPreview.items.length >= SCHEDULE_LIMITS.maxItems) {
      throw scheduleError(ERROR_CODES.LIMIT_REACHED, '日程数量已达上限')
    }
    const source: ScheduleSourceKind = checkOwner && !delegated ? 'owner' : 'yueyue'
    const built = buildNewItem(input, docPreview.timezoneDefault, now(), source)
    const saved = await repository.update((doc) => {
      checkOwner?.()
      if (doc.items.length >= SCHEDULE_LIMITS.maxItems) {
        throw scheduleError(ERROR_CODES.LIMIT_REACHED, '日程数量已达上限')
      }
      doc.items.push(built)
      return doc
    })
    return { ok: true, action: 'create', item: requireItem(saved, built.id) }
  }

  function buildNewItem(
    input: ScheduleCreateInput,
    timezoneDefault: string,
    nowMs: number,
    source: ScheduleSourceKind,
  ): ScheduleItem {
    if (!input || typeof input !== 'object') throw scheduleError(ERROR_CODES.VALIDATION, '无效参数')
    const title = parseTextField(input.title, SCHEDULE_LIMITS.maxTitleChars, 'title')
    const prompt = parseTextField(input.prompt, SCHEDULE_LIMITS.maxPromptChars, 'prompt')
    const recurrence = parseRecurrence(input.recurrence)
    const timezone = input.timezone ? String(input.timezone) : timezoneDefault || DEFAULT_TIMEZONE
    if (!isValidTimeZone(timezone)) throw scheduleError(ERROR_CODES.VALIDATION, 'timezone 无效')

    let at: string
    let daysOfWeek: number[] | undefined
    if (recurrence === 'once') {
      const parsed = parseOnceAt(input.at, timezone)
      if (!parsed) throw scheduleError(ERROR_CODES.VALIDATION, 'once.at 无效')
      if (!(Date.parse(parsed) > nowMs)) throw scheduleError(ERROR_CODES.ONCE_IN_PAST, 'once 时刻必须晚于现在')
      at = parsed
    } else {
      at = String(input.at || '').trim()
      if (!isValidClock(at)) throw scheduleError(ERROR_CODES.VALIDATION, 'at 须为 HH:mm')
      if (recurrence === 'weekly') {
        const normalized = normalizeDaysOfWeek(input.daysOfWeek)
        if (!normalized) throw scheduleError(ERROR_CODES.VALIDATION, 'weekly 需要有效 daysOfWeek')
        daysOfWeek = normalized
      }
    }

    const nowIso = new Date(nowMs).toISOString()
    const common = {
      id: idFactory(),
      version: 1,
      enabled: true,
      title,
      prompt,
      delivery: DELIVERY_SESSION,
      source,
      misfirePolicy: parseMisfirePolicy(input.misfirePolicy),
      recurrence,
      at,
      timezone,
      ...(daysOfWeek ? { daysOfWeek } : {}),
      nextFireAt: null as string | null,
      lastFiredAt: null,
      activeFireId: null,
      backoffUntil: null,
      backoffStep: 0,
      backoffOriginAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    if (input.actor === 'work' && !input.target) {
      throw scheduleError(ERROR_CODES.CORRUPT, 'invalid work target')
    }
    const base: ScheduleItem = input.actor === 'work' && input.target
      ? ({ ...common, actor: 'work', target: input.target } satisfies WorkScheduleItem)
      : (common satisfies YueyueScheduleItem)
    base.nextFireAt = computeNextFireAt(base, nowMs)
    if (!base.nextFireAt && recurrence === 'once') {
      throw scheduleError(ERROR_CODES.ONCE_IN_PAST, 'once 时刻必须晚于现在')
    }
    return base
  }

  async function update(input: ScheduleUpdateInput, checkOwner?: OwnerCheck): Promise<ScheduleItemResult> {
    const id = String(input?.id || '')
    const expected = input?.version
    if (!id || typeof expected !== 'number' || !Number.isInteger(expected)) {
      throw scheduleError(ERROR_CODES.VALIDATION, '需要 id 与 version')
    }
    const saved = await repository.update((doc) => {
      const index = doc.items.findIndex((item) => item.id === id)
      if (index < 0) throw scheduleError(ERROR_CODES.NOT_FOUND, '日程不存在')
      const current = doc.items[index]
      requireWriter(current, checkOwner)
      if (current.version !== expected) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, 'version 冲突')
      cancelQueued(doc, id, 'edited', stamp())
      let next: ScheduleItem = { ...current }
      const patch = input
      if (patch.misfirePolicy !== undefined) next.misfirePolicy = parseMisfirePolicy(patch.misfirePolicy)
      let scheduleChanged = false
      if (patch.target !== undefined) {
        if (!checkOwner || next.actor !== 'work') throw scheduleError(ERROR_CODES.VALIDATION, '不能改派执行方')
        next.target = patch.target
        if (current.pauseReason) {
          delete next.pauseReason
          next.enabled = true
          scheduleChanged = true
        }
      }
      if (patch.title !== undefined) next.title = parseTextField(patch.title, SCHEDULE_LIMITS.maxTitleChars, 'title')
      if (patch.prompt !== undefined) next.prompt = parseTextField(patch.prompt, SCHEDULE_LIMITS.maxPromptChars, 'prompt')
      if (patch.timezone !== undefined) {
        if (!isValidTimeZone(patch.timezone)) throw scheduleError(ERROR_CODES.VALIDATION, 'timezone 无效')
        next.timezone = patch.timezone
        scheduleChanged = true
      }
      if (patch.recurrence !== undefined) {
        next.recurrence = parseRecurrence(patch.recurrence)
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
        const normalized = normalizeDaysOfWeek(patch.daysOfWeek !== undefined ? patch.daysOfWeek : next.daysOfWeek)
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
    return { ok: true, action: 'update', item: requireItem(saved, id) }
  }

  async function remove(id: unknown, version?: number, checkOwner?: OwnerCheck): Promise<ScheduleDeleteResult> {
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

  async function setEnabled(
    id: unknown,
    version: unknown,
    enabled: boolean,
    checkOwner?: OwnerCheck,
  ): Promise<ScheduleItemResult> {
    const target = String(id || '')
    if (!target || typeof version !== 'number' || !Number.isInteger(version)) {
      throw scheduleError(ERROR_CODES.VALIDATION, '需要 id 与 version')
    }
    const saved = await repository.update((doc) => {
      const index = doc.items.findIndex((item) => item.id === target)
      if (index < 0) throw scheduleError(ERROR_CODES.NOT_FOUND, '日程不存在')
      const current = doc.items[index]
      requireWriter(current, checkOwner)
      if (current.version !== version) throw scheduleError(ERROR_CODES.VERSION_CONFLICT, 'version 冲突')
      let next: ScheduleItem = { ...current, version: current.version + 1, updatedAt: stamp() }
      if (!enabled) {
        cancelQueued(doc, target, 'paused', stamp())
        if (next.actor === 'work') delete next.pauseReason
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
      item: requireItem(saved, target),
    }
  }

  function recordFire(
    doc: ScheduleDoc,
    item: ScheduleItem,
    outcome: FireOutcome,
    attemptedAt: string,
    fireId: string = item.activeFireId ?? '',
  ): void {
    const appended = appendFireRecord(doc, {
      scheduleId: item.id,
      fireId,
      attemptedAt,
      outcome,
      ...(item.nextFireAt && { scheduledAt: item.nextFireAt }),
      ...(item.catchUp && { catchUp: true as const }),
    })
    noteFireOverflow(appended.overflow)
    doc.fires = appended.fires
    if (runs && (outcome === 'unknown' || outcome.startsWith('skipped_missed') || outcome === 'dropped_crossed_slot')) {
      addRun(
        doc,
        item,
        fireId,
        item.catchUp ? 'catchup_latest' : 'scheduled',
        attemptedAt,
        null,
        outcome === 'unknown' ? 'unknown' : 'skipped',
        outcome,
      )
    }
  }

  // activeFireId 在外部调用前持久化。只有明确未接收的忙碌/无会话回执允许重试。
  // 崩溃可能发生在外部已接收、回执尚未写回之间，不能换一个 fireId 再投。
  function recoverAttempt(doc: ScheduleDoc, item: ScheduleItem, nowMs: number, nowIso: string): ScheduleItem {
    const matches = (fire: ScheduleDoc['fires'][number]): boolean =>
      fire.scheduleId === item.id && fire.fireId === item.activeFireId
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
  async function prepareScan(): Promise<{ due: ScheduleItem[]; skipped: number }> {
    const nowMs = now()
    const nowIso = new Date(nowMs).toISOString()
    let skipped = 0
    const doc = await repository.update(doc => {
      if (runs && !bootMissSkipDone) recoverRuns(doc, nowIso)
      for (const [index, original] of doc.items.entries()) {
        if (!original.enabled || !original.nextFireAt || Date.parse(original.nextFireAt) > nowMs) continue
        let item: ScheduleItem = original
        if (item.activeFireId) {
          item = recoverAttempt(doc, item, nowMs, nowIso)
          if (item === original) continue
          skipped++
        }
        if (item.enabled && item.nextFireAt && Date.parse(item.nextFireAt) <= nowMs) {
          const { scheduledAt, missed } = dueSlot({ ...item, nextFireAt: item.nextFireAt }, nowMs)
          // 回拨时钟后重新启用或编辑，已有终态的同一计划时刻也不能用新标识重发。
          const prior = doc.fires.find(fire =>
            fire.scheduleId === item.id &&
            fire.scheduledAt === scheduledAt &&
            PRIOR_TERMINAL_OUTCOMES.has(fire.outcome))
          if (prior) {
            item = dropCurrentSlot({ ...item, nextFireAt: scheduledAt }, nowMs)
            skipped++
          } else if (missed && item.misfirePolicy !== 'catchup_latest') {
            recordFire(
              doc,
              { ...item, nextFireAt: scheduledAt },
              bootMissSkipDone ? 'skipped_missed' : 'skipped_missed_on_boot',
              nowIso,
              idFactory(),
            )
            item = dropCurrentSlot({ ...item, nextFireAt: scheduledAt }, nowMs)
            skipped++
          } else if (scheduledAt !== item.nextFireAt || missed !== Boolean(item.catchUp)) {
            item = { ...clearFireFields(item), nextFireAt: scheduledAt, ...(missed && { catchUp: true as const }) }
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

  async function missSkipBoot(): Promise<{ ok: true; skipped: number }> {
    if (bootMissSkipDone) return { ok: true, skipped: 0 }
    const { skipped } = await prepareScan()
    return { ok: true, skipped }
  }

  function resetBootMissSkipForTests(): void {
    bootMissSkipDone = false
  }

  async function ensureFireId(
    scheduleId: string,
    expectedVersion?: number,
    getTarget?: RunTargetGetter,
  ): Promise<ScheduleItem | null> {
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
        const slot = dueSlot({ ...item, nextFireAt: item.nextFireAt }, nowMs)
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
      if (runs && getTarget && item.activeFireId) {
        const run = addRun(
          doc,
          item,
          item.activeFireId,
          item.catchUp ? 'catchup_latest' : 'scheduled',
          item.updatedAt,
          getTarget(item),
        )
        const outcome: FireOutcome = run.status === 'skipped' ? 'skipped' : 'queued'
        recordFire(doc, item, outcome, item.updatedAt)
        // 排队与推进计划一次提交。单次任务仍允许在等待期间暂停或删除。
        Object.assign(item, dropCurrentSlot(item, nowMs))
        delete item.catchUp
        if (item.recurrence === 'once' && doc.runs?.some(row => row.taskId === item.id && row.status === 'queued')) {
          item.enabled = true
        }
      }
      claimed = true
      return doc
    })
    return claimed ? (saved.items.find(item => item.id === scheduleId) ?? null) : null
  }

  // 只供本轮扫描在调用执行方之前撤回领取。进程中断后没有这个证明，必须走未知处理。
  async function releaseUnsent(previous: ScheduleItem, fireId: string): Promise<void> {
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

  async function finishAttempt(scheduleId: string, fireId: string, outcome: FireOutcome): Promise<ScheduleItem | null> {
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

  function markDelivered(scheduleId: string, fireId: string): Promise<ScheduleItem | null> {
    return finishAttempt(scheduleId, fireId, 'delivered')
  }

  async function repairAdvanceIfDelivered(scheduleId: string, fireId: string): Promise<ScheduleItem | null> {
    const doc = await loadDoc()
    if (!alreadyDelivered(doc, scheduleId, fireId)) return null
    return markDelivered(scheduleId, fireId)
  }

  async function markTransientSkip(scheduleId: string, fireId: string, outcome: FireOutcome): Promise<ScheduleItem | null> {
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

  function nextWakeAt(doc: ScheduleDoc, nowMs: number = now()): number | null {
    const waiting = Boolean(
      runs && (
        doc.runs?.some(run => run.status === 'queued' || needsWorkCheck(run)) ||
        doc.items.some(item => item.actor === 'work' && item.enabled)
      ),
    )
    return nextScanTime(doc.items, nowMs, waiting, SCHEDULE_LIMITS.scanContinueMs)
  }

  function listDue(doc: ScheduleDoc, nowMs: number = now()): ScheduleItem[] {
    return doc.items
      .filter((item): item is ScheduleItem & { nextFireAt: string } => {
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
