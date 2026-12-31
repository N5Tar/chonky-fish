import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonBody } from '../../shared/http/json-body.ts'

const REVISION_RE = /^[a-f0-9]{64}$/i

interface ConfigErrorShape {
  readonly status?: unknown
  readonly code?: unknown
  readonly message?: unknown
}

export interface ConfigResources {
  readonly home: string
  readonly paths: object
  readonly routes: { readonly config: string }
  readonly limits: { readonly jsonBodyBytes: number }
  isMigrationBusy?(): boolean
  getConfig(): object
  configRevision(): string
  updateConfig(patch: object, options: { expectedRevision?: string }): Promise<object>
}

export interface ConfigRouteRegistration {
  readonly kind: 'exact'
  readonly path: string
  handler(request: IncomingMessage, response: ServerResponse): Promise<void> | void
}

export interface ConfigRuntime {
  readonly routes: {
    register(registration: ConfigRouteRegistration): () => void
  }
}

export interface ConfigContext {
  readonly resources: ConfigResources
  onMemoryPause?(): void
}

function asObject(value: unknown): ConfigErrorShape | null {
  return value !== null && typeof value === 'object' ? value : null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function replyJson(response: ServerResponse, status: number, body: object, head = false): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(head ? undefined : JSON.stringify(body))
}

function readConfigBody(request: IncomingMessage, limit: number): Promise<unknown> {
  return readJsonBody(request, limit, { empty: 'null', trimEmpty: false }).catch((error: unknown) => {
    if (asObject(error)?.status === 413) throw error
    return null
  })
}

export function install(runtime: ConfigRuntime, context: ConfigContext): { close(): void } {
  const { resources } = context
  const { routes, limits } = resources

  const dispose = runtime.routes.register({
    kind: 'exact',
    path: routes.config,
    handler: (request, response) => {
      if (resources.isMigrationBusy?.()) {
        replyJson(response, 409, { ok: false, error: { code: 'MIGRATION_BUSY' } })
        return
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        replyJson(response, 200, {
          ok: true,
          home: resources.home,
          paths: resources.paths,
          routes,
          config: resources.getConfig(),
          configRevision: resources.configRevision(),
        }, request.method === 'HEAD')
        return
      }
      if (request.method !== 'PUT' && request.method !== 'POST') {
        replyJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      return readConfigBody(request, limits.jsonBodyBytes).then(async patch => {
        if (!isPlainObject(patch)) {
          replyJson(response, 400, { ok: false, error: 'invalid-config' })
          return
        }
        const expectedRevision = request.headers['x-config-revision']
        if (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || !REVISION_RE.test(expectedRevision))) {
          replyJson(response, 400, { ok: false, error: { code: 'CONFIG_REVISION_INVALID' } })
          return
        }
        const config = await resources.updateConfig(patch, { expectedRevision })
        const memory = isPlainObject(patch.memory) ? patch.memory : null
        if (memory?.enabled === false) context.onMemoryPause?.()
        replyJson(response, 200, { ok: true, config, configRevision: resources.configRevision() })
      }).catch((error: unknown) => {
        const info = asObject(error)
        if (info?.status === 413) {
          replyJson(response, 413, { ok: false, error: 'body-too-large' })
        } else if (info?.code === 'MIGRATION_BUSY') {
          replyJson(response, 409, { ok: false, error: { code: 'MIGRATION_BUSY' } })
        } else if (info?.code === 'STALE_TARGET') {
          replyJson(response, 409, { ok: false, error: { code: 'STALE_TARGET', outcome: 'not_applied' } })
        } else if (info?.code === 'VOICE_CONFIG_UNSUPPORTED') {
          replyJson(response, 409, { ok: false, error: { code: 'VOICE_CONFIG_UNSUPPORTED', outcome: 'not_applied' } })
        } else {
          replyJson(response, 500, { ok: false, error: String(info?.message || error) })
        }
      })
    },
  })

  return { close: dispose }
}
