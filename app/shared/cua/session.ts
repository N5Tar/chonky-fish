/**
 * 复用型 cua-driver stdio MCP 会话。
 * 陪伴对话单轮常连续调用 5-15 次桌面操作，使用按需拉起 + 空闲超时自动回收的长连接会话，
 * 避免每次工具调用重复拉起和握手子进程。
 */
import { spawn } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { DESKTOP } from '../../../core/contracts/spec.ts'

const PROTOCOL_VERSION = '2024-11-05'
const CLIENT_INFO = { name: 'chonkyfish-cua', version: '1.0.0' }

export interface CuaChildStdin {
  readonly destroyed?: boolean
  write(data: string, encoding: BufferEncoding, callback: (err?: Error | null) => void): unknown
  end(): unknown
  once?(event: 'error', listener: (err?: Error) => void): unknown
}

export interface CuaChildProcess {
  readonly stdin: CuaChildStdin | null
  readonly stdout: NodeJS.ReadableStream
  readonly stderr: NodeJS.ReadableStream | null
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly pid?: number
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'error' | 'exit', listener: (arg?: unknown) => void): unknown
}

export type CuaSpawnFn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; windowsHide: true; stdio: ['pipe', 'pipe', 'pipe'] },
) => CuaChildProcess

export interface CuaToolDescriptor {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: object | null
}

export interface CuaRpcOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface CuaSessionOptions {
  readonly binaryPath?: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly idleMs?: number
  readonly requestTimeoutMs?: number
  readonly spawnImpl?: CuaSpawnFn
  readonly logger?: { warn?(...args: unknown[]): void } | null
}

export interface CuaSession {
  listTools(options?: CuaRpcOptions): Promise<CuaToolDescriptor[]>
  callTool(name: string, toolArgs?: unknown, options?: CuaRpcOptions): Promise<unknown>
  isConnected(): boolean
  pid(): number | null | undefined
  close(): void
}

interface PendingRpc {
  readonly timer: ReturnType<typeof setTimeout>
  resolve(result: unknown): void
  reject(err: Error): void
}

interface SessionConnection {
  readonly child: CuaChildProcess
  readonly rl: Interface
  readonly pending: Map<number, PendingRpc>
  stderr: string
  closed: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)

function isToolDescriptor(value: unknown): value is CuaToolDescriptor {
  return isRecord(value) && typeof value.name === 'string'
}

function rejectPending(conn: SessionConnection, reason: Error): void {
  for (const [, pending] of conn.pending) {
    clearTimeout(pending.timer)
    pending.reject(reason)
  }
  conn.pending.clear()
}

function terminateChild(child: CuaChildProcess | null): void {
  if (!child) return
  try { child.stdin?.end() } catch { /* ignore */ }
  try {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGTERM')
  } catch { /* ignore */ }
  const killTimer = setTimeout(() => {
    try {
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
    } catch { /* ignore */ }
  }, DESKTOP.work.terminateMs)
  killTimer.unref?.()
}

function toError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(typeof value === 'string' && value ? value : fallback)
}

export function createCuaSession({
  binaryPath,
  args = ['mcp'],
  env = process.env,
  idleMs = DESKTOP.cua.idleSessionMs,
  requestTimeoutMs = DESKTOP.cua.toolTimeoutMs,
  spawnImpl = spawn,
  logger = null,
}: CuaSessionOptions = {}): CuaSession {
  let state: SessionConnection | null = null
  let connecting: Promise<SessionConnection> | null = null
  let closed = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let nextId = 1

  function clearIdle(): void {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function armIdle(): void {
    clearIdle()
    if (!state || !Number.isFinite(idleMs) || idleMs <= 0) return
    if (state.pending.size > 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      disconnect(new Error('Cua 会话空闲已自动回收'))
    }, idleMs)
    idleTimer.unref?.()
  }

  function disconnect(reason = new Error('Cua 会话已关闭')): void {
    clearIdle()
    const current = state
    state = null
    if (!current) return
    current.closed = true
    try { current.rl.close() } catch { /* ignore */ }
    rejectPending(current, reason)
    terminateChild(current.child)
  }

  function sendRaw(conn: SessionConnection, payload: object): Promise<void> {
    return new Promise((resolve, reject) => {
      if (conn.closed || !conn.child.stdin || conn.child.stdin.destroyed) {
        reject(new Error('Cua 驱动管道已断开'))
        return
      }
      const line = JSON.stringify(payload) + '\n'
      conn.child.stdin.write(line, 'utf8', err => {
        if (err) reject(err)
        else resolve()
      })
    })
  }

  function rpcOn(
    conn: SessionConnection,
    method: string,
    params: object,
    { timeoutMs = requestTimeoutMs, signal }: CuaRpcOptions = {},
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (conn.closed) {
        reject(new Error('Cua 驱动会话已关闭'))
        return
      }
      const id = nextId++
      const onAbort = (): void => {
        cleanup()
        reject(new Error('桌面操控请求已取消'))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`桌面操控请求超时（${method}）`))
      }, timeoutMs)
      timer.unref?.()

      function cleanup(): void {
        clearTimeout(timer)
        conn.pending.delete(id)
        if (signal) signal.removeEventListener('abort', onAbort)
        if (state === conn) armIdle()
      }

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer)
          reject(new Error('桌面操控请求已取消'))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      clearIdle()
      conn.pending.set(id, {
        timer,
        resolve(result) {
          cleanup()
          resolve(result)
        },
        reject(err) {
          cleanup()
          reject(err)
        },
      })

      sendRaw(conn, { jsonrpc: '2.0', id, method, params }).catch((err: unknown) => {
        const entry = conn.pending.get(id)
        if (entry) entry.reject(toError(err, 'Cua 驱动管道写入失败'))
      })
    })
  }

  async function spawnAndInit(signal?: AbortSignal): Promise<SessionConnection> {
    if (closed) throw new Error('Cua 会话管理器已停用')
    if (!binaryPath) throw new Error('未找到 cua-driver 可执行文件')
    const child = spawnImpl(binaryPath, args, {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const conn: SessionConnection = {
      child,
      rl: createInterface({ input: child.stdout }),
      pending: new Map(),
      stderr: '',
      closed: false,
    }
    child.stderr?.on('data', (chunk: unknown) => {
      conn.stderr = (conn.stderr + String(chunk)).slice(-2000)
    })
    conn.rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: unknown
      try { msg = JSON.parse(trimmed) } catch { return }
      if (!isRecord(msg) || typeof msg.id !== 'number') return
      const entry = conn.pending.get(msg.id)
      if (!entry) return
      if (msg.error) {
        const errMsg = isRecord(msg.error) && typeof msg.error.message === 'string' && msg.error.message
          ? msg.error.message
          : JSON.stringify(msg.error)
        entry.reject(new Error(errMsg))
      } else {
        entry.resolve(msg.result)
      }
    })
    const onDown = (err?: unknown): void => {
      if (conn.closed) return
      const msg = isRecord(err) && typeof err.message === 'string' && err.message ? err.message : ''
      const detail = msg || conn.stderr.trim() || 'cua-driver 进程已退出'
      if (state === conn) disconnect(new Error(detail))
      else {
        conn.closed = true
        try { conn.rl.close() } catch { /* ignore */ }
        rejectPending(conn, new Error(detail))
      }
    }
    child.once('error', onDown)
    child.once('exit', () => onDown())
    child.stdin?.once?.('error', onDown)

    try {
      await rpcOn(conn, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      }, { timeoutMs: Math.min(requestTimeoutMs, 10_000), signal })
      await sendRaw(conn, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      if (closed || conn.closed) {
        terminateChild(child)
        throw new Error('Cua 会话初始化期间被关闭')
      }
      state = conn
      armIdle()
      return conn
    } catch (error) {
      conn.closed = true
      try { conn.rl.close() } catch { /* ignore */ }
      terminateChild(child)
      logger?.warn?.('[cua] 会话初始化失败:', error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  async function ensureConnected(signal?: AbortSignal): Promise<SessionConnection> {
    if (closed) throw new Error('Cua 会话管理器已停用')
    if (state && !state.closed && state.child.exitCode == null && state.child.signalCode == null) {
      return state
    }
    if (!connecting) {
      connecting = spawnAndInit(signal).finally(() => { connecting = null })
    }
    return connecting
  }

  function extractTools(result: unknown): CuaToolDescriptor[] {
    if (!isRecord(result) || !isUnknownArray(result.tools)) return []
    return result.tools.filter(isToolDescriptor)
  }

  async function listTools(options: CuaRpcOptions = {}): Promise<CuaToolDescriptor[]> {
    let conn = await ensureConnected(options.signal)
    try {
      return extractTools(await rpcOn(conn, 'tools/list', {}, options))
    } catch (error) {
      if (closed || options.signal?.aborted) throw error
      // Broken pipe / crashed driver: retry listTools once on a fresh child.
      disconnect(toError(error, 'Cua 工具列表拉取失败'))
      conn = await ensureConnected(options.signal)
      return extractTools(await rpcOn(conn, 'tools/list', {}, options))
    }
  }

  async function callTool(name: string, toolArgs: unknown = {}, options: CuaRpcOptions = {}): Promise<unknown> {
    const conn = await ensureConnected(options.signal)
    return rpcOn(conn, 'tools/call', { name, arguments: toolArgs }, options)
  }

  return {
    listTools,
    callTool,
    isConnected: () => Boolean(state && !state.closed && state.child.exitCode == null && state.child.signalCode == null),
    pid: () => (state && !state.closed ? state.child.pid : null),
    close() {
      closed = true
      disconnect(new Error('Cua 会话已关闭'))
    },
  }
}
