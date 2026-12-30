import { once } from 'node:events'
import { lstatSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs'
import { toolChannel } from './tool-socket.js'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, normalize } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.js'

const { work } = DESKTOP

// One private channel is retained with its CLI session. bind() replaces the
// authorized turn context and closes any request that began under the old turn.
export async function openToolBridge(tool, {
  filename, prefix, socketName, variable, allowHalfOpen = false, captureOnConnect = false,
  rejectUnbound = false, deniedFrame, normalizeBind, handle,
}) {
  if (typeof tool !== 'string' || !isAbsolute(tool) || normalize(tool) !== tool || basename(tool) !== filename) return
  let directory, owner, current = null, closed = false
  const clients = new Set()
  const owned = () => {
    try { const stat = lstatSync(directory); return stat.isDirectory() && stat.dev === owner.dev && stat.ino === owner.ino && (process.platform === 'win32' || !(stat.mode & 0o077)) }
    catch { return false }
  }
  const active = turn => current === turn && Boolean(turn) && !turn.signal?.aborted && owned()
  const { server, listen } = toolChannel(allowHalfOpen ? { allowHalfOpen: true } : {}, (socket, captured) => {
    const turn = captureOnConnect ? captured : current
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(work.setupTimeoutMs, () => socket.destroy())
    const parts = []; let bytes = 0, finished = false, received = false
    const send = value => {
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
    socket.on('data', chunk => {
      if (received || finished || socket.destroyed || socket.writableEnded) return
      const end = chunk.indexOf(10)
      bytes += end < 0 ? chunk.length : end
      if (bytes > work.maxRequestBytes || (end >= 0 && end !== chunk.length - 1)) return send()
      parts.push(end < 0 ? chunk : chunk.subarray(0, end))
      if (end < 0) return
      try {
        received = true
        handle(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))), turn, () => active(turn), send)
      } catch { send() }
    })
  }, captureOnConnect ? () => current : undefined)
  server.maxConnections = work.maxPending
  const bind = (...args) => {
    current = closed ? null : normalizeBind(...args)
    for (const socket of clients) socket.destroy()
  }
  function close() {
    if (closed) return
    closed = true; bind(null); server.close()
    // Node unlinks its own Unix socket. Never remove unrelated files.
    if (owned()) try { rmdirSync(directory) } catch {}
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

export function turnToolBridge(tool, { filename, prefix, socketName, variable, commands, denied, safeError }) {
  return openToolBridge(tool, {
    filename, prefix, socketName, variable,
    allowHalfOpen: true, captureOnConnect: true,
    deniedFrame: JSON.stringify({ ok: false, error: denied }) + '\n',
    normalizeBind: (context, execute) => context && typeof context.threadId === 'string' && typeof context.projectId === 'string' &&
      typeof context.turnId === 'string' && context.signal && !context.signal.aborted && typeof execute === 'function' ? { ...context, execute } : null,
    handle(request, turn, active, reply) {
      if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => !['command', 'args'].includes(key)) ||
          !commands.has(request.command) || !request.args || typeof request.args !== 'object' || Array.isArray(request.args) ||
          !active()) return reply()
      Promise.resolve(turn.execute(request.command, request.args, turn)).then(data => {
        reply(active() ? { ok: true, data } : undefined)
      }, error => {
        reply(active() ? { ok: false, error: safeError(error) } : undefined)
      })
    },
  })
}
