import { DESKTOP } from '../../../core/contracts/spec.ts'
import { GOOGLE_MCP_BY_ID } from '../connections/presets.ts'
import { refreshAccess } from './google-oauth.ts'
import { readGoogleAuthState, readSession, saveSession, type McpServerLike } from './store.ts'

export interface ResolveServerAuthOptions {
  readonly mcpFile: string | undefined
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly signal?: AbortSignal
  readonly persist?: boolean
}

export type ResolveServerAuthResult<T extends McpServerLike> =
  | { readonly ok: true; readonly server: T & { accessToken?: string }; readonly expiresAt?: number }
  | { readonly ok: false; readonly skipped: true; readonly reason: string }

export async function resolveServerWithAuth<T extends McpServerLike>(
  server: T,
  { mcpFile, fetchImpl = fetch, now = Date.now, signal, persist = true }: ResolveServerAuthOptions,
): Promise<ResolveServerAuthResult<T>> {
  signal?.throwIfAborted()
  if (typeof server.id !== 'string' || !GOOGLE_MCP_BY_ID.has(server.id)) {
    return { ok: true, server: { ...server } }
  }
  const { client, session } = readGoogleAuthState(mcpFile, server.id)
  if (!session || !client.clientId) {
    return { ok: false, skipped: true, reason: '未登录 Google 服务' }
  }
  const currentTime = now()
  if (session.accessToken && Number(session.expiresAt) > currentTime + DESKTOP.mcp.refreshBeforeMs) {
    return { ok: true, server: { ...server, accessToken: session.accessToken }, expiresAt: session.expiresAt }
  }
  const fresh = await refreshAccess({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    refreshToken: session.refreshToken,
    fetchImpl,
    signal,
  })
  signal?.throwIfAborted()
  const nextAccess = fresh.access_token || session.accessToken || ''
  if (!nextAccess) throw new Error('Google 刷新令牌未返回 access_token')
  const nextRefresh = fresh.refresh_token || session.refreshToken
  const nextExpiresAt = currentTime + (Number(fresh.expires_in) || 3600) * 1000
  if (persist && mcpFile && readSession(mcpFile, server.id)?.refreshToken === session.refreshToken) {
    saveSession(mcpFile, server.id, {
      refreshToken: nextRefresh,
      accessToken: nextAccess,
      expiresAt: nextExpiresAt,
    })
  }
  return { ok: true, server: { ...server, accessToken: nextAccess }, expiresAt: nextExpiresAt }
}
