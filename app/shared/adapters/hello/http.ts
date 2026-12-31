import {
  hasJsonContentType,
  hasOnlyKeys,
  isCrossSiteRequest,
  isPlainObject,
  readErrorCode,
  readJsonBody,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../../http/json-body.ts'

const CODE_RE = /^[A-Z_]+$/

interface HelloActionSpec {
  readonly method: 'saveDraft' | 'applyBase' | 'resume' | 'abandon' | 'skipDingtalk'
  readonly allowedKeys: ReadonlySet<string>
}

const ACTION_SPECS = new Map<string, HelloActionSpec>([
  ['save-draft', { method: 'saveDraft', allowedKeys: new Set(['action', 'expectedRevision', 'patch', 'step']) }],
  ['apply-base', { method: 'applyBase', allowedKeys: new Set(['action', 'operationId', 'expectedRevision', 'expectedSources']) }],
  ['resume', { method: 'resume', allowedKeys: new Set(['action', 'operationId']) }],
  ['abandon', { method: 'abandon', allowedKeys: new Set(['action', 'operationId', 'expectedRevision']) }],
  ['skip-dingtalk', { method: 'skipDingtalk', allowedKeys: new Set(['action', 'expectedRevision']) }],
])

export interface HelloHttpServicePort {
  bootstrap(): Promise<unknown> | unknown
  inspectOperation(args: { operationId: string }): Promise<unknown> | unknown
  saveDraft(args: Record<string, unknown>): Promise<unknown> | unknown
  applyBase(args: Record<string, unknown>): Promise<unknown> | unknown
  resume(args: Record<string, unknown>): Promise<unknown> | unknown
  abandon(args: Record<string, unknown>): Promise<unknown> | unknown
  skipDingtalk(args: Record<string, unknown>): Promise<unknown> | unknown
}

export interface CreateHelloHttpHandlerOptions {
  readonly getService: () => HelloHttpServicePort | null | undefined
  readonly getFailure?: () => string | null
  readonly maxBodyBytes?: number
}

export type HelloHttpHandler = (request: HttpRequestLike, response: HttpResponseLike) => Promise<void>

export function createHelloHttpHandler({
  getService,
  getFailure = () => null,
  maxBodyBytes = 131072,
}: CreateHelloHttpHandlerOptions): HelloHttpHandler {
  return async (request, response) => {
    const reply = (status: number, body: Record<string, unknown>) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    const fail = (status: number, code: string) =>
      reply(status, { ok: false, error: { code, message: code, retryable: status === 503 } })

    try {
      const service = getService()
      if (!service) {
        fail(503, getFailure() || 'HELLO_INITIALIZING')
        return
      }
      if (request.method === 'GET') {
        const url = new URL(request.url || '/', 'http://localhost')
        const action = url.searchParams.get('action')
        if (!action) {
          reply(200, { ok: true, data: await service.bootstrap() })
          return
        }
        if (action !== 'operation') {
          fail(400, 'HELLO_UNKNOWN_ACTION')
          return
        }
        reply(200, { ok: true, data: await service.inspectOperation({ operationId: url.searchParams.get('id') ?? '' }) })
        return
      }
      if (request.method !== 'POST') {
        fail(405, 'HELLO_METHOD_NOT_ALLOWED')
        return
      }
      const headers = request.headers
      if (isCrossSiteRequest(headers)) {
        fail(403, 'HELLO_CROSS_ORIGIN')
        return
      }
      if (!hasJsonContentType(headers)) {
        fail(415, 'HELLO_JSON_REQUIRED')
        return
      }
      let parsed: unknown
      try {
        parsed = await readJsonBody(request, maxBodyBytes, {
          empty: 'error',
          trimEmpty: false,
          fatalUtf8: false,
          onLimit: 'stop',
          tooLargeCode: 'HELLO_BODY_TOO_LARGE',
          invalidCode: 'HELLO_INVALID_JSON',
        })
      } catch (error) {
        const code = readErrorCode(error)
        if (code === 'HELLO_BODY_TOO_LARGE') {
          fail(413, 'HELLO_BODY_TOO_LARGE')
          return
        }
        if (code === 'HELLO_INVALID_JSON') {
          fail(400, 'HELLO_INVALID_JSON')
          return
        }
        throw error
      }
      if (!isPlainObject(parsed) || typeof parsed.action !== 'string') {
        fail(400, 'HELLO_UNKNOWN_ACTION')
        return
      }
      const spec = ACTION_SPECS.get(parsed.action)
      if (!spec) {
        fail(400, 'HELLO_UNKNOWN_ACTION')
        return
      }
      if (!hasOnlyKeys(parsed, spec.allowedKeys)) {
        fail(400, 'HELLO_UNKNOWN_FIELD')
        return
      }
      const { action: _action, ...args } = parsed
      reply(200, { ok: true, data: await service[spec.method](args) })
    } catch (error) {
      const rawCode = readErrorCode(error)
      const code = rawCode && CODE_RE.test(rawCode) ? rawCode : 'HELLO_FAILED'
      fail(code.includes('NOT_FOUND') ? 404 : 409, code)
    }
  }
}
