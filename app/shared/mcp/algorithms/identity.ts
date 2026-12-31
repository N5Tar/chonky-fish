import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { isPlainObject } from '../../http/json-body.ts'

const SLUG_NON_ALNUM_RE = /[^a-z0-9]+/gi
const SLUG_TRIM_RE = /^_+|_+$/g

export interface McpIdentityInput {
  readonly id?: unknown
  readonly name?: unknown
  readonly command?: unknown
  readonly args?: unknown
  readonly env?: unknown
  readonly url?: unknown
  readonly headers?: unknown
  readonly workDisabledTools?: unknown
}

export interface McpServerIdentityInput extends McpIdentityInput {
  readonly enabled?: unknown
  readonly workEnabled?: unknown
}

export interface McpServerKeyInput {
  readonly id: string
  readonly name: string
}

export interface McpNativeEntry {
  readonly name: string
  readonly enabled?: boolean
  readonly endpoint?: string | null
  readonly computer?: boolean
}

export interface WorkMcpDeclaration {
  readonly key: string
  readonly identity: string
}

function digest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

function sortedEntries(values: unknown): [string, unknown][] {
  if (values == null || typeof values !== 'object') return []
  const list: [string, unknown][] = Object.entries(values)
  return list.length > 1 ? list.sort(([a], [b]) => a.localeCompare(b)) : list
}

// A work bridge is valid for exactly this tool policy and destination.
// Pet-only changes must not restart warm work sessions.
export function workIdentity({ id, name, command, args, env, url, headers, workDisabledTools }: McpIdentityInput): string {
  return digest([id, name, command, args, env, url, headers, workDisabledTools])
}

export function petIdentity(servers: readonly McpServerIdentityInput[]): string {
  const active: Record<string, unknown>[] = []
  for (const row of servers) {
    if (row.enabled === false) continue
    const { workEnabled: _workEnabled, workDisabledTools: _workDisabledTools, ...server } = row
    active.push(server)
  }
  return digest(active)
}

export function serverKey({ id, name }: McpServerKeyInput): string {
  const slug = name.replace(SLUG_NON_ALNUM_RE, '_').replace(SLUG_TRIM_RE, '').slice(0, 16)
  return 'fish_' + (slug || 'mcp') + '_' + digest(id).slice(0, 10)
}

export function endpoint(server: unknown): string | null {
  if (!isPlainObject(server)) return null
  const url = server.url || server.serverUrl
  if (url) {
    try {
      return digest([
        new URL(String(url)).href,
        sortedEntries(server.headers ?? server.http_headers),
        server.bearer_token_env_var,
        sortedEntries(server.env_http_headers),
      ])
    } catch {
      return null
    }
  }
  if (typeof server.command !== 'string') return null
  return digest([server.command, server.args ?? [], sortedEntries(server.env), server.cwd, server.env_vars])
}

export function workDeclarations(
  servers: readonly (McpServerIdentityInput & McpServerKeyInput)[],
  native: readonly McpNativeEntry[],
): WorkMcpDeclaration[] {
  const names = new Set<string>()
  const used = new Set<string | null>()
  let hasComputer = false
  for (const row of native) {
    names.add(row.name)
    if (row.endpoint) used.add(row.endpoint)
    if (row.computer && row.enabled) hasComputer = true
  }
  const declarations: WorkMcpDeclaration[] = []
  for (const server of servers) {
    const key = serverKey(server)
    if (names.has(key)) continue
    const dest = endpoint(server)
    if (used.has(dest)) continue
    if (typeof server.command === 'string' && server.command && basename(server.command) === 'cua-driver' &&
      Array.isArray(server.args) && server.args.includes('mcp') && hasComputer) continue
    names.add(key)
    used.add(dest)
    declarations.push({ key, identity: workIdentity(server) })
  }
  return declarations
}
