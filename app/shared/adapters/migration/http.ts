import { LIMITS } from '../../../../core/contracts/spec.ts'
import {
  UTF8_FATAL,
  codedError,
  hasStrictJsonUtf8ContentType,
  hasValidContentLength,
  isPlainObject,
  readErrorCode,
  readHeader,
  readStreamBytes,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../../http/json-body.ts'

const STATUS_BY_CODE = new Map<string, number>([
  ['INVALID_ARCHIVE', 400],
  ['UNSUPPORTED_VERSION', 409],
  ['LIMIT_EXCEEDED', 413],
  ['UNSAFE_PATH', 400],
  ['INVALID_DATA', 400],
  ['MIGRATION_BUSY', 409],
  ['STALE_TARGET', 409],
  ['BACKUP_FAILED', 500],
  ['IMPORT_FAILED', 500],
  ['RECOVERY_REQUIRED', 503],
  ['NOT_FOUND', 404],
])

export interface MigrationAuthPort {
  requestRejection(request: HttpRequestLike): number | undefined
}

export interface MigrationWebServerPort {
  register(route: {
    readonly kind: 'exact'
    readonly path: string
    handler(request: HttpRequestLike, response: HttpResponseLike): Promise<void>
  }): () => void
}

export interface MigrationPorts {
  readonly connection: MigrationAuthPort
  readonly webServer: MigrationWebServerPort
}

export interface MigrationRoutesMap {
  readonly migrationExport: string
  readonly migrationImportInspect: string
  readonly migrationImportCommit: string
  readonly migrationImportCancel: string
  readonly migrationStatus: string
}

export interface MigrationServicePort {
  prepareExport(): Promise<unknown> | unknown
  download(id: string | null): Promise<Buffer> | Buffer
  inspect(archive: Buffer): Promise<unknown> | unknown
  commit(id: string): Promise<unknown> | unknown
  cancel(id: string): Promise<unknown> | unknown
  status(id: string | null): Promise<unknown> | unknown
}

export interface RegisterMigrationRoutesOptions {
  readonly service: MigrationServicePort
  readonly resources: { readonly routes: MigrationRoutesMap }
  readonly ready: Promise<unknown>
  readonly isClosed: () => boolean
}

function resultError(error: unknown): { status: number; code: string } {
  const code = readErrorCode(error)
  if (code !== undefined) {
    const status = STATUS_BY_CODE.get(code)
    if (status !== undefined) return { status, code }
  }
  return { status: 500, code: 'MIGRATION_FAILED' }
}

function send(response: HttpResponseLike, status: number, data: unknown, head = false): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(head ? undefined : JSON.stringify(data))
}

function fail(response: HttpResponseLike, status: number, code: string): void {
  send(response, status, { ok: false, error: { code } })
}

function authorize(request: HttpRequestLike, response: HttpResponseLike, connection: MigrationAuthPort): boolean {
  const rejection = connection.requestRejection(request)
  if (rejection === undefined) return true
  fail(response, rejection, rejection === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN')
  return false
}

function readBody(request: HttpRequestLike, maxBytes: number): Promise<Buffer> {
  if (!hasValidContentLength(request.headers, maxBytes)) {
    return Promise.reject(codedError('LIMIT_EXCEEDED'))
  }
  return readStreamBytes(request, maxBytes, {
    onLimit: 'stop',
    tooLargeError: () => codedError('LIMIT_EXCEEDED'),
  })
}

async function readJsonPayload(req: HttpRequestLike, maxBytes = 4096): Promise<unknown> {
  if (!hasStrictJsonUtf8ContentType(req.headers, false)) {
    throw codedError('UNSUPPORTED_MEDIA_TYPE')
  }
  const bytes = await readBody(req, maxBytes)
  try {
    return JSON.parse(UTF8_FATAL.decode(bytes))
  } catch {
    throw codedError('INVALID_DATA')
  }
}

function queryId(req: HttpRequestLike): string | null {
  return new URL(req.url || '/', 'http://local').searchParams.get('id')
}

async function readPayloadId(req: HttpRequestLike, res: HttpResponseLike): Promise<string | null> {
  const payload = await readJsonPayload(req)
  if (!isPlainObject(payload) || typeof payload.id !== 'string' || Object.keys(payload).some((key) => key !== 'id')) {
    fail(res, 400, 'INVALID_ARGUMENT')
    return null
  }
  return payload.id
}

export function registerMigrationRoutes(
  ports: MigrationPorts,
  { service, resources, ready, isClosed }: RegisterMigrationRoutesOptions,
): () => void {
  const routes = resources.routes
  const connection = ports.connection
  if (!connection || typeof connection.requestRejection !== 'function') {
    throw new Error('Connection request authentication is required for migration routes')
  }
  const regs: Array<() => void> = []
  const register = (
    path: string,
    handler: (req: HttpRequestLike, res: HttpResponseLike) => Promise<void>,
    { checkClosed = true } = {},
  ): void => {
    regs.push(ports.webServer.register({
      kind: 'exact',
      path,
      async handler(req, res) {
        if (!authorize(req, res, connection)) return
        try {
          await ready
          if (checkClosed && isClosed()) {
            fail(res, 503, 'UNAVAILABLE')
            return
          }
          await handler(req, res)
        } catch (error) {
          const out = resultError(error)
          fail(res, out.status, out.code)
        }
      },
    }))
  }

  register(routes.migrationExport, async (req, res) => {
    if (req.method === 'POST') {
      send(res, 200, { ok: true, data: await service.prepareExport() })
      return
    }
    if (req.method !== 'GET') {
      fail(res, 405, 'METHOD_NOT_ALLOWED')
      return
    }
    const archive = await service.download(queryId(req))
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="chonkyfish.fishpack"',
      'content-length': archive.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(archive)
  })
  register(routes.migrationImportInspect, async (req, res) => {
    if (req.method !== 'POST') {
      fail(res, 405, 'METHOD_NOT_ALLOWED')
      return
    }
    const contentType = readHeader(req.headers, 'content-type')
    if (contentType !== 'application/zip' && contentType !== 'application/octet-stream') {
      fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE')
      return
    }
    send(res, 200, { ok: true, data: await service.inspect(await readBody(req, LIMITS.migrationArchiveBytes)) })
  })
  register(routes.migrationImportCommit, async (req, res) => {
    if (req.method === 'GET') {
      send(res, 200, { ok: true, data: await service.status(queryId(req)) })
      return
    }
    if (req.method !== 'POST') {
      fail(res, 405, 'METHOD_NOT_ALLOWED')
      return
    }
    const id = await readPayloadId(req, res)
    if (id !== null) send(res, 200, { ok: true, data: await service.commit(id) })
  })
  register(routes.migrationImportCancel, async (req, res) => {
    if (req.method !== 'POST') {
      fail(res, 405, 'METHOD_NOT_ALLOWED')
      return
    }
    const id = await readPayloadId(req, res)
    if (id !== null) send(res, 200, { ok: true, data: await service.cancel(id) })
  }, { checkClosed: false })

  regs.push(ports.webServer.register({
    kind: 'exact',
    path: routes.migrationStatus,
    async handler(req, res) {
      if (!authorize(req, res, connection)) return
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        fail(res, 405, 'METHOD_NOT_ALLOWED')
        return
      }
      try {
        await ready
        send(res, 200, { ok: true, data: await service.status(queryId(req)) }, req.method === 'HEAD')
      } catch (error) {
        const out = resultError(error)
        fail(res, out.status, out.code)
      }
    },
  }))

  return () => {
    for (const dispose of regs.reverse()) {
      try {
        dispose()
      } catch {
        /* ignore route disposal error */
      }
    }
  }
}
