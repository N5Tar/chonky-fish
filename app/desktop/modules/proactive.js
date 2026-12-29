/**
 * 桌面端主动消息模块。
 *
 * 职责：
 *   1. 使用 context.desktopResources（proactive.json 落在桌面自有目录）创建
 *      core/modules/proactive/proactive.js 服务，投递走 runtime.deliver；
 *   2. 启动时注册 runtime.sessionId 为 activeSessionId，使日程扫描器与主动消息能定位会话；
 *   3. 注册 ROUTES.session / ROUTES.proactive / ROUTES.proactiveUnreadClear。
 */
import { LIMITS, ROUTES } from '../../../core/contracts/spec.js'
import { NUDGE_SOURCE } from '../../../core/modules/proactive/narration.js'
import { createProactiveService } from '../../shared/storage/proactive.js'


function replyJson(response, request, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(body))
}

function readJsonBody(request, limit) {
  return new Promise((resolve) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (tooLarge) {
        resolve({ __tooLarge: true })
        return
      }
      if (chunks.length === 0) {
        resolve(null)
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    request.on('error', () => resolve(null))
  })
}

/**
 * 装配桌面端主动消息模块。
 *
 * @param {any} runtime
 * @param {{
 *   resources?: any,
 *   desktopResources?: any,
 *   logger?: { warn?: Function, info?: Function },
 *   autoRegisterActiveSession?: boolean,
 *   onActiveSession?: (sessionId: string) => void,
 * }} [context]
 */
export function install(runtime, context = {}) {
  const desktopResources = context.desktopResources || context.resources
  if (!desktopResources) return { close() {} }

  const routes = desktopResources.routes || ROUTES
  const limits = desktopResources.limits || LIMITS
  const sessionPath = routes.session || ROUTES.session
  const proactivePath = routes.proactive || ROUTES.proactive
  const clearPath = routes.proactiveUnreadClear || ROUTES.proactiveUnreadClear
  const requirePanelSession = context.hostContext?.shell?.requirePanelSession === true

  const deliverer = {
    async deliver(sessionId, text, options = {}) {
      if (requirePanelSession && (sessionId !== runtime.sessionId || sessionId !== proactive.activeSessionId())) {
        return { ok: false, error: 'no-panel-session' }
      }
      if (typeof runtime?.deliver !== 'function') {
        return { ok: false, error: 'no-deliverer' }
      }
      const result = await runtime.deliver(sessionId, text, {
        ...options,
        source: options?.source && typeof options.source === 'object' ? options.source : NUDGE_SOURCE,
      })
      if (!result || !result.ok) {
        return { ok: false, error: result?.error || 'deliver-failed' }
      }
      return { ok: true, messageId: result.messageId, sessionId: result.sessionId }
    },
  }

  const proactive = createProactiveService({
    resources: desktopResources,
    deliverer,
    logger: context.logger,
  })

  if (!requirePanelSession && context.autoRegisterActiveSession !== false && typeof runtime?.sessionId === 'string' && runtime.sessionId.trim()) {
    proactive.registerActiveSession(runtime.sessionId)
  }

  const disposers = []

  disposers.push(runtime.routes.register({
    kind: 'exact',
    path: sessionPath,
    handler: (request, response) => {
      if (request.method !== 'PUT' && request.method !== 'POST') {
        replyJson(response, request, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      readJsonBody(request, limits.jsonBodyBytes).then((body) => {
        if (body?.__tooLarge) {
          replyJson(response, request, 413, { ok: false, error: 'body-too-large' })
          return
        }
        const hasFocus = Boolean(body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'panelFocused'))
        const panelFocused = hasFocus
          ? body.panelFocused === true ? true : body.panelFocused === false ? false : undefined
          : undefined
        if (hasFocus && panelFocused === undefined) {
          replyJson(response, request, 400, { ok: false, error: 'invalid-panel-focused' })
          return
        }
        if (requirePanelSession && body?.sessionId !== runtime.sessionId) {
          replyJson(response, request, 400, { ok: false, error: 'invalid-session' })
          return
        }
        const result = proactive.registerActiveSession(body && body.sessionId, hasFocus ? { panelFocused } : {})
        if (!result.ok) {
          replyJson(response, request, 400, result)
          return
        }
        context.onActiveSession?.(result.sessionId)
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
      }).catch((error) => {
        replyJson(response, request, 500, { ok: false, error: String((error && error.message) || error) })
      })
    },
  }))

  disposers.push(runtime.routes.register({
    kind: 'exact',
    path: proactivePath,
    handler: (request, response) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        const snapshot = proactive.inspect()
        replyJson(response, request, 200, snapshot)
        return
      }
      if (request.method !== 'POST') {
        replyJson(response, request, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      readJsonBody(request, limits.jsonBodyBytes).then((body) => {
        if (body?.__tooLarge) {
          replyJson(response, request, 413, { ok: false, error: 'body-too-large' })
          return
        }
        return proactive.send({
          sessionId: body && typeof body.sessionId === 'string' ? body.sessionId : null,
          narration: body && typeof body.narration === 'string' ? body.narration : null,
          kind: body && typeof body.kind === 'string' ? body.kind : 'manual',
        }).then((result) => {
          replyJson(response, request, result.ok ? 200 : 409, result)
        })
      }).catch((error) => {
        replyJson(response, request, 500, { ok: false, error: String((error && error.message) || error) })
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
        try { stop() } catch { /* already gone */ }
      }
      proactive.dispose()
    },
  }
}
