/**
 * 接入外部 MCP：Streamable HTTP（JSON / SSE 响应）或本机 stdio。
 * 先 initialize，再调 tools/list 或 tools/call。
 */
import { spawn } from 'node:child_process'
import { isPlainObject } from '../http/json-body.ts'

const PROTOCOL = '2024-11-05'
const SSE_EVENT_SPLIT_RE = /\r?\n\r?\n/
const LINE_SPLIT_RE = /\r?\n/

export interface McpClientServer {
  readonly transport?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly accessToken?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export interface McpClientOptions {
  readonly fetchImpl?: typeof fetch
  readonly spawnImpl?: typeof spawn
  readonly signal?: AbortSignal
}

export interface McpToolInfo {
  readonly name: string
  readonly description: string
  readonly inputSchema?: object
}

export interface McpRpcResult {
  readonly protocolVersion?: unknown
  readonly tools?: unknown
  readonly nextCursor?: unknown
  readonly [key: string]: unknown
}

export interface McpSession {
  request(method: string | undefined, params?: unknown): Promise<McpRpcResult>
  notify(method: string | undefined, params?: unknown): Promise<void>
  close(): Promise<void>
}

interface PendingRequest {
  readonly resolve: (value: McpRpcResult) => void
  readonly reject: (reason: unknown) => void
}

function abortError(): Error {
  return Object.assign(new Error('MCP 调用已取消'), { name: 'AbortError' })
}

function rpcErrorMessage(error: unknown): string {
  return isPlainObject(error) && typeof error.message === 'string' && error.message
    ? error.message
    : 'MCP 调用失败'
}

function asRpcResult(value: unknown): McpRpcResult {
  return isPlainObject(value) ? value : {}
}

async function withMcpSession<T>(
  server: McpClientServer,
  { fetchImpl = fetch, spawnImpl = spawn, signal }: McpClientOptions,
  run: (session: McpSession) => Promise<T>,
): Promise<T> {
  const session = server.transport === 'stdio'
    ? createStdioSession(server, spawnImpl, signal)
    : createHttpSession(server, fetchImpl, signal)
  try {
    await session.request('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'chonkyfish', version: '0.4.10' },
    })
    await session.notify('notifications/initialized')
    return await run(session)
  } finally {
    await session.close()
  }
}

export async function listMcpTools(
  server: McpClientServer,
  options: McpClientOptions = {},
): Promise<McpToolInfo[]> {
  return withMcpSession(server, options, async session => {
    const tools: McpToolInfo[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const result = await session.request('tools/list', cursor ? { cursor } : {})
      const page: readonly unknown[] = Array.isArray(result.tools) ? result.tools : []
      for (const tool of page) {
        if (!isPlainObject(tool) || typeof tool.name !== 'string' || !tool.name) continue
        tools.push({
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : '',
          ...(tool.inputSchema && typeof tool.inputSchema === 'object' ? { inputSchema: tool.inputSchema } : {}),
        })
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      if (cursor) {
        if (seen.has(cursor)) throw new Error('MCP 工具分页重复')
        seen.add(cursor)
      }
    } while (cursor)
    return tools
  })
}

export async function callMcpTool(
  server: McpClientServer,
  name: string,
  args: unknown = {},
  options: McpClientOptions = {},
): Promise<McpRpcResult> {
  if (typeof name !== 'string' || !name.trim()) throw new TypeError('MCP tool name is required')
  return withMcpSession(server, options, async session => (
    session.request('tools/call', {
      name,
      arguments: isPlainObject(args) ? args : {},
    })
  ))
}

export function createHttpSession(
  server: McpClientServer,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): McpSession {
  let id = 0
  let sessionId = ''
  let version: string | undefined
  const url = server.url ?? ''
  const headers = (): Record<string, string> => ({
    ...server.headers,
    ...(version ? { 'mcp-protocol-version': version } : {}),
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(server.accessToken ? { authorization: 'Bearer ' + server.accessToken } : {}),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  })
  const post = (body: string): Promise<Response> => fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    headers: headers(),
    body,
    ...(signal ? { signal } : {}),
  })
  return {
    async request(method, params) {
      const requestId = ++id
      const response = await post(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }))
      sessionId = response.headers.get('mcp-session-id') || sessionId
      const payload = await readRpc(response, requestId)
      const result = asRpcResult(payload.result)
      if (method === 'initialize' && typeof result.protocolVersion === 'string') {
        version = result.protocolVersion
      }
      if (payload.error) throw new Error(rpcErrorMessage(payload.error))
      return result
    },
    async notify(method, params) {
      const response = await post(JSON.stringify({ jsonrpc: '2.0', method, params }))
      await response.body?.cancel?.()
      if (!response.ok) throw new Error('MCP 接口 ' + response.status)
    },
    async close() {},
  }
}

function parseRpcObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw)
  if (!isPlainObject(parsed)) throw new Error('MCP 响应格式无效')
  return parsed
}

async function readRpc(response: Response, id: number): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error('MCP 接口 ' + response.status)
  const type = response.headers.get('content-type') || ''
  if (type.includes('text/event-stream') && response.body?.getReader) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    try {
      for (;;) {
        const part = await reader.read()
        const chunk = decoder.decode(part.value, { stream: !part.done })
        pending += chunk
        // Any completed \r?\n\r?\n separator ends in \n, so chunks without \n cannot finish an event.
        if (!part.done && chunk.indexOf('\n') === -1) continue
        const events = pending.split(SSE_EVENT_SPLIT_RE)
        pending = part.done ? '' : (events.pop() ?? '')
        for (const event of events) {
          let data = ''
          for (const line of event.split(LINE_SPLIT_RE)) {
            if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5)
          }
          if (!data.trim()) continue
          const message: unknown = JSON.parse(data)
          if (isPlainObject(message) && message.id === id && !message.method) return message
        }
        if (part.done) throw new Error('MCP 没有返回结果')
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
  const text = await response.text()
  if (type.includes('text/event-stream')) {
    const line = text.split('\n').find(item => item.startsWith('data:'))
    if (!line) throw new Error('MCP 没有返回结果')
    const trimmed = line.endsWith('\r') ? line.slice(5, -1) : line.slice(5)
    return parseRpcObject(trimmed.trim())
  }
  return parseRpcObject(text)
}

function createStdioSession(
  server: McpClientServer,
  spawnImpl: typeof spawn,
  signal?: AbortSignal,
): McpSession {
  const child = spawnImpl(server.command ?? '', server.args || [], {
    stdio: ['pipe', 'pipe', 'ignore'],
    ...(server.env && { env: { ...process.env, ...server.env } }),
  })
  const stdout = child.stdout
  const stdin = child.stdin
  if (!stdout || !stdin) {
    try { child.kill() } catch { /* ignore */ }
    throw new Error('MCP 子进程管道不可用')
  }
  stdout.setEncoding?.('utf8')
  let buffer = ''
  const waiting = new Map<number, PendingRequest>()
  let next = 0
  let closed = false
  const failAll = (error: unknown): void => {
    for (const pending of waiting.values()) pending.reject(error)
    waiting.clear()
  }
  const onAbort = (): void => {
    closed = true
    failAll(abortError())
    try { child.kill() } catch { /* ignore */ }
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  stdout.on('data', (chunk: string | Buffer) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (!text) return
    const oldLen = buffer.length
    buffer += text
    let start = 0
    // Previous buffer had no \n, so the next newline can only appear inside the newly appended text.
    let index = buffer.indexOf('\n', oldLen)
    while (index !== -1) {
      const end = index > start && buffer.charCodeAt(index - 1) === 13 ? index - 1 : index
      if (end > start && waiting.size) {
        const line = buffer.slice(start, end)
        // RFC 8259: an own property named "id" requires literal `"id"` or a `\u` escape.
        if (line.indexOf('"id"') !== -1 || line.indexOf('\\u') !== -1) {
          let message: unknown = null
          try { message = JSON.parse(line) } catch { message = null }
          if (isPlainObject(message) && typeof message.id === 'number') {
            const pending = waiting.get(message.id)
            if (pending) {
              waiting.delete(message.id)
              if (message.error) pending.reject(new Error(rpcErrorMessage(message.error)))
              else pending.resolve(asRpcResult(message.result))
            }
          }
        }
      }
      start = index + 1
      index = buffer.indexOf('\n', start)
    }
    if (start > 0) buffer = start === buffer.length ? '' : buffer.slice(start)
  })
  stdin.on?.('error', failAll)
  child.once('error', failAll)
  child.once('exit', code => {
    if (!closed && waiting.size) failAll(new Error(`MCP 进程已退出（${code ?? 'signal'}）`))
  })
  return {
    request(method, params) {
      if (signal?.aborted || closed) return Promise.reject(abortError())
      const requestId = ++next
      const payload = JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n'
      return new Promise<McpRpcResult>((resolve, reject) => {
        waiting.set(requestId, { resolve, reject })
        try {
          stdin.write(payload)
        } catch (error) {
          waiting.delete(requestId)
          reject(error)
        }
      })
    },
    async notify(method, params) {
      if (signal?.aborted || closed) return
      stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    },
    async close() {
      closed = true
      if (signal) signal.removeEventListener('abort', onAbort)
      try { child.kill() } catch { /* ignore */ }
    },
  }
}
