/**
 * 外部 MCP 的本地接口。
 */
import type { spawn } from 'node:child_process'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import {
  cleanServers,
  listServers,
  publicServer,
  readGoogleClient,
  readMcpSnapshot,
  serverEnabled,
  sessionFrom,
  updateMcpDocument,
  writeGoogleClient,
  type McpServer,
} from '../mcp/store.ts'
import { changeServers, scopedServer } from '../mcp/management.ts'
import { resolveServerWithAuth } from '../mcp/auth.ts'
import { listMcpTools } from '../mcp/client.ts'
import { beginGoogleLogin, revokeToken } from '../mcp/google-oauth.ts'
import { GOOGLE_MCP_BY_ID, GOOGLE_MCP_SUMMARIES, type McpScope } from './presets.ts'
import {
  isPlainObject,
  readErrorMessage,
  readJsonBody,
  type CodedStatusError,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../http/json-body.ts'

export interface ConnectionResponseLike extends HttpResponseLike {
  readonly headersSent?: boolean
}

export interface DesktopMcpBridge {
  workActive(): boolean
  changed?(scope?: McpScope): Promise<unknown> | unknown
  native(): Promise<unknown> | unknown
}

export interface ConnectionHandlerOptions {
  readonly mcpFile: string
  readonly readOnly?: boolean
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly spawnImpl?: typeof spawn
  readonly openImpl?: (url: string) => void
  readonly renderPage?: ((view?: string) => string) | null
  readonly desktopMcp?: DesktopMcpBridge
}

function statusError(status: number, message: string): CodedStatusError {
  return Object.assign(new Error(message), { status })
}

function readErrorStatus(error: unknown): number {
  if (error !== null && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return error.status
  }
  return 502
}

function send(response: ConnectionResponseLike, status: number, body: unknown, type = 'application/json; charset=utf-8'): void {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  response.end(typeof body === 'string' ? body : JSON.stringify(body))
}

const readJson = (request: HttpRequestLike, limit: number, signal?: AbortSignal): Promise<unknown> => readJsonBody(request, limit, {
  signal,
  trimEmpty: false,
  tooLargeMessage: '请求太大',
  invalidMessage: '请求不是 JSON',
})

function bodyRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

export function createConnectionHandler({
  mcpFile,
  readOnly = false,
  signal,
  fetchImpl,
  spawnImpl,
  openImpl,
  renderPage = null,
  desktopMcp,
}: ConnectionHandlerOptions): (request: HttpRequestLike, response: ConnectionResponseLike) => Promise<void> {
  // 宿主可在等待请求体、远端响应或 OAuth 回调时停用插件。每次写盘前再次检查。
  function assertWritable(): void {
    if (readOnly) throw statusError(409, 'READ_ONLY')
    signal?.throwIfAborted()
  }
  return async function handle(request, response) {
    const url = new URL(request.url || '/', 'http://127.0.0.1')
    const method = request.method ?? ''
    const scope: McpScope = desktopMcp && url.searchParams.get('scope') === 'work' ? 'work' : 'pet'
    try {
      if (scope === 'work' && !desktopMcp?.workActive()) {
        send(response, 403, { ok: false, error: '工作台 MCP 插件未开启' })
        return
      }
      signal?.throwIfAborted()
      if (method !== 'GET' && method !== 'HEAD') assertWritable()
      if (url.pathname === ROUTES.mcpPage && method === 'GET') {
        if (typeof renderPage !== 'function') {
          send(response, 404, { ok: false, error: '页面未启用' })
          return
        }
        send(response, 200, renderPage('mcp'), 'text/html; charset=utf-8')
        return
      }
      if (url.pathname === ROUTES.mcp && method === 'GET') {
        const snapshot = readMcpSnapshot(mcpFile)
        send(response, 200, {
          ok: true,
          servers: snapshot.servers.map(row => (desktopMcp ? scopedServer(row, scope) : publicServer(row))),
          ...(desktopMcp && {
            scope,
            presets: GOOGLE_MCP_SUMMARIES,
            native: scope === 'work' ? await desktopMcp.native() : [],
          }),
          google: {
            clientId: snapshot.google.clientId,
            hasSecret: Boolean(snapshot.google.clientSecret),
            signedIn: snapshot.signedIn,
          },
        })
        return
      }
      if (desktopMcp && url.pathname === ROUTES.mcp && method === 'POST') {
        const body = await readJson(request, DESKTOP.mcp.requestBytes, signal)
        assertWritable()
        changeServers(mcpFile, scope, body)
        desktopMcp.changed?.(scope)
        send(response, 200, { ok: true })
        return
      }
      if (url.pathname === ROUTES.mcpGoogleClient && method === 'PUT') {
        const raw = await readJson(request, 16 * 1024, signal)
        if (!isPlainObject(raw)) throw statusError(400, '请求体应为 JSON 对象')
        assertWritable()
        const google = writeGoogleClient(mcpFile, { clientId: raw.clientId, clientSecret: raw.clientSecret })
        send(response, 200, { ok: true, google })
        return
      }
      if (url.pathname === ROUTES.mcpGoogleAuth && method === 'POST') {
        const body = bodyRecord(await readJson(request, 4096, signal))
        const service = typeof body.id === 'string' ? GOOGLE_MCP_BY_ID.get(body.id) : undefined
        const client = readGoogleClient(mcpFile)
        if (!service) {
          send(response, 404, { ok: false, error: '没有这个谷歌服务' })
          return
        }
        if (!client.clientId || !client.clientSecret) {
          send(response, 400, { ok: false, error: '先保存 Google OAuth 客户端' })
          return
        }
        const login = await beginGoogleLogin({
          clientId: client.clientId,
          clientSecret: client.clientSecret,
          scopes: service.scopes,
          fetchImpl,
          openImpl,
          signal,
        })
        const token = await login.done
        assertWritable()
        if (!token.refresh_token) throw new Error('Google 没有返回刷新令牌，请重新同意授权')
        const refreshToken = token.refresh_token
        const accessToken = token.access_token || ''
        const expiresAt = Date.now() + (Number(token.expires_in) || 3600) * 1000
        updateMcpDocument(mcpFile, document => {
          const servers = cleanServers(document.servers)
          const row = servers.find(item => item.id === service.id)
          if (!row) {
            servers.push({
              id: service.id,
              name: service.name,
              transport: service.transport,
              url: service.url,
              enabled: scope === 'pet',
              workEnabled: scope === 'work',
            })
          } else if (desktopMcp) {
            row[scope === 'work' ? 'workEnabled' : 'enabled'] = true
          }
          return {
            write: true,
            document: {
              ...document,
              sessions: {
                ...document.sessions,
                [service.id]: { refreshToken, accessToken, expiresAt },
              },
              servers: cleanServers(servers),
            },
            value: undefined,
          }
        })
        desktopMcp?.changed?.()
        send(response, 200, { ok: true, id: service.id })
        return
      }
      if (url.pathname === ROUTES.mcpGoogleAuth && method === 'DELETE') {
        const body = bodyRecord(await readJson(request, 4096, signal))
        const targetId = (typeof body.id === 'string' && body.id.trim()) || url.searchParams.get('id') || ''
        const service = GOOGLE_MCP_BY_ID.get(targetId)
        if (!service) {
          send(response, 404, { ok: false, error: '没有这个谷歌服务' })
          return
        }
        const state = updateMcpDocument(mcpFile, document => {
          const current = cleanServers(document.servers).find(item => item.id === service.id)
          const session = sessionFrom(document, service.id)
          return { write: false, value: { current, session } }
        })
        if (serverEnabled(state.current, scope === 'work' ? 'pet' : 'work')) {
          send(response, 409, { ok: false, error: '另一端仍在使用该授权，可在这里停用' })
          return
        }
        const revoked = state.session
          ? await revokeToken({ token: state.session.refreshToken || state.session.accessToken, fetchImpl, signal })
          : false
        assertWritable()
        updateMcpDocument(mcpFile, document => {
          const nextSessions = { ...document.sessions }
          delete nextSessions[service.id]
          const nextServers = cleanServers(document.servers).filter(item => item.id !== service.id)
          return {
            write: true,
            document: { ...document, sessions: nextSessions, servers: nextServers },
            value: undefined,
          }
        })
        desktopMcp?.changed?.()
        send(response, 200, { ok: true, id: service.id, revoked })
        return
      }
      if (url.pathname === ROUTES.mcp && method === 'PUT') {
        const body = bodyRecord(await readJson(request, 64 * 1024, signal))
        assertWritable()
        // Legacy connection pages edit the pet list only. They cannot grant
        // work access or accidentally delete a workbench server.
        const saved = updateMcpDocument(mcpFile, document => {
          const existing = cleanServers(document.servers)
          const existingById = new Map<string, McpServer>()
          for (const row of existing) existingById.set(row.id, row)
          const incoming: readonly unknown[] = Array.isArray(body.servers) ? body.servers : []
          const rows: unknown[] = []
          const seenIds = new Set<string>()
          for (const row of incoming) {
            const entry = row && typeof row === 'object' ? row : {}
            const id = 'id' in entry && typeof entry.id === 'string' ? entry.id : undefined
            const previous = id !== undefined ? existingById.get(id) : undefined
            if (previous?.workEnabled) {
              rows.push({ ...previous, enabled: 'enabled' in entry ? entry.enabled : undefined })
              seenIds.add(previous.id)
            } else {
              const command = 'command' in entry ? entry.command : undefined
              const args = 'args' in entry ? entry.args : undefined
              const entryUrl = 'url' in entry ? entry.url : undefined
              rows.push({
                ...entry,
                workEnabled: false,
                workDisabledTools: undefined,
                env: previous?.command === command && JSON.stringify(previous?.args) === JSON.stringify(args) ? previous?.env : undefined,
                headers: previous?.url === entryUrl ? previous?.headers : undefined,
              })
              if (id !== undefined) seenIds.add(id)
            }
          }
          for (const row of existing) {
            if (row.workEnabled && !seenIds.has(row.id)) rows.push({ ...row, enabled: false })
          }
          const cleaned = cleanServers(rows)
          return { write: true, document: { ...document, servers: cleaned }, value: cleaned }
        })
        send(response, 200, { ok: true, servers: saved.map(publicServer) })
        desktopMcp?.changed?.()
        return
      }
      if (url.pathname === ROUTES.mcpTools && method === 'POST') {
        const body = bodyRecord(await readJson(request, 4096, signal))
        const server = listServers(mcpFile).find(item => item.id === body.id)
        if (!server) {
          send(response, 404, { ok: false, error: '没有这个 MCP' })
          return
        }
        if (!serverEnabled(server, scope)) {
          send(response, 400, { ok: false, error: '该 MCP 已断开，请先重新连接' })
          return
        }
        const deadline = AbortSignal.timeout(DESKTOP.mcp.probeMs)
        const probe = signal ? (desktopMcp ? AbortSignal.any([signal, deadline]) : signal) : deadline
        const auth = await resolveServerWithAuth(server, { mcpFile, fetchImpl, signal: probe })
        if (!auth.ok) {
          send(response, 401, { ok: false, error: '先用 Google 登录这个服务' })
          return
        }
        const tools = await listMcpTools(auth.server, { fetchImpl, spawnImpl, signal: probe })
        probe.throwIfAborted()
        send(response, 200, { ok: true, tools })
        return
      }
      send(response, 404, { ok: false, error: '没有这个接口' })
    } catch (error) {
      if (response.headersSent || response.destroyed) return
      if (signal?.aborted) {
        send(response, 503, { ok: false, error: 'CONNECTION_STOPPED' })
        return
      }
      send(response, readErrorStatus(error), { ok: false, error: readErrorMessage(error) || '连接失败' })
    }
  }
}
