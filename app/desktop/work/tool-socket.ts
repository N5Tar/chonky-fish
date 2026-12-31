import { randomUUID } from 'node:crypto'
import { createServer, connect, type Server, type ServerOpts, type Socket } from 'node:net'
import { join } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'

export interface ToolChannel {
  readonly server: Server
  readonly listen: (dir: string | undefined, name: string) => string
}

// Pipe names are enumerable on Windows. A separate random capability is
// inherited only by this turn's CLI and is never sent in a model prompt.
export function toolChannel(
  options: ServerOpts,
  accept: (socket: Socket) => void,
): ToolChannel
export function toolChannel<TContext>(
  options: ServerOpts,
  accept: (socket: Socket, context: TContext) => void,
  capture: () => TContext,
): ToolChannel
export function toolChannel<TContext = undefined>(
  options: ServerOpts,
  accept: (socket: Socket, context: TContext | undefined) => void,
  capture?: () => TContext | undefined,
): ToolChannel
export function toolChannel<TContext = undefined>(
  options: ServerOpts,
  accept: (socket: Socket, context: TContext | undefined) => void,
  capture: () => TContext | undefined = () => undefined,
): ToolChannel {
  const windows = process.platform === 'win32'
  const secret = windows ? randomUUID() : null
  const server = createServer(options, socket => {
    const context = capture()
    if (secret === null) return accept(socket, context)
    const expected = secret
    const drop = (): void => { socket.destroy() }
    socket.on('error', drop)
    const timer = setTimeout(drop, DESKTOP.work.setupTimeoutMs)
    socket.once('close', () => clearTimeout(timer))
    socket.on('readable', authenticate)
    function authenticate(): void {
      const header = socket.read(expected.length) as Buffer | string | null
      if (!header) return
      if (header.toString() !== expected) return drop()
      clearTimeout(timer)
      socket.off('readable', authenticate)
      socket.off('error', drop)
      accept(socket, context)
      socket.resume()
    }
  })
  const listen = (dir: string | undefined, name: string): string => {
    let address: string
    if (windows) {
      address = '\\\\.\\pipe\\' + name + '-' + randomUUID()
    } else {
      if (typeof dir !== 'string' || !dir) throw new TypeError('Invalid work channel directory')
      address = join(dir, name)
    }
    server.listen(address)
    return windows ? address + '#' + secret : address
  }
  return { server, listen }
}

export function connectTool(endpoint: string, ready?: () => void): Socket {
  if (process.platform !== 'win32') return connect(endpoint, ready)
  const [path, secret] = endpoint.split('#')
  if (!path.startsWith('\\\\.\\pipe\\') || !secret || secret.length !== 36) throw new Error('Invalid work channel')
  const client = connect(path, ready)
  client.write(secret)
  return client
}

export function shellInstructions(text: string): string {
  if (process.platform !== 'win32') return text
  return text.replace(/"\$(CHONKYFISH_[A-Z]+)"/g, (_, name: string) => '& $env:CHONKYFISH_NODE $env:' + name)
    .replaceAll('/bin/sh -c', 'powershell.exe -NoProfile -Command')
}
