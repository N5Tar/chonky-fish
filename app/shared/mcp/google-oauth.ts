/**
 * 谷歌 MCP 的 OAuth。授权服务器是 accounts.google.com，没有动态客户端注册。
 * 桌面用本机回环地址收回授权码，并带 PKCE 和 offline，以便拿到刷新令牌。
 */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { isPlainObject } from '../http/json-body.ts'

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN = 'https://oauth2.googleapis.com/token'
const REVOKE = 'https://oauth2.googleapis.com/revoke'
const CALLBACK_HTML = '<!doctype html><meta charset="utf-8"><title>大肥鱼</title><p>Google 登录完成，可以回到大肥鱼。</p>'

export interface GoogleTokenResponse {
  readonly access_token?: string
  readonly refresh_token?: string
  readonly expires_in?: number | string
  readonly scope?: string
  readonly token_type?: string
}

export interface GoogleAuthorizationUrlParams {
  readonly clientId: string
  readonly redirectUri: string
  readonly scopes: readonly string[]
  readonly state: string
  readonly codeChallenge: string
}

export interface GoogleExchangeCodeParams {
  readonly clientId: string
  readonly clientSecret: string
  readonly code: string
  readonly redirectUri: string
  readonly codeVerifier: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
}

export interface GoogleRefreshAccessParams {
  readonly clientId: string
  readonly clientSecret: string
  readonly refreshToken: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
}

export interface GoogleRevokeTokenParams {
  readonly token?: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
}

export interface BeginGoogleLoginParams {
  readonly clientId: string
  readonly clientSecret: string
  readonly scopes: readonly string[]
  readonly fetchImpl?: typeof fetch
  readonly openImpl?: (url: string) => void
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface GoogleLoginHandle {
  readonly url: string
  readonly redirectUri: string
  readonly done: Promise<GoogleTokenResponse>
}

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url')
}

function readTokenPayload(payload: unknown): GoogleTokenResponse {
  if (!isPlainObject(payload)) return {}
  return {
    ...(typeof payload.access_token === 'string' && { access_token: payload.access_token }),
    ...(typeof payload.refresh_token === 'string' && { refresh_token: payload.refresh_token }),
    ...((typeof payload.expires_in === 'number' || typeof payload.expires_in === 'string') && { expires_in: payload.expires_in }),
    ...(typeof payload.scope === 'string' && { scope: payload.scope }),
    ...(typeof payload.token_type === 'string' && { token_type: payload.token_type }),
  }
}

async function postTokenForm(
  fields: Record<string, string>,
  fallbackError: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<GoogleTokenResponse> {
  signal?.throwIfAborted()
  const response = await fetchImpl(TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
    ...(signal ? { signal } : {}),
  })
  const payload: unknown = await response.json()
  signal?.throwIfAborted()
  if (!response.ok) {
    const message = isPlainObject(payload)
      ? (typeof payload.error_description === 'string' && payload.error_description) ||
        (typeof payload.error === 'string' && payload.error) ||
        fallbackError
      : fallbackError
    throw new Error(message)
  }
  return readTokenPayload(payload)
}

export function authorizationUrl({ clientId, redirectUri, scopes, state, codeChallenge }: GoogleAuthorizationUrlParams): string {
  const url = new URL(AUTHORIZE)
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', scopes.join(' '))
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('access_type', 'offline')
  url.searchParams.set('prompt', 'consent')
  return url.toString()
}

export async function exchangeCode({
  clientId,
  clientSecret,
  code,
  redirectUri,
  codeVerifier,
  fetchImpl = fetch,
  signal,
}: GoogleExchangeCodeParams): Promise<GoogleTokenResponse> {
  return postTokenForm({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  }, 'Google 登录失败', fetchImpl, signal)
}

export async function refreshAccess({
  clientId,
  clientSecret,
  refreshToken,
  fetchImpl = fetch,
  signal,
}: GoogleRefreshAccessParams): Promise<GoogleTokenResponse> {
  return postTokenForm({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }, 'Google 登录已失效', fetchImpl, signal)
}

export async function revokeToken({ token, fetchImpl = fetch, signal }: GoogleRevokeTokenParams): Promise<boolean> {
  signal?.throwIfAborted()
  if (!token) return false
  try {
    const response = await fetchImpl(REVOKE, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
      ...(signal ? { signal } : {}),
    })
    signal?.throwIfAborted()
    return Boolean(response?.ok)
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

function openSystemBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
  spawn(command, [url], { stdio: 'ignore', detached: true }).unref()
}

export async function beginGoogleLogin({
  clientId,
  clientSecret,
  scopes,
  fetchImpl,
  openImpl = openSystemBrowser,
  timeoutMs = 180000,
  signal,
}: BeginGoogleLoginParams): Promise<GoogleLoginHandle> {
  signal?.throwIfAborted()
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(16))
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Google 登录回调监听失败')
  }
  const redirectUri = `http://127.0.0.1:${address.port}/callback`
  let url: string
  try {
    // 绑定端口期间也可能被取消，此时不要再打开系统浏览器。
    signal?.throwIfAborted()
    url = authorizationUrl({ clientId, redirectUri, scopes, state, codeChallenge: challenge })
  } catch (error) {
    server.close()
    throw error
  }
  const callback = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => cancel(new Error('Google 登录超时')), timeoutMs)
    timer.unref?.()
    const onAbort = (): void => cancel(signal?.reason)
    function close(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      server.close()
    }
    function cancel(reason: unknown): void {
      close()
      server.closeAllConnections?.()
      reject(reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    server.once('error', cancel)
    server.on('request', (request, response) => {
      const callbackUrl = new URL(request.url || '/', 'http://127.0.0.1')
      if (callbackUrl.pathname !== '/callback') {
        response.writeHead(404)
        response.end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
      response.end(CALLBACK_HTML, () => server.closeAllConnections?.())
      close()
      if (callbackUrl.searchParams.get('state') !== state) {
        reject(new Error('Google 登录状态不一致'))
        return
      }
      const error = callbackUrl.searchParams.get('error')
      if (error) {
        reject(new Error(callbackUrl.searchParams.get('error_description') || error))
        return
      }
      const code = callbackUrl.searchParams.get('code')
      if (!code) {
        reject(new Error('Google 登录缺少授权码'))
        return
      }
      resolve(code)
    })
    try {
      openImpl(url)
    } catch (error) {
      cancel(error)
    }
  })
  const done = callback.then(code => exchangeCode({
    clientId,
    clientSecret,
    code,
    redirectUri,
    codeVerifier: verifier,
    fetchImpl,
    signal,
  }))
  return { url, redirectUri, done }
}
