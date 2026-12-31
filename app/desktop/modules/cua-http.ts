/**
 * connections.cua 插件的本地 HTTP 管理处理器。
 * 路由归属 core/contracts/spec.ts 的 ROUTES.cua 前缀，严格执行 loopback + 同源保护。
 */
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { classifyCuaTool, cuaRegistry } from '../../../core/modules/cua/registry.ts'
import { resolveCuaBinary, runCuaDoctor, runCuaPermissionsGrant } from '../../shared/cua/driver.ts'
import { createCuaSession } from '../../shared/cua/session.ts'
import { readCuaConfig, writeCuaConfig } from '../../shared/cua/store.ts'
import { readJsonBody } from '../../shared/http/json-body.ts'
import { loopbackRejection } from '../fish-runtime.ts'
import { renderDesktopDocument, type DesktopHostContext } from '../pages/ui-shell.ts'
import { mountCuaPanel, petCuaRequest } from '../ui/cua-panel.ts'
import { cuaRoutes } from './cua-routes.ts'

const here = dirname(fileURLToPath(import.meta.url))
const cuaTailHtml = `<script>(${mountCuaPanel})(document.getElementById('cuaPage'), (${petCuaRequest})(${JSON.stringify(cuaRoutes)}))()</script>`
let cachedCuaCss: string | null = null

function readCuaCss(): string {
  if (cachedCuaCss === null) cachedCuaCss = readFileSync(join(here, '../ui/cua-panel.css'), 'utf8')
  return cachedCuaCss
}

interface HttpErrorShape {
  readonly status?: unknown
  readonly message?: unknown
}

export interface CuaPluginOptions {
  readonly resources: { readonly paths: { readonly cua: string } }
  readonly hostContext: DesktopHostContext
  route(path: string, handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void, kind?: 'exact' | 'prefix'): void
  readonly notice?: string
  readonly signal: AbortSignal
  onChange?(scope: 'work' | 'pet'): Promise<unknown> | unknown
}

function errorInfo(error: unknown): HttpErrorShape | null {
  return error !== null && typeof error === 'object' ? error : null
}

function sendJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function sendHtml(response: ServerResponse, html: string): void {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end(html)
}

function isCrossSite(request: IncomingMessage): boolean {
  if (loopbackRejection(request)) return true
  const origin = request.headers?.origin
  if (!origin) return false
  if (origin === 'null') return true
  try {
    return new URL(origin).host !== request.headers.host
  } catch {
    return true
  }
}

export function cuaPlugin({ resources, hostContext, route, notice, signal, onChange }: CuaPluginOptions): void {
  const cuaFile = resources.paths.cua
  let lastDoctor: object | null = null

  route(ROUTES.cua, async (request, response) => {
    if (isCrossSite(request)) {
      sendJson(response, 403, { ok: false, error: '拒绝跨站访问' })
      return
    }

    const url = new URL(request.url ?? '', 'http://127.0.0.1')
    const pathname = url.pathname
    const scope = url.searchParams.get('scope') === 'work' ? 'work' : 'pet'

    if (pathname === ROUTES.cuaPage) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { ok: false })
        return
      }
      const html = renderDesktopDocument({
        activeId: 'cua',
        title: '桌面操控',
        notice,
        hostContext,
        headExtra: `<style>${readCuaCss()}</style>`,
        bodyHtml: '<main id="cuaPage"></main>',
        tailHtml: cuaTailHtml,
      })
      sendHtml(response, html)
      return
    }

    if (pathname === ROUTES.cua && (request.method === 'GET' || request.method === 'HEAD')) {
      const config = readCuaConfig(cuaFile)
      const binary = resolveCuaBinary(config)
      sendJson(response, 200, {
        ok: true,
        scope,
        config,
        binary,
        doctor: lastDoctor,
        backends: cuaRegistry.backends,
        toolGroups: cuaRegistry.toolGroups,
        installCommand: process.platform === 'win32' ? DESKTOP.windows.workTools.cuaInstall : DESKTOP.cua.installCommand,
        windows: process.platform === 'win32',
        workActive: hostContext.catalog?.active?.includes('work.cua') ?? false,
        companionActive: hostContext.catalog?.active?.includes('companion.cua-tools') ?? false,
      })
      return
    }

    if (pathname === ROUTES.cua && request.method === 'PUT') {
      let body: unknown
      try {
        body = await readJsonBody(request, DESKTOP.cua.requestBytes, {
          trimEmpty: false,
          requireObject: true,
          tooLargeMessage: '请求体过大',
          invalidMessage: 'JSON 格式无效',
          nonObjectMessage: '请求体须为 JSON 对象',
        })
      } catch (error: unknown) {
        const info = errorInfo(error)
        const status = typeof info?.status === 'number' ? info.status : 400
        const message = typeof info?.message === 'string' && info.message ? info.message : '请求无效'
        sendJson(response, status, { ok: false, error: message })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(response, 400, { ok: false, error: '请求体须为 JSON 对象' })
        return
      }
      const config = writeCuaConfig(cuaFile, body)
      const binary = resolveCuaBinary(config)
      lastDoctor = null
      try { await onChange?.(scope) } catch { /* ignore listener failure */ }
      sendJson(response, 200, { ok: true, config, binary })
      return
    }

    if (pathname === ROUTES.cuaDoctor && request.method === 'POST') {
      const config = readCuaConfig(cuaFile)
      const doctor = await runCuaDoctor(config, { signal })
      lastDoctor = doctor
      sendJson(response, 200, { ok: true, doctor })
      return
    }

    if (pathname === ROUTES.cuaGrant && request.method === 'POST') {
      const config = readCuaConfig(cuaFile)
      const result = await runCuaPermissionsGrant(config, { signal })
      sendJson(response, result.ok ? 200 : 400, result)
      return
    }

    if (pathname === ROUTES.cuaTools && request.method === 'POST') {
      const config = readCuaConfig(cuaFile)
      const binary = resolveCuaBinary(config)
      if (!binary.found) {
        sendJson(response, 400, { ok: false, error: '本机未检测到 cua-driver，无法拉取工具列表' })
        return
      }
      const session = createCuaSession({ binaryPath: binary.path, idleMs: 0, requestTimeoutMs: DESKTOP.cua.doctorTimeoutMs })
      try {
        const rawTools = await session.listTools({ signal })
        const tools = rawTools.map(t => ({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : '',
          group: classifyCuaTool(t.name),
        }))
        sendJson(response, 200, { ok: true, tools })
      } catch (error: unknown) {
        const info = errorInfo(error)
        const message = typeof info?.message === 'string' && info.message ? info.message : '拉取 cua-driver 工具失败'
        sendJson(response, 502, { ok: false, error: message })
      } finally {
        session.close()
      }
      return
    }

    sendJson(response, 404, { ok: false, error: 'unknown cua route' })
  }, 'prefix')
}
