import { once } from 'node:events'
import { lstatSync, mkdtempSync, realpathSync, rmdirSync, type Stats } from 'node:fs'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, normalize } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import type { OpenToolBridgeOptions, ToolBridgeHandle, TurnToolBridgeOptions, TurnToolContext, TurnToolExecutor } from './executor-types.ts'
import { toolChannel } from './tool-socket.ts'

const { work } = DESKTOP
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

type BoundTurn = TurnToolContext & { readonly execute: TurnToolExecutor }

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// One private channel is retained with its CLI session. bind() replaces the
// authorized turn context and closes any request that began under the old turn.
export async function openToolBridge<TTurn extends { readonly signal?: AbortSignal }>(
  tool: unknown,
  {
    filename, prefix, socketName, variable, allowHalfOpen = false, captureOnConnect = false,
    rejectUnbound = false, deniedFrame, normalizeBind, handle,
  }: OpenToolBridgeOptions<TTurn>,
): Promise<ToolBridgeHandle | undefined> {
  if (typeof tool !== 'string' || !isAbsolute(tool) || normalize(tool) !== tool || basename(tool) !== filename) return
  let directory: string | undefined
  let owner: Stats | undefined
  let current: TTurn | null = null
  let closed = false
  const clients = new Set<Socket>()
  const owned = (): boolean => {
    if (!directory || !owner) return false
    try {
      const stat = lstatSync(directory)
      return stat.isDirectory() && stat.dev === owner.dev && stat.ino === owner.ino && (process.platform === 'win32' || !(stat.mode & 0o077))
    } catch { return false }
  }
  const active = (turn: TTurn | null): turn is TTurn =>
    current === turn && Boolean(turn) && !turn?.signal?.aborted && owned()
  const { server, listen } = toolChannel(allowHalfOpen ? { allowHalfOpen: true } : {}, (socket, captured) => {
    const turn = captureOnConnect ? (captured ?? null) : current
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(work.setupTimeoutMs, () => socket.destroy())
    const parts: Buffer[] = []
    let bytes = 0, finished = false, received = false
    const send = (value?: unknown): void => {
      if (finished || socket.destroyed || socket.writableEnded) return
      let frame = deniedFrame
      if (value !== undefined) {
        const json = JSON.stringify(value)
        if (Buffer.byteLength(json) <= work.maxResponseBytes) frame = json + '\n'
      }
      finished = true
      socket.end(frame)
    }
    if (rejectUnbound && (!turn || turn.signal?.aborted)) return send()
    socket.on('data', (chunk: Buffer) => {
      if (received || finished || socket.destroyed || socket.writableEnded) return
      const end = chunk.indexOf(10)
      bytes += end < 0 ? chunk.length : end
      if (bytes > work.maxRequestBytes || (end >= 0 && end !== chunk.length - 1)) return send()
      parts.push(end < 0 ? chunk : chunk.subarray(0, end))
      if (end < 0) return
      try {
        received = true
        handle(JSON.parse(utf8Decoder.decode(Buffer.concat(parts))), turn, () => active(turn), send)
      } catch { send() }
    })
  }, captureOnConnect ? () => current : undefined)
  server.maxConnections = work.maxPending
  const bind = (...args: readonly unknown[]): void => {
    current = closed ? null : normalizeBind(...args)
    for (const socket of clients) socket.destroy()
  }
  function close(): void {
    if (closed) return
    closed = true; bind(null); server.close()
    // Node unlinks its own Unix socket. Never remove unrelated files.
    if (owned() && directory) try { rmdirSync(directory) } catch {}
  }
  try {
    if (!lstatSync(tool).isFile()) return
    directory = mkdtempSync(join(realpathSync(tmpdir()), prefix))
    owner = lstatSync(directory)
    const path = listen(directory, socketName)
    await once(server, 'listening')
    return { environment: { [variable]: tool, [variable + '_SOCKET']: path }, bind, close }
  } catch { close() }
}

export function turnToolBridge(
  tool: unknown,
  { filename, prefix, socketName, variable, commands, denied, safeError }: TurnToolBridgeOptions,
): Promise<ToolBridgeHandle | undefined> {
  return openToolBridge<BoundTurn>(tool, {
    filename, prefix, socketName, variable,
    allowHalfOpen: true, captureOnConnect: true,
    deniedFrame: JSON.stringify({ ok: false, error: denied }) + '\n',
    normalizeBind(context, execute) {
      if (!isRecordObject(context) || typeof context.threadId !== 'string' || typeof context.projectId !== 'string' ||
          typeof context.turnId !== 'string' || !context.signal || typeof context.signal !== 'object' ||
          !('aborted' in context.signal) || context.signal.aborted || typeof execute !== 'function') return null
      return {
        ...context,
        threadId: context.threadId,
        projectId: context.projectId,
        turnId: context.turnId,
        signal: context.signal as AbortSignal,
        execute: execute as TurnToolExecutor,
      }
    },
    handle(request, turn, active, reply) {
      if (!isRecordObject(request) || Object.keys(request).some(key => key !== 'command' && key !== 'args') ||
          typeof request.command !== 'string' || !commands.has(request.command) ||
          !isRecordObject(request.args) || !turn || !active()) return reply()
      Promise.resolve(turn.execute(request.command, request.args, turn)).then(data => {
        reply(active() ? { ok: true, data } : undefined)
      }, error => {
        reply(active() ? { ok: false, error: safeError(error) } : undefined)
      })
    },
  })
}
