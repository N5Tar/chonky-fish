/**
 * 外部 MCP 登记。传输只有 HTTP 和本机命令两种。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { GOOGLE_MCP_BY_ID, type McpScope, type McpTransport } from '../connections/presets.ts'
import { isPlainObject } from '../http/json-body.ts'

const isArray: (value: unknown) => value is unknown[] = Array.isArray
const HTTP_HEADER_NAME_RE = /^[a-zA-Z0-9_-]+$/
const FORBIDDEN_HEADER_RE = /^(?:host|content-length|transfer-encoding|connection|mcp-session-id)$/i
const ENV_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const CRLF_RE = /[\r\n]/

export interface McpServerLike {
  readonly id?: string
  readonly name?: string
  readonly transport?: string
  readonly enabled?: boolean
  readonly workEnabled?: boolean
  readonly disabledTools?: readonly string[]
  readonly workDisabledTools?: readonly string[]
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export interface McpServer {
  id: string
  name: string
  transport: McpTransport
  enabled?: boolean
  workEnabled?: boolean
  disabledTools?: string[]
  workDisabledTools?: string[]
  url?: string
  headers?: Record<string, string>
  command?: string
  args?: string[]
  env?: Record<string, string>
}

export interface PublicMcpServer extends Omit<McpServerLike, 'env' | 'headers'> {
  readonly id: string
  readonly secretKeys?: string[]
}

export interface GoogleClient {
  readonly clientId: string
  readonly clientSecret: string
}

export interface GoogleClientSummary {
  readonly clientId: string
  readonly hasSecret: boolean
}

export interface GoogleSession {
  readonly refreshToken: string
  readonly accessToken: string
  readonly expiresAt: number
}

export interface McpDocument {
  servers: unknown[]
  google: Record<string, unknown>
  sessions: Record<string, unknown>
}

export interface McpSnapshot {
  readonly servers: McpServer[]
  readonly google: GoogleClient
  readonly signedIn: string[]
}

function emptyDocument(): McpDocument {
  return { servers: [], google: {}, sessions: {} }
}

function readDocument(file: string | undefined): McpDocument {
  if (!file) return emptyDocument()
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isPlainObject(raw)) return emptyDocument()
    return {
      servers: isArray(raw.servers) ? raw.servers : [],
      google: isPlainObject(raw.google) ? raw.google : {},
      sessions: isPlainObject(raw.sessions) ? raw.sessions : {},
    }
  } catch {
    return emptyDocument()
  }
}

function writeDocument(file: string, document: McpDocument): void {
  mkdirSync(dirname(file), { recursive: true })
  // The CLI adapters may read while the settings owner is saving or refreshing OAuth.
  const tmp = file + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify(document, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function googleClientFrom(document: McpDocument): GoogleClient {
  const { google } = document
  return {
    clientId: typeof google.clientId === 'string' ? google.clientId : '',
    clientSecret: typeof google.clientSecret === 'string' ? google.clientSecret : '',
  }
}

export function sessionFrom(document: McpDocument, id: string): GoogleSession | null {
  if (!Object.hasOwn(document.sessions, id)) return null
  const raw = document.sessions[id]
  if (!isPlainObject(raw) || typeof raw.refreshToken !== 'string') return null
  return {
    refreshToken: raw.refreshToken,
    accessToken: typeof raw.accessToken === 'string' ? raw.accessToken : '',
    expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : 0,
  }
}

function signedInIdsFrom(document: McpDocument): string[] {
  const { sessions } = document
  const ids: string[] = []
  for (const id of Object.keys(sessions)) {
    const entry = sessions[id]
    if (isPlainObject(entry) && typeof entry.refreshToken === 'string' && entry.refreshToken) ids.push(id)
  }
  return ids
}

function cleanStringList(value: unknown): string[] | undefined {
  if (!isArray(value) || !value.length) return undefined
  if (value.length === 1) return typeof value[0] === 'string' ? [value[0]] : []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item === 'string') seen.add(item)
  }
  return [...seen]
}

function variables(value: unknown, http: boolean): Record<string, string> | null | undefined {
  if (value == null) return undefined
  if (!isPlainObject(value)) return null
  const result: Record<string, string> = {}
  for (const key of Object.keys(value)) {
    const entry = value[key]
    if (typeof entry !== 'string' || entry.includes('\0') || (http
      ? !HTTP_HEADER_NAME_RE.test(key) || CRLF_RE.test(entry) || FORBIDDEN_HEADER_RE.test(key)
      : !ENV_NAME_RE.test(key))) return null
    if (key === '__proto__') {
      Object.defineProperty(result, key, { value: entry, enumerable: true, writable: true, configurable: true })
    } else {
      result[key] = entry
    }
  }
  return result
}

export function cleanServers(servers: unknown): McpServer[] {
  if (!isArray(servers)) return []
  const cleaned: McpServer[] = []
  for (const row of servers) {
    const server = cleanServer(row)
    if (server) cleaned.push(server)
  }
  return cleaned
}

export function serverEnabled(server: McpServerLike | null | undefined, target?: McpScope): boolean {
  return Boolean(server) && (target === 'work' ? server?.workEnabled === true : server?.enabled !== false)
}

export function toolEnabled(server: McpServerLike | null | undefined, name: unknown, target: McpScope = 'pet'): boolean {
  if (!server) return false
  if (typeof name !== 'string') return true
  const disabled = target === 'work' ? server.workDisabledTools : server.disabledTools
  return !disabled?.includes(name)
}

export function publicServer(server: McpServerLike & { readonly id: string }): PublicMcpServer {
  const { env, headers, ...rest } = server
  const secrets = env ?? headers
  const keys = secrets ? Object.keys(secrets) : undefined
  return keys?.length ? { ...rest, secretKeys: keys } : rest
}

export function cleanServer(row: unknown): McpServer | null {
  if (!isPlainObject(row)) return null
  const name = typeof row.name === 'string' ? row.name.trim() : ''
  const rawTransport = row.transport
  const transport: McpTransport | '' = rawTransport === 'stdio' ? 'stdio' : rawTransport === 'http' ? 'http' : ''
  if (!name || !transport) return null
  const rawId = row.id
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : randomUUID()
  // Rows predating desktop scopes belonged to the companion alone.
  const disabledTools = cleanStringList(row.disabledTools)
  const workDisabledTools = cleanStringList(row.workDisabledTools)
  const common: McpServer = {
    id,
    name,
    transport,
    ...(row.enabled === false && { enabled: false }),
    ...(row.workEnabled === true && { workEnabled: true }),
    ...(disabledTools !== undefined && { disabledTools }),
    ...(workDisabledTools !== undefined && { workDisabledTools }),
  }
  const google = GOOGLE_MCP_BY_ID.get(id)
  const rawUrl = row.url
  if (google && (transport !== 'http' || rawUrl !== google.url)) return null
  if (transport === 'http') {
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const headers = variables(row.headers, true)
    if (headers === null || parsed.username || parsed.password) return null
    return { ...common, url, ...(headers && !google && { headers }) }
  }
  const command = typeof row.command === 'string' ? row.command.trim() : ''
  if (!command) return null
  const args = isArray(row.args) ? row.args.filter((item): item is string => typeof item === 'string') : []
  const env = variables(row.env, false)
  if (env === null || command.includes('\0') || args.some(arg => arg.includes('\0'))) return null
  return { ...common, command, args, ...(env && { env }) }
}

export function readMcpSnapshot(file: string): McpSnapshot {
  const document = readDocument(file)
  return {
    servers: cleanServers(document.servers),
    google: googleClientFrom(document),
    signedIn: signedInIdsFrom(document),
  }
}

export function readGoogleAuthState(file: string | undefined, id: string): {
  readonly client: GoogleClient
  readonly session: GoogleSession | null
} {
  const document = readDocument(file)
  return { client: googleClientFrom(document), session: sessionFrom(document, id) }
}

export function updateMcpDocument<T>(
  file: string,
  mutate: (document: McpDocument) => { readonly write: boolean; readonly document?: McpDocument; readonly value: T },
): T {
  const current = readDocument(file)
  const result = mutate(current)
  if (result.write) writeDocument(file, result.document ?? current)
  return result.value
}

export function listServers(file: string): McpServer[] {
  return cleanServers(readDocument(file).servers)
}

export function saveServers(file: string, servers: unknown): McpServer[] {
  return updateMcpDocument(file, document => {
    const saved = cleanServers(servers)
    return { write: true, document: { ...document, servers: saved }, value: saved }
  })
}

export function readGoogleClient(file: string): GoogleClient {
  return googleClientFrom(readDocument(file))
}

export function writeGoogleClient(
  file: string,
  { clientId, clientSecret }: { readonly clientId?: unknown; readonly clientSecret?: unknown },
): GoogleClientSummary {
  return updateMcpDocument(file, document => {
    const previous = googleClientFrom(document)
    const nextSecret = typeof clientSecret === 'string' && clientSecret.trim() ? clientSecret.trim() : previous.clientSecret
    const google: GoogleClient = {
      clientId: String(clientId || '').trim(),
      clientSecret: nextSecret,
    }
    return {
      write: true,
      document: { ...document, google: { ...google } },
      value: { clientId: google.clientId, hasSecret: Boolean(google.clientSecret) },
    }
  })
}

export function saveGoogleClient(
  file: string,
  input: { readonly clientId?: unknown; readonly clientSecret?: unknown },
): void {
  writeGoogleClient(file, input)
}

export function signedInIds(file: string): string[] {
  return signedInIdsFrom(readDocument(file))
}

export function readSession(file: string | undefined, id: string): GoogleSession | null {
  return sessionFrom(readDocument(file), id)
}

export function saveSession(file: string, id: string, session: {
  readonly refreshToken: string
  readonly accessToken?: string
  readonly expiresAt?: number
}): void {
  updateMcpDocument(file, document => ({
    write: true,
    document: {
      ...document,
      sessions: {
        ...document.sessions,
        [id]: {
          refreshToken: session.refreshToken,
          accessToken: session.accessToken || '',
          expiresAt: session.expiresAt || 0,
        },
      },
    },
    value: undefined,
  }))
}

export function deleteSession(file: string, id: string): boolean {
  return updateMcpDocument(file, document => {
    if (!Object.hasOwn(document.sessions, id)) return { write: false, value: false }
    const nextSessions = { ...document.sessions }
    delete nextSessions[id]
    return { write: true, document: { ...document, sessions: nextSessions }, value: true }
  })
}
