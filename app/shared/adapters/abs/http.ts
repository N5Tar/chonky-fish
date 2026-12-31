import { updateState, type AbsState } from '../../../../core/modules/abs/core.ts'
import { sanitizeAbsConfig, type AbsConfig } from '../../../../core/modules/abs/config.ts'
import { validateTimeScale } from '../../../../core/modules/abs/clock.ts'
import { validRestTime } from '../../../../core/modules/abs/rest.ts'
import {
  hasOnlyKeys,
  isPlainObject,
  readErrorCode,
  readErrorMessage,
  readJsonBody,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../../http/json-body.ts'

const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const MAX_ACTIVITY_WINDOW_MS = 31 * DAY_MS
const MAX_REPLAY_HOURS = 720
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DIGITS_RE = /^\d+$/

const SHANGHAI_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const WAKE_KEYS = new Set(['action'])
const TIME_SCALE_KEYS = new Set(['action', 'timeScale'])
const REST_HOURS_KEYS = new Set(['action', 'enabled', 'start', 'end'])
const MODE_KEYS = new Set(['action', 'mode', 'confirmActive'])
const REPLAY_KEYS = new Set(['action', 'hours'])
const EXPORT_KEYS = new Set(['action'])
const PACING_KEYS = new Set(['action', 'reviewIntervalMinutes', 'reviewMinRealGapMinutes', 'actionPolicy'])
const ANNOTATE_KEYS = new Set(['action', 'activityId', 'label', 'active'])
const ACTIVITY_LABELS = new Set(['interesting', 'repetitive', 'follow_up_worthy'])
const ACTIVITY_OUTCOMES = new Set(['verified', 'failed', 'no_action', 'unknown', 'not_started'])
const ACTIVITY_QUERY_KEYS = new Set([
  'date', 'from', 'to', 'limit', 'snapshotAt', 'snapshotSeq', 'beforeWakeAt', 'beforeEpisodeId', 'outcome',
])

export interface AbsServiceSnapshot extends AbsState {
  config?: unknown
  clockView?: { virtualNow?: string } | null
  updatedAt: string
}

export interface AbsHttpServicePort {
  inspect(): AbsServiceSnapshot
  environment(): Promise<unknown> | unknown
  records(limit: number): Promise<readonly unknown[]> | readonly unknown[]
  wake(reason: 'manual' | 'transition'): Promise<unknown> | unknown
  syncClock(): Promise<unknown> | unknown
}

export interface AbsHttpResourcesPort {
  updateConfig(patch: { abs: Record<string, unknown> }): Promise<{ abs?: AbsConfig } | object | undefined | void> | { abs?: AbsConfig } | object | undefined | void
}

export interface AbsHttpHandlerOptions {
  readonly service: AbsHttpServicePort
  readonly resources: AbsHttpResourcesPort
  readonly maxBodyBytes?: number
}

export interface AbsActivityQuery {
  readonly from: string
  readonly to: string
  readonly limit: number
  readonly snapshotAt: string
  readonly now: number
  readonly snapshotSeq?: number
  readonly beforeWakeAt?: string
  readonly beforeEpisodeId?: string
  readonly outcome?: string
}

export interface AbsActivitiesServicePort {
  activities(query: Record<string, unknown>): unknown
  annotateActivity(input: { episodeId: string; label: string; active: boolean }): Promise<unknown> | unknown
}

export interface AbsActivitiesHttpHandlerOptions {
  readonly service: AbsActivitiesServicePort
  readonly maxBodyBytes?: number
  readonly now?: () => number
}

export type HttpRouteHandler = (request: HttpRequestLike, response: HttpResponseLike) => Promise<void>

type JsonReply = (status: number, body: Record<string, unknown>) => void

function makeReply(request: HttpRequestLike, response: HttpResponseLike): JsonReply {
  return (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify(body))
  }
}

async function readAbsInput(
  request: HttpRequestLike,
  maxBodyBytes: number,
  reply: JsonReply,
): Promise<Record<string, unknown> | null> {
  let parsed: unknown
  try {
    parsed = await readJsonBody(request, maxBodyBytes, {
      empty: 'error',
      trimEmpty: false,
      fatalUtf8: false,
      onLimit: 'stop',
      tooLargeCode: 'ABS_BODY_TOO_LARGE',
      invalidCode: 'ABS_INVALID_JSON',
    })
  } catch (error) {
    const code = readErrorCode(error)
    if (code === 'ABS_BODY_TOO_LARGE') {
      reply(413, { ok: false, error: 'ABS_BODY_TOO_LARGE' })
      return null
    }
    if (code === 'ABS_INVALID_JSON') {
      reply(400, { ok: false, error: 'ABS_INVALID_JSON' })
      return null
    }
    throw error
  }
  if (!isPlainObject(parsed)) {
    reply(400, { ok: false, error: 'ABS_INVALID_INPUT' })
    return null
  }
  return parsed
}

function stringifyError(error: unknown): string {
  const message = readErrorMessage(error)
  return message !== undefined ? message : String(error)
}

function assertOnlyKeys(input: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  if (!hasOnlyKeys(input, allowed)) throw new Error('ABS_UNKNOWN_FIELD')
}

export function createAbsHttpHandler({
  service,
  resources,
  maxBodyBytes = 16384,
}: AbsHttpHandlerOptions): HttpRouteHandler {
  return async (request, response) => {
    const reply = makeReply(request, response)
    try {
      if (request.method === 'GET' || request.method === 'HEAD') {
        reply(200, {
          ok: true,
          state: service.inspect(),
          environment: await service.environment(),
          records: await service.records(100),
        })
        return
      }
      if (request.method !== 'POST') {
        reply(405, { ok: false, error: 'ABS_METHOD_NOT_ALLOWED' })
        return
      }
      const input = await readAbsInput(request, maxBodyBytes, reply)
      if (!input) return

      let result: unknown
      switch (input.action) {
        case 'wake':
          assertOnlyKeys(input, WAKE_KEYS)
          result = await service.wake('manual')
          break
        case 'time-scale':
          assertOnlyKeys(input, TIME_SCALE_KEYS)
          validateTimeScale(input.timeScale)
          await resources.updateConfig({ abs: { timeScale: input.timeScale } })
          result = await service.syncClock()
          break
        case 'rest-hours':
          assertOnlyKeys(input, REST_HOURS_KEYS)
          if (
            typeof input.enabled !== 'boolean'
            || !validRestTime(input.start)
            || !validRestTime(input.end)
            || input.start === input.end
          ) {
            throw new Error('ABS_INVALID_REST_HOURS')
          }
          await resources.updateConfig({ abs: { restHours: { enabled: input.enabled, start: input.start, end: input.end } } })
          result = await service.syncClock()
          break
        case 'mode':
          assertOnlyKeys(input, MODE_KEYS)
          if (input.mode !== 'off' && input.mode !== 'shadow' && input.mode !== 'active') {
            throw new Error('ABS_INVALID_MODE')
          }
          if (input.mode === 'active' && input.confirmActive !== true) {
            throw new Error('ABS_ACTIVE_CONFIRMATION_REQUIRED')
          }
          await resources.updateConfig({ abs: { mode: input.mode } })
          result = await service.wake('transition')
          break
        case 'replay': {
          assertOnlyKeys(input, REPLAY_KEYS)
          if (
            typeof input.hours !== 'number'
            || !Number.isFinite(input.hours)
            || input.hours < 0
            || input.hours > MAX_REPLAY_HOURS
          ) {
            throw new Error('ABS_INVALID_REPLAY_HOURS')
          }
          const snapshot = service.inspect()
          const config = sanitizeAbsConfig(snapshot.config)
          const at = new Date(Date.parse(snapshot.clockView?.virtualNow ?? snapshot.updatedAt) + input.hours * 3_600_000).toISOString()
          // Isolated deterministic projection: no delivery, no model, no tool call.
          updateState(snapshot, at, config)
          result = {
            isolated: true,
            at,
            drives: snapshot.drives,
          }
          break
        }
        case 'export':
          assertOnlyKeys(input, EXPORT_KEYS)
          result = {
            format: 'jsonl',
            scope: 'recent-bounded-audit',
            content: (await service.records(1000)).map((row) => JSON.stringify(row)).join('\n') + '\n',
          }
          break
        case 'pacing': {
          assertOnlyKeys(input, PACING_KEYS)
          const patch: Record<string, unknown> = {}
          if ('reviewIntervalMinutes' in input) patch.reviewIntervalMinutes = input.reviewIntervalMinutes
          if ('reviewMinRealGapMinutes' in input) patch.reviewMinRealGapMinutes = input.reviewMinRealGapMinutes
          if ('actionPolicy' in input) {
            if (!isPlainObject(input.actionPolicy)) throw new Error('ABS_INVALID_ACTION_POLICY')
            patch.actionPolicy = input.actionPolicy
          }
          if (!Object.keys(patch).length) throw new Error('ABS_PACING_EMPTY')
          const updated = await resources.updateConfig({ abs: patch })
          const snapshotConfig = service.inspect().config
          const rawConfig: Record<string, unknown> = isPlainObject(snapshotConfig) ? snapshotConfig : {}
          const updatedAbs = isPlainObject(updated) && 'abs' in updated ? updated.abs : undefined
          const absCfg = isPlainObject(updatedAbs) ? updatedAbs : sanitizeAbsConfig({ ...rawConfig, ...patch })
          result = {
            reviewIntervalMinutes: absCfg.reviewIntervalMinutes,
            reviewMinRealGapMinutes: absCfg.reviewMinRealGapMinutes,
            actionPolicy: absCfg.actionPolicy,
          }
          break
        }
        default:
          reply(400, { ok: false, error: 'ABS_UNKNOWN_ACTION' })
          return
      }
      reply(200, { ok: true, result })
    } catch (error) {
      reply(409, { ok: false, error: stringifyError(error) })
    }
  }
}

function dayWindow(dateText: string | undefined, now: number): { from: string; to: string } {
  const value = dateText ?? SHANGHAI_DATE_FORMAT.format(new Date(now))
  const match = DATE_RE.exec(value)
  if (!match) throw new TypeError('ABS_INVALID_ACTIVITY_DATE')
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const calendar = new Date(0)
  calendar.setUTCFullYear(year, month - 1, day)
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    throw new TypeError('ABS_INVALID_ACTIVITY_DATE')
  }
  const fromMs = calendar.getTime() - SHANGHAI_OFFSET_MS
  if (!Number.isFinite(fromMs)) throw new TypeError('ABS_INVALID_ACTIVITY_DATE')
  if (year < 1901 && SHANGHAI_DATE_FORMAT.format(new Date(fromMs)) !== value) {
    throw new TypeError('ABS_INVALID_ACTIVITY_DATE')
  }
  return { from: new Date(fromMs).toISOString(), to: new Date(fromMs + DAY_MS).toISOString() }
}

function parseStrictIso(value: string, errorCode: string): number {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw new TypeError(errorCode)
  return ms
}

function activityRange(url: URL, now: number): Omit<AbsActivityQuery, 'now'> {
  const seen = new Set<string>()
  for (const name of url.searchParams.keys()) {
    if (!ACTIVITY_QUERY_KEYS.has(name)) throw new TypeError('ABS_UNKNOWN_QUERY')
    if (seen.has(name)) throw new TypeError('ABS_DUPLICATE_QUERY')
    seen.add(name)
  }
  const hasDate = seen.has('date')
  const hasFrom = seen.has('from')
  const hasTo = seen.has('to')
  if (hasDate && (hasFrom || hasTo)) throw new TypeError('ABS_INVALID_ACTIVITY_WINDOW')
  let window: { from: string; to: string }
  if (hasDate || (!hasFrom && !hasTo)) {
    window = dayWindow(url.searchParams.get('date') ?? undefined, now)
  } else {
    if (!hasFrom || !hasTo) throw new TypeError('ABS_INVALID_ACTIVITY_WINDOW')
    const rawFrom = url.searchParams.get('from') ?? ''
    const rawTo = url.searchParams.get('to') ?? ''
    const fromMs = Date.parse(rawFrom)
    const toMs = Date.parse(rawTo)
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || toMs - fromMs > MAX_ACTIVITY_WINDOW_MS) {
      throw new TypeError('ABS_INVALID_ACTIVITY_WINDOW')
    }
    window = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() }
  }
  const limitRaw = url.searchParams.get('limit')
  const limit = limitRaw === null ? 100 : Number(limitRaw)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('ABS_INVALID_ACTIVITY_PAGE')
  const beforeWakeAt = url.searchParams.get('beforeWakeAt') ?? undefined
  const beforeEpisodeId = url.searchParams.get('beforeEpisodeId') ?? undefined
  if ((beforeWakeAt === undefined) !== (beforeEpisodeId === undefined)) throw new TypeError('ABS_INVALID_ACTIVITY_CURSOR')
  if (beforeWakeAt !== undefined) {
    parseStrictIso(beforeWakeAt, 'ABS_INVALID_ACTIVITY_CURSOR')
    if (!beforeEpisodeId || beforeEpisodeId.length > 160) throw new TypeError('ABS_INVALID_ACTIVITY_CURSOR')
  }
  const snapshotAt = url.searchParams.get('snapshotAt') ?? new Date(now).toISOString()
  const snapshotAtMs = parseStrictIso(snapshotAt, 'ABS_INVALID_ACTIVITY_SNAPSHOT')
  if (snapshotAtMs > now) throw new TypeError('ABS_INVALID_ACTIVITY_SNAPSHOT')
  const snapshotSeqRaw = url.searchParams.get('snapshotSeq')
  let snapshotSeq: number | undefined
  if (snapshotSeqRaw !== null) {
    if (!DIGITS_RE.test(snapshotSeqRaw)) throw new TypeError('ABS_INVALID_ACTIVITY_SNAPSHOT')
    snapshotSeq = Number(snapshotSeqRaw)
    if (!Number.isSafeInteger(snapshotSeq) || snapshotSeq < 0) throw new TypeError('ABS_INVALID_ACTIVITY_SNAPSHOT')
  }
  if (beforeWakeAt !== undefined && snapshotSeq === undefined) throw new TypeError('ABS_INVALID_ACTIVITY_SNAPSHOT')
  const outcome = url.searchParams.get('outcome') ?? undefined
  if (outcome !== undefined && !ACTIVITY_OUTCOMES.has(outcome)) throw new TypeError('ABS_INVALID_ACTIVITY_OUTCOME')
  return {
    ...window,
    limit,
    snapshotAt,
    ...(snapshotSeq === undefined ? {} : { snapshotSeq }),
    ...(beforeWakeAt === undefined ? {} : { beforeWakeAt, beforeEpisodeId }),
    ...(outcome === undefined ? {} : { outcome }),
  }
}

/** Read-only activity feed plus persisted, owner-authored observation annotations. */
export function createAbsActivitiesHttpHandler({
  service,
  maxBodyBytes = 16384,
  now = Date.now,
}: AbsActivitiesHttpHandlerOptions): HttpRouteHandler {
  return async (request, response) => {
    const reply = makeReply(request, response)
    try {
      if (request.method === 'GET' || request.method === 'HEAD') {
        const serverNow = now()
        const query = activityRange(new URL(request.url || '/', 'http://localhost'), serverNow)
        const payload = service.activities({ ...query, now: serverNow })
        reply(200, { ok: true, ...(isPlainObject(payload) ? payload : {}) })
        return
      }
      if (request.method !== 'POST') {
        reply(405, { ok: false, error: 'ABS_METHOD_NOT_ALLOWED' })
        return
      }
      const input = await readAbsInput(request, maxBodyBytes, reply)
      if (!input) return
      if (
        input.action !== 'annotate'
        || !hasOnlyKeys(input, ANNOTATE_KEYS)
        || typeof input.activityId !== 'string'
        || !input.activityId
        || typeof input.label !== 'string'
        || !ACTIVITY_LABELS.has(input.label)
        || typeof input.active !== 'boolean'
      ) {
        reply(400, { ok: false, error: 'ABS_INVALID_ANNOTATION' })
        return
      }
      const result = await service.annotateActivity({
        episodeId: input.activityId,
        label: input.label,
        active: input.active,
      })
      reply(200, { ok: true, result })
    } catch (error) {
      const code = stringifyError(error)
      const status = code === 'ABS_ACTIVITY_NOT_FOUND' ? 404 : code.startsWith('ABS_') ? 400 : 409
      reply(status, { ok: false, error: code })
    }
  }
}
