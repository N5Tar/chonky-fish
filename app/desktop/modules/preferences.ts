/**
 * 桌面端私有偏好模块（DESKTOP.routes.preferences）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { DESKTOP, LIMITS } from '../../../core/contracts/spec.ts'
import { readJsonBody } from '../../shared/http/json-body.ts'
import { parseOwnerAvatarUpdate, validateOwnerAvatarDataUrl } from '../algorithms/owner-avatar.ts'
import { loopbackRejection } from '../fish-runtime.ts'
import { createStorageService, type StorageServiceOptions } from '../storage/service.ts'

export interface DesktopPreferences {
  preventIdleSleep: boolean
  ownerAvatar: string | null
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

function computePreferencesEtag(serialized: string): string {
  return `"${createHash('sha256').update(serialized).digest('base64url').slice(0, 16)}"`
}

function readPreferencesStatKey(file: string): string | null {
  try {
    const stat = statSync(file, { bigint: true })
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return null
  }
}

function parseDesktopPreferences(raw: unknown): DesktopPreferences {
  const defaults: DesktopPreferences = { ...DESKTOP.preferences }
  if (!isPlainObject(raw)) return defaults
  if (typeof raw.preventIdleSleep === 'boolean') {
    defaults.preventIdleSleep = raw.preventIdleSleep
  }
  defaults.ownerAvatar = validateOwnerAvatarDataUrl(raw.ownerAvatar)
  return defaults
}

function readPreferencesEntry(file: string): {
  readonly statKey: string | null
  readonly preferences: DesktopPreferences
  readonly etag: string
} {
  const statKey = readPreferencesStatKey(file)
  let preferences: DesktopPreferences = { ...DESKTOP.preferences }
  if (statKey !== null) {
    try {
      preferences = parseDesktopPreferences(JSON.parse(readFileSync(file, 'utf8')))
    } catch { /* missing or broken: use defaults */ }
  }
  return {
    statKey,
    preferences,
    etag: computePreferencesEtag(JSON.stringify(preferences)),
  }
}

export function readDesktopPreferences(file: string): DesktopPreferences {
  try {
    return parseDesktopPreferences(JSON.parse(readFileSync(file, 'utf8')))
  } catch { /* missing or broken: use defaults */ }
  return { ...DESKTOP.preferences }
}

function writeDesktopPreferences(file: string, next: DesktopPreferences): {
  readonly statKey: string | null
  readonly preferences: DesktopPreferences
  readonly etag: string
} {
  mkdirSync(dirname(file), { recursive: true })
  const serialized = `${JSON.stringify(next)}\n`
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, serialized)
  renameSync(temporary, file)
  return {
    statKey: readPreferencesStatKey(file),
    preferences: next,
    etag: computePreferencesEtag(JSON.stringify(next)),
  }
}

export function install(runtime: PreferencesRuntime, context: PreferencesContext = {}): {
  get(): DesktopPreferences
  close(): Promise<void> | void
} {
  const desktopDir = context.desktopDir
  if (!desktopDir) return { get: () => ({ ...DESKTOP.preferences }), close() {} }

  const preferencesFile = join(desktopDir, DESKTOP.files.preferences)
  const maxBodyBytes = context.resources?.limits?.jsonBodyBytes || LIMITS.jsonBodyBytes
  const prefsMaxBodyBytes = Math.max(maxBodyBytes, DESKTOP.ownerAvatar.maxRequestBytes)
  const onPreferenceChange = context.onPreferenceChange
  // Per-instance cache scoped strictly to this desktopDir closure; invalidated on stat change or write.
  let cached = readPreferencesEntry(preferencesFile)

  const loadCurrent = () => {
    const statKey = readPreferencesStatKey(preferencesFile)
    if (statKey !== cached.statKey) {
      cached = readPreferencesEntry(preferencesFile)
    }
    return cached
  }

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
        const entry = loadCurrent()
        if (request.headers?.['if-none-match'] === entry.etag) {
          response.writeHead(304, { 'cache-control': 'no-store', etag: entry.etag })
          response.end()
          return
        }
        replyJson(response, 200, { ok: true, preferences: entry.preferences }, request.method === 'HEAD', { etag: entry.etag })
        return
      }
      if (request.method !== 'PUT' && request.method !== 'POST') {
        replyJson(response, 405, { ok: false, error: 'method-not-allowed' }, false, { allow: 'GET, HEAD, PUT, POST' })
        return
      }
      let payload: unknown
      try {
        payload = await readJsonBody(request, prefsMaxBodyBytes, { onLimit: 'drain' })
      } catch (error: unknown) {
        if (asErrorShape(error)?.status === 413) {
          replyJson(response, 413, { ok: false, error: 'body-too-large' })
          return
        }
        replyJson(response, 400, { ok: false, error: 'invalid-json' })
        return
      }
      if (!isPlainObject(payload)) {
        replyJson(response, 400, { ok: false, error: 'invalid-preferences' })
        return
      }
      const hasSleep = Object.hasOwn(payload, 'preventIdleSleep')
      const hasAvatar = Object.hasOwn(payload, 'ownerAvatar')
      if (!hasSleep && !hasAvatar) {
        replyJson(response, 400, { ok: false, error: 'invalid-preferences' })
        return
      }
      if (hasSleep && typeof payload.preventIdleSleep !== 'boolean') {
        replyJson(response, 400, { ok: false, error: 'invalid-preferences' })
        return
      }
      let nextOwnerAvatar: string | null | undefined
      if (hasAvatar) {
        const parsedAvatar = parseOwnerAvatarUpdate(payload.ownerAvatar)
        if (!parsedAvatar.ok) {
          const status = parsedAvatar.error === 'owner-avatar-too-large' ? 413 : 400
          replyJson(response, status, { ok: false, error: parsedAvatar.error })
          return
        }
        nextOwnerAvatar = parsedAvatar.value
      }
      const previous = loadCurrent().preferences
      const next: DesktopPreferences = {
        preventIdleSleep: hasSleep ? (payload.preventIdleSleep as boolean) : previous.preventIdleSleep,
        ownerAvatar: hasAvatar ? (nextOwnerAvatar ?? null) : previous.ownerAvatar,
      }
      cached = writeDesktopPreferences(preferencesFile, next)
      if (next.preventIdleSleep !== previous.preventIdleSleep) {
        try { onPreferenceChange?.(next) } catch { /* best effort */ }
      }
      replyJson(response, 200, { ok: true, preferences: cached.preferences }, false, { etag: cached.etag })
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
    get: () => ({ ...loadCurrent().preferences }),
    async close() {
      disposePrefs()
      disposeStorage()
      await storage.close()
    },
  }
}
