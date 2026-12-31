import { LIMITS } from '../../../../core/contracts/spec.ts'
import {
  UTF8_FATAL,
  codedError,
  hasStrictJsonUtf8ContentType,
  isCrossSiteRequest,
  isIdentityContentEncoding,
  isPlainObject,
  readErrorCode,
  readErrorMessage,
  readStreamBytes,
  type HttpHeadersLike,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../../http/json-body.ts'

const DIGITS_RE = /^\d+$/
const TIMELINE_MAX_MS = 3_600_000
const SUMMARIES_MAX_MS = 604_800_000
const ALLOWED_CONTROL_ACTIONS = new Set(['start', 'pause', 'stop'])
const ALLOWED_QUERY_BY_ACTION = new Map<string, ReadonlySet<string>>([
  ['status', new Set()],
  ['current', new Set()],
  ['timeline', new Set(['fromMs', 'toMs'])],
  ['summaries', new Set(['fromMs', 'toMs', 'cursor', 'limit'])],
])

const ERROR_STATUS_BY_CODE = new Map<string, number>([
  ['INVALID_ARGUMENT', 400],
  ['UNSUPPORTED_MEDIA_TYPE', 415],
  ['FORBIDDEN', 403],
  ['UNAVAILABLE', 503],
  ['UNSUPPORTED', 503],
  ['STORAGE_ERROR', 503],
  ['PREFERENCE_INVALID', 503],
  ['PREFERENCE_READ_FAILED', 503],
  ['PREFERENCE_WRITE_FAILED', 503],
  ['CANCELLED', 409],
])

const ROUTE_ERROR_STATUS_BY_CODE = new Map<string, number>([
  ['LIMIT_EXCEEDED', 413],
  ['FORBIDDEN', 403],
  ['UNSUPPORTED_MEDIA_TYPE', 415],
])

export interface PerceptionServicePort {
  getStatus(): { readonly state?: string }
  getCurrent(): unknown
  getTimeline(args: Record<string, number>): unknown
  getSummaries(args: Record<string, number>): unknown
  start(): Promise<unknown> | unknown
  pause(): Promise<unknown> | unknown
  stop(): Promise<unknown> | unknown
}

export interface HandlePerceptionRequestOptions {
  readonly service: PerceptionServicePort
  readonly url?: string
  readonly method?: string
  readonly headers?: HttpHeadersLike
  readonly body?: unknown
  readonly nowMs?: number
}

export interface PerceptionHttpResult {
  readonly status: number
  readonly body: object
}

export interface PerceptionRoutePorts {
  readonly webServer: {
    register(route: {
      readonly kind: 'exact'
      readonly path: string
      handler(request: HttpRequestLike, response: HttpResponseLike): Promise<void>
    }): () => void
  }
}

export interface RegisterPerceptionRouteOptions {
  readonly resources: { readonly routes: { readonly perception: string } }
  readonly getService: () => PerceptionServicePort | null | undefined
  readonly ready: Promise<unknown>
  readonly isClosed: () => boolean
  readonly getFailure: () => { readonly code?: string; readonly message?: string } | null | undefined
}

const fail = (status: number, code: string, message = code): PerceptionHttpResult => ({
  status,
  body: { ok: false, error: { code, message } },
})

const invalid = () => codedError('INVALID_ARGUMENT', '请求参数无效')

function parseNonNegativeInt(value: string): number {
  const numeric = Number(value)
  if (!DIGITS_RE.test(value) || !Number.isSafeInteger(numeric)) throw invalid()
  return numeric
}

function checkWrite(headers: HttpHeadersLike | undefined): void {
  if (!hasStrictJsonUtf8ContentType(headers, true) || !isIdentityContentEncoding(headers)) {
    throw codedError('UNSUPPORTED_MEDIA_TYPE', '需要 application/json')
  }
  if (isCrossSiteRequest(headers)) {
    throw codedError('FORBIDDEN', '拒绝跨站控制请求')
  }
}

function runControlAction(service: PerceptionServicePort, action: string): Promise<unknown> | unknown {
  if (action === 'start') return service.start()
  if (action === 'pause') return service.pause()
  return service.stop()
}

export async function handlePerceptionRequest({
  service,
  url = '/',
  method = 'GET',
  headers = {},
  body,
  nowMs = Date.now(),
}: HandlePerceptionRequestOptions): Promise<PerceptionHttpResult> {
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED')
  try {
    const params = new URL(url, 'http://chonkyfish.local').searchParams
    if (method === 'POST') {
      checkWrite(headers)
      if (params.size > 0 || (typeof body !== 'string' && !Buffer.isBuffer(body))) throw invalid()
      if (Buffer.byteLength(body) > LIMITS.jsonBodyBytes) return fail(413, 'LIMIT_EXCEEDED')
      let args: unknown
      try {
        const text = typeof body === 'string' ? body : UTF8_FATAL.decode(body)
        args = JSON.parse(text)
      } catch {
        throw invalid()
      }
      if (
        !isPlainObject(args)
        || Object.keys(args).length !== 1
        || typeof args.action !== 'string'
        || !ALLOWED_CONTROL_ACTIONS.has(args.action)
      ) {
        throw invalid()
      }
      await runControlAction(service, args.action)
      return { status: 200, body: { ok: true, state: service.getStatus().state } }
    }
    const action = params.get('action') || 'status'
    const allowed = ALLOWED_QUERY_BY_ACTION.get(action)
    if (!allowed) throw invalid()
    const args: Record<string, number> = {}
    const seen = new Set<string>()
    for (const [key, value] of params) {
      if (seen.has(key) || (key !== 'action' && !allowed.has(key))) throw invalid()
      seen.add(key)
      if (key !== 'action') args[key === 'cursor' ? 'beforeId' : key] = parseNonNegativeInt(value)
    }
    if (args.limit !== undefined && (args.limit < 1 || args.limit > 500)) throw invalid()
    if (args.beforeId !== undefined && args.beforeId < 1) throw invalid()
    if (action === 'timeline' || action === 'summaries') {
      const maximum = action === 'timeline' ? TIMELINE_MAX_MS : SUMMARIES_MAX_MS
      const toMs = args.toMs ?? nowMs
      const fromMs = args.fromMs ?? toMs - maximum
      if (fromMs < 0 || toMs > nowMs + 5000 || toMs <= fromMs || toMs - fromMs > maximum) throw invalid()
      args.fromMs = fromMs
      args.toMs = toMs
    }
    const data = action === 'status'
      ? service.getStatus()
      : action === 'current'
        ? service.getCurrent()
        : action === 'timeline'
          ? service.getTimeline(args)
          : service.getSummaries(args)
    return { status: 200, body: { ok: true, ...(isPlainObject(data) ? data : {}) } }
  } catch (error) {
    const code = readErrorCode(error)
    const status = code !== undefined ? (ERROR_STATUS_BY_CODE.get(code) ?? 500) : 500
    return fail(status, code || 'PERCEPTION_ERROR', readErrorMessage(error) || '感知请求失败')
  }
}

export function registerPerceptionRoute(
  ports: PerceptionRoutePorts,
  { resources, getService, ready, isClosed, getFailure }: RegisterPerceptionRouteOptions,
): () => void {
  return ports.webServer.register({
    kind: 'exact',
    path: resources.routes.perception,
    async handler(request, response) {
      let result: PerceptionHttpResult
      try {
        await ready
        const service = getService()
        if (isClosed()) {
          result = fail(503, 'UNAVAILABLE', '感知模块已关闭')
        } else if (!service) {
          const cause = getFailure()
          result = fail(503, cause?.code || 'UNAVAILABLE', cause?.message || '感知模块初始化失败')
        } else {
          let body: Buffer | undefined
          if (request.method === 'POST') {
            checkWrite(request.headers)
            body = await readStreamBytes(request, LIMITS.jsonBodyBytes, {
              onLimit: 'stop',
              tooLargeError: () => codedError('LIMIT_EXCEEDED', '请求体过大'),
            })
          }
          result = isClosed()
            ? fail(503, 'UNAVAILABLE', '感知模块已关闭')
            : await handlePerceptionRequest({
                service,
                url: request.url,
                method: request.method,
                headers: request.headers,
                body,
              })
        }
      } catch (error) {
        const code = readErrorCode(error)
        const status = code !== undefined ? (ROUTE_ERROR_STATUS_BY_CODE.get(code) ?? 500) : 500
        result = fail(status, code || 'PERCEPTION_ERROR', readErrorMessage(error))
      }
      response.writeHead(result.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(result.status === 405 ? { allow: 'GET, HEAD, POST' } : {}),
      })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(result.body))
    },
  })
}
