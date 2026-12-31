/**
 * 桌面端私有偏好模块（DESKTOP.routes.preferences）。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { DESKTOP, LIMITS } from '../../../core/contracts/spec.ts'
import { readJsonBody } from '../../shared/http/json-body.ts'
import { loopbackRejection } from '../fish-runtime.ts'
import { createStorageService, type StorageServiceOptions } from '../storage/service.ts'

export interface DesktopPreferences {
  preventIdleSleep: boolean
}

export interface PreferencesContext {
  readonly desktopDir?: string
  readonly resources?: {
    readonly homeRoot?: string
    readonly limits?: { readonly jsonBodyBytes?: number }
  }
  readonly hostContext?: {
    readonly shell?: {
      readonly storageRoots?: Partial<StorageServiceOptions>
    }
  }
  onPreferenceChange?(preferences: DesktopPreferences): void
}

export interface PreferencesRuntime {
  readonly routes: {
    register(registration: {
      readonly kind: 'exact'
      readonly path: string
      handler(request: IncomingMessage, response: ServerResponse): Promise<void> | void
    }): () => void
  }
}

interface HttpErrorShape {
  readonly status?: unknown
  readonly cancelled?: unknown
  readonly message?: unknown
}

function asErrorShape(error: unknown): HttpErrorShape | null {
  return error !== null && typeof error === 'object' ? error : null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function replyJson(
  response: ServerResponse,
  status: number,
  body: object,
  head = false,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  response.end(head ? undefined : JSON.stringify(body))
}

function isCrossSite(request: IncomingMessage): boolean {
  if (loopbackRejection(request) || request.headers?.origin === 'null') return true
  const origin = request.headers?.origin
  if (!origin) return false
  try {
    return new URL(origin).host !== request.headers.host
  } catch {
    return true
  }
}

export function readDesktopPreferences(file: string): DesktopPreferences {
  const defaults: DesktopPreferences = { ...DESKTOP.preferences }
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (isPlainObject(raw) && typeof raw.preventIdleSleep === 'boolean') {
      defaults.preventIdleSleep = raw.preventIdleSleep
    }
  } catch { /* missing or broken: use defaults */ }
  return defaults
}

function writeDesktopPreferences(file: string, next: DesktopPreferences): DesktopPreferences {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(next)}\n`)
  renameSync(temporary, file)
  return next
}

export function install(runtime: PreferencesRuntime, context: PreferencesContext = {}): {
  get(): DesktopPreferences
  close(): Promise<void> | void
} {
  const desktopDir = context.desktopDir
  if (!desktopDir) return { get: () => ({ ...DESKTOP.preferences }), close() {} }

  const preferencesFile = join(desktopDir, DESKTOP.files.preferences)
  const maxBodyBytes = context.resources?.limits?.jsonBodyBytes || LIMITS.jsonBodyBytes
  const onPreferenceChange = context.onPreferenceChange
  let current = readDesktopPreferences(preferencesFile)

  const storage = createStorageService({
    desktopDir,
    homeRoot: context.resources?.homeRoot,
    ...(context.hostContext?.shell?.storageRoots || {}),
  })

  const disposePrefs = runtime.routes.register({
    kind: 'exact',
    path: DESKTOP.routes.preferences,
    handler: async (request, response) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        current = readDesktopPreferences(preferencesFile)
        replyJson(response, 200, { ok: true, preferences: current }, request.method === 'HEAD')
        return
      }
      if (request.method !== 'PUT' && request.method !== 'POST') {
        replyJson(response, 405, { ok: false, error: 'method-not-allowed' }, false, { allow: 'GET, HEAD, PUT, POST' })
        return
      }
      let payload: unknown
      try {
        payload = await readJsonBody(request, maxBodyBytes)
      } catch (error: unknown) {
        if (asErrorShape(error)?.status === 413) {
          replyJson(response, 413, { ok: false, error: 'body-too-large' })
          return
        }
        replyJson(response, 400, { ok: false, error: 'invalid-json' })
        return
      }
      if (!isPlainObject(payload) || typeof payload.preventIdleSleep !== 'boolean') {
        replyJson(response, 400, { ok: false, error: 'invalid-preferences' })
        return
      }
      current = writeDesktopPreferences(preferencesFile, {
        ...readDesktopPreferences(preferencesFile),
        preventIdleSleep: payload.preventIdleSleep,
      })
      try { onPreferenceChange?.(current) } catch { /* best effort */ }
      replyJson(response, 200, { ok: true, preferences: current })
    },
  })

  const disposeStorage = runtime.routes.register({
    kind: 'exact',
    path: DESKTOP.routes.storage,
    handler: async (request, response) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        const url = new URL(request.url || '/', 'http://127.0.0.1')
        const force = url.searchParams.get('refresh') === '1'
        const statusOnly = url.searchParams.get('status') === '1'
        if (statusOnly) {
          replyJson(response, 200, { ok: true, ...storage.status() }, request.method === 'HEAD')
          return
        }
        try {
          const report = await storage.scan({ force })
          replyJson(response, 200, { ok: true, scanning: false, report }, request.method === 'HEAD')
        } catch (error: unknown) {
          const info = asErrorShape(error)
          if (info?.cancelled) {
            replyJson(response, 200, { ok: true, cancelled: true, ...storage.status() }, request.method === 'HEAD')
            return
          }
          const message = typeof info?.message === 'string' && info.message ? info.message : 'storage-scan-failed'
          replyJson(response, 500, { ok: false, error: message }, request.method === 'HEAD')
        }
        return
      }
      if (request.method !== 'POST') {
        replyJson(response, 405, { ok: false, error: 'method-not-allowed' }, false, { allow: 'GET, HEAD, POST' })
        return
      }
      if (isCrossSite(request)) {
        replyJson(response, 403, { ok: false, error: 'forbidden' })
        return
      }
      let payload: unknown
      try {
        payload = await readJsonBody(request, maxBodyBytes)
      } catch (error: unknown) {
        const tooLarge = asErrorShape(error)?.status === 413
        replyJson(response, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'body-too-large' : 'invalid-json' })
        return
      }
      const action = isPlainObject(payload) ? payload.action : undefined
      if (action === 'cancel') {
        replyJson(response, 200, { ok: true, ...storage.cancel() })
        return
      }
      if (action !== 'clearCache') {
        replyJson(response, 400, { ok: false, error: 'invalid-storage-action' })
        return
      }
      try {
        const result = await storage.clearCache()
        replyJson(response, 200, { ok: true, ...result })
      } catch (error: unknown) {
        const message = asErrorShape(error)?.message
        replyJson(response, 500, { ok: false, error: typeof message === 'string' && message ? message : 'storage-clean-failed' })
      }
    },
  })

  return {
    get: () => ({ ...current }),
    async close() {
      disposePrefs()
      disposeStorage()
      await storage.close()
    },
  }
}
