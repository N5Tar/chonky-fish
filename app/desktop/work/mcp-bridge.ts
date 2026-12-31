/**
 * Stdio endpoint for a single work service. Only a configuration fingerprint
 * travels through CLI arguments. Never put OAuth, headers or env in CLI config.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { workIdentity } from '../../shared/mcp/algorithms/identity.ts'
import { resolveServerWithAuth } from '../../shared/mcp/auth.ts'
import { createHttpSession } from '../../shared/mcp/client.ts'
import { listServers, serverEnabled, toolEnabled, type McpServer } from '../../shared/mcp/store.ts'

type McpServerEntry = McpServer & { accessToken?: string }

interface JsonRpcMessage {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: { readonly name?: unknown }
  readonly result?: { tools?: unknown }
  readonly error?: { readonly code: number; readonly message: string }
}

type ForwardFn = (message: JsonRpcMessage) => Promise<void>

const [file = '', identity = ''] = process.argv.slice(2)
const lifetime = new AbortController()
const { signal } = lifetime
const listing = new Set<string | number>()

const current = (): McpServerEntry | undefined => {
  const servers: McpServerEntry[] = listServers(file)
  return servers.find(row => serverEnabled(row, 'work') && workIdentity({
    id: row.id, name: row.name, command: row.command, args: row.args, env: row.env,
    url: row.url, headers: row.headers, workDisabledTools: row.workDisabledTools,
  }) === identity)
}

async function send(stream: NodeJS.WritableStream, message: unknown): Promise<void> {
  if (!stream.write(JSON.stringify(message) + '\n')) await once(stream, 'drain')
}

function publish(message: JsonRpcMessage): Promise<void> {
  if (!message.method && message.id != null && listing.delete(message.id) && Array.isArray(message.result?.tools)) {
    const active = current()
    message.result.tools = message.result.tools.filter((tool): boolean =>
      Boolean(active && tool !== null && typeof tool === 'object' && 'name' in tool && toolEnabled(active, tool.name, 'work')))
  }
  return send(process.stdout, message)
}

function failure(id: string | number | null | undefined, code: number, message: string): Promise<void> | undefined {
  if (id != null) return publish({ jsonrpc: '2.0', id, error: { code, message } })
  return undefined
}

async function local(server: McpServerEntry): Promise<ForwardFn> {
  const child = spawn(server.command ?? '', server.args ?? [], {
    env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'ignore'],
  })
  child.on('error', stop)
  child.stdin.on('error', stop)
  signal.addEventListener('abort', () => {
    child.stdin.end()
    child.kill()
    setTimeout(() => child.kill('SIGKILL'), DESKTOP.work.terminateMs).unref()
  }, { once: true })
  async function relay(): Promise<void> {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.trim()) await publish(JSON.parse(line) as JsonRpcMessage)
    }
  }
  relay().then(stop, stop)
  return message => send(child.stdin, message)
}

async function remote(server: McpServerEntry): Promise<ForwardFn> {
  const session: {
    notify: (method: string | undefined, params: unknown) => Promise<void>
    request: (method: string | undefined, params: unknown) => Promise<{ tools?: unknown }>
  } = createHttpSession(server, fetch, signal)
  let expiresAt = 0
  let refreshing: Promise<void> | null = null
  async function authorize(): Promise<void> {
    const auth = await resolveServerWithAuth(server, { mcpFile: file, signal, persist: false })
    if (!auth.ok || !auth.server) throw new Error()
    server.accessToken = auth.server.accessToken
    expiresAt = auth.expiresAt ?? Infinity
  }
  return async ({ method, params, id }) => {
    if (method === 'server/discover') { await failure(id, -32601, 'Method not found'); return }
    if (expiresAt <= Date.now() + DESKTOP.mcp.refreshBeforeMs) {
      refreshing ??= authorize().finally(() => { refreshing = null })
      await refreshing
      if (!current()) { await failure(id, -32601, '该 MCP 服务已停用'); return }
    }
    if (id == null) { await session.notify(method, params); return }
    const result = await session.request(method, params)
    await publish({ jsonrpc: '2.0', id, result })
  }
}

function stop(): void {
  if (!signal.aborted) lifetime.abort()
  process.stdin.destroy()
}

async function main(): Promise<void> {
  const server = current()
  if (!server) return
  const forward = await (server.transport === 'stdio' ? local(server) : remote(server))
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue
    const message = JSON.parse(line) as JsonRpcMessage
    const { id, method, params } = message
    if (method && (!current() || (method === 'tools/call' && !toolEnabled(server, params?.name, 'work')))) {
      await failure(id, -32601, '该 MCP 服务或工具已停用')
      continue
    }
    if (method === 'tools/list' && id != null) listing.add(id)
    // A stdio server may ask the client for data before completing a tool.
    // Do not block reading the response while the call is pending.
    if (server.transport === 'stdio') await forward(message)
    else forward(message).catch(() => failure(id, -32603, 'MCP 请求失败')).catch(stop)
  }
}
process.stdout.on('error', stop)
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
main().then(stop, stop)
