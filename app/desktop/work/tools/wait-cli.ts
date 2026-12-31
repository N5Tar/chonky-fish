import { spawn, execFile, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { connectTool as connect } from '../tool-socket.ts'
import { fileURLToPath } from 'node:url'

declare const __WAIT_TIMEOUT__: number
declare const __TERMINATE_MS__: number
declare const __CHUNK__: number
declare const __POST_EXIT_DRAIN_MS__: number
declare const __HEARTBEAT_MS__: number

// Run within the provider's own authorization, cwd and environment. A worker
// owns one process group and a private, lifetime-bound connection to the host.
const [mode, ...args] = process.argv.slice(2)
const path = process.env.CHONKYFISH_WAIT_SOCKET

function fail(): void {
  console.error('FishWait unavailable. Expected FishWait run executable [args...] or FishWait wait|release taskId...')
  process.exitCode = 1
}

function start(): void {
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker', ...args], {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const timeout = setTimeout(() => worker.kill(), __WAIT_TIMEOUT__)
  let accepted = false
  worker.once('message', reply => {
    accepted = true
    clearTimeout(timeout)
    console.log(JSON.stringify(reply))
    worker.disconnect()
    worker.unref()
  })
  worker.once('error', () => { clearTimeout(timeout); fail() })
  worker.once('exit', () => { clearTimeout(timeout); if (!accepted) fail() })
}

function run(socketPath: string): void {
  const socket = connect(socketPath)
  let child: ChildProcessByStdio<null, Readable, Readable> | undefined
  let ended = false
  let stopping = false
  let drainTimer: ReturnType<typeof setTimeout> | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  function clearTimers(): void {
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = null }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
  }
  function stop(): void {
    if (stopping || ended) return
    stopping = true
    clearTimers()
    if (!child) { socket.destroy(); return }
    const activeChild = child
    const pid = activeChild.pid
    if (!pid) { socket.destroy(); return }
    if (process.platform === 'win32') {
      execFile(process.env.SystemRoot + '\\System32\\taskkill.exe', ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: __TERMINATE_MS__ }, error => {
          if (error && !ended) activeChild.kill()
          socket.destroy()
        })
      return
    }
    try { process.kill(-pid, 'SIGTERM') } catch {}
    setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL') } catch {}
      socket.destroy()
    }, __TERMINATE_MS__)
  }
  function write(data: object): boolean { return socket.write(JSON.stringify(data) + '\n') }
  function finish(code: number | null): void {
    if (ended) return
    ended = true
    clearTimers()
    if (!socket.destroyed && socket.writable) write({ finished: true, exitCode: code })
    socket.end()
  }
  socket.on('error', stop)
  socket.on('close', stop)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  socket.once('connect', () => write({ command: args.join(' ') }))
  let reply = ''
  socket.setEncoding('utf8')
  socket.on('data', rawPart => {
    reply += typeof rawPart === 'string' ? rawPart : rawPart.toString('utf8')
    if (!reply.includes('\n')) return
    if (child || reply.includes('stop\n')) return stop()
    const parsed: unknown = JSON.parse(reply)
    const taskId = parsed && typeof parsed === 'object' && 'taskId' in parsed ? parsed.taskId : undefined
    if (!taskId || !process.connected || !process.send) return stop()
    const env = { ...process.env }
    delete env.CHONKYFISH_WAIT_SOCKET
    delete env.CHONKYFISH_WAIT
    const spawned = spawn(args[0]!, args.slice(1), { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
    child = spawned
    process.send({ taskId })
    heartbeatTimer = setInterval(() => {
      if (!ended && !stopping && !socket.destroyed && socket.writable) write({ heartbeat: true })
    }, __HEARTBEAT_MS__)
    heartbeatTimer.unref()
    spawned.once('error', error => { write({ output: error.message }); finish(null) })
    spawned.once('exit', code => {
      if (ended || stopping || drainTimer) return
      // A descendant daemon (e.g. MSBuild/VBCSCompiler/esbuild service) may inherit
      // stdout/stderr handles long after the main process exits. Drain briefly, then settle.
      drainTimer = setTimeout(() => {
        drainTimer = null
        if (ended || stopping) return
        spawned.stdout.destroy()
        spawned.stderr.destroy()
        if (!socket.destroyed && socket.writable) {
          write({ output: '\n[FishWait] 主进程已退出，已忽略残留子进程占用的输出句柄。\n' })
        }
        finish(code)
      }, __POST_EXIT_DRAIN_MS__)
      drainTimer.unref()
    })
    spawned.once('close', finish)
    for (const stream of [spawned.stdout, spawned.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', rawData => {
        if (stopping || ended) return
        const data = typeof rawData === 'string' ? rawData : rawData.toString('utf8')
        for (let i = 0; i < data.length; i += __CHUNK__) {
          if (!write({ output: data.slice(i, i + __CHUNK__) })) {
            stream.pause()
            socket.once('drain', () => stream.resume())
          }
        }
      })
    }
  })
}

if (!path || !args.length) fail()
else if (mode === 'run') start()
else if (mode === 'worker' && process.send) run(path)
else if (mode === 'wait' || mode === 'release') {
  const socket = connect(path)
  let result = ''
  socket.on('connect', () => socket.write(JSON.stringify({ waiting: mode === 'wait', taskIds: args }) + '\n'))
  socket.on('data', data => { result += data })
  socket.on('error', () => socket.destroy())
  socket.on('close', () => result ? console.log(result.trim()) : fail())
} else fail()
