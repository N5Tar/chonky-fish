/**
 * 桌面端主动消息模块。
 *
 * 职责：
 *   1. 使用 context.desktopResources（proactive.json 落在桌面自有目录）创建
 *      core/modules/proactive/proactive.ts 服务，投递走 runtime.deliver；
 *   2. 启动时注册 runtime.sessionId 为 activeSessionId，使日程扫描器与主动消息能定位会话；
 *   3. 注册 ROUTES.session / ROUTES.proactive / ROUTES.proactiveUnreadClear。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { LIMITS, ROUTES } from '../../../core/contracts/spec.ts'
import { NUDGE_SOURCE } from '../../../core/modules/proactive/narration.ts'
import { readJsonBody } from '../../shared/http/json-body.ts'
import type { ProactiveDeliverer } from '../../../core/modules/proactive/proactive.ts'
import { createProactiveService, type LocalProactiveServiceOptions } from '../../shared/storage/proactive.ts'

interface ProactiveRouteTable {
  readonly session?: string
  readonly proactive?: string
  readonly proactiveUnreadClear?: string
}

interface ProactiveLimits {
  readonly jsonBodyBytes: number
}

export type ProactiveResources = LocalProactiveServiceOptions['resources'] & {
  readonly routes?: ProactiveRouteTable
  readonly limits?: ProactiveLimits
}

export interface ProactiveDeliveryResult {
  readonly ok?: boolean
  readonly error?: string
  readonly messageId?: string
  readonly sessionId?: string
}

export interface ProactiveRuntime {
  readonly sessionId?: string
  deliver?(sessionId: string, text: string, options: { readonly source: object } & object): Promise<ProactiveDeliveryResult | null | undefined>
  readonly routes: {
    register(registration: {
      readonly kind: 'exact'
      readonly path: string
      handler(request: IncomingMessage, response: ServerResponse): void
    }): () => void
  }
}

export interface ProactiveContext {
  readonly resources?: ProactiveResources
  readonly desktopResources?: ProactiveResources
  readonly hostContext?: {
    readonly shell?: {
      readonly requirePanelSession?: boolean
    }
  }
  readonly logger?: { warn?(...args: unknown[]): void; info?(...args: unknown[]): void }
  readonly autoRegisterActiveSession?: boolean
  onActiveSession?(sessionId: string): void
}

type ProactiveServiceLike = ReturnType<typeof createProactiveService>

type BodyReadResult =
  | { readonly tooLarge: true }
  | { readonly tooLarge: false; readonly body: unknown }

function asErrorShape(error: unknown): { readonly status?: unknown; readonly message?: unknown } | null {
  return error !== null && typeof error === 'object' ? error : null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function replyJson(response: ServerResponse, request: IncomingMessage, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(body))
}

function readProactiveBody(request: IncomingMessage, limit: number): Promise<BodyReadResult> {
  return readJsonBody(request, limit, { empty: 'null', trimEmpty: false, onLimit: 'drain' })
    .then((body: unknown): BodyReadResult => ({ tooLarge: false, body }))
    .catch((error: unknown): BodyReadResult => (
      asErrorShape(error)?.status === 413 ? { tooLarge: true } : { tooLarge: false, body: null }
    ))
}

/**
 * 装配桌面端主动消息模块。
 */
export function install(runtime: ProactiveRuntime, context: ProactiveContext = {}): {
  readonly service?: ProactiveServiceLike
  readonly registerActiveSession?: ProactiveServiceLike['registerActiveSession']
  readonly send?: ProactiveServiceLike['send']
  readonly clearUnread?: ProactiveServiceLike['clearUnread']
  readonly inspect?: ProactiveServiceLike['inspect']
  close(): void
} {
  const desktopResources = context.desktopResources || context.resources
  if (!desktopResources) return { close() {} }

  const routes = desktopResources.routes || ROUTES
  const limits = desktopResources.limits || LIMITS
  const sessionPath = routes.session || ROUTES.session
  const proactivePath = routes.proactive || ROUTES.proactive
  const clearPath = routes.proactiveUnreadClear || ROUTES.proactiveUnreadClear
  const requirePanelSession = context.hostContext?.shell?.requirePanelSession === true

  let proactive: ProactiveServiceLike

  const deliverer: ProactiveDeliverer = {
    async deliver(sessionId: string, text: string, options: { readonly source?: unknown } & object = {}) {
      if (requirePanelSession && (sessionId !== runtime.sessionId || sessionId !== proactive.activeSessionId())) {
        return { ok: false, error: 'no-panel-session' }
      }
      if (typeof runtime?.deliver !== 'function') {
        return { ok: false, error: 'no-deliverer' }
      }
      const source = options?.source && typeof options.source === 'object' ? options.source : NUDGE_SOURCE
      const result = await runtime.deliver(sessionId, text, { ...options, source })
      if (!result || !result.ok) {
        return { ok: false, error: result?.error || 'deliver-failed' }
      }
      return { ok: true, messageId: result.messageId, sessionId: result.sessionId }
    },
  }

  proactive = createProactiveService({
    resources: desktopResources,
    deliverer,
    logger: context.logger,
  })

  if (!requirePanelSession && context.autoRegisterActiveSession !== false && typeof runtime?.sessionId === 'string' && runtime.sessionId.trim()) {
    proactive.registerActiveSession(runtime.sessionId)
  }

  const disposers: (() => void)[] = []

  disposers.push(runtime.routes.register({
    kind: 'exact',
    path: sessionPath,
    handler: (request, response) => {
      if (request.method !== 'PUT' && request.method !== 'POST') {
        replyJson(response, request, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      void readProactiveBody(request, limits.jsonBodyBytes).then(read => {
        if (read.tooLarge) {
          replyJson(response, request, 413, { ok: false, error: 'body-too-large' })
          return
        }
        const body = isPlainObject(read.body) ? read.body : null
        const hasFocus = Boolean(body && Object.hasOwn(body, 'panelFocused'))
        const panelFocused = hasFocus
          ? body?.panelFocused === true ? true : body?.panelFocused === false ? false : undefined
          : undefined
        if (hasFocus && panelFocused === undefined) {
          replyJson(response, request, 400, { ok: false, error: 'invalid-panel-focused' })
          return
        }
        if (requirePanelSession && body?.sessionId !== runtime.sessionId) {
          replyJson(response, request, 400, { ok: false, error: 'invalid-session' })
          return
        }
        const result = proactive.registerActiveSession(body?.sessionId, hasFocus ? { panelFocused } : {})
        if (!result.ok) {
          replyJson(response, request, 400, result)
          return
        }
        if (typeof result.sessionId === 'string') context.onActiveSession?.(result.sessionId)
        if (hasFocus) {
          replyJson(response, request, 200, {
            ok: true,
            unreadCount: result.unreadCount,
            panelFocused: result.panelFocused,
          })
          return
        }
        response.writeHead(204)
        response.end()
      }).catch((error: unknown) => {
        const info = asErrorShape(error)
        replyJson(response, request, 500, { ok: false, error: String(info?.message || error) })
      })
    },
  }))

  disposers.push(runtime.routes.register({
    kind: 'exact',
    path: proactivePath,
    handler: (request, response) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        replyJson(response, request, 200, proactive.inspect())
        return
      }
      if (request.method !== 'POST') {
        replyJson(response, request, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      void readProactiveBody(request, limits.jsonBodyBytes).then(async read => {
        if (read.tooLarge) {
          replyJson(response, request, 413, { ok: false, error: 'body-too-large' })
          return
        }
        const body = isPlainObject(read.body) ? read.body : null
        const result = await proactive.send({
          sessionId: typeof body?.sessionId === 'string' ? body.sessionId : null,
          narration: typeof body?.narration === 'string' ? body.narration : null,
          kind: typeof body?.kind === 'string' ? body.kind : 'manual',
        })
        replyJson(response, request, result.ok ? 200 : 409, result)
      }).catch((error: unknown) => {
        const info = asErrorShape(error)
        replyJson(response, request, 500, { ok: false, error: String(info?.message || error) })
      })
    },
  }))

  disposers.push(runtime.routes.register({
    kind: 'exact',
    path: clearPath,
    handler: (request, response) => {
      if (request.method !== 'POST') {
        replyJson(response, request, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      replyJson(response, request, 200, proactive.clearUnread())
    },
  }))

  return {
    service: proactive,
    registerActiveSession: proactive.registerActiveSession,
    send: proactive.send,
    clearUnread: proactive.clearUnread,
    inspect: proactive.inspect,
    close() {
      while (disposers.length) {
        const stop = disposers.pop()
        try { stop?.() } catch { /* already gone */ }
      }
      proactive.dispose()
    },
  }
}
