import { LIMITS } from '../../../../core/contracts/spec.ts'
import {
  UTF8_FATAL,
  codedError,
  hasOnlyKeys,
  hasStrictJsonUtf8ContentType,
  hasValidContentLength,
  isIdentityContentEncoding,
  isPlainObject,
  readErrorCode,
  readStreamBytes,
  type HttpHeadersLike,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../../http/json-body.ts'

const DIGITS_RE = /^\d+$/
const IMPORT_KEYS = new Set(['action', 'archive'])
const NUMERIC_QUERY_KEYS = new Set(['revision', 'offset', 'limit'])
const ALLOWED_QUERY_BY_ACTION = new Map<string, ReadonlySet<string>>([
  ['list', new Set(['offset', 'limit'])],
  ['read', new Set(['skillId', 'section', 'revision', 'offset', 'limit'])],
  ['history', new Set(['skillId', 'offset', 'limit'])],
  ['export', new Set(['skillId'])],
])

const ERROR_STATUS_BY_CODE = new Map<string, number>([
  ['INVALID_ARGUMENT', 400],
  ['NOT_FOUND', 404],
  ['CONFLICT', 409],
  ['UNAVAILABLE', 503],
  ['CORRUPT_STATE', 500],
  ['UNSAFE_PATH', 500],
  ['LIMIT_EXCEEDED', 413],
  ['UNSUPPORTED_MEDIA_TYPE', 415],
])

export interface SkillsServicePort {
  run(args: Record<string, unknown>): Promise<unknown> | unknown
}

export interface HandleSkillsRequestOptions {
  readonly service: SkillsServicePort
  readonly url?: string
  readonly method?: string
  readonly headers?: HttpHeadersLike
  readonly body?: unknown
  readonly enabled?: boolean
}

export interface SkillsHttpResult {
  readonly status: number
  readonly body: Record<string, unknown>
}

export interface SkillsRoutePorts {
  readonly webServer: {
    register(route: {
      readonly kind: 'exact'
      readonly path: string
      handler(request: HttpRequestLike, response: HttpResponseLike): Promise<void>
    }): () => void
  }
}

export interface RegisterSkillsRouteOptions {
  readonly service: SkillsServicePort
  readonly resources: {
    readonly routes: { readonly skills: string }
    getConfig(): { readonly skills: { readonly enabled: boolean } }
  }
  readonly ready: Promise<unknown>
  readonly isClosed: () => boolean
}

const fail = (status: number, code: string): SkillsHttpResult => ({ status, body: { ok: false, error: { code } } })

function errorResult(error: unknown): SkillsHttpResult {
  const rawCode = readErrorCode(error)
  if (rawCode !== undefined) {
    const status = ERROR_STATUS_BY_CODE.get(rawCode)
    if (status !== undefined) return fail(status, rawCode)
  }
  return fail(500, 'SKILL_STORAGE_ERROR')
}

function checkContentType(headers: HttpHeadersLike | undefined): void {
  if (!hasStrictJsonUtf8ContentType(headers, true) || !isIdentityContentEncoding(headers)) {
    throw codedError('UNSUPPORTED_MEDIA_TYPE')
  }
}

function parseBody(body: unknown): unknown {
  if (typeof body !== 'string' && !Buffer.isBuffer(body)) throw codedError('INVALID_ARGUMENT')
  if (Buffer.byteLength(body) > LIMITS.stateBodyBytes) throw codedError('LIMIT_EXCEEDED')
  try {
    return JSON.parse(typeof body === 'string' ? body : UTF8_FATAL.decode(body))
  } catch {
    throw codedError('INVALID_ARGUMENT')
  }
}

// Owner UI adapter. Host authentication remains unchanged; no private token.
export async function handleSkillsRequest({
  service,
  url,
  method = 'GET',
  headers = {},
  body,
  enabled = true,
}: HandleSkillsRequestOptions): Promise<SkillsHttpResult> {
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED')
  try {
    const params = new URL(url || '/', 'http://chonkyfish.local').searchParams
    if (method === 'POST') {
      checkContentType(headers)
      if (params.size > 0) return fail(400, 'INVALID_ARGUMENT')
      const args = parseBody(body)
      if (!isPlainObject(args) || args.action !== 'import' || !hasOnlyKeys(args, IMPORT_KEYS)) {
        return fail(400, 'INVALID_ARGUMENT')
      }
      return { status: 200, body: { ok: true, data: await service.run(args) } }
    }
    const action = params.get('action') || 'list'
    const allowed = ALLOWED_QUERY_BY_ACTION.get(action)
    if (!allowed) return fail(400, 'INVALID_ARGUMENT')
    const args: Record<string, unknown> = { action }
    const seen = new Set<string>()
    for (const [key, value] of params) {
      if (seen.has(key) || (key !== 'action' && !allowed.has(key))) return fail(400, 'INVALID_ARGUMENT')
      seen.add(key)
      if (key === 'action') continue
      if (NUMERIC_QUERY_KEYS.has(key)) {
        const numeric = Number(value)
        if (!DIGITS_RE.test(value) || !Number.isSafeInteger(numeric)) return fail(400, 'INVALID_ARGUMENT')
        args[key] = numeric
      } else {
        args[key] = value
      }
    }
    return {
      status: 200,
      body: { ok: true, ...(action === 'export' ? {} : { enabled }), data: await service.run(args) },
    }
  } catch (error) {
    return errorResult(error)
  }
}

async function readRequestBody(request: HttpRequestLike): Promise<Buffer> {
  checkContentType(request.headers)
  if (!hasValidContentLength(request.headers, LIMITS.stateBodyBytes)) throw codedError('LIMIT_EXCEEDED')
  // Do not destroy the socket on overflow: allow the structured 413 response.
  return readStreamBytes(request, LIMITS.stateBodyBytes, {
    onLimit: 'stop',
    tooLargeError: () => codedError('LIMIT_EXCEEDED'),
  })
}

export function registerSkillsRoute(
  ports: SkillsRoutePorts,
  { service, resources, ready, isClosed }: RegisterSkillsRouteOptions,
): () => void {
  return ports.webServer.register({
    kind: 'exact',
    path: resources.routes.skills,
    async handler(request, response) {
      let result: SkillsHttpResult
      try {
        try {
          await ready
        } catch {
          throw codedError('UNAVAILABLE')
        }
        if (isClosed()) {
          result = fail(503, 'UNAVAILABLE')
        } else {
          let body: Buffer | undefined
          if (request.method === 'POST') body = await readRequestBody(request)
          result = isClosed()
            ? fail(503, 'UNAVAILABLE')
            : await handleSkillsRequest({
                service,
                headers: request.headers,
                body,
                url: request.url,
                method: request.method,
                enabled: resources.getConfig().skills.enabled,
              })
        }
      } catch (error) {
        result = errorResult(error)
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
